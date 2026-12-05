/**
 * Self-contained Host half of TP Cowork diagnostics (Plan A).
 * Owns Host rolling JSONL persistence (`$DSH_HOME/logs/host/host-YYYY-MM-DD.jsonl`, 0o600,
 * 10 MiB rotation, 7-day / 200 MiB retention), Cordis `FileExporter` with explicit
 * `levels: { default: LoggerLevel.WARN }` (2), direct `agent/error` subscription, rate-limited
 * `info`-level Host `process.stderr` capture, and the `ctx.tpcoworkDiagnostics` service.
 */
import type { Context, Message } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import { collectDiagnosticsBundle, MAX_DIAGNOSTIC_BUNDLE_BYTES, type BundleHostContext } from './archive.ts'
import type {
  CollectBundleOptions,
  CollectedDiagnosticsBundle,
  DiagnosticLogInput,
  DiagnosticLogRecord,
  DiagnosticLogSource,
  DiagnosticsEnvironmentContributor,
  TpcoworkDiagnosticsService,
} from './contract.ts'
import { FileExporter } from './file-exporter.ts'
import { JsonlLogSink } from './log-files.ts'
import type { LogLevel } from './log-level.ts'
import { maskSecrets, redactStructuredValue, truncateText } from './mask-secrets.ts'
import { dshHome, hostLogsDir, LOG_LIMITS, LOG_RETENTION_DAYS } from './paths.ts'
import { formatLocalIso, serializeDiagnosticError } from './runtime-info.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tpcoworkDiagnostics: TpcoworkDiagnosticsService
  }
}

export const name = 'tpcowork-diagnostics'

export interface Config {
  /** Lowest severity written to Host JSONL logs (`debug`, `info`, `warn`, `error`). */
  logLevel: LogLevel
  /** Log directory; defaults to `$DSH_HOME/logs/host`. */
  directory?: string
}

export const Config: z<Config> = z.object({
  logLevel: z.union(['debug', 'info', 'warn', 'error'] as const).default('info'),
  directory: z.string(),
})

/** Longest stderr line kept, so one runaway write cannot fill a segment. */
const MAX_STDERR_LINE = 16 * 1024
const STDERR_WINDOW_MS = 10_000
const STDERR_MAX_LINES_PER_WINDOW = 100

export interface TapStderrOptions {
  readonly windowMs?: number
  readonly maxLines?: number
  readonly now?: () => number
  readonly onOmitted?: (omittedCount: number) => void
}

/** Copy whole stderr lines into the sink with per-window rate limiting (100 / 10s) while leaving stderr untouched. */
export function tapStderr(
  stream: NodeJS.WriteStream,
  record: (line: string) => void,
  options: TapStderrOptions = {},
): () => void {
  const original = stream.write
  const windowMs = options.windowMs ?? STDERR_WINDOW_MS
  const maxLines = options.maxLines ?? STDERR_MAX_LINES_PER_WINDOW
  const now = options.now ?? Date.now
  let pending = ''
  let windowStart = now()
  let countInWindow = 0
  let omitted = 0
  let inside = false
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const flushOmitted = (): void => {
    if (omitted <= 0) return
    const dropped = omitted
    omitted = 0
    inside = true
    try {
      if (options.onOmitted) options.onOmitted(dropped)
      else record(`omitted ${String(dropped)} stderr lines`)
    } finally {
      inside = false
    }
  }

  const emitLine = (line: string): void => {
    const cleaned = line.replace(/\r$/u, '')
    if (!cleaned.trim()) return
    const current = now()
    if (current - windowStart >= windowMs) {
      clearTimer()
      flushOmitted()
      windowStart = current
      countInWindow = 0
    }
    if (countInWindow >= maxLines) {
      omitted += 1
      if (timer === undefined && options.now === undefined) {
        const delay = Math.max(0, windowMs - (current - windowStart))
        timer = setTimeout(() => {
          timer = undefined
          flushOmitted()
          windowStart = now()
          countInWindow = 0
        }, delay)
        timer.unref()
      }
      return
    }
    countInWindow += 1
    inside = true
    try { record(cleaned.slice(0, MAX_STDERR_LINE)) }
    finally { inside = false }
  }

  const consume = (text: string): void => {
    const parts = (pending + text).split('\n')
    pending = parts.pop()!.slice(0, MAX_STDERR_LINE)
    for (const part of parts) if (part.trim()) emitLine(part.slice(0, MAX_STDERR_LINE))
  }

  const wrappedWrite = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]) {
    if (active && !inside) {
      try {
        consume(typeof chunk === 'string'
          ? chunk
          : Buffer.isBuffer(chunk)
            ? chunk.toString('utf8')
            : chunk instanceof Uint8Array
              ? Buffer.from(chunk).toString('utf8')
              : '')
      } catch { /* recording is best-effort */ }
    }
    return (original as (...args: unknown[]) => boolean).call(this, chunk, ...rest)
  } as typeof stream.write

  stream.write = wrappedWrite
  return () => {
    if (!active) return
    active = false
    clearTimer()
    if (pending.trim()) emitLine(pending)
    pending = ''
    flushOmitted()
    if (stream.write === wrappedWrite) stream.write = original
  }
}

