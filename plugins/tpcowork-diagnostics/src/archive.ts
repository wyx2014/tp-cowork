/**
 * Standalone/fallback diagnostic archive builder (v2 slim): single 10 MiB cap, 24h mtime
 * pre-filtering, structured redaction, single-session disk lookup, single-pass chronological
 * oldest-first trimming, single-flight protection, and atomic 0600 ZIP publication.
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { cpus, freemem, release, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'
import type {
  CollectBundleOptions,
  CollectedDiagnosticsBundle,
  DiagnosticLogLevel,
  DiagnosticLogRecord,
  DiagnosticProcess,
  DiagnosticsFileEntry,
  DiagnosticsManifest,
  DiagnosticsManifestEnvironment,
  DiagnosticsTopError,
} from './contract.ts'
import { isDesktopLogFileName, isJsonlLogFileName } from './log-files.ts'
import { maskSecrets, REDACTION_VERSION, redactStructuredValue, truncateText } from './mask-secrets.ts'
import { dshHome, hostLogsDir as defaultHostLogsDir } from './paths.ts'
import { compressZipEntry, packCompressedZip, type CompressedZipEntry } from './zip.ts'

const decompressZstd = promisify(zstdDecompress)

/** Single unified compressed ZIP ceiling (10 MiB = 10,485,760 bytes). */
export const MAX_DIAGNOSTIC_BUNDLE_BYTES = 10 * 1024 * 1024
/** Compatibility alias for {@link MAX_DIAGNOSTIC_BUNDLE_BYTES}. */
export const MAX_DIAGNOSTIC_EVIDENCE_BYTES = MAX_DIAGNOSTIC_BUNDLE_BYTES

const DIAGNOSTIC_ARCHIVE = /^diagnostics-\d+(?:-[0-9a-f-]+)?\.zip$/u
const MAX_DIAGNOSTIC_ARCHIVES = 3
const CRASH_REPORT = /^(?:crash-[\dTZ-]+-(?:host|web-boot|renderer|main)|pnpm-failed-[\w.-]+)\.log$/u
const LEGACY_LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3}) \[([DIWE])\] \[([^\]]+)\] (.*)$/u
const SKIPPABLE = new Set(['EACCES', 'EBUSY', 'ELOOP', 'ENOENT', 'ENOTDIR', 'EPERM'])
const MAX_SINGLE_READ_BYTES = 16 * 1024 * 1024
const MAX_TOTAL_RAW_LOG_BYTES = 48 * 1024 * 1024
const MAX_CRASH_FILES = 5
const MAX_CRASH_FILE_BYTES = 256 * 1024
const ZIP_EOCD_BYTES = 22

export interface CollectDiagnosticsBundleOptions extends CollectBundleOptions {
  readonly mainLogsDir?: string
  readonly hostLogsDir?: string
  readonly dshHomeDir?: string
  readonly crashDumpsDir?: string
  readonly appName?: string
  readonly appVersion?: string
  readonly environmentContributors?: ReadonlyMap<string, Record<string, unknown>>
  readonly systemInfo?: Readonly<Record<string, string>>
  readonly maskFn?: (text: string) => string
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

const skippable = (cause: unknown): boolean =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string' && SKIPPABLE.has(cause.code)
const newestFirst = (a: { mtimeMs: number; name: string }, b: { mtimeMs: number; name: string }): number =>
  b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name, 'en')

