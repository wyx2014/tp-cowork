import type { Context } from '@deepseek-ai/cordis'

interface DiagnosticsLike {
  log?: (entry: Record<string, unknown>) => void
}

function summarizeError(error: unknown): { name: string; message: string; code?: string; stack?: string } {
  if (error instanceof Error) {
    const code = 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number') ? String(error.code) : undefined
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      ...(code !== undefined ? { code } : {}),
      ...(error.stack ? { stack: error.stack.slice(0, 2000) } : {}),
    }
  }
  return { name: 'Error', message: String(error) }
}

/** Emit a structured automation diagnostic log via `ctx.get('tpcoworkDiagnostics')` or `ctx.logger`. */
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
  const errInfo = entry.error !== undefined ? summarizeError(entry.error) : undefined
  const data: Record<string, unknown> = {
    ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
    ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
    ...(entry.data ?? {}),
  }
  const diagnostics = ctx.get('tpcoworkDiagnostics' as never) as DiagnosticsLike | undefined
  if (typeof diagnostics?.log === 'function') {
    try {
      diagnostics.log({
        level: entry.level,
        module: 'automation',
        event: entry.event,
        msg: entry.msg,
        ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        ...(Object.keys(data).length > 0 ? { data } : {}),
        ...(errInfo !== undefined ? { error: errInfo } : {}),
      })
      return
    } catch { /* fall through to ctx.logger */ }
  }
  const logger = ctx.logger as unknown as Record<string, ((...args: unknown[]) => void) | undefined>
  const logFn = logger?.[entry.level] ?? logger?.warn ?? logger?.info
  if (typeof logFn !== 'function') return
  const parts = [entry.msg]
  if (entry.taskId !== undefined) parts.push(`taskId=${entry.taskId}`)
  if (entry.runId !== undefined) parts.push(`runId=${entry.runId}`)
  if (entry.sessionId !== undefined) parts.push(`sessionId=${entry.sessionId}`)
  if (errInfo !== undefined) parts.push(`error=${errInfo.name}${errInfo.code ? `(${errInfo.code})` : ''}: ${errInfo.message}`)
  logFn.call(ctx.logger, parts.join(' '))
}
