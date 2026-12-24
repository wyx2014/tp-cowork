/**
 * WorkBuddy-aligned file modification backup plugin for TP Cowork.
 *
 * Pure Host plugin — zero changes to deepseek-harness.
 * Combines two capture paths:
 * 1. Fast path: intercepts `fs/write-intent` and `fs/edit-intent` for built-in file tools
 *    (covers files inside or outside the workspace).
 * 2. Workspace baseline diff: takes a SHA-1 content-addressed baseline at `turn/start` and
 *    diffs at `agent/turn-stopping` / `turn/end` to capture files created, modified, or deleted
 *    by external processes (Shell, Python scripts, LibreOffice, Playwright, etc.).
 *
 * Storage layout under `<rootDir>/<sessionId>/`:
 *   ├── objects/<sha1[0:2]>/<sha1>
 *   ├── modify_backup_v2/commits/<turn>/snapshots/<sha1-8>.<filename>
 *   └── .modify_backup_meta/<turn>.json
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-tools'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { snapshotsContribution, type RestoreSnapshotResult, type SessionDirResult, type SnapshotTurnSummary } from './remote.ts'
import {
  compileExclusionRules,
  DEFAULT_MAX_WORKSPACE_FILES,
  DEFAULT_THRESHOLD_MB,
  normalizePathKey,
  shouldExcludePath,
  type ExclusionRules,
} from './rules.ts'
import { buildSessionDirInstruction, loadOrCreateSessionDir, readSessionDir } from './session-dir.ts'
import {
  listSessionSnapshots,
  migrateRemainingSnapshots,
  PendingSessionDeletes,
  restoreTurnSnapshot,
  sanitizeSegment,
  type SnapshotEntry,
  type TurnMeta,
} from './storage.ts'
import {
  captureBaseline,
  diffWorkspaceToTurn,
  materializeSnapshotFromObject,
  type BaselineMap,
} from './workspace.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { tpcoworkSnapshots: SnapshotsService }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tpcowork-snapshots': { kind: 'tpcowork-snapshots' } & ContextFormed
  }
}

export const name = 'tpcowork-snapshots'
export const inject = ['fs']

export interface Config {
  /** Enable or disable silent pre-mutation snapshots. */
  enabled: boolean
  /** Optional custom root directory; defaults to `<dshHome>/snapshots`. */
  rootDir: string
  /** Allocate a dedicated `YYYY_MM_DD_HH-mm-ss` output folder per session inside the workspace. */
  sessionSubdir: boolean
  /** Capture workspace-wide changes made by Shell/Python/external tools via baseline diffing. */
  captureWorkspace: boolean
  /** Maximum single file size (MiB) eligible for backup. Defaults to 100 MiB (matching WorkBuddy). */
  thresholdMb: number
  /** Safety cap on workspace file count per scan; exceeding it falls back to file-tool hooks only. */
  maxWorkspaceFiles: number
  /** Additional relative glob patterns or absolute paths to exclude from backup. */
  excludePatterns: string[]
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  rootDir: z.string().default(''),
  sessionSubdir: z.boolean().default(true),
  captureWorkspace: z.boolean().default(true),
  thresholdMb: z.number().default(DEFAULT_THRESHOLD_MB),
  maxWorkspaceFiles: z.number().default(DEFAULT_MAX_WORKSPACE_FILES),
  excludePatterns: z.array(z.string()).default([]),
})

interface SessionState {
  sessionId: string
  cwd?: string
  scanRoot: string | undefined
  scanRules: ExclusionRules
  eligibleForWorkspace: boolean
  activeTurn: number
  pending: Promise<void>
  baselineReady: Promise<void>
  baseline: BaselineMap | undefined
  workspaceTruncated: boolean
  truncatedWarned: boolean
  capturedByTurn: Map<number, Map<string, SnapshotEntry>>
  settledTurns: Set<number>
}

