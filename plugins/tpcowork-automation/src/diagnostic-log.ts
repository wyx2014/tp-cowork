import type { Context } from '@deepseek-ai/cordis'

export interface SerializedDiagnosticError {
  readonly name: string
  readonly message: string
  readonly code?: string
  readonly cause?: string
  readonly stack?: string
}

interface DiagnosticsLike {
  log?: (entry: Record<string, unknown>) => void
}

/** Serialize an unknown thrown value into a compact, structured diagnostic error object. */
export function serializeAutomationError(error: unknown): SerializedDiagnosticError {
  if (error instanceof Error) {
    const code = 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')
      ? String(error.code)
      : undefined
    const cause = error.cause !== undefined
      ? (error.cause instanceof Error ? `${error.cause.name}: ${error.cause.message}` : String(error.cause))
      : undefined
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      ...(code !== undefined ? { code } : {}),
      ...(cause !== undefined ? { cause: cause.slice(0, 500) } : {}),
      ...(error.stack ? { stack: error.stack.slice(0, 4000) } : {}),
    }
  }
  return { name: 'Error', message: String(error) }
}

/** Emit a structured automation diagnostic log via `ctx.get('diagnostics')` or structured `ctx.logger`. */
export function emitAutomationLog(
  ctx: Context,
  entry: {
    level: 'debug' | 'info' | 'warn' | 'error'
    event: string
    msg: string
    taskId?: string
    runId?: string
    sessionId?: string
    durationMs?: number
    data?: Record<string, unknown>
    error?: unknown
  },
): void {
  const serializedError = entry.error !== undefined ? serializeAutomationError(entry.error) : undefined
  const data: Record<string, unknown> = {
    ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
    ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
    ...(entry.data ?? {}),
  }
  const diagnostics = ctx.get('diagnostics' as never) as DiagnosticsLike | undefined
  if (diagnostics && typeof diagnostics.log === 'function') {
    try {
      diagnostics.log({
        level: entry.level,
        module: 'automation',
        event: entry.event,
        msg: entry.msg,
        ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        ...(Object.keys(data).length > 0 ? { data } : {}),
        ...(serializedError !== undefined ? { error: serializedError } : {}),
      })
      return
    } catch {
      // Fall through to ctx.logger when host diagnostics throws.
    }
  }
  const logger = ctx.logger as unknown as Record<string, ((...args: unknown[]) => void) | undefined>
  const logFn = logger?.[entry.level] ?? logger?.warn ?? logger?.info
  if (typeof logFn !== 'function') return
  const parts = [entry.msg]
  if (entry.taskId !== undefined) parts.push(`taskId=${entry.taskId}`)
  if (entry.runId !== undefined) parts.push(`runId=${entry.runId}`)
  if (entry.sessionId !== undefined) parts.push(`sessionId=${entry.sessionId}`)
  if (serializedError !== undefined) {
    parts.push(`error=${serializedError.name}${serializedError.code ? `(${serializedError.code})` : ''}: ${serializedError.message}`)
  }
  logFn.call(ctx.logger, parts.join(' '))
}
