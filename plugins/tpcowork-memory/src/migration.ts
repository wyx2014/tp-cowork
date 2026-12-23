/**
 * One-way, idempotent copy of workspace memories when the default workspace migrates from a legacy
 * application directory (e.g. `deepseek-harness`) to the product directory (`tpcowork`).
 * Never mutates or deletes the legacy memory directory.
 */
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { INDEX_FILE, isValidMemoryName, memoryRoot, parseFrontmatter, updateIndex } from './store.ts'

/** Cross-repo default workspace migration record emitted by `workspaceRegistry`. */
export interface DefaultWorkspaceMigrationRecord {
  readonly fromWorkspaceId: string
  readonly fromPath: string
  readonly toWorkspaceId: string
  readonly toPath: string
  readonly mode: 'replaced' | 'archived'
  readonly migratedAt: string
}

export interface MemoryMigrationLogger {
  warn(message: string, ...args: unknown[]): void
}

export interface MemoryMigrationOptions {
  readonly platform?: NodeJS.Platform
  readonly logger?: MemoryMigrationLogger
}

export interface MemoryMigrationResult {
  readonly status:
    | 'copied'
    | 'skipped-same-root'
    | 'skipped-already-migrated'
    | 'skipped-no-source'
    | 'skipped-target-non-empty'
  readonly copiedFiles: readonly string[]
}

interface MigrationMarkerEntry {
  readonly fromWorkspaceId: string
  readonly fromPath: string
  readonly toWorkspaceId: string
  readonly toPath: string
  readonly mode: 'replaced' | 'archived'
  readonly migratedAt: string
  readonly status: 'copied' | 'skipped-target-non-empty'
  readonly processedAt: string
}

interface MigrationMarkerFile {
  readonly version: 1
  readonly entries: Record<string, MigrationMarkerEntry>
}

interface FactFileEntry {
  readonly name: string
  readonly fileName: string
  readonly fullPath: string
  readonly atimeMs: number
  readonly mtimeMs: number
}

/** Persistent marker recording already-processed source->target directory keys so deleted memories never resurrect. */
export function migrationMarkerPath(home: string): string {
  return join(home, 'tpcowork', 'memory-default-workspace-migrated.json')
}

function migrationPairKey(sourceRoot: string, targetRoot: string): string {
  return `${basename(dirname(sourceRoot))}->${basename(dirname(targetRoot))}`
}

async function listValidFactFiles(directory: string): Promise<FactFileEntry[] | undefined> {
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
  const facts: FactFileEntry[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const name = entry.name.slice(0, -3)
    if (!isValidMemoryName(name)) continue
    const fullPath = join(directory, entry.name)
    const info = await lstat(fullPath).catch(() => undefined)
    if (info === undefined || !info.isFile()) continue
    facts.push({ name, fileName: entry.name, fullPath, atimeMs: info.atimeMs, mtimeMs: info.mtimeMs })
  }
  return facts
}

async function readMarker(path: string, logger?: MemoryMigrationLogger): Promise<MigrationMarkerFile> {
  let raw: string
  try { raw = await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, entries: {} }
    throw error
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && (parsed as { version?: unknown }).version === 1) {
      const entries = (parsed as { entries?: unknown }).entries
      if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
        return { version: 1, entries: { ...(entries as Record<string, MigrationMarkerEntry>) } }
      }
    }
    logger?.warn('memory migration marker has unexpected shape; ignoring %s', path)
  } catch (error) {
    logger?.warn('memory migration marker unreadable JSON; ignoring %s: %o', path, error)
  }
  return { version: 1, entries: {} }
}