interface SnapshotsServiceOptions {
  rootDir: string
  onRestored: (sessionId: string, turn: number) => void
}

export class SnapshotsService extends TypertRemoteService {
  static inject = ['typert']
  private readonly rootDir: string
  private readonly onRestored: (sessionId: string, turn: number) => void
  private readonly pendingDeletes = new PendingSessionDeletes(join(resolveDshHome(), 'tpcowork', 'snapshots-pending-delete.json'))

  constructor(ctx: Context, options: SnapshotsServiceOptions) {
    super(ctx, 'tpcoworkSnapshots')
    this.rootDir = options.rootDir
    this.onRestored = options.onRestored
    ctx.typert.register(snapshotsContribution)
    void Promise.resolve().then(() => this.drainPendingDeletes()).catch((error: unknown) => {
      ctx.logger.warn(`tpcowork-snapshots: deferred session cleanup failed: ${String(error)}`)
    })
  }

  private async drainPendingDeletes(): Promise<void> {
    const persistence = this.ctx.get('sessionPersistence')
    const sessions = this.ctx.get('sessions')
    const registry = this.ctx.get('workspaceRegistry')
    if (persistence === undefined) return
    const deferred = await this.pendingDeletes.list()
    if (deferred.size === 0) return
    const kept: string[] = []
    for (const id of deferred) {
      const sid = id as SessionId
      if (sessions?.get(sid) !== undefined) {
        kept.push(id)
        continue
      }
      try {
        if (registry !== undefined) {
          for (const workspace of registry.list()) {
            if (workspace.sessionIds.includes(sid)) {
              try { await workspace.detachSession(sid) } catch { /* best-effort */ }
            }
          }
        }
        const snapshot = await persistence.stat(sid)
        if (snapshot !== undefined) {
          await persistence.delete(sid, { expectedRevision: snapshot.revision })
        }
        try { this.ctx.emit('api-session/removed', sid) } catch { /* best-effort */ }
      } catch {
        kept.push(id)
      }
    }
    await this.pendingDeletes.replace(kept)
  }

  private async hideAndQueueDelete(sessionId: string): Promise<void> {
    const registry = this.ctx.get('workspaceRegistry')
    const sid = sessionId as SessionId
    if (registry !== undefined) {
      for (const workspace of registry.list()) {
        if (workspace.sessionIds.includes(sid)) {
          try { await workspace.detachSession(sid) } catch { /* best-effort */ }
        }
      }
    }
    try {
      this.ctx.emit('api-session/removed', sid)
    } catch { /* best-effort */ }
    await this.pendingDeletes.add(sessionId).catch(() => {})
  }

  private async findRollbackBoundary(sessionId: string, targetTurn: number): Promise<{
    atSeq: number | undefined
    title: string | undefined
    workspaceId: string | undefined
  }> {
    const sid = sessionId as SessionId
    const registry = this.ctx.get('workspaceRegistry')
    const workspaceId = registry?.list().find(workspace => workspace.sessionIds.includes(sid))?.id

    let title: string | undefined
    let atSeq: number | undefined
    const query = this.ctx.get('sessionQuery')
    if (query !== undefined) {
      try {
        using observed = await query.observeSession(sid)
        const titleProj = (observed.projections?.values as Record<string, unknown> | undefined)?.title
        if (typeof titleProj === 'string' && titleProj.trim() !== '') {
          title = titleProj
        } else if (typeof titleProj === 'object' && titleProj !== null) {
          const nested = (titleProj as { title?: unknown }).title
          if (typeof nested === 'string' && nested.trim() !== '') title = nested
        }
        if (targetTurn > 1) {
          for (const event of observed.events) {
            if (event.type === 'turn/end' && typeof event.data.turn === 'number' && event.data.turn < targetTurn) {
              atSeq = event.seq
            }
          }
        }
      } catch (error) {
        this.ctx.logger.warn(`tpcowork-snapshots: could not observe session ${sessionId} for rollback cut: ${String(error)}`)
      }
    }

    return { atSeq, title, workspaceId }
  }

