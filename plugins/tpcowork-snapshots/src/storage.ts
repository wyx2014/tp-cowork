/** Disk reader and restorer for WorkBuddy-style `modify_backup_v2` turn snapshots. */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { RestoreSnapshotResult, SnapshotTurnSummary } from './remote.ts'
import { normalizePathKey } from './rules.ts'

export type SnapshotEntry =
  | { path: string; kind: 'absent'; capturedAt: string }
  | { path: string; kind: 'file'; snapshotFile: string; sha1: string; size: number; capturedAt: string }

export interface TurnMeta {
  sessionId: string
  turn: number
  cwd?: string
  updatedAt: string
  entries: Record<string, SnapshotEntry>
}

export function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_')
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** List all turns with persisted file snapshots for one session, sorted by turn ascending. */
export async function listSessionSnapshots(rootDir: string, sessionId: string): Promise<SnapshotTurnSummary[]> {
  const metaDir = join(rootDir, sanitizeSegment(sessionId), '.modify_backup_meta')
  let names: string[]
  try {
    names = await readdir(metaDir)
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const turns: SnapshotTurnSummary[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = JSON.parse(await readFile(join(metaDir, name), 'utf8')) as Partial<TurnMeta>
      if (typeof raw.turn !== 'number' || !raw.entries || typeof raw.entries !== 'object') continue
      const files = Object.values(raw.entries).map(entry => ({
        path: entry.path,
        name: basename(entry.path) || entry.path,
        kind: entry.kind,
        ...(entry.kind === 'file' ? { size: entry.size } : {}),
      }))
      if (files.length === 0) continue
      turns.push({ turn: raw.turn, updatedAt: raw.updatedAt ?? '', files })
    } catch {
      // Skip unreadable or partially written metadata files.
    }
  }
  return turns.sort((a, b) => a.turn - b.turn)
}

