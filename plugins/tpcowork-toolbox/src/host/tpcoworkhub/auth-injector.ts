/**
 * Shared token placeholder substitution, header sanitization, outbound request execution
 * (`redirect: 'manual'`), and response/error token redaction used by BOTH Relay `/forward`
 * and `tp_auth_fetch`.
 *
 * Unified injection rule:
 * 1. If `{{RAW_TOKEN}}` or `{{BEARER_TOKEN}}` appears anywhere in headers, URL query values,
 *    or parsed JSON body string values, substitute all placeholders and preserve all other
 *    caller business headers verbatim (including a vetted fixed `Authorization` header on
 *    non-Hub targets).
 * 2. If no placeholder appears anywhere and no non-empty `Authorization` header was supplied,
 *    auto-inject `Authorization: Bearer <token>`.
 * 3. If no placeholder appears anywhere on a non-Hub target yet the caller supplied a non-empty
 *    `Authorization` header, fail fast with HTTP 400 (`invalid-authorization-header`) rather than
 *    silently overwriting the business header or acting as an open proxy.
 */
import type { SkillAuthInjectMode, SkillAuthTokenForm } from './skill-auth-policy.ts'
import { REQUEST_ID_HEADER, resolveClientRequestId, resolveResponseRequestId, sanitizeTraceId } from './request-trace.ts'

export const RAW_TOKEN_PLACEHOLDER = '{{RAW_TOKEN}}'
export const BEARER_TOKEN_PLACEHOLDER = '{{BEARER_TOKEN}}'

export const MAX_AUTH_REQUEST_BYTES = 2 * 1024 * 1024
export const DEFAULT_MAX_AUTH_RESPONSE_BYTES = 8 * 1024 * 1024

export interface AuthPlaceholders {
  raw: string
  bearer: string
}

export const DEFAULT_AUTH_PLACEHOLDERS: Readonly<AuthPlaceholders> = {
  raw: RAW_TOKEN_PLACEHOLDER,
  bearer: BEARER_TOKEN_PLACEHOLDER,
}

export type AuthInjectionErrorCode =
  | 'body-too-large'
  | 'invalid-json-body'
  | 'invalid-placeholder-location'
  | 'invalid-authorization-header'
  | 'lease-key-leak-blocked'
  | 'response-too-large'
  | 'upstream-unreachable'

export class AuthInjectionError extends Error {
  readonly status: number
  constructor(readonly code: AuthInjectionErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'AuthInjectionError'
    this.status = status ?? defaultStatusFor(code)
  }
}

function defaultStatusFor(code: AuthInjectionErrorCode): number {
  switch (code) {
    case 'body-too-large':
    case 'response-too-large':
      return 413
    case 'invalid-json-body':
    case 'invalid-placeholder-location':
    case 'invalid-authorization-header':
    case 'lease-key-leak-blocked':
      return 400
    case 'upstream-unreachable':
      return 502
  }
}

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'cookie',
  'x-tpcowork-key',
  'x-tpcowork-target-url',
  'x-tpcowork-auth-mode',
])

const STRIPPED_RESPONSE_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
  'authorization',
  'cookie',
  'set-cookie',
  'x-tpcowork-key',
])

export interface PrepareAuthRequestInput {
  url: string
  method: string
  headers?: Readonly<Record<string, string | string[] | undefined>> | Headers | undefined
  body?: Uint8Array | Buffer | string | undefined
  contentType?: string | undefined
  token: string
  placeholders?: AuthPlaceholders | undefined
  maxRequestBytes?: number
  /** True when the target origin is the active TP Cowork Hub itself (never passthrough caller Authorization). */
  isHubTarget?: boolean
  /** Active Relay key (`X-TPCowork-Key`) used to block accidental control-plane key leakage in Authorization. */
  relayKey?: string
}

