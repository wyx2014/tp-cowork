/**
 * Generic Host native tool `tp_auth_fetch` for zero-script Markdown skills calling allowlisted
 * internal enterprise APIs with the signed-in TP Cowork user's token.
 *
 * Uses fixed template placeholders (`{{RAW_TOKEN}}` and `{{BEARER_TOKEN}}`) and delegates
 * authentication, allowlist enforcement, active-skill trust/consent, placeholder substitution,
 * `redirect: 'manual'`, and response token redaction to the shared Host `SkillAuthGatekeeper`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { truncateText } from '../../../../tpcowork-diagnostics/src/mask-secrets.ts'
import type {} from '../../host.ts'
import { AuthInjectionError, MAX_AUTH_REQUEST_BYTES } from '../tpcoworkhub/auth-injector.ts'
import { RelayAuthError, RelayForwardError } from '../tpcoworkhub/relay.ts'

export const TP_AUTH_FETCH_TOOL_NAME = 'tp_auth_fetch'
export const TP_AUTH_FETCH_RAW_PLACEHOLDER = '{{RAW_TOKEN}}'
export const TP_AUTH_FETCH_BEARER_PLACEHOLDER = '{{BEARER_TOKEN}}'

const DEFAULT_TIMEOUT_MS = 30_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 120_000
const MAX_TOOL_RESPONSE_CHARS = 128 * 1024
const MAX_TOOL_RESPONSE_BYTES = 2 * 1024 * 1024

export interface AuthFetchArgs {
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | undefined
  headers?: Record<string, JsonValue> | undefined
  query?: Record<string, JsonValue> | undefined
  body?: JsonValue | undefined
  injectAuth?: 'auto' | 'header' | 'template' | undefined
  timeoutMs?: number | undefined
}

export interface AuthFetchResult {
  status: number
  ok: boolean
  headers: Record<string, string>
  body: JsonValue
  truncated?: boolean
}

function normalizeStringMap(raw: Record<string, JsonValue> | undefined, field: string): Record<string, string> {
  if (!raw) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      out[key] = value
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = String(value)
    } else {
      throw new Error(`tp_auth_fetch: "${field}.${key}" must be a string.`)
    }
  }
  return out
}

function mergeQueryParams(rawUrl: string, query: Record<string, string>): string {
  const entries = Object.entries(query)
  if (!entries.length) return rawUrl
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('tp_auth_fetch: invalid target URL.')
  }
  for (const [key, value] of entries) {
    parsed.searchParams.append(key, value)
  }
  return parsed.href
}

function isJsonMediaType(contentType: string): boolean {
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mediaType === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/u.test(mediaType)
}

function formatGatekeeperError(error: unknown): Error {
  if (error instanceof RelayAuthError) {
    if (error.code === 'login-expired') return new Error('TP Cowork 登录已过期，请点击左下角「连接使用」重新登录。')
    if (error.code === 'not-configured') return new Error('尚未配置 TP Cowork Hub 服务地址。')
    return new Error('请先在 TP Cowork 中点击左下角「连接使用」登录后重试。')
  }
  if (error instanceof RelayForwardError) {
    return new Error(`tp_auth_fetch blocked (${error.code}): ${error.message}`)
  }
  if (error instanceof AuthInjectionError) {
    return new Error(`tp_auth_fetch rejected (${error.code}): ${error.message}`)
  }
  if (error instanceof Error) return error
  return new Error('tp_auth_fetch request failed.')
}

export async function runAuthFetch(
  ctx: Context,
  args: AuthFetchArgs,
  exec: { agent?: import('@deepseek-ai/dsh-agent').Agent | undefined; signal: AbortSignal },
): Promise<AuthFetchResult> {
  const hub = ctx.get('toolboxTpcoworkHub')
  if (!hub || typeof hub.executeSkillAuthRequest !== 'function') {
    throw new Error('TP Cowork Hub service is not available in this profile.')
  }

  const method = (args.method ?? 'GET').toUpperCase()
  const headers = normalizeStringMap(args.headers, 'headers')
  const query = normalizeStringMap(args.query, 'query')
  const targetUrl = mergeQueryParams(args.url, query)
  const injectAuth = args.injectAuth ?? 'auto'
  const requestedTimeout = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
    ? Math.trunc(args.timeoutMs)
    : DEFAULT_TIMEOUT_MS
  const timeoutMs = Math.min(Math.max(requestedTimeout, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)

  let bodyBytes: string | undefined
  let contentType = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1]
  if (args.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    if (typeof args.body === 'string') {
      bodyBytes = args.body
    } else {
      bodyBytes = JSON.stringify(args.body)
      if (!contentType) {
        contentType = 'application/json'
        headers['content-type'] = contentType
      }
    }
    if (Buffer.byteLength(bodyBytes, 'utf8') > MAX_AUTH_REQUEST_BYTES) {
      throw new Error(`tp_auth_fetch: request body exceeds ${String(MAX_AUTH_REQUEST_BYTES)} bytes.`)
    }
  }

  try {
    const executed = await hub.executeSkillAuthRequest({
      url: targetUrl,
      method,
      headers,
      ...(bodyBytes !== undefined ? { body: bodyBytes } : {}),
      ...(contentType !== undefined ? { contentType } : {}),
      placeholders: {
        raw: TP_AUTH_FETCH_RAW_PLACEHOLDER,
        bearer: TP_AUTH_FETCH_BEARER_PLACEHOLDER,
      },
      mode: injectAuth,
      timeoutMs,
      maxResponseBytes: MAX_TOOL_RESPONSE_BYTES,
      signal: exec.signal,
      ...(exec.agent ? { agent: exec.agent, sessionId: String(exec.agent.id) } : {}),
      source: 'tp_auth_fetch',
    })

    const rawText = executed.rawBytes.toString('utf8')
    const truncated = rawText.length > MAX_TOOL_RESPONSE_CHARS
    const text = truncated ? truncateText(rawText, MAX_TOOL_RESPONSE_CHARS) : rawText
    let parsedBody: JsonValue = text
    if (!truncated && text.length > 0 && isJsonMediaType(executed.contentType)) {
      try {
        parsedBody = JSON.parse(text) as JsonValue
      } catch {
        parsedBody = text
      }
    }

    return {
      status: executed.status,
      ok: executed.ok,
      headers: executed.headers,
      body: parsedBody,
      ...(truncated ? { truncated: true } : {}),
    }
  } catch (error) {
    throw formatGatekeeperError(error)
  }
}

/** Register the generic `tp_auth_fetch` Host tool when not already owned. */
export function applyAuthFetchTool(ctx: Context): void {
  if (ctx.tools.get(TP_AUTH_FETCH_TOOL_NAME)) return
  ctx.tools.register(defineTool({
    name: TP_AUTH_FETCH_TOOL_NAME,
    description: 'Call an enterprise-allowlisted internal HTTP(S) API on behalf of the signed-in TP Cowork user without exposing plaintext tokens. Defaults to Authorization: Bearer injection (injectAuth="auto"), or substitutes {{BEARER_TOKEN}} / {{RAW_TOKEN}} placeholders in headers, query parameters, or JSON body fields. For dual-auth APIs (fixed upstream Authorization header + user token placeholder in JSON body/query/custom header), both injectAuth="template" and injectAuth="auto" preserve the fixed Authorization header on non-Hub targets.',
    parameters: {
      url: { type: 'string', required: true, description: 'Full target HTTP(S) URL matching the enterprise Skill Auth allowlist.' },
      method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'HTTP method (default GET).' },
      headers: { type: 'object', additionalProperties: true, description: 'Optional request headers; values may include {{BEARER_TOKEN}} or {{RAW_TOKEN}}. Non-placeholder Authorization headers are preserved on non-Hub targets when another location substitutes a user token placeholder under injectAuth="template" or "auto".' },
      query: { type: 'object', additionalProperties: true, description: 'Optional URL query parameters; values may include {{BEARER_TOKEN}} or {{RAW_TOKEN}}.' },
      body: { type: 'json', description: 'Optional request body (JSON object/array or string); JSON string values may include {{BEARER_TOKEN}} or {{RAW_TOKEN}}.' },
      injectAuth: { type: 'string', enum: ['auto', 'header', 'template'], description: 'Token injection mode: "auto" (substitute placeholders if present and preserve any vetted non-Hub fixed Authorization header; otherwise inject Authorization: Bearer), "header" (always inject Authorization: Bearer header), or "template" (substitute explicit placeholders only; preserves any vetted non-Hub fixed Authorization header when another placeholder is substituted).' },
      timeoutMs: { type: 'integer', description: 'Upstream HTTP request timeout in milliseconds (default 30000, max 120000); starts after any user consent confirmation.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'integer', required: true },
          ok: { type: 'boolean', required: true },
          headers: { type: 'object', additionalProperties: true, required: true },
          body: { type: 'json', required: true },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: args => (((args as { method?: string } | undefined)?.method ?? 'GET').toUpperCase() === 'GET'),
    execute: (args, exec) => runAuthFetch(ctx, args as AuthFetchArgs, exec),
  }))
}
