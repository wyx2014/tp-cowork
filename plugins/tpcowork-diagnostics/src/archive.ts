/**
 * Self-contained v2 diagnostic archive builder: single 10 MiB cap, 24h mtime pre-filtering,
 * `desktop-runtime.json` handoff, `sessionPersistence` + single-session disk lookup, structured
 * JSON redaction, single-pass chronological oldest-first trimming, single-flight protection,
 * and streaming atomic `0o600` ZIP publication.
 * Intentionally carries zero `@deepseek-ai/cordis` imports so Electron bundles stay lean.
 */
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, rm, unlink } from 'node:fs/promises'
import { cpus, freemem, release, tmpdir, totalmem } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'
import type {
  CollectBundleOptions,
  CollectedDiagnosticsBundle,
  DiagnosticLogLevel,
  DiagnosticLogRecord,
  DiagnosticLogSource,
  DiagnosticProcess,
  DiagnosticsEnvironmentContributor,
  DiagnosticsFileEntry,
  DiagnosticsManifest,
  DiagnosticsManifestEnvironment,
  DiagnosticsTopError,
} from './contract.ts'
import { isDesktopLogFileName, isJsonlLogFileName } from './log-files.ts'
import { maskSecrets, REDACTION_VERSION, redactStructuredValue, truncateText } from './mask-secrets.ts'
import { dshHome, hostLogsDir as defaultHostLogsDir } from './paths.ts'
import { formatLocalIso, readDesktopRuntimeInfo, type DesktopRuntimeInfo } from './runtime-info.ts'
import {
  compressZipEntry,
  measureCompressedZipBytes,
  writeCompressedZipAtomic,
  type CompressedZipEntry,
} from './zip.ts'

const decompressZstd = promisify(zstdDecompress)

/** Single unified compressed ZIP ceiling (10 MiB = 10,485,760 bytes). */
export const MAX_DIAGNOSTIC_BUNDLE_BYTES = 10 * 1024 * 1024
/** Compatibility alias for {@link MAX_DIAGNOSTIC_BUNDLE_BYTES}. */
export const MAX_DIAGNOSTIC_EVIDENCE_BYTES = MAX_DIAGNOSTIC_BUNDLE_BYTES

const DIAGNOSTIC_ARCHIVE = /^diagnostics-\d+(?:-[0-9a-f-]+)?\.zip$/u
const MAX_DIAGNOSTIC_ARCHIVES = 3
const CRASH_REPORT = /^(?:crash-[\dTZ-]+(?:-(?:host|web-boot|renderer|main))?|startup-[\w.-]+|pnpm-failed-[\w.-]+)\.log$/u
const LEGACY_LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?) \[([DIWE]|debug|info|warn|warning|error)\] \[([^\]]+)\] (.*)$/iu
const TIMESTAMPED_PLAIN_LINE = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s+(.*)$/u
const LEVEL_TAG_PREFIX = /^\[(error|warn|warning|info|debug|[DIWE])\]\s*(.*)$/iu
const LEVEL_TAG_AFTER_MODULE = /^\[[^\]]+\]\s+\[(error|warn|warning|info|debug|[DIWE])\]\s+/iu
const STARTUP_HEADER_LINE = /^--- .+ ---$/u
const EMBEDDED_TS = /\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)\b/u
const SKIPPABLE = new Set(['EACCES', 'EBUSY', 'ELOOP', 'ENOENT', 'ENOTDIR', 'EPERM'])
const MAX_SINGLE_READ_BYTES = 16 * 1024 * 1024
const MAX_TOTAL_RAW_LOG_BYTES = 48 * 1024 * 1024
const MAX_EXTRA_LOG_BYTES = 1024 * 1024
const MAX_CRASH_FILES = 5
const MAX_CRASH_FILE_BYTES = 256 * 1024
const ZIP_EOCD_BYTES = 22
const FIBER_STATE_ACTIVE = 2

/** Minimal structural Cordis context surface read during Host bundle collection (zero Cordis runtime import). */
export interface BundleHostContext {
  get?(name: string): unknown
}

interface SessionHeaderLike {
  readonly id: string
  readonly version?: number
  readonly createdAt?: number
  readonly cwd?: string
  readonly parentSession?: string
  readonly isSeeded?: boolean
  readonly origin?: unknown
  readonly delegationDepth?: number
  readonly agentPreset?: unknown
}

interface SessionHandleLike {
  readonly header: SessionHeaderLike
  read(fromSeq: number): Promise<{ readonly events: readonly unknown[] }>
  close(): Promise<void>
}

interface SessionPersistenceLike {
  open(id: string, mode: 'read'): Promise<SessionHandleLike>
}

interface SessionsServiceLike {
  get?(id: string): unknown
  flush?(session: unknown): Promise<void>
}

interface SessionLineageNodeLike {
  readonly session: { readonly header: { readonly id: string } }
  readonly descendants: readonly SessionLineageNodeLike[]
}

interface SessionQueryLike {
  traceSession?(id: string): Promise<{ readonly descendants: readonly SessionLineageNodeLike[] }>
}

interface DefaultModelServiceLike {
  currentSelection?(): { readonly provider?: string; readonly model?: string } | undefined
}

interface LoaderEntryLike {
  readonly disabled?: boolean
  readonly options: { readonly id: string; readonly name: string }
  readonly fiber?: { readonly state?: number }
}

interface LoaderServiceLike {
  entries?(): Iterable<LoaderEntryLike>
}

export interface CollectDiagnosticsBundleOptions extends CollectBundleOptions {
  readonly ctx?: BundleHostContext
  readonly mainLogsDir?: string
  readonly hostLogsDir?: string
  readonly dshHomeDir?: string
  readonly crashDumpsDir?: string
  readonly appName?: string
  readonly appVersion?: string
  readonly environmentContributors?: ReadonlyMap<string, Record<string, unknown>>
  readonly environmentContributorFns?: ReadonlyMap<string, DiagnosticsEnvironmentContributor>
  readonly logSources?: ReadonlyMap<string, DiagnosticLogSource>
  readonly systemInfo?: Readonly<Record<string, string>>
  readonly maskFn?: (text: string) => string
  readonly now?: number
}

export interface DiagnosticArchiveOptions {
  readonly outDir: string
  readonly ctx?: BundleHostContext
  readonly mainLogsDir?: string
  readonly hostLogsDir?: string
  readonly dshHomeDir?: string
  readonly crashDumpsDir?: string
  readonly appName: string
  readonly appVersion: string
  readonly maxEvidenceBytes?: number
  readonly windowHours?: number
  readonly sessionId?: string
  readonly includeSession?: boolean
  readonly systemInfo?: Readonly<Record<string, string>>
}

interface Candidate { readonly name: string; readonly path: string; readonly size: number; readonly mtimeMs: number }
interface ParsedLogLine {
  readonly stream: string
  readonly process: DiagnosticProcess
  readonly level: DiagnosticLogLevel
  readonly tsMs: number
  readonly record: DiagnosticLogRecord
  readonly serialized: string
  readonly rawBytes: number
  readonly dedupKey: string
}

interface RawSessionEntry {
  readonly path: string
  readonly content: string
  readonly lines: number
  readonly isJsonl: boolean
}

interface PreparedBundle {
  readonly entries: readonly CompressedZipEntry[]
  readonly manifest: DiagnosticsManifest
  readonly sizeBytes: number
}

const skippable = (cause: unknown): boolean =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string' && SKIPPABLE.has(cause.code)
const newestFirst = (a: { mtimeMs: number; name: string }, b: { mtimeMs: number; name: string }): number =>
  b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name, 'en')
const safeSegment = (value: string): string => value.replaceAll(/[^A-Za-z0-9_-]/gu, '_') || 'unknown'

