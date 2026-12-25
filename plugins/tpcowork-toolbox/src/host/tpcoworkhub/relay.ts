/**
 * Signed-in API relay for skills (universal allowlisted `ANY /forward` + legacy `/<api>/<path>`).
 *
 * - Universal `ANY /forward` validates the process-scoped `X-TPCowork-Key` via `timingSafeEqual`
 *   and routes through Host's enterprise allowlist + placeholder injection layer (`{{RAW_TOKEN}}` /
 *   `{{BEARER_TOKEN}}`, `redirect: 'manual'`, and response token redaction).
 * - Legacy `/<api>/<path>` routes map `<api>` to a configured static API or `hub` and inject
 *   `Authorization: Bearer <token>`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { hubApiUrl } from './hub-url.ts'
import { REQUEST_ID_HEADER, resolveClientRequestId, resolveResponseRequestId, sanitizeTraceId } from './request-trace.ts'
import {
  AuthInjectionError,
  DEFAULT_AUTH_PLACEHOLDERS,
  executeAuthenticatedRequest,
  MAX_AUTH_REQUEST_BYTES,
  redactTokenFromBuffer,
  type ExecutedAuthResponse,
} from './auth-injector.ts'
import { matchAllowedTarget, ruleFromStaticBase, type SkillAuthTargetRule } from './skill-auth-policy.ts'

/** Header carrying the process-scoped relay key; always stripped before forwarding. */
export const RELAY_KEY_HEADER = 'x-tpcowork-key'
/** Set on responses the relay writes itself, so a script can tell them from the upstream API's own. */
export const RELAY_ERROR_HEADER = 'x-tpcowork-relay-error'
/** Header carrying the full target URL for `ANY /forward`. */
export const RELAY_TARGET_URL_HEADER = 'x-tpcowork-target-url'
/** The Hub itself is always available under this alias, e.g. `/hub/tpcoworkapi/convex/query`. */
export const HUB_API = 'hub'
/** Universal allowlisted forwarding path. */
export const FORWARD_PATH = '/forward'

export type RelayErrorCode =
  | 'bad-key'
  | 'unknown-api'
  | 'bad-path'
  | 'bad-url'
  | 'http-not-allowed'
  | 'target-not-allowed'
  | 'invalid-json-body'
  | 'invalid-placeholder-location'
  | 'invalid-authorization-header'
  | 'lease-key-leak-blocked'
  | 'login-required'
  | 'login-expired'
  | 'not-configured'
  | 'too-large'
  | 'upstream-unreachable'

const MESSAGES: Record<RelayErrorCode, string> = {
  'bad-key': 'TP Cowork relay key is missing or wrong; use $DSH_TPCOWORK_API_KEY.',
  'unknown-api': 'This API is not in the TP Cowork allowlist (toolbox config tpcoworkhub.apis).',
  'bad-path': 'The request path leaves the API\'s base address.',
  'bad-url': 'X-TPCowork-Target-Url is missing or not a valid HTTP(S) URL.',
  'http-not-allowed': 'Plain HTTP is only allowed for loopback, private intranet IPs, or the configured HTTP test Hub.',
  'target-not-allowed': 'Target URL is not in the enterprise Skill Auth allowlist.',
  'invalid-json-body': 'Request body contains auth placeholders but is not valid JSON.',
  'invalid-placeholder-location': 'Auth placeholders are not allowed inside URL query parameter names.',
  'invalid-authorization-header': 'Inbound Authorization header is invalid or conflicts with placeholder-free auto injection.',
  'lease-key-leak-blocked': 'Inbound Authorization header must not contain the TP Cowork relay key ($DSH_TPCOWORK_API_KEY).',
  'login-required': '请先在 TP Cowork 中点击「连接使用」登录。',
  'login-expired': 'TP Cowork 登录已过期，请重新「连接使用」。',
  'not-configured': 'TP Cowork Hub is not configured.',
  'too-large': 'The request or response is larger than the relay allows.',
  'upstream-unreachable': 'The API could not be reached or timed out.',
}