export interface PreparedAuthRequest {
  url: string
  method: string
  headers: Headers
  body?: Uint8Array
  injectModes: SkillAuthInjectMode[]
  tokenForms: SkillAuthTokenForm[]
  /** True when a vetted non-placeholder inbound Authorization header was preserved for a dual-auth upstream call. */
  passthroughAuthorization: boolean
  /** True when a non-placeholder inbound Authorization header was stripped by Host (e.g. Hub target). */
  strippedInboundAuthorization: boolean
  /** Resolved request ID sent on Hub targets (or preserved from caller `X-Request-Id`). */
  requestId?: string
}

export interface ExecuteAuthRequestInput extends PrepareAuthRequestInput {
  timeoutMs: number
  maxResponseBytes?: number
  signal?: AbortSignal | undefined
  fetchImpl?: typeof fetch | undefined
}

export interface ExecutedAuthResponse {
  status: number
  ok: boolean
  headers: Record<string, string>
  rawBytes: Buffer
  contentType: string
  injectModes: SkillAuthInjectMode[]
  tokenForms: SkillAuthTokenForm[]
  redacted: boolean
  passthroughAuthorization: boolean
  strippedInboundAuthorization: boolean
  requestId?: string
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mediaType === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/u.test(mediaType)
}

function hasPlaceholder(text: string, placeholders: AuthPlaceholders): boolean {
  return (placeholders.bearer.length > 0 && text.includes(placeholders.bearer))
    || (placeholders.raw.length > 0 && text.includes(placeholders.raw))
}

function normalizedHeadersEntries(input: PrepareAuthRequestInput['headers']): Array<[string, string]> {
  if (!input) return []
  if (input instanceof Headers) return [...input.entries()].map(([k, v]) => [k.toLowerCase(), v])
  const entries: Array<[string, string]> = []
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    entries.push([key.toLowerCase(), Array.isArray(value) ? value.join(', ') : value])
  }
  return entries
}

function toBodyBytes(body: PrepareAuthRequestInput['body'], method: string, maxRequestBytes: number): Uint8Array | undefined {
  if (body === undefined || method === 'GET' || method === 'HEAD') return undefined
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
  if (bytes.byteLength > maxRequestBytes) {
    throw new AuthInjectionError('body-too-large', `Request body exceeds the ${String(maxRequestBytes)} byte limit.`)
  }
  return bytes
}

function substituteInString(
  text: string,
  location: SkillAuthInjectMode,
  placeholders: AuthPlaceholders,
  token: string,
  usedLocations: Set<SkillAuthInjectMode>,
  usedForms: Set<SkillAuthTokenForm>,
): { value: string; replaced: boolean } {
  const hasBearer = placeholders.bearer.length > 0 && text.includes(placeholders.bearer)
  const hasRaw = placeholders.raw.length > 0 && text.includes(placeholders.raw)
  if (!hasBearer && !hasRaw) return { value: text, replaced: false }

  let next = text
  if (hasBearer) {
    next = next.split(placeholders.bearer).join(`Bearer ${token}`)
    usedForms.add('bearer')
  }
  if (hasRaw) {
    next = next.split(placeholders.raw).join(token)
    usedForms.add('raw')
  }
  usedLocations.add(location)
  return { value: next, replaced: true }
}

function substituteJsonNode(
  node: unknown,
  placeholders: AuthPlaceholders,
  token: string,
  usedLocations: Set<SkillAuthInjectMode>,
  usedForms: Set<SkillAuthTokenForm>,
  onReplaced: () => void,
): unknown {
  if (typeof node === 'string') {
    const result = substituteInString(node, 'jsonBody', placeholders, token, usedLocations, usedForms)
    if (result.replaced) onReplaced()
    return result.value
  }
  if (Array.isArray(node)) {
    return node.map(item => substituteJsonNode(item, placeholders, token, usedLocations, usedForms, onReplaced))
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node)) {
      if (hasPlaceholder(key, placeholders)) {
        throw new AuthInjectionError('invalid-json-body', 'Auth placeholders are not allowed inside JSON object keys.')
      }
      out[key] = substituteJsonNode(value, placeholders, token, usedLocations, usedForms, onReplaced)
    }
    return out
  }
  return node
}

