import { SkillError } from './errors.ts'
/** One installer publishes complete directories into the profile's real DSH filesystem provider. */
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { InstallRequest, InstallResult, InstallSource, InstallerApi } from '../../contracts/index.ts'
import { collectTree, contained, fingerprint, installAuthGrantSchema, markerName, normalizeSkillPackage, parseSkill, readTree, sha256, validateFileSafety, validateFiles, type InstallAuthGrant, type SkillFile } from './files.ts'
import { readPackage, readZip } from './archive.ts'

const markerSchema = z.object({
  owner: z.literal('tpcowork-toolbox'),
  source: z.string(),
  fingerprint: z.string(),
  requestId: z.string(),
  version: z.string(),
  hubEndpoint: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  authGrant: installAuthGrantSchema.optional(),
})
type InstallMarker = z.infer<typeof markerSchema>
export interface InstallerOptions { root: string; userRoot?: string; bundledRoot: string; maxBytes: number; maxFiles: number }
/** Trusted Host source payload; optional Hub metadata is persisted into `.toolbox-install.json` and used as SKILL.md fallback hints. */
export interface ResolvedSourcePackage {
  files: readonly SkillFile[]
  hubEndpoint?: string
  slug?: string
  versionId?: string
  description?: string
  displayName?: string
  authGrant?: InstallAuthGrant
}
/** Trusted Host source adapter supplying downloaded skill files; runs outside the installer's disk write lock. */
export type SourceResolver = (source: InstallSource, signal: AbortSignal, opId?: string) => Promise<readonly SkillFile[] | ResolvedSourcePackage>

const DEFAULT_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800] as const