async function archivePreRollbackFile(filePath: string, fileHistoryDir: string, turn: number): Promise<void> {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  if (!info.isFile()) return

  await mkdir(fileHistoryDir, { recursive: true })
  const tempPath = join(fileHistoryDir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const hash = createHash('sha1')

  try {
    const read = createReadStream(filePath)
    read.on('data', (chunk: string | Buffer) => {
      hash.update(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    await pipeline(read, createWriteStream(tempPath))

    const sha1 = hash.digest('hex')
    const safeName = sanitizeSegment(basename(filePath) || 'file')
    const targetPath = join(fileHistoryDir, `${turn}-${sha1.slice(0, 8)}.${safeName}`)
    try {
      await stat(targetPath)
      await rm(tempPath, { force: true })
    } catch {
      await rename(tempPath, targetPath)
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => { })
    if (isMissing(error)) return
    throw error
  }
}

/**
 * Restore the workspace back to its state right before `turn`:
 * - Collects every persisted metadata file with `t >= turn` in ascending turn order.
 * - Keeps the earliest recorded entry per file path (the state immediately prior to the first
 *   mutation at or after `turn`), so each affected file is written/removed at most once.
 * - Before overwriting or deleting each workspace file, archives the current (pre-rollback)
 *   copy under `<sessionDir>/file-history/<turn>-<sha1-8>.<filename>` (mirroring WorkBuddy).
 * - `kind: 'file'` copies the saved snapshot file back over `entry.path`.
 * - `kind: 'absent'` deletes `entry.path` because the file did not exist before that turn.
 * - Moves reverted metadata `<t>.json` into `.modify_backup_meta/reverted/` (hiding them from
 *   the UI list) while preserving `modify_backup_v2/commits/<t>/` on disk for auditability.
 */
export async function restoreTurnSnapshot(rootDir: string, sessionId: string, turn: number): Promise<RestoreSnapshotResult> {
  const sessionDir = join(rootDir, sanitizeSegment(sessionId))
  const metaDir = join(sessionDir, '.modify_backup_meta')
  const fileHistoryDir = join(sessionDir, 'file-history')
  let names: string[]
  try {
    names = await readdir(metaDir)
  } catch (error) {
    if (isMissing(error)) return { restored: [], removed: [], revertedTurns: [] }
    throw error
  }

  const targetMetas: TurnMeta[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const meta = JSON.parse(await readFile(join(metaDir, name), 'utf8')) as TurnMeta
      if (typeof meta.turn === 'number' && meta.turn >= turn && meta.entries && typeof meta.entries === 'object') {
        targetMetas.push(meta)
      }
    } catch {
      // Skip unreadable metadata files.
    }
  }
  targetMetas.sort((a, b) => a.turn - b.turn)
  if (targetMetas.length === 0) {
    return { restored: [], removed: [], revertedTurns: [] }
  }

  const effective = new Map<string, { entry: SnapshotEntry; sourceTurn: number }>()
  for (const meta of targetMetas) {
    for (const entry of Object.values(meta.entries)) {
      const key = normalizePathKey(entry.path)
      if (!effective.has(key)) {
        effective.set(key, { entry, sourceTurn: meta.turn })
      }
    }
  }

  const restored: string[] = []
  const removed: string[] = []

  for (const { entry, sourceTurn } of effective.values()) {
    await archivePreRollbackFile(entry.path, fileHistoryDir, sourceTurn)
    if (entry.kind === 'absent') {
      await rm(entry.path, { force: true })
      removed.push(entry.path)
      continue
    }
    const snapDir = resolve(sessionDir, 'modify_backup_v2', 'commits', String(sourceTurn), 'snapshots')
    const source = resolve(snapDir, entry.snapshotFile)
    if (!source.startsWith(`${snapDir}${process.platform === 'win32' ? '\\' : '/'}`)) {
      throw new Error(`Invalid snapshot path: ${entry.snapshotFile}`)
    }
    await mkdir(dirname(entry.path), { recursive: true })
    await copyFile(source, entry.path)
    restored.push(entry.path)
  }

  const revertedDir = join(metaDir, 'reverted')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const revertedTurns = targetMetas.map(meta => meta.turn)
  await mkdir(revertedDir, { recursive: true })
  for (const revertedTurn of revertedTurns) {
    const srcMeta = join(metaDir, `${revertedTurn}.json`)
    const dstMeta = join(revertedDir, `${revertedTurn}.${stamp}.json`)
    try {
      await rename(srcMeta, dstMeta)
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }

  return { restored, removed, revertedTurns }
}

/**
 * Copy persisted snapshots for turns `< beforeTurn` (and the CAS `objects/` store)
 * from `fromSessionId` to `toSessionId` so a forked replacement session keeps its
 * earlier turns' rollback buttons intact.
 */
export async function migrateRemainingSnapshots(
  rootDir: string,
  fromSessionId: string,
  toSessionId: string,
  beforeTurn: number,
): Promise<number> {
  const fromDir = join(rootDir, sanitizeSegment(fromSessionId))
  const toDir = join(rootDir, sanitizeSegment(toSessionId))
  const fromMetaDir = join(fromDir, '.modify_backup_meta')

  let names: string[]
  try {
    names = await readdir(fromMetaDir)
  } catch (error) {
    if (isMissing(error)) {
      names = []
    } else {
      throw error
    }
  }

  const toMetaDir = join(toDir, '.modify_backup_meta')
  let migrated = 0

  for (const name of names) {
    if (!name.endsWith('.json')) continue
    let meta: TurnMeta
    try {
      meta = JSON.parse(await readFile(join(fromMetaDir, name), 'utf8')) as TurnMeta
    } catch {
      continue
    }
    if (typeof meta.turn !== 'number' || meta.turn >= beforeTurn) continue

    await mkdir(toMetaDir, { recursive: true })
    const updated: TurnMeta = { ...meta, sessionId: toSessionId }
    await writeFile(join(toMetaDir, `${meta.turn}.json`), JSON.stringify(updated, null, 2), 'utf8')

    const fromCommit = join(fromDir, 'modify_backup_v2', 'commits', String(meta.turn))
    const toCommit = join(toDir, 'modify_backup_v2', 'commits', String(meta.turn))
    try {
      await stat(fromCommit)
      await mkdir(dirname(toCommit), { recursive: true })
      await cp(fromCommit, toCommit, { recursive: true, force: true })
    } catch (error) {
      if (!isMissing(error)) throw error
    }
    migrated += 1
  }

  const fromObjects = join(fromDir, 'objects')
  const toObjects = join(toDir, 'objects')
  try {
    await stat(fromObjects)
    await cp(fromObjects, toObjects, { recursive: true, force: true })
  } catch (error) {
    if (!isMissing(error)) throw error
  }

  const fromSessionDir = join(fromDir, 'session-dir.json')
  const toSessionDir = join(toDir, 'session-dir.json')
  try {
    const parsed = JSON.parse(await readFile(fromSessionDir, 'utf8')) as Record<string, unknown>
    await mkdir(toDir, { recursive: true })
    await writeFile(toSessionDir, JSON.stringify({ ...parsed, sessionId: toSessionId }, null, 2), 'utf8')
  } catch (error) {
    if (!isMissing(error)) throw error
  }

  return migrated
}

/**
 * Durable queue of replaced session IDs whose files should be deleted on next Host startup
 * (DSH keeps opened sessions loaded until exit and only deletes unloaded persisted sessions).
 */
export class PendingSessionDeletes {
  constructor(private readonly filePath: string) { }

  async list(): Promise<Set<string>> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown
      if (!Array.isArray(raw)) return new Set()
      return new Set(raw.filter((item): item is string => typeof item === 'string' && item.length > 0))
    } catch (error) {
      if (isMissing(error)) return new Set()
      throw error
    }
  }

  async add(sessionId: string): Promise<void> {
    const items = await this.list()
    if (items.has(sessionId)) return
    items.add(sessionId)
    await this.replace([...items])
  }

  async replace(sessionIds: readonly string[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const unique = [...new Set(sessionIds.filter(Boolean))]
    await writeFile(this.filePath, JSON.stringify(unique, null, 2), 'utf8')
  }
}
