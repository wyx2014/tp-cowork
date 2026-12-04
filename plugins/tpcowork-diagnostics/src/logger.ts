/**
 * Unified structured logging helper for TP Cowork Host plugins.
 * Routes records into `ctx.get('diagnostics')?.log(...)` when available, and
 * falls back to structured single-line records on `ctx.logger` without duplicating output.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { DiagnosticErrorInfo, DiagnosticLogInput, DiagnosticsService } from './contract.ts'
import { maskSecrets, truncateText } from './mask-secrets.ts'

const MAX_MSG_CHARS = 1000
const MAX_STACK_CHARS = 2000
const MAX_CAUSE_CHARS = 400

/** Normalize an unknown error into a redacted, JSON-safe diagnostic payload. */
export function serializeDiagnosticError(error: unknown, redactValues: readonly string[] = []): DiagnosticErrorInfo | undefined {
  if (error === undefined || error === null) return undefined
  const clean = (raw: string, limit: number): string => {
    let text = raw
    for (const secret of redactValues) {
      if (secret && secret.length >= 6) text = text.replaceAll(secret, '****')
    }
    return truncateText(maskSecrets(text), limit)
  }
  if (error instanceof Error) {
    const codeValue = 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')
      ? String(error.code)
      : undefined
    const causeValue = error.cause !== undefined
      ? clean(error.cause instanceof Error ? `${error.cause.name}: ${error.cause.message}` : String(error.cause), MAX_CAUSE_CHARS)
      : undefined
    return {
      name: error.name || 'Error',
      message: clean(error.message || error.name || 'Unknown error', MAX_MSG_CHARS),
      ...(codeValue !== undefined ? { code: codeValue } : {}),
      ...(causeValue !== undefined ? { cause: causeValue } : {}),
      ...(typeof error.stack === 'string' && error.stack ? { stack: clean(error.stack, MAX_STACK_CHARS) } : {}),
    }
  }
  return {
    message: clean(typeof error === 'string' ? error : String(error), MAX_MSG_CHARS),
  }
}

/** Return a credential-free `origin + pathname` string for safe logging of URLs. */
export function sanitizeUrlForLog(raw: string | URL): string {
  try {
    const url = raw instanceof URL ? raw : new URL(raw)
    return `${url.origin}${url.pathname}`
  } catch {
    return maskSecrets(String(raw)).split('?')[0] ?? ''
  }
}

function formatFallbackLine(entry: DiagnosticLogInput, errorInfo: DiagnosticErrorInfo | undefined): string {
  const parts: string[] = [
    `[${entry.module}]`,
    ...(entry.event ? [entry.event] : []),
    maskSecrets(entry.msg),
  ]
  if (entry.sessionId) parts.push(`sessionId=${entry.sessionId}`)
  if (entry.turnId) parts.push(`turnId=${entry.turnId}`)
  if (entry.requestId) parts.push(`requestId=${entry.requestId}`)
  if (entry.traceId) parts.push(`traceId=${entry.traceId}`)
  if (entry.durationMs !== undefined) parts.push(`durationMs=${String(Math.round(entry.durationMs))}`)
  if (entry.data && Object.keys(entry.data).length > 0) {
    try { parts.push(`data=${truncateText(maskSecrets(JSON.stringify(entry.data)), 1200)}`) }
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

/** Emit a structured diagnostic log record, preferring the host `diagnostics` service. */
export function emitDiagnosticLog(
  ctx: Pick<Context, 'logger'> & { get?: (name: never) => unknown },
  entry: DiagnosticLogInput,
  redactValues: readonly string[] = [],
): void {
  const errorInfo = serializeDiagnosticError(entry.error, redactValues)
  const diagnostics = typeof ctx.get === 'function'
    ? (ctx.get('diagnostics' as never) as Partial<DiagnosticsService> | undefined)
    : undefined
  if (typeof diagnostics?.log === 'function') {
    try {
      diagnostics.log({
        level: entry.level,
        process: entry.process ?? 'host',
        module: entry.module,
        ...(entry.event !== undefined ? { event: entry.event } : {}),
        msg: maskSecrets(entry.msg),
        ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
        ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
        ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
        ...(entry.traceId !== undefined ? { traceId: entry.traceId } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: Math.round(entry.durationMs) } : {}),
        ...(entry.data !== undefined ? { data: entry.data } : {}),
        ...(errorInfo !== undefined ? { error: errorInfo } : {}),
      })
      return
    } catch { /* fallback to ctx.logger if host diagnostics throws */ }
  }
  const line = formatFallbackLine(entry, errorInfo)
  try {
    const rawLogger = ctx.logger as unknown
    const target = typeof rawLogger === 'function'
      ? (rawLogger as (name: string) => Record<string, ((msg: string) => void) | undefined>)(entry.module)
      : (rawLogger as Record<string, ((msg: string) => void) | undefined> | undefined)
    target?.[entry.level]?.(line)
  } catch { /* diagnostic logging must never break business logic */ }
}
