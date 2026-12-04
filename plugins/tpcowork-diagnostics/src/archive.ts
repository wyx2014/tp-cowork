/**
 * Diagnostic archive construction (schemaVersion: 2) with 24h window, tiered quotas (P0 > P1 > P2),
 * redactionVersion: 2 masking, crash & session collection, and atomic 0600 publication.
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { cpus, freemem, release, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type {
  CollectBundleOptions,
  CollectedDiagnosticsBundle,
  DiagnosticLogLevel,
  DiagnosticLogRecord,
  DiagnosticLogSource,
  DiagnosticProcess,
  DiagnosticsFileEntry,
  DiagnosticsManifest,
  DiagnosticsTopError,
} from './contract.ts'
import { isDesktopLogFileName, isJsonlLogFileName } from './log-files.ts'
import { maskSecrets, REDACTION_VERSION, truncateText } from './mask-secrets.ts'
import { dshHome, hostLogsDir as defaultHostLogsDir } from './paths.ts'
import { createZip, type ZipEntry } from './zip.ts'

/** Default 50 MiB compressed limit for full diagnostic bundles. */
export const MAX_DIAGNOSTIC_EVIDENCE_BYTES = 50 * 1024 * 1024
/** Compact 8 MiB compressed limit used on HTTP 413 downgrade retry. */
export const COMPACT_DIAGNOSTIC_BUNDLE_BYTES = 8 * 1024 * 1024
/** Legacy Base64 JSON PUT safe ZIP byte ceiling (~950 KiB -> ~1.27M Base64 chars < 1.4M). */
export const LEGACY_FEEDBACK_ARCHIVE_BYTES = 950 * 1024

const DIAGNOSTIC_ARCHIVE = /^diagnostics-\d+(?:-[0-9a-f-]+)?\.zip$/u
const MAX_DIAGNOSTIC_ARCHIVES = 3
const CRASH_REPORT = /^(?:crash-[\dTZ-]+-(?:host|web-boot|renderer|main)|pnpm-failed-[\w.-]+)\.log$/u
const LEGACY_LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3}) \[([DIWE])\] \[([^\]]+)\] (.*)$/u
const SKIPPABLE = new Set(['EACCES', 'EBUSY', 'ELOOP', 'ENOENT', 'ENOTDIR', 'EPERM'])
const MAX_SINGLE_READ_BYTES = 32 * 1024 * 1024

export interface SessionBundleSubagent {
  readonly id: string
  readonly jsonl: string
}

export interface SessionBundleData {
  readonly meta: Record<string, unknown>
  readonly jsonl: string
  readonly subagents: readonly SessionBundleSubagent[]
}

export interface CollectDiagnosticsBundleOptions extends CollectBundleOptions {
  readonly mainLogsDir?: string
  readonly hostLogsDir?: string
  readonly dshHomeDir?: string
  readonly crashDumpsDir?: string
  readonly appName?: string
  readonly appVersion?: string
  readonly extraSources?: readonly { readonly id: string; readonly source: DiagnosticLogSource }[]
  readonly environmentContributors?: ReadonlyMap<string, Record<string, unknown>>
  readonly systemInfo?: Readonly<Record<string, string>>
  readonly readSession?: (sessionId: string) => Promise<SessionBundleData | undefined>
  readonly now?: number
}

export interface DiagnosticArchiveOptions {
  readonly outDir: string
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

interface Candidate {
  readonly name: string
  readonly path: string
  readonly kind: 'log' | 'crash-report' | 'crash-dump'
  readonly size: number
  readonly mtimeMs: number
}

interface ParsedLogLine {
  readonly stream: string
  readonly process: DiagnosticProcess
  readonly level: DiagnosticLogLevel
  readonly tsMs: number
  readonly record: DiagnosticLogRecord
  readonly serialized: string
  readonly dedupKey: string
}

const skippable = (cause: unknown): boolean =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string' && SKIPPABLE.has(cause.code)

const newestFirst = (a: { mtimeMs: number; name: string }, b: { mtimeMs: number; name: string }): number =>
  b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name, 'en')

/** A directory that may be absent, but never a link: following one could archive unintended files. */
async function ownedDirectory(directory: string | undefined, what: string): Promise<boolean> {
  if (directory === undefined || directory === '') return false
  try {
    const stats = await lstat(directory)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`tpcowork-diagnostics: refusing linked ${what} directory`)
    }
    return true
  } catch (cause) {
    if (skippable(cause)) return false
    throw cause
  }
}

async function regularFiles(
  directory: string,
  accept: (name: string) => boolean,
  prefix: string,
  kind: Candidate['kind'],
): Promise<Candidate[]> {
  const found: Candidate[] = []
  for (const name of await readdir(directory)) {
    if (!accept(name)) continue
    const path = join(directory, name)
    try {
      const stats = await lstat(path)
      if (!stats.isSymbolicLink() && stats.isFile()) {
        found.push({ name: `${prefix}${name}`, path, kind, size: stats.size, mtimeMs: stats.mtimeMs })
      }
    } catch (cause) {
      if (!skippable(cause)) throw cause
    }
  }
  return found
}