async function writeAtomicFile(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function writeMarker(
  markerFile: string,
  marker: MigrationMarkerFile,
  key: string,
  record: DefaultWorkspaceMigrationRecord,
  status: 'copied' | 'skipped-target-non-empty',
): Promise<void> {
  await mkdir(dirname(markerFile), { recursive: true })
  const next: MigrationMarkerFile = {
    version: 1,
    entries: {
      ...marker.entries,
      [key]: {
        fromWorkspaceId: record.fromWorkspaceId,
        fromPath: record.fromPath,
        toWorkspaceId: record.toWorkspaceId,
        toPath: record.toPath,
        mode: record.mode,
        migratedAt: record.migratedAt,
        status,
        processedAt: new Date().toISOString(),
      },
    },
  }
  await writeAtomicFile(markerFile, `${JSON.stringify(next, null, 2)}\n`)
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function writeFactsInPlace(
  targetRoot: string,
  loaded: readonly { readonly entry: FactFileEntry; readonly content: string }[],
  indexContent: string,
): Promise<void> {
  await mkdir(targetRoot, { recursive: true })
  for (const { entry, content } of loaded) {
    const destination = join(targetRoot, entry.fileName)
    await writeAtomicFile(destination, content)
    await utimes(destination, new Date(entry.atimeMs), new Date(entry.mtimeMs)).catch(() => undefined)
  }
  if (indexContent !== '') {
    await writeAtomicFile(join(targetRoot, INDEX_FILE), indexContent)
  }
}

/**
 * Copy all valid fact files from `record.fromPath`'s memory root to `record.toPath`'s memory root at most once,
 * rebuilding `MEMORY.md` cleanly and leaving the legacy memory directory untouched.
 */
export async function migrateDefaultWorkspaceMemory(
  home: string,
  record: DefaultWorkspaceMigrationRecord,
  options: MemoryMigrationOptions = {},
): Promise<MemoryMigrationResult> {
  const platform = options.platform ?? process.platform
  if (!record.fromPath.trim() || !record.toPath.trim()) {
    return { status: 'skipped-same-root', copiedFiles: [] }
  }
  const sourceRoot = memoryRoot(home, record.fromPath, platform)
  const targetRoot = memoryRoot(home, record.toPath, platform)
  if (sourceRoot === targetRoot) {
    return { status: 'skipped-same-root', copiedFiles: [] }
  }

  const key = migrationPairKey(sourceRoot, targetRoot)
  const markerFile = migrationMarkerPath(home)
  const marker = await readMarker(markerFile, options.logger)
  if (Object.hasOwn(marker.entries, key)) {
    return { status: 'skipped-already-migrated', copiedFiles: [] }
  }

  const sourceFiles = await listValidFactFiles(sourceRoot)
  if (sourceFiles === undefined || sourceFiles.length === 0) {
    return { status: 'skipped-no-source', copiedFiles: [] }
  }

  const targetFiles = await listValidFactFiles(targetRoot)
  if (targetFiles !== undefined && targetFiles.length > 0) {
    await writeMarker(markerFile, marker, key, record, 'skipped-target-non-empty')
    return { status: 'skipped-target-non-empty', copiedFiles: [] }
  }

  sourceFiles.sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name, 'en'))
  const loaded: { readonly entry: FactFileEntry; readonly content: string }[] = []
  let indexContent = ''
  for (const entry of sourceFiles) {
    const content = await readFile(entry.fullPath, 'utf8')
    loaded.push({ entry, content })
    const { description } = parseFrontmatter(content)
    if (description.trim() !== '') {
      indexContent = updateIndex(indexContent, entry.name, description)
    }
  }

  const targetProjectDir = dirname(targetRoot)
  const projectsDir = dirname(targetProjectDir)
  await mkdir(projectsDir, { recursive: true })

  if (await pathExists(targetProjectDir)) {
    await writeFactsInPlace(targetRoot, loaded, indexContent)
  } else {
    const tempProjectDir = join(projectsDir, `.migrate-${process.pid}-${randomUUID()}.tmp`)
    const tempMemoryDir = join(tempProjectDir, 'memory')
    let staged = false
    try {
      await mkdir(tempMemoryDir, { recursive: true })
      for (const { entry, content } of loaded) {
        const destination = join(tempMemoryDir, entry.fileName)
        await writeFile(destination, content, 'utf8')
        await utimes(destination, new Date(entry.atimeMs), new Date(entry.mtimeMs)).catch(() => undefined)
      }
      if (indexContent !== '') {
        await writeFile(join(tempMemoryDir, INDEX_FILE), indexContent, 'utf8')
      }
      await rename(tempProjectDir, targetProjectDir)
      staged = true
    } catch (error) {
      await rm(tempProjectDir, { recursive: true, force: true }).catch(() => undefined)
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM') {
        const raced = await listValidFactFiles(targetRoot)
        if (raced !== undefined && raced.length > 0) {
          await writeMarker(markerFile, marker, key, record, 'skipped-target-non-empty')
          return { status: 'skipped-target-non-empty', copiedFiles: [] }
        }
        await writeFactsInPlace(targetRoot, loaded, indexContent)
        staged = true
      } else {
        throw error
      }
    }
    if (!staged) return { status: 'skipped-target-non-empty', copiedFiles: [] }
  }

  await writeMarker(markerFile, marker, key, record, 'copied')
  return { status: 'copied', copiedFiles: loaded.map(item => item.entry.fileName) }
}
