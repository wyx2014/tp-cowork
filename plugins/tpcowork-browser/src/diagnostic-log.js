/** Structured diagnostic logging helpers for tpcowork-browser Host and Main modules. */

/** Strip userinfo, query string, and hash from a URL before writing it to diagnostic logs. */
export function sanitizeBrowserUrl(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return parsed.protocol;
  } catch {
    return raw.split('?')[0]?.slice(0, 200) ?? '';
  }
}

/** Serialize an unknown error into a structured diagnostic error object. */
export function serializeBrowserError(error) {
  if (error instanceof Error) {
    const code = typeof error.code === 'string' || typeof error.code === 'number' ? String(error.code) : undefined;
    const cause = error.cause !== undefined
      ? (error.cause instanceof Error ? `${error.cause.name}: ${error.cause.message}` : String(error.cause))
      : undefined;
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      ...(code !== undefined ? { code } : {}),
      ...(cause !== undefined ? { cause: cause.slice(0, 500) } : {}),
      ...(error.stack ? { stack: error.stack.slice(0, 4000) } : {}),
    };
  }
  return { name: 'Error', message: String(error) };
}

/** Emit a structured browser log through Host `ctx.get('diagnostics')` or `ctx.logger`. */
export function emitBrowserHostLog(ctx, entry) {
  const error = entry.error !== undefined ? serializeBrowserError(entry.error) : undefined;
  const diagnostics = ctx?.get?.('diagnostics');
  if (diagnostics && typeof diagnostics.log === 'function') {
    try {
      diagnostics.log({
        level: entry.level,
        module: 'browser',
        ...(entry.event ? { event: entry.event } : {}),
        msg: entry.msg,
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        ...(entry.requestId ? { requestId: entry.requestId } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        ...(entry.data ? { data: entry.data } : {}),
        ...(error ? { error } : {}),
      });
      return;
    } catch {
      // Fall back to ctx.logger when host diagnostics fails.
    }
  }
  const logger = ctx?.logger;
  const fn = logger?.[entry.level] ?? logger?.warn ?? logger?.info;
  if (typeof fn !== 'function') return;
  const parts = [`[tpcowork-browser] ${entry.msg}`];
  if (entry.event) parts.push(`event=${entry.event}`);
  if (entry.sessionId) parts.push(`sessionId=${entry.sessionId}`);
  if (entry.requestId) parts.push(`requestId=${entry.requestId}`);
  if (error) parts.push(`error=${error.name}${error.code ? `(${error.code})` : ''}: ${error.message}`);
  fn.call(logger, parts.join(' '));
}
