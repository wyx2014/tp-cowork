/**
 * Host half of TP Cowork diagnostics.
 * Registers TP Cowork's environment snapshot contributor and `dsh-pet` log source onto
 * deepseek-harness's `ctx.diagnostics` via `ctx.inject(['diagnostics'], ...)` without ever
 * calling `ctx.provide('diagnostics', ...)`, avoiding any startup collision with the Host service.
 * On older Hosts or standalone tests without `ctx.diagnostics`, mounts the local file sink and
 * rate-limited `info` stderr tap, tearing them down automatically if `ctx.diagnostics` mounts later.
 */
import type { Context, Message } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import type { DiagnosticsService } from './contract.ts'
import { FileExporter, localTimestamp } from './file-exporter.ts'
import { LogFileSink } from './log-files.ts'
import type { LogLevel } from './log-level.ts'
import { dshHome, hostLogsDir, LOG_LIMITS, LOG_RETENTION_DAYS } from './paths.ts'

export const name = 'tpcowork-diagnostics'

export interface Config {
  /** Lowest severity written to the files; warnings and errors also go to the `.error.log` file. */
  logLevel: LogLevel
  /** Log directory; defaults to `$DSH_HOME/logs/host`, where the desktop export looks for it. */
  directory?: string
}

export const Config: z<Config> = z.object({
  logLevel: z.union(['debug', 'info', 'warn', 'error'] as const).default('info'),
  directory: z.string(),
})

/** Longest stderr line kept, so one runaway write cannot fill a file. */
const MAX_STDERR_LINE = 16 * 1024
const STDERR_WINDOW_MS = 10_000
const STDERR_MAX_LINES_PER_WINDOW = 100

export interface TapStderrOptions {
  readonly windowMs?: number
  readonly maxLines?: number
  readonly now?: () => number
}

/** Copy whole stderr lines into the sink with per-window rate limiting while leaving stderr untouched. */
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

  const flushOmitted = (): void => {
    if (omitted > 0) {
      const dropped = omitted
      omitted = 0
      record(`omitted ${String(dropped)} stderr lines`)
    }
  }

  const emitLine = (line: string): void => {
    const current = now()
    if (current - windowStart >= windowMs) {
      flushOmitted()
      windowStart = current
      countInWindow = 0
    }
    if (countInWindow >= maxLines) {
      omitted += 1
      return
    }
    countInWindow += 1
    record(line)
  }

  const consume = (text: string): void => {
    const parts = (pending + text).split('\n')
    pending = parts.pop()!.slice(0, MAX_STDERR_LINE)
    for (const part of parts) if (part.trim()) emitLine(part.slice(0, MAX_STDERR_LINE))
  }
  stream.write = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]) {
    try {
      consume(typeof chunk === 'string'
        ? chunk
        : Buffer.isBuffer(chunk)
          ? chunk.toString('utf8')
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk).toString('utf8')
            : '')
    } catch { /* recording is best-effort */ }
    return (original as (...args: unknown[]) => boolean).call(this, chunk, ...rest)
  } as typeof stream.write
  return () => {
    if (pending.trim()) emitLine(pending)
    flushOmitted()
    stream.write = original
  }
}

interface SnapshotProvider {
  diagnosticSnapshot?: () => Record<string, unknown> | Promise<Record<string, unknown>>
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

export function apply(ctx: Context, config: Config): void {
  let stopFallback: (() => void) | undefined
  const stopLocalFallback = (): void => {
    stopFallback?.()
    stopFallback = undefined
  }

  ctx.inject(['diagnostics' as never], (scope) => {
    const diag = scope.get('diagnostics' as never) as Partial<DiagnosticsService> | undefined
    if (!diag) return
    stopLocalFallback()
    if (typeof diag.registerEnvironmentContributor === 'function') {
      scope.effect(
        () => diag.registerEnvironmentContributor!('tpcowork', () => collectTpcoworkEnvironment(scope)),
        'tpcowork-diagnostics: environment contributor',
      )
    }
    if (typeof diag.registerLogSource === 'function') {
      scope.effect(
        () => diag.registerLogSource!('dsh-pet', {
          file: join(dshHome(), 'dsh-pet', 'logs.txt'),
          archiveDir: 'logs',
          process: 'host',
          maxFiles: 1,
        }),
        'tpcowork-diagnostics: dsh-pet log source',
      )
    }
  })

  if (ctx.get('diagnostics' as never) !== undefined) return

  const logDir = config.directory ?? hostLogsDir()
  let sink: LogFileSink
  try {
    sink = new LogFileSink(logDir, LOG_LIMITS)
    sink.purgeOlderThan(LOG_RETENTION_DAYS)
    sink.writeHeader(`--- TP Cowork Host pid ${String(process.pid)} ${process.platform}-${process.arch} node ${process.version} started ${new Date().toISOString()} ---`)
  } catch (error) {
    // As dsh-desktop: a log directory that cannot be used never blocks the application.
    ctx.logger('tpcowork-diagnostics').warn('诊断日志不可用：%s', error instanceof Error ? error.message : String(error))
    return
  }

  const exporter = new FileExporter(sink, config.logLevel)
  const service = ctx.logger as unknown as { buffer?: readonly Message[]; _snMessage?: number }
  const replayUpTo = service._snMessage ?? 0
  const disposeExporter = ctx.logger.exporter(exporter)
  for (const message of service.buffer ?? []) if (message.sn <= replayUpTo) exporter.export(message)
  const disposeStderr = tapStderr(process.stderr, line => {
    try { sink.write('info', `${localTimestamp(Date.now())} [I] [stderr] ${line}`) } catch { /* best-effort */ }
  })
  stopFallback = () => {
    disposeStderr()
    disposeExporter()
    sink.close()
  }
  ctx.effect(() => () => { stopLocalFallback() }, 'tpcowork-diagnostics: fallback log files')
}
