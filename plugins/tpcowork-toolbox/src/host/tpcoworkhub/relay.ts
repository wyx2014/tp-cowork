/**
 * Signed-in API relay for skills (Relay v1 alias routes + Relay v2 universal `/forward`).
 *
 * - Legacy `/<api>/<path>` routes map `<api>` to a configured static API or `hub` and inject
 *   `Authorization: Bearer <token>`.
 * - Universal `ANY /forward` accepts `X-TPCowork-Target-Url` (+ optional `X-TPCowork-Auth-Mode`),
 *   verifies an execution-scoped `RelayLease` via `timingSafeEqual`, and routes through the unified
 *   `SkillAuthGatekeeper` (enterprise allowlist, active-skill trust & consent modal, Header/Query/JSON-Body
 *   placeholder substitution, `redirect: 'manual'`, and response token redaction).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { hubApiUrl } from './hub-url.ts'
import {
  AuthInjectionError,
  executeAuthenticatedRequest,
  MAX_AUTH_REQUEST_BYTES,
  redactTokenFromBuffer,
  type AuthPlaceholders,
  type ExecutedAuthResponse,
} from './auth-injector.ts'
import { matchAllowedTarget, ruleFromStaticBase, type SkillAuthTargetRule } from './skill-auth-policy.ts'

/** Header carrying the per-execution (or fallback) relay key; always stripped before forwarding. */
export const RELAY_KEY_HEADER = 'x-tpcowork-key'
/** Set on responses the relay writes itself, so a script can tell them from the upstream API's own. */
export const RELAY_ERROR_HEADER = 'x-tpcowork-relay-error'
/** Header carrying the full target URL for Relay v2 `ANY /forward`. */
export const RELAY_TARGET_URL_HEADER = 'x-tpcowork-target-url'
/** Optional header selecting Relay v2 auth mode: `auto` (default) or `placeholder-only`. */
export const RELAY_AUTH_MODE_HEADER = 'x-tpcowork-auth-mode'
/** The Hub itself is always available under this alias, e.g. `/hub/tpcoworkapi/convex/query`. */
export const HUB_API = 'hub'
/** Universal allowlisted forwarding path introduced in Relay v2. */
export const FORWARD_PATH = '/forward'

export type RelayErrorCode =
  | 'bad-key'
  | 'unknown-api'
  | 'bad-path'
  | 'bad-url'
  | 'bad-auth-mode'
  | 'http-not-allowed'
  | 'target-not-allowed'
  | 'declared-target-mismatch'
  | 'consent-denied'
  | 'consent-timeout'
  | 'consent-no-client'
  | 'inject-mode-denied'
  | 'token-form-denied'
  | 'invalid-json-body'
  | 'invalid-authorization-header'
  | 'lease-key-leak-blocked'
  | 'placeholder-required'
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
  'bad-auth-mode': 'X-TPCowork-Auth-Mode must be "auto" or "placeholder-only".',
  'http-not-allowed': 'Plain HTTP is only allowed for loopback, private intranet IPs, or the configured HTTP test Hub.',
  'target-not-allowed': 'Target URL is not in the enterprise Skill Auth allowlist.',
  'declared-target-mismatch': 'Target URL is outside the active skill\'s declared metadata.auth.targets scope.',
  'consent-denied': 'User denied login token access for this skill.',
  'consent-timeout': 'Timed out waiting for user authorization.',
  'consent-no-client': 'No interactive TP Cowork window is connected to confirm authorization.',
  'inject-mode-denied': 'The requested token injection location (header/query/jsonBody) is not allowed for this target.',
  'token-form-denied': 'The requested token form (bearer/raw) is not allowed for this target.',
  'invalid-json-body': 'Request body contains auth placeholders but is not valid JSON.',
  'invalid-authorization-header': 'Inbound Authorization header is invalid or contains forbidden credential material.',
  'lease-key-leak-blocked': 'Inbound Authorization header must not contain the TP Cowork relay key ($DSH_TPCOWORK_API_KEY).',
  'placeholder-required': 'No auth placeholder was found while X-TPCowork-Auth-Mode is placeholder-only.',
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
  'bad-auth-mode': 400,
  'http-not-allowed': 403,
  'target-not-allowed': 403,
  'declared-target-mismatch': 403,
  'consent-denied': 403,
  'consent-timeout': 403,
  'consent-no-client': 403,
  'inject-mode-denied': 403,
  'token-form-denied': 403,
  'invalid-json-body': 400,
  'invalid-authorization-header': 400,
  'lease-key-leak-blocked': 400,
  'placeholder-required': 400,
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