function formatLocalIso(date: Date): string {
  const pad = (v: number, w = 2): string => String(v).padStart(w, '0')
  const offset = -date.getTimezoneOffset()
  const abs = Math.abs(offset)
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offset >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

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

function parseLogContent(text: string, stream: string, defaultProcess: DiagnosticProcess, fallbackMtimeMs: number, cutoffMs: number, skipPartial: boolean, maskFn: (s: string) => string): ParsedLogLine[] {
  const content = skipPartial ? text.slice(text.indexOf('\n') + 1 || text.length) : text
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
          const clean = redactStructuredValue(parsed, maskFn) as Record<string, unknown>
          const proc = parsed.process === 'main' || parsed.process === 'host' || parsed.process === 'renderer' || parsed.process === 'mcp' ? parsed.process : defaultProcess
          record = { ...clean, ts: typeof clean.ts === 'string' ? clean.ts : new Date(tsMs).toISOString(), level: normalizeLevel(parsed.level), process: proc, module: String(clean.module), msg: String(clean.msg) }
        }
      } catch { /* fall through to legacy/plain parsing */ }
    }
    if (!record) {
      const legacy = LEGACY_LINE.exec(trimmed)
      if (legacy) {
        const parsedTs = Date.parse(`${legacy[1]!}T${legacy[2]!}`)
        tsMs = Number.isFinite(parsedTs) ? parsedTs : fallbackMtimeMs
        record = { ts: new Date(tsMs).toISOString(), level: normalizeLevel(legacy[3]), process: defaultProcess, module: legacy[4]!.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-') || 'host', msg: maskFn(legacy[5]!) }
      } else {
        record = { ts: new Date(fallbackMtimeMs).toISOString(), level: 'info', process: defaultProcess, module: defaultProcess === 'main' ? 'boot' : 'host', msg: maskFn(trimmed) }
      }
    }
    if (cutoffMs > 0 && tsMs < cutoffMs) continue
    const serialized = JSON.stringify(record)
    results.push({
      stream, process: record.process, level: record.level, tsMs, record, serialized,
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

/** Single-session disk lookup targeting only the requested `sessionId`; never scans other sessions. */
async function readSessionFromDisk(homeDir: string, sessionId: string, maskFn: (s: string) => string): Promise<{ meta: Record<string, unknown>; jsonl: string } | undefined> {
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
    if (!await ownedDirectory(dir, 'session')) continue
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
        if (header.id !== sessionId) continue
        return {
          meta: {
            sessionId,
            ...(typeof header.title === 'string' ? { title: maskFn(header.title) } : {}),
            ...(typeof header.cwd === 'string' ? { cwd: maskFn(header.cwd) } : {}),
            ...(typeof header.createdAt === 'number' ? { createdAt: header.createdAt } : {}),
            subagentCount: 0,
          },
          jsonl: redactSessionJsonl(text, maskFn),
        }
      } catch { /* skip malformed header */ }
    }
  }
  return undefined
}

function buildEnvironment(options: CollectDiagnosticsBundleOptions, maskFn: (s: string) => string): { environment: Record<string, unknown>; summary: DiagnosticsManifestEnvironment } {
  const env = process.env
  const proxy = (keys: readonly string[]) => (keys.some(k => Boolean(env[k]?.trim())) ? 'configured' : 'none')
  const appVersion = options.appVersion ?? env.TPCOWORK_APP_VERSION ?? env.DSH_APP_VERSION ?? 'unknown'
  const osRelease = release()
  const httpProxy = proxy(['HTTP_PROXY', 'http_proxy'])
  const httpsProxy = proxy(['HTTPS_PROXY', 'https_proxy'])
  const environment: Record<string, unknown> = {
    app: { name: options.appName ?? env.DSH_APP_NAME ?? 'TP Cowork', version: appVersion },
    os: { platform: process.platform, release: osRelease, arch: process.arch, cpu: cpus()[0]?.model ?? 'unknown', totalMemoryMB: Math.round(totalmem() / 1048576), freeMemoryMB: Math.round(freemem() / 1048576) },
    runtime: { node: process.version, electron: env.DSH_ELECTRON_VERSION ?? process.versions.electron ?? 'unknown', chrome: env.DSH_CHROME_VERSION ?? process.versions.chrome ?? 'unknown', pid: process.pid },
    network: { httpProxy, httpsProxy, noProxy: env.NO_PROXY ?? env.no_proxy ?? '', extraCaCerts: proxy(['NODE_EXTRA_CA_CERTS']) },
    model: {}, mcp: { servers: [] }, tpcowork: {},
  }
  if (options.systemInfo) {
    environment.systemInfo = Object.fromEntries(Object.entries(options.systemInfo).map(([k, v]) => [k, maskFn(v.replace(/[\r\n]+/gu, ' '))]))
  }
  for (const [id, data] of options.environmentContributors ?? []) {
    const redacted = redactStructuredValue(data, maskFn) as Record<string, unknown>
    if (id === 'tpcowork') {
      environment.tpcowork = redacted
      if (redacted.model && typeof redacted.model === 'object') environment.model = redacted.model
      if (redacted.mcp && typeof redacted.mcp === 'object') environment.mcp = redacted.mcp
    } else environment[id] = redacted
  }
  const tp = (environment.tpcowork ?? {}) as Record<string, unknown>
  const mdl = (environment.model ?? {}) as Record<string, unknown>
  const model = (typeof mdl.activeModel === 'string' && mdl.activeModel) || (typeof mdl.defaultModel === 'string' && mdl.defaultModel) || undefined
  return {
    environment,
    summary: {
      appVersion, platform: process.platform, arch: process.arch, osRelease,
      ...(typeof tp.hubEnv === 'string' ? { hubEnv: tp.hubEnv } : {}),
      ...(model ? { model } : {}),
      fallbackActive: Boolean(mdl.fallbackActive || tp.fallbackRevision),
      proxyConfigured: httpProxy === 'configured' || httpsProxy === 'configured',
    },
  }
}