  list(input: { sessionId: string }): Promise<SnapshotTurnSummary[]> {
    return listSessionSnapshots(this.rootDir, input.sessionId)
  }

  async sessionDir(input: { sessionId: string }): Promise<SessionDirResult> {
    return { sessionDir: await readSessionDir(this.rootDir, input.sessionId) }
  }

  async restore(input: { sessionId: string; turn: number }): Promise<RestoreSnapshotResult> {
    const { atSeq, title, workspaceId } = await this.findRollbackBoundary(input.sessionId, input.turn)
    const result = await restoreTurnSnapshot(this.rootDir, input.sessionId, input.turn)
    this.onRestored(input.sessionId, input.turn)

    const controller = this.ctx.get('sessionController')
    if (controller === undefined) {
      return { ...result, ...(workspaceId !== undefined ? { workspaceId } : {}) }
    }

    if (atSeq !== undefined) {
      try {
        const forked = await controller.fork({ sessionId: input.sessionId as SessionId, atSeq })
        if (title !== undefined) {
          try { await controller.rename({ sessionId: forked.sessionId, title }) } catch { /* best-effort */ }
        }
        await migrateRemainingSnapshots(this.rootDir, input.sessionId, forked.sessionId, input.turn)
        await this.hideAndQueueDelete(input.sessionId)
        return {
          ...result,
          replacementSessionId: forked.sessionId,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
        }
      } catch (error) {
        this.ctx.logger.warn(`tpcowork-snapshots: file restore succeeded, but session rewind failed for ${input.sessionId}: ${String(error)}`)
        return { ...result, ...(workspaceId !== undefined ? { workspaceId } : {}) }
      }
    }

    // Rolling back turn 1 (or no earlier completed turn exists): hide old session so UI opens a fresh blank session.
    try {
      await this.hideAndQueueDelete(input.sessionId)
      return {
        ...result,
        replacementSessionId: null,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
      }
    } catch (error) {
      this.ctx.logger.warn(`tpcowork-snapshots: failed to clear rolled-back first-turn session ${input.sessionId}: ${String(error)}`)
      return { ...result, ...(workspaceId !== undefined ? { workspaceId } : {}) }
    }
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

function isTopLevelSession(session: Session): boolean {
  const { origin, delegationDepth } = session.header
  return origin !== 'subagent' && (delegationDepth ?? 0) === 0
}

async function copyAndHashFile(
  source: string,
  destinationDir: string,
  maxBytes: number,
): Promise<{ file: string; sha1: string; size: number } | { skipped: 'too-large' } | undefined> {
  let info
  try {
    info = await stat(source)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
  if (!info.isFile()) return undefined
  if (info.size > maxBytes) return { skipped: 'too-large' }

  await mkdir(destinationDir, { recursive: true })
  const tempPath = join(destinationDir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const hash = createHash('sha1')
  let size = 0

  try {
    const read = createReadStream(source)
    read.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      hash.update(buf)
      size += buf.length
    })
    await pipeline(read, createWriteStream(tempPath))

    const sha1 = hash.digest('hex')
    const safeName = sanitizeSegment(basename(source) || 'file')
    const finalName = `${sha1.slice(0, 8)}.${safeName}`
    const finalPath = join(destinationDir, finalName)

    try {
      await stat(finalPath)
      // Content-identical snapshot already exists in this turn directory.
      await rm(tempPath, { force: true })
    } catch {
      await rename(tempPath, finalPath)
    }

    return { file: finalName, sha1, size }
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) {
    ctx.logger.info('tpcowork-snapshots: disabled by config')
    return
  }

  const rootDir = config.rootDir.trim() !== ''
    ? config.rootDir.trim()
    : join(resolveDshHome(), 'snapshots')
  const maxBytes = Math.max(1, config.thresholdMb) * 1024 * 1024
  const maxFiles = Math.max(1, Math.floor(config.maxWorkspaceFiles))
  const rules = compileExclusionRules({
    excludeRoots: [rootDir],
    excludePatterns: config.excludePatterns,
  })

  const sessions = new Map<Session, SessionState>()
  const sessionsById = new Map<string, SessionState>()
  const actors = new WeakMap<object, { state: SessionState; turn: number }>()
  const sessionDirInjected = new WeakSet<Session>()

  const hasInjectedSessionDir = (session: Session): boolean => {
    if (sessionDirInjected.has(session)) return true
    for (const event of session.snapshotEvents()) {
      if (event.type === 'user/message' && event.data.source.kind === 'tpcowork-snapshots') {
        sessionDirInjected.add(session)
        return true
      }
    }
    return false
  }

  const onRestored = (sessionId: string, revertedFromTurn: number): void => {
    const state = sessionsById.get(sessionId)
    if (state === undefined) return
    for (const turn of [...state.capturedByTurn.keys()]) {
      if (turn >= revertedFromTurn) state.capturedByTurn.delete(turn)
    }
    for (const turn of [...state.settledTurns]) {
      if (turn >= revertedFromTurn) state.settledTurns.delete(turn)
    }
    state.baseline = undefined
    state.workspaceTruncated = false
  }

  ctx.inject(['typert'], typertCtx => {
    typertCtx.plugin(SnapshotsService, { rootDir, onRestored })
  })

  const getState = (session: Session): SessionState => {
    let state = sessions.get(session)
    if (state === undefined) {
      const cwd = session.header.cwd
      state = {
        sessionId: session.id,
        ...(cwd !== undefined ? { cwd } : {}),
        scanRoot: undefined,
        scanRules: rules,
        eligibleForWorkspace: config.captureWorkspace && cwd !== undefined && isTopLevelSession(session),
        activeTurn: 0,
        pending: Promise.resolve(),
        baselineReady: Promise.resolve(),
        baseline: undefined,
        workspaceTruncated: false,
        truncatedWarned: false,
        capturedByTurn: new Map(),
        settledTurns: new Set(),
      }
      sessions.set(session, state)
      sessionsById.set(session.id, state)
    }
    return state
  }

  const sessionDirFor = (state: SessionState): string => join(rootDir, sanitizeSegment(state.sessionId))
  const objectsDirFor = (state: SessionState): string => join(sessionDirFor(state), 'objects')
  const snapDirFor = (state: SessionState, turn: number): string =>
    join(sessionDirFor(state), 'modify_backup_v2', 'commits', String(turn), 'snapshots')

  const getTurnMap = (state: SessionState, turn: number): Map<string, SnapshotEntry> => {
    let map = state.capturedByTurn.get(turn)
    if (map === undefined) {
      map = new Map()
      state.capturedByTurn.set(turn, map)
    }
    return map
  }

  const flushMeta = async (state: SessionState, turn: number): Promise<void> => {
    const map = state.capturedByTurn.get(turn)
    if (map === undefined || map.size === 0) return
    const metaDir = join(sessionDirFor(state), '.modify_backup_meta')
    await mkdir(metaDir, { recursive: true })
    const meta: TurnMeta = {
      sessionId: state.sessionId,
      turn,
      ...(state.cwd !== undefined ? { cwd: state.cwd } : {}),
      updatedAt: new Date().toISOString(),
      entries: Object.fromEntries([...map.values()].map(entry => [entry.path, entry])),
    }
    await writeFile(join(metaDir, `${turn}.json`), JSON.stringify(meta, null, 2), 'utf8')
  }

  const startTurnBaseline = (state: SessionState, turn: number): void => {
    if (!state.eligibleForWorkspace || state.cwd === undefined) return
    const cwd = state.cwd
    const objectsDir = objectsDirFor(state)
    const task = state.pending.then(async () => {
      try {
        if (state.scanRoot === undefined) {
          if (config.sessionSubdir) {
            const record = await loadOrCreateSessionDir(rootDir, state.sessionId, cwd)
            state.scanRoot = record.sessionDir
            state.scanRules = rules
          } else {
            state.scanRoot = cwd
            state.scanRules = compileExclusionRules({
              excludeRoots: [rootDir],
              excludePatterns: config.excludePatterns,
              excludeTimestampSubdirsOf: cwd,
            })
          }
        }
        const scanRoot = state.scanRoot
        const result = await captureBaseline(scanRoot, state.baseline, objectsDir, state.scanRules, { maxBytes, maxFiles })
        state.baseline = result.baseline
        state.workspaceTruncated = result.truncated
        if (result.truncated && !state.truncatedWarned) {
          state.truncatedWarned = true
          ctx.logger.warn(
            `tpcowork-snapshots: scan root ${scanRoot} exceeds ${maxFiles} files; falling back to file-tool hooks only`,
          )
        }
        if (result.skippedLarge.length > 0) {
          ctx.logger.info(
            `tpcowork-snapshots: skipped ${result.skippedLarge.length} file(s) > ${config.thresholdMb} MiB at turn ${turn} start`,
          )
        }
      } catch (error) {
        ctx.logger.warn(`tpcowork-snapshots: baseline capture failed (turn ${turn}): ${String(error)}`)
      }
    })
    state.baselineReady = task
    state.pending = task
  }

  const settleTurn = async (state: SessionState, turn: number): Promise<void> => {
    if (state.settledTurns.has(turn)) return
    state.settledTurns.add(turn)

    await state.pending
    if (!state.eligibleForWorkspace || state.scanRoot === undefined || state.workspaceTruncated || state.baseline === undefined) {
      await flushMeta(state, turn)
      return
    }

    const scanRoot = state.scanRoot
    const objectsDir = objectsDirFor(state)
    const snapDir = snapDirFor(state, turn)
    const prevBaseline = state.baseline
    try {
      const diff = await diffWorkspaceToTurn(scanRoot, prevBaseline, objectsDir, state.scanRules, { maxBytes, maxFiles })
      if (diff.truncated) {
        state.workspaceTruncated = true
        if (!state.truncatedWarned) {
          state.truncatedWarned = true
          ctx.logger.warn(
            `tpcowork-snapshots: scan root ${scanRoot} exceeded ${maxFiles} files during turn ${turn} diff; skipping workspace diff`,
          )
        }
      } else {
        state.baseline = diff.nextBaseline
        const map = getTurnMap(state, turn)
        const capturedAt = new Date().toISOString()

        for (const change of diff.changes) {
          const key = normalizePathKey(change.path)
          // Preserve earlier fast-path pre-mutation snapshot if already recorded.
          if (map.has(key)) continue
          if (change.kind === 'absent') {
            map.set(key, { path: change.path, kind: 'absent', capturedAt })
            continue
          }
          try {
            const snapshotFile = await materializeSnapshotFromObject(objectsDir, change.sha1, snapDir, change.path)
            map.set(key, {
              path: change.path,
              kind: 'file',
              snapshotFile,
              sha1: change.sha1,
              size: change.size,
              capturedAt,
            })
          } catch (error) {
            ctx.logger.warn(`tpcowork-snapshots: failed to materialize snapshot for ${change.path}: ${String(error)}`)
          }
        }
      }
      if (diff.skippedLarge.length > 0) {
        ctx.logger.info(
          `tpcowork-snapshots: skipped ${diff.skippedLarge.length} file(s) > ${config.thresholdMb} MiB at turn ${turn} end`,
        )
      }
    } catch (error) {
      ctx.logger.warn(`tpcowork-snapshots: workspace diff failed (turn ${turn}): ${String(error)}`)
    }

    await flushMeta(state, turn)
  }

  const enqueueCapture = (state: SessionState, turn: number, absPath: string): Promise<void> => {
    if (shouldExcludePath(absPath, state.cwd, rules)) return Promise.resolve()
    const key = normalizePathKey(absPath)
    const task = state.pending.then(async () => {
      const map = getTurnMap(state, turn)
      // Keep the first pre-mutation snapshot for this path within the turn.
      if (map.has(key)) return

      const snapDir = snapDirFor(state, turn)
      const capturedAt = new Date().toISOString()

      try {
        const copied = await copyAndHashFile(absPath, snapDir, maxBytes)
        if (copied === undefined) {
          map.set(key, { path: absPath, kind: 'absent', capturedAt })
        } else if ('skipped' in copied) {
          ctx.logger.info(`tpcowork-snapshots: skipped ${absPath} (> ${config.thresholdMb} MiB)`)
          return
        } else {
          map.set(key, {
            path: absPath,
            kind: 'file',
            snapshotFile: copied.file,
            sha1: copied.sha1,
            size: copied.size,
            capturedAt,
          })
        }
        await flushMeta(state, turn)
      } catch (error) {
        ctx.logger.warn(`tpcowork-snapshots: failed to snapshot ${absPath} (turn ${turn}): ${String(error)}`)
      }
    })
    state.pending = task
    return task
  }

  const captureIntent = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    if (actor === undefined) return
    const binding = actors.get(actor)
    if (binding === undefined) return
    const absPath = ctx.fs.processPath(target)
    await enqueueCapture(binding.state, binding.turn, absPath)
  }

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      const state = getState(session)
      state.activeTurn = event.data.turn
      state.settledTurns.delete(event.data.turn)
      startTurnBaseline(state, event.data.turn)
      return
    }
    if (event.type === 'turn/end') {
      const state = sessions.get(session)
      if (state === undefined) return
      const turn = event.data.turn
      void settleTurn(state, turn).catch((error) => {
        ctx.logger.warn(`tpcowork-snapshots: failed to settle turn ${turn} on turn/end: ${String(error)}`)
      })
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    if (session !== undefined) {
      const state = getState(session)
      actors.set(exec, { state, turn: state.activeTurn })
      await state.baselineReady
    }
    return next()
  })

  ctx.on('fs/write-intent', async (target, actor, next) => {
    const intent = await next()
    await captureIntent(target, actor)
    return intent
  }, { prepend: true })

  ctx.on('fs/edit-intent', async (target, actor, next) => {
    const intent = await next()
    await captureIntent(target, actor)
    return intent
  }, { prepend: true })

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (!config.sessionSubdir) return decision
    if (decision.kind === 'reject' || (step === 1 && (decision.handledLocally || decision.messages.length === 0))) {
      return decision
    }
    const session = agent.session
    const cwd = session.header.cwd
    if (cwd === undefined || !isTopLevelSession(session) || hasInjectedSessionDir(session)) {
      return decision
    }
    signal.throwIfAborted()
    let record
    try {
      record = await loadOrCreateSessionDir(rootDir, session.id, cwd)
    } catch (error) {
      ctx.logger.warn(`tpcowork-snapshots: failed to allocate session subdir for ${session.id}: ${String(error)}`)
      return decision
    }
    signal.throwIfAborted()
    sessionDirInjected.add(session)
    const message = createUserMessage({
      content: [{ type: 'text', text: buildSessionDirInstruction(record) }],
      source: { kind: 'tpcowork-snapshots', form: 'instructions' },
    })
    const lastClaimed = decision.messages.findLastIndex(entry => messages.includes(entry))
    return { ...decision, messages: decision.messages.toSpliced(lastClaimed + 1, 0, message) }
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    const state = sessions.get(agent.session)
    if (state === undefined) return
    await settleTurn(state, turn)
  })

  ctx.on('session/disposed', (session) => {
    const state = sessions.get(session)
    if (state === undefined) return
    sessions.delete(session)
    sessionsById.delete(session.id)
    void state.pending.catch(() => {})
  })
}
