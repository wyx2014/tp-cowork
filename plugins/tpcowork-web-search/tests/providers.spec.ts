/** Unit tests for the SkillHub-proxied web search provider and legacy settings migration. */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { WebSearchProvider } from '@deepseek-ai/dsh-web'
import {
  DEFAULT_HUB_SEARCH_TIMEOUT_MS,
  HUB_SEARCH_ERROR_MESSAGES,
  HUB_SEARCH_PROVIDER_ID,
  HUB_SESSION_CREDENTIAL_KEY,
  HubWebSearchProvider,
  apply,
  buildLegacyWebMigrationOps,
  isSafeServerMessage,
  mapHubSearchResponse,
  migrateLegacyWebSettings,
  readHubSession,
  resolveHubSearchUrl,
} from '../src/host.ts'
import * as HostModule from '../src/host.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const FAKE_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.super-secret-session-token'

describe('resolveHubSearchUrl', () => {
  it('applies gateway prefix rules across local, test, and production hubs without duplicating /tpcoworkapi', () => {
    expect(resolveHubSearchUrl('http://localhost:8080')).toBe('http://localhost:8080/tpcoworkapi/web-search')
    expect(resolveHubSearchUrl('http://localhost:8080/')).toBe('http://localhost:8080/tpcoworkapi/web-search')
    expect(resolveHubSearchUrl('http://isptest.tpasset.com:54905')).toBe(
      'http://isptest.tpasset.com:54905/tpcoworkapi/tpcoworkapi/web-search',
    )
    expect(resolveHubSearchUrl('https://isp.tpasset.com/')).toBe(
      'https://isp.tpasset.com/tpcoworkapi/tpcoworkapi/web-search',
    )
    expect(resolveHubSearchUrl('https://api.isp.tpasset.com')).toBe(
      'https://api.isp.tpasset.com/tpcoworkapi/tpcoworkapi/web-search',
    )
    expect(resolveHubSearchUrl('https://custom-hub.example.com/')).toBe(
      'https://custom-hub.example.com/tpcoworkapi/web-search',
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
      expect(() => resolveHubSearchUrl(bad)).toThrowError(HUB_SEARCH_ERROR_MESSAGES.generic)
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

describe('mapHubSearchResponse', () => {
  it('keeps only valid http/https URLs and maps optional fields plus truncated flag', () => {
    expect(mapHubSearchResponse({
      truncated: true,
      sources: [
        { url: 'https://example.com/a', title: ' Alpha ', snippet: ' Summary ', publishedAt: '2026-12-23' },
        { url: 'http://example.com/b', title: '', snippet: 'Only snippet' },
        { url: 'javascript:alert(1)', title: 'Bad JS' },
        { url: 'file:///etc/passwd', title: 'Bad File' },
        { url: 'not-a-url', title: 'Malformed' },
        null,
      ],
    })).toEqual({
      truncated: true,
      sources: [
        { url: 'https://example.com/a', title: 'Alpha', snippet: 'Summary', publishedAt: '2026-12-23' },
        { url: 'http://example.com/b', snippet: 'Only snippet' },
      ],
    })
    expect(mapHubSearchResponse({ sources: [] })).toEqual({ sources: [], truncated: false })
    expect(() => mapHubSearchResponse({})).toThrowError(HUB_SEARCH_ERROR_MESSAGES.generic)
    expect(() => mapHubSearchResponse('bad')).toThrowError(HUB_SEARCH_ERROR_MESSAGES.generic)
  })
})

describe('HubWebSearchProvider', () => {
  it('posts query and maxResults with Bearer auth and redirect:error', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      sources: [{ url: 'https://news.example.com/1', title: 'News', snippet: 'Body', publishedAt: '2026-12-23' }],
      truncated: false,
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'https://isp.tpasset.com', token: FAKE_TOKEN }),
    })
    expect(provider.id).toBe(HUB_SEARCH_PROVIDER_ID)
    expect(provider.available()).toBe(true)

    const result = await provider.search({ query: '今日财经要闻', maxResults: 5 })
    expect(result).toEqual({
      sources: [{ url: 'https://news.example.com/1', title: 'News', snippet: 'Body', publishedAt: '2026-12-23' }],
      truncated: false,
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://isp.tpasset.com/tpcoworkapi/tpcoworkapi/web-search',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${FAKE_TOKEN}`,
          'content-type': 'application/json',
          'user-agent': 'tpcowork-web-search/0.1.0',
        },
        body: JSON.stringify({ query: '今日财经要闻', maxResults: 5 }),
      }),
    )

    await provider.search({ query: '默认条数' })
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ body: JSON.stringify({ query: '默认条数', maxResults: 8 }) }),
    )
  })

  it('returns gentle Chinese sign-in prompt without calling fetch when logged out', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const provider = new HubWebSearchProvider({ resolveSession: async () => undefined })
    await expect(provider.search({ query: 'test' })).rejects.toMatchObject({
      code: 'WEB_MISSING_CREDENTIAL',
      message: HUB_SEARCH_ERROR_MESSAGES.auth,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('maps 401/429/503/502/network errors to sanitized Chinese messages and preserves safe server messages', async () => {
    const cases: Array<{ response: () => Response; code: string; message: string }> = [
      {
        response: () => new Response(JSON.stringify({ code: 'INVALID_REQUEST', message: '搜索内容过长，请控制在 500 个字符以内。' }), { status: 400 }),
        code: 'WEB_PROVIDER_ERROR',
        message: '搜索内容过长，请控制在 500 个字符以内。',
      },
      {
        response: () => new Response(JSON.stringify({ code: 'UNAUTHORIZED', message: '登录状态已失效，请重新登录后再试。' }), { status: 401 }),
        code: 'WEB_MISSING_CREDENTIAL',
        message: '登录状态已失效，请重新登录后再试。',
      },
      {
        response: () => new Response(JSON.stringify({ message: `Unauthorized Bearer ${FAKE_TOKEN}` }), { status: 401 }),
        code: 'WEB_MISSING_CREDENTIAL',
        message: HUB_SEARCH_ERROR_MESSAGES.auth,
      },
      {
        response: () => new Response(JSON.stringify({ message: '今日搜索次数已达上限，请明天再试。' }), { status: 429 }),
        code: 'WEB_PROVIDER_ERROR',
        message: '今日搜索次数已达上限，请明天再试。',
      },
      {
        response: () => new Response(JSON.stringify({ message: 'Upstream https://secret.example.com/v1 failed sk-1234567890' }), { status: 429 }),
        code: 'WEB_PROVIDER_ERROR',
        message: HUB_SEARCH_ERROR_MESSAGES.rateLimited,
      },
      {
        response: () => new Response('<html><body>503 Service Unavailable</body></html>', { status: 503 }),
        code: 'WEB_PROVIDER_ERROR',
        message: HUB_SEARCH_ERROR_MESSAGES.unavailable,
      },
      {
        response: () => new Response(JSON.stringify({ message: 'Bad gateway http://isptest.tpasset.com:54905' }), { status: 502 }),
        code: 'WEB_PROVIDER_ERROR',
        message: HUB_SEARCH_ERROR_MESSAGES.generic,
      },
      {
        response: () => new Response(JSON.stringify({ code: 'UPSTREAM_TIMEOUT', message: '网页搜索暂时不可用，请稍后再试。' }), { status: 504 }),
        code: 'WEB_PROVIDER_ERROR',
        message: HUB_SEARCH_ERROR_MESSAGES.generic,
      },
      {
        response: () => new Response('not-json', { status: 200 }),
        code: 'WEB_PROVIDER_ERROR',
        message: HUB_SEARCH_ERROR_MESSAGES.generic,
      },
    ]

    for (const item of cases) {
      vi.stubGlobal('fetch', vi.fn(async () => item.response()))
      const provider = new HubWebSearchProvider({
        resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      })
      const caught = await provider.search({ query: 'q' }).catch((error: unknown) => error) as { code?: string; message?: string; cause?: unknown }
      expect(caught.code).toBe(item.code)
      expect(caught.message).toBe(item.message)
      expect(caught.message).not.toContain(FAKE_TOKEN)
      expect(caught.message).not.toContain('http')
      expect(caught.message).not.toContain('sk-')
      expect(caught.message).not.toContain('<html')
      expect(caught.cause).toBeUndefined()
    }

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError(`connect ECONNREFUSED http://192.168.1.1 ${FAKE_TOKEN}`) }))
    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
    })
    await expect(provider.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.generic,
    })
  })

  it('rejects unsafe server error messages cleanly', () => {
    expect(isSafeServerMessage('请求过于频繁，请 1 分钟后重试。', [FAKE_TOKEN])).toBe(true)
    expect(isSafeServerMessage(`invalid ${FAKE_TOKEN}`, [FAKE_TOKEN])).toBe(false)
    expect(isSafeServerMessage('call https://api.vendor.test failed')).toBe(false)
    expect(isSafeServerMessage('Bearer abcdef')).toBe(false)
    expect(isSafeServerMessage('<div>error</div>')).toBe(false)
    expect(isSafeServerMessage('sk-abcdef123456')).toBe(false)
    expect(isSafeServerMessage('x'.repeat(201))).toBe(false)
  })

  it('honors AbortSignal cancellation and enforces request timeout above dual-channel failover', async () => {
    expect(DEFAULT_HUB_SEARCH_TIMEOUT_MS).toBe(30_000)
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = new HubWebSearchProvider({
      resolveSession: async () => ({ endpoint: 'http://localhost:8080', token: FAKE_TOKEN }),
      timeoutMs: 25,
    })

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(provider.search({ query: 'q' }, preAborted.signal)).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(fetchMock).not.toHaveBeenCalled()

    const caller = new AbortController()
    const inFlight = provider.search({ query: 'q' }, caller.signal)
    setTimeout(() => caller.abort(), 5)
    await expect(inFlight).rejects.toMatchObject({ code: 'WEB_ABORTED' })

    vi.useFakeTimers()
    const timeoutPromise = provider.search({ query: 'q' })
    const assertion = expect(timeoutPromise).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: HUB_SEARCH_ERROR_MESSAGES.generic,
    })
    await vi.advanceTimersByTimeAsync(30)
    await assertion
  })
})