const STATUS: Record<RelayErrorCode, number> = {
  'bad-key': 403,
  'unknown-api': 404,
  'bad-path': 400,
  'bad-url': 400,
  'http-not-allowed': 403,
  'target-not-allowed': 403,
  'invalid-json-body': 400,
  'invalid-placeholder-location': 400,
  'invalid-authorization-header': 400,
  'lease-key-leak-blocked': 400,
  'login-required': 401,
  'login-expired': 401,
  'not-configured': 503,
  'too-large': 413,
  'upstream-unreachable': 502,
}

/** Thrown by `token()` when the user cannot be authenticated. */
export class RelayAuthError extends Error {
  constructor(readonly code: 'login-required' | 'login-expired' | 'not-configured') { super(code) }
}

/** Structured allowlist/injection error mapped directly to relay HTTP status and `X-TPCowork-Relay-Error`. */
export class RelayForwardError extends Error {
  constructor(readonly code: RelayErrorCode, message?: string) {
    super(message ?? MESSAGES[code])
    this.name = 'RelayForwardError'
  }
}

export interface RelayForwardRequest {
  relayKey: string
  method: string
  targetUrl: string
  headers: IncomingMessage['headers']
  body?: Buffer
  signal?: AbortSignal
}

export interface RelayHandle {
  readonly url: string
  readonly key: string
  close(): Promise<void>
}

/** Hop-by-hop and identity headers are never passed through in either direction on legacy `/<api>/<path>`. */
const DROPPED = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'authorization', 'cookie',
  RELAY_KEY_HEADER, RELAY_TARGET_URL_HEADER, 'x-tpcowork-auth-mode',
])
/** fetch decodes compressed bodies, so the API's encoding and length no longer describe what the relay sends. */
const DROPPED_RESPONSE = new Set([...DROPPED, 'content-encoding', 'set-cookie'])

export type RelayLogCallback = (
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  msg: string,
  data?: Record<string, unknown>,
  error?: unknown,
) => void

export interface RelayOptions {
  /** API name → base URL; `hub` is added by the caller from the Hub endpoint. */
  apis(): ReadonlyMap<string, string>
  /** The signed-in user's token, or a {@link RelayAuthError}. */
  token(): Promise<string>
  /** The Hub said 401 for this token: the login is no longer valid. */
  unauthorized(api: string, token: string): Promise<void> | void
  /** Optional unified allowlist + token-injection handler for `ANY /forward`. */
  forward?: (request: RelayForwardRequest) => Promise<ExecutedAuthResponse>
  timeoutMs: number
  maxBytes: number
  /** Optional structured diagnostic log callback. */
  log?: RelayLogCallback
}

/** Validate configured API base URLs: plain HTTP(S) with no credentials, query or fragment. */
export function apiBase(url: string): string {
  const parsed = new URL(url)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`relay API base must be an HTTP(S) URL without credentials, query or fragment: ${url}`)
  }
  return parsed.href.replace(/\/+$/u, '')
}

/** Where `/<api>/<rest>?<query>` goes, or why it may not. */
export function relayTarget(rawUrl: string, apis: ReadonlyMap<string, string>): { api: string; url: string } | RelayErrorCode {
  const url = new URL(rawUrl, 'http://relay.invalid')
  const [, encodedApi = '', ...rest] = url.pathname.split('/')
  const api = decodeURIComponent(encodedApi)
  const base = apis.get(api)
  if (!api || base === undefined) return 'unknown-api'
  const target = new URL(`${base}/${rest.join('/')}${url.search}`)
  // Dot segments are resolved by URL; the result must stay under the API's own base path and origin.
  if (target.origin !== new URL(base).origin || !(target.href === base || target.href.startsWith(base + '/') || target.href.startsWith(base + '?'))) return 'bad-path'
  return { api, url: api === HUB_API ? hubApiUrl(target.href) : target.href }
}