function buildTopErrors(records: readonly ParsedLogLine[]): DiagnosticsTopError[] {
  const buckets = new Map<string, { item: DiagnosticsTopError; tsMs: number }>()
  for (const row of records) {
    if (row.level !== 'error' && row.level !== 'warn') continue
    const msg = truncateText(row.record.msg, 240)
    const key = `${row.level}|${row.process}|${row.record.module}|${row.record.event ?? ''}|${msg}`
    const hit = buckets.get(key)
    if (hit) {
      hit.item = { ...hit.item, ...(row.tsMs >= hit.tsMs ? { ts: row.record.ts } : {}), count: hit.item.count + 1 }
      if (row.tsMs >= hit.tsMs) hit.tsMs = row.tsMs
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
    .sort((a, b) => (a.item.level !== b.item.level ? (a.item.level === 'error' ? -1 : 1) : b.item.count - a.item.count || b.tsMs - a.tsMs))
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

async function buildBundleZip(options: CollectDiagnosticsBundleOptions): Promise<{ zip: Buffer; manifest: DiagnosticsManifest }> {
  const now = options.now ?? Date.now()
  const modified = new Date(now)
  const windowHours = options.windowHours ?? 24
  const requestedCap = options.maxCompressedBytes ?? MAX_DIAGNOSTIC_BUNDLE_BYTES
  if (!Number.isSafeInteger(requestedCap) || requestedCap <= 0) throw new Error('tpcowork-diagnostics: evidence byte limit must be a positive integer')
  const maxCompressedBytes = Math.min(requestedCap, MAX_DIAGNOSTIC_BUNDLE_BYTES)
  const maskFn = options.maskFn ?? maskSecrets
  const cutoffMs = windowHours > 0 ? now - windowHours * 3600_000 : -1
  const mainDir = options.mainLogsDir ?? process.env.DSH_DESKTOP_LOGS_DIR
  const hostDir = options.hostLogsDir ?? defaultHostLogsDir()

  const seenDedup = new Set<string>()
  const allLines: ParsedLogLine[] = []
  const omitted: string[] = []
  let totalReadRaw = 0

  const ingestLogDir = async (directory: string | undefined, what: string, defaultProcess: DiagnosticProcess) => {
    if (!await ownedDirectory(directory, what)) return
    const files = await regularFiles(directory!, name => isJsonlLogFileName(name) || isDesktopLogFileName(name), '')
    for (const file of files.sort(newestFirst)) {
      if (totalReadRaw >= MAX_TOTAL_RAW_LOG_BYTES || (cutoffMs > 0 && file.mtimeMs < cutoffMs - 60_000)) continue
      const read = await readRegularFileSafe(file.path, Math.min(MAX_SINGLE_READ_BYTES, MAX_TOTAL_RAW_LOG_BYTES - totalReadRaw))
      if (!read || read.bytes.byteLength === 0) continue
      totalReadRaw += read.bytes.byteLength
      const proc = inferProcess(file.name, defaultProcess)
      for (const line of parseLogContent(read.bytes.toString('utf8'), `logs/${proc}.jsonl`, proc, read.mtimeMs, cutoffMs, read.truncated, maskFn)) {
        if (!seenDedup.has(line.dedupKey)) { seenDedup.add(line.dedupKey); allLines.push(line) }
      }
    }
  }

  if (windowHours > 0) {
    await ingestLogDir(mainDir, 'log', 'main')
    await ingestLogDir(hostDir, 'Host log', 'host')
  }

  const fixedEntries: CompressedZipEntry[] = []
  const fixedFiles: DiagnosticsFileEntry[] = []
  let fixedZipBytes = ZIP_EOCD_BYTES

  const { environment, summary: envSummary } = buildEnvironment(options, maskFn)
  const envBuf = Buffer.from(`${JSON.stringify(environment, null, 2)}\n`, 'utf8')
  const envZip = await compressZipEntry({ name: 'environment.json', data: envBuf, modified })
  fixedEntries.push(envZip)
  fixedFiles.push({ path: 'environment.json', bytes: envBuf.byteLength, lines: envBuf.toString('utf8').split('\n').length, truncated: false })
  fixedZipBytes += envZip.zipBytes

  let crashCount = 0
  if ((options.includeCrashes ?? true) && await ownedDirectory(mainDir, 'log')) {
    for (const candidate of (await regularFiles(mainDir!, name => CRASH_REPORT.test(name), 'crashes/')).sort(newestFirst).slice(0, MAX_CRASH_FILES)) {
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

  let hasSession = false
  let sessionTruncated = false
  if (options.includeSession && options.sessionId) {
    const sessionData = await readSessionFromDisk(options.dshHomeDir ?? dshHome(), options.sessionId, maskFn).catch(() => undefined)
    if (!sessionData) {
      omitted.push(`session:${options.sessionId} (not found)`)
    } else {
      const metaBuf = Buffer.from(`${JSON.stringify(redactStructuredValue(sessionData.meta, maskFn), null, 2)}\n`, 'utf8')
      const sessionBuf = Buffer.from(sessionData.jsonl, 'utf8')
      const [metaZip, sessionZip] = await Promise.all([
        compressZipEntry({ name: 'session/session-meta.json', data: metaBuf, modified }),
        compressZipEntry({ name: 'session/session.v4.jsonl', data: sessionBuf, modified }),
      ])
      if (metaZip.zipBytes + sessionZip.zipBytes <= Math.max(0, Math.floor((maxCompressedBytes - fixedZipBytes) * 0.6))) {
        hasSession = true
        fixedEntries.push(metaZip, sessionZip)
        fixedFiles.push(
          { path: 'session/session-meta.json', bytes: metaBuf.byteLength, lines: metaBuf.toString('utf8').split('\n').length, truncated: false },
          { path: 'session/session.v4.jsonl', bytes: sessionBuf.byteLength, lines: sessionData.jsonl ? sessionData.jsonl.split('\n').filter(Boolean).length : 0, truncated: false },
        )
        fixedZipBytes += metaZip.zipBytes + sessionZip.zipBytes
      } else {
        sessionTruncated = true
        omitted.push('session/* (exceeded budget)')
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
    return { zip: packCompressedZip([manifestZip, ...fixedEntries, ...logResult.compressed]), manifest, logResult, manifestZipBytes: manifestZip.zipBytes }
  }

  const first = await finalize(allLines, [])
  if (first.zip.byteLength <= maxCompressedBytes) return { zip: first.zip, manifest: first.manifest }

  const available = maxCompressedBytes - fixedZipBytes - first.manifestZipBytes - 256
  if (available <= 0 || allLines.length === 0) {
    const empty = await finalize([], allLines)
    if (empty.zip.byteLength <= maxCompressedBytes) return { zip: empty.zip, manifest: empty.manifest }
    throw new Error(`tpcowork-diagnostics: diagnostic bundle exceeds ${String(maxCompressedBytes)} byte limit`)
  }
  const ratio = first.logResult.rawTotal > 0 ? first.logResult.compressedTotal / first.logResult.rawTotal : 1
  const trimmed = selectNewestByRawBytes(allLines, Math.max(0, Math.floor((available / Math.max(ratio, 0.05)) * 0.85)))
  const second = await finalize(trimmed.kept, trimmed.dropped)
  if (second.zip.byteLength <= maxCompressedBytes) return { zip: second.zip, manifest: second.manifest }

  const strict = selectNewestByRawBytes(allLines, Math.max(0, maxCompressedBytes - fixedZipBytes - second.manifestZipBytes - 512))
  const final = await finalize(strict.kept, strict.dropped)
  if (final.zip.byteLength > maxCompressedBytes) throw new Error(`tpcowork-diagnostics: diagnostic bundle exceeds ${String(maxCompressedBytes)} byte limit`)
  return { zip: final.zip, manifest: final.manifest }
}

const inFlight = new Map<string, Promise<{ zip: Buffer; manifest: DiagnosticsManifest }>>()
let queue: Promise<unknown> = Promise.resolve()

async function buildBundleSingleFlight(options: CollectDiagnosticsBundleOptions): Promise<{ zip: Buffer; manifest: DiagnosticsManifest }> {
  const key = JSON.stringify([options.windowHours ?? 24, options.maxCompressedBytes ?? MAX_DIAGNOSTIC_BUNDLE_BYTES, Boolean(options.includeSession), options.sessionId ?? '', options.includeCrashes ?? true, options.mainLogsDir ?? '', options.hostLogsDir ?? '', options.dshHomeDir ?? '', options.crashDumpsDir ?? '', options.now ?? 0])
  const existing = inFlight.get(key)
  if (existing) return existing
  const task = queue.then(() => buildBundleZip(options), () => buildBundleZip(options))
  queue = task.catch(() => undefined)
  inFlight.set(key, task)
  try { return await task } finally { if (inFlight.get(key) === task) inFlight.delete(key) }
}

/** Collect a v2 diagnostic ZIP bundle into a temp directory with atomic 0600 write; caller owns `dispose()`. */
export async function collectDiagnosticsBundle(options: CollectDiagnosticsBundleOptions = {}): Promise<CollectedDiagnosticsBundle> {
  const { zip, manifest } = await buildBundleSingleFlight(options)
  const dir = await mkdtemp(join(tmpdir(), 'tpcowork-diag-bundle-'))
  const zipPath = join(dir, `diagnostics-${String(Date.now())}-${randomUUID()}.zip`)
  const tmpPath = `${zipPath}.tmp`
  try { await writeFile(tmpPath, zip, { mode: 0o600 }); await rename(tmpPath, zipPath) }
  catch (cause) { await rm(dir, { recursive: true, force: true }).catch(() => undefined); throw cause }
  return {
    zipPath, sizeBytes: zip.byteLength, sha256: createHash('sha256').update(zip).digest('hex'), manifest,
    dispose: async () => { await rm(dir, { recursive: true, force: true }).catch(() => undefined) },
  }
}

/** Write one local diagnostics ZIP (schemaVersion: 2, 10 MiB cap) and keep only the newest three archives. */
export async function createDiagnosticsArchive(options: DiagnosticArchiveOptions): Promise<string> {
  const requested = options.maxEvidenceBytes ?? MAX_DIAGNOSTIC_BUNDLE_BYTES
  if (!Number.isSafeInteger(requested) || requested <= 0) throw new Error('tpcowork-diagnostics: evidence byte limit must be a positive integer')
  await mkdir(options.outDir, { recursive: true })
  if (!await ownedDirectory(options.outDir, 'diagnostics')) throw new Error('tpcowork-diagnostics: diagnostics directory is unavailable')

  const { zip } = await buildBundleSingleFlight({
    ...(options.mainLogsDir !== undefined ? { mainLogsDir: options.mainLogsDir } : {}),
    ...(options.hostLogsDir !== undefined ? { hostLogsDir: options.hostLogsDir } : {}),
    ...(options.dshHomeDir !== undefined ? { dshHomeDir: options.dshHomeDir } : {}),
    ...(options.crashDumpsDir !== undefined ? { crashDumpsDir: options.crashDumpsDir } : {}),
    appName: options.appName, appVersion: options.appVersion,
    maxCompressedBytes: Math.min(requested, MAX_DIAGNOSTIC_BUNDLE_BYTES),
    windowHours: options.windowHours ?? 24,
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.includeSession !== undefined ? { includeSession: options.includeSession } : {}),
    ...(options.systemInfo !== undefined ? { systemInfo: options.systemInfo } : {}),
  })

  const outPath = join(options.outDir, `diagnostics-${String(Date.now())}-${randomUUID()}.zip`)
  const temporary = `${outPath}.tmp`
  try { await writeFile(temporary, zip, { mode: 0o600 }); await rename(temporary, outPath) }
  catch (cause) { await unlink(temporary).catch(() => undefined); throw cause }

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
