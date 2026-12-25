/** Unit tests for SkillHub-configured client-direct web search, failover, caching, self-healing, and legacy migration. */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { WebSearchProvider } from '@deepseek-ai/dsh-web'
import {
  BOCHA_PROVIDER_ID,
  DEFAULT_AUTH_REFRESH_MIN_AGE_MS,
  DEFAULT_HUB_CONFIG_CACHE_TTL_MS,
  DEFAULT_HUB_CONFIG_TIMEOUT_MS,
  DEFAULT_PROVIDER_SEARCH_TIMEOUT_MS,
  DirectProviderError,
  HUB_SEARCH_ERROR_MESSAGES,
  HUB_SEARCH_PROVIDER_ID,
  HUB_SESSION_CREDENTIAL_KEY,
  HUB_WEB_SEARCH_CONFIG_PATH,
  HubWebSearchProvider,
  QIANFAN_MAX_QUERY_CODE_POINTS,
  QIANFAN_PROVIDER_ID,
  apply,
  buildLegacyWebMigrationOps,
  mapBochaResponse,
  mapQianfanResponse,
  migrateLegacyWebSettings,
  normalizeBochaUrl,
  normalizeQianfanUrl,
  parseHubWebSearchConfig,
  readHubSession,
  resolveHubConfigUrl,
  truncateByCodePoints,
  type HubSearchDiagnosticEvent,
  type HubWebSearchConfig,
} from '../src/host.ts'
import * as HostModule from '../src/host.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const FAKE_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.super-secret-session-token'
const FAKE_TOKEN_2 = 'eyJhbGciOiJIUzI1NiJ9.second-account-secret-token'
const BOCHA_KEY = 'sk-bocha-super-secret-123456'
const BOCHA_KEY_ROTATED = 'sk-bocha-rotated-secret-987654'
const QIANFAN_KEY = 'bce-v3/ALTAK-qianfan-super-secret-654321'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeDualConfig(overrides: Partial<HubWebSearchConfig> = {}): HubWebSearchConfig {
  return {
    enabled: true,
    primary: 'bocha',
    providers: [
      { id: 'bocha', baseUrl: 'https://api.bocha.cn/v1/web-search', apiKey: BOCHA_KEY },
      { id: 'qianfan', baseUrl: 'https://qianfan.baidubce.com/v2/ai_search/web_search', apiKey: QIANFAN_KEY },
    ],
    ...overrides,
  }
}

describe('resolveHubConfigUrl', () => {
  it('applies gateway prefix rules across local, test, and production hubs without duplicating /tpcoworkapi', () => {
    expect(HUB_WEB_SEARCH_CONFIG_PATH).toBe('/tpcoworkapi/web-search/config')
    expect(resolveHubConfigUrl('http://localhost:8080')).toBe('http://localhost:8080/tpcoworkapi/web-search/config')
    expect(resolveHubConfigUrl('http://localhost:8080/')).toBe('http://localhost:8080/tpcoworkapi/web-search/config')
    expect(resolveHubConfigUrl('http://isptest.tpasset.com:54905')).toBe(
      'http://isptest.tpasset.com:54905/tpcoworkapi/tpcoworkapi/web-search/config',
    )
    expect(resolveHubConfigUrl('https://isp.tpasset.com/')).toBe(
      'https://isp.tpasset.com/tpcoworkapi/tpcoworkapi/web-search/config',
    )
    expect(resolveHubConfigUrl('https://custom-hub.example.com/')).toBe(
      'https://custom-hub.example.com/tpcoworkapi/web-search/config',
    )
  })

  it('rejects disallowed HTTP public endpoints, credentials, queries, and fragments without leaking URLs', () => {
    for (const bad of [
      'http://evil.example.com',
      'https://user:pass@isp.tpasset.com',
      'https://isp.tpasset.com?debug=1',
      'https://isp.tpasset.com#frag',
      'not-a-url',
    ]) {
      expect(() => resolveHubConfigUrl(bad)).toThrowError(HUB_SEARCH_ERROR_MESSAGES.generic)
    }
  })
})

describe('readHubSession', () => {
  it('reads payload.token and endpoint from the stored toolbox-tpcoworkhub/session grant', () => {
    expect(HUB_SESSION_CREDENTIAL_KEY).toBe('toolbox-tpcoworkhub/session')
    const grant: CredentialRecord = {
      kind: 'grant',
      payload: { endpoint: 'https://isp.tpasset.com', token: FAKE_TOKEN, user: { id: 'u1', username: 'alice' } },
    }
    expect(readHubSession(grant)).toEqual({ endpoint: 'https://isp.tpasset.com', token: FAKE_TOKEN })
  })

  it('falls back to defaultEndpoint when payload.endpoint is absent and rejects expired or empty grants', () => {
    expect(readHubSession({ kind: 'grant', payload: { token: FAKE_TOKEN } }, 'http://localhost:8080')).toEqual({
      endpoint: 'http://localhost:8080',
      token: FAKE_TOKEN,
    })
    expect(readHubSession({ kind: 'grant', payload: { endpoint: 'https://isp.tpasset.com', expired: true, token: FAKE_TOKEN } })).toBeUndefined()
    expect(readHubSession({ kind: 'grant', payload: { endpoint: 'https://isp.tpasset.com' } })).toBeUndefined()
    expect(readHubSession({ kind: 'grant', payload: { endpoint: 'https://isp.tpasset.com', accessToken: FAKE_TOKEN } })).toBeUndefined()
    expect(readHubSession(undefined, 'http://localhost:8080')).toBeUndefined()
  })
})