export class SkillInstaller extends TypertRemoteService implements InstallerApi {
  private tail: Promise<unknown> = Promise.resolve()
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly lifetime = new AbortController()
  private readonly sources = new Map<string, SourceResolver>()
  private readonly imports = new Map<string, { files: readonly SkillFile[]; name: string; expires: number }>()
  private readonly operations = new Map<string, { key: string; controller: AbortController; result: Promise<InstallResult> }>()
  protected renameRetryDelays: readonly number[] = DEFAULT_RENAME_RETRY_DELAYS_MS
  constructor(ctx: Context, readonly options: InstallerOptions, private readonly changed: () => void) {
    super(ctx, 'toolboxInstaller')
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled([...this.inFlight])
      await this.tail
    })
  }
  /** Local import grants a temporary opaque ticket over a validated immutable directory snapshot. */
  async prepareLocalImport(request: { path: string }): Promise<{ importId: string; name: string }> {
    const files = await readPackage(resolve(request.path), this.options.maxBytes, this.options.maxFiles)
    return this.storeImport(files)
  }
  /** Browser-selected ZIPs use the same validation and immutable snapshot as local packages. */
  async prepareArchive(request: { contentBase64: string }): Promise<{ importId: string; name: string }> {
    if (request.contentBase64.length > Math.ceil(this.options.maxBytes / 3) * 4) throw new SkillError('skills/resource-size')
    if (request.contentBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(request.contentBase64)) throw new SkillError('skills/invalid-archive')
    return this.storeImport(readZip(Buffer.from(request.contentBase64, 'base64'), this.options.maxBytes, this.options.maxFiles))
  }
  /** Stage a manually authored entry through the same resource validation and installer. */
  async prepareSkill(request: { content: string }): Promise<{ importId: string; name: string }> {
    const bytes = Buffer.from(request.content, 'utf8')
    const files = [{ path: 'SKILL.md', bytes, sha256: sha256(bytes) }]
    validateFiles(files, this.options.maxBytes, this.options.maxFiles)
    return this.storeImport(files)
  }
  private storeImport(files: readonly SkillFile[]): { importId: string; name: string } {
    for (const [id, draft] of this.imports) if (draft.expires <= Date.now()) this.imports.delete(id)
    if (this.imports.size >= 32) this.imports.delete(this.imports.keys().next().value!)
    const name = parseSkill(files.find(file => file.path === 'SKILL.md')!.bytes).name
    const importId = randomUUID()
    this.imports.set(importId, { files, name, expires: Date.now() + 15 * 60 * 1000 })
    return { importId, name }
  }
  /** Register one trusted resolver, e.g. TpcoworkHub or a ClawHub download adapter; disposal withdraws it. */
  registerSource(kind: InstallSource['kind'], resolver: SourceResolver): () => void {
    if (kind !== 'tpcoworkhub' || this.sources.has(kind)) throw new SkillError('skills/source-conflict')
    this.sources.set(kind, resolver)
    return () => { if (this.sources.get(kind) === resolver) this.sources.delete(kind) }
  }
  serialize<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(work)
    this.tail = pending.catch(() => undefined)
    return pending
  }
  async install(request: InstallRequest): Promise<InstallResult> {
    const key = JSON.stringify(request)
    const old = this.operations.get(request.requestId)
    if (old) {
      if (old.key !== key) throw new SkillError('skills/request-conflict')
      return old.result
    }
    if (this.operations.size >= 256) this.operations.delete(this.operations.keys().next().value!)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal])
    const operationId = request.requestId
    const opId = operationId.slice(0, 8)
    const startedAt = Date.now()
    const sourceLabel = sourceLogLabel(request.source)

    const result = (async (): Promise<InstallResult> => {
      let stage: 'resolve' | 'validate' | 'conflict' | 'stage' | 'swap' = 'resolve'
      let normalizedActions: string[] = []
      try {
        signal.throwIfAborted()
        if (request.scope.kind !== 'user') throw new SkillError('skills/profile-scope-required')

        // Resolve and gently normalize remote packages OUTSIDE the disk write lock so slow downloads
        // never block unrelated skill enable/disable, removal, or concurrent downloads.
        let preparedHub: {
          files: readonly SkillFile[]
          name: string
          hash: string
          version: string
          markerMeta: Pick<InstallMarker, 'hubEndpoint' | 'slug' | 'authGrant'>
        } | undefined

        if (request.source.kind === 'tpcoworkhub') {
          const resolver = this.sources.get('tpcoworkhub')
          if (!resolver) throw new SkillError('skills/source-unavailable')
          const resolved = await resolver(request.source, signal, opId)
          signal.throwIfAborted()
          stage = 'validate'
          const markerMeta: Pick<InstallMarker, 'hubEndpoint' | 'slug' | 'authGrant'> = {}
          let rawFiles: readonly SkillFile[]
          let pkgVersionId: string | undefined
          let hint: { slug?: string; name?: string; description?: string } | undefined
          if (Array.isArray(resolved)) {
            rawFiles = resolved
          } else {
            const pkg = resolved as ResolvedSourcePackage
            rawFiles = pkg.files
            if (pkg.hubEndpoint) markerMeta.hubEndpoint = pkg.hubEndpoint
            if (pkg.slug) markerMeta.slug = pkg.slug
            if (pkg.authGrant) markerMeta.authGrant = pkg.authGrant
            pkgVersionId = pkg.versionId
            hint = {
              ...(pkg.slug ? { slug: pkg.slug } : {}),
              ...(pkg.displayName ? { name: pkg.displayName } : {}),
              ...(pkg.description ? { description: pkg.description } : {}),
            }
          }
          validateFileSafety(rawFiles, this.options.maxBytes, this.options.maxFiles)
          const normalized = normalizeSkillPackage(rawFiles, hint)
          normalizedActions = normalized.actions
          if (normalizedActions.length > 0) {
            validateFileSafety(normalized.files, this.options.maxBytes, this.options.maxFiles)
            this.ctx.logger.warn(`[skill-installer] normalized op=${opId} source=${sourceLabel} skill=${normalized.name} actions=${normalizedActions.join(',')}`)
          }
          const hash = fingerprint(normalized.files)
          if (markerMeta.authGrant) {
            // Bind `authGrant.fingerprint` to the normalized local directory hash while preserving `hubFingerprint` for server verification.
            markerMeta.authGrant = { ...markerMeta.authGrant, fingerprint: hash }
          }
          preparedHub = {
            files: normalized.files,
            name: normalized.name,
            hash,
            version: pkgVersionId ?? request.source.versionId ?? hash.slice(0, 12),
            markerMeta,
          }
        }

        // Hold the write lock only for conflict checking, staging, and atomic directory swap.
        return await this.serialize(async (): Promise<InstallResult> => {
          signal.throwIfAborted()
          let files: readonly SkillFile[]
          let skillName: string
          let hash: string
          let version: string
          let markerMeta: Pick<InstallMarker, 'hubEndpoint' | 'slug' | 'authGrant'> = {}

          if (preparedHub) {
            files = preparedHub.files
            skillName = preparedHub.name
            hash = preparedHub.hash
            version = preparedHub.version
            markerMeta = preparedHub.markerMeta
          } else if (request.source.kind === 'local') {
            stage = 'resolve'
            const snapshot = this.imports.get(request.source.importId)
            if (!snapshot || snapshot.expires <= Date.now()) throw new SkillError('skills/import-expired')
            files = snapshot.files
            skillName = snapshot.name
            hash = fingerprint(files)
            version = hash.slice(0, 12)
          } else if (request.source.kind === 'bundled') {
            stage = 'resolve'
            const path = join(this.options.bundledRoot, request.source.resourceId)
            if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(request.source.resourceId) || !contained(this.options.bundledRoot, path)) throw new SkillError('skills/invalid-resource-id')
            stage = 'validate'
            files = await readTree(path, this.options.maxBytes, this.options.maxFiles, false, { strictManifest: true })
            skillName = parseSkill(files.find(file => file.path === 'SKILL.md')!.bytes).name
            if (skillName !== request.source.resourceId) throw new SkillError('skills/name-conflict')
            if (request.conflict === 'replace-user') throw new SkillError('skills/name-conflict')
            hash = fingerprint(files)
            version = hash.slice(0, 12)
          } else {
            throw new SkillError('skills/source-unavailable')
          }

          stage = 'conflict'
          const replaceUser = request.conflict === 'replace-user' && request.source.kind !== 'bundled'
          const installRoot = request.source.kind === 'bundled' ? this.options.root : this.options.userRoot ?? this.options.root
          const userReplaceRoot = resolve(this.options.userRoot ?? this.options.root)
          let target = resolve(join(installRoot, skillName))
          const source = sourceIdentity(request.source, skillName)
          const catalog = await this.ctx.skills.inventory({ cwd: this.ctx.profileContext.cwd, signal })
          if (!catalog.complete) {
            this.ctx.logger.warn(`[skill-installer] incomplete-inventory op=${opId} source=${sourceLabel} skill=${skillName} entries=${catalog.entries.length} continuing`)
          }
          // Keep existing personal installs from older DSH builds editable in their original location.
          const previousTarget = resolve(join(this.options.root, skillName))
          if (request.source.kind !== 'bundled' && target !== previousTarget && !(await present(target)) && await present(previousTarget)) {
            try {
              const previous = await this.owned(previousTarget)
              if (previous.source === source) target = previousTarget
            } catch (error) {
              if (!replaceUser) throw error
            }
          }
          const otherEntries = catalog.entries.filter(entry => entry.skill.name === skillName
            && (entry.skill.resourceBase?.kind !== 'directory' || resolve(entry.skill.resourceBase.path) !== resolve(target)))
          let legacyConflictPath: string | undefined
          if (otherEntries.length > 0) {
            if (!replaceUser || otherEntries.length > 1 || await present(target)) throw new SkillError('skills/name-conflict')
            const conflictEntry = otherEntries[0]!
            const directoryEntry = conflictEntry.skill.path !== undefined && basename(conflictEntry.skill.path) === 'SKILL.md'
            if (conflictEntry.skill.resourceBase?.kind !== 'directory' || !directoryEntry
              || conflictEntry.skill.source === 'bundled' || conflictEntry.skill.source.startsWith('project') || conflictEntry.skill.source === 'runtime') {
              throw new SkillError('skills/name-conflict')
            }
            const candidatePath = resolve(conflictEntry.skill.resourceBase.path)
            if (!contained(userReplaceRoot, candidatePath)) throw new SkillError('skills/name-conflict')
            await this.assertReplaceableUserDirectory(candidatePath, userReplaceRoot)
            legacyConflictPath = candidatePath
          }
          const exists = await present(target)
          if (exists) {
            if (!replaceUser) {
              const previous = await this.owned(target)
              if (previous.source !== source) throw new SkillError('skills/source-mismatch')
              if (previous.fingerprint === hash && JSON.stringify(previous.authGrant ?? null) === JSON.stringify(markerMeta.authGrant ?? null)) {
                this.ctx.logger.info(`[skill-installer] install-ok op=${opId} source=${sourceLabel} skill=${skillName} state=unchanged files=${files.length} durationMs=${Date.now() - startedAt}`)
                return { operationId, state: 'unchanged', skillId: skillId(target), fingerprint: hash }
              }
              if (request.conflict !== 'replace-owned') throw new SkillError('skills/name-conflict')
            } else {
              await this.assertReplaceableUserDirectory(target, userReplaceRoot)
              const previous = await this.tryOwned(target)
              if (previous && previous.source === source && previous.fingerprint === hash
                && JSON.stringify(previous.authGrant ?? null) === JSON.stringify(markerMeta.authGrant ?? null)) {
                this.ctx.logger.info(`[skill-installer] install-ok op=${opId} source=${sourceLabel} skill=${skillName} state=unchanged files=${files.length} durationMs=${Date.now() - startedAt}`)
                return { operationId, state: 'unchanged', skillId: skillId(target), fingerprint: hash }
              }
            }
          }

          stage = 'stage'
          const destinationRoot = dirname(target)
          await mkdir(destinationRoot, { recursive: true, mode: 0o700 })
          if ((await lstat(destinationRoot)).isSymbolicLink()) throw new SkillError('skills/symlink')
          // Staging and backups live beside the discovery root on the same volume: providers never discover partial trees.
          const transaction = await mkdtemp(join(dirname(destinationRoot), '.skill-transaction-'))
          const staging = join(transaction, 'new')
          const backup = join(transaction, 'previous')
          let moved = false
          let replacedPath: string | undefined
          try {
            await mkdir(staging, { mode: 0o700 })
            let totalBytes = 0
            for (const file of files) {
              signal.throwIfAborted()
              const path = join(staging, file.path)
              await mkdir(dirname(path), { recursive: true, mode: 0o700 })
              await writeFile(path, file.bytes, { flag: 'wx', mode: 0o600 })
              totalBytes += file.bytes.byteLength
            }
            const marker: InstallMarker = {
              owner: 'tpcowork-toolbox',
              source,
              fingerprint: hash,
              requestId: request.requestId,
              version,
              ...markerMeta,
            }
            await writeFile(join(staging, markerName), JSON.stringify(marker), { flag: 'wx', mode: 0o600 })
            stage = 'swap'
            signal.throwIfAborted()
            if (exists) {
              if ((await lstat(target)).isSymbolicLink()) throw new SkillError('skills/not-owned')
              await this.moveWithRetry(target, backup, opId, signal)
              replacedPath = target
              moved = true
            } else if (legacyConflictPath) {
              if (await present(target)) throw new SkillError('skills/name-conflict')
              if ((await lstat(legacyConflictPath)).isSymbolicLink()) throw new SkillError('skills/not-owned')
              await this.moveWithRetry(legacyConflictPath, backup, opId, signal)
              replacedPath = legacyConflictPath
              moved = true
            } else if (await present(target)) {
              throw new SkillError('skills/name-conflict')
            }
            try {
              await this.moveWithRetry(staging, target, opId, signal)
            } catch (error) {
              if (moved && replacedPath) {
                // Rollback must never be skipped by caller cancellation.
                await this.moveWithRetry(backup, replacedPath, opId)
                moved = false
              }
              throw error
            }
            moved = false
            this.changed()
            const normNote = normalizedActions.length ? ` normalized=${normalizedActions.join(',')}` : ''
            this.ctx.logger.info(`[skill-installer] install-ok op=${opId} source=${sourceLabel} skill=${skillName} state=installed files=${files.length} bytes=${totalBytes} durationMs=${Date.now() - startedAt}${normNote}`)
          } finally {
            // A failed rollback retains the previous tree for explicit recovery.
            if (!moved) await rm(transaction, { recursive: true, force: true })
          }
          return { operationId, state: 'installed', skillId: skillId(target), fingerprint: hash }
        })
      } catch (error) {
        const code = safeCode(error)
        const durationMs = Date.now() - startedAt
        if (!signal.aborted) {
          const osCode = extractOsCode(error)
          if (stage === 'validate') {
            this.ctx.logger.warn(`[skill-installer] validation-rejected op=${opId} source=${sourceLabel} errCode=${code} durationMs=${durationMs}`)
          }
          this.ctx.logger.error(
            `[skill-installer] install-failed op=${opId} source=${sourceLabel} stage=${stage} errCode=${code}${osCode ? ` osCode=${osCode}` : ''} durationMs=${durationMs} detail=${sanitizeErrorSummary(error)}`,
          )
        }
        return { operationId, state: signal.aborted ? 'cancelled' : 'failed', error: { code, message: '技能未安装；请检查来源、资源完整性或同名用户修改。' } }
      }
    })().then(outcome => {
      if (request.source.kind === 'local' && ['installed', 'unchanged', 'cancelled'].includes(outcome.state)) this.imports.delete(request.source.importId)
      return outcome
    })
    this.inFlight.add(result)
    void result.finally(() => this.inFlight.delete(result))
    this.operations.set(request.requestId, { key, controller, result })
    return result
  }
  async cancel(request: { operationId: string }): Promise<void> {
    const operation = this.operations.get(request.operationId)
    if (!operation) return
    operation.controller.abort()
    await operation.result
  }
  /** Refuse unowned or modified files before update/removal. */
  async owned(target: string): Promise<InstallMarker> {
    if (![this.options.root, this.options.userRoot].some(root => root !== undefined && contained(root, target))
      || (await lstat(target)).isSymbolicLink()) throw new SkillError('skills/not-owned')
    let marker: InstallMarker
    try { marker = markerSchema.parse(JSON.parse(await readFile(join(target, markerName), 'utf8'))) }
    catch { throw new SkillError('skills/not-owned') }
    let files: SkillFile[]
    try { files = await collectTree(target, this.options.maxBytes, this.options.maxFiles, true) }
    catch (error) {
      // Structural changes on disk (e.g. symlinks, special files, extra size) mean the tree was modified;
      // real OS I/O or permission errors must propagate without being masked as user edits.
      if (error instanceof SkillError) throw new SkillError('skills/user-modified')
      throw error
    }
    if (fingerprint(files) !== marker.fingerprint) throw new SkillError('skills/user-modified')
    return marker
  }
  private async tryOwned(target: string): Promise<InstallMarker | undefined> {
    try { return await this.owned(target) }
    catch (error) {
      if (error instanceof SkillError && (error.code === 'skills/not-owned' || error.code === 'skills/user-modified')) return undefined
      throw error
    }
  }
  /** Enforce the explicit `replace-user` boundary: real non-symlink directories inside `userRoot`, never bundled skills. */
  private async assertReplaceableUserDirectory(target: string, userReplaceRoot: string): Promise<void> {
    if (!contained(userReplaceRoot, target)) throw new SkillError('skills/not-owned')
    const stat = await lstat(target)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new SkillError('skills/not-owned')
    try {
      const raw = JSON.parse(await readFile(join(target, markerName), 'utf8')) as { source?: unknown }
      if (typeof raw.source === 'string' && raw.source.startsWith('bundled:')) {
        throw new SkillError('skills/bundled-protected')
      }
    } catch (error) {
      if (error instanceof SkillError) throw error
    }
  }
  /** Retry transient Windows directory-lock errors (EPERM/EBUSY from AV or file watchers) during atomic rename. */
  private async moveWithRetry(from: string, to: string, opId: string, signal?: AbortSignal): Promise<void> {
    const delays = this.renameRetryDelays
    for (let attempt = 0; ; attempt++) {
      try {
        await this.move(from, to)
        return
      } catch (error) {
        const osCode = extractOsCode(error)
        if ((osCode !== 'EPERM' && osCode !== 'EBUSY') || attempt >= delays.length) throw error
        const delayMs = delays[attempt]!
        this.ctx.logger.warn(`[skill-installer] rename-retry op=${opId} attempt=${attempt + 1}/${delays.length} osCode=${osCode} delayMs=${delayMs}`)
        await sleep(delayMs, signal)
      }
    }
  }
  protected move(from: string, to: string): Promise<void> {
    return rename(from, to)
  }
}
export function skillId(path: string): string { return 'skill-' + sha256(resolve(path)).slice(0, 24) }
export async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true }
  catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false; throw error }
}
function sourceIdentity(source: InstallSource, name: string): string {
  return source.kind === 'tpcoworkhub' ? `tpcoworkhub:${source.skillId}` : `${source.kind}:${name}`
}
function sourceLogLabel(source: InstallSource): string {
  if (source.kind === 'tpcoworkhub') return `tpcoworkhub:${source.skillId}`
  if (source.kind === 'bundled') return `bundled:${source.resourceId}`
  return 'local'
}
function extractOsCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)) {
    return error.code
  }
  return undefined
}
function safeCode(error: unknown): string {
  if (error instanceof SkillError) return error.code
  const osCode = extractOsCode(error)
  if (osCode && ['EACCES', 'EPERM', 'EBUSY', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EIO', 'EROFS'].includes(osCode)) return `skills/filesystem-${osCode}`
  return 'skills/installation-failed'
}
function sanitizeErrorSummary(error: unknown): string {
  if (error instanceof SkillError) return error.code
  if (error instanceof Error) {
    const cleanMsg = error.message
      .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[REDACTED]')
      .replace(/https?:\/\/([^/\s?#]+)(\/[^\s?#]*)?\?[^\s)]+/gi, '$1$2?[REDACTED]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200)
    const frames = (error.stack ?? '')
      .split('\n')
      .slice(1, 4)
      .map(line => line.trim())
      .filter(Boolean)
      .join(' | ')
      .slice(0, 300)
    return frames ? `${error.name}:${cleanMsg} stack=[${frames}]` : `${error.name}:${cleanMsg}`
  }
  return typeof error
}
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted()
    return Promise.resolve()
  }
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) { rejectPromise(signal.reason ?? new DOMException('Aborted', 'AbortError')); return }
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
