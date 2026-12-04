/**
 * Unified structured logging helper for TP Cowork Host plugins.
 * Routes records into `ctx.get('diagnostics')?.log(...)` when available, prefers Host
 * `ctx.get('diagnostics')?.maskSecrets`, and falls back to `ctx.logger` without duplicating output.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { DiagnosticErrorInfo, DiagnosticLogInput, DiagnosticsService } from './contract.ts'
import { maskSecrets, redactStructuredValue, truncateText } from './mask-secrets.ts'

const MAX_MSG_CHARS = 1000
const MAX_STACK_CHARS = 2000
const MAX_CAUSE_CHARS = 400

function readStringField(record: object, key: string): string | undefined {
  const value: unknown = Reflect.get(record, key)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readCodeField(record: object): string | undefined {
  const value: unknown = Reflect.get(record, 'code')
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * Normalize an unknown error or pre-serialized `{ name, message, code, cause, stack }` descriptor
 * into a redacted, JSON-safe diagnostic payload without collapsing plain objects to `[object Object]`.
 */
export function serializeDiagnosticError(
  error: unknown,
  redactValues: readonly string[] = [],
  maskFn: (text: string) => string = maskSecrets,
): DiagnosticErrorInfo | undefined {
  if (error === undefined || error === null) return undefined
  const clean = (raw: string, limit: number): string => {
    let text = raw
    for (const secret of redactValues) {
      if (secret && secret.length >= 6) text = text.replaceAll(secret, '[REDACTED]')
    }
    return truncateText(maskFn(text), limit)
  }
  if (error instanceof Error) {
    const codeValue = readCodeField(error)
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
  if (typeof error === 'object') {
    const name = readStringField(error, 'name')
    const rawMessage = readStringField(error, 'message')
    const code = readCodeField(error)
    const rawCause: unknown = Reflect.get(error, 'cause')
    const cause = rawCause !== undefined
      ? clean(rawCause instanceof Error ? `${rawCause.name}: ${rawCause.message}` : String(rawCause), MAX_CAUSE_CHARS)
      : undefined
    const stack = readStringField(error, 'stack')
    let fallbackMessage = rawMessage
    if (fallbackMessage === undefined) {
      try { fallbackMessage = JSON.stringify(redactStructuredValue(error, maskFn)) }
      catch { fallbackMessage = 'Unknown error object' }
    }
    return {
      ...(name !== undefined ? { name } : {}),
      message: clean(fallbackMessage || name || 'Unknown error', MAX_MSG_CHARS),
      ...(code !== undefined ? { code } : {}),
      ...(cause !== undefined ? { cause } : {}),
      ...(stack !== undefined ? { stack: clean(stack, MAX_STACK_CHARS) } : {}),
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

/** Emit a structured diagnostic log record, preferring the host `diagnostics` service and its `maskSecrets`. */
export function emitDiagnosticLog(
  ctx: Pick<Context, 'logger'> & { get?: (name: never) => unknown },
  entry: DiagnosticLogInput,
  redactValues: readonly string[] = [],
): void {
  const diagnostics = typeof ctx.get === 'function'
    ? (ctx.get('diagnostics' as never) as Partial<DiagnosticsService> | undefined)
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
    } catch { /* fallback to ctx.logger if host diagnostics throws */ }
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