async function crashDumps(directory: string): Promise<Candidate[]> {
  const found: Candidate[] = []
  const pending = [{ path: directory, relative: '' }]
  while (pending.length > 0) {
    const current = pending.pop()!
    let names: string[]
    try { names = await readdir(current.path) }
    catch (cause) { if (skippable(cause)) continue; throw cause }
    for (const name of names) {
      const path = join(current.path, name)
      const relative = current.relative === '' ? name : `${current.relative}/${name}`
      try {
        const stats = await lstat(path)
        if (stats.isSymbolicLink()) continue
        if (stats.isDirectory()) pending.push({ path, relative })
        else if (stats.isFile() && name.toLowerCase().endsWith('.dmp')) {
          found.push({ name: `crash-dumps/${relative}`, path, kind: 'crash-dump', size: stats.size, mtimeMs: stats.mtimeMs })
        }
      } catch (cause) {
        if (!skippable(cause)) throw cause
      }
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
    if (stats.size <= maxBytes) {
      const bytes = await handle.readFile()
      return { bytes, mtimeMs: stats.mtimeMs, truncated: false }
    }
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
  if (lower === 'error' || lower === 'e') return 'error'
  if (lower === 'warn' || lower === 'warning' || lower === 'w') return 'warn'
  if (lower === 'debug' || lower === 'd') return 'debug'
  return 'info'
}

function normalizeProcess(value: unknown, fallback: DiagnosticProcess): DiagnosticProcess {
  if (value === 'main' || value === 'host' || value === 'renderer' || value === 'mcp') return value
  return fallback
}

function parseLocalLegacyTs(datePart: string, timePart: string): number {
  const parsed = Date.parse(`${datePart}T${timePart}`)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function streamPathForProcess(proc: DiagnosticProcess): string {
  return `logs/${proc}.jsonl`
}

function inferProcessFromFilename(name: string, fallback: DiagnosticProcess): DiagnosticProcess {
  if (name.startsWith('main-')) return 'main'
  if (name.startsWith('renderer-')) return 'renderer'
  if (name.startsWith('mcp-')) return 'mcp'
  if (name.startsWith('host-')) return 'host'
  return fallback
}

function parseLogContent(
  text: string,
  stream: string,
  defaultProcess: DiagnosticProcess,
  fallbackMtimeMs: number,
  cutoffMs: number,
  skipFirstPartialLine: boolean,
): ParsedLogLine[] {
  let content = text
  if (skipFirstPartialLine) {
    const nl = content.indexOf('\n')
    content = nl === -1 ? '' : content.slice(nl + 1)
  }
  const results: ParsedLogLine[] = []
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let record: DiagnosticLogRecord | undefined
    let tsMs = fallbackMtimeMs

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        if (typeof parsed.msg === 'string' && typeof parsed.module === 'string') {
          const parsedTs = typeof parsed.ts === 'string' ? Date.parse(parsed.ts) : NaN
          tsMs = Number.isFinite(parsedTs) ? parsedTs : fallbackMtimeMs
          const level = normalizeLevel(parsed.level)
          const proc = normalizeProcess(parsed.process, defaultProcess)
          const clean = JSON.parse(maskSecrets(JSON.stringify(parsed))) as Record<string, unknown>
          record = {
            ...clean,
            ts: typeof clean.ts === 'string' ? clean.ts : new Date(tsMs).toISOString(),
            level,
            process: proc,
            module: String(clean.module),
            msg: String(clean.msg),
          }
        }
      } catch {
        // Fall through to legacy/plain line handling.
      }
    }

    if (!record) {
      const legacy = LEGACY_LINE.exec(trimmed)
      if (legacy) {
        tsMs = parseLocalLegacyTs(legacy[1]!, legacy[2]!)
        const level = normalizeLevel(legacy[3])
        const moduleName = legacy[4]!.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-') || 'host'
        const msg = maskSecrets(legacy[5]!)
        record = {
          ts: new Date(tsMs).toISOString(),
          level,
          process: defaultProcess,
          module: moduleName,
          msg,
        }
      } else {
        const masked = maskSecrets(trimmed)
        record = {
          ts: new Date(fallbackMtimeMs).toISOString(),
          level: 'info',
          process: defaultProcess,
          module: defaultProcess === 'main' ? 'boot' : 'host',
          msg: masked,
        }
      }
    }

    if (cutoffMs > 0 && tsMs < cutoffMs) continue
    const serialized = JSON.stringify(record)
    const dedupKey = `${record.ts}|${record.level}|${record.process}|${record.module}|${record.event ?? ''}|${record.msg}`
    results.push({
      stream,
      process: record.process,
      level: record.level,
      tsMs,
      record,
      serialized,
      dedupKey,
    })
  }
  return results
}