/**
 * Sanitize inbound headers, safely substitute `{{RAW_TOKEN}}` / `{{BEARER_TOKEN}}` across headers,
 * query values, and parsed JSON body strings, preserve vetted business headers (including fixed
 * upstream `Authorization` on dual-auth non-Hub calls), or auto-inject `Authorization: Bearer`.
 */
export function prepareAuthenticatedRequest(input: PrepareAuthRequestInput): PreparedAuthRequest {
  const method = input.method.toUpperCase()
  const maxRequestBytes = input.maxRequestBytes ?? MAX_AUTH_REQUEST_BYTES
  const placeholders = input.placeholders ?? DEFAULT_AUTH_PLACEHOLDERS
  if (/[\r\n]/u.test(input.token)) {
    throw new AuthInjectionError('upstream-unreachable', 'Authentication token contains invalid control characters.', 500)
  }

  const usedLocations = new Set<SkillAuthInjectMode>()
  const usedForms = new Set<SkillAuthTokenForm>()
  let anyReplaced = false
  let authHeaderSubstituted = false
  let inboundPassthroughAuth: string | undefined
  let passthroughAuthorization = false
  let strippedInboundAuthorization = false

  // 1. Headers
  const headers = new Headers()
  let observedContentType = input.contentType
  for (const [name, value] of normalizedHeadersEntries(input.headers)) {
    if (STRIPPED_REQUEST_HEADERS.has(name)) continue
    if (name === 'content-type' && !observedContentType) observedContentType = value
    if (name === 'authorization') {
      if (hasPlaceholder(value, placeholders)) {
        const substituted = substituteInString(value, 'header', placeholders, input.token, usedLocations, usedForms)
        if (substituted.replaced) {
          anyReplaced = true
          authHeaderSubstituted = true
          headers.set(name, substituted.value)
        }
        continue
      }
      // Security redlines for non-placeholder inbound Authorization.
      if (/[\r\n]/u.test(value)) {
        throw new AuthInjectionError('invalid-authorization-header', 'Inbound Authorization header contains invalid control characters.')
      }
      if (input.relayKey && input.relayKey.length > 0 && value.includes(input.relayKey)) {
        throw new AuthInjectionError(
          'lease-key-leak-blocked',
          'Inbound Authorization header must not contain the TP Cowork relay key ($DSH_TPCOWORK_API_KEY).',
        )
      }
      if (input.token.length >= 4 && value.includes(input.token)) {
        throw new AuthInjectionError(
          'invalid-authorization-header',
          'Inbound Authorization header must not contain a raw TP Cowork login token; use {{RAW_TOKEN}} or {{BEARER_TOKEN}} instead.',
        )
      }
      if (input.isHubTarget) {
        strippedInboundAuthorization = true
        continue
      }
      if (value.trim().length > 0) {
        inboundPassthroughAuth = value
      } else {
        strippedInboundAuthorization = true
      }
      continue
    }
    const substituted = substituteInString(value, 'header', placeholders, input.token, usedLocations, usedForms)
    if (substituted.replaced) anyReplaced = true
    headers.set(name, substituted.value)
  }

  // 2. Query parameters
  const parsedUrl = new URL(input.url)
  const rawParams = [...parsedUrl.searchParams.entries()]
  if (rawParams.length > 0) {
    let queryMutated = false
    const updatedParams: Array<[string, string]> = []
    for (const [paramKey, paramValue] of rawParams) {
      if (hasPlaceholder(paramKey, placeholders)) {
        throw new AuthInjectionError('invalid-placeholder-location', 'Auth placeholders are not allowed inside URL query parameter names.')
      }
      const substituted = substituteInString(paramValue, 'query', placeholders, input.token, usedLocations, usedForms)
      if (substituted.replaced) {
        anyReplaced = true
        queryMutated = true
      }
      updatedParams.push([paramKey, substituted.value])
    }
    if (queryMutated) {
      parsedUrl.search = ''
      for (const [paramKey, paramValue] of updatedParams) {
        parsedUrl.searchParams.append(paramKey, paramValue)
      }
    }
  }

  // 3. Body (parsed JSON recursive substitution only; never raw regex replacement on unparsed JSON)
  let finalBody = toBodyBytes(input.body, method, maxRequestBytes)
  if (finalBody && finalBody.byteLength > 0) {
    const bodyText = Buffer.from(finalBody).toString('utf8')
    if (hasPlaceholder(bodyText, placeholders)) {
      const contentType = observedContentType ?? headers.get('content-type') ?? ''
      if (!isJsonContentType(contentType)) {
        throw new AuthInjectionError('invalid-json-body', 'Auth placeholders in request body require an application/json content type.')
      }
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(bodyText)
      } catch {
        throw new AuthInjectionError('invalid-json-body', 'Request body contains auth placeholders but is not valid JSON.')
      }
      const replacedJson = substituteJsonNode(
        parsedJson,
        placeholders,
        input.token,
        usedLocations,
        usedForms,
        () => { anyReplaced = true },
      )
      const encoded = Buffer.from(JSON.stringify(replacedJson), 'utf8')
      if (encoded.byteLength > maxRequestBytes) {
        throw new AuthInjectionError('body-too-large', `Request body exceeds the ${String(maxRequestBytes)} byte limit after token substitution.`)
      }
      finalBody = encoded
    }
  }

  // 4. Unified Authorization finalization
  if (anyReplaced) {
    if (inboundPassthroughAuth !== undefined && !authHeaderSubstituted && !input.isHubTarget) {
      headers.set('authorization', inboundPassthroughAuth)
      passthroughAuthorization = true
    } else if (inboundPassthroughAuth !== undefined) {
      strippedInboundAuthorization = true
    }
  } else if (inboundPassthroughAuth !== undefined) {
    // Reject non-placeholder Authorization when no placeholder was found anywhere: never silently
    // clobber caller's business Authorization and never turn the relay into an open passthrough proxy.
    throw new AuthInjectionError(
      'invalid-authorization-header',
      '未检测到 {{RAW_TOKEN}} 或 {{BEARER_TOKEN}} 占位符，但请求携带了自定义 Authorization 头。若需自动注入员工 Token，请移除 Authorization 头；若为双层鉴权，请在 Query、JSON Body 或自定义请求头中放入占位符。',
    )
  } else {
    headers.set('authorization', `Bearer ${input.token}`)
    usedLocations.add('header')
    usedForms.add('bearer')
  }

  let requestId = sanitizeTraceId(headers.get('x-request-id'), [input.token])
  if (input.isHubTarget && !requestId) {
    requestId = resolveClientRequestId()
    headers.set(REQUEST_ID_HEADER, requestId)
  }

  return {
    url: parsedUrl.href,
    method,
    headers,
    ...(finalBody !== undefined ? { body: finalBody } : {}),
    injectModes: [...usedLocations],
    tokenForms: [...usedForms],
    passthroughAuthorization,
    strippedInboundAuthorization,
    ...(requestId !== undefined ? { requestId } : {}),
  }
}

