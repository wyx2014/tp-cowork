/**
 * Baidu Qianfan AI Search Web Search provider (`POST /v2/ai_search/web_search`).
 * Maps `references[]` into normalized `WebSearchResult` sources.
 */
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { WebError, type WebSearchProvider, type WebSearchRequest, type WebSearchResult, type WebSearchSource } from '@deepseek-ai/dsh-web'
import { BAIDU_DEFAULT_BASE_URL, BAIDU_DEFAULT_COUNT, BAIDU_DEFAULT_SEARCH_SOURCE, BAIDU_PROVIDER_ID } from './constants.ts'

export { BAIDU_DEFAULT_BASE_URL, BAIDU_DEFAULT_COUNT, BAIDU_DEFAULT_SEARCH_SOURCE, BAIDU_PROVIDER_ID }
const USER_AGENT = 'tpcowork-web-search/0.1.0'

export interface BaiduOptions {
  readonly resolveApiKey: () => Promise<string | undefined>
  readonly apiKeyEnv: CredentialRef
  readonly baseURL: string
  readonly count: number
  readonly searchSource: string
}

export function resolveBaiduEndpoint(baseURL: string): string {
  const trimmed = baseURL.replace(/\/+$/u, '')
  return trimmed.endsWith('/web_search') ? trimmed : `${trimmed}/web_search`
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function mapBaiduResponse(payload: unknown): WebSearchResult {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new WebError('Baidu Qianfan returned an invalid response body', 'WEB_PROVIDER_ERROR')
  }
  const body = payload as Record<string, unknown>
  const errorCode = body.error_code ?? body.code
  if (errorCode !== undefined && errorCode !== 0 && errorCode !== '0' && errorCode !== 200) {
    const detail = asNonEmptyString(body.error_msg) ?? asNonEmptyString(body.message)
    throw new WebError(detail ?? `Baidu Qianfan API error (${String(errorCode)})`, 'WEB_PROVIDER_ERROR')
  }
  if (body.references === undefined) return { sources: [], truncated: false }
  if (!Array.isArray(body.references)) {
    throw new WebError('Baidu Qianfan returned an invalid references payload', 'WEB_PROVIDER_ERROR')
  }
  const sources: WebSearchSource[] = []
  for (const raw of body.references) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const url = asNonEmptyString(item.url)
    if (!url || !URL.canParse(url)) continue
    const title = asNonEmptyString(item.title)
    const snippet = asNonEmptyString(item.content) ?? asNonEmptyString(item.snippet)
    const publishedAt = asNonEmptyString(item.date)
    sources.push({
      url,
      ...title !== undefined ? { title } : {},
      ...snippet !== undefined ? { snippet } : {},
      ...publishedAt !== undefined ? { publishedAt } : {},
    })
  }
  return { sources, truncated: false }
}

export class BaiduSearchProvider implements WebSearchProvider {
  readonly id = BAIDU_PROVIDER_ID

  constructor(private readonly resolveOptions: () => BaiduOptions) {}

  available(): boolean {
    const { baseURL, count } = this.resolveOptions()
    return URL.canParse(baseURL) && Number.isInteger(count) && count >= 1 && count <= 50
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const options = this.resolveOptions()
    const apiKey = await options.resolveApiKey()
    if (signal?.aborted) throw new WebError('Baidu Qianfan search aborted', 'WEB_ABORTED', { cause: signal.reason })
    if (!apiKey) {
      throw new WebError(
        `Baidu Qianfan search has no API key for "${options.apiKeyEnv}"; configure it in Settings > Web search.`,
        'WEB_PROVIDER_CREDENTIAL_MISSING',
      )
    }
    const count = Math.min(options.count, request.maxResults ?? options.count)
    let response: Response
    try {
      response = await fetch(resolveBaiduEndpoint(options.baseURL), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          messages: [{ role: 'user', content: request.query }],
          search_source: options.searchSource || BAIDU_DEFAULT_SEARCH_SOURCE,
          resource_type_filter: [{ type: 'web', top_k: count }],
        }),
        redirect: 'error',
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (error) {
      if (signal?.aborted) throw new WebError('Baidu Qianfan search aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(error instanceof Error ? error.message : 'Baidu Qianfan request failed', 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim()
      throw new WebError(
        detail ? `Baidu Qianfan HTTP ${response.status}: ${detail.slice(0, 200)}` : `Baidu Qianfan HTTP ${response.status}`,
        'WEB_PROVIDER_ERROR',
      )
    }
    let payload: unknown
    try { payload = await response.json() }
    catch (error) { throw new WebError('Baidu Qianfan returned invalid JSON', 'WEB_PROVIDER_ERROR', { cause: error }) }
    return mapBaiduResponse(payload)
  }
}

