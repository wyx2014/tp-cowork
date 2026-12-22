/** Unit tests for Bocha and Baidu Qianfan search providers and Host registration. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { WebSearchProvider } from '@deepseek-ai/dsh-web'
import {
  BAIDU_DEFAULT_BASE_URL,
  BAIDU_DEFAULT_SEARCH_SOURCE,
  BaiduSearchProvider,
  mapBaiduResponse,
  resolveBaiduEndpoint,
} from '../src/baidu.ts'
import {
  BOCHA_DEFAULT_BASE_URL,
  BochaSearchProvider,
  mapBochaResponse,
  resolveBochaEndpoint,
} from '../src/bocha.ts'
import { apply } from '../src/host.ts'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('BochaSearchProvider', () => {
  it('appends /web-search once and maps webPages preferring summary over snippet', () => {
    expect(resolveBochaEndpoint('https://api.bocha.cn/v1/')).toBe('https://api.bocha.cn/v1/web-search')
    expect(resolveBochaEndpoint('https://api.bocha.cn/v1/web-search')).toBe('https://api.bocha.cn/v1/web-search')

    const mapped = mapBochaResponse({
      code: 200,
      data: {
        webPages: {
          value: [
            { url: 'https://a.test/1', name: 'A', summary: 'Long summary', snippet: 'Short', datePublished: '2026-12-21' },
            { url: 'https://b.test/2', name: 'B', snippet: 'Only snippet' },
            { url: 'not-a-url', name: 'Bad' },
          ],
        },
      },
    })
    expect(mapped).toEqual({
      truncated: false,
      sources: [
        { url: 'https://a.test/1', title: 'A', snippet: 'Long summary', publishedAt: '2026-12-21' },
        { url: 'https://b.test/2', title: 'B', snippet: 'Only snippet' },
      ],
    })
  })

  it('sends Bearer auth, respects maxResults cap, and surfaces missing key or business errors', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      code: 200,
      data: { webPages: { value: [{ url: 'https://a.test', name: 'A', summary: 'ok' }] } },
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const provider = new BochaSearchProvider(() => ({
      apiKeyEnv: credentialRef('BOCHA_API_KEY'),
      resolveApiKey: async () => 'sk-bocha',
      baseURL: BOCHA_DEFAULT_BASE_URL,
      count: 10,
      summary: true,
      freshness: 'noLimit',
    }))
    expect(provider.available()).toBe(true)

    const result = await provider.search({ query: 'AI news', maxResults: 5 })
    expect(result.sources).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.bocha.cn/v1/web-search',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({ authorization: 'Bearer sk-bocha' }),
        body: JSON.stringify({ query: 'AI news', freshness: 'noLimit', summary: true, count: 5 }),
      }),
    )

    const missingKey = new BochaSearchProvider(() => ({
      apiKeyEnv: credentialRef('BOCHA_API_KEY'),
      resolveApiKey: async () => undefined,
      baseURL: BOCHA_DEFAULT_BASE_URL,
      count: 10,
      summary: true,
      freshness: 'noLimit',
    }))
    await expect(missingKey.search({ query: 'AI' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
    expect(() => mapBochaResponse({ code: 401, msg: 'invalid key' })).toThrow('invalid key')
  })
})

describe('BaiduSearchProvider', () => {
  it('appends /web_search once and maps references[]', () => {
    expect(resolveBaiduEndpoint('https://qianfan.baidubce.com/v2/ai_search/')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(resolveBaiduEndpoint('https://qianfan.baidubce.com/v2/ai_search/web_search')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')

    const mapped = mapBaiduResponse({
      references: [
        { url: 'https://baidu.test/1', title: 'One', content: 'Body', date: '2026-12-21' },
        { url: 'https://baidu.test/2', title: 'Two', snippet: 'Snip' },
      ],
    })
    expect(mapped).toEqual({
      truncated: false,
      sources: [
        { url: 'https://baidu.test/1', title: 'One', snippet: 'Body', publishedAt: '2026-12-21' },
        { url: 'https://baidu.test/2', title: 'Two', snippet: 'Snip' },
      ],
    })
    expect(() => mapBaiduResponse({ error_code: 18, error_msg: 'rate limit' })).toThrow('rate limit')
  })

  it('sends Baidu Qianfan payload with Bearer auth and top_k cap', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      references: [{ url: 'https://baidu.test', title: 'Title', content: 'Content' }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const provider = new BaiduSearchProvider(() => ({
      apiKeyEnv: credentialRef('BAIDU_QIANFAN_API_KEY'),
      resolveApiKey: async () => 'bce-v3-key',
      baseURL: BAIDU_DEFAULT_BASE_URL,
      count: 10,
      searchSource: BAIDU_DEFAULT_SEARCH_SOURCE,
    }))
    expect(provider.available()).toBe(true)

    const result = await provider.search({ query: '天气', maxResults: 3 })
    expect(result.sources).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://qianfan.baidubce.com/v2/ai_search/web_search',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({ authorization: 'Bearer bce-v3-key' }),
        body: JSON.stringify({
          messages: [{ role: 'user', content: '天气' }],
          search_source: 'baidu_search_v2',
          resource_type_filter: [{ type: 'web', top_k: 3 }],
        }),
      }),
    )
  })
})

describe('host apply', () => {
  it('registers both bocha and baidu search providers on ctx.web', () => {
    const registered: WebSearchProvider[] = []
    const ctx = {
      web: { registerSearchProvider: (p: WebSearchProvider) => { registered.push(p); return () => {} } },
      get: () => undefined,
    } as never
    const v = <T,>(value: T) => ({ get: () => value }) as never
    apply(ctx, {
      bochaBaseURL: v(BOCHA_DEFAULT_BASE_URL),
      bochaCount: v(10),
      bochaSummary: v(true),
      bochaFreshness: v('noLimit'),
      baiduBaseURL: v(BAIDU_DEFAULT_BASE_URL),
      baiduCount: v(10),
      baiduSearchSource: v(BAIDU_DEFAULT_SEARCH_SOURCE),
    })
    expect(registered.map(p => p.id)).toEqual(['bocha', 'baidu'])
  })
})

