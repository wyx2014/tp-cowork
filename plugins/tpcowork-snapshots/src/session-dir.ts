/**
 * Plugin-side per-session timestamped output directory (`YYYY_MM_DD_HH-mm-ss[-N]`).
 *
 * Keeps the harness `session.header.cwd` untouched (equal to `workspace.path` so
 * `WorkspaceEntity.attachSession` and all upstream contracts stay intact) while
 * allocating a dedicated timestamped subfolder inside the workspace for each
 * top-level session and guiding the model to place newly created artifacts there.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { sanitizeSegment } from './storage.ts'

export interface SessionDirRecord {
  sessionId: string
  workspaceRoot: string
  sessionDir: string
  folderName: string
  createdAt: string
}

export const SESSION_DIR_FILENAME = 'session-dir.json'

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

export function formatSessionTimestamp(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}_${pad(date.getMonth() + 1)}_${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
}

/** Allocate a fresh `<workspaceRoot>/YYYY_MM_DD_HH-mm-ss[-N]` directory on disk. */
export async function allocateSessionSubdir(workspaceRoot: string, now: Date = new Date()): Promise<string> {
  const stamp = formatSessionTimestamp(now)
  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    const candidate = join(workspaceRoot, suffix === 1 ? stamp : `${stamp}-${suffix}`)
    try {
      await stat(candidate)
    } catch {
      await mkdir(candidate, { recursive: true })
      return candidate
    }
  }
  const fallback = join(workspaceRoot, `${stamp}-${randomUUID().slice(0, 8)}`)
  await mkdir(fallback, { recursive: true })
  return fallback
}

/**
 * Load the persisted timestamped directory for `sessionId`, or allocate and persist a new one
 * under `workspaceRoot`. Idempotent across restarts and multiple steps.
 */
export async function loadOrCreateSessionDir(
  rootDir: string,
  sessionId: string,
  workspaceRoot: string,
  now?: Date,
): Promise<SessionDirRecord> {
  const sessionRoot = join(rootDir, sanitizeSegment(sessionId))
  const recordPath = join(sessionRoot, SESSION_DIR_FILENAME)

  try {
    const parsed = JSON.parse(await readFile(recordPath, 'utf8')) as Partial<SessionDirRecord>
    if (
      typeof parsed.sessionDir === 'string'
      && parsed.sessionDir.length > 0
      && typeof parsed.workspaceRoot === 'string'
      && parsed.workspaceRoot === workspaceRoot
    ) {
      await mkdir(parsed.sessionDir, { recursive: true })
      return {
        sessionId,
        workspaceRoot,
        sessionDir: parsed.sessionDir,
        folderName: parsed.folderName ?? basename(parsed.sessionDir),
        createdAt: parsed.createdAt ?? new Date().toISOString(),
      }
    }
  } catch (error) {
    if (!isMissing(error)) {
      // Fall through to re-create if metadata file is corrupted.
    }
  }

  const sessionDir = await allocateSessionSubdir(workspaceRoot, now)
  const record: SessionDirRecord = {
    sessionId,
    workspaceRoot,
    sessionDir,
    folderName: basename(sessionDir),
    createdAt: (now ?? new Date()).toISOString(),
  }
  await mkdir(sessionRoot, { recursive: true })
  await writeFile(recordPath, JSON.stringify(record, null, 2), 'utf8')
  return record
}

/**
 * Read the persisted timestamped directory for `sessionId` if it exists on disk.
 * Returns `null` when the session has no dedicated subfolder (e.g. legacy or blank sessions).
 */
export async function readSessionDir(rootDir: string, sessionId: string): Promise<string | null> {
  const recordPath = join(rootDir, sanitizeSegment(sessionId), SESSION_DIR_FILENAME)
  try {
    const parsed = JSON.parse(await readFile(recordPath, 'utf8')) as Partial<SessionDirRecord>
    if (typeof parsed.sessionDir !== 'string' || parsed.sessionDir.length === 0) return null
    const info = await stat(parsed.sessionDir)
    return info.isDirectory() ? parsed.sessionDir : null
  } catch {
    return null
  }
}

/** Build the model-facing instruction placing this session's new outputs in its timestamped folder. */
export function buildSessionDirInstruction(record: SessionDirRecord): string {
  return [
    `[Session Output Directory]`,
    `This session has a dedicated output folder inside the workspace: \`${record.sessionDir}\` (relative: \`${record.folderName}/\`).`,
    `- Place all newly created files, scripts, images, reports, and deliverables for this session inside \`${record.sessionDir}\` by default.`,
    `- Only read or edit files outside \`${record.sessionDir}\` when the user explicitly refers to an existing file elsewhere in the workspace.`,
  ].join('\n')
}