describe('URL normalization and Unicode truncation', () => {
  it('normalizes Bocha default, root, /v1, and custom reverse-proxy paths accurately', () => {
    expect(normalizeBochaUrl('https://api.bocha.cn')).toBe('https://api.bocha.cn/v1/web-search')
    expect(normalizeBochaUrl('https://api.bocha.cn/')).toBe('https://api.bocha.cn/v1/web-search')
    expect(normalizeBochaUrl('https://api.bocha.cn/v1')).toBe('https://api.bocha.cn/v1/web-search')
    expect(normalizeBochaUrl('https://api.bocha.cn/v1/')).toBe('https://api.bocha.cn/v1/web-search')
    expect(normalizeBochaUrl('https://api.bocha.cn/v1/web-search')).toBe('https://api.bocha.cn/v1/web-search')
    expect(normalizeBochaUrl('https://api.bocha.cn/v1/web-search/')).toBe('https://api.bocha.cn/v1/web-search')
    expect(normalizeBochaUrl('https://api.bochaai.com/v1/web-search')).toBe('https://api.bochaai.com/v1/web-search')
    expect(normalizeBochaUrl('https://proxy.corp.local/gateway/bocha-search/')).toBe('https://proxy.corp.local/gateway/bocha-search')
    expect(normalizeBochaUrl('http://10.1.2.3:8080/bocha')).toBe('http://10.1.2.3:8080/bocha')
    expect(() => normalizeBochaUrl('ftp://api.bocha.cn')).toThrow(DirectProviderError)
    expect(() => normalizeBochaUrl('https://user:pass@api.bocha.cn/v1/web-search')).toThrow(DirectProviderError)
  })

  it('normalizes Qianfan default, /v2, /v2/ai_search, and custom reverse-proxy paths accurately', () => {
    expect(normalizeQianfanUrl('https://qianfan.baidubce.com')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://qianfan.baidubce.com/')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://qianfan.baidubce.com/v2')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://qianfan.baidubce.com/v2/')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://qianfan.baidubce.com/v2/ai_search')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://qianfan.baidubce.com/v2/ai_search/')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://qianfan.baidubce.com/v2/ai_search/web_search')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://qianfan.baidubce.com/v2/ai_search/web_search/')).toBe('https://qianfan.baidubce.com/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://proxy.corp.local/qianfan/v2')).toBe('https://proxy.corp.local/qianfan/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://proxy.corp.local/qianfan/v2/ai_search')).toBe('https://proxy.corp.local/qianfan/v2/ai_search/web_search')
    expect(normalizeQianfanUrl('https://proxy.corp.local/custom/baidu-search/')).toBe('https://proxy.corp.local/custom/baidu-search')
    expect(() => normalizeQianfanUrl('javascript:alert(1)')).toThrow(DirectProviderError)
  })

  it('truncates queries safely by Unicode code points without splitting surrogate pairs', () => {
    expect(QIANFAN_MAX_QUERY_CODE_POINTS).toBe(72)
    expect(truncateByCodePoints('短查询', 72)).toBe('短查询')
    const longWithEmoji = `${'中'.repeat(70)}🚀🌟多余字符`
    const truncated = truncateByCodePoints(longWithEmoji, 72)
    expect(Array.from(truncated)).toHaveLength(72)
    expect(truncated).toBe(`${'中'.repeat(70)}🚀🌟`)
    expect(truncated.isWellFormed()).toBe(true)
  })
})

describe('response mappers and config parser', () => {
  it('parses Hub config, places primary first, and ignores unknown or invalid providers', () => {
    const parsed = parseHubWebSearchConfig({
      enabled: true,
      primary: 'qianfan',
      providers: [
        { id: 'bocha', baseUrl: 'https://api.bocha.cn/v1/web-search', apiKey: BOCHA_KEY },
        { id: 'unknown', baseUrl: 'https://example.com', apiKey: 'x' },
        { id: 'qianfan', baseUrl: 'https://qianfan.baidubce.com/v2/ai_search/web_search', apiKey: QIANFAN_KEY },
      ],
    })
    expect(parsed.providers.map(p => p.id)).toEqual([QIANFAN_PROVIDER_ID, BOCHA_PROVIDER_ID])
    expect(parseHubWebSearchConfig({ enabled: false, providers: [] })).toEqual({ enabled: false, providers: [] })
    expect(() => parseHubWebSearchConfig({ enabled: 'yes', providers: [] })).toThrow(DirectProviderError)
  })

  it('parses Bocha data.webPages.value, top-level webPages.value, empty results, and business errors', () => {
    expect(mapBochaResponse({
      code: 200,
      data: {
        webPages: {
          value: [
            {
              url: 'https://news.example.com/1',
              name: ' 头条新闻 ',
              summary: ' 摘要优先 ',
              snippet: '普通片段',
              datePublished: '2026-12-24',
              dateLastCrawled: '2026-12-23',
            },
            {
              url: 'http://news.example.com/2',
              title: '回退标题',
              snippet: '仅片段',
              dateLastCrawled: '2026-12-22',
            },
            {
              url: 'https://news.example.com/3',
              name: '无摘要条目',
            },
            { url: 'javascript:alert(1)', name: 'XSS' },
            { url: 'file:///etc/passwd', name: 'File' },
          ],
        },
      },
    })).toEqual({
      truncated: false,
      sources: [
        { url: 'https://news.example.com/1', title: '头条新闻', snippet: '摘要优先', publishedAt: '2026-12-24' },
        { url: 'http://news.example.com/2', title: '回退标题', snippet: '仅片段', publishedAt: '2026-12-22' },
        { url: 'https://news.example.com/3', title: '无摘要条目', snippet: '' },
      ],
    })

    expect(mapBochaResponse({
      code: '200',
      webPages: {
        value: [{ url: 'https://top.example.com/a', name: 'Top', snippet: 'Body' }],
      },
    })).toEqual({
      truncated: false,
      sources: [{ url: 'https://top.example.com/a', title: 'Top', snippet: 'Body' }],
    })

    expect(mapBochaResponse({ code: 200, data: { webPages: { value: [] } } })).toEqual({ sources: [], truncated: false })
    expect(mapBochaResponse({ code: 200, data: {} })).toEqual({ sources: [], truncated: false })
    expect(() => mapBochaResponse({ code: 403, msg: 'invalid key' })).toThrowError('biz_error')
    expect(() => mapBochaResponse('bad')).toThrowError('invalid_payload')
  })

  it('parses Qianfan references, empty results, and error_code/code failures', () => {
    expect(mapQianfanResponse({
      request_id: 'req-1',
      references: [
        {
          url: 'https://baidu.example.com/1',
          title: ' 千帆结果 ',
          content: ' 正文内容 ',
          snippet: '备选片段',
          date: '2026-12-24',
        },
        {
          url: 'https://baidu.example.com/2',
          title: '备选字段',
          snippet: '片段内容',
          published_at: '2026-12-23',
        },
        { url: 'https://baidu.example.com/3', title: '空片段' },
        { url: 'data:text/html,bad', title: 'Bad' },
      ],
    })).toEqual({
      truncated: false,
      sources: [
        { url: 'https://baidu.example.com/1', title: '千帆结果', snippet: '正文内容', publishedAt: '2026-12-24' },
        { url: 'https://baidu.example.com/2', title: '备选字段', snippet: '片段内容', publishedAt: '2026-12-23' },
        { url: 'https://baidu.example.com/3', title: '空片段', snippet: '' },
      ],
    })

    expect(mapQianfanResponse({ code: 0, references: [] })).toEqual({ sources: [], truncated: false })
    expect(mapQianfanResponse({ error_code: 0 })).toEqual({ sources: [], truncated: false })
    expect(() => mapQianfanResponse({ error_code: 110, error_msg: 'invalid token' })).toThrowError('biz_error')
    expect(() => mapQianfanResponse({ code: 'InvalidParameter', message: 'too long' })).toThrowError('biz_error')
    expect(() => mapQianfanResponse({ references: 'not-array' })).toThrowError('invalid_payload')
  })
})

describe('HubWebSearchProvider config fetch, caching, deduplication, and isolation', () => {
  it('fetches config via hubApiUrl with Bearer token, caches for 5 minutes, and calls Bocha directly', async () => {
    expect(DEFAULT_HUB_CONFIG_TIMEOUT_MS).toBe(10_000)
    expect(DEFAULT_PROVIDER_SEARCH_TIMEOUT_MS).toBe(15_000)
    expect(DEFAULT_HUB_CONFIG_CACHE_TTL_MS).toBe(300_000)
    expect(DEFAULT_AUTH_REFRESH_MIN_AGE_MS).toBe(10_000)

    let currentTime = 1_000_000
    let configCalls = 0
    let bochaCalls = 0
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/tpcoworkapi/web-search/config')) {
        configCalls += 1
        return jsonResponse(makeDualConfig())
      }
      if (input === 'https://api.bocha.cn/v1/web-search') {
        bochaCalls += 1
        return jsonResponse({
          code: 200,
          data: {
            webPages: {
              value: [{ url: 'https://news.example.com/bocha', name: '博查头条', summary: '最新消息', datePublished: '2026-12-24' }],
            },
          },
        })
      }
      throw new Error(`unexpected url: ${input} ${String(init?.method)}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'https://isp.tpasset.com', token: FAKE_TOKEN }),
      now: () => currentTime,
    })

    const first = await provider.search({ query: '今日新闻', maxResults: 5 })
    expect(first).toEqual({
      truncated: false,
      sources: [{ url: 'https://news.example.com/bocha', title: '博查头条', snippet: '最新消息', publishedAt: '2026-12-24' }],
    })
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://isp.tpasset.com/tpcoworkapi/tpcoworkapi/web-search/config',
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${FAKE_TOKEN}`,
          accept: 'application/json',
          'user-agent': 'tpcowork-web-search/0.1.0',
          'X-Request-Id': expect.stringMatching(/^[A-Za-z0-9._-]{8,64}$/),
        },
      }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://api.bocha.cn/v1/web-search',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${BOCHA_KEY}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'tpcowork-web-search/0.1.0',
        },
        body: JSON.stringify({ query: '今日新闻', freshness: 'noLimit', summary: true, count: 5 }),
      }),
    )

    // Within 5-minute TTL -> reuses in-memory cache without re-fetching SkillHub config.
    currentTime += 299_000
    await provider.search({ query: '第二条新闻' })
    expect(configCalls).toBe(1)
    expect(bochaCalls).toBe(2)

    // Past 5-minute TTL -> fetches config again.
    currentTime += 2_000
    await provider.search({ query: '过期后查询' })
    expect(configCalls).toBe(2)
    expect(bochaCalls).toBe(3)
  })

  it('deduplicates concurrent config fetches when multiple queries execute in parallel', async () => {
    let configCalls = 0
    let bochaCalls = 0
    let releaseConfig!: () => void
    const configGate = new Promise<void>(resolvePromise => { releaseConfig = resolvePromise })

    const fetchMock = vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) {
        configCalls += 1
        await configGate
        return jsonResponse(makeDualConfig())
      }
      bochaCalls += 1
      return jsonResponse({
        code: 200,
        data: { webPages: { value: [{ url: `https://news.example.com/${bochaCalls}`, name: `结果${bochaCalls}`, summary: '内容' }] } },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://isptest.tpasset.com:54905', token: FAKE_TOKEN }),
    })

    const searches = Promise.all([
      provider.search({ query: '国内新闻 今日要闻' }),
      provider.search({ query: '中国新闻 最新' }),
      provider.search({ query: '国内时政 社会新闻' }),
    ])
    await vi.waitFor(() => expect(configCalls).toBe(1))
    releaseConfig()
    const results = await searches
    expect(results).toHaveLength(3)
    expect(configCalls).toBe(1)
    expect(bochaCalls).toBe(3)
  })

  it('isolates cache by (endpoint, token) and clears cache on 401 or logout', async () => {
    let activeSession: { endpoint: string; token: string } | undefined = {
      endpoint: 'https://isp.tpasset.com',
      token: FAKE_TOKEN,
    }
    let configCalls = 0
    let configStatus = 200
    const fetchMock = vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) {
        configCalls += 1
        if (configStatus !== 200) return new Response('unauthorized', { status: configStatus })
        return jsonResponse(makeDualConfig())
      }
      return jsonResponse({ code: 200, data: { webPages: { value: [] } } })
    })
    vi.stubGlobal('fetch', fetchMock)

    const provider = new HubWebSearchProvider({
      resolveSession: async () => activeSession,
    })

    await provider.search({ query: 'account-1' })
    expect(configCalls).toBe(1)

    // Switch account token -> old cache invalidated, fetches new config.
    activeSession = { endpoint: 'https://isp.tpasset.com', token: FAKE_TOKEN_2 }
    await provider.search({ query: 'account-2' })
    expect(configCalls).toBe(2)

    // Switch endpoint -> old cache invalidated, fetches new config.
    activeSession = { endpoint: 'http://localhost:8080', token: FAKE_TOKEN_2 }
    await provider.search({ query: 'local-endpoint' })
    expect(configCalls).toBe(3)

    // Logout -> clears cache and throws WEB_MISSING_CREDENTIAL without calling fetch.
    activeSession = undefined
    await expect(provider.search({ query: 'logged-out' })).rejects.toMatchObject({
      code: 'WEB_MISSING_CREDENTIAL',
      message: HUB_SEARCH_ERROR_MESSAGES.auth,
    })

    // Sign back in with previous session -> must re-fetch because logout cleared cache.
    activeSession = { endpoint: 'http://localhost:8080', token: FAKE_TOKEN_2 }
    configStatus = 401
    await expect(provider.search({ query: 'hub-401' })).rejects.toMatchObject({
      code: 'WEB_MISSING_CREDENTIAL',
      message: HUB_SEARCH_ERROR_MESSAGES.auth,
    })
    expect(configCalls).toBe(4)

    // Subsequent valid sign-in fetches fresh config cleanly.
    configStatus = 200
    await provider.search({ query: 'after-401' })
    expect(configCalls).toBe(5)
  })

  it('rejects disabled config and empty providers without calling upstream search providers', async () => {
    const fetchMock = vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) {
        return jsonResponse({ enabled: false, primary: 'bocha', providers: [] })
      }
      throw new Error('upstream provider should never be called')
    })
    vi.stubGlobal('fetch', fetchMock)

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
    })
    await expect(provider.search({ query: 'disabled' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.unavailable,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Enabled true but empty providers list also returns unavailable without calling upstream.
    const emptyFetch = vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) {
        return jsonResponse({ enabled: true, primary: 'bocha', providers: [] })
      }
      throw new Error('upstream provider should never be called')
    })
    vi.stubGlobal('fetch', emptyFetch)
    const provider2 = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
    })
    await expect(provider2.search({ query: 'empty' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.unavailable,
    })
    expect(emptyFetch).toHaveBeenCalledTimes(1)
  })
})

