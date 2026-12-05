/** Per-day log files with size rotation and a directory cap. Adapted from dsh-desktop (dsh-plugin-desktop/src/log-files.ts). */
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import type { LogType } from './log-level.ts'
import { isErrorType } from './log-level.ts'
import { maskSecrets, redactStructuredValue, truncateUtf8Safe } from './mask-secrets.ts'

const OWNED_LOG_FILE = /^dsh-\d{4}-\d{2}-\d{2}(?:\.error)?(?:\.\d+)?\.log$/u
const OWNED_JSONL_FILE = /^(?:main|host|renderer|mcp)-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.jsonl$/u
const DEFAULT_MAX_ENTRY_CHARS = 16_384

/** Process lane prefixes owned by {@link JsonlLogSink}. */
export type JsonlLogPrefix = 'main' | 'host' | 'renderer' | 'mcp'

/** `2026-11-03 10:13:08.123`, in local time like the file names. */
export function localTimestamp(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

/** Return whether a leaf name belongs to the legacy desktop diagnostic log set. */
export function isDesktopLogFileName(name: string): boolean {
  return OWNED_LOG_FILE.test(name)
}

/** Return whether a leaf name belongs to the v2 structured JSONL log set. */
export function isJsonlLogFileName(name: string): boolean {
  return OWNED_JSONL_FILE.test(name)
}

interface OwnedLogFile {
  readonly name: string
  readonly path: string
  readonly bytes: number
  readonly modifiedAt: number
}

function rotationSegment(name: string): number {
  return Number(/\.(\d+)\.(?:log|jsonl)$/u.exec(name)?.[1] ?? 0)
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const character of text) {
    const next = Buffer.byteLength(character)
    if (bytes + next > maxBytes) break
    bytes += next
    end += character.length
  }
  return text.slice(0, end)
}

/** Sink configuration with its size ceilings. */
export interface LogFileSinkOptions {
  readonly maxFileBytes: number
  readonly maxDirectoryBytes: number
}

/** Options accepted by {@link JsonlLogSink}. */
export interface JsonlLogSinkOptions extends LogFileSinkOptions {
  /** Prefixes counted together for directory cap and retention pruning (defaults to `[prefix]`). */
  readonly managedPrefixes?: readonly JsonlLogPrefix[]
  /** Maximum code points kept per string leaf during redaction (defaults to 16,384). */
  readonly maxEntryChars?: number
  /** Clock override for deterministic rotation and retention tests. */
  readonly now?: () => Date
}