function isSafeSessionId(sessionId: string): boolean {
  return sessionId.length > 0 && sessionId.length <= 200 && !/[\\/\0]/u.test(sessionId) && !sessionId.includes('..')
}

async function readJsonlOrZstd(filePath: string): Promise<string | undefined> {
  const read = await readRegularFileSafe(filePath, MAX_DIAGNOSTIC_EVIDENCE_BYTES)
  if (!read) return undefined
  if (filePath.endsWith('.zstd')) {
    try {
      return zstdDecompressSync(read.bytes).toString('utf8')
    } catch {
      return undefined
    }
  }
  return read.bytes.toString('utf8')
}

function redactSessionJsonl(raw: string): string {
  const lines: string[] = []
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    lines.push(maskSecrets(trimmed))
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

async function readSessionFromDisk(homeDir: string, sessionId: string): Promise<SessionBundleData | undefined> {
  if (!isSafeSessionId(sessionId)) return undefined
  const sessionsRoot = join(homeDir, 'sessions')
  if (!await ownedDirectory(sessionsRoot, 'sessions')) return undefined

  const foundLogs: Array<{ id: string; parentSession?: string; header: Record<string, unknown>; path: string }> = []
  const queue: string[] = [sessionsRoot]
  let visited = 0
  while (queue.length > 0 && visited < 4000) {
    const dir = queue.pop()!
    visited++
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) }
    catch { continue }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        // Explicitly skip binary media / attachment folders.
        if (entry.name === 'attachments' || entry.name === 'media' || entry.name === 'blobs') continue
        queue.push(fullPath)
      } else if (entry.isFile() && (entry.name === 'session.v4.jsonl' || entry.name === 'session.v4.jsonl.zstd')) {
        const text = await readJsonlOrZstd(fullPath)
        if (!text) continue
        const firstLine = text.split(/\r?\n/u, 1)[0]?.trim()
        if (!firstLine) continue
        try {
          const header = JSON.parse(firstLine) as Record<string, unknown>
          const id = typeof header.id === 'string' ? header.id : undefined
          if (!id) continue
          const parentSession = typeof header.parentSession === 'string' ? header.parentSession : undefined
          if (id === sessionId || parentSession === sessionId) {
            foundLogs.push({ id, ...(parentSession ? { parentSession } : {}), header, path: fullPath })
          }
        } catch { /* skip unreadable header */ }
      }
    }
  }

  const primary = foundLogs.find(item => item.id === sessionId)
  if (!primary) return undefined
  const primaryText = await readJsonlOrZstd(primary.path)
  if (!primaryText) return undefined
  const subagents: SessionBundleSubagent[] = []
  for (const child of foundLogs) {
    if (child.id === sessionId || !isSafeSessionId(child.id)) continue
    const childText = await readJsonlOrZstd(child.path)
    if (!childText) continue
    subagents.push({ id: child.id, jsonl: redactSessionJsonl(childText) })
  }
  return {
    meta: {
      sessionId,
      ...(typeof primary.header.title === 'string' ? { title: maskSecrets(primary.header.title) } : {}),
      ...(typeof primary.header.cwd === 'string' ? { cwd: maskSecrets(primary.header.cwd) } : {}),
      ...(typeof primary.header.createdAt === 'number' ? { createdAt: primary.header.createdAt } : {}),
      subagentCount: subagents.length,
    },
    jsonl: redactSessionJsonl(primaryText),
    subagents,
  }
}