/** Structured gatekeeper denial/error mapped directly to relay HTTP status and `X-TPCowork-Relay-Error`. */
export class RelayForwardError extends Error {
  constructor(readonly code: RelayErrorCode, message?: string) {
    super(message ?? MESSAGES[code])
    this.name = 'RelayForwardError'
  }
}

export interface RelayLease {
  readonly key: string
  readonly tokenPlaceholder: string
  readonly bearerPlaceholder: string
  readonly sessionId?: string
  readonly agentId?: string
  readonly callId?: string
  readonly isFallback?: boolean
}

interface StoredLease extends RelayLease {
  readonly keyBuffer: Buffer
  expiresAt?: number
}

export interface RelayForwardRequest {
  lease: RelayLease
  relayLeaseKey: string
  method: string
  targetUrl: string
  authMode: 'auto' | 'placeholder-only'
  headers: IncomingMessage['headers']
  body?: Buffer
  placeholders: AuthPlaceholders
  signal?: AbortSignal
}

export interface RelayHandle {
  readonly url: string
  readonly key: string
  readonly tokenPlaceholder: string
  readonly bearerPlaceholder: string
  mintLease(meta?: { sessionId?: string; agentId?: string; callId?: string; ttlMs?: number }): RelayLease
  extendLease(key: string, ttlMs: number): void
  revokeLease(key: string): void
  revokeAgentLeases(agentId: string): void
  revokeAllLeases(): void
  close(): Promise<void>
}

/** Hop-by-hop and identity headers are never passed through in either direction. */
const DROPPED = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'authorization', 'cookie',
  RELAY_KEY_HEADER, RELAY_TARGET_URL_HEADER, RELAY_AUTH_MODE_HEADER,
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
  /** Optional unified SkillAuthGatekeeper handler for Relay v2 `ANY /forward`. */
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

