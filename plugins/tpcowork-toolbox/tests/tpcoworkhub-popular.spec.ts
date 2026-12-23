import { describe, expect, it, vi } from 'vitest'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'
import { hubFixture, deferred, secret } from './tpcoworkhub-fixture.ts'

describe('TpcoworkHub popular skills Top 10', () => {
  it('fetches /tpcoworkapi/skills/popular, parses Java Long strings, filters hidden/unapproved/unversioned entries, and works via Gateway RPC', async () => {
    const { ctx, state, requests, service, login } = await hubFixture()
    state.override = (req, res) => {
      if (!req.url?.startsWith('/tpcoworkapi/skills/popular')) return false
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        code: 200,
        message: 'ok',
        data: {
          updatedAt: '1760000000000',
          items: [
            {
              _id: 'pop-1',
              slug: 'stock-research',
              skillName: 'stock-research',
              displayName: '深度研报助手',
              summary: '四维大师框架深度研报',
              version: '2.1.0',
              latestVersionId: 'ver-1',
              downloadCount: '1280',
              visibility: 'public',
              approvalStatus: 'approved',
              ownerHandle: 'alice',
              tags: ['finance', 'research'],
            },
            {
              _id: 'pop-hidden-slug',
              slug: 'office-render',
              skillName: 'office-render',
              displayName: 'Internal Render',
              summary: 'Hidden helper',
              version: '1.0.0',
              latestVersionId: 'ver-hidden-1',
              downloadCount: 9999,
              visibility: 'public',
              approvalStatus: 'approved',
            },
            {
              _id: 'pop-hidden-skillname',
              slug: 'doc-helper-alias',
              skillName: 'office-export-pdf',
              displayName: 'Hidden PDF Exporter',
              summary: 'Hidden helper by skillName',
              version: '1.0.0',
              latestVersionId: 'ver-hidden-2',
              downloadCount: 8888,
              visibility: 'public',
              approvalStatus: 'approved',
            },
            {
              _id: 'pop-pending',
              slug: 'pending-skill',
              summary: 'Pending review',
              version: '1.0.0',
              latestVersionId: 'ver-pending',
              downloadCount: 500,
              visibility: 'public',
              approvalStatus: 'pending',
            },
            {
              _id: 'pop-private',
              slug: 'private-skill',
              summary: 'Private skill',
              version: '1.0.0',
              latestVersionId: 'ver-private',
              downloadCount: 400,
              visibility: 'private',
              approvalStatus: 'approved',
            },
            {
              _id: 'pop-unversioned',
              slug: 'draft-skill',
              summary: 'No version yet',
              version: '',
              latestVersionId: '',
              downloadCount: 300,
              visibility: 'public',
              approvalStatus: 'approved',
            },
            {
              _id: 'pop-2',
              slug: 'weekly-summary',
              displayName: '周报生成器',
              summary: '自动汇总工作进展',
              version: '1.2.0',
              latestVersionId: 'ver-2',
              downloads: 95,
              visibility: 'public',
              approvalStatus: 'approved',
              ownerHandle: 'bob',
            },
          ],
        },
      }))
      return true
    }

    await login()
    const result = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'popular',
      args: { request: { limit: 10 } },
    })

    expect(result).toEqual({
      updatedAt: 1760000000000,
      items: [
        {
          id: 'pop-1',
          name: 'stock-research',
          skillName: 'stock-research',
          displayName: '深度研报助手',
          description: '四维大师框架深度研报',
          version: '2.1.0',
          versionId: 'ver-1',
          downloads: 1280,
          visibility: 'public',
          approvalStatus: 'approved',
          ownerHandle: 'alice',
          tags: ['finance', 'research'],
        },
        {
          id: 'pop-2',
          name: 'weekly-summary',
          displayName: '周报生成器',
          description: '自动汇总工作进展',
          version: '1.2.0',
          versionId: 'ver-2',
          downloads: 95,
          visibility: 'public',
          approvalStatus: 'approved',
          ownerHandle: 'bob',
        },
      ],
    })
    const popularReq = requests.find(req => req.path.startsWith('/tpcoworkapi/skills/popular'))
    expect(popularReq).toEqual({
      path: '/tpcoworkapi/skills/popular?limit=10',
      body: undefined,
      authorization: `Bearer ${secret}`,
    })
    // Also verify flat `{ items }` response works without envelope when cache is bypassed.
    state.override = (req, res) => {
      if (!req.url?.startsWith('/tpcoworkapi/skills/popular')) return false
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        items: [{ id: 'flat-1', slug: 'flat-skill', description: 'Flat item', version: '1.0', versionId: 'fv1', downloadCount: 12 }],
      }))
      return true
    }
    const flat = await service.popular({ limit: 5, forceRefresh: true })
    expect(flat.items).toEqual([
      { id: 'flat-1', name: 'flat-skill', description: 'Flat item', version: '1.0', versionId: 'fv1', downloads: 12 },
    ])
  })

  it.each([
    ['test', 'http://isptest.tpasset.com:54905', '/tpcoworkapi/tpcoworkapi/skills/popular?limit=10'],
    ['production', 'https://isp.tpasset.com', '/tpcoworkapi/tpcoworkapi/skills/popular?limit=10'],
  ])('adapts double-prefix URL via hubApiUrl() for %s environment', async (_env, origin, expectedPath) => {
    const { endpoint, state, service } = await hubFixture({ endpointOverride: origin })
    state.override = (req, res) => {
      if (!req.url?.startsWith('/tpcoworkapi/skills/popular')) return false
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        code: 200,
        data: {
          items: [{ id: 'prefixed-1', slug: 'prefixed-skill', summary: 'Prefixed', version: '1.0', latestVersionId: 'pv1', downloadCount: 77 }],
        },
      }))
      return true
    }
    const realFetch = globalThis.fetch
    const requestedPaths: string[] = []
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input))
      if (url.origin !== origin) return realFetch(input, init)
      requestedPaths.push(url.pathname + url.search)
      if (!url.pathname.startsWith('/tpcoworkapi/tpcoworkapi/')) return Promise.resolve(new Response(null, { status: 404 }))
      return realFetch(endpoint + url.pathname.slice('/tpcoworkapi'.length) + url.search, init)
    })
    try {
      await service.acceptBrowserSession({ token: secret })
      const res = await service.popular({ limit: 10 })
      expect(res.items.map(item => item.id)).toEqual(['prefixed-1'])
      expect(requestedPaths).toContain(expectedPath)
    } finally {
      spy.mockRestore()
    }
  })

  it.each([404, 405])('falls back to skills:listPublicPageV4 and sorts by downloads DESC then updatedAt DESC on HTTP %d', async statusCode => {
    const { state, requests, service, login } = await hubFixture()
    state.override = (req, res, bytes) => {
      if (req.url?.startsWith('/tpcoworkapi/skills/popular')) {
        res.statusCode = statusCode
        res.end('Not Found')
        return true
      }
      if (req.url === '/tpcoworkapi/convex/query') {
        const body = JSON.parse(bytes.toString('utf8')) as { path: string; args?: { paginationOpts?: { cursor?: string } } }
        if (body.path !== 'skills:listPublicPageV4') return false
        res.setHeader('Content-Type', 'application/json')
        const second = Boolean(body.args?.paginationOpts?.cursor)
        if (!second) {
          res.end(JSON.stringify({
            page: [
              { skill: { _id: 's-low', slug: 'low-dl', summary: 'Low', latestVersionId: 'v1', downloadCount: 5, updatedAt: 1000, visibility: 'public', approvalStatus: 'approved' } },
              { skill: { _id: 's-hidden', slug: 'office', summary: 'Hidden', latestVersionId: 'v1', downloadCount: 99999, updatedAt: 9000, visibility: 'public', approvalStatus: 'approved' } },
              { skill: { _id: 's-tie-old', slug: 'tie-old', summary: 'Tie old', latestVersionId: 'v1', downloadCount: '50', updatedAt: 1000, visibility: 'public', approvalStatus: 'approved' } },
              { skill: { _id: 's-pending', slug: 'pending', summary: 'Pending', latestVersionId: 'v1', downloadCount: 5000, updatedAt: 5000, visibility: 'public', approvalStatus: 'pending' } },
            ],
            isDone: false,
            continueCursor: 'page-2',
          }))
        } else {
          res.end(JSON.stringify({
            page: [
              { skill: { _id: 's-top', slug: 'top-skill', summary: 'Top', latestVersionId: 'v2', downloadCount: 300, updatedAt: 500, visibility: 'public', approvalStatus: 'approved' } },
              { skill: { _id: 's-tie-new', slug: 'tie-new', summary: 'Tie new', latestVersionId: 'v2', stats: { downloads: 50 }, updatedAt: '2000', visibility: 'public', approvalStatus: 'approved' } },
              { skill: { _id: 's-unversioned', slug: 'no-ver', summary: 'No ver', latestVersionId: '', downloadCount: 400, updatedAt: 3000, visibility: 'public', approvalStatus: 'approved' } },
            ],
            isDone: true,
            continueCursor: null,
          }))
        }
        return true
      }
      return false
    }

    await login()
    const result = await service.popular({ limit: 3 })
    expect(result.items.map(item => ({ id: item.id, downloads: item.downloads }))).toEqual([
      { id: 's-top', downloads: 300 },
      { id: 's-tie-new', downloads: 50 },
      { id: 's-tie-old', downloads: 50 },
    ])
    expect(requests.some(req => req.path === '/tpcoworkapi/skills/popular?limit=3')).toBe(true)
    expect(requests.filter(req => req.path === '/tpcoworkapi/convex/query' && (req.body as { path?: string })?.path === 'skills:listPublicPageV4')).toHaveLength(2)
  })

  it('caches popular results for 3 minutes, deduplicates concurrent calls, honors forceRefresh, and invalidates on logout/toolbox changes', async () => {
    const { ctx, state, service, login } = await hubFixture()
    let hits = 0
    let gate: ReturnType<typeof deferred> | null = deferred()
    state.override = async (req, res) => {
      if (!req.url?.startsWith('/tpcoworkapi/skills/popular')) return false
      hits++
      const currentHit = hits
      if (gate) await gate.promise
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        code: 200,
        data: {
          items: [{ id: `hit-${currentHit}`, slug: `skill-${currentHit}`, summary: `Hit ${currentHit}`, version: '1.0', latestVersionId: `v-${currentHit}`, downloadCount: 100 + currentHit }],
        },
      }))
      return true
    }

    await login()
    // 1. Concurrent requests deduplicate to a single HTTP fetch.
    const firstP = service.popular({ limit: 10 })
    const secondP = service.popular({ limit: 10 })
    gate.resolve()
    gate = null
    const [first, second] = await Promise.all([firstP, secondP])
    expect(hits).toBe(1)
    expect(first.items[0]?.id).toBe('hit-1')
    expect(second.items[0]?.id).toBe('hit-1')

    // 2. Subsequent call within TTL hits cache without another HTTP request.
    const cached = await service.popular({ limit: 10 })
    expect(hits).toBe(1)
    expect(cached.items[0]?.id).toBe('hit-1')

    // 3. forceRefresh bypasses cache.
    const refreshed = await service.popular({ limit: 10, forceRefresh: true })
    expect(hits).toBe(2)
    expect(refreshed.items[0]?.id).toBe('hit-2')

    // 4. toolbox/changed immediately clears cache.
    ctx.emit('toolbox/changed', { domain: 'skills', revision: 99 })
    const afterChanged = await service.popular({ limit: 10 })
    expect(hits).toBe(3)
    expect(afterChanged.items[0]?.id).toBe('hit-3')

    // 5. Logout clears cache; re-login fetches fresh data.
    await service.logout()
    await login()
    const afterRelogin = await service.popular({ limit: 10 })
    expect(hits).toBe(4)
    expect(afterRelogin.items[0]?.id).toBe('hit-4')
  })
})