/** Collect token encodings to scrub from upstream responses and error messages. */
function tokenNeedles(token: string): string[] {
  if (!token || token.length < 4) return []
  const encoded = encodeURIComponent(token)
  const jsonEscaped = JSON.stringify(token).slice(1, -1)
  return [...new Set([token, encoded, jsonEscaped].filter(item => item.length >= 4))].sort((a, b) => b.length - a.length)
}

/** Replace any raw, URL-encoded, or JSON-escaped occurrence of `token` with `[REDACTED]`. */
export function redactTokenFromText(text: string, token: string): { text: string; redacted: boolean } {
  if (!text) return { text, redacted: false }
  const needles = tokenNeedles(token)
  if (!needles.length) return { text, redacted: false }
  let current = text
  let redacted = false
  for (const needle of needles) {
    if (current.includes(needle)) {
      current = current.split(needle).join('[REDACTED]')
      redacted = true
    }
  }
  return { text: current, redacted }
}

/**
 * Redact echoed tokens from a response byte buffer without corrupting binary payloads
 * that do not contain the token bytes.
 */
export function redactTokenFromBuffer(bytes: Buffer, token: string): { bytes: Buffer; redacted: boolean } {
  const needles = tokenNeedles(token)
  if (!needles.length || bytes.byteLength === 0) return { bytes, redacted: false }
  const containsAny = needles.some(needle => bytes.includes(Buffer.from(needle, 'utf8')))
  if (!containsAny) return { bytes, redacted: false }
  const { text, redacted } = redactTokenFromText(bytes.toString('utf8'), token)
  return { bytes: Buffer.from(text, 'utf8'), redacted }
}

