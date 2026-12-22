/**
 * Workspace directory baseline scanner and SHA-1 content-addressed object store.
 *
 * Captures files mutated by external processes (Shell, Python scripts, LibreOffice,
 * Playwright, etc.) that bypass DSH's `fs/write-intent` and `fs/edit-intent` hooks.
 * Objects stored in `<sessionDir>/objects/<sha1[0:2]>/<sha1>` are independent copies
 * so in-place overwrites on NTFS cannot mutate backed-up contents.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, link, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { shouldExcludePath, type ExclusionRules } from './rules.ts'
import { sanitizeSegment } from './storage.ts'

export interface BaselineEntry {
  size: number
  mtimeMs: number
  sha1: string
}

export type BaselineMap = Map<string, BaselineEntry>

export interface ScannedFile {
  path: string
  size: number
  mtimeMs: number
}

export interface ScanResult {
  files: ScannedFile[]
  truncated: boolean
}

export type WorkspaceDiffEntry =
  | { path: string; kind: 'absent' }
  | { path: string; kind: 'file'; sha1: string; size: number }

export interface WorkspaceDiffResult {
  changes: WorkspaceDiffEntry[]
  nextBaseline: BaselineMap
  truncated: boolean
  skippedLarge: string[]
}

export interface BaselineResult {
  baseline: BaselineMap
  truncated: boolean
  skippedLarge: string[]
}

export interface WorkspaceScanOptions {
  maxBytes: number
  maxFiles: number
}

function isIgnorableFsError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR' || code === 'ELOOP'
}

export function objectPathFor(objectsDir: string, sha1: string): string {
  return join(objectsDir, sha1.slice(0, 2), sha1)
}

export async function computeFileSha1(filePath: string): Promise<{ sha1: string; size: number }> {
  const hash = createHash('sha1')
  let size = 0
  const stream = createReadStream(filePath)
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    hash.update(buf)
    size += buf.length
  }
  return { sha1: hash.digest('hex'), size }
}

/**
 * Copy `sourcePath` into the content-addressed `objectsDir` if not already present.
 * Returns `skipped: 'too-large'` when exceeding `maxBytes`, or `undefined` when missing.
 */
