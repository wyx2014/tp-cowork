/**
 * Silent WorkBuddy-style file modification backup plugin for TP Cowork.
 *
 * Pure Host plugin — zero changes to deepseek-harness and no frontend UI.
 * Subscribes to public Cordis events (`fs/write-intent`, `fs/edit-intent`,
 * `tools/pre-execute`, `session/event`, `agent/turn-stopping`, `session/disposed`)
 * and stores full pre-mutation copies under:
 *
 *   <rootDir>/<sessionId>/
 *     ├── modify_backup_v2/commits/<turn>/snapshots/<sha1-8>.<filename>
 *     └── .modify_backup_meta/<turn>.json
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import z from '@deepseek-ai/schemastery'
import { snapshotsContribution, type RestoreSnapshotResult, type SnapshotTurnSummary } from './remote.ts'
import { listSessionSnapshots, restoreTurnSnapshot, sanitizeSegment, type SnapshotEntry, type TurnMeta } from './storage.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { tpcoworkSnapshots: SnapshotsService }
}

export const name = 'tpcowork-snapshots'
export const inject = ['fs']

export interface Config {
  /** Enable or disable silent pre-mutation snapshots. */
  enabled: boolean
  /** Optional custom root directory; defaults to `<dshHome>/snapshots`. */
  rootDir: string
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  rootDir: z.string().default(''),
})

interface SessionState {
  sessionId: string
  cwd?: string
  activeTurn: number
  pending: Promise<void>
  capturedByTurn: Map<number, Map<string, SnapshotEntry>>
}

export class SnapshotsService extends TypertRemoteService {
  static inject = ['typert']
  constructor(ctx: Context, private readonly rootDir: string) {
    super(ctx, 'tpcoworkSnapshots')
    ctx.typert.register(snapshotsContribution)
  }
  list(input: { sessionId: string }): Promise<SnapshotTurnSummary[]> {
    return listSessionSnapshots(this.rootDir, input.sessionId)
  }
  restore(input: { sessionId: string; turn: number }): Promise<RestoreSnapshotResult> {
    return restoreTurnSnapshot(this.rootDir, input.sessionId, input.turn)
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

async function copyAndHashFile(source: string, destinationDir: string): Promise<{ file: string; sha1: string; size: number } | undefined> {
  let info
  try {
    info = await stat(source)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
  if (!info.isFile()) return undefined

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

  ctx.inject(['typert'], typertCtx => {
    typertCtx.plugin(SnapshotsService, rootDir)
  })

  const sessions = new Map<Session, SessionState>()
  const actors = new WeakMap<object, { state: SessionState; turn: number }>()

  const getState = (session: Session): SessionState => {
    let state = sessions.get(session)
    if (state === undefined) {
      state = {
        sessionId: session.id,
        ...(session.header.cwd !== undefined ? { cwd: session.header.cwd } : {}),
        activeTurn: 0,
        pending: Promise.resolve(),
        capturedByTurn: new Map(),
      }
      sessions.set(session, state)
    }
    return state
  }

  const flushMeta = async (state: SessionState, turn: number): Promise<void> => {
    const map = state.capturedByTurn.get(turn)
    if (map === undefined || map.size === 0) return
    const metaDir = join(rootDir, sanitizeSegment(state.sessionId), '.modify_backup_meta')
    await mkdir(metaDir, { recursive: true })
    const meta: TurnMeta = {
      sessionId: state.sessionId,
      turn,
      ...(state.cwd !== undefined ? { cwd: state.cwd } : {}),
      updatedAt: new Date().toISOString(),
      entries: Object.fromEntries(map.entries()),
    }
    const metaPath = join(metaDir, `${turn}.json`)
    await writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8')
  }

  const enqueueCapture = (state: SessionState, turn: number, absPath: string): Promise<void> => {
    const task = state.pending.then(async () => {
      let map = state.capturedByTurn.get(turn)
      if (map === undefined) {
        map = new Map()
        state.capturedByTurn.set(turn, map)
      }
      // Keep the first pre-mutation snapshot for this path within the turn.
      if (map.has(absPath)) return

      const snapDir = join(rootDir, sanitizeSegment(state.sessionId), 'modify_backup_v2', 'commits', String(turn), 'snapshots')
      const capturedAt = new Date().toISOString()

      try {
        const copied = await copyAndHashFile(absPath, snapDir)
        if (copied === undefined) {
          map.set(absPath, { path: absPath, kind: 'absent', capturedAt })
        } else {
          map.set(absPath, {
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
      return
    }
    if (event.type === 'turn/end') {
      const state = sessions.get(session)
      if (state === undefined) return
      const turn = event.data.turn
      void state.pending.then(() => flushMeta(state, turn)).catch((error) => {
        ctx.logger.warn(`tpcowork-snapshots: failed to flush meta on turn/end: ${String(error)}`)
      })
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    if (session !== undefined) {
      const state = getState(session)
      actors.set(exec, { state, turn: state.activeTurn })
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

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    const state = sessions.get(agent.session)
    if (state === undefined) return
    await state.pending
    await flushMeta(state, turn)
  })

  ctx.on('session/disposed', (session) => {
    const state = sessions.get(session)
    if (state === undefined) return
    sessions.delete(session)
    void state.pending.catch(() => {})
  })
}
