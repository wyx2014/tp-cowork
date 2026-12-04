/**
 * Host half of TP Cowork diagnostics.
 * When the enclosing deepseek-harness Host provides `ctx.get('diagnostics')`, this plugin
 * avoids mounting duplicate exporters or stderr taps and only registers TP Cowork's environment
 * snapshot contributor. On older Hosts or isolated tests without `ctx.diagnostics`, it installs
 * the upgraded local logging sink (redactionVersion: 2, 7d/200MB rotation, schemaVersion: 2 bundle)
 * and provides `ctx.diagnostics` as a compatible fallback service.
 */
import type { Context, Message } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import { collectDiagnosticsBundle, type SessionBundleData, type SessionBundleSubagent } from './archive.ts'
import type {
  CollectBundleOptions,
  DiagnosticLogInput,
  DiagnosticLogSource,
  DiagnosticsEnvironmentContributor,
  DiagnosticsService,
} from './contract.ts'
import { FileExporter, localTimestamp } from './file-exporter.ts'
import { JsonlLogSink, LogFileSink } from './log-files.ts'
import type { LogLevel } from './log-level.ts'
import { serializeDiagnosticError } from './logger.ts'
import { maskSecrets } from './mask-secrets.ts'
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

/** Copy whole stderr lines into the sink while leaving stderr itself untouched. */
export function tapStderr(stream: NodeJS.WriteStream, record: (line: string) => void): () => void {
  const original = stream.write
  let pending = ''
  const consume = (text: string): void => {
    const parts = (pending + text).split('\n')
    pending = parts.pop()!.slice(0, MAX_STDERR_LINE)
    for (const part of parts) if (part.trim()) record(part.slice(0, MAX_STDERR_LINE))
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
    if (pending.trim()) record(pending)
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

interface SessionPersistenceLike {
  open?: (id: string, access: 'read') => Promise<{
    header: Record<string, unknown>
    read: () => Promise<{ events: readonly unknown[] }>
    close: () => Promise<void>
  }>
  list?: () => Promise<readonly { id: string; header: Record<string, unknown> }[]>
}

async function readSessionViaPersistence(ctx: Context, sessionId: string): Promise<SessionBundleData | undefined> {
  const persistence = ctx.get('sessionPersistence' as never) as SessionPersistenceLike | undefined
  if (typeof persistence?.open !== 'function') return undefined
  const serializeHandle = async (id: string): Promise<{ header: Record<string, unknown>; jsonl: string } | undefined> => {
    let handle
    try {
      handle = await persistence.open!(id, 'read')
      const { events } = await handle.read()
      const lines = [
        maskSecrets(JSON.stringify(handle.header)),
        ...events.map(event => maskSecrets(JSON.stringify(event))),
      ]
      return { header: handle.header, jsonl: `${lines.join('\n')}\n` }
    } catch {
      return undefined
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }
  const primary = await serializeHandle(sessionId)
  if (!primary) return undefined
  const subagents: SessionBundleSubagent[] = []
  if (typeof persistence.list === 'function') {
    try {
      const all = await persistence.list()
      for (const entry of all) {
        if (entry.header?.parentSession !== sessionId) continue
        const child = await serializeHandle(entry.id)
        if (child) subagents.push({ id: entry.id, jsonl: child.jsonl })
      }
    } catch { /* subagent listing is best-effort */ }
  }
  return {
    meta: {
      sessionId,
      ...(typeof primary.header.title === 'string' ? { title: maskSecrets(primary.header.title) } : {}),
      ...(typeof primary.header.cwd === 'string' ? { cwd: maskSecrets(primary.header.cwd) } : {}),
      ...(typeof primary.header.createdAt === 'number' ? { createdAt: primary.header.createdAt } : {}),
      subagentCount: subagents.length,
    },
    jsonl: primary.jsonl,
    subagents,
  }
}

export function apply(ctx: Context, config: Config): void {
  const existing = ctx.get('diagnostics' as never) as Partial<DiagnosticsService> | undefined
  if (existing && typeof existing.registerEnvironmentContributor === 'function' && typeof existing.collectBundle === 'function') {
    ctx.effect(
      () => existing.registerEnvironmentContributor!('tpcowork', () => collectTpcoworkEnvironment(ctx)),
      'tpcowork-diagnostics: environment contributor',
    )
    return
  }

  const logDir = config.directory ?? hostLogsDir()
  let sink: LogFileSink
  let jsonlSink: JsonlLogSink | undefined
  try {
    sink = new LogFileSink(logDir, LOG_LIMITS)
    sink.purgeOlderThan(LOG_RETENTION_DAYS)
    sink.writeHeader(`--- TP Cowork Host pid ${String(process.pid)} ${process.platform}-${process.arch} node ${process.version} started ${new Date().toISOString()} ---`)
    jsonlSink = new JsonlLogSink(logDir, 'host', LOG_LIMITS)
    jsonlSink.purgeOlderThan(LOG_RETENTION_DAYS)
  } catch (error) {
    // As dsh-desktop: a log directory that cannot be used never blocks the application.
    ctx.logger('tpcowork-diagnostics').warn('诊断日志不可用：%s', error instanceof Error ? error.message : String(error))
    return
  }

  const exporter = new FileExporter(sink, config.logLevel)
  const service = ctx.logger as unknown as { buffer?: readonly Message[]; _snMessage?: number }
  const replayUpTo = service._snMessage ?? 0
  ctx.effect(() => ctx.logger.exporter(exporter), 'tpcowork-diagnostics: log files')
  for (const message of service.buffer ?? []) if (message.sn <= replayUpTo) exporter.export(message)
  ctx.effect(() => tapStderr(process.stderr, line => {
    try { sink.write('warn', `${localTimestamp(Date.now())} [W] [stderr] ${line}`) } catch { /* best-effort */ }
  }), 'tpcowork-diagnostics: host stderr')

  const contributors = new Map<string, DiagnosticsEnvironmentContributor>()
  const logSources = new Map<string, DiagnosticLogSource>()

  const fallbackDiagnostics: DiagnosticsService = {
    log(entry: DiagnosticLogInput): void {
      const errorInfo = serializeDiagnosticError(entry.error)
      const record: Record<string, unknown> = {
        ts: new Date().toISOString(),
        level: entry.level,
        process: entry.process ?? 'host',
        module: entry.module,
        ...(entry.event !== undefined ? { event: entry.event } : {}),
        msg: maskSecrets(entry.msg),
        ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
        ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
        ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
        ...(entry.traceId !== undefined ? { traceId: entry.traceId } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        ...(entry.data !== undefined ? { data: entry.data } : {}),
        ...(errorInfo !== undefined ? { error: errorInfo } : {}),
      }
      try { jsonlSink?.writeRecord(record) } catch { /* best-effort */ }
    },
    maskSecrets,
    registerEnvironmentContributor(id: string, contributor: DiagnosticsEnvironmentContributor): () => void {
      contributors.set(id, contributor)
      return () => { if (contributors.get(id) === contributor) contributors.delete(id) }
    },
    registerLogSource(id: string, source: DiagnosticLogSource): () => void {
      logSources.set(id, source)
      return () => { if (logSources.get(id) === source) logSources.delete(id) }
    },
    async collectBundle(options: CollectBundleOptions = {}) {
      const resolvedEnv = new Map<string, Record<string, unknown>>()
      for (const [id, fn] of contributors) {
        try {
          const data = await fn()
          if (data && typeof data === 'object') resolvedEnv.set(id, data)
        } catch { /* one failing contributor never aborts bundle collection */ }
      }
      const extraSources = [...logSources.entries()].map(([id, source]) => ({ id, source }))
      if (!logSources.has('dsh-pet')) {
        extraSources.push({ id: 'dsh-pet', source: { file: join(dshHome(), 'dsh-pet', 'logs.txt'), archiveDir: 'logs', process: 'host', maxFiles: 1 } })
      }
      return collectDiagnosticsBundle({
        ...options,
        hostLogsDir: logDir,
        ...(process.env.DSH_DESKTOP_LOGS_DIR ? { mainLogsDir: process.env.DSH_DESKTOP_LOGS_DIR } : {}),
        dshHomeDir: dshHome(),
        extraSources,
        environmentContributors: resolvedEnv,
        readSession: async (sessionId: string) => readSessionViaPersistence(ctx, sessionId),
      })
    },
  }

  ctx.provide('diagnostics' as never, fallbackDiagnostics)
  ctx.effect(
    () => fallbackDiagnostics.registerEnvironmentContributor('tpcowork', () => collectTpcoworkEnvironment(ctx)),
    'tpcowork-diagnostics: fallback environment contributor',
  )
  ctx.effect(() => () => {
    contributors.clear()
    logSources.clear()
    sink.close()
    jsonlSink?.close()
  })
}
