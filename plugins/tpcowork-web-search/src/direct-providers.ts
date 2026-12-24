/**
 * Direct Bocha and Baidu Qianfan web search adapters used by `@tpcowork/dsh-web-search`.
 * Credentials stay in memory per SkillHub config snapshot and are never logged or persisted.
 */
import type { WebSearchRequest, WebSearchResult, WebSearchSource } from '@deepseek-ai/dsh-web'

export const BOCHA_PROVIDER_ID = 'bocha' as const
export const QIANFAN_PROVIDER_ID = 'qianfan' as const
export const DEFAULT_HUB_SEARCH_MAX_RESULTS = 8
export const DEFAULT_PROVIDER_SEARCH_TIMEOUT_MS = 15_000
export const QIANFAN_MAX_QUERY_CODE_POINTS = 72
const MAX_PROVIDER_RESULTS = 50

export type DirectSearchProviderId = typeof BOCHA_PROVIDER_ID | typeof QIANFAN_PROVIDER_ID

export interface DirectSearchProviderConfig {
  readonly id: DirectSearchProviderId
  readonly baseUrl: string
  readonly apiKey: string
}

export interface HubWebSearchConfig {
  readonly enabled: boolean
  readonly primary?: DirectSearchProviderId
  readonly providers: readonly DirectSearchProviderConfig[]
}

export interface DirectSearchExecutionOptions {
  readonly timeoutMs: number
  readonly userAgent: string
}

/** Internal structured failure carrying only sanitized diagnostic metadata (never secrets or bodies). */
export class DirectProviderError extends Error {
  readonly reason: string
  readonly httpStatus: number | undefined
  readonly isRateLimited: boolean
  readonly isAuthError: boolean

  constructor(options: {
    readonly reason: string
    readonly httpStatus?: number
    readonly isRateLimited?: boolean
    readonly isAuthError?: boolean
  }) {
    super(options.reason)
    this.name = 'DirectProviderError'
    this.reason = options.reason
    this.httpStatus = options.httpStatus
    this.isRateLimited = options.isRateLimited ?? options.httpStatus === 429
    this.isAuthError = options.isAuthError ?? (options.httpStatus === 401 || options.httpStatus === 403)
  }
}

export function asNonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isDirectSearchProviderId(value: unknown): value is DirectSearchProviderId {
  return value === BOCHA_PROVIDER_ID || value === QIANFAN_PROVIDER_ID
}

/** Accept only plain HTTP(S) URLs without embedded credentials. */
export function isAllowedHttpUrl(value: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password
}

/** Safely truncate text by Unicode code points so UTF-16 surrogate pairs are never split. */
export function truncateByCodePoints(value: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return ''
  let count = 0
  let end = 0
  for (const ch of value) {
    if (count >= maxCodePoints) return value.slice(0, end)
    end += ch.length
    count++
  }
  return value
}

/**
 * Normalize a Bocha endpoint URL:
 * strip trailing slashes; append `/v1/web-search` only when path is empty, `/`, or `/v1`.
 * Explicit full paths and custom intranet reverse-proxy paths are preserved verbatim.
 */
export function normalizeBochaUrl(baseUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(baseUrl.trim())
  } catch {
    throw new DirectProviderError({ reason: 'invalid_url' })
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new DirectProviderError({ reason: 'invalid_url' })
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/u, '')
  if (trimmedPath === '' || trimmedPath === '/v1') {
    parsed.pathname = '/v1/web-search'
  } else {
    parsed.pathname = trimmedPath
  }
  return parsed.href
}

/**
 * Normalize a Baidu Qianfan endpoint URL:
 * strip trailing slashes; fill `/v2/ai_search/web_search` for empty/`/`,
 * append `/ai_search/web_search` for paths ending in `/v2`,
 * append `/web_search` for paths ending in `/v2/ai_search`,
 * and preserve explicit full paths or custom reverse-proxy paths verbatim.
 */
export function normalizeQianfanUrl(baseUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(baseUrl.trim())
  } catch {
    throw new DirectProviderError({ reason: 'invalid_url' })
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new DirectProviderError({ reason: 'invalid_url' })
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/u, '')
  if (trimmedPath === '') {
    parsed.pathname = '/v2/ai_search/web_search'
  } else if (trimmedPath.endsWith('/v2')) {
    parsed.pathname = `${trimmedPath}/ai_search/web_search`
  } else if (trimmedPath.endsWith('/v2/ai_search')) {
    parsed.pathname = `${trimmedPath}/web_search`
  } else {
    parsed.pathname = trimmedPath
  }
  return parsed.href
}

