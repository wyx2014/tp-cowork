/**
 * Unified structured logging helper for TP Cowork Host plugins.
 * Routes records into `ctx.get('tpcoworkDiagnostics')?.log(...)` when available,
 * uses `ctx.get('tpcoworkDiagnostics')?.maskSecrets` (or local v2 redaction), and
 * falls back to `ctx.logger` without duplicating output.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { DiagnosticErrorInfo, DiagnosticLogInput, TpcoworkDiagnosticsService } from './contract.ts'
import { maskSecrets, redactStructuredValue, truncateText } from './mask-secrets.ts'
import { sanitizeUrlForLog, serializeDiagnosticError } from './runtime-info.ts'

export { sanitizeUrlForLog, serializeDiagnosticError }

function formatFallbackLine(
  entry: DiagnosticLogInput,
  errorInfo: DiagnosticErrorInfo | undefined,
  maskFn: (text: string) => string,
): string {
  const parts: string[] = [
    `[${entry.module}]`,
    ...(entry.event ? [entry.event] : []),
    maskFn(entry.msg),
  ]
  if (entry.sessionId) parts.push(`sessionId=${entry.sessionId}`)
  if (entry.turnId) parts.push(`turnId=${entry.turnId}`)
  if (entry.requestId) parts.push(`requestId=${entry.requestId}`)
  if (entry.traceId) parts.push(`traceId=${entry.traceId}`)
  if (entry.durationMs !== undefined) parts.push(`durationMs=${String(Math.round(entry.durationMs))}`)
  if (entry.data && Object.keys(entry.data).length > 0) {
    try { parts.push(`data=${truncateText(JSON.stringify(redactStructuredValue(entry.data, maskFn)), 1200)}`) }
    catch { /* ignore circular diagnostic metadata */ }
  }
  if (errorInfo) {
    const errSummary = `${errorInfo.name ?? 'Error'}${errorInfo.code ? `(${errorInfo.code})` : ''}: ${errorInfo.message}`
    parts.push(`error=${errSummary}`)
    if (errorInfo.cause) parts.push(`cause=${errorInfo.cause}`)
    if (errorInfo.stack) {
      const compactStack = errorInfo.stack.split('\n').slice(0, 4).map(line => line.trim()).join(' | ')
      parts.push(`stack=${compactStack}`)
    }
  }
  return parts.join(' ')
}

/** Emit a structured diagnostic log record, routing to `ctx.get('tpcoworkDiagnostics')` when mounted. */
export function emitDiagnosticLog(
  ctx: Pick<Context, 'logger'> & { get?: (name: never) => unknown },
  entry: DiagnosticLogInput,
  redactValues: readonly string[] = [],
): void {
  const diagnostics = typeof ctx.get === 'function'
    ? (ctx.get('tpcoworkDiagnostics' as never) as Partial<TpcoworkDiagnosticsService> | undefined)
    : undefined
  const maskFn: (text: string) => string = typeof diagnostics?.maskSecrets === 'function'
    ? text => diagnostics.maskSecrets!(text)
    : maskSecrets
  const errorInfo = serializeDiagnosticError(entry.error, redactValues, maskFn)
  if (typeof diagnostics?.log === 'function') {
    try {
      diagnostics.log({
        level: entry.level,
        process: entry.process ?? 'host',
        module: entry.module,
        ...(entry.event !== undefined ? { event: entry.event } : {}),
        msg: maskFn(entry.msg),
        ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
        ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
        ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
        ...(entry.traceId !== undefined ? { traceId: entry.traceId } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: Math.round(entry.durationMs) } : {}),
        ...(entry.data !== undefined ? { data: redactStructuredValue(entry.data, maskFn) as Record<string, unknown> } : {}),
        ...(errorInfo !== undefined ? { error: errorInfo } : {}),
      })
      return
    } catch { /* fallback to ctx.logger if tpcoworkDiagnostics throws */ }
  }
  const line = formatFallbackLine(entry, errorInfo, maskFn)
  try {
    const rawLogger = ctx.logger as unknown
    const target = typeof rawLogger === 'function'
      ? (rawLogger as (name: string) => Record<string, ((msg: string) => void) | undefined>)(entry.module)
      : (rawLogger as Record<string, ((msg: string) => void) | undefined> | undefined)
    target?.[entry.level]?.(line)
  } catch { /* diagnostic logging must never break business logic */ }
}