describe('HubWebSearchProvider direct failover, self-healing, errors, and sanitized logging', () => {
  it('fails over from Bocha (500 / 429 / timeout) to Qianfan and truncates long Qianfan queries to 72 code points', async () => {
    const longQuery = `${'太'.repeat(70)}🔥✨超长尾巴`
    const logs: Array<{ message: string; event: HubSearchDiagnosticEvent }> = []
    let qianfanBody = ''

    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/web-search/config')) return jsonResponse(makeDualConfig())
      if (input.includes('bocha')) return new Response('server error', { status: 500 })
      if (input.includes('qianfan')) {
        qianfanBody = String(init?.body ?? '')
        return jsonResponse({
          references: [{ url: 'https://qianfan.example.com/1', title: '千帆兜底', content: '兜底正文', date: '2026-12-24' }],
        })
      }
      throw new Error(`unexpected ${input}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      logWarn: (message, event) => { logs.push({ message, event }) },
    })

    const result = await provider.search({ query: longQuery, maxResults: 6 })
    expect(result).toEqual({
      truncated: false,
      sources: [{ url: 'https://qianfan.example.com/1', title: '千帆兜底', snippet: '兜底正文', publishedAt: '2026-12-24' }],
    })
    expect(JSON.parse(qianfanBody)).toEqual({
      messages: [{ role: 'user', content: `${'太'.repeat(70)}🔥✨` }],
      search_source: 'baidu_search_v2',
      resource_type_filter: [{ type: 'web', top_k: 6 }],
    })
    expect(logs).toHaveLength(1)
    expect(logs[0]!.event).toMatchObject({
      stage: 'provider_search',
      provider: 'bocha',
      reason: 'http_500',
      failingOver: true,
    })

    // Also verify Bocha 429 fails over to Qianfan.
    logs.length = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.includes('bocha')) return new Response('rate limit', { status: 429 })
      return jsonResponse({ references: [{ url: 'https://qianfan.example.com/2', title: '429兜底', content: 'ok' }] })
    }))
    const after429 = await provider.search({ query: 'q-429' })
    expect(after429.sources[0]?.title).toBe('429兜底')
    expect(logs[0]!.event).toMatchObject({ stage: 'provider_search', provider: 'bocha', reason: 'http_429', failingOver: true })

    // Also verify Bocha timeout fails over to Qianfan.
    logs.length = 0
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      if (input.endsWith('/web-search/config')) return Promise.resolve(jsonResponse(makeDualConfig()))
      if (input.includes('bocha')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
      }
      return Promise.resolve(jsonResponse({
        references: [{ url: 'https://qianfan.example.com/timeout', title: '超时兜底', content: 'ok' }],
      }))
    }))
    const timeoutProvider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      providerTimeoutMs: 25,
      logWarn: (message, event) => { logs.push({ message, event }) },
    })
    const pending = timeoutProvider.search({ query: 'timeout-failover' })
    await vi.advanceTimersByTimeAsync(30)
    const timeoutResult = await pending
    expect(timeoutResult.sources[0]?.title).toBe('超时兜底')
    expect(logs[0]!.event).toMatchObject({ stage: 'provider_search', provider: 'bocha', reason: 'timeout', failingOver: true })
  })

  it('fails over from Qianfan primary to Bocha backup on Qianfan business error', async () => {
    const called: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      called.push(input)
      if (input.endsWith('/web-search/config')) {
        return jsonResponse(makeDualConfig({
          primary: 'qianfan',
          providers: [
            { id: 'qianfan', baseUrl: 'https://qianfan.baidubce.com/v2/ai_search/web_search', apiKey: QIANFAN_KEY },
            { id: 'bocha', baseUrl: 'https://api.bocha.cn/v1/web-search', apiKey: BOCHA_KEY },
          ],
        }))
      }
      if (input.includes('qianfan')) {
        return jsonResponse({ error_code: 18, error_msg: 'Open api qps request limit reached' })
      }
      return jsonResponse({
        code: 200,
        data: { webPages: { value: [{ url: 'https://bocha.example.com/fallback', name: '博查备选', summary: '成功' }] } },
      })
    }))

    const logs: HubSearchDiagnosticEvent[] = []
    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      logWarn: (_msg, event) => { logs.push(event) },
    })
    const result = await provider.search({ query: '千帆主备切换' })
    expect(result.sources[0]?.title).toBe('博查备选')
    expect(called.map(u => new URL(u).hostname)).toEqual(['localhost', 'qianfan.baidubce.com', 'api.bocha.cn'])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ stage: 'provider_search', provider: 'qianfan', reason: 'biz_error', failingOver: true })
  })

  it('returns rate-limited message when all providers hit 429 and sanitized generic message + logs on total failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) return jsonResponse(makeDualConfig())
      return new Response('too many requests', { status: 429 })
    }))
    const provider429 = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
    })
    await expect(provider429.search({ query: 'rate-limited' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.rateLimited,
    })

    const loggedLines: string[] = []
    const loggedEvents: HubSearchDiagnosticEvent[] = []
    const secretQuery = '机密查询-confidential-query-999'
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) return jsonResponse(makeDualConfig())
      if (input.includes('bocha')) {
        const netErr = new TypeError(`fetch failed for ${BOCHA_KEY} ${FAKE_TOKEN} ${secretQuery}`)
        ;(netErr as Error & { cause?: unknown }).cause = Object.assign(new Error(`connect ECONNREFUSED ${BOCHA_KEY}`), { code: 'ECONNREFUSED' })
        throw netErr
      }
      return new Response(`{"error":"bad key ${QIANFAN_KEY}"}`, { status: 502 })
    }))

    const providerFail = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      logWarn: (message, event) => {
        loggedLines.push(message)
        loggedEvents.push(event)
      },
    })
    const caught = await providerFail.search({ query: secretQuery }).catch((err: unknown) => err) as {
      code?: string
      message?: string
      cause?: unknown
    }
    expect(caught.code).toBe('WEB_PROVIDER_ERROR')
    expect(caught.message).toBe(HUB_SEARCH_ERROR_MESSAGES.generic)
    expect(caught.cause).toBeUndefined()
    expect(loggedEvents).toHaveLength(2)
    expect(loggedEvents[0]).toMatchObject({
      stage: 'provider_search',
      provider: 'bocha',
      reason: 'TypeError(ECONNREFUSED)',
      failingOver: true,
    })
    expect(loggedEvents[1]).toMatchObject({
      stage: 'provider_search',
      provider: 'qianfan',
      reason: 'http_502',
      failingOver: false,
    })
    const allLogs = loggedLines.join('\n')
    for (const secret of [BOCHA_KEY, QIANFAN_KEY, FAKE_TOKEN, secretQuery, 'Bearer']) {
      expect(allLogs).not.toContain(secret)
      expect(caught.message).not.toContain(secret)
    }
  })

  it('self-heals rotated API key on upstream 401/403 when cache age >= 10s, bounded to 1 forced refresh', async () => {
    let currentTime = 50_000
    let configCalls = 0
    let bochaAuthHeaders: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/web-search/config')) {
        configCalls += 1
        const key = configCalls === 1 ? BOCHA_KEY : BOCHA_KEY_ROTATED
        return jsonResponse({
          enabled: true,
          primary: 'bocha',
          providers: [{ id: 'bocha', baseUrl: 'https://api.bocha.cn/v1/web-search', apiKey: key }],
        })
      }
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      bochaAuthHeaders.push(auth)
      if (auth === `Bearer ${BOCHA_KEY}`) {
        return new Response('unauthorized', { status: 401 })
      }
      return jsonResponse({
        code: 200,
        data: { webPages: { value: [{ url: 'https://bocha.example.com/healed', name: '自愈成功', summary: '新密钥生效' }] } },
      })
    }))

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      now: () => currentTime,
    })

    // First call populates cache at t = 50_000 (bocha returns 401 on fresh fetch -> no immediate refresh loop!).
    await expect(provider.search({ query: 'initial-401' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.generic,
    })
    expect(configCalls).toBe(1)

    // Within 10s (t = 55_000, age = 5s) -> still no forced refresh.
    currentTime += 5_000
    await expect(provider.search({ query: 'too-soon-401' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.generic,
    })
    expect(configCalls).toBe(1)

    // Past 10s (t = 61_000, age = 11s) -> 401 triggers 1 forced refresh, picks up rotated key, retries & succeeds!
    currentTime += 6_000
    bochaAuthHeaders = []
    const healed = await provider.search({ query: 'healed-query' })
    expect(configCalls).toBe(2)
    expect(bochaAuthHeaders).toEqual([`Bearer ${BOCHA_KEY}`, `Bearer ${BOCHA_KEY_ROTATED}`])
    expect(healed.sources[0]?.title).toBe('自愈成功')

    // Verify 403 also self-heals at most once even if rotated key still returns 403 (no infinite loop).
    currentTime += 20_000
    let refreshCount = 0
    let upstream403Calls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) {
        refreshCount += 1
        return jsonResponse({
          enabled: true,
          primary: 'bocha',
          providers: [{ id: 'bocha', baseUrl: 'https://api.bocha.cn/v1/web-search', apiKey: `sk-rotated-${refreshCount}` }],
        })
      }
      upstream403Calls += 1
      return new Response('forbidden', { status: 403 })
    }))
    await expect(provider.search({ query: 'persistent-403' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.generic,
    })
    expect(refreshCount).toBe(1)
    expect(upstream403Calls).toBe(2)
  })

  it('deduplicates concurrent 401 self-heal refreshes and surfaces WEB_MISSING_CREDENTIAL if refresh returns 401', async () => {
    let currentTime = 100_000
    let configCalls = 0
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>(resolvePromise => { releaseRefresh = resolvePromise })

    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/web-search/config')) {
        configCalls += 1
        if (configCalls === 2) await refreshGate
        const key = configCalls === 1 ? BOCHA_KEY : BOCHA_KEY_ROTATED
        return jsonResponse({
          enabled: true,
          primary: 'bocha',
          providers: [{ id: 'bocha', baseUrl: 'https://api.bocha.cn/v1/web-search', apiKey: key }],
        })
      }
      const auth = new Headers(init?.headers).get('authorization')
      if (auth === `Bearer ${BOCHA_KEY}`) return new Response('unauthorized', { status: 401 })
      return jsonResponse({
        code: 200,
        data: { webPages: { value: [{ url: 'https://ok.example.com/dedup', name: '并发自愈', summary: 'ok' }] } },
      })
    }))

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      now: () => currentTime,
    })

    // Seed cache at t = 100_000.
    await expect(provider.search({ query: 'seed' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(configCalls).toBe(1)

    // Advance past 10s and fire 2 concurrent queries hitting 401 -> only 1 SkillHub refresh request is sent.
    currentTime += 15_000
    const pending = Promise.all([
      provider.search({ query: 'q1' }),
      provider.search({ query: 'q2' }),
    ])
    await vi.waitFor(() => expect(configCalls).toBe(2))
    releaseRefresh()
    const [r1, r2] = await pending
    expect(configCalls).toBe(2)
    expect(r1.sources[0]?.title).toBe('并发自愈')
    expect(r2.sources[0]?.title).toBe('并发自愈')

    // If SkillHub itself returns 401 during self-heal refresh -> clear cache and throw WEB_MISSING_CREDENTIAL.
    currentTime += 15_000
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) return new Response('session expired', { status: 401 })
      return new Response('unauthorized', { status: 401 })
    }))
    await expect(provider.search({ query: 'session-expired-on-refresh' })).rejects.toMatchObject({
      code: 'WEB_MISSING_CREDENTIAL',
      message: HUB_SEARCH_ERROR_MESSAGES.auth,
    })
  })

  it('enforces config fetch timeout and logs stage=config_fetch reason=timeout', async () => {
    vi.useFakeTimers()
    const logs: HubSearchDiagnosticEvent[] = []
    vi.stubGlobal('fetch', vi.fn((_input: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    })))
    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      configTimeoutMs: 25,
      logWarn: (_msg, event) => { logs.push(event) },
    })
    const pending = provider.search({ query: 'slow-config' })
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.generic,
    })
    await vi.advanceTimersByTimeAsync(30)
    await assertion
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({
      stage: 'config_fetch',
      reason: 'timeout',
      requestId: expect.stringMatching(/^[A-Za-z0-9._-]{8,64}$/),
      failingOver: false,
    })
  })

  it('sends X-Request-Id on config fetch, prefers server X-Request-Id response header, and logs redacted bounded JSON error summaries without leaking to WebError', async () => {
    const logged: Array<{ message: string; event: HubSearchDiagnosticEvent }> = []
    let sentRequestId: string | null = null
    const leakedApiKey = 'sk-web-search-upstream-secret-999999'

    vi.stubGlobal('fetch', vi.fn(async (_input: string, init?: RequestInit) => {
      sentRequestId = new Headers(init?.headers).get('x-request-id')
      return new Response(JSON.stringify({
        code: 'SEARCH_CFG_500',
        message: `Hub config failed for Bearer ${FAKE_TOKEN} key=${leakedApiKey} ${'x'.repeat(220)}`,
        traceId: 'trace-ws-500',
        secretDump: 'MUST_NOT_APPEAR_IN_LOGS',
      }), {
        status: 500,
        headers: {
          'content-type': 'application/json',
          'x-request-id': 'srv-ws-req-0001',
        },
      })
    }))

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'https://isp.tpasset.com', token: FAKE_TOKEN }),
      logWarn: (message, event) => { logged.push({ message, event }) },
    })

    const err = await provider.search({ query: 'trace-test' }).catch(e => e)
    expect(err).toMatchObject({ code: 'WEB_PROVIDER_ERROR', message: HUB_SEARCH_ERROR_MESSAGES.generic })
    expect(JSON.stringify(err)).not.toContain('SEARCH_CFG_500')
    expect(JSON.stringify(err)).not.toContain('MUST_NOT_APPEAR_IN_LOGS')
    expect(JSON.stringify(err)).not.toContain(FAKE_TOKEN)
    expect(sentRequestId).toMatch(/^[A-Za-z0-9._-]{8,64}$/)

    expect(logged).toHaveLength(1)
    expect(logged[0]?.event).toMatchObject({
      stage: 'config_fetch',
      reason: 'http_500',
      requestId: 'srv-ws-req-0001',
      traceId: 'trace-ws-500',
      serverCode: 'SEARCH_CFG_500',
      failingOver: false,
    })
    expect(logged[0]!.event.serverMsg!.length).toBeLessThanOrEqual(160)
    expect(logged[0]!.message).toContain('requestId=srv-ws-req-0001')
    expect(logged[0]!.message).toContain('traceId=trace-ws-500')
    expect(logged[0]!.message).toContain('serverCode=SEARCH_CFG_500')
    expect(logged[0]!.message).not.toContain(FAKE_TOKEN)
    expect(logged[0]!.message).not.toContain(leakedApiKey)
    expect(logged[0]!.message).not.toContain('MUST_NOT_APPEAR_IN_LOGS')
  })

  it('honors AbortSignal cancellation during config fetch and provider calls without failing over', async () => {
    let providerCalls = 0
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      if (input.endsWith('/web-search/config')) {
        return Promise.resolve(jsonResponse(makeDualConfig()))
      }
      providerCalls += 1
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
    }))

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
    })

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(provider.search({ query: 'aborted' }, preAborted.signal)).rejects.toMatchObject({
      code: 'WEB_ABORTED',
      message: HUB_SEARCH_ERROR_MESSAGES.aborted,
    })
    expect(providerCalls).toBe(0)

    const caller = new AbortController()
    const inFlight = provider.search({ query: 'in-flight' }, caller.signal)
    setTimeout(() => caller.abort(), 5)
    await expect(inFlight).rejects.toMatchObject({
      code: 'WEB_ABORTED',
      message: HUB_SEARCH_ERROR_MESSAGES.aborted,
    })
    expect(providerCalls).toBe(1)
  })
})

describe('legacy web settings migration, host apply, and zero disk secret storage', () => {
  it('migrates retired searchProvider and fetchProvider overrides without touching unrelated fields', () => {
    for (const legacy of ['deepseek-official', 'deepseek-search-api', 'bocha', 'baidu']) {
      expect(buildLegacyWebMigrationOps({ searchProvider: legacy, fetchProvider: 'http' }, {})).toEqual([
        { op: 'set', path: ['searchProvider'], value: 'tpcowork-hub' },
      ])
    }
    expect(buildLegacyWebMigrationOps(
      { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' },
      {},
    )).toEqual([
      { op: 'set', path: ['searchProvider'], value: 'tpcowork-hub' },
      { op: 'set', path: ['fetchProvider'], value: 'http' },
    ])
    expect(buildLegacyWebMigrationOps({ searchProvider: 'tpcowork-hub', fetchProvider: 'http' }, {})).toEqual([])
    expect(buildLegacyWebMigrationOps(undefined, { searchProvider: 'deepseek-official', fetchProvider: 'http' })).toEqual([
      { op: 'set', path: ['searchProvider'], value: 'tpcowork-hub' },
    ])
  })

  it('retries once on SETTINGS_CONFLICT and skips writes when already migrated', async () => {
    let revision = 3
    const mutate = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' }))
      .mockResolvedValueOnce(undefined)
    const describeSettings = vi.fn(() => {
      const current = revision++
      return [{ ns: 'web', revision: current, user: { searchProvider: 'bocha', fetchProvider: 'http' }, value: {} }]
    })
    const ctx = {
      get: (key: string) => (key === 'settings' ? { describe: describeSettings, mutate } : undefined),
      logger: { warn: vi.fn() },
    } as never
    expect(await migrateLegacyWebSettings(ctx)).toBe(true)
    expect(mutate).toHaveBeenCalledTimes(2)
    expect(mutate).toHaveBeenNthCalledWith(1, 'web', [{ op: 'set', path: ['searchProvider'], value: 'tpcowork-hub' }], 3)
    expect(mutate).toHaveBeenNthCalledWith(2, 'web', [{ op: 'set', path: ['searchProvider'], value: 'tpcowork-hub' }], 4)

    const noopMutate = vi.fn()
    const cleanCtx = {
      get: () => ({ describe: () => [{ ns: 'web', revision: 1, user: { searchProvider: 'tpcowork-hub', fetchProvider: 'http' }, value: {} }], mutate: noopMutate }),
    } as never
    expect(await migrateLegacyWebSettings(cleanCtx)).toBe(false)
    expect(noopMutate).not.toHaveBeenCalled()
  })

  it('registers tpcowork-hub, never writes keys to credentials/settings, clears cache on session updates, and migrates settings', async () => {
    expect('Config' in HostModule).toBe(false)
    const registered: WebSearchProvider[] = []
    const mutate = vi.fn(async () => undefined)
    const modifyRecord = vi.fn()
    const warn = vi.fn()
    const listeners = new Map<string, Array<(key: string) => void>>()
    let resolveLoader!: () => void
    const loaderReady = new Promise<void>(resolvePromise => { resolveLoader = resolvePromise })
    const credentials = {
      readRecord: vi.fn(async () => ({
        kind: 'grant',
        payload: { endpoint: 'http://localhost:8080', token: FAKE_TOKEN },
      })),
      modifyRecord,
    }
    const settings = {
      describe: () => [{ ns: 'web', revision: 7, user: { searchProvider: 'deepseek-official', fetchProvider: 'deepseek-fetch-api' }, value: {} }],
      mutate,
    }
    const ctx = {
      web: { registerSearchProvider: (provider: WebSearchProvider) => { registered.push(provider); return () => {} } },
      get: (key: string) => (key === 'settings' ? settings : key === 'credentials' ? credentials : undefined),
      on: (event: string, listener: (key: string) => void) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {}
      },
      effect: (fn: () => () => void) => { fn() },
      inject: (_deps: readonly string[], callback: (scope: never) => void) => { callback(ctx as never) },
      root: { loader: { await: () => loaderReady } },
      logger: { warn },
    } as never

    apply(ctx)
    expect(registered.map(p => p.id)).toEqual([HUB_SEARCH_PROVIDER_ID])
    expect(mutate).not.toHaveBeenCalled()

    let configCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.endsWith('/web-search/config')) {
        configCalls += 1
        return jsonResponse(makeDualConfig())
      }
      if (input.includes('bocha')) return new Response('err', { status: 500 })
      return jsonResponse({ references: [{ url: 'https://ok.example.com', title: 'OK', content: 'body' }] })
    }))

    await registered[0]!.search({ query: 'cache-before-event' })
    expect(configCalls).toBe(1)
    expect(modifyRecord).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('stage=provider_search')
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(BOCHA_KEY)
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(FAKE_TOKEN)

    // Session credential update clears in-memory cache immediately.
    for (const listener of listeners.get('credentials/record-updated') ?? []) {
      listener(HUB_SESSION_CREDENTIAL_KEY)
    }
    await registered[0]!.search({ query: 'cache-after-event' })
    expect(configCalls).toBe(2)

    resolveLoader()
    await vi.waitFor(() => expect(mutate).toHaveBeenCalledWith('web', [
      { op: 'set', path: ['searchProvider'], value: 'tpcowork-hub' },
      { op: 'set', path: ['fetchProvider'], value: 'http' },
    ], 7))
  })

  it('ships cordis.patch.yml keeping fetchProvider:http and disabling DeepSeek search plugins and settings page', async () => {
    const patchPath = resolve(fileURLToPath(new URL('..', import.meta.url)), 'cordis.patch.yml')
    const patch = await readFile(patchPath, 'utf8')
    expect(patch).toContain('searchProvider: tpcowork-hub')
    expect(patch).toContain('fetchProvider: http')
    expect(patch).toContain('- id: web-search-deepseek\n  disabled: true')
    expect(patch).toContain('- id: web-deepseek-api\n  disabled: true')
    expect(patch).toContain('- id: ui-settings-web-search\n  disabled: true')
  })
})