export function normalizeDirectProviderUrl(id: DirectSearchProviderId, baseUrl: string): string {
  return id === BOCHA_PROVIDER_ID ? normalizeBochaUrl(baseUrl) : normalizeQianfanUrl(baseUrl)
}

/**
 * Parse and validate a SkillHub `GET /tpcoworkapi/web-search/config` payload.
 * Preserves provider priority with `primary` placed first when present.
 */
export function parseHubWebSearchConfig(payload: unknown): HubWebSearchConfig {
  if (!isPlainRecord(payload) || typeof payload.enabled !== 'boolean') {
    throw new DirectProviderError({ reason: 'invalid_payload' })
  }
  const enabled = payload.enabled
  const primary = isDirectSearchProviderId(payload.primary) ? payload.primary : undefined
  if (!enabled) {
    return {
      enabled: false,
      ...(primary !== undefined ? { primary } : {}),
      providers: [],
    }
  }
  if (!Array.isArray(payload.providers)) {
    throw new DirectProviderError({ reason: 'invalid_payload' })
  }
  const seen = new Set<DirectSearchProviderId>()
  const parsedProviders: DirectSearchProviderConfig[] = []
  for (const raw of payload.providers) {
    if (!isPlainRecord(raw)) continue
    if (!isDirectSearchProviderId(raw.id) || seen.has(raw.id)) continue
    const baseUrl = asNonEmptyTrimmedString(raw.baseUrl)
    const apiKey = asNonEmptyTrimmedString(raw.apiKey)
    if (baseUrl === undefined || apiKey === undefined || !isAllowedHttpUrl(baseUrl)) continue
    seen.add(raw.id)
    parsedProviders.push({ id: raw.id, baseUrl, apiKey })
  }
  const orderedProviders = primary !== undefined
    ? [
        ...parsedProviders.filter(item => item.id === primary),
        ...parsedProviders.filter(item => item.id !== primary),
      ]
    : parsedProviders
  return {
    enabled: true,
    ...(primary !== undefined ? { primary } : {}),
    providers: orderedProviders,
  }
}

/** Validate and normalize a Bocha `200 OK` JSON response. Empty valid results return `{ sources: [], truncated: false }`. */
export function mapBochaResponse(payload: unknown): WebSearchResult {
  if (!isPlainRecord(payload)) {
    throw new DirectProviderError({ reason: 'invalid_payload' })
  }
  if (payload.code !== undefined && payload.code !== null && payload.code !== 200 && payload.code !== '200') {
    throw new DirectProviderError({ reason: 'biz_error' })
  }
  const data = isPlainRecord(payload.data) ? payload.data : undefined
  const rawWebPages = data && 'webPages' in data ? data.webPages : payload.webPages
  if (rawWebPages === undefined || rawWebPages === null) {
    return { sources: [], truncated: false }
  }
  if (!isPlainRecord(rawWebPages)) {
    throw new DirectProviderError({ reason: 'invalid_payload' })
  }
  if (rawWebPages.value === undefined || rawWebPages.value === null) {
    return { sources: [], truncated: false }
  }
  if (!Array.isArray(rawWebPages.value)) {
    throw new DirectProviderError({ reason: 'invalid_payload' })
  }
  const sources: WebSearchSource[] = []
  for (const raw of rawWebPages.value) {
    if (!isPlainRecord(raw)) continue
    const url = asNonEmptyTrimmedString(raw.url)
    if (url === undefined || !isAllowedHttpUrl(url)) continue
    const title = asNonEmptyTrimmedString(raw.name) ?? asNonEmptyTrimmedString(raw.title)
    const snippet = asNonEmptyTrimmedString(raw.summary) ?? asNonEmptyTrimmedString(raw.snippet) ?? ''
    const publishedAt = asNonEmptyTrimmedString(raw.datePublished) ?? asNonEmptyTrimmedString(raw.dateLastCrawled)
    sources.push({
      url,
      ...(title !== undefined ? { title } : {}),
      snippet,
      ...(publishedAt !== undefined ? { publishedAt } : {}),
    })
  }
  return { sources, truncated: false }
}