async function readRuntimeEnv(mainLogsDir: string | undefined): Promise<Record<string, unknown>> {
  if (!mainLogsDir) return {}
  const read = await readRegularFileSafe(join(mainLogsDir, 'runtime-env.json'), 256 * 1024)
  if (!read) return {}
  try {
    const parsed = JSON.parse(read.bytes.toString('utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function buildEnvironmentSnapshot(
  options: CollectDiagnosticsBundleOptions,
  runtimeEnv: Record<string, unknown>,
): Record<string, unknown> {
  const env = process.env
  const proxyFlag = (keys: readonly string[]): 'configured' | 'none' =>
    keys.some(k => Boolean(env[k]?.trim())) ? 'configured' : 'none'
  const cpuList = cpus()
  const runtimeApp = (runtimeEnv.app && typeof runtimeEnv.app === 'object' ? runtimeEnv.app : {}) as Record<string, unknown>
  const runtimeMeta = (runtimeEnv.runtime && typeof runtimeEnv.runtime === 'object' ? runtimeEnv.runtime : {}) as Record<string, unknown>

  const result: Record<string, unknown> = {
    app: {
      name: options.appName ?? env.DSH_APP_NAME ?? (typeof runtimeApp.name === 'string' ? runtimeApp.name : 'TP Cowork'),
      version: options.appVersion ?? env.TPCOWORK_APP_VERSION ?? env.DSH_APP_VERSION ?? (typeof runtimeApp.version === 'string' ? runtimeApp.version : 'unknown'),
      ...(typeof runtimeApp.dshVersion === 'string' ? { dshVersion: runtimeApp.dshVersion } : {}),
    },
    os: {
      platform: process.platform,
      release: release(),
      arch: process.arch,
      cpu: cpuList[0]?.model ?? 'unknown',
      totalMemoryMB: Math.round(totalmem() / (1024 * 1024)),
      freeMemoryMB: Math.round(freemem() / (1024 * 1024)),
    },
    runtime: {
      node: process.version,
      electron: env.DSH_ELECTRON_VERSION ?? process.versions.electron ?? (typeof runtimeMeta.electron === 'string' ? runtimeMeta.electron : 'unknown'),
      chrome: env.DSH_CHROME_VERSION ?? process.versions.chrome ?? (typeof runtimeMeta.chrome === 'string' ? runtimeMeta.chrome : 'unknown'),
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      pid: process.pid,
    },
    network: {
      httpProxy: proxyFlag(['HTTP_PROXY', 'http_proxy']),
      httpsProxy: proxyFlag(['HTTPS_PROXY', 'https_proxy']),
      noProxy: env.NO_PROXY ?? env.no_proxy ?? '',
      extraCaCerts: proxyFlag(['NODE_EXTRA_CA_CERTS']),
    },
    model: {},
    mcp: { servers: [] },
    plugins: { loaded: [], failed: [] },
    tpcowork: {},
  }

  if (options.systemInfo) {
    result.systemInfo = Object.fromEntries(
      Object.entries(options.systemInfo).map(([k, v]) => [k, maskSecrets(v.replace(/[\r\n]+/gu, ' '))]),
    )
  }

  if (options.environmentContributors) {
    for (const [id, data] of options.environmentContributors) {
      const redacted = JSON.parse(maskSecrets(JSON.stringify(data))) as Record<string, unknown>
      if (id === 'tpcowork') {
        result.tpcowork = redacted
        if (redacted.model && typeof redacted.model === 'object') result.model = redacted.model
        if (redacted.mcp && typeof redacted.mcp === 'object') result.mcp = redacted.mcp
      } else {
        result[id] = redacted
      }
    }
  }
  return result
}

function buildTopErrors(records: readonly ParsedLogLine[]): DiagnosticsTopError[] {
  const buckets = new Map<string, { item: DiagnosticsTopError; tsMs: number }>()
  for (const row of records) {
    if (row.level !== 'error' && row.level !== 'warn') continue
    const normalizedMsg = truncateText(row.record.msg, 240)
    const key = `${row.level}|${row.process}|${row.record.module}|${row.record.event ?? ''}|${normalizedMsg}`
    const existing = buckets.get(key)
    if (existing) {
      existing.item = {
        ...existing.item,
        ...(row.tsMs >= existing.tsMs ? { ts: row.record.ts } : {}),
        count: existing.item.count + 1,
      }
      if (row.tsMs >= existing.tsMs) existing.tsMs = row.tsMs
    } else {
      buckets.set(key, {
        tsMs: row.tsMs,
        item: {
          ts: row.record.ts,
          level: row.level,
          process: row.process,
          module: row.record.module,
          ...(row.record.event ? { event: row.record.event } : {}),
          msg: normalizedMsg,
          ...(row.record.sessionId ? { sessionId: row.record.sessionId } : {}),
          ...(row.record.requestId ? { requestId: row.record.requestId } : {}),
          count: 1,
        },
      })
    }
  }
  return [...buckets.values()]
    .sort((a, b) => {
      if (a.item.level !== b.item.level) return a.item.level === 'error' ? -1 : 1
      return b.item.count - a.item.count || b.tsMs - a.tsMs
    })
    .slice(0, 20)
    .map(entry => entry.item)
}

function buildManifest(params: {
  generatedAt: string
  windowHours: number
  profile: 'full' | 'compact'
  hasSession: boolean
  sessionId?: string
  includedLogLines: readonly ParsedLogLine[]
  crashCount: number
  fileEntries: readonly DiagnosticsFileEntry[]
  omitted: readonly string[]
}): DiagnosticsManifest {
  const counts = { totalLines: 0, error: 0, warn: 0, info: 0, debug: 0, crashes: params.crashCount }
  const modules = new Set<string>()
  const processes = new Set<string>()
  for (const line of params.includedLogLines) {
    counts.totalLines++
    counts[line.level]++
    modules.add(line.record.module)
    processes.add(line.process)
  }
  return {
    schemaVersion: 2,
    generatedAt: params.generatedAt,
    windowHours: params.windowHours,
    profile: params.profile,
    redactionVersion: REDACTION_VERSION,
    hasSession: params.hasSession,
    ...(params.hasSession && params.sessionId ? { sessionId: params.sessionId } : {}),
    counts,
    modules: [...modules].sort(),
    processes: [...processes].sort(),
    topErrors: buildTopErrors(params.includedLogLines),
    files: [...params.fileEntries],
    omitted: [...params.omitted],
  }
}

interface BuiltZipBundle {
  readonly zip: Buffer
  readonly manifest: DiagnosticsManifest
  readonly environment: Record<string, unknown>
}

async function buildBundleZip(options: CollectDiagnosticsBundleOptions): Promise<BuiltZipBundle> {
  const now = options.now ?? Date.now()
  const profile: 'full' | 'compact' = options.profile ?? 'full'
  const windowHours = options.windowHours ?? 24
  const maxCompressedBytes = options.maxCompressedBytes
    ?? (profile === 'compact' ? COMPACT_DIAGNOSTIC_BUNDLE_BYTES : MAX_DIAGNOSTIC_EVIDENCE_BYTES)
  if (!Number.isSafeInteger(maxCompressedBytes) || maxCompressedBytes <= 0) {
    throw new Error('tpcowork-diagnostics: evidence byte limit must be a positive integer')
  }
  const cutoffMs = windowHours > 0 ? now - windowHours * 60 * 60 * 1000 : -1
  const includeCrashes = options.includeCrashes ?? true
  const homeDir = options.dshHomeDir ?? dshHome()
  const mainDir = options.mainLogsDir ?? process.env.DSH_DESKTOP_LOGS_DIR
  const hostDir = options.hostLogsDir ?? defaultHostLogsDir()

  const crashEntries: Array<{ name: string; data: Buffer; mtimeMs: number; lines: number }> = []
  const dumpEntries: Array<{ name: string; data: Buffer; mtimeMs: number }> = []
  const seenDedup = new Set<string>()
  const p0Lines: ParsedLogLine[] = []
  const p2Lines: ParsedLogLine[] = []
  const omitted: string[] = []

  const ingestLines = (lines: ParsedLogLine[]) => {
    for (const line of lines) {
      if (seenDedup.has(line.dedupKey)) continue
      seenDedup.add(line.dedupKey)
      if (line.level === 'error' || line.level === 'warn') p0Lines.push(line)
      else p2Lines.push(line)
    }
  }

  const ingestLogDir = async (directory: string | undefined, what: string, defaultProcess: DiagnosticProcess) => {
    if (!await ownedDirectory(directory, what)) return
    const allFiles = await regularFiles(
      directory!,
      name => isJsonlLogFileName(name) || isDesktopLogFileName(name),
      '',
      'log',
    )
    // Sort newest first; read ALL files whose mtime overlaps the window (never skip .error.log!).
    for (const file of allFiles.sort(newestFirst)) {
      if (cutoffMs > 0 && file.mtimeMs < cutoffMs - 60_000) continue
      const read = await readRegularFileSafe(file.path)
      if (!read || read.bytes.byteLength === 0) continue
      const proc = inferProcessFromFilename(file.name, defaultProcess)
      const stream = streamPathForProcess(proc)
      const parsed = parseLogContent(read.bytes.toString('utf8'), stream, proc, read.mtimeMs, cutoffMs, read.truncated)
      ingestLines(parsed)
    }
  }

  if (windowHours > 0) {
    await ingestLogDir(mainDir, 'log', 'main')
    await ingestLogDir(hostDir, 'Host log', 'host')

    for (const extra of options.extraSources ?? []) {
      const { source } = extra
      const proc = source.process ?? 'host'
      const streamName = `${source.archiveDir.replace(/\/+$/u, '')}/${extra.id.replace(/[^a-z0-9._-]+/giu, '-')}.jsonl`
      if (source.file) {
        const read = await readRegularFileSafe(source.file)
        if (read && read.bytes.byteLength > 0 && (cutoffMs <= 0 || read.mtimeMs >= cutoffMs - 60_000)) {
          ingestLines(parseLogContent(read.bytes.toString('utf8'), streamName, proc, read.mtimeMs, cutoffMs, read.truncated))
        }
      } else if (source.dir && await ownedDirectory(source.dir, `extra log (${extra.id})`)) {
        const files = await regularFiles(source.dir, name => source.pattern ? source.pattern.test(name) : true, '', 'log')
        for (const file of files.sort(newestFirst).slice(0, source.maxFiles ?? 8)) {
          if (cutoffMs > 0 && file.mtimeMs < cutoffMs - 60_000) continue
          const read = await readRegularFileSafe(file.path)
          if (!read || read.bytes.byteLength === 0) continue
          ingestLines(parseLogContent(read.bytes.toString('utf8'), streamName, proc, read.mtimeMs, cutoffMs, read.truncated))
        }
      }
    }
  }

  if (includeCrashes && await ownedDirectory(mainDir, 'log')) {
    const crashes = await regularFiles(mainDir!, name => CRASH_REPORT.test(name), 'crashes/', 'crash-report')
    for (const candidate of crashes.sort(newestFirst)) {
      const read = await readRegularFileSafe(candidate.path)
      if (!read) continue
      const redacted = maskSecrets(read.bytes.toString('utf8'))
      const data = Buffer.from(redacted, 'utf8')
      crashEntries.push({
        name: candidate.name,
        data,
        mtimeMs: read.mtimeMs,
        lines: redacted ? redacted.split('\n').length : 0,
      })
    }
  }

  if (options.crashDumpsDir && await ownedDirectory(options.crashDumpsDir, 'crash dump')) {
    const dumps = await crashDumps(options.crashDumpsDir)
    for (const candidate of dumps.sort(newestFirst)) {
      const read = await readRegularFileSafe(candidate.path, maxCompressedBytes)
      if (!read) { omitted.push(candidate.name); continue }
      dumpEntries.push({ name: candidate.name, data: read.bytes, mtimeMs: read.mtimeMs })
    }
  }

  // P1: Optional problem session transcript (no binary media files).
  let sessionData: SessionBundleData | undefined
  if (options.includeSession && options.sessionId) {
    try {
      sessionData = options.readSession
        ? await options.readSession(options.sessionId)
        : await readSessionFromDisk(homeDir, options.sessionId)
      if (!sessionData) omitted.push(`session:${options.sessionId} (not found)`)
    } catch {
      omitted.push(`session:${options.sessionId} (unreadable)`)
    }
  }

  const runtimeEnv = await readRuntimeEnv(mainDir)
  const environment = buildEnvironmentSnapshot(options, runtimeEnv)
  const envBuffer = Buffer.from(`${JSON.stringify(environment, null, 2)}\n`, 'utf8')
  const generatedAt = new Date(now).toISOString()

  // Sort P2 newest-first so slicing prefix keeps the most recent info/debug records.
  p2Lines.sort((a, b) => b.tsMs - a.tsMs)

  const assemble = async (
    keptP0: readonly ParsedLogLine[],
    keptP2Count: number,
    includeSubagents: boolean,
    sessionMaxLines: number | undefined,
    includeDumps: boolean,
    extraOmitted: readonly string[],
  ): Promise<{ zip: Buffer; manifest: DiagnosticsManifest }> => {
    const keptP2 = keptP2Count >= p2Lines.length ? p2Lines : p2Lines.slice(0, keptP2Count)
    const truncatedP2 = keptP2Count < p2Lines.length
    const allKept = [...keptP0, ...keptP2]

    const byStream = new Map<string, ParsedLogLine[]>()
    for (const row of allKept) {
      const list = byStream.get(row.stream) ?? []
      list.push(row)
      byStream.set(row.stream, list)
    }

    const p2StreamTotals = new Map<string, number>()
    for (const row of p2Lines) p2StreamTotals.set(row.stream, (p2StreamTotals.get(row.stream) ?? 0) + 1)
    const p2StreamKept = new Map<string, number>()
    for (const row of keptP2) p2StreamKept.set(row.stream, (p2StreamKept.get(row.stream) ?? 0) + 1)

    const zipEntries: ZipEntry[] = []
    const fileEntries: DiagnosticsFileEntry[] = []
    const currentOmitted = [...omitted, ...extraOmitted]

    zipEntries.push({ name: 'environment.json', data: envBuffer, modified: new Date(now) })
    fileEntries.push({ path: 'environment.json', bytes: envBuffer.byteLength, lines: envBuffer.toString('utf8').split('\n').length, truncated: false })

    for (const [stream, rows] of [...byStream.entries()].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
      rows.sort((a, b) => a.tsMs - b.tsMs)
      const content = `${rows.map(r => r.serialized).join('\n')}\n`
      const data = Buffer.from(content, 'utf8')
      const truncated = truncatedP2 && (p2StreamKept.get(stream) ?? 0) < (p2StreamTotals.get(stream) ?? 0)
      zipEntries.push({ name: stream, data, modified: new Date(now) })
      fileEntries.push({ path: stream, bytes: data.byteLength, lines: rows.length, truncated })
      if (truncated) {
        const dropped = (p2StreamTotals.get(stream) ?? 0) - (p2StreamKept.get(stream) ?? 0)
        currentOmitted.push(`${stream}: trimmed ${String(dropped)} older info/debug lines`)
      }
    }

    for (const crash of crashEntries) {
      zipEntries.push({ name: crash.name, data: crash.data, modified: new Date(crash.mtimeMs) })
      fileEntries.push({ path: crash.name, bytes: crash.data.byteLength, lines: crash.lines, truncated: false })
    }

    if (includeDumps) {
      for (const dump of dumpEntries) {
        zipEntries.push({ name: dump.name, data: dump.data, modified: new Date(dump.mtimeMs) })
        fileEntries.push({ path: dump.name, bytes: dump.data.byteLength, lines: 0, truncated: false })
      }
    } else if (dumpEntries.length > 0) {
      for (const dump of dumpEntries) currentOmitted.push(dump.name)
    }

    let hasSession = false
    if (sessionData && (sessionMaxLines === undefined || sessionMaxLines > 0)) {
      hasSession = true
      const metaBuf = Buffer.from(`${JSON.stringify(sessionData.meta, null, 2)}\n`, 'utf8')
      zipEntries.push({ name: 'session/session-meta.json', data: metaBuf, modified: new Date(now) })
      fileEntries.push({ path: 'session/session-meta.json', bytes: metaBuf.byteLength, lines: metaBuf.toString('utf8').split('\n').length, truncated: false })

      const rawLines = sessionData.jsonl.split('\n').filter(Boolean)
      const keepLines = sessionMaxLines !== undefined && rawLines.length > sessionMaxLines
        ? [rawLines[0]!, ...rawLines.slice(rawLines.length - Math.max(1, sessionMaxLines - 1))]
        : rawLines
      const sessionTruncated = keepLines.length < rawLines.length
      const sessionBuf = Buffer.from(keepLines.length > 0 ? `${keepLines.join('\n')}\n` : '', 'utf8')
      zipEntries.push({ name: 'session/session.v4.jsonl', data: sessionBuf, modified: new Date(now) })
      fileEntries.push({ path: 'session/session.v4.jsonl', bytes: sessionBuf.byteLength, lines: keepLines.length, truncated: sessionTruncated })
      if (sessionTruncated) currentOmitted.push(`session/session.v4.jsonl: trimmed ${String(rawLines.length - keepLines.length)} older lines`)

      if (includeSubagents) {
        for (const sub of sessionData.subagents) {
          const subPath = `session/subagents/${sub.id}/session.v4.jsonl`
          const subBuf = Buffer.from(sub.jsonl, 'utf8')
          zipEntries.push({ name: subPath, data: subBuf, modified: new Date(now) })
          fileEntries.push({ path: subPath, bytes: subBuf.byteLength, lines: sub.jsonl ? sub.jsonl.split('\n').filter(Boolean).length : 0, truncated: false })
        }
      } else if (sessionData.subagents.length > 0) {
        currentOmitted.push(`session/subagents/* (${String(sessionData.subagents.length)} omitted for budget)`)
      }
    } else if (sessionData) {
      currentOmitted.push('session/* (omitted for budget)')
    }

    const manifest = buildManifest({
      generatedAt,
      windowHours,
      profile,
      hasSession,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      includedLogLines: allKept,
      crashCount: crashEntries.length,
      fileEntries,
      omitted: currentOmitted,
    })
    const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    const zip = await createZip([
      { name: 'manifest.json', data: manifestBuf, modified: new Date(now) },
      ...zipEntries,
    ])
    return { zip, manifest }
  }

  // Tiered quota fitting: try full P0 + P1 + P2 first.
  let built = await assemble(p0Lines, p2Lines.length, true, undefined, true, [])
  if (built.zip.byteLength <= maxCompressedBytes) {
    return { ...built, environment }
  }

  // Drop crash dumps first if present (local export).
  if (dumpEntries.length > 0) {
    built = await assemble(p0Lines, p2Lines.length, true, undefined, false, [])
    if (built.zip.byteLength <= maxCompressedBytes) return { ...built, environment }
  }

  // Binary search P2 info/debug lines (keeping newest) while preserving ALL P0 + P1.
  if (p2Lines.length > 0) {
    const p0p1Only = await assemble(p0Lines, 0, true, undefined, false, [])
    if (p0p1Only.zip.byteLength <= maxCompressedBytes) {
      let low = 0
      let high = p2Lines.length - 1
      let best = p0p1Only
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const candidate = await assemble(p0Lines, mid, true, undefined, false, [])
        if (candidate.zip.byteLength <= maxCompressedBytes) {
          best = candidate
          low = mid + 1
        } else {
          high = mid - 1
        }
      }
      return { ...best, environment }
    }
    built = p0p1Only
  }

  // If still over budget with P2=0, trim P1 (subagents first, then session lines) while keeping P0 intact.
  if (sessionData) {
    if (sessionData.subagents.length > 0) {
      built = await assemble(p0Lines, 0, false, undefined, false, [])
      if (built.zip.byteLength <= maxCompressedBytes) return { ...built, environment }
    }
    const totalSessionLines = sessionData.jsonl.split('\n').filter(Boolean).length
    const noSession = await assemble(p0Lines, 0, false, 0, false, [])
    if (noSession.zip.byteLength <= maxCompressedBytes && totalSessionLines > 0) {
      let low = 1
      let high = totalSessionLines - 1
      let best = noSession
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const candidate = await assemble(p0Lines, 0, false, mid, false, [])
        if (candidate.zip.byteLength <= maxCompressedBytes) {
          best = candidate
          low = mid + 1
        } else {
          high = mid - 1
        }
      }
      return { ...best, environment }
    }
    built = noSession
  }

  // Extreme fallback (e.g. tiny explicit budget): keep newest P0 warn/error lines that fit.
  if (built.zip.byteLength > maxCompressedBytes && p0Lines.length > 0) {
    const sortedP0 = [...p0Lines].sort((a, b) => b.tsMs - a.tsMs)
    let low = 0
    let high = sortedP0.length - 1
    let best = await assemble([], 0, false, 0, false, [`p0 logs trimmed for ${String(maxCompressedBytes)}B budget`])
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const candidate = await assemble(
        sortedP0.slice(0, mid),
        0,
        false,
        0,
        false,
        mid < sortedP0.length ? [`p0 logs trimmed: kept newest ${String(mid)}/${String(sortedP0.length)} warn/error lines`] : [],
      )
      if (candidate.zip.byteLength <= maxCompressedBytes) {
        best = candidate
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return { ...best, environment }
  }

  return { ...built, environment }
}

/**
 * Collect a v2 diagnostic ZIP bundle into a temporary directory with atomic 0600 write.
 * Callers must invoke `bundle.dispose()` in a `finally` block after uploading or copying.
 */
export async function collectDiagnosticsBundle(options: CollectDiagnosticsBundleOptions = {}): Promise<CollectedDiagnosticsBundle> {
  const { zip, manifest } = await buildBundleZip(options)
  const dir = await mkdtemp(join(tmpdir(), 'tpcowork-diag-bundle-'))
  const zipPath = join(dir, `diagnostics-${String(Date.now())}-${randomUUID()}.zip`)
  const tmpPath = `${zipPath}.tmp`
  try {
    await writeFile(tmpPath, zip, { mode: 0o600 })
    await rename(tmpPath, zipPath)
  } catch (cause) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw cause
  }
  const sha256 = createHash('sha256').update(zip).digest('hex')
  return {
    zipPath,
    sizeBytes: zip.byteLength,
    sha256,
    manifest,
    dispose: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

/**
 * Legacy Base64 ZIP helper retained for old desktop IPC & legacy SkillHub PUT fallback.
 * Uses the upgraded v2 schema (manifest.json, environment.json, crashes/*, deduplicated logs/*)
 * and never drops `.error.log` due to shared-budget exhaustion.
 */
export async function createFeedbackLogArchive(
  mainLogsDir: string,
  hostLogsDir: string,
  options: Omit<CollectDiagnosticsBundleOptions, 'mainLogsDir' | 'hostLogsDir'> = {},
): Promise<string | null> {
  const { zip, manifest } = await buildBundleZip({
    ...options,
    mainLogsDir,
    hostLogsDir,
    profile: options.profile ?? 'compact',
    maxCompressedBytes: options.maxCompressedBytes ?? LEGACY_FEEDBACK_ARCHIVE_BYTES,
  })
  if (manifest.counts.totalLines === 0 && manifest.counts.crashes === 0 && !manifest.hasSession) {
    return null
  }
  return zip.toString('base64')
}

/** Write one local diagnostics ZIP (schemaVersion: 2) and keep only the newest three archives. */
export async function createDiagnosticsArchive(options: DiagnosticArchiveOptions): Promise<string> {
  const budget = options.maxEvidenceBytes ?? MAX_DIAGNOSTIC_EVIDENCE_BYTES
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error('tpcowork-diagnostics: evidence byte limit must be a positive integer')
  }
  await mkdir(options.outDir, { recursive: true })
  if (!await ownedDirectory(options.outDir, 'diagnostics')) {
    throw new Error('tpcowork-diagnostics: diagnostics directory is unavailable')
  }

  const { zip } = await buildBundleZip({
    ...(options.mainLogsDir !== undefined ? { mainLogsDir: options.mainLogsDir } : {}),
    ...(options.hostLogsDir !== undefined ? { hostLogsDir: options.hostLogsDir } : {}),
    ...(options.dshHomeDir !== undefined ? { dshHomeDir: options.dshHomeDir } : {}),
    ...(options.crashDumpsDir !== undefined ? { crashDumpsDir: options.crashDumpsDir } : {}),
    appName: options.appName,
    appVersion: options.appVersion,
    maxCompressedBytes: budget,
    windowHours: options.windowHours ?? 24,
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.includeSession !== undefined ? { includeSession: options.includeSession } : {}),
    ...(options.systemInfo !== undefined ? { systemInfo: options.systemInfo } : {}),
    profile: 'full',
  })

  const outPath = join(options.outDir, `diagnostics-${String(Date.now())}-${randomUUID()}.zip`)
  const temporary = `${outPath}.tmp`
  try {
    await writeFile(temporary, zip, { mode: 0o600 })
    await rename(temporary, outPath)
  } catch (cause) {
    await unlink(temporary).catch(() => undefined)
    throw cause
  }

  const archives: { path: string; mtimeMs: number }[] = []
  for (const name of await readdir(options.outDir)) {
    if (!DIAGNOSTIC_ARCHIVE.test(name)) continue
    try {
      const stats = await lstat(join(options.outDir, name))
      if (!stats.isSymbolicLink() && stats.isFile()) {
        archives.push({ path: join(options.outDir, name), mtimeMs: stats.mtimeMs })
      }
    } catch (cause) {
      if (!skippable(cause)) throw cause
    }
  }
  archives.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path, 'en'))
  for (const old of archives.slice(MAX_DIAGNOSTIC_ARCHIVES)) {
    await unlink(old.path).catch(() => undefined)
  }
  return outPath
}