function localDateSuffix(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Build the file name for one date, level kind, and rotation segment. */
export function logFileName(suffix: string, error: boolean, segment: number): string {
  const base = `dsh-${suffix}${error ? '.error' : ''}`
  return segment === 0 ? `${base}.log` : `${base}.${segment}.log`
}

/** Per-day file sink with synchronous appends, size rotation, and a directory cap. */
export class LogFileSink {
  private readonly directory: string
  private readonly maxFileBytes: number
  private readonly maxDirectoryBytes: number
  private currentDate: string | undefined
  private allBytes = 0
  private errorBytes = 0
  private allSegment = 0
  private errorSegment = 0
  private directoryBytes: number

  constructor(directory: string, options: LogFileSinkOptions) {
    this.directory = directory
    this.maxFileBytes = options.maxFileBytes
    this.maxDirectoryBytes = options.maxDirectoryBytes
    if (this.maxFileBytes < 2 || this.maxDirectoryBytes < 1) {
      throw new Error('tpcowork-diagnostics: log size limits must be positive')
    }
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const directoryStats = lstatSync(directory)
    if (directoryStats.isSymbolicLink()) {
      throw new Error('tpcowork-diagnostics: refusing linked log directory')
    }
    if (!directoryStats.isDirectory()) {
      throw new Error('tpcowork-diagnostics: log path is not a directory')
    }
    this.directoryBytes = this.measureDirectoryBytes()
  }

  /** Append one rendered line, routing by level and rotating on size/date. */
  write(type: LogType, line: string): void {
    this.writeLine(type, maskSecrets(line))
  }

  private writeLine(type: LogType, line: string): void {
    const suffix = localDateSuffix(new Date())
    if (suffix !== this.currentDate) this.rollDate(suffix)
    this.append('all', line)
    if (isErrorType(type)) this.append('error', line)
    if (this.directoryBytes > this.maxDirectoryBytes) this.enforceDirectoryCap()
  }

  /** Write a startup header line to the current full-log file (before ordinary lines). */
  writeHeader(line: string): void {
    const suffix = localDateSuffix(new Date())
    if (suffix !== this.currentDate) this.rollDate(suffix)
    this.append('all', line)
    if (this.directoryBytes > this.maxDirectoryBytes) this.enforceDirectoryCap()
  }

  /** Delete log files modified more than `days` days ago. */
  purgeOlderThan(days: number): void {
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
    for (const entry of this.ownedFiles()) {
      if (entry.modifiedAt >= cutoff) continue
      try {
        unlinkSync(entry.path)
      } catch {
        // Locked logs remain eligible for the next startup cleanup.
      }
    }
    this.directoryBytes = this.measureDirectoryBytes()
  }

  /** Delete every file in the directory and reset the rotation state. */
  clear(): void {
    for (const entry of this.ownedFiles()) {
      try {
        unlinkSync(entry.path)
      } catch {
        // A viewer may keep one Windows log locked; leave it in place.
      }
    }
    this.directoryBytes = this.measureDirectoryBytes()
    this.resetState()
  }

  /** Reset the in-memory date/rotation state (files are closed after every append). */
  close(): void {
    this.resetState()
  }

  /** Delete oldest files until the directory is under the cap. */
  enforceDirectoryCap(): void {
    const entries = this.ownedFiles().sort((a, b) =>
      a.modifiedAt - b.modifiedAt || rotationSegment(a.name) - rotationSegment(b.name),
    )
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0)
    let deleted = false
    for (const entry of entries) {
      if (total <= this.maxDirectoryBytes) break
      try {
        unlinkSync(entry.path)
        total -= entry.bytes
        deleted = true
      } catch {
        // Continue with other old segments when one Windows file is locked.
      }
    }
    this.directoryBytes = total
    if (deleted && this.currentDate !== undefined) this.rollDate(this.currentDate)
  }

  private resetState(): void {
    this.currentDate = undefined
    this.allBytes = 0
    this.errorBytes = 0
    this.allSegment = 0
    this.errorSegment = 0
  }

  private rollDate(suffix: string): void {
    this.currentDate = suffix
    const all = this.loadState(suffix, false)
    const error = this.loadState(suffix, true)
    this.allBytes = all.bytes
    this.errorBytes = error.bytes
    this.allSegment = all.segment
    this.errorSegment = error.segment
  }

  private loadState(suffix: string, error: boolean): { bytes: number, segment: number } {
    const prefix = `dsh-${suffix}${error ? '.error' : ''}`
    let current = { bytes: 0, segment: 0 }
    for (const entry of this.ownedFiles()) {
      const name = entry.name
      let segment: number | undefined
      if (name === `${prefix}.log`) segment = 0
      else if (name.startsWith(`${prefix}.`) && name.endsWith('.log')) {
        const value = name.slice(prefix.length + 1, -4)
        if (/^\d+$/u.test(value)) segment = Number(value)
      }
      if (segment === undefined || segment < current.segment) continue
      current = { bytes: entry.bytes, segment }
    }
    return current
  }

  private append(kind: 'all' | 'error', line: string): void {
    const isAll = kind === 'all'
    let bytes = isAll ? this.allBytes : this.errorBytes
    let segment = isAll ? this.allSegment : this.errorSegment
    const renderedLine = truncateUtf8(line, this.maxFileBytes - 1)
    const lineBytes = Buffer.byteLength(renderedLine) + 1
    if (bytes + lineBytes > this.maxFileBytes) {
      segment += 1
      bytes = 0
    }
    let path = join(this.directory, logFileName(this.currentDate!, !isAll, segment))
    while (existsSync(path)) {
      const stats = lstatSync(path)
      if (stats.isFile() && !stats.isSymbolicLink()) break
      segment += 1
      bytes = 0
      path = join(this.directory, logFileName(this.currentDate!, !isAll, segment))
    }
    appendFileSync(path, `${renderedLine}\n`, { mode: 0o600 })
    this.directoryBytes += lineBytes
    const nextBytes = bytes + lineBytes
    if (isAll) {
      this.allSegment = segment
      this.allBytes = nextBytes
    } else {
      this.errorSegment = segment
      this.errorBytes = nextBytes
    }
  }

  private measureDirectoryBytes(): number {
    return this.ownedFiles().reduce((total, entry) => total + entry.bytes, 0)
  }

  private ownedFiles(): OwnedLogFile[] {
    const entries: OwnedLogFile[] = []
    for (const name of readdirSync(this.directory)) {
      if (!isDesktopLogFileName(name)) continue
      const path = join(this.directory, name)
      try {
        const stats = lstatSync(path)
        if (!stats.isFile() || stats.isSymbolicLink()) continue
        entries.push({ name, path, bytes: stats.size, modifiedAt: stats.mtimeMs })
      } catch {
        // Files may disappear between directory enumeration and inspection.
      }
    }
    return entries
  }
}

