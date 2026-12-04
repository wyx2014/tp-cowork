/** Structured diagnostic logger helper for tpcowork-core (prefers host `ctx.diagnostics`). */
import type { Context } from '@deepseek-ai/cordis'

export interface CoreDiagnosticEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly module: string
  readonly event: string
  readonly msg: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: unknown
}

function serializeError(error: unknown): { name?: string; message: string; code?: string; stack?: string } | undefined {
  if (error === undefined || error === null) return undefined
  if (error instanceof Error) {
    const code = 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number') ? String(error.code) : undefined
    return {
      name: error.name || 'Error',
      message: error.message || error.name || 'Unknown error',
      ...(code !== undefined ? { code } : {}),
      ...(error.stack ? { stack: error.stack.slice(0, 2000) } : {}),
    }
  }
  return { message: String(error) }
}

/** Return credential-free origin + pathname for logging model endpoints. */
export function safeModelOrigin(raw: string | undefined): string {
  if (!raw) return 'none'
  try {
    const url = new URL(raw)
    return `${url.origin}${url.pathname}`
  } catch {
    return 'invalid'
  }
}

export function emitCoreLog(ctx: Context, entry: CoreDiagnosticEntry): void {
  const err = serializeError(entry.error)
  const diag = ctx.get('diagnostics' as never) as { log?: (record: Record<string, unknown>) => void } | undefined
  if (typeof diag?.log === 'function') {
    try {
      diag.log({
        level: entry.level,
        process: 'host',
        module: entry.module,
        event: entry.event,
        msg: entry.msg,
        ...(entry.durationMs !== undefined ? { durationMs: Math.round(entry.durationMs) } : {}),
        ...(entry.data ? { data: entry.data } : {}),
        ...(err ? { error: err } : {}),
      })
      return
    } catch { /* fall back to ctx.logger */ }
  }
  try {
    const parts = [
      `[${entry.module}]`,
      entry.event,
      entry.msg,
      ...(entry.durationMs !== undefined ? [`durationMs=${String(Math.round(entry.durationMs))}`] : []),
      ...(entry.data ? [`data=${JSON.stringify(entry.data)}`] : []),
      ...(err ? [`error=${err.name ?? 'Error'}${err.code ? `(${err.code})` : ''}: ${err.message}`] : []),
    ]
    const rawLogger = ctx.logger as unknown
    const target = typeof rawLogger === 'function'
      ? (rawLogger as (name: string) => Record<string, ((msg: string) => void) | undefined>)(entry.module)
      : (rawLogger as Record<string, ((msg: string) => void) | undefined> | undefined)
    target?.[entry.level]?.(parts.join(' '))
  } catch { /* logging is best-effort */ }
}
