/**
 * Shared SkillHub request-ID tracing and bounded error-body summary helpers.
 * Pure Node + v2 secret redaction (zero Cordis/DSH imports) so toolbox Hub, updater,
 * Skill Auth relay, and web-search plugins share one consistent tracing contract.
 */
import { randomUUID } from 'node:crypto'
import { maskSecrets, truncateText } from '../../../../tpcowork-diagnostics/src/mask-secrets.ts'

export const REQUEST_ID_HEADER = 'X-Request-Id'
export const MAX_ERROR_BODY_BYTES = 4 * 1024
export const MAX_SERVER_CODE_CHARS = 64
export const MAX_SERVER_MSG_CHARS = 160
const MAX_TRACE_ID_CHARS = 128
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/u

export interface ServerErrorSummary {
  readonly serverCode?: string
  readonly serverMsg?: string
  readonly serverTraceId?: string
  readonly serverBodyRequestId?: string
}

export interface ResolvedResponseTrace {
  readonly effectiveReqId: string
  readonly serverReqId?: string
  readonly headerTraceId?: string
}

/** Scrub caller-provided runtime secrets and v2 credential patterns from diagnostic text. */
export function scrubTraceSecrets(text: string, secrets: readonly string[] = []): string {
  let clean = text
  for (const secret of secrets) {
    if (secret && secret.length >= 4) clean = clean.replaceAll(secret, '[REDACTED]')
  }
  return maskSecrets(clean)
}

/**
 * Sanitize a request/trace identifier for single-line log safety (`requestId=<id>` / `traceId=<id>`).
 * Drops whitespace, control characters, delimiters excluded by `TOP_ERROR_REQ_ID`, and secret-shaped strings.
 */
export function sanitizeTraceId(raw: unknown, secrets: readonly string[] = []): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const scrubbed = scrubTraceSecrets(trimmed, secrets)
  if (!scrubbed || scrubbed.includes('[REDACTED]')) return undefined
  const clean = scrubbed.replace(/[\s,;)\]\r\n\0]+/gu, '').slice(0, MAX_TRACE_ID_CHARS)
  return clean || undefined
}

/** Reuse a valid caller-supplied `X-Request-Id`, otherwise generate a UUID v4 (`^[A-Za-z0-9._-]{8,64}$`). */
export function resolveClientRequestId(existing?: string | readonly string[] | null): string {
  const raw = Array.isArray(existing) ? existing[0] : existing
  const safe = sanitizeTraceId(raw)
  return safe && CLIENT_REQUEST_ID_PATTERN.test(safe) ? safe : randomUUID()
}

/** Read response `X-Request-Id` / `X-Trace-Id` headers and resolve the effective request ID. */
export function resolveResponseRequestId(
  response: Pick<Response, 'headers'>,
  clientReqId: string,
  secrets: readonly string[] = [],
): ResolvedResponseTrace {
  const headerReqId = sanitizeTraceId(response.headers.get('x-request-id'), secrets)
  const headerTraceId = sanitizeTraceId(response.headers.get('x-trace-id'), secrets)
  const serverReqId = headerReqId ?? headerTraceId
  return {
    effectiveReqId: serverReqId ?? clientReqId,
    ...(serverReqId !== undefined ? { serverReqId } : {}),
    ...(headerTraceId !== undefined ? { headerTraceId } : {}),
  }
}

function sanitizeSummaryField(raw: unknown, maxChars: number, secrets: readonly string[]): string | undefined {
  let text: string
  if (typeof raw === 'string') text = raw
  else if (typeof raw === 'number' && Number.isFinite(raw)) text = String(raw)
  else return undefined
  const collapsed = scrubTraceSecrets(text, secrets).replace(/\s+/gu, ' ').trim()
  if (!collapsed) return undefined
  return truncateText(collapsed, maxChars)
}

/**
 * Extract only allowlisted JSON fields (`code`, `error`, `message`, `traceId`, `requestId`)
 * with secret redaction and bounded truncation (`<= 160` chars for `serverMsg`).
 */
export function extractServerErrorSummary(payload: unknown, secrets: readonly string[] = []): ServerErrorSummary {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const record = payload as Record<string, unknown>

  const nestedError = record.error && typeof record.error === 'object' && !Array.isArray(record.error)
    ? record.error as Record<string, unknown>
    : undefined

  let serverCode = sanitizeSummaryField(record.code ?? nestedError?.code, MAX_SERVER_CODE_CHARS, secrets)
  const errorStr = typeof record.error === 'string'
    ? sanitizeSummaryField(record.error, MAX_SERVER_MSG_CHARS, secrets)
    : undefined
  const messageStr = sanitizeSummaryField(record.message ?? nestedError?.message, MAX_SERVER_MSG_CHARS, secrets)

  let serverMsg: string | undefined
  if (messageStr && errorStr && errorStr !== messageStr) {
    if (!serverCode) {
      serverCode = truncateText(errorStr, MAX_SERVER_CODE_CHARS)
      serverMsg = messageStr
    } else {
      serverMsg = truncateText(`${errorStr}: ${messageStr}`, MAX_SERVER_MSG_CHARS)
    }
  } else {
    serverMsg = messageStr ?? errorStr
  }

  const serverTraceId = sanitizeTraceId(record.traceId ?? nestedError?.traceId, secrets)
  const serverBodyRequestId = sanitizeTraceId(record.requestId ?? nestedError?.requestId, secrets)

  return {
    ...(serverCode !== undefined ? { serverCode } : {}),
    ...(serverMsg !== undefined ? { serverMsg } : {}),
    ...(serverTraceId !== undefined ? { serverTraceId } : {}),
    ...(serverBodyRequestId !== undefined ? { serverBodyRequestId } : {}),
  }
}

/**
 * Read at most `maxBytes` (default 4 KiB) from an error HTTP response body, immediately cancel the
 * remaining stream, and extract only allowlisted, redacted JSON error fields. Never throws.
 */
export async function readBoundedErrorSummary(
  response: Response,
  secrets: readonly string[] = [],
  maxBytes: number = MAX_ERROR_BODY_BYTES,
): Promise<ServerErrorSummary> {
  const reader = response.body?.getReader()
  if (!reader) return {}
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch {
    return {}
  } finally {
    await reader.cancel().catch(() => undefined)
    try { reader.releaseLock() } catch { /* ignore */ }
  }
  if (total === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text.startsWith('{')) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return extractServerErrorSummary(parsed, secrets)
  } catch {
    return {}
  }
}