/** Build the JSONL file name for one process prefix, local date, and rotation segment. */
export function jsonlLogFileName(prefix: JsonlLogPrefix, suffix: string, segment: number): string {
  const base = `${prefix}-${suffix}`
  return segment === 0 ? `${base}.jsonl` : `${base}.${segment}.jsonl`
}

/** Per-day structured JSONL sink with 10 MiB segment rotation, 200 MiB shared directory cap, `0o600` mode, and secret redaction. */
export class JsonlLogSink {
  private readonly directory: string
  private readonly prefix: JsonlLogPrefix
  private readonly managedPrefixes: readonly JsonlLogPrefix[]
  private readonly maxFileBytes: number
  private readonly maxDirectoryBytes: number
  private readonly maxEntryChars: number
  private readonly now: () => Date
  private currentDate: string | undefined
  private currentBytes = 0
  private currentSegment = 0
  private directoryBytes: number

  constructor(directory: string, prefix: JsonlLogPrefix, options: JsonlLogSinkOptions) {
    this.directory = directory
    this.prefix = prefix
    this.managedPrefixes = options.managedPrefixes && options.managedPrefixes.length > 0
      ? [...new Set([prefix, ...options.managedPrefixes])]
      : [prefix]
    this.maxFileBytes = options.maxFileBytes
    this.maxDirectoryBytes = options.maxDirectoryBytes
    this.maxEntryChars = options.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS
    this.now = options.now ?? (() => new Date())
    if (this.maxFileBytes < 2 || this.maxDirectoryBytes < 1) {
      throw new Error('tpcowork-diagnostics: log size limits must be positive')
    }
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const stats = lstatSync(directory)
    if (stats.isSymbolicLink()) throw new Error('tpcowork-diagnostics: refusing linked log directory')
    if (!stats.isDirectory()) throw new Error('tpcowork-diagnostics: log path is not a directory')
    this.directoryBytes = this.measureDirectoryBytes()
  }

