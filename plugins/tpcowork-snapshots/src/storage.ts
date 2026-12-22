/** Disk reader and restorer for WorkBuddy-style `modify_backup_v2` turn snapshots. */
import { copyFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { RestoreSnapshotResult, SnapshotTurnSummary } from './remote.ts'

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

/**
 * Restore the workspace back to its state right before `turn`:
 * - Collects every persisted metadata file with `t >= turn` in ascending turn order.
 * - Keeps the earliest recorded entry per file path (the state immediately prior to the first
 *   mutation at or after `turn`), so each affected file is written/removed at most once.
 * - `kind: 'file'` copies the saved snapshot file back over `entry.path`.
 * - `kind: 'absent'` deletes `entry.path` because the file did not exist before that turn.
 * - Removes metadata and snapshot directories for all reverted turns (`t >= turn`).
 */
export async function restoreTurnSnapshot(rootDir: string, sessionId: string, turn: number): Promise<RestoreSnapshotResult> {
  const sessionDir = join(rootDir, sanitizeSegment(sessionId))
  const metaDir = join(sessionDir, '.modify_backup_meta')
  const names = await readdir(metaDir)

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
    throw new Error(`No snapshot metadata found for turn >= ${turn}`)
  }

  const effective = new Map<string, { entry: SnapshotEntry; sourceTurn: number }>()
  for (const meta of targetMetas) {
    for (const entry of Object.values(meta.entries)) {
      if (!effective.has(entry.path)) {
        effective.set(entry.path, { entry, sourceTurn: meta.turn })
      }
    }
  }

  const restored: string[] = []
  const removed: string[] = []

  for (const { entry, sourceTurn } of effective.values()) {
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

  const revertedTurns = targetMetas.map(meta => meta.turn)
  for (const revertedTurn of revertedTurns) {
    await rm(join(metaDir, `${revertedTurn}.json`), { force: true })
    await rm(join(sessionDir, 'modify_backup_v2', 'commits', String(revertedTurn)), { recursive: true, force: true })
  }

  return { restored, removed, revertedTurns }
}