interface SnapshotProvider {
  diagnosticSnapshot?: () => Record<string, unknown> | Promise<Record<string, unknown>>
}

interface AgentErrorPayload {
  readonly agent?: { readonly id?: unknown; readonly session?: { readonly id?: unknown } }
  readonly turn?: unknown
  readonly step?: unknown
  readonly error?: unknown
}

/** Collect a credential-free TP Cowork environment snapshot from mounted product plugins. */
export async function collectTpcoworkEnvironment(ctx: Context): Promise<Record<string, unknown>> {
  const safeRead = async (serviceName: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const service = ctx.get(serviceName as never) as SnapshotProvider | undefined
      if (typeof service?.diagnosticSnapshot !== 'function') return undefined
      const snap = await service.diagnosticSnapshot()
      return snap && typeof snap === 'object' ? snap : undefined
    } catch {
      return undefined
    }
  }
  const [hub, gateway, mcp, skills] = await Promise.all([
    safeRead('toolboxTpcoworkHub'),
    safeRead('tpcoworkGateway'),
    safeRead('toolboxMcp'),
    safeRead('toolboxSkills'),
  ])
  return {
    ...(hub ?? {}),
    ...(gateway ? { model: gateway } : {}),
    ...(mcp ? { mcp } : {}),
    ...(skills ?? {}),
  }
}

function normalizeRecord(entry: DiagnosticLogInput): DiagnosticLogRecord {
  const errorInfo = entry.error !== undefined ? serializeDiagnosticError(entry.error) : undefined
  return {
    ts: formatLocalIso(new Date()),
    level: entry.level,
    process: entry.process ?? 'host',
    module: entry.module || 'host',
    ...(entry.event ? { event: entry.event } : {}),
    msg: truncateText(maskSecrets(entry.msg), 16_384),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.turnId ? { turnId: entry.turnId } : {}),
    ...(entry.requestId ? { requestId: entry.requestId } : {}),
    ...(entry.traceId ? { traceId: entry.traceId } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: Math.round(entry.durationMs) } : {}),
    ...(entry.data !== undefined ? { data: redactStructuredValue(entry.data, maskSecrets) as Record<string, unknown> } : {}),
    ...(errorInfo !== undefined ? { error: errorInfo } : {}),
  }
}