  /** Serialize and append one structured JSONL record with secrets redacted before writing. */
  writeRecord(record: Record<string, unknown>): void {
    const redacted = redactStructuredValue(record, maskSecrets, this.maxEntryChars) as Record<string, unknown>
    const maxLineBytes = this.maxFileBytes - 1
    let renderedLine = JSON.stringify(redacted)
    if (Buffer.byteLength(renderedLine, 'utf8') > maxLineBytes) {
      const compact: Record<string, unknown> = {
        ts: typeof redacted.ts === 'string' ? redacted.ts : this.now().toISOString(),
        level: typeof redacted.level === 'string' ? redacted.level : 'info',
        process: typeof redacted.process === 'string' ? redacted.process : this.prefix,
        module: typeof redacted.module === 'string' ? redacted.module : 'diagnostics',
        ...(typeof redacted.event === 'string' ? { event: redacted.event } : {}),
        msg: truncateUtf8Safe(
          typeof redacted.msg === 'string' ? redacted.msg : 'Log entry truncated to fit segment limit',
          Math.max(32, maxLineBytes - 256),
        ),
        truncated: true,
      }
      const fallback = JSON.stringify(compact)
      renderedLine = Buffer.byteLength(fallback, 'utf8') <= maxLineBytes ? fallback : truncateUtf8(renderedLine, maxLineBytes)
    }
    const suffix = localDateSuffix(this.now())
    if (suffix !== this.currentDate) this.rollDate(suffix)
    const lineBytes = Buffer.byteLength(renderedLine, 'utf8') + 1
    if (this.currentBytes + lineBytes > this.maxFileBytes) {
      this.currentSegment += 1
      this.currentBytes = 0
    }
    let path = join(this.directory, jsonlLogFileName(this.prefix, this.currentDate!, this.currentSegment))
    while (existsSync(path)) {
      const stats = lstatSync(path)
      if (stats.isFile() && !stats.isSymbolicLink()) break
      this.currentSegment += 1
      this.currentBytes = 0
      path = join(this.directory, jsonlLogFileName(this.prefix, this.currentDate!, this.currentSegment))
    }
    appendFileSync(path, `${renderedLine}\n`, { mode: 0o600 })
    this.directoryBytes += lineBytes
    this.currentBytes += lineBytes
    if (this.directoryBytes > this.maxDirectoryBytes) this.enforceDirectoryCap()
  }

  /** Delete managed JSONL files modified more than `days` days ago. */
  purgeOlderThan(days: number): void {
    const cutoff = this.now().getTime() - days * 24 * 60 * 60 * 1000
    for (const entry of this.ownedFiles(this.managedPrefixes)) {
      if (entry.modifiedAt >= cutoff) continue
      try { unlinkSync(entry.path) } catch { /* locked files wait for next startup */ }
    }
    this.directoryBytes = this.measureDirectoryBytes()
  }

  /** Reset in-memory date/rotation state (files are closed after every append). */
  close(): void {
    this.currentDate = undefined
    this.currentBytes = 0
    this.currentSegment = 0
  }

  private enforceDirectoryCap(): void {
    const entries = this.ownedFiles(this.managedPrefixes).sort((a, b) =>
      a.modifiedAt - b.modifiedAt || rotationSegment(a.name) - rotationSegment(b.name) || a.name.localeCompare(b.name, 'en'),
    )
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0)
    let deleted = false
    for (const entry of entries) {
      if (total <= this.maxDirectoryBytes) break
      try { unlinkSync(entry.path); total -= entry.bytes; deleted = true } catch { /* ignore locked file */ }
    }
    this.directoryBytes = total
    if (deleted && this.currentDate !== undefined) this.rollDate(this.currentDate)
  }

  private rollDate(suffix: string): void {
    this.currentDate = suffix
    const base = `${this.prefix}-${suffix}`
    let current = { bytes: 0, segment: 0 }
    for (const entry of this.ownedFiles([this.prefix])) {
      let segment: number | undefined
      if (entry.name === `${base}.jsonl`) segment = 0
      else if (entry.name.startsWith(`${base}.`) && entry.name.endsWith('.jsonl')) {
        const value = entry.name.slice(base.length + 1, -6)
        if (/^\d+$/u.test(value)) segment = Number(value)
      }
      if (segment === undefined || segment < current.segment) continue
      current = { bytes: entry.bytes, segment }
    }
    this.currentBytes = current.bytes
    this.currentSegment = current.segment
  }

  private measureDirectoryBytes(): number {
    return this.ownedFiles(this.managedPrefixes).reduce((total, entry) => total + entry.bytes, 0)
  }

  private ownedFiles(prefixes: readonly JsonlLogPrefix[]): OwnedLogFile[] {
    const entries: OwnedLogFile[] = []
    for (const name of readdirSync(this.directory)) {
      if (!isJsonlLogFileName(name)) continue
      if (!prefixes.some(prefix => name.startsWith(`${prefix}-`))) continue
      const path = join(this.directory, name)
      try {
        const stats = lstatSync(path)
        if (!stats.isFile() || stats.isSymbolicLink()) continue
        entries.push({ name, path, bytes: stats.size, modifiedAt: stats.mtimeMs })
      } catch { /* file vanished */ }
    }
    return entries
  }
}
