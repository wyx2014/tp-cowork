/**
 * Precision secret redaction (redactionVersion: 2) aligned with deepseek-harness.
 * Redacts credentials, tokens, headers, any-scheme URL credentials/query secrets,
 * JWT and 2-segment SkillHub tokens, PEM private keys, and prefixed/named secret keys
 * while preserving troubleshooting identifiers (code, errCode, osCode, httpStatus,
 * sessionId, turnId, requestId, traceId, taskId, runId, deviceId, UUIDs, SHA-256).
 */

export const REDACTION_VERSION = 2 as const

const MASK = '[REDACTED]'
const TRUNCATED_SUFFIX = '...[truncated]'
const MAX_REDACT_DEPTH = 8

const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu

const JSON_AUTH_HEADER = /("(?:authorization|proxy-authorization)"\s*:\s*")((?:Bearer|Basic|Digest|Token)\s+)?(?:[^"\\]|\\.)*"/giu
const TEXT_AUTH_SCHEME = /(\b(?:Authorization|Proxy-Authorization)\s*[:=]\s*["']?)(Bearer|Basic|Digest|Token)\s+[^\s"',;}\])\\]+/giu
const TEXT_AUTH_RAW = /((?:^|[{,\s])(?:Authorization|Proxy-Authorization)\s*:\s*)(?!(?:Bearer|Basic|Digest|Token)\b)(?!\[REDACTED\])([^\s"',;}\])\\][^\r\n"',;}\])\\]*)/gimu
const STANDALONE_BEARER = /\b(Bearer)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/giu
const STANDALONE_BASIC = /\b(Basic)\s+(?!\[REDACTED\])[A-Za-z0-9+/]+=*/giu
const SMTP_AUTH_SECRET = /\b(AUTH\s+(?:PLAIN|LOGIN))\s+(?!\[REDACTED\])[A-Za-z0-9+/=]{4,}/giu

const JSON_HEADER_SECRET = /("(?:cookie|set-cookie|x-api-key|x_api_key|x-tpcowork-key|x_tpcowork_key|x-tpcowork-lease-key|x_tpcowork_lease_key)"\s*:\s*")(?:[^"\\]|\\.)*"/giu
const TEXT_HEADER_SECRET = /((?:^|[\r\n])\s*(?:Set-Cookie|Cookie|x-api-key|x-tpcowork-key|x-tpcowork-lease-key)\s*:\s*)(?!\[REDACTED\])(\S[^\r\n\\]*)/gimu
const INLINE_HEADER_SECRET = /(\b(?:Set-Cookie|Cookie|x-api-key|x-tpcowork-key|x-tpcowork-lease-key)\s*[:=]\s*)(?!\[REDACTED\])([^\s"',}\])\\][^\r\n"',}\])\\]*)/giu

const ANY_URL_USERINFO = /\b([a-z][a-z0-9+.-]*):\/\/([^/\s@?#"'<>()\\]+)@/giu
const URL_SENSITIVE_QUERY = /([?&](?:token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|signature|sig|auth|auth[_-]?token|bearer[_-]?token|id[_-]?token|session[_-]?token|management[_-]?token|private[_-]?key|jwt|credential)=)(?!\[REDACTED\])([^&#\s"'<>)\[\]\\]*)/giu

const SK_KEY = /\bsk-[A-Za-z0-9_-]{12,}\b/gu
const GITHUB_TOKEN = /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/gu
const AWS_ACCESS_KEY = /\bAKIA[0-9A-Z]{16}\b/gu
const SLACK_TOKEN = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu
const GOOGLE_API_KEY = /\bAIza[0-9A-Za-z_-]{35}\b/gu
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/gu
const SKILLHUB_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/gu

// Explicitly excludes `code`, `errCode`, `osCode`, `status`, `httpStatus`, `session`, `sessionId`,
// `session_id`, `turnId`, `requestId`, `traceId`, `runId`, `taskId`, `deviceId`.
const SECRET_KEY_SUFFIX = String.raw`api[_-]?key|apikey|tpcowork[_-]?key|relay[_-]?key|lease[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|management[_-]?token|auth[_-]?token|bearer[_-]?token|session[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|password|passwd|secret|token|credential|authorization|proxy[_-]authorization|signature`
const PREFIXED_SECRET_KEY = String.raw`(?:[A-Za-z0-9_]*[_-])?(?:${SECRET_KEY_SUFFIX})`

const JSON_NAMED_SECRET = new RegExp(
  String.raw`(["'])(${PREFIXED_SECRET_KEY})\1(\s*:\s*)(["'])(?:[^"'\\]|\\.)*\4`,
  'giu',
)
const KV_QUOTED_SECRET = new RegExp(
  String.raw`(^|[\s,{;(-])(${PREFIXED_SECRET_KEY})(\s*[:=]\s*)(["'])(?:[^"'\\]|\\.)*\4`,
  'gimu',
)
const KV_UNQUOTED_SECRET = new RegExp(
  String.raw`(^|[\s,{;("'-])(${PREFIXED_SECRET_KEY})(\s*[:=]\s*)(?!["'])(?!\[REDACTED\])(?!(?:Bearer|Basic)\b)([^\s,"';}\])\\]+)`,
  'gimu',
)

const SENSITIVE_OBJECT_KEY = new RegExp(
  String.raw`^(?:${PREFIXED_SECRET_KEY}|cookie|set[_-]cookie|x[_-]api[_-]?key|x[_-]tpcowork[_-]key|x[_-]tpcowork[_-]lease[_-]key)$`,
  'iu',
)
const CAMEL_SENSITIVE_KEY = /(?:ApiKey|RelayKey|LeaseKey|AccessToken|RefreshToken|IdToken|ManagementToken|AuthToken|BearerToken|SessionToken|ClientSecret|PrivateKey|SecretKey|Password|Passwd|Secret|Token|Credential|Authorization|Signature)$/u

/** Return whether a structured object property name holds a secret credential. */
export function isSensitiveObjectKey(key: string): boolean {
  return SENSITIVE_OBJECT_KEY.test(key) || CAMEL_SENSITIVE_KEY.test(key)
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
    .replace(JSON_AUTH_HEADER, (_match, prefix: string, scheme: string | undefined) => `${prefix}${scheme ?? ''}${MASK}"`)
    .replace(TEXT_AUTH_SCHEME, `$1$2 ${MASK}`)
    .replace(TEXT_AUTH_RAW, `$1${MASK}`)
    .replace(STANDALONE_BEARER, `$1 ${MASK}`)
    .replace(STANDALONE_BASIC, `$1 ${MASK}`)
    .replace(SMTP_AUTH_SECRET, `$1 ${MASK}`)
    .replace(JSON_HEADER_SECRET, `$1${MASK}"`)
    .replace(TEXT_HEADER_SECRET, `$1${MASK}`)
    .replace(INLINE_HEADER_SECRET, `$1${MASK}`)
    .replace(ANY_URL_USERINFO, `$1://${MASK}@`)
    .replace(URL_SENSITIVE_QUERY, `$1${MASK}`)
    .replace(SK_KEY, MASK)
    .replace(GITHUB_TOKEN, MASK)
    .replace(AWS_ACCESS_KEY, MASK)
    .replace(SLACK_TOKEN, MASK)
    .replace(GOOGLE_API_KEY, MASK)
    .replace(JWT_TOKEN, MASK)
    .replace(SKILLHUB_TOKEN, MASK)
    .replace(JSON_NAMED_SECRET, `$1$2$1$3$4${MASK}$4`)
    .replace(KV_QUOTED_SECRET, `$1$2$3$4${MASK}$4`)
    .replace(KV_UNQUOTED_SECRET, `$1$2$3${MASK}`)
}

/**
 * Recursively redact structured JSON-like values without running regexes over serialized JSON text,
 * ensuring quotes and backslash escapes stay valid JSON on every leaf string.
 */
export function redactStructuredValue(
  value: unknown,
  maskFn: (text: string) => string = maskSecrets,
  maxStringChars?: number,
): unknown {
  return redactNode(value, maskFn, maxStringChars, 0, new WeakSet<object>())
}

function redactLeaf(text: string, maskFn: (s: string) => string, maxStringChars?: number): string {
  const masked = maskFn(text)
  return maxStringChars !== undefined ? truncateText(masked, maxStringChars) : masked
}

function redactNode(
  value: unknown,
  maskFn: (text: string) => string,
  maxStringChars: number | undefined,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return value
  }
  if (typeof value === 'string') {
    return redactLeaf(value, maskFn, maxStringChars)
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (typeof value !== 'object') {
    return redactLeaf(String(value), maskFn, maxStringChars)
  }
  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_REDACT_DEPTH) return '[MaxDepth]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map(item => redactNode(item, maskFn, maxStringChars, depth + 1, seen))
  }
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    if (isSensitiveObjectKey(key)) {
      if (typeof entry === 'boolean' || typeof entry === 'number' || entry === null) {
        output[key] = entry
      } else if (typeof entry === 'string') {
        output[key] = MASK
      } else if (Array.isArray(entry)) {
        output[key] = entry.map(item => (typeof item === 'string' ? MASK : redactNode(item, maskFn, maxStringChars, depth + 1, seen)))
      } else {
        output[key] = redactNode(entry, maskFn, maxStringChars, depth + 1, seen)
      }
      continue
    }
    output[key] = redactNode(entry, maskFn, maxStringChars, depth + 1, seen)
  }
  return output
}