async function ownedDirectory(directory: string | undefined, what: string): Promise<boolean> {
  if (!directory) return false
  try {
    const stats = await lstat(directory)
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error(`tpcowork-diagnostics: refusing linked ${what} directory`)
    return true
  } catch (cause) {
    if (skippable(cause)) return false
    throw cause
  }
}

async function regularFiles(directory: string, accept: (name: string) => boolean, prefix: string): Promise<Candidate[]> {
  const found: Candidate[] = []
  for (const name of await readdir(directory)) {
    if (!accept(name)) continue
    const path = join(directory, name)
    try {
      const stats = await lstat(path)
      if (!stats.isSymbolicLink() && stats.isFile()) found.push({ name: `${prefix}${name}`, path, size: stats.size, mtimeMs: stats.mtimeMs })
    } catch (cause) { if (!skippable(cause)) throw cause }
  }
  return found
}

async function crashDumps(directory: string): Promise<Candidate[]> {
  const found: Candidate[] = []
  const pending = [{ path: directory, relative: '' }]
  while (pending.length > 0) {
    const current = pending.pop()!
    let names: string[]
    try { names = await readdir(current.path) } catch (cause) { if (skippable(cause)) continue; throw cause }
    for (const name of names) {
      const path = join(current.path, name)
      const relative = current.relative === '' ? name : `${current.relative}/${name}`
      try {
        const stats = await lstat(path)
        if (stats.isSymbolicLink()) continue
        if (stats.isDirectory()) pending.push({ path, relative })
        else if (stats.isFile() && name.toLowerCase().endsWith('.dmp')) found.push({ name: `crash-dumps/${relative}`, path, size: stats.size, mtimeMs: stats.mtimeMs })
      } catch (cause) { if (!skippable(cause)) throw cause }
    }
  }
  return found
}

async function readRegularFileSafe(filePath: string, maxBytes = MAX_SINGLE_READ_BYTES): Promise<{ bytes: Buffer; mtimeMs: number; truncated: boolean } | undefined> {
  let handle
  try {
    handle = await open(filePath, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
    const stats = await handle.stat()
    if (!stats.isFile()) return undefined
    if (stats.size === 0) return { bytes: Buffer.alloc(0), mtimeMs: stats.mtimeMs, truncated: false }
    if (stats.size <= maxBytes) return { bytes: await handle.readFile(), mtimeMs: stats.mtimeMs, truncated: false }
    const buffer = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, stats.size - maxBytes)
    return { bytes: buffer.subarray(0, bytesRead), mtimeMs: stats.mtimeMs, truncated: true }
  } catch (cause) {
    if (skippable(cause)) return undefined
    throw cause
  } finally {
    await handle?.close()
  }
}

function normalizeLevel(value: unknown): DiagnosticLogLevel {
  const lower = typeof value === 'string' ? value.toLowerCase() : ''
  return lower === 'error' || lower === 'e' ? 'error' : lower === 'warn' || lower === 'warning' || lower === 'w' ? 'warn' : lower === 'debug' || lower === 'd' ? 'debug' : 'info'
}

function inferProcess(name: string, fallback: DiagnosticProcess): DiagnosticProcess {
  if (name.startsWith('main-')) return 'main'
  if (name.startsWith('renderer-')) return 'renderer'
  if (name.startsWith('mcp-')) return 'mcp'
  return name.startsWith('host-') ? 'host' : fallback
}

function parseTimestampMs(raw: string): number {
  const normalized = (raw.includes('T') ? raw : raw.replace(' ', 'T')).replace(/([+-]\d{2})(\d{2})$/u, '$1:$2')
  return Date.parse(normalized)
}

function parsePlainLevel(text: string): { level: DiagnosticLogLevel; body: string } {
  const direct = LEVEL_TAG_PREFIX.exec(text)
  if (direct) return { level: normalizeLevel(direct[1]), body: direct[2]! }
  const afterTag = LEVEL_TAG_AFTER_MODULE.exec(text)
  if (afterTag) return { level: normalizeLevel(afterTag[1]), body: text }
  return { level: 'info', body: text }
}

interface RawParsedItem {
  readonly record: DiagnosticLogRecord
  readonly tsMs: number | undefined
  readonly hasTimestamp: boolean
  readonly isHeader: boolean
}

function parseLogContent(
  text: string,
  stream: string,
  defaultProcess: DiagnosticProcess,
  fallbackMtimeMs: number,
  cutoffMs: number,
  skipPartial: boolean,
  maskFn: (s: string) => string,
  defaultModule?: string,
  isNewestInStream = true,
): ParsedLogLine[] {
  const content = skipPartial ? text.slice(text.indexOf('\n') + 1 || text.length) : text
  const fallbackMod = defaultModule ?? (defaultProcess === 'main' ? 'boot' : 'host')
  const items: RawParsedItem[] = []
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let item: RawParsedItem | undefined
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        if (typeof parsed.msg === 'string' && typeof parsed.module === 'string') {
          const parsedTs = typeof parsed.ts === 'string' ? Date.parse(parsed.ts) : NaN
          const hasTimestamp = Number.isFinite(parsedTs)
          const tsMs = hasTimestamp ? parsedTs : undefined
          const clean = redactStructuredValue(parsed, maskFn) as Record<string, unknown>
          const proc = parsed.process === 'main' || parsed.process === 'host' || parsed.process === 'renderer' || parsed.process === 'mcp' ? parsed.process : defaultProcess
          const record: DiagnosticLogRecord = {
            ...clean,
            ts: typeof clean.ts === 'string' ? clean.ts : formatLocalIso(new Date(tsMs ?? fallbackMtimeMs)),
            level: normalizeLevel(parsed.level),
            process: proc,
            module: String(clean.module),
            msg: String(clean.msg),
          }
          item = { record, tsMs, hasTimestamp, isHeader: false }
        }
      } catch { /* fall through to legacy/plain parsing */ }
    }
    if (!item) {
      const legacy = LEGACY_LINE.exec(trimmed)
      if (legacy) {
        const parsedTs = parseTimestampMs(`${legacy[1]!} ${legacy[2]!}`)
        const hasTimestamp = Number.isFinite(parsedTs)
        const tsMs = hasTimestamp ? parsedTs : undefined
        const mod = legacy[4]!.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-') || (defaultModule ?? 'host')
        item = {
          record: { ts: formatLocalIso(new Date(tsMs ?? fallbackMtimeMs)), level: normalizeLevel(legacy[3]), process: defaultProcess, module: mod, msg: maskFn(legacy[5]!) },
          tsMs,
          hasTimestamp,
          isHeader: false,
        }
      }
    }
    if (!item) {
      const tsLine = TIMESTAMPED_PLAIN_LINE.exec(trimmed)
      if (tsLine) {
        const parsedTs = parseTimestampMs(tsLine[1]!)
        if (Number.isFinite(parsedTs)) {
          const { level, body } = parsePlainLevel(tsLine[2]!)
          item = {
            record: { ts: formatLocalIso(new Date(parsedTs)), level, process: defaultProcess, module: fallbackMod, msg: maskFn(body || tsLine[2]!) },
            tsMs: parsedTs,
            hasTimestamp: true,
            isHeader: false,
          }
        }
      }
    }
    if (!item) {
      if (STARTUP_HEADER_LINE.test(trimmed)) {
        const embedded = EMBEDDED_TS.exec(trimmed)
        const parsedTs = embedded ? parseTimestampMs(embedded[1]!) : NaN
        const hasTimestamp = Number.isFinite(parsedTs)
        const tsMs = hasTimestamp ? parsedTs : undefined
        item = {
          record: { ts: formatLocalIso(new Date(tsMs ?? fallbackMtimeMs)), level: 'info', process: defaultProcess, module: fallbackMod, msg: maskFn(trimmed) },
          tsMs,
          hasTimestamp,
          isHeader: true,
        }
      } else {
        const { level, body } = parsePlainLevel(trimmed)
        item = {
          record: { ts: formatLocalIso(new Date(fallbackMtimeMs)), level, process: defaultProcess, module: fallbackMod, msg: maskFn(body || trimmed) },
          tsMs: undefined,
          hasTimestamp: false,
          isHeader: false,
        }
      }
    }
    items.push(item)
  }

  let hasAnyTimestamp = false
  let hasInWindowTimestamp = false
  for (const item of items) {
    if (!item.hasTimestamp) continue
    hasAnyTimestamp = true
    if (cutoffMs <= 0 || item.tsMs! >= cutoffMs) hasInWindowTimestamp = true
  }

  const nextSectionTs = new Array<number | undefined>(items.length)
  const nextAnyTs = new Array<number | undefined>(items.length)
  let sectionCursor: number | undefined
  let anyCursor: number | undefined
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.hasTimestamp) {
      sectionCursor = item.tsMs
      anyCursor = item.tsMs
      nextSectionTs[i] = sectionCursor
      nextAnyTs[i] = anyCursor
    } else if (item.isHeader) {
      nextSectionTs[i] = sectionCursor
      nextAnyTs[i] = anyCursor
      sectionCursor = undefined
    } else {
      nextSectionTs[i] = sectionCursor
      nextAnyTs[i] = anyCursor
    }
  }

  const results: ParsedLogLine[] = []
  let lastTsMs: number | undefined
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    let effectiveTs: number
    if (item.hasTimestamp) {
      effectiveTs = item.tsMs!
      lastTsMs = effectiveTs
    } else if (item.isHeader) {
      lastTsMs = undefined
      const sectionTs = nextSectionTs[i]
      if (sectionTs !== undefined) {
        effectiveTs = sectionTs
        lastTsMs = sectionTs
      } else {
        if (!isNewestInStream || (hasAnyTimestamp && !hasInWindowTimestamp) || (cutoffMs > 0 && fallbackMtimeMs < cutoffMs)) {
          continue
        }
        effectiveTs = fallbackMtimeMs
      }
    } else if (lastTsMs !== undefined) {
      effectiveTs = lastTsMs
    } else if (nextAnyTs[i] !== undefined) {
      effectiveTs = nextAnyTs[i]!
    } else {
      effectiveTs = fallbackMtimeMs
    }
    if (cutoffMs > 0 && effectiveTs < cutoffMs) continue
    const record = item.hasTimestamp ? item.record : { ...item.record, ts: formatLocalIso(new Date(effectiveTs)) }
    const serialized = JSON.stringify(record)
    results.push({
      stream, process: record.process, level: record.level, tsMs: effectiveTs, record, serialized,
      rawBytes: Buffer.byteLength(serialized, 'utf8') + 1,
      dedupKey: `${record.ts}|${record.level}|${record.process}|${record.module}|${record.event ?? ''}|${record.msg}`,
    })
  }
  return results
}