function fail(response: ServerResponse, code: RelayErrorCode, customMessage?: string): void {
  if (response.headersSent) { response.destroy(); return }
  response.writeHead(STATUS[code], { 'content-type': 'application/json; charset=utf-8', [RELAY_ERROR_HEADER]: code })
  response.end(JSON.stringify({ error: `tpcowork-${code}`, message: customMessage ?? MESSAGES[code] }))
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | 'too-large'> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += (chunk as Buffer).length
    if (size > maxBytes) return 'too-large'
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

function mapForwardError(error: unknown): { code: RelayErrorCode; message?: string } {
  if (error instanceof RelayForwardError) return { code: error.code, message: error.message }
  if (error instanceof RelayAuthError) return { code: error.code }
  if (error instanceof AuthInjectionError) {
    if (error.code === 'body-too-large' || error.code === 'response-too-large') {
      return { code: 'too-large', message: error.message }
    }
    return { code: error.code, message: error.message }
  }
  return { code: 'upstream-unreachable' }
}

/**
 * Start the relay on this machine's loopback address.
 * @returns its base URL, process-scoped relay key, and `close()`.
 */
export async function startRelay(options: RelayOptions): Promise<RelayHandle> {
  const key = randomBytes(32).toString('hex')
  const keyBuffer = Buffer.from(key)

  const isAuthorizedKey = (headerValue: string | string[] | undefined): boolean => {
    const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue
    if (!raw) return false
    const given = Buffer.from(raw)
    return given.length === keyBuffer.length && timingSafeEqual(given, keyBuffer)
  }

  /** Default standalone `/forward` behavior when `options.forward` is omitted (e.g. direct unit tests). */
  async function defaultForward(req: RelayForwardRequest): Promise<ExecutedAuthResponse> {
    const token = await options.token()
    const apis = options.apis()
    const rules: SkillAuthTargetRule[] = []
    for (const [name, base] of apis) {
      const rule = ruleFromStaticBase(`static:${name}`, name, base)
      if (rule) rules.push(rule)
    }
    const hubBase = apis.get(HUB_API)
    const matched = matchAllowedTarget(req.targetUrl, rules, hubBase ? { activeHubEndpoint: hubBase } : {})
    if (!matched.allowed) throw new RelayForwardError(matched.code, matched.reason)
    const executed = await executeAuthenticatedRequest({
      url: matched.normalizedUrl,
      method: req.method,
      headers: req.headers,
      body: req.body,
      token,
      placeholders: DEFAULT_AUTH_PLACEHOLDERS,
      isHubTarget: matched.isHubTarget,
      relayKey: req.relayKey,
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxBytes,
    })
    if (executed.status === 401 && matched.isHubTarget) await options.unauthorized(HUB_API, token)
    return executed
  }

  const server: Server = createServer((request, response) => { void handle(request, response) })

  async function handleForward(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    startedAt: number,
  ): Promise<void> {
    const rawTarget = request.headers[RELAY_TARGET_URL_HEADER]
    const targetUrl = (Array.isArray(rawTarget) ? rawTarget[0] : rawTarget)?.trim() ?? ''
    if (!targetUrl) {
      fail(response, 'bad-url')
      return
    }
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(request, Math.min(options.maxBytes, MAX_AUTH_REQUEST_BYTES))
    if (body === 'too-large') {
      fail(response, 'too-large')
      return
    }
    const disconnectController = new AbortController()
    const onDisconnect = () => {
      if (!response.writableEnded) disconnectController.abort()
    }
    response.once('close', onDisconnect)
    try {
      const forwardFn = options.forward ?? defaultForward
      const executed = await forwardFn({
        relayKey: key,
        method,
        targetUrl,
        headers: request.headers,
        ...(body !== undefined ? { body } : {}),
        signal: disconnectController.signal,
      })
      if (executed.status >= 400) {
        options.log?.(
          'warn',
          'skillhub.relay.forward_upstream_error',
          `Skill API relay /forward upstream returned HTTP ${String(executed.status)}${executed.requestId ? ` requestId=${executed.requestId}` : ''}`,
          {
            method,
            upstreamStatus: executed.status,
            durationMs: Date.now() - startedAt,
            ...(executed.requestId ? { requestId: executed.requestId } : {}),
          },
        )
      }
      if (!response.writableEnded && !response.destroyed) {
        response.writeHead(executed.status, executed.headers)
        response.end(executed.rawBytes)
      }
    } catch (error) {
      if (!response.writableEnded && !response.destroyed) {
        const mapped = mapForwardError(error)
        options.log?.('warn', 'skillhub.relay.forward_failed', `Skill API relay /forward failed: ${mapped.code}.`, {
          code: mapped.code, method, durationMs: Date.now() - startedAt,
        }, error)
        fail(response, mapped.code, mapped.message)
      }
    } finally {
      response.off('close', onDisconnect)
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = Date.now()
    const method = request.method ?? 'GET'
    const safePath = (request.url ?? '/').split('?')[0] ?? '/'
    const failAndLog = (code: RelayErrorCode, extra: { api?: string; upstreamStatus?: number; error?: unknown } = {}): void => {
      options.log?.('warn', 'skillhub.relay.failed', `Skill API relay failed: ${code}.`, {
        code, method, path: safePath, durationMs: Date.now() - startedAt,
        ...(extra.api ? { api: extra.api } : {}),
        ...(extra.upstreamStatus !== undefined ? { upstreamStatus: extra.upstreamStatus } : {}),
      }, extra.error)
      fail(response, code)
    }
    try {
      if (!isAuthorizedKey(request.headers[RELAY_KEY_HEADER])) { failAndLog('bad-key'); return }

      if (safePath === FORWARD_PATH || safePath === `${FORWARD_PATH}/`) {
        await handleForward(request, response, method, startedAt)
        return
      }

      // Legacy `/<api>/<path>` route: preserved for backward compatibility (`whoami.py` & static `apis`).
      let target = relayTarget(request.url ?? '/', options.apis())
      if (typeof target === 'string') { failAndLog(target); return }
      let token: string
      try { token = await options.token() }
      catch (error) { failAndLog(error instanceof RelayAuthError ? error.code : 'login-required', { api: target.api, error }); return }
      if (target.api === HUB_API) {
        const refreshed = relayTarget(request.url ?? '/', options.apis())
        if (typeof refreshed === 'string') { failAndLog(refreshed, { api: target.api }); return }
        target = refreshed
      }
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(request, options.maxBytes)
      if (body === 'too-large') { failAndLog('too-large', { api: target.api }); return }
      const headers = new Headers()
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || DROPPED.has(name)) continue
        headers.set(name, Array.isArray(value) ? value.join(', ') : value)
      }
      headers.set('authorization', `Bearer ${token}`)
      let reqId = sanitizeTraceId(headers.get('x-request-id'), [token])
      if (target.api === HUB_API && !reqId) {
        reqId = resolveClientRequestId()
        headers.set(REQUEST_ID_HEADER, reqId)
      }
      let upstream: Response
      try {
        // Redirects are returned to the script, never followed with the user's login attached.
        upstream = await fetch(target.url, { method, headers, ...(body?.length ? { body: new Uint8Array(body) } : {}), redirect: 'manual', signal: AbortSignal.timeout(options.timeoutMs) })
      } catch (error) { failAndLog('upstream-unreachable', { api: target.api, error }); return }
      const effectiveReqId = reqId
        ? resolveResponseRequestId(upstream, reqId, [token]).effectiveReqId
        : (sanitizeTraceId(upstream.headers.get('x-request-id'), [token])
          ?? sanitizeTraceId(upstream.headers.get('x-trace-id'), [token]))
      if (upstream.status === 401 && target.api === HUB_API) await options.unauthorized(target.api, token)
      const rawPayload = Buffer.from(await upstream.arrayBuffer())
      if (rawPayload.length > options.maxBytes) { failAndLog('too-large', { api: target.api, upstreamStatus: upstream.status }); return }
      const { bytes: payload } = redactTokenFromBuffer(rawPayload, token)
      if (upstream.status >= 400) {
        options.log?.(
          'warn',
          'skillhub.relay.upstream_error',
          `Skill API relay upstream returned HTTP ${String(upstream.status)}${effectiveReqId ? ` requestId=${effectiveReqId}` : ''}`,
          {
            api: target.api,
            method,
            path: safePath,
            upstreamStatus: upstream.status,
            durationMs: Date.now() - startedAt,
            ...(effectiveReqId ? { requestId: effectiveReqId } : {}),
          },
        )
      }
      const out: Record<string, string> = {}
      upstream.headers.forEach((value, name) => { if (!DROPPED_RESPONSE.has(name)) out[name] = value })
      response.writeHead(upstream.status, out)
      response.end(payload)
    } catch (error) {
      failAndLog('upstream-unreachable', { error })
    }
  }

  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()) })
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${String(port)}`,
    key,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
