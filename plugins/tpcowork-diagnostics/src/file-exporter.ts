/**
 * Cordis logger exporter writing structured JSONL records to Host diagnostics.
 * Explicitly sets `levels: { default: LoggerLevel.WARN }` (2) because Cordis orders
 * `ERROR = 0, INFO = 1, WARN = 2, DEBUG = 3` (leaving default INFO=1 would drop WARN).
 */
import { Logger, type Exporter, type Message } from '@deepseek-ai/cordis'
import type { DiagnosticLogRecord } from './contract.ts'
import { shouldEmit, type LogLevel } from './log-level.ts'
import { localTimestamp, type JsonlLogSink } from './log-files.ts'
import { maskSecrets, truncateText } from './mask-secrets.ts'
import { formatLocalIso, serializeDiagnosticError } from './runtime-info.ts'

export { localTimestamp }

/** Numeric Cordis `LoggerLevel` values mirrored locally (Cordis declares a `const enum` erased from ESM output). */
export const CORDIS_LOGGER_LEVEL = {
  ERROR: 0,
  INFO: 1,
  WARN: 2,
  DEBUG: 3,
} as const

const MAX_CORDIS_MSG_CHARS = 16_384

type RecordWriter = ((record: DiagnosticLogRecord) => void) | Pick<JsonlLogSink, 'writeRecord'>

function resolveCordisThreshold(threshold: LogLevel): number {
  return threshold === 'debug' ? CORDIS_LOGGER_LEVEL.DEBUG : CORDIS_LOGGER_LEVEL.WARN
}

/** Cordis exporter that forwards structured messages to a `JsonlLogSink` or callback. */
export class FileExporter implements Exporter {
  colors = false as const
  formatters = {}
  maxLength = MAX_CORDIS_MSG_CHARS
  // Explicit WARN(2) captures ERROR(0), INFO(1), and WARN(2) across DSH llm-*, mcp-client, core/tools, and plugins.
  levels: Record<string, number>
  private readonly writeRecord: (record: DiagnosticLogRecord) => void
  private readonly replayedSns = new Set<number>()
  private maxReplayedSn = -1

  constructor(target: RecordWriter, private threshold: LogLevel = 'info') {
    this.writeRecord = typeof target === 'function'
      ? target
      : record => { target.writeRecord(record as unknown as Record<string, unknown>) }
    this.levels = { default: resolveCordisThreshold(threshold) }
  }

  /** Update the verbosity threshold in place on a setting change. */
  setThreshold(level: LogLevel): void {
    this.threshold = level
    this.levels.default = resolveCordisThreshold(level)
  }

  /** Replay buffered Cordis startup messages up to `maxSn` once each in sequence order. */
  replayBuffer(buffer: readonly Message[], maxSn: number): void {
    if (maxSn > this.maxReplayedSn) this.maxReplayedSn = maxSn
    const ordered = [...buffer].filter(message => message.sn <= maxSn).sort((a, b) => a.sn - b.sn)
    for (const message of ordered) {
      if (message.level <= (this.levels.default ?? CORDIS_LOGGER_LEVEL.WARN)) {
        this.export(message)
      }
    }
  }

  export(message: Message): void {
    if (message.sn <= this.maxReplayedSn) {
      if (this.replayedSns.has(message.sn)) return
      this.replayedSns.add(message.sn)
    }
    if (!shouldEmit(message.type, this.threshold)) return
    try {
      const errorArg = Array.isArray(message.args)
        ? message.args.find((arg): arg is Error => arg instanceof Error)
        : undefined
      const errorInfo = errorArg !== undefined ? serializeDiagnosticError(errorArg) : undefined
      const formatted = Logger.format(this, message)
      const record: DiagnosticLogRecord = {
        ts: formatLocalIso(new Date(message.ts)),
        level: message.type,
        process: 'host',
        module: message.name || 'runtime',
        event: 'cordis.logger',
        msg: truncateText(maskSecrets(formatted), MAX_CORDIS_MSG_CHARS),
        ...(errorInfo !== undefined ? { error: errorInfo } : {}),
      }
      this.writeRecord(record)
    } catch { /* Persistent logs are best-effort; logging must never fail the caller. */ }
  }
}