describe('legacy web settings migration and host apply', () => {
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
    const describe = vi.fn(() => {
      const current = revision++
      return [{ ns: 'web', revision: current, user: { searchProvider: 'bocha', fetchProvider: 'http' }, value: {} }]
    })
    const ctx = { get: (key: string) => (key === 'settings' ? { describe, mutate } : undefined), logger: { warn: vi.fn() } } as never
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

  it('registers only tpcowork-hub, exposes no Config schema, and runs migration after loader settles', async () => {
    expect('Config' in HostModule).toBe(false)
    const registered: WebSearchProvider[] = []
    const mutate = vi.fn(async () => undefined)
    let resolveLoader!: () => void
    const loaderReady = new Promise<void>(resolve => { resolveLoader = resolve })
    const settings = {
      describe: () => [{ ns: 'web', revision: 7, user: { searchProvider: 'deepseek-official', fetchProvider: 'deepseek-fetch-api' }, value: {} }],
      mutate,
    }
    const ctx = {
      web: { registerSearchProvider: (provider: WebSearchProvider) => { registered.push(provider); return () => {} } },
      get: (key: string) => (key === 'settings' ? settings : undefined),
      effect: (fn: () => () => void) => { fn() },
      inject: (_deps: readonly string[], callback: (scope: never) => void) => { callback(ctx as never) },
      root: { loader: { await: () => loaderReady } },
      logger: { warn: vi.fn() },
    } as never

    apply(ctx)
    expect(registered.map(p => p.id)).toEqual(['tpcowork-hub'])
    expect(mutate).not.toHaveBeenCalled()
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
