/**
 * Structured secret redaction (redactionVersion: 2).
 * Redacts credentials, tokens, headers, URL secrets, JWTs and PEM private keys
 * while preserving troubleshooting fields (code, errCode, osCode, status,
 * sessionId, traceId, requestId, taskId, runId, deviceId, UUIDs, SHA-256).
 */

export const REDACTION_VERSION = 2 as const

const MASK = '****'
const TRUNCATED_SUFFIX = '...[truncated]'

const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu
const COOKIE_OR_API_KEY_HEADER = /\b(Set-Cookie|Cookie|Proxy-Authorization|x-api-key|x-tpcowork-key)\s*:[^\r\n]*/giu
const AUTHORIZATION_HEADER = /\bAuthorization\s*:\s*([^\r\n]*)/giu
const WEB_URL = /https?:\/\/[^\s<>"']+/giu
const SENSITIVE_QUERY_KEY = /^(?:token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|signature|sig|auth|auth[_-]?token|bearer[_-]?token|id[_-]?token|session[_-]?token|management[_-]?token|private[_-]?key|jwt|credential)$/iu

// Explicitly excludes `code`, `errCode`, `osCode`, `status`, `httpStatus`, `session`, `sessionId`,
// `session_id`, `turnId`, `requestId`, `traceId`, `runId`, `taskId`, `deviceId`.
const SECRET_FIELD_NAME = String.raw`api[_-]?key|apikey|x[_-]api[_-]?key|x[_-]tpcowork[_-]key|access[_-]?token|refresh[_-]?token|id[_-]?token|management[_-]?token|auth[_-]?token|bearer[_-]?token|session[_-]?token|token|client[_-]?secret|secret|password|passwd|private[_-]?key|credential|authorization|proxy[_-]authorization|signature`

const QUOTED_NAMED_SECRET = new RegExp(
  String.raw`(["'])(${SECRET_FIELD_NAME})\1(\s*:\s*)(["'])(?:\\.|(?!\4)[^\\])*\4`,
  'giu',
)
const ESCAPED_QUOTED_NAMED_SECRET = new RegExp(
  String.raw`(\\")(${SECRET_FIELD_NAME})\\"(?:\s*:\s*)\\"(?:\\\\.|(?!\\")[^\\\r\n])*\\"`,
  'giu',
)
const NAMED_SECRET = new RegExp(
  String.raw`\b(${SECRET_FIELD_NAME})\b(\s*[:=]\s*)(?!(?:Bearer|Basic)\b)(?:(\\")((?:\\\\.|(?!\\")[^\\\r\n])*)\\"|(["'])(?:\\.|(?!\5)[^\\\r\n])*\5|[^\s,;&"'}\]\\]+)`,
  'giu',
)

const SK_KEY = /\bsk-[A-Za-z0-9_-]{12,}/gu
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu
const BASIC_TOKEN = /\bBasic\s+[A-Za-z0-9+/]+=*/giu

function maskUrl(raw: string): string {
  const trailing = /[),.;]+$/u.exec(raw)?.[0] ?? ''
  const value = trailing === '' ? raw : raw.slice(0, -trailing.length)
  try {
    const url = new URL(value)
    if (url.username !== '') url.username = MASK
    if (url.password !== '') url.password = MASK
    for (const name of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY.test(name)) url.searchParams.set(name, MASK)
    }
    return `${url.href}${trailing}`
  } catch {
    return raw
  }
}

/**
 * Truncate a string safely by Unicode code points (never splitting a UTF-16 surrogate pair),
 * appending `...[truncated]` when shortened.
 */
export function truncateText(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return ''
  let count = 0
  let cutIndex = 0
  for (const ch of text) {
    if (count === maxCodePoints) {
      if (maxCodePoints <= TRUNCATED_SUFFIX.length) return text.slice(0, cutIndex)
      let trimmedIndex = 0
      let kept = 0
      const keepLimit = maxCodePoints - TRUNCATED_SUFFIX.length
      for (const keepCh of text) {
        if (kept >= keepLimit) break
        trimmedIndex += keepCh.length
        kept++
      }
      return `${text.slice(0, trimmedIndex)}${TRUNCATED_SUFFIX}`
    }
    cutIndex += ch.length
    count++
  }
  return text
}

/**
 * Truncate a string to fit within `maxBytes` UTF-8 bytes without ever splitting
 * a multi-byte UTF-8 sequence or UTF-16 surrogate pair.
 */
export function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffixBytes = Buffer.byteLength(TRUNCATED_SUFFIX, 'utf8')
  const limit = maxBytes > suffixBytes ? maxBytes - suffixBytes : maxBytes
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > limit) break
    bytes += size
    end += ch.length
  }
  return maxBytes > suffixBytes ? `${text.slice(0, end)}${TRUNCATED_SUFFIX}` : text.slice(0, end)
}

/** Mask secret-shaped substrings while preserving diagnostic codes, IDs and hashes. */
export function maskSecrets(text: string): string {
  if (!text) return text
  return text
    .replace(PEM_PRIVATE_KEY, MASK)
    .replace(COOKIE_OR_API_KEY_HEADER, (_match, name: string) => `${name}: ${MASK}`)
    .replace(WEB_URL, maskUrl)
    .replace(QUOTED_NAMED_SECRET, (_match, keyQuote: string, name: string, separator: string, valueQuote: string) =>
      `${keyQuote}${name}${keyQuote}${separator}${valueQuote}${MASK}${valueQuote}`)
    .replace(ESCAPED_QUOTED_NAMED_SECRET, (_match, _q: string, name: string) =>
      `\\"${name}\\":\\"${MASK}\\"`)
    .replace(AUTHORIZATION_HEADER, (_match, value: string) => {
      const scheme = /^(Bearer|Basic)\b/iu.exec(value)?.[1]
      return `Authorization: ${scheme === undefined ? '' : `${scheme} `}${MASK}`
    })
    .replace(NAMED_SECRET, (_match, name: string, separator: string, escapedQuote?: string, _escapedInner?: string, quote?: string) => {
      if (escapedQuote) return `${name}${separator}\\"${MASK}\\"`
      return `${name}${separator}${quote ?? ''}${MASK}${quote ?? ''}`
    })
    .replace(JWT_TOKEN, 'eyJ****')
    .replace(SK_KEY, 'sk-****')
    .replace(BEARER_TOKEN, 'Bearer ****')
    .replace(BASIC_TOKEN, 'Basic ****')
}
