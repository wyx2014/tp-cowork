/**
 * Host-owned async pending-consent queue and grant store for untrusted/local/modified skill
 * authentication requests. Deliberately independent of DSH `ctx.approval` (which auto-rejects
 * under TP Cowork's `approval.policy: 'never'`).
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type {
  SkillAuthConsentDecision,
  SkillAuthConsentFrame,
  SkillAuthConsentRequest,
  SkillAuthConsentSkillInfo,
} from '../../contracts/tpcoworkhub.ts'
import type { SkillAuthInjectMode } from './skill-auth-policy.ts'

export const CONSENT_GRANTS_FILENAME = 'skill-auth-grants.json'
export const DEFAULT_CONSENT_TIMEOUT_MS = 60_000
export const DEFAULT_NO_CLIENT_GRACE_MS = 2_000

const persistedGrantEntrySchema = z.object({
  hubEndpoint: z.string().min(1),
  accountId: z.string(),
  skillsFingerprintKey: z.string().min(1),
  targetRuleId: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
})

const persistedGrantsFileSchema = z.object({
  version: z.literal(1),
  grants: z.record(z.string(), persistedGrantEntrySchema),
})

type PersistedGrantsFile = z.infer<typeof persistedGrantsFileSchema>

export type ConsentOutcome =
  | { allowed: true; source: 'session-grant' | 'always-grant' | 'user-session' | 'user-always' }
  | { allowed: false; reason: 'denied' | 'timeout' | 'aborted' | 'no-client' }

export interface RequestConsentInput {
  sessionId?: string | undefined
  hubEndpoint: string
  accountId?: string | undefined
  skills: SkillAuthConsentSkillInfo[]
  targetRuleId: string
  targetLabel: string
  targetOrigin: string
  targetPathPrefix: string
  targetUrl: string
  injectModes: SkillAuthInjectMode[]
  signal?: AbortSignal | undefined
}

export interface SkillAuthConsentQueueOptions {
  profileDir: string
  timeoutMs?: number
  noClientGraceMs?: number
  log?: (level: 'debug' | 'info' | 'warn' | 'error', event: string, msg: string, data?: Record<string, unknown>) => void
}

interface PendingConsentEntry {
  request: SkillAuthConsentRequest
  coalesceKey: string
  hubEndpoint: string
  accountId: string
  skillsFingerprintKey: string
  targetRuleId: string
  waiters: Set<(outcome: ConsentOutcome) => void>
  timer: ReturnType<typeof setTimeout>
  noClientTimer?: ReturnType<typeof setTimeout> | undefined
  resolving: boolean
  settled: boolean
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/u, '')
}

export function buildSkillsFingerprintKey(skills: readonly SkillAuthConsentSkillInfo[]): string {
  if (!skills.length) return '__none__'
  const parts = [...skills]
    .sort((a, b) => a.name.localeCompare(b.name) || a.origin.localeCompare(b.origin))
    .map(skill => `${skill.name}:${skill.origin}:${skill.status}:${skill.fingerprint}`)
  return parts.join('|')
}

export function canPersistAlwaysGrant(skills: readonly SkillAuthConsentSkillInfo[]): boolean {
  return skills.length > 0 && skills.every(skill => skill.status !== 'unattributed' && skill.fingerprint.length > 0)
}

function sessionGrantKey(sessionId: string, hubEndpoint: string, accountId: string, targetRuleId: string, skillsFingerprintKey: string): string {
  return `${sessionId}\0${normalizeEndpoint(hubEndpoint)}\0${accountId}\0${targetRuleId}\0${skillsFingerprintKey}`
}

function alwaysGrantKey(hubEndpoint: string, accountId: string, targetRuleId: string, skillsFingerprintKey: string): string {
  return sha256Hex(`${normalizeEndpoint(hubEndpoint)}\0${accountId}\0${skillsFingerprintKey}\0${targetRuleId}`)
}

function sanitizeConsentUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const keys = [...new Set([...parsed.searchParams.keys()])]
    return keys.length > 0 ? `${parsed.origin}${parsed.pathname}?${keys.map(k => `${k}=...`).join('&')}` : `${parsed.origin}${parsed.pathname}`
  } catch {
    return rawUrl.split('?', 1)[0] ?? rawUrl
  }
}

export class SkillAuthConsentQueue {
  private readonly grantsFilePath: string
  private readonly timeoutMs: number
  private readonly noClientGraceMs: number
  private readonly log: SkillAuthConsentQueueOptions['log']
  private readonly sessionGrants = new Set<string>()
  private readonly pending = new Map<string, PendingConsentEntry>()
  private readonly watchers = new Set<() => void>()
  private persistedGrants: PersistedGrantsFile | undefined
  private loadPromise: Promise<PersistedGrantsFile> | undefined
  private writeTail: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(options: SkillAuthConsentQueueOptions) {
    this.grantsFilePath = join(options.profileDir, CONSENT_GRANTS_FILENAME)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CONSENT_TIMEOUT_MS
    this.noClientGraceMs = options.noClientGraceMs ?? DEFAULT_NO_CLIENT_GRACE_MS
    this.log = options.log
  }

  /** Current snapshot of pending consent requests for UI display. */
  pendingSnapshots(): SkillAuthConsentRequest[] {
    return [...this.pending.values()]
      .filter(entry => !entry.settled)
      .sort((a, b) => a.request.createdAt - b.request.createdAt)
      .map(entry => ({
        ...entry.request,
        skills: entry.request.skills.map(skill => ({ ...skill })),
        injectModes: [...entry.request.injectModes],
      }))
  }

  /** Whether at least one UI watcher / listener is connected to handle prompts. */
  hasWatchers(): boolean {
    return this.watchers.size > 0
  }

  /** Subscribe to pending queue updates; returns disposer. */
  subscribe(listener: () => void): () => void {
    this.watchers.add(listener)
    // A watcher connected: cancel any pending no-client fail-closed timers.
    for (const entry of this.pending.values()) {
      if (entry.noClientTimer) {
        clearTimeout(entry.noClientTimer)
        entry.noClientTimer = undefined
      }
    }
    return () => { this.watchers.delete(listener) }
  }

  /** Typert Remote stream yielding live consent queue snapshots until aborted or disposed. */
  async *watch(signal: AbortSignal): AsyncIterable<SkillAuthConsentFrame> {
    let dirty = true
    let wake: (() => void) | undefined
    const trigger = () => { dirty = true; wake?.() }
    const unsubscribe = this.subscribe(trigger)
    const onAbort = () => wake?.()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!signal.aborted && !this.disposed) {
        if (dirty) {
          dirty = false
          yield { type: 'snapshot', requests: this.pendingSnapshots() }
          continue
        }
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      unsubscribe()
    }
  }

  /** Check existing grants or prompt the desktop owner for consent (60s fail-closed). */
  async requestConsent(input: RequestConsentInput): Promise<ConsentOutcome> {
    if (this.disposed) return { allowed: false, reason: 'aborted' }
    if (input.signal?.aborted) return { allowed: false, reason: 'aborted' }

    const endpoint = normalizeEndpoint(input.hubEndpoint)
    const accountId = input.accountId ?? ''
    const skillsFpKey = buildSkillsFingerprintKey(input.skills)
    const canAlways = canPersistAlwaysGrant(input.skills)

    // 1. Check in-memory session grant
    if (input.sessionId) {
      const sKey = sessionGrantKey(input.sessionId, endpoint, accountId, input.targetRuleId, skillsFpKey)
      if (this.sessionGrants.has(sKey)) {
        return { allowed: true, source: 'session-grant' }
      }
    }

    // 2. Check persisted fingerprint-bound always grant
    if (canAlways) {
      const grants = await this.loadPersistedGrants()
      const aKey = alwaysGrantKey(endpoint, accountId, input.targetRuleId, skillsFpKey)
      if (Object.hasOwn(grants.grants, aKey)) {
        return { allowed: true, source: 'always-grant' }
      }
    }

    if (input.signal?.aborted || this.disposed) return { allowed: false, reason: 'aborted' }

    // 3. Coalesce identical concurrent requests in the same session + target + skills fingerprint
    const coalesceKey = `${input.sessionId ?? ''}\0${endpoint}\0${accountId}\0${input.targetRuleId}\0${skillsFpKey}`
    let entry = [...this.pending.values()].find(item => !item.settled && !item.resolving && item.coalesceKey === coalesceKey)
    let createdNew = false
    if (!entry) {
      const now = Date.now()
      const id = randomUUID()
      const request: SkillAuthConsentRequest = {
        id,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        skills: input.skills.map(skill => ({ ...skill })),
        targetRuleId: input.targetRuleId,
        targetLabel: input.targetLabel,
        targetOrigin: input.targetOrigin,
        targetPathPrefix: input.targetPathPrefix,
        targetUrl: sanitizeConsentUrl(input.targetUrl),
        injectModes: [...input.injectModes],
        canAllowAlways: canAlways,
        createdAt: now,
        expiresAt: now + this.timeoutMs,
      }
      const created: PendingConsentEntry = {
        request,
        coalesceKey,
        hubEndpoint: endpoint,
        accountId,
        skillsFingerprintKey: skillsFpKey,
        targetRuleId: input.targetRuleId,
        waiters: new Set(),
        timer: setTimeout(() => {
          this.settleEntry(id, { allowed: false, reason: 'timeout' })
        }, this.timeoutMs),
        resolving: false,
        settled: false,
      }
      if (!this.hasWatchers()) {
        created.noClientTimer = setTimeout(() => {
          if (!this.hasWatchers()) {
            this.settleEntry(id, { allowed: false, reason: 'no-client' })
          }
        }, Math.min(this.noClientGraceMs, this.timeoutMs))
      }
      this.pending.set(id, created)
      entry = created
      createdNew = true
    }

    return await new Promise<ConsentOutcome>(resolve => {
      const onOutcome = (outcome: ConsentOutcome) => {
        input.signal?.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = () => {
        entry!.waiters.delete(onOutcome)
        if (entry!.waiters.size === 0 && !entry!.settled && !entry!.resolving) {
          this.settleEntry(entry!.request.id, { allowed: false, reason: 'aborted' })
        }
        resolve({ allowed: false, reason: 'aborted' })
      }
      entry!.waiters.add(onOutcome)
      if (input.signal) {
        if (input.signal.aborted) { onAbort(); return }
        input.signal.addEventListener('abort', onAbort, { once: true })
      }
      if (createdNew) this.notifyWatchers()
    })
  }

  /** Resolve one pending consent request after owner confirmation. */
  async resolve(id: string, decision: SkillAuthConsentDecision): Promise<boolean> {
    const entry = this.pending.get(id)
    if (!entry || entry.settled || entry.resolving) return false
    entry.resolving = true
    clearTimeout(entry.timer)
    if (entry.noClientTimer) clearTimeout(entry.noClientTimer)

    if (decision === 'deny') {
      this.settleEntry(id, { allowed: false, reason: 'denied' })
      return true
    }

    if (decision === 'allow-session') {
      if (entry.request.sessionId) {
        const sKey = sessionGrantKey(
          entry.request.sessionId,
          entry.hubEndpoint,
          entry.accountId,
          entry.targetRuleId,
          entry.skillsFingerprintKey,
        )
        this.sessionGrants.add(sKey)
      }
      this.settleEntry(id, { allowed: true, source: 'user-session' })
      return true
    }

    if (decision === 'allow-always') {
      if (entry.request.sessionId) {
        const sKey = sessionGrantKey(
          entry.request.sessionId,
          entry.hubEndpoint,
          entry.accountId,
          entry.targetRuleId,
          entry.skillsFingerprintKey,
        )
        this.sessionGrants.add(sKey)
      }
      try {
        if (entry.request.canAllowAlways) {
          await this.persistAlwaysGrant({
            hubEndpoint: entry.hubEndpoint,
            accountId: entry.accountId,
            skillsFingerprintKey: entry.skillsFingerprintKey,
            targetRuleId: entry.targetRuleId,
            createdAt: Date.now(),
          })
        }
      } finally {
        this.settleEntry(id, { allowed: true, source: entry.request.canAllowAlways ? 'user-always' : 'user-session' })
      }
      return true
    }

    entry.resolving = false
    return false
  }

  /** Clear in-memory session grants and abort pending prompts for one disposed session. */
  clearSession(sessionId: string): void {
    const prefix = `${sessionId}\0`
    for (const key of [...this.sessionGrants]) {
      if (key.startsWith(prefix)) this.sessionGrants.delete(key)
    }
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.request.sessionId === sessionId) {
        this.settleEntry(id, { allowed: false, reason: 'aborted' })
      }
    }
  }

  /** Clear all in-memory session grants and abort all pending prompts (on logout/expiry/account switch). */
  clearAllSessions(): void {
    this.sessionGrants.clear()
    for (const id of [...this.pending.keys()]) {
      this.settleEntry(id, { allowed: false, reason: 'aborted' })
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearAllSessions()
    this.watchers.clear()
  }

  private settleEntry(id: string, outcome: ConsentOutcome): void {
    const entry = this.pending.get(id)
    if (!entry || entry.settled) return
    entry.settled = true
    clearTimeout(entry.timer)
    if (entry.noClientTimer) clearTimeout(entry.noClientTimer)
    this.pending.delete(id)
    const waiters = [...entry.waiters]
    entry.waiters.clear()
    for (const notify of waiters) notify(outcome)
    this.notifyWatchers()
  }

  private notifyWatchers(): void {
    for (const listener of [...this.watchers]) {
      try { listener() } catch { /* listener failure must not break queue */ }
    }
  }

  private async loadPersistedGrants(): Promise<PersistedGrantsFile> {
    if (this.persistedGrants) return this.persistedGrants
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const stat = await lstat(this.grantsFilePath)
          if (stat.isSymbolicLink() || !stat.isFile()) {
            this.log?.('warn', 'skill_auth.grants.rejected_symlink', 'Refusing to read non-regular skill-auth-grants.json file.')
            this.persistedGrants = { version: 1, grants: {} }
            return this.persistedGrants
          }
          const raw = JSON.parse(await readFile(this.grantsFilePath, 'utf8'))
          const parsed = persistedGrantsFileSchema.safeParse(raw)
          if (!parsed.success) {
            this.log?.('warn', 'skill_auth.grants.corrupt', 'Ignoring malformed skill-auth-grants.json.')
            this.persistedGrants = { version: 1, grants: {} }
            return this.persistedGrants
          }
          this.persistedGrants = parsed.data
          return this.persistedGrants
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
          if (code !== 'ENOENT') {
            this.log?.('warn', 'skill_auth.grants.read_failed', 'Failed to read skill-auth-grants.json; defaulting to empty grants.')
          }
          this.persistedGrants = { version: 1, grants: {} }
          return this.persistedGrants
        } finally {
          this.loadPromise = undefined
        }
      })()
    }
    return this.loadPromise
  }

  private async persistAlwaysGrant(entry: PersistedGrantsFile['grants'][string]): Promise<void> {
    const key = alwaysGrantKey(entry.hubEndpoint, entry.accountId, entry.targetRuleId, entry.skillsFingerprintKey)
    const writeWork = this.writeTail.catch(() => undefined).then(async () => {
      const current = await this.loadPersistedGrants()
      const next: PersistedGrantsFile = {
        version: 1,
        grants: { ...current.grants, [key]: entry },
      }
      const dir = dirname(this.grantsFilePath)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      try {
        const existing = await lstat(this.grantsFilePath)
        if (existing.isSymbolicLink()) {
          throw new Error('Refusing to overwrite symlinked skill-auth-grants.json')
        }
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
        if (code !== 'ENOENT') throw error
      }
      const tempPath = join(dir, `.${CONSENT_GRANTS_FILENAME}-${randomUUID()}.tmp`)
      await writeFile(tempPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      await chmod(tempPath, 0o600)
      await rename(tempPath, this.grantsFilePath)
      await chmod(this.grantsFilePath, 0o600)
      this.persistedGrants = next
    })
    this.writeTail = writeWork
    await writeWork
  }
}