export async function ensureObject(
  sourcePath: string,
  objectsDir: string,
  maxBytes: number,
): Promise<{ sha1: string; size: number } | { skipped: 'too-large' } | undefined> {
  let info
  try {
    info = await stat(sourcePath)
  } catch (error) {
    if (isIgnorableFsError(error)) return undefined
    throw error
  }
  if (!info.isFile()) return undefined
  if (info.size > maxBytes) return { skipped: 'too-large' }

  const tmpDir = join(objectsDir, '.tmp')
  await mkdir(tmpDir, { recursive: true })
  const tempPath = join(tmpDir, `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const hash = createHash('sha1')
  let size = 0

  try {
    const read = createReadStream(sourcePath)
    read.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      hash.update(buf)
      size += buf.length
    })
    await pipeline(read, createWriteStream(tempPath))

    const sha1 = hash.digest('hex')
    const targetPath = objectPathFor(objectsDir, sha1)
    try {
      await stat(targetPath)
      await rm(tempPath, { force: true })
    } catch {
      await mkdir(join(objectsDir, sha1.slice(0, 2)), { recursive: true })
      await rename(tempPath, targetPath)
    }
    return { sha1, size }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    if (isIgnorableFsError(error)) return undefined
    throw error
  }
}

/** Recursively list regular files in `cwd`, skipping symlinks and excluded paths. */
export async function scanWorkspace(
  cwd: string,
  rules: ExclusionRules,
  maxFiles: number,
): Promise<ScanResult> {
  const files: ScannedFile[] = []
  const queue: string[] = [cwd]
  let truncated = false

  while (queue.length > 0) {
    const currentDir = queue.pop()!
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch (error) {
      if (isIgnorableFsError(error)) continue
      throw error
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const fullPath = join(currentDir, entry.name)
      if (shouldExcludePath(fullPath, cwd, rules)) continue

      if (entry.isDirectory()) {
        queue.push(fullPath)
        continue
      }
      if (!entry.isFile()) continue

      let info
      try {
        info = await stat(fullPath)
      } catch (error) {
        if (isIgnorableFsError(error)) continue
        throw error
      }
      if (!info.isFile()) continue

      files.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs })
      if (files.length >= maxFiles) {
        truncated = true
        return { files, truncated }
      }
    }
  }

  return { files, truncated }
}

/**
 * Build or refresh the workspace baseline before a turn starts.
 * Unchanged files (same `size` and `mtimeMs`) reuse their previous SHA-1 without re-hashing.
 */
export async function captureBaseline(
  cwd: string,
  prevBaseline: BaselineMap | undefined,
  objectsDir: string,
  rules: ExclusionRules,
  options: WorkspaceScanOptions,
): Promise<BaselineResult> {
  const scan = await scanWorkspace(cwd, rules, options.maxFiles)
  if (scan.truncated) {
    return { baseline: new Map(), truncated: true, skippedLarge: [] }
  }

  const baseline: BaselineMap = new Map()
  const skippedLarge: string[] = []

  for (const file of scan.files) {
    const prev = prevBaseline?.get(file.path)
    if (prev !== undefined && prev.size === file.size && prev.mtimeMs === file.mtimeMs) {
      baseline.set(file.path, prev)
      continue
    }
    const stored = await ensureObject(file.path, objectsDir, options.maxBytes)
    if (stored === undefined) continue
    if ('skipped' in stored) {
      skippedLarge.push(file.path)
      continue
    }
    baseline.set(file.path, { size: stored.size, mtimeMs: file.mtimeMs, sha1: stored.sha1 })
  }

  return { baseline, truncated: false, skippedLarge }
}

/**
 * Compare the workspace state at turn end against the turn-start baseline.
 * Files created during the turn are marked `absent`; modified or deleted files point to the
 * pre-turn SHA-1 object stored in `objectsDir`.
 */
export async function diffWorkspaceToTurn(
  cwd: string,
  baseline: BaselineMap,
  objectsDir: string,
  rules: ExclusionRules,
  options: WorkspaceScanOptions,
): Promise<WorkspaceDiffResult> {
  const scan = await scanWorkspace(cwd, rules, options.maxFiles)
  if (scan.truncated) {
    return { changes: [], nextBaseline: new Map(), truncated: true, skippedLarge: [] }
  }

  const changes: WorkspaceDiffEntry[] = []
  const nextBaseline: BaselineMap = new Map()
  const skippedLarge: string[] = []
  const seen = new Set<string>()

  for (const file of scan.files) {
    seen.add(file.path)
    const prev = baseline.get(file.path)

    if (prev === undefined) {
      changes.push({ path: file.path, kind: 'absent' })
      const stored = await ensureObject(file.path, objectsDir, options.maxBytes)
      if (stored !== undefined) {
        if ('skipped' in stored) {
          skippedLarge.push(file.path)
        } else {
          nextBaseline.set(file.path, { size: stored.size, mtimeMs: file.mtimeMs, sha1: stored.sha1 })
        }
      }
      continue
    }

    if (prev.size === file.size && prev.mtimeMs === file.mtimeMs) {
      nextBaseline.set(file.path, prev)
      continue
    }

    const stored = await ensureObject(file.path, objectsDir, options.maxBytes)
    if (stored === undefined) {
      // File disappeared while scanning; treat as deleted.
      changes.push({ path: file.path, kind: 'file', sha1: prev.sha1, size: prev.size })
      continue
    }
    if ('skipped' in stored) {
      skippedLarge.push(file.path)
      // Current version is too large for CAS, still verify SHA-1 so rollback knows it changed.
      try {
        const current = await computeFileSha1(file.path)
        if (current.sha1 !== prev.sha1) {
          changes.push({ path: file.path, kind: 'file', sha1: prev.sha1, size: prev.size })
        }
      } catch (error) {
        if (!isIgnorableFsError(error)) throw error
      }
      continue
    }

    if (stored.sha1 !== prev.sha1) {
      changes.push({ path: file.path, kind: 'file', sha1: prev.sha1, size: prev.size })
    }
    nextBaseline.set(file.path, { size: stored.size, mtimeMs: file.mtimeMs, sha1: stored.sha1 })
  }

  for (const [absPath, prev] of baseline.entries()) {
    if (!seen.has(absPath)) {
      changes.push({ path: absPath, kind: 'file', sha1: prev.sha1, size: prev.size })
    }
  }

  return { changes, nextBaseline, truncated: false, skippedLarge }
}

/**
 * Materialize an object from `objectsDir` into a turn snapshot directory.
 * Hard-linking is safe here because both source and destination are immutable backup files.
 */
export async function materializeSnapshotFromObject(
  objectsDir: string,
  sha1: string,
  snapDir: string,
  origPath: string,
): Promise<string> {
  await mkdir(snapDir, { recursive: true })
  const safeName = sanitizeSegment(basename(origPath) || 'file')
  const finalName = `${sha1.slice(0, 8)}.${safeName}`
  const targetPath = join(snapDir, finalName)

  try {
    await stat(targetPath)
    return finalName
  } catch {
    // Not materialized yet.
  }

  const sourcePath = objectPathFor(objectsDir, sha1)
  try {
    await link(sourcePath, targetPath)
  } catch {
    await copyFile(sourcePath, targetPath)
  }
  return finalName
}