/** Execute an authenticated outbound request with `redirect: 'manual'`, bounded response read, and token redaction. */
export async function executeAuthenticatedRequest(input: ExecuteAuthRequestInput): Promise<ExecutedAuthResponse> {
  const prepared = prepareAuthenticatedRequest(input)
  const maxResponseBytes = input.maxResponseBytes ?? DEFAULT_MAX_AUTH_RESPONSE_BYTES
  const fetchFn = input.fetchImpl ?? fetch
  const timeout = AbortSignal.timeout(input.timeoutMs)
  const activeSignal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout

  let upstream: Response
  try {
    upstream = await fetchFn(prepared.url, {
      method: prepared.method,
      headers: prepared.headers,
      ...(prepared.body && prepared.body.byteLength > 0 ? { body: new Uint8Array(prepared.body) } : {}),
      redirect: 'manual',
      signal: activeSignal,
    })
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    const { text: cleanMsg } = redactTokenFromText(rawMsg, input.token)
    throw new AuthInjectionError(
      'upstream-unreachable',
      timeout.aborted && !input.signal?.aborted
        ? `Upstream request timed out after ${String(input.timeoutMs)}ms.`
        : `Upstream request failed: ${cleanMsg}`,
    )
  }

  const reader = upstream.body?.getReader()
  let rawBytes: Buffer
  if (!reader) {
    rawBytes = Buffer.alloc(0)
  } else {
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxResponseBytes) {
          throw new AuthInjectionError('response-too-large', `Upstream response exceeded the ${String(maxResponseBytes)} byte limit.`)
        }
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    rawBytes = Buffer.concat(chunks)
  }

  const headers: Record<string, string> = {}
  let headerRedacted = false
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) return
    const scrubbed = redactTokenFromText(value, input.token)
    if (scrubbed.redacted) headerRedacted = true
    headers[lower] = scrubbed.text
  })

  const resolvedReqId = prepared.requestId
    ? resolveResponseRequestId(upstream, prepared.requestId, [input.token]).effectiveReqId
    : (sanitizeTraceId(upstream.headers.get('x-request-id'), [input.token])
      ?? sanitizeTraceId(upstream.headers.get('x-trace-id'), [input.token]))

  const bodyRedacted = redactTokenFromBuffer(rawBytes, input.token)
  return {
    status: upstream.status,
    ok: upstream.ok,
    headers,
    rawBytes: bodyRedacted.bytes,
    contentType: upstream.headers.get('content-type') ?? '',
    injectModes: prepared.injectModes,
    tokenForms: prepared.tokenForms,
    redacted: headerRedacted || bodyRedacted.redacted,
    passthroughAuthorization: prepared.passthroughAuthorization,
    strippedInboundAuthorization: prepared.strippedInboundAuthorization,
    ...(resolvedReqId !== undefined ? { requestId: resolvedReqId } : {}),
  }
}