/** Validate and normalize a Baidu Qianfan `200 OK` JSON response. Empty valid results return `{ sources: [], truncated: false }`. */
export function mapQianfanResponse(payload: unknown): WebSearchResult {
  if (!isPlainRecord(payload)) {
    throw new DirectProviderError({ reason: 'invalid_payload' })
  }
  if (payload.error_code !== undefined && payload.error_code !== null && payload.error_code !== 0 && payload.error_code !== '0') {
    throw new DirectProviderError({ reason: 'biz_error' })
  }
  if (
    payload.code !== undefined
    && payload.code !== null
    && payload.code !== 0
    && payload.code !== '0'
    && payload.code !== 200
    && payload.code !== '200'
  ) {
    throw new DirectProviderError({ reason: 'biz_error' })
  }
  if (payload.references === undefined || payload.references === null) {
    return { sources: [], truncated: false }
  }
  if (!Array.isArray(payload.references)) {
    throw new DirectProviderError({ reason: 'invalid_payload' })
  }
  const sources: WebSearchSource[] = []
  for (const raw of payload.references) {
    if (!isPlainRecord(raw)) continue
    const url = asNonEmptyTrimmedString(raw.url)
    if (url === undefined || !isAllowedHttpUrl(url)) continue
    const title = asNonEmptyTrimmedString(raw.title)
    const snippet = asNonEmptyTrimmedString(raw.content) ?? asNonEmptyTrimmedString(raw.snippet) ?? ''
    const publishedAt = asNonEmptyTrimmedString(raw.date) ?? asNonEmptyTrimmedString(raw.published_at)
    sources.push({
      url,
      ...(title !== undefined ? { title } : {}),
      snippet,
      ...(publishedAt !== undefined ? { publishedAt } : {}),
    })
  }
  return { sources, truncated: false }
}

const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u

function safeIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return SAFE_TOKEN_PATTERN.test(trimmed) ? trimmed : undefined
}

/**
 * Extract only safe error names and OS/undici errno codes for diagnostics.
 * Never includes raw error messages, URLs, credentials, or query strings.
 */
export function formatTransportFailureReason(error: unknown, timedOut: boolean): string {
  if (timedOut) return 'timeout'
  if (error instanceof Error) {
    const name = safeIdentifier(error.name) ?? 'Error'
    const directCode = safeIdentifier((error as { code?: unknown }).code)
    if (directCode !== undefined) return `${name}(${directCode})`
    const cause = error.cause
    if (cause instanceof TypeError && /redirect/iu.test(cause.message)) {
      return 'redirect_blocked'
    }
    if (cause instanceof Error || isPlainRecord(cause)) {
      const causeCode = safeIdentifier((cause as { code?: unknown }).code)
      if (causeCode !== undefined) return `${name}(${causeCode})`
    }
    if (error instanceof TypeError && /redirect/iu.test(error.message)) {
      return 'redirect_blocked'
    }
    return name
  }
  return 'unknown_error'
}

function normalizeMaxResults(maxResults: number | undefined): number {
  if (typeof maxResults !== 'number' || !Number.isFinite(maxResults)) {
    return DEFAULT_HUB_SEARCH_MAX_RESULTS
  }
  const rounded = Math.floor(maxResults)
  if (rounded < 1) return 1
  return Math.min(MAX_PROVIDER_RESULTS, rounded)
}

/** Execute one direct search request against Bocha or Baidu Qianfan with bounded timeout and abort propagation. */
export async function executeDirectProviderSearch(
  provider: DirectSearchProviderConfig,
  request: WebSearchRequest,
  options: DirectSearchExecutionOptions,
  signal?: AbortSignal,
): Promise<WebSearchResult> {
  const url = normalizeDirectProviderUrl(provider.id, provider.baseUrl)
  const maxResults = normalizeMaxResults(request.maxResults)
  const body = provider.id === BOCHA_PROVIDER_ID
    ? {
        query: request.query,
        freshness: 'noLimit',
        summary: true,
        count: maxResults,
      }
    : {
        messages: [{ role: 'user', content: truncateByCodePoints(request.query, QIANFAN_MAX_QUERY_CODE_POINTS) }],
        search_source: 'baidu_search_v2',
        resource_type_filter: [{ type: 'web', top_k: maxResults }],
      }

  const timeoutController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    timeoutController.abort()
  }, options.timeoutMs)
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${provider.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': options.userAgent,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: combinedSignal,
    })
  } catch (error) {
    clearTimeout(timer)
    if (signal?.aborted) throw error
    throw new DirectProviderError({ reason: formatTransportFailureReason(error, timedOut) })
  }

  try {
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new DirectProviderError({
        reason: `http_${String(response.status)}`,
        httpStatus: response.status,
      })
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      if (signal?.aborted) throw error
      throw new DirectProviderError({
        reason: timedOut ? 'timeout' : 'invalid_json',
      })
    }
    return provider.id === BOCHA_PROVIDER_ID ? mapBochaResponse(payload) : mapQianfanResponse(payload)
  } finally {
    clearTimeout(timer)
  }
}