function encodeSessionSegment(raw: string): string {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    out += ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch) ? ch : `~${raw.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/** Structurally redact each JSONL event object so escaping and nested JSON payloads remain valid JSON. */
export function redactSessionJsonl(raw: string, maskFn: (s: string) => string = maskSecrets): string {
  const lines: string[] = []
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { lines.push(JSON.stringify(redactStructuredValue(JSON.parse(trimmed), maskFn))) }
    catch { lines.push(maskFn(trimmed)) }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

function buildCanonicalHeader(header: SessionHeaderLike): Record<string, unknown> {
  return {
    type: 'session',
    ...(header.version !== undefined ? { version: header.version } : { version: 4 }),
    id: header.id,
    ...(header.createdAt !== undefined ? { createdAt: header.createdAt } : {}),
    ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
    ...(header.parentSession !== undefined ? { parentSession: header.parentSession } : {}),
    ...(header.isSeeded !== undefined ? { isSeeded: header.isSeeded } : {}),
    ...(header.origin !== undefined ? { origin: header.origin } : {}),
    delegationDepth: header.delegationDepth ?? 0,
    ...(header.agentPreset !== undefined ? { agentPreset: header.agentPreset } : {}),
  }
}

/** Read a single session and its subagent descendants via `ctx.get('sessionPersistence')` + `sessionQuery`. */
async function readSessionViaPersistence(
  ctx: BundleHostContext,
  sessionId: string,
  maskFn: (s: string) => string,
  omitted: string[],
): Promise<RawSessionEntry[] | undefined> {
  const persistence = ctx.get?.('sessionPersistence') as SessionPersistenceLike | undefined
  if (typeof persistence?.open !== 'function') return undefined
  const sessions = ctx.get?.('sessions') as SessionsServiceLike | undefined
  const query = ctx.get?.('sessionQuery') as SessionQueryLike | undefined

  const readOne = async (id: string): Promise<{ header: SessionHeaderLike; eventCount: number; content: string } | undefined> => {
    const live = sessions?.get?.(id)
    if (live !== undefined) await sessions?.flush?.(live)
    let handle: SessionHandleLike
    try { handle = await persistence.open(id, 'read') } catch (error) {
      if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') return undefined
      throw error
    }
    try {
      const { events } = await handle.read(0)
      const headerObj = buildCanonicalHeader(handle.header)
      const lines = [headerObj, ...events].map(item => JSON.stringify(redactStructuredValue(item, maskFn)))
      return { header: handle.header, eventCount: events.length, content: `${lines.join('\n')}\n` }
    } finally {
      await handle.close()
    }
  }

  let root: Awaited<ReturnType<typeof readOne>>
  try {
    root = await readOne(sessionId)
  } catch (error) {
    omitted.push(`session/${sessionId}: failed to read (${maskFn(error instanceof Error ? error.message : String(error))})`)
    return []
  }
  if (!root) {
    omitted.push(`session:${sessionId} (not found)`)
    return []
  }

  const subagents: Array<{ sessionId: string; eventCount: number }> = []
  const entries: RawSessionEntry[] = [
    { path: 'session/session.v4.jsonl', content: root.content, lines: root.eventCount + 1, isJsonl: true },
  ]

  if (typeof query?.traceSession === 'function') {
    const seen = new Set<string>([sessionId])
    const walk = async (nodes: readonly SessionLineageNodeLike[]): Promise<void> => {
      for (const node of nodes) {
        const childId = node?.session?.header?.id
        if (typeof childId !== 'string' || !childId || seen.has(childId)) continue
        seen.add(childId)
        try {
          const child = await readOne(childId)
          if (!child) {
            omitted.push(`session/subagents/${childId}: not found`)
          } else {
            subagents.push({ sessionId: childId, eventCount: child.eventCount })
            entries.push({
              path: `session/subagents/${safeSegment(childId)}/session.v4.jsonl`,
              content: child.content,
              lines: child.eventCount + 1,
              isJsonl: true,
            })
          }
        } catch (error) {
          omitted.push(`session/subagents/${childId}: failed to read (${maskFn(error instanceof Error ? error.message : String(error))})`)
        }
        if (Array.isArray(node.descendants)) await walk(node.descendants)
      }
    }
    try {
      const trace = await query.traceSession(sessionId)
      if (Array.isArray(trace?.descendants)) await walk(trace.descendants)
    } catch (error) {
      omitted.push(`session/subagents: lineage lookup failed (${maskFn(error instanceof Error ? error.message : String(error))})`)
    }
  }

  const meta = redactStructuredValue({
    sessionId: root.header.id,
    ...(root.header.version !== undefined ? { version: root.header.version } : {}),
    ...(root.header.createdAt !== undefined ? { createdAt: root.header.createdAt } : {}),
    ...(typeof root.header.cwd === 'string' ? { cwd: maskFn(root.header.cwd) } : {}),
    eventCount: root.eventCount,
    subagentCount: subagents.length,
    subagents,
    binaryMediaExcluded: true,
  }, maskFn) as Record<string, unknown>
  const metaJson = `${JSON.stringify(meta, null, 2)}\n`
  entries.unshift({ path: 'session/session-meta.json', content: metaJson, lines: metaJson.split('\n').length, isJsonl: false })
  return entries
}

async function readSingleSessionFile(dir: string, maskFn: (s: string) => string): Promise<{ header: Record<string, unknown>; jsonl: string; lines: number } | undefined> {
  if (!await ownedDirectory(dir, 'session')) return undefined
  for (const filename of ['session.v4.jsonl', 'session.v4.jsonl.zstd']) {
    const filePath = join(dir, filename)
    const read = await readRegularFileSafe(filePath, MAX_DIAGNOSTIC_BUNDLE_BYTES)
    if (!read) continue
    let text: string
    try { text = filename.endsWith('.zstd') ? (await decompressZstd(read.bytes)).toString('utf8') : read.bytes.toString('utf8') }
    catch { continue }
    const firstLine = text.split(/\r?\n/u, 1)[0]?.trim()
    if (!firstLine) continue
    try {
      const header = JSON.parse(firstLine) as Record<string, unknown>
      const jsonl = redactSessionJsonl(text, maskFn)
      const lineCount = jsonl ? jsonl.split('\n').filter(Boolean).length : 0
      return { header, jsonl, lines: lineCount }
    } catch { /* skip malformed header */ }
  }
  return undefined
}

/** Single-session disk fallback targeting only the requested `sessionId`; never scans other sessions. */
async function readSessionFromDisk(homeDir: string, sessionId: string, maskFn: (s: string) => string): Promise<RawSessionEntry[] | undefined> {
  if (!sessionId || sessionId.length > 200 || /[\\/\0]/u.test(sessionId) || sessionId.includes('..')) return undefined
  const sessionsRoot = join(homeDir, 'sessions')
  if (!await ownedDirectory(sessionsRoot, 'sessions')) return undefined
  const segment = encodeSessionSegment(sessionId)
  const candidates = [join(sessionsRoot, segment)]
  try {
    for (const entry of await readdir(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isSymbolicLink() && entry.isDirectory() && !['attachments', 'media', 'blobs'].includes(entry.name)) {
        candidates.push(join(sessionsRoot, entry.name, segment))
      }
    }
  } catch { return undefined }

  for (const dir of candidates) {
    const root = await readSingleSessionFile(dir, maskFn)
    if (!root || root.header.id !== sessionId) continue

    const entries: RawSessionEntry[] = [
      { path: 'session/session.v4.jsonl', content: root.jsonl, lines: root.lines, isJsonl: true },
    ]
    const subagents: Array<{ sessionId: string; eventCount: number }> = []
    const subagentsDir = join(dir, 'subagents')
    if (await ownedDirectory(subagentsDir, 'subagents').catch(() => false)) {
      try {
        for (const sub of await readdir(subagentsDir, { withFileTypes: true })) {
          if (sub.isSymbolicLink() || !sub.isDirectory()) continue
          const child = await readSingleSessionFile(join(subagentsDir, sub.name), maskFn)
          if (!child) continue
          const childId = typeof child.header.id === 'string' && child.header.id ? child.header.id : sub.name
          subagents.push({ sessionId: childId, eventCount: Math.max(0, child.lines - 1) })
          entries.push({
            path: `session/subagents/${safeSegment(childId)}/session.v4.jsonl`,
            content: child.jsonl,
            lines: child.lines,
            isJsonl: true,
          })
        }
      } catch { /* optional subagents directory */ }
    }

    const meta = redactStructuredValue({
      sessionId,
      ...(typeof root.header.title === 'string' ? { title: maskFn(root.header.title) } : {}),
      ...(typeof root.header.cwd === 'string' ? { cwd: maskFn(root.header.cwd) } : {}),
      ...(typeof root.header.createdAt === 'number' ? { createdAt: root.header.createdAt } : {}),
      eventCount: Math.max(0, root.lines - 1),
      subagentCount: subagents.length,
      ...(subagents.length > 0 ? { subagents } : {}),
      binaryMediaExcluded: true,
    }, maskFn) as Record<string, unknown>
    const metaJson = `${JSON.stringify(meta, null, 2)}\n`
    entries.unshift({ path: 'session/session-meta.json', content: metaJson, lines: metaJson.split('\n').length, isJsonl: false })
    return entries
  }
  return undefined
}

function trimSessionJsonlToBytes(content: string, maxBytes: number): { content: string; lines: number; truncated: boolean } {
  const all = content.split('\n').filter(Boolean)
  if (all.length <= 1) return { content, lines: all.length, truncated: false }
  const header = all[0]!
  let used = Buffer.byteLength(header, 'utf8') + 1
  const tail: string[] = []
  for (let i = all.length - 1; i >= 1; i--) {
    const line = all[i]!
    const size = Buffer.byteLength(line, 'utf8') + 1
    if (used + size > maxBytes) break
    used += size
    tail.push(line)
  }
  const retained = [header, ...tail.reverse()]
  return { content: `${retained.join('\n')}\n`, lines: retained.length, truncated: retained.length < all.length }
}

async function buildEnvironment(
  options: CollectDiagnosticsBundleOptions,
  desktopRuntime: DesktopRuntimeInfo | undefined,
  maskFn: (s: string) => string,
  omitted: string[],
): Promise<{ environment: Record<string, unknown>; summary: DiagnosticsManifestEnvironment }> {
  const env = process.env
  const proxy = (keys: readonly string[]) => (keys.some(k => Boolean(env[k]?.trim())) ? 'configured' : 'none')
  const appName = options.appName || env.DSH_APP_NAME?.trim() || desktopRuntime?.appName || 'TP Cowork'
  const appVersion = options.appVersion || env.TPCOWORK_APP_VERSION?.trim() || env.DSH_APP_VERSION?.trim() || desktopRuntime?.appVersion || 'unknown'
  const dshVersion = env.DSH_CLIENT_VERSION?.trim() || undefined
  const osRelease = release()
  const httpProxy = proxy(['HTTP_PROXY', 'http_proxy'])
  const httpsProxy = proxy(['HTTPS_PROXY', 'https_proxy'])

  const defaultModelSvc = options.ctx?.get?.('agentDefaultModel') as DefaultModelServiceLike | undefined
  const selection = defaultModelSvc?.currentSelection?.()
  const loaderSvc = options.ctx?.get?.('loader') as LoaderServiceLike | undefined
  const loadedPlugins: string[] = []
  const failedPlugins: string[] = []
  if (typeof loaderSvc?.entries === 'function') {
    for (const entry of loaderSvc.entries()) {
      const label = `${entry.options.id} (${entry.options.name})`
      try {
        if (!entry.disabled) {
          if (entry.fiber?.state === FIBER_STATE_ACTIVE) loadedPlugins.push(label)
          else failedPlugins.push(label)
        }
      } catch { failedPlugins.push(label) }
    }
  }

  const environment: Record<string, unknown> = {
    app: { name: appName, version: appVersion, ...(dshVersion ? { dshVersion } : {}) },
    os: { platform: process.platform, release: osRelease, arch: process.arch, cpu: cpus()[0]?.model ?? 'unknown', totalMemoryMB: Math.round(totalmem() / 1048576), freeMemoryMB: Math.round(freemem() / 1048576) },
    runtime: {
      node: process.version,
      electron: env.DSH_ELECTRON_VERSION?.trim() || desktopRuntime?.electron || process.versions.electron || 'unknown',
      chrome: env.DSH_CHROME_VERSION?.trim() || desktopRuntime?.chrome || process.versions.chrome || 'unknown',
      locale: desktopRuntime?.locale || Intl.DateTimeFormat().resolvedOptions().locale,
      pid: process.pid,
    },
    network: { httpProxy, httpsProxy, noProxy: env.NO_PROXY ?? env.no_proxy ?? '', extraCaCerts: proxy(['NODE_EXTRA_CA_CERTS']) },
    model: {
      ...(selection?.provider ? { provider: selection.provider } : {}),
      ...(selection?.model ? { defaultModel: selection.model, activeModel: selection.model } : {}),
      fallbackActive: false,
    },
    mcp: { servers: [] },
    ...(loadedPlugins.length > 0 || failedPlugins.length > 0 ? { plugins: { loaded: loadedPlugins.sort(), failed: failedPlugins.sort() } } : {}),
    tpcowork: {},
  }
  if (options.systemInfo) {
    environment.systemInfo = Object.fromEntries(Object.entries(options.systemInfo).map(([k, v]) => [k, maskFn(v.replace(/[\r\n]+/gu, ' '))]))
  }

  const contributorEntries: Array<[string, Record<string, unknown>]> = []
  for (const [id, fn] of options.environmentContributorFns ?? []) {
    try {
      const value = await Promise.resolve(fn())
      if (value && typeof value === 'object' && !Array.isArray(value)) contributorEntries.push([id, value])
    } catch (error) {
      omitted.push(`environment contributor "${id}": ${maskFn(error instanceof Error ? error.message : String(error))}`)
    }
  }
  for (const [id, data] of options.environmentContributors ?? []) {
    contributorEntries.push([id, data])
  }

  for (const [id, data] of contributorEntries) {
    const redacted = redactStructuredValue(data, maskFn) as Record<string, unknown>
    if (id === 'tpcowork') {
      environment.tpcowork = redacted
      if (redacted.model && typeof redacted.model === 'object') environment.model = redacted.model
      if (redacted.mcp && typeof redacted.mcp === 'object') environment.mcp = redacted.mcp
    } else {
      environment[id] = redacted
    }
  }

  const tp = (environment.tpcowork ?? {}) as Record<string, unknown>
  const tpHub = (environment.tpcoworkHub ?? {}) as Record<string, unknown>
  const mdl = (environment.model ?? {}) as Record<string, unknown>
  const model = (typeof mdl.activeModel === 'string' && mdl.activeModel)
    || (typeof mdl.defaultModel === 'string' && mdl.defaultModel)
    || undefined
  const hubEnv = (typeof tp.hubEnv === 'string' && tp.hubEnv)
    || (typeof tpHub.hubEnv === 'string' && tpHub.hubEnv)
    || undefined
  return {
    environment,
    summary: {
      appVersion,
      ...(dshVersion ? { dshVersion } : {}),
      platform: process.platform,
      arch: process.arch,
      osRelease,
      ...(hubEnv ? { hubEnv } : {}),
      ...(model ? { model } : {}),
      fallbackActive: Boolean(mdl.fallbackActive || tp.fallbackRevision || tpHub.fallbackRevision),
      proxyConfigured: httpProxy === 'configured' || httpsProxy === 'configured',
    },
  }
}

const TOP_ERROR_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu
const TOP_ERROR_ISO_TS = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?\b/gu
const TOP_ERROR_DYNAMIC_KV = /\b(durationMs|delayMs|elapsedMs|timeoutMs|pid)=\d+(?:\.\d+)?\b/giu
const TOP_ERROR_OP_ID = /\b(op)=[0-9a-f]+(?:-[0-9a-f]+)*\b/giu
const TOP_ERROR_REQ_ID = /\b(requestId|traceId|operationId)=[^\s,;)\]]+/giu
const TOP_ERROR_RETRY = /\b(retry\s*#)\d+\b/giu
const TOP_ERROR_ATTEMPT = /\b(attempt=)\d+(?:\/\d+)?\b/giu
const CROSS_SOURCE_DEDUP_WINDOW_MS = 2_000

/**
 * Normalize dynamic per-occurrence tokens (durations, retry counters, op/pid/UUIDs) in a log message
 * so repeated alerts collapse into one `topErrors` bucket while keeping the latest raw sample.
 */
export function normalizeTopErrorMessage(msg: string): string {
  return msg
    .replace(TOP_ERROR_UUID, '*')
    .replace(TOP_ERROR_ISO_TS, '*')
    .replace(TOP_ERROR_DYNAMIC_KV, '$1=*')
    .replace(TOP_ERROR_OP_ID, '$1=*')
    .replace(TOP_ERROR_REQ_ID, '$1=*')
    .replace(TOP_ERROR_RETRY, '$1*')
    .replace(TOP_ERROR_ATTEMPT, '$1*')
}

function buildTopErrors(records: readonly ParsedLogLine[]): DiagnosticsTopError[] {
  const buckets = new Map<string, { item: DiagnosticsTopError; tsMs: number }>()
  for (const row of records) {
    if (row.level !== 'error' && row.level !== 'warn') continue
    const msg = truncateText(row.record.msg, 240)
    const normalizedMsg = truncateText(normalizeTopErrorMessage(row.record.msg), 240)
    const key = `${row.level}|${row.process}|${row.record.module}|${row.record.event ?? ''}|${normalizedMsg}`
    const hit = buckets.get(key)
    if (hit) {
      if (row.tsMs >= hit.tsMs) {
        hit.tsMs = row.tsMs
        hit.item = {
          ts: row.record.ts, level: row.level, process: row.process, module: row.record.module, msg, count: hit.item.count + 1,
          ...(row.record.event ? { event: row.record.event } : {}),
          ...(row.record.sessionId ? { sessionId: row.record.sessionId } : {}),
          ...(row.record.requestId ? { requestId: row.record.requestId } : {}),
        }
      } else {
        hit.item = { ...hit.item, count: hit.item.count + 1 }
      }
    } else {
      buckets.set(key, {
        tsMs: row.tsMs,
        item: {
          ts: row.record.ts, level: row.level, process: row.process, module: row.record.module, msg, count: 1,
          ...(row.record.event ? { event: row.record.event } : {}),
          ...(row.record.sessionId ? { sessionId: row.record.sessionId } : {}),
          ...(row.record.requestId ? { requestId: row.record.requestId } : {}),
        },
      })
    }
  }
  return [...buckets.values()]
    .sort((a, b) => (b.item.count - a.item.count) || (b.tsMs - a.tsMs) || (a.item.level === b.item.level ? 0 : (a.item.level === 'error' ? -1 : 1)))
    .slice(0, 20)
    .map(entry => entry.item)
}

function selectNewestByRawBytes(sortedAsc: readonly ParsedLogLine[], maxRawBytes: number): { kept: ParsedLogLine[]; dropped: ParsedLogLine[] } {
  if (maxRawBytes <= 0) return { kept: [], dropped: [...sortedAsc] }
  let used = 0
  let keepFrom = sortedAsc.length
  for (let i = sortedAsc.length - 1; i >= 0; i--) {
    if (used + sortedAsc[i]!.rawBytes > maxRawBytes) break
    used += sortedAsc[i]!.rawBytes
    keepFrom = i
  }
  return { kept: sortedAsc.slice(keepFrom), dropped: sortedAsc.slice(0, keepFrom) }
}

async function compressLogStreams(kept: readonly ParsedLogLine[], droppedByStream: ReadonlyMap<string, number>, modified: Date) {
  const byStream = new Map<string, ParsedLogLine[]>()
  for (const row of kept) {
    const list = byStream.get(row.stream) ?? []
    list.push(row)
    byStream.set(row.stream, list)
  }
  const compressed: CompressedZipEntry[] = []
  const fileEntries: DiagnosticsFileEntry[] = []
  let rawTotal = 0
  let compressedTotal = 0
  for (const [stream, rows] of [...byStream.entries()].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    const data = Buffer.from(`${rows.map(r => r.serialized).join('\n')}\n`, 'utf8')
    const entry = await compressZipEntry({ name: stream, data, modified })
    compressed.push(entry)
    rawTotal += data.byteLength
    compressedTotal += entry.zipBytes
    fileEntries.push({ path: stream, bytes: data.byteLength, lines: rows.length, truncated: (droppedByStream.get(stream) ?? 0) > 0 })
  }
  return { compressed, fileEntries, rawTotal, compressedTotal }
}

async function prepareBundleEntries(options: CollectDiagnosticsBundleOptions): Promise<PreparedBundle> {
  const now = options.now ?? Date.now()
  const modified = new Date(now)
  const windowHours = options.windowHours ?? 24
  const requestedCap = options.maxCompressedBytes ?? MAX_DIAGNOSTIC_BUNDLE_BYTES
  if (!Number.isSafeInteger(requestedCap) || requestedCap <= 0) throw new Error('tpcowork-diagnostics: evidence byte limit must be a positive integer')
  const maxCompressedBytes = Math.min(requestedCap, MAX_DIAGNOSTIC_BUNDLE_BYTES)
  const maskFn = options.maskFn ?? maskSecrets
  const cutoffMs = windowHours > 0 ? now - windowHours * 3600_000 : -1
  const homeDir = options.dshHomeDir ?? dshHome()
  const desktopRuntime = await readDesktopRuntimeInfo(homeDir)
  const mainDir = options.mainLogsDir ?? desktopRuntime?.logsDir ?? process.env.DSH_DESKTOP_LOGS_DIR
  const hostDir = options.hostLogsDir ?? (options.dshHomeDir ? join(options.dshHomeDir, 'logs', 'host') : defaultHostLogsDir())

  const seenDedup = new Set<string>()
  const allLines: ParsedLogLine[] = []
  const omitted: string[] = []
  const extraFiles: Array<{ path: string; data: Buffer; lines: number; truncated: boolean; modified: Date }> = []
  let totalReadRaw = 0

  const addParsedLines = (lines: readonly ParsedLogLine[]): void => {
    for (const line of lines) {
      if (!seenDedup.has(line.dedupKey)) {
        seenDedup.add(line.dedupKey)
        allLines.push(line)
      }
    }
  }

  const seenStreams = new Set<string>()
  const ingestLogDir = async (directory: string | undefined, what: string, defaultProcess: DiagnosticProcess) => {
    if (!await ownedDirectory(directory, what)) return
    const files = await regularFiles(directory!, name => isJsonlLogFileName(name) || isDesktopLogFileName(name), '')
    for (const file of files.sort(newestFirst)) {
      if (totalReadRaw >= MAX_TOTAL_RAW_LOG_BYTES || (cutoffMs > 0 && file.mtimeMs < cutoffMs - 60_000)) continue
      const read = await readRegularFileSafe(file.path, Math.min(MAX_SINGLE_READ_BYTES, MAX_TOTAL_RAW_LOG_BYTES - totalReadRaw))
      if (!read || read.bytes.byteLength === 0) continue
      totalReadRaw += read.bytes.byteLength
      const proc = inferProcess(file.name, defaultProcess)
      const stream = `logs/${proc}.jsonl`
      const isNewestInStream = !seenStreams.has(stream)
      seenStreams.add(stream)
      addParsedLines(parseLogContent(read.bytes.toString('utf8'), stream, proc, read.mtimeMs, cutoffMs, read.truncated, maskFn, undefined, isNewestInStream))
    }
  }

  if (windowHours > 0) {
    await ingestLogDir(mainDir, 'log', 'main')
    await ingestLogDir(hostDir, 'Host log', 'host')
    // Index primary log-dir lines by (process, level, msg) so mirrored auxiliary log sources
    // (e.g. dsh-pet/logs.txt duplicating Cordis logger writes a few ms apart) are not double-emitted.
    const primaryTimestampsBySignature = new Map<string, number[]>()
    for (const line of allLines) {
      const sig = `${line.process}|${line.level}|${line.record.msg}`
      const list = primaryTimestampsBySignature.get(sig)
      if (list) list.push(line.tsMs)
      else primaryTimestampsBySignature.set(sig, [line.tsMs])
    }
    const consumePrimaryDuplicate = (line: ParsedLogLine): boolean => {
      const timestamps = primaryTimestampsBySignature.get(`${line.process}|${line.level}|${line.record.msg}`)
      if (!timestamps || timestamps.length === 0) return false
      let bestIndex = -1
      let bestDelta = CROSS_SOURCE_DEDUP_WINDOW_MS + 1
      for (let i = 0; i < timestamps.length; i++) {
        const delta = Math.abs(line.tsMs - timestamps[i]!)
        if (delta <= CROSS_SOURCE_DEDUP_WINDOW_MS && delta < bestDelta) {
          bestDelta = delta
          bestIndex = i
        }
      }
      if (bestIndex < 0) return false
      timestamps.splice(bestIndex, 1)
      return true
    }
    for (const [id, source] of options.logSources ?? []) {
      const archiveDir = source.archiveDir.replaceAll(/^\/+|\/+$/gu, '') || 'extra'
      const intoLogs = source.process !== undefined && archiveDir === 'logs'
      let targets: Array<{ path: string; name: string }> = []
      if (source.file) {
        targets = [{ path: source.file, name: basename(source.file) }]
      } else if (source.dir && await ownedDirectory(source.dir, `log source ${id}`).catch(() => false)) {
        const pattern = source.pattern ?? (intoLogs ? /\.(?:jsonl|log|txt)(?:\.\d+)?$/u : /.+/u)
        targets = (await regularFiles(source.dir, name => pattern.test(name), ''))
          .sort(newestFirst)
          .slice(0, source.maxFiles ?? (intoLogs ? 20 : 10))
          .map(candidate => ({ path: candidate.path, name: candidate.name }))
      }
      for (const target of targets) {
        const limit = intoLogs
          ? Math.min(MAX_SINGLE_READ_BYTES, Math.max(0, MAX_TOTAL_RAW_LOG_BYTES - totalReadRaw))
          : MAX_EXTRA_LOG_BYTES
        if (limit <= 0) continue
        const read = await readRegularFileSafe(target.path, limit)
        if (!read) continue
        if (cutoffMs > 0 && read.mtimeMs < cutoffMs - 60_000) continue
        if (intoLogs) {
          totalReadRaw += read.bytes.byteLength
          const proc = source.process!
          const stream = `logs/${proc}.jsonl`
          const isNewestInStream = !seenStreams.has(stream)
          seenStreams.add(stream)
          const parsed = parseLogContent(read.bytes.toString('utf8'), stream, proc, read.mtimeMs, cutoffMs, read.truncated, maskFn, id, isNewestInStream)
          addParsedLines(parsed.filter(line => !consumePrimaryDuplicate(line)))
        } else {
          const redacted = maskFn(read.bytes.toString('utf8'))
          const data = Buffer.from(redacted, 'utf8')
          extraFiles.push({
            path: `${archiveDir}/${target.name}`,
            data,
            lines: redacted ? redacted.split('\n').length : 0,
            truncated: read.truncated,
            modified: new Date(read.mtimeMs),
          })
        }
      }
    }
  }

  const fixedEntries: CompressedZipEntry[] = []
  const fixedFiles: DiagnosticsFileEntry[] = []
  let fixedZipBytes = ZIP_EOCD_BYTES

  const { environment, summary: envSummary } = await buildEnvironment(options, desktopRuntime, maskFn, omitted)
  const envBuf = Buffer.from(`${JSON.stringify(environment, null, 2)}\n`, 'utf8')
  const envZip = await compressZipEntry({ name: 'environment.json', data: envBuf, modified })
  fixedEntries.push(envZip)
  fixedFiles.push({ path: 'environment.json', bytes: envBuf.byteLength, lines: envBuf.toString('utf8').split('\n').length, truncated: false })
  fixedZipBytes += envZip.zipBytes

  let crashCount = 0
  if (options.includeCrashes ?? true) {
    const crashCandidates: Candidate[] = []
    if (await ownedDirectory(mainDir, 'log')) {
      crashCandidates.push(...await regularFiles(mainDir!, name => CRASH_REPORT.test(name), 'crashes/'))
    }
    const parentLogs = dirname(hostDir)
    if (parentLogs !== mainDir && await ownedDirectory(parentLogs, 'Host log parent').catch(() => false)) {
      crashCandidates.push(...await regularFiles(parentLogs, name => /^startup-[\w.-]+\.log$/u.test(name), 'crashes/'))
    }
    const seenCrash = new Set<string>()
    for (const candidate of crashCandidates.sort(newestFirst)) {
      if (crashCount >= MAX_CRASH_FILES || seenCrash.has(candidate.name)) continue
      seenCrash.add(candidate.name)
      const read = await readRegularFileSafe(candidate.path, MAX_CRASH_FILE_BYTES)
      if (!read) continue
      const redacted = maskFn(read.bytes.toString('utf8'))
      const data = Buffer.from(redacted, 'utf8')
      const compressed = await compressZipEntry({ name: candidate.name, data, modified: new Date(read.mtimeMs) })
      if (fixedZipBytes + compressed.zipBytes > Math.floor(maxCompressedBytes * 0.75)) { omitted.push(candidate.name); continue }
      fixedEntries.push(compressed)
      fixedFiles.push({ path: candidate.name, bytes: data.byteLength, lines: redacted ? redacted.split('\n').length : 0, truncated: read.truncated })
      fixedZipBytes += compressed.zipBytes
      crashCount++
    }
  }

  for (const extra of extraFiles) {
    const compressed = await compressZipEntry({ name: extra.path, data: extra.data, modified: extra.modified })
    if (fixedZipBytes + compressed.zipBytes > Math.floor(maxCompressedBytes * 0.75)) { omitted.push(extra.path); continue }
    fixedEntries.push(compressed)
    fixedFiles.push({ path: extra.path, bytes: extra.data.byteLength, lines: extra.lines, truncated: extra.truncated })
    fixedZipBytes += compressed.zipBytes
  }

  let hasSession = false
  let sessionTruncated = false
  if (options.includeSession && options.sessionId) {
    const persistenceEntries = options.ctx
      ? await readSessionViaPersistence(options.ctx, options.sessionId, maskFn, omitted)
      : undefined
    const rawEntries = persistenceEntries !== undefined
      ? persistenceEntries
      : await readSessionFromDisk(homeDir, options.sessionId, maskFn).catch(() => undefined)
    if (rawEntries === undefined) {
      omitted.push(`session:${options.sessionId} (not found)`)
    } else if (rawEntries.length > 0) {
      let remainingSessionBudget = Math.max(0, Math.floor((maxCompressedBytes - fixedZipBytes) * 0.55))
      const acceptedEntries: CompressedZipEntry[] = []
      const acceptedFiles: DiagnosticsFileEntry[] = []
      let sessionZipUsed = 0
      for (const raw of rawEntries) {
        let content = raw.content
        let lines = raw.lines
        let truncated = false
        let data = Buffer.from(content, 'utf8')
        let compressed = await compressZipEntry({ name: raw.path, data, modified })
        if (compressed.zipBytes > remainingSessionBudget && raw.isJsonl && remainingSessionBudget > 512) {
          const ratio = data.byteLength > 0 ? compressed.zipBytes / data.byteLength : 1
          const targetRawBytes = Math.max(256, Math.floor((remainingSessionBudget / Math.max(ratio, 0.1)) * 0.85))
          const trimmed = trimSessionJsonlToBytes(content, targetRawBytes)
          content = trimmed.content
          lines = trimmed.lines
          truncated = trimmed.truncated
          data = Buffer.from(content, 'utf8')
          compressed = await compressZipEntry({ name: raw.path, data, modified })
        }
        if (compressed.zipBytes <= remainingSessionBudget) {
          acceptedEntries.push(compressed)
          acceptedFiles.push({ path: raw.path, bytes: data.byteLength, lines, truncated })
          remainingSessionBudget -= compressed.zipBytes
          sessionZipUsed += compressed.zipBytes
          if (truncated) {
            sessionTruncated = true
            omitted.push(`${raw.path}: trimmed oldest events to fit budget`)
          }
        } else {
          sessionTruncated = true
          omitted.push(`${raw.path} (exceeded budget)`)
        }
      }
      if (acceptedEntries.length > 0) {
        hasSession = true
        fixedEntries.push(...acceptedEntries)
        fixedFiles.push(...acceptedFiles)
        fixedZipBytes += sessionZipUsed
      }
    }
  }

  if (options.crashDumpsDir && await ownedDirectory(options.crashDumpsDir, 'crash dump')) {
    for (const candidate of (await crashDumps(options.crashDumpsDir)).sort(newestFirst)) {
      const read = await readRegularFileSafe(candidate.path, maxCompressedBytes)
      if (!read) { omitted.push(candidate.name); continue }
      const compressed = await compressZipEntry({ name: candidate.name, data: read.bytes, modified: new Date(read.mtimeMs) })
      if (fixedZipBytes + compressed.zipBytes > Math.floor(maxCompressedBytes * 0.85)) { omitted.push(candidate.name); continue }
      fixedEntries.push(compressed)
      fixedFiles.push({ path: candidate.name, bytes: read.bytes.byteLength, lines: 0, truncated: false })
      fixedZipBytes += compressed.zipBytes
    }
  }

  allLines.sort((a, b) => a.tsMs - b.tsMs)
  const generatedAt = formatLocalIso(modified)

  const finalize = async (kept: readonly ParsedLogLine[], dropped: readonly ParsedLogLine[]) => {
    const droppedByStream = new Map<string, number>()
    for (const row of dropped) droppedByStream.set(row.stream, (droppedByStream.get(row.stream) ?? 0) + 1)
    const logResult = await compressLogStreams(kept, droppedByStream, modified)
    const counts = { totalLines: 0, error: 0, warn: 0, info: 0, debug: 0, crashes: crashCount }
    const modules = new Set<string>()
    const processes = new Set<string>()
    for (const line of kept) { counts.totalLines++; counts[line.level]++; modules.add(line.record.module); processes.add(line.process) }
    const manifest: DiagnosticsManifest = {
      schemaVersion: 2, generatedAt, windowHours, maxBytes: maxCompressedBytes, redactionVersion: REDACTION_VERSION,
      hasSession, ...(hasSession && options.sessionId ? { sessionId: options.sessionId } : {}),
      truncated: dropped.length > 0 || sessionTruncated || omitted.length > 0,
      omittedLines: dropped.length,
      omittedTimeRange: dropped.length > 0 ? { from: dropped[0]!.record.ts, to: dropped[dropped.length - 1]!.record.ts } : null,
      counts, modules: [...modules].sort(), processes: [...processes].sort(),
      environment: envSummary, topErrors: buildTopErrors(kept),
      files: [...fixedFiles, ...logResult.fileEntries],
      omitted: [...omitted, ...(dropped.length > 0 ? [`logs: trimmed ${String(dropped.length)} oldest lines`] : [])],
    }
    const manifestZip = await compressZipEntry({ name: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), modified })
    const entries: CompressedZipEntry[] = [manifestZip, ...fixedEntries, ...logResult.compressed]
    return { entries, manifest, logResult, manifestZipBytes: manifestZip.zipBytes, sizeBytes: measureCompressedZipBytes(entries) }
  }

  // Pre-bound raw bytes to avoid compressing massive logs before single-pass compression.
  const preAvailable = Math.max(0, maxCompressedBytes - fixedZipBytes - 4096)
  const initialSelection = selectNewestByRawBytes(allLines, Math.min(MAX_TOTAL_RAW_LOG_BYTES, Math.max(preAvailable * 8, 64 * 1024)))
  const first = await finalize(initialSelection.kept, initialSelection.dropped)
  if (first.sizeBytes <= maxCompressedBytes) {
    return { entries: first.entries, manifest: first.manifest, sizeBytes: first.sizeBytes }
  }

  const available = maxCompressedBytes - fixedZipBytes - first.manifestZipBytes - 256
  if (available <= 0 || allLines.length === 0) {
    const empty = await finalize([], allLines)
    if (empty.sizeBytes <= maxCompressedBytes) return { entries: empty.entries, manifest: empty.manifest, sizeBytes: empty.sizeBytes }
    throw new Error(`tpcowork-diagnostics: diagnostic bundle exceeds ${String(maxCompressedBytes)} byte limit`)
  }
  const ratio = first.logResult.rawTotal > 0 ? first.logResult.compressedTotal / first.logResult.rawTotal : 1
  const trimmed = selectNewestByRawBytes(allLines, Math.max(0, Math.floor((available / Math.max(ratio, 0.05)) * 0.85)))
  const second = await finalize(trimmed.kept, trimmed.dropped)
  if (second.sizeBytes <= maxCompressedBytes) {
    return { entries: second.entries, manifest: second.manifest, sizeBytes: second.sizeBytes }
  }

  const strict = selectNewestByRawBytes(allLines, Math.max(0, maxCompressedBytes - fixedZipBytes - second.manifestZipBytes - 512))
  const final = await finalize(strict.kept, strict.dropped)
  if (final.sizeBytes > maxCompressedBytes) throw new Error(`tpcowork-diagnostics: diagnostic bundle exceeds ${String(maxCompressedBytes)} byte limit`)
  return { entries: final.entries, manifest: final.manifest, sizeBytes: final.sizeBytes }
}

const inFlight = new Map<string, Promise<PreparedBundle>>()
let queue: Promise<unknown> = Promise.resolve()

async function prepareBundleSingleFlight(options: CollectDiagnosticsBundleOptions): Promise<PreparedBundle> {
  const key = JSON.stringify([
    options.windowHours ?? 24,
    options.maxCompressedBytes ?? MAX_DIAGNOSTIC_BUNDLE_BYTES,
    Boolean(options.includeSession),
    options.sessionId ?? '',
    options.includeCrashes ?? true,
    options.mainLogsDir ?? '',
    options.hostLogsDir ?? '',
    options.dshHomeDir ?? '',
    options.crashDumpsDir ?? '',
    options.now ?? 0,
  ])
  const existing = inFlight.get(key)
  if (existing) return existing
  const task = queue.then(() => prepareBundleEntries(options), () => prepareBundleEntries(options))
  queue = task.catch(() => undefined)
  inFlight.set(key, task)
  try { return await task } finally { if (inFlight.get(key) === task) inFlight.delete(key) }
}

/** Collect a v2 diagnostic ZIP bundle into a temp directory with streaming atomic `0o600` write; caller owns `dispose()`. */
export async function collectDiagnosticsBundle(options: CollectDiagnosticsBundleOptions = {}): Promise<CollectedDiagnosticsBundle> {
  const prepared = await prepareBundleSingleFlight(options)
  const dir = await mkdtemp(join(tmpdir(), 'tpcowork-diag-bundle-'))
  const zipPath = join(dir, `diagnostics-${String(Date.now())}-${randomUUID()}.zip`)
  try {
    const written = await writeCompressedZipAtomic(zipPath, prepared.entries)
    return {
      zipPath,
      sizeBytes: written.sizeBytes,
      sha256: written.sha256,
      manifest: prepared.manifest,
      dispose: async () => { await rm(dir, { recursive: true, force: true }).catch(() => undefined) },
    }
  } catch (cause) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw cause
  }
}

/** Stream one single-tier 10 MiB v2 diagnostic ZIP atomically (`0o600`) to a user-selected `targetPath`. */
export async function exportDiagnosticsArchiveToPath(
  targetPath: string,
  options: CollectDiagnosticsBundleOptions = {},
): Promise<{ path: string; sizeBytes: number; sha256: string; manifest: DiagnosticsManifest }> {
  const parent = dirname(targetPath)
  await mkdir(parent, { recursive: true })
  if (!await ownedDirectory(parent, 'diagnostics export')) {
    throw new Error('tpcowork-diagnostics: export directory is unavailable')
  }
  const prepared = await prepareBundleSingleFlight({
    ...options,
    maxCompressedBytes: Math.min(options.maxCompressedBytes ?? MAX_DIAGNOSTIC_BUNDLE_BYTES, MAX_DIAGNOSTIC_BUNDLE_BYTES),
  })
  const written = await writeCompressedZipAtomic(targetPath, prepared.entries)
  return { path: targetPath, sizeBytes: written.sizeBytes, sha256: written.sha256, manifest: prepared.manifest }
}

/** Write one local diagnostics ZIP (schemaVersion: 2, 10 MiB cap) and keep only the newest three archives. */
export async function createDiagnosticsArchive(options: DiagnosticArchiveOptions): Promise<string> {
  const requested = options.maxEvidenceBytes ?? MAX_DIAGNOSTIC_BUNDLE_BYTES
  if (!Number.isSafeInteger(requested) || requested <= 0) throw new Error('tpcowork-diagnostics: evidence byte limit must be a positive integer')
  await mkdir(options.outDir, { recursive: true })
  if (!await ownedDirectory(options.outDir, 'diagnostics')) throw new Error('tpcowork-diagnostics: diagnostics directory is unavailable')

  const outPath = join(options.outDir, `diagnostics-${String(Date.now())}-${randomUUID()}.zip`)
  await exportDiagnosticsArchiveToPath(outPath, {
    ...(options.ctx !== undefined ? { ctx: options.ctx } : {}),
    ...(options.mainLogsDir !== undefined ? { mainLogsDir: options.mainLogsDir } : {}),
    ...(options.hostLogsDir !== undefined ? { hostLogsDir: options.hostLogsDir } : {}),
    ...(options.dshHomeDir !== undefined ? { dshHomeDir: options.dshHomeDir } : {}),
    ...(options.crashDumpsDir !== undefined ? { crashDumpsDir: options.crashDumpsDir } : {}),
    appName: options.appName,
    appVersion: options.appVersion,
    maxCompressedBytes: Math.min(requested, MAX_DIAGNOSTIC_BUNDLE_BYTES),
    windowHours: options.windowHours ?? 24,
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.includeSession !== undefined ? { includeSession: options.includeSession } : {}),
    ...(options.systemInfo !== undefined ? { systemInfo: options.systemInfo } : {}),
  })

  const archives: { path: string; mtimeMs: number }[] = []
  for (const name of await readdir(options.outDir)) {
    if (!DIAGNOSTIC_ARCHIVE.test(name)) continue
    try {
      const stats = await lstat(join(options.outDir, name))
      if (!stats.isSymbolicLink() && stats.isFile()) archives.push({ path: join(options.outDir, name), mtimeMs: stats.mtimeMs })
    } catch (cause) { if (!skippable(cause)) throw cause }
  }
  archives.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path, 'en'))
  for (const old of archives.slice(MAX_DIAGNOSTIC_ARCHIVES)) await unlink(old.path).catch(() => undefined)
  return outPath
}
