/**
 * Bocha Web Search provider (`POST /v1/web-search`).
 * Maps `webPages.value[]` into normalized `WebSearchResult` sources, preferring `summary` over `snippet`.
 */
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { WebError, type WebSearchProvider, type WebSearchRequest, type WebSearchResult, type WebSearchSource } from '@deepseek-ai/dsh-web'
import { BOCHA_DEFAULT_BASE_URL, BOCHA_DEFAULT_COUNT, BOCHA_DEFAULT_FRESHNESS, BOCHA_PROVIDER_ID, type BochaFreshness } from './constants.ts'

export { BOCHA_DEFAULT_BASE_URL, BOCHA_DEFAULT_COUNT, BOCHA_DEFAULT_FRESHNESS, BOCHA_PROVIDER_ID, type BochaFreshness }
const USER_AGENT = 'tpcowork-web-search/0.1.0'

export interface BochaOptions {
  readonly resolveApiKey: () => Promise<string | undefined>
  readonly apiKeyEnv: CredentialRef
  readonly baseURL: string
  readonly count: number
  readonly summary: boolean
  readonly freshness: BochaFreshness
}

export function resolveBochaEndpoint(baseURL: string): string {
  const trimmed = baseURL.replace(/\/+$/u, '')
  return trimmed.endsWith('/web-search') ? trimmed : `${trimmed}/web-search`
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function mapBochaResponse(payload: unknown): WebSearchResult {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new WebError('Bocha returned an invalid response body', 'WEB_PROVIDER_ERROR')
  }
  const body = payload as Record<string, unknown>
  if (body.code !== undefined && body.code !== 200) {
    const detail = asNonEmptyString(body.msg) ?? asNonEmptyString(body.message)
    throw new WebError(detail ?? `Bocha API error (code ${String(body.code)})`, 'WEB_PROVIDER_ERROR')
  }
  const data = typeof body.data === 'object' && body.data !== null ? body.data as Record<string, unknown> : undefined
  const webPages = (data?.webPages ?? body.webPages) as Record<string, unknown> | undefined
  if (webPages === undefined) return { sources: [], truncated: false }
  if (!Array.isArray(webPages.value)) {
    throw new WebError('Bocha returned an invalid webPages payload', 'WEB_PROVIDER_ERROR')
  }
  const sources: WebSearchSource[] = []
  for (const raw of webPages.value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const url = asNonEmptyString(item.url)
    if (!url || !URL.canParse(url)) continue
    const title = asNonEmptyString(item.name)
    const snippet = asNonEmptyString(item.summary) ?? asNonEmptyString(item.snippet)
    const publishedAt = asNonEmptyString(item.datePublished) ?? asNonEmptyString(item.dateLastCrawled)
    sources.push({
      url,
      ...title !== undefined ? { title } : {},
      ...snippet !== undefined ? { snippet } : {},
      ...publishedAt !== undefined ? { publishedAt } : {},
    })
  }
  return { sources, truncated: false }
}

export class BochaSearchProvider implements WebSearchProvider {
  readonly id = BOCHA_PROVIDER_ID

  constructor(private readonly resolveOptions: () => BochaOptions) {}

  available(): boolean {
    const { baseURL, count } = this.resolveOptions()
    return URL.canParse(baseURL) && Number.isInteger(count) && count >= 1 && count <= 50
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const options = this.resolveOptions()
    const apiKey = await options.resolveApiKey()
    if (signal?.aborted) throw new WebError('Bocha search aborted', 'WEB_ABORTED', { cause: signal.reason })
    if (!apiKey) {
      throw new WebError(
        `Bocha search has no API key for "${options.apiKeyEnv}"; configure it in Settings > Web search.`,
        'WEB_PROVIDER_CREDENTIAL_MISSING',
      )
    }
    const count = Math.min(options.count, request.maxResults ?? options.count)
    let response: Response
    try {
      response = await fetch(resolveBochaEndpoint(options.baseURL), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          query: request.query,
          freshness: options.freshness,
          summary: options.summary,
          count,
        }),
        redirect: 'error',
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (error) {
      if (signal?.aborted) throw new WebError('Bocha search aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(error instanceof Error ? error.message : 'Bocha request failed', 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim()
      throw new WebError(
        detail ? `Bocha HTTP ${response.status}: ${detail.slice(0, 200)}` : `Bocha HTTP ${response.status}`,
        'WEB_PROVIDER_ERROR',
      )
    }
    let payload: unknown
    try { payload = await response.json() }
    catch (error) { throw new WebError('Bocha returned invalid JSON', 'WEB_PROVIDER_ERROR', { cause: error }) }
    return mapBochaResponse(payload)
  }
}