function makePlaceholders(): AuthPlaceholders {
  return {
    raw: `__TPCOWORK_TOKEN_${randomBytes(12).toString('hex')}__`,
    bearer: `__TPCOWORK_BEARER_${randomBytes(12).toString('hex')}__`,
  }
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
 * @returns its base URL, fallback key/placeholders, lease controls, and `close()`.
 */
export async function startRelay(options: RelayOptions): Promise<RelayHandle> {
  const fallbackKey = randomBytes(32).toString('hex')
  const fallbackPlaceholders = makePlaceholders()
  const fallbackLease: StoredLease = {
    key: fallbackKey,
    keyBuffer: Buffer.from(fallbackKey),
    tokenPlaceholder: fallbackPlaceholders.raw,
    bearerPlaceholder: fallbackPlaceholders.bearer,
    isFallback: true,
  }
  const activeLeases = new Map<string, StoredLease>()

  const authenticateLease = (headerValue: string | string[] | undefined): RelayLease | undefined => {
    const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue
    if (!raw) return undefined
    const given = Buffer.from(raw)
    const now = Date.now()
    let matched: RelayLease | undefined
    for (const [leaseKey, lease] of activeLeases) {
      if (lease.expiresAt !== undefined && lease.expiresAt <= now) {
        activeLeases.delete(leaseKey)
        continue
      }
      if (given.length === lease.keyBuffer.length && timingSafeEqual(given, lease.keyBuffer)) {
        matched = lease
      }
    }
    if (matched) return matched
    if (given.length === fallbackLease.keyBuffer.length && timingSafeEqual(given, fallbackLease.keyBuffer)) {
      return fallbackLease
    }
    return undefined
  }

  /** Default standalone `/forward` behavior when `options.forward` is omitted (e.g. direct unit tests). */
  async function defaultForward(req: RelayForwardRequest): Promise<ExecutedAuthResponse> {
    const token = await options.token()
    const apis = options.apis()
    const rules: SkillAuthTargetRule[] = []
    for (const [name, base] of apis) {
      const rule = ruleFromStaticBase(`static:${name}`, name, base)
      if (rule) rules.push({ ...rule, inject: ['header', 'query', 'jsonBody'], tokenForms: ['bearer', 'raw'] })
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
      placeholders: req.placeholders,
      mode: req.authMode,
      rule: matched.rule,
      isHubTarget: matched.isHubTarget,
      relayLeaseKey: req.relayLeaseKey,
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
    lease: RelayLease,
    method: string,
    startedAt: number,
  ): Promise<void> {
    const rawTarget = request.headers[RELAY_TARGET_URL_HEADER]
    const targetUrl = (Array.isArray(rawTarget) ? rawTarget[0] : rawTarget)?.trim() ?? ''
    if (!targetUrl) {
      fail(response, 'bad-url')
      return
    }
    const rawMode = request.headers[RELAY_AUTH_MODE_HEADER]
    const modeHeader = (Array.isArray(rawMode) ? rawMode[0] : rawMode)?.trim().toLowerCase() ?? 'auto'
    if (modeHeader !== 'auto' && modeHeader !== 'placeholder-only') {
      fail(response, 'bad-auth-mode')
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
        lease,
        relayLeaseKey: lease.key,
        method,
        targetUrl,
        authMode: modeHeader,
        headers: request.headers,
        ...(body !== undefined ? { body } : {}),
        placeholders: { raw: lease.tokenPlaceholder, bearer: lease.bearerPlaceholder },
        signal: disconnectController.signal,
      })
      if (executed.status >= 400) {
        options.log?.('warn', 'skillhub.relay.forward_upstream_error', `Skill API relay /forward upstream returned HTTP ${String(executed.status)}.`, {
          method, upstreamStatus: executed.status, durationMs: Date.now() - startedAt,
        })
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
      const lease = authenticateLease(request.headers[RELAY_KEY_HEADER])
      if (!lease) { failAndLog('bad-key'); return }

      if (safePath === FORWARD_PATH || safePath === `${FORWARD_PATH}/`) {
        await handleForward(request, response, lease, method, startedAt)
        return
      }

      // Legacy `/<api>/<path>` route: preserved for 100% backward compatibility.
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
      let upstream: Response
      try {
        // Redirects are returned to the script, never followed with the user's login attached.
        upstream = await fetch(target.url, { method, headers, ...(body?.length ? { body: new Uint8Array(body) } : {}), redirect: 'manual', signal: AbortSignal.timeout(options.timeoutMs) })
      } catch (error) { failAndLog('upstream-unreachable', { api: target.api, error }); return }
      if (upstream.status === 401 && target.api === HUB_API) await options.unauthorized(target.api, token)
      const rawPayload = Buffer.from(await upstream.arrayBuffer())
      if (rawPayload.length > options.maxBytes) { failAndLog('too-large', { api: target.api, upstreamStatus: upstream.status }); return }
      const { bytes: payload } = redactTokenFromBuffer(rawPayload, token)
      if (upstream.status >= 400) {
        options.log?.('warn', 'skillhub.relay.upstream_error', `Skill API relay upstream returned HTTP ${String(upstream.status)}.`, {
          api: target.api, method, path: safePath, upstreamStatus: upstream.status, durationMs: Date.now() - startedAt,
        })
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
    key: fallbackKey,
    tokenPlaceholder: fallbackPlaceholders.raw,
    bearerPlaceholder: fallbackPlaceholders.bearer,
    mintLease(meta = {}) {
      const leaseKey = randomBytes(32).toString('hex')
      const placeholders = makePlaceholders()
      const stored: StoredLease = {
        key: leaseKey,
        keyBuffer: Buffer.from(leaseKey),
        tokenPlaceholder: placeholders.raw,
        bearerPlaceholder: placeholders.bearer,
        ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
        ...(meta.agentId ? { agentId: meta.agentId } : {}),
        ...(meta.callId ? { callId: meta.callId } : {}),
        ...(meta.ttlMs !== undefined ? { expiresAt: Date.now() + meta.ttlMs } : {}),
      }
      activeLeases.set(leaseKey, stored)
      return stored
    },
    extendLease(leaseKey: string, ttlMs: number) {
      const stored = activeLeases.get(leaseKey)
      if (stored) stored.expiresAt = Date.now() + ttlMs
    },
    revokeLease(leaseKey: string) {
      activeLeases.delete(leaseKey)
    },
    revokeAgentLeases(agentId: string) {
      for (const [leaseKey, lease] of activeLeases) {
        if (lease.agentId === agentId || lease.sessionId === agentId) activeLeases.delete(leaseKey)
      }
    },
    revokeAllLeases() {
      activeLeases.clear()
    },
    close: () => {
      activeLeases.clear()
      return new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
    },
  }
}