export function apply(ctx: Context, config: Config): void {
  const logDir = config.directory ?? hostLogsDir()
  const contributors = new Map<string, DiagnosticsEnvironmentContributor>()
  const logSources = new Map<string, DiagnosticLogSource>()

  let sink: JsonlLogSink | undefined
  try {
    sink = new JsonlLogSink(logDir, 'host', { ...LOG_LIMITS, managedPrefixes: ['host'] })
    sink.purgeOlderThan(LOG_RETENTION_DAYS)
  } catch (error) {
    sink = undefined
    ctx.logger('tpcowork-diagnostics').warn('诊断日志不可用：%s', error instanceof Error ? error.message : String(error))
  }

  const writeRecord = (record: DiagnosticLogRecord): void => {
    try { sink?.writeRecord(record as unknown as Record<string, unknown>) }
    catch { /* Persistent logging is best-effort and must never throw. */ }
  }

  const resolveDshHomeDir = (): string => {
    const profile = ctx.get('profileContext' as never) as { readonly home?: string; readonly dir?: string } | undefined
    return profile?.home?.trim() || profile?.dir?.trim() || dshHome()
  }

  const service: TpcoworkDiagnosticsService = {
    log(entry: DiagnosticLogInput): void {
      writeRecord(normalizeRecord(entry))
    },
    maskSecrets(text: string): string {
      return maskSecrets(text)
    },
    redactValue(val: unknown): unknown {
      return redactStructuredValue(val, maskSecrets)
    },
    registerEnvironmentContributor(id: string, contributor: DiagnosticsEnvironmentContributor): () => void {
      if (!id || !id.trim()) throw new Error('tpcowork-diagnostics: contributor id must be non-empty')
      contributors.set(id, contributor)
      return () => {
        if (contributors.get(id) === contributor) contributors.delete(id)
      }
    },
    registerLogSource(id: string, source: DiagnosticLogSource): () => void {
      if (!id || !id.trim()) throw new Error('tpcowork-diagnostics: log source id must be non-empty')
      if (!source.dir && !source.file) throw new Error(`tpcowork-diagnostics: log source "${id}" must set dir or file`)
      logSources.set(id, source)
      return () => {
        if (logSources.get(id) === source) logSources.delete(id)
      }
    },
    async collectBundle(options: CollectBundleOptions = {}): Promise<CollectedDiagnosticsBundle> {
      const requestedMax = options.maxCompressedBytes ?? MAX_DIAGNOSTIC_BUNDLE_BYTES
      const maxCompressedBytes = Math.min(Math.max(4096, Math.floor(requestedMax)), MAX_DIAGNOSTIC_BUNDLE_BYTES)
      return collectDiagnosticsBundle({
        ctx: ctx as unknown as BundleHostContext,
        dshHomeDir: resolveDshHomeDir(),
        hostLogsDir: logDir,
        environmentContributorFns: new Map(contributors),
        logSources: new Map(logSources),
        ...(options.windowHours !== undefined ? { windowHours: options.windowHours } : {}),
        maxCompressedBytes,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(options.includeSession !== undefined ? { includeSession: options.includeSession } : {}),
        ...(options.includeCrashes !== undefined ? { includeCrashes: options.includeCrashes } : {}),
      })
    },
  }

  ctx.provide('tpcoworkDiagnostics', service)

  ctx.effect(
    () => service.registerEnvironmentContributor('tpcowork', () => collectTpcoworkEnvironment(ctx)),
    'tpcowork-diagnostics: environment contributor',
  )
  ctx.effect(
    () => service.registerLogSource('dsh-pet', {
      file: join(resolveDshHomeDir(), 'dsh-pet', 'logs.txt'),
      archiveDir: 'logs',
      process: 'host',
      maxFiles: 1,
    }),
    'tpcowork-diagnostics: dsh-pet log source',
  )

  // Capture Agent step/turn errors directly into structured JSONL logs; never throw inside a Cordis emit listener.
  ;(ctx.on as (event: string, listener: (payload: AgentErrorPayload) => void) => () => void)('agent/error', payload => {
    try {
      const sessionId = typeof payload?.agent?.session?.id === 'string' && payload.agent.session.id
        ? payload.agent.session.id
        : (typeof payload?.agent?.id === 'string' && payload.agent.id ? payload.agent.id : undefined)
      const turn = typeof payload?.turn === 'number' ? payload.turn : undefined
      const step = typeof payload?.step === 'number' ? payload.step : undefined
      const errInfo = serializeDiagnosticError(payload?.error)
      service.log({
        level: 'error',
        process: 'host',
        module: 'agent',
        event: 'agent.error',
        msg: errInfo?.message ? `Agent turn failed: ${errInfo.message}` : 'Agent turn failed',
        ...(sessionId ? { sessionId } : {}),
        ...(turn !== undefined ? { turnId: String(turn) } : {}),
        data: {
          ...(turn !== undefined ? { turn } : {}),
          ...(step !== undefined ? { step } : {}),
          ...(typeof payload?.agent?.id === 'string' && payload.agent.id ? { agentId: payload.agent.id } : {}),
        },
        ...(errInfo ? { error: errInfo } : {}),
      })
    } catch { /* Never interrupt Cordis agent/error dispatch. */ }
  })

  if (!sink) return

  writeRecord({
    ts: formatLocalIso(new Date()),
    level: 'info',
    process: 'host',
    module: 'diagnostics',
    event: 'host.started',
    msg: `TP Cowork Host started (pid=${String(process.pid)}, ${process.platform}-${process.arch}, node=${process.version})`,
    data: { pid: process.pid, platform: process.platform, arch: process.arch, node: process.version },
  })

  const exporter = new FileExporter(writeRecord, config.logLevel)
  const loggerService = ctx.logger as unknown as { buffer?: readonly Message[]; _snMessage?: number }
  const bufferSnapshot = loggerService.buffer ?? []
  const replayUpTo = loggerService._snMessage ?? Math.max(0, ...bufferSnapshot.map(message => message.sn))
  const disposeExporter = ctx.logger.exporter(exporter)
  exporter.replayBuffer(bufferSnapshot, replayUpTo)

  const disposeStderr = tapStderr(
    process.stderr,
    line => {
      writeRecord({
        ts: formatLocalIso(new Date()),
        level: 'info',
        process: 'host',
        module: 'stderr',
        event: 'process.stderr',
        msg: maskSecrets(line),
      })
    },
    {
      onOmitted: count => {
        writeRecord({
          ts: formatLocalIso(new Date()),
          level: 'info',
          process: 'host',
          module: 'stderr',
          event: 'process.stderr',
          msg: `omitted ${String(count)} stderr lines`,
          data: { omitted: count },
        })
      },
    },
  )

  ctx.effect(() => () => {
    disposeStderr()
    disposeExporter()
    sink?.close()
  }, 'tpcowork-diagnostics: host rolling log files')
}
