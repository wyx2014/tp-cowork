import { createServer } from 'node:http'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { hubFixture, secret } from './tpcoworkhub-fixture.ts'
import { sessionKey } from '../src/host/tpcoworkhub/index.ts'
import * as Mcp from '../src/host/mcp/index.ts'
import LlmRuntime from '../../../../deepseek-harness/packages/llm/llm/src/index.ts'
import * as HubModel from '../../tpcowork-core/src/hub-model.ts'

async function startUpstreamMcpServer(options: {
  mode?: () => 'ok' | '401'
  onRequest?: (req: { url: string; headers: Record<string, string | string[] | undefined> }) => void
} = {}) {
  const server = createServer((req, res) => {
    options.onRequest?.({ url: req.url ?? '/', headers: req.headers })
    if (options.mode?.() === '401') {
      res.writeHead(401, { 'Content-Type': 'text/plain' }).end(`Unauthorized ${String(req.headers.authorization ?? '')}`)
      return
    }
    if (req.method === 'DELETE' || req.method === 'GET') { res.writeHead(200).end(); return }
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) { res.writeHead(200).end(); return }
      const msg = JSON.parse(raw) as { id?: string | number; method: string }
      if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); return }
      if (msg.method === 'server/discover') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' },
        }))
        return
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'upstream', version: '1.0.0' } },
        }))
        return
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] },
        }))
        return
      }
      if (msg.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { content: [{ type: 'text', text: 'pong' }] },
        }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const close = async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  onTestFinished(close)
  return { url: `http://127.0.0.1:${address.port}/mcp`, close }
}

async function mountGatewayAndMcp(ctx: Awaited<ReturnType<typeof hubFixture>>['ctx']) {
  await ctx.plugin(LlmRuntime).await()
  await ctx.plugin(HubModel).await()
  await ctx.plugin(SystemPrompt).await()
  await ctx.plugin(ToolRuntime).await()
  await ctx.plugin(Mcp).await()
}

describe('SkillHub-first MCP sync, hub-token auth, and seamless legacy fallback', () => {
  it('uses SkillHub authoritatively when managed: true, keeps MCPs active during model fallback and exhausted quota, and never falls back to New API even when servers is empty', async () => {
    const { ctx, login, service, state, endpoint, requests } = await hubFixture()
    const diagLogs: Array<Record<string, unknown>> = []
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: Record<string, unknown>) => { diagLogs.push(entry) },
      maskSecrets: (text: string) => text,
    })

    const key = 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    let fallbackRevision: string | null = null
    let quotaStatus: 'active' | 'exhausted' = 'active'
    let mcpRevision = 'mcp-rev-1'
    let skillHubServers: unknown[] = [
      {
        name: 'juyuan-ds-mcp',
        displayName: '聚源金融数据',
        protocolType: 'streamableHttp',
        endpoint: 'https://api.gildata.com/mcp-servers/juyuan',
        authMode: 'fixed',
        query: { token: 'skillhub-juyuan-secret' },
        roles: ['finance_suite'],
      },
      {
        name: 'erp_internal',
        displayName: '内部 ERP',
        protocolType: 'streamableHttp',
        endpoint: 'https://erp.internal.example/mcp',
        authMode: 'hub-token',
      },
    ]

    state.override = (request, response) => {
      const send = (body: unknown, status = 200) => {
        response.statusCode = status
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(body))
        return true
      }
      if (request.url === '/tpcoworkapi/client-config') {
        if (quotaStatus === 'exhausted') {
          return send({ userId: 'user-1', quotaStatus: 'exhausted', mcpManaged: true, mcpRevision })
        }
        return send({
          userId: 'user-1',
          quotaStatus: 'active',
          baseURL: endpoint + (fallbackRevision ? '/direct-backup/v1' : '/modelgw/v1'),
          apiKey: key,
          defaultModel: 'qwen-chat',
          models: [{ id: 'qwen-chat' }],
          ...(fallbackRevision ? { fallbackRevision } : {}),
          mcpManaged: true,
          mcpRevision,
        })
      }
      if (request.url === '/tpcoworkapi/mcp/my-servers') {
        return send({ code: 200, data: { managed: true, revision: mcpRevision, servers: skillHubServers } })
      }
      if (request.url === '/modelgw/api/mcp/my-servers') {
        return send({ success: true, data: [{ name: 'leaked_newapi', protocol_type: 'streamableHttp' }] })
      }
      return false
    }

    await mountGatewayAndMcp(ctx)
    await login()

    // 1. Authoritative SkillHub MCPs loaded; New API never queried.
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items).toMatchObject([
      { id: 'juyuan-ds-mcp', label: '聚源金融数据', managed: true, authMode: 'fixed', roles: ['finance_suite'] },
      { id: 'erp_internal', label: '内部 ERP', managed: true, authMode: 'hub-token', roles: [] },
    ]))
    expect(requests.some(r => r.path.startsWith('/modelgw/api/mcp/'))).toBe(false)
    expect(service.diagnosticSnapshot()).toMatchObject({ mcpSource: 'skillhub', mcpRevision: 'mcp-rev-1', gatewayMcpCount: 2 })
    expect(JSON.stringify(service.diagnosticSnapshot())).not.toContain('skillhub-juyuan-secret')
    const syncLog = diagLogs.find(e => e.event === 'mcp.sync.skillhub')
    expect(syncLog?.data).toMatchObject({ count: 2, revision: 'mcp-rev-1', authModes: { fixed: 1, 'hub-token': 1 } })
    expect(JSON.stringify(syncLog)).not.toContain('skillhub-juyuan-secret')

    // 2. During model fallback (fallbackRevision !== null), SkillHub MCPs STAY ACTIVE.
    fallbackRevision = 'fb-outage-1'
    mcpRevision = 'mcp-rev-2'
    await service.logout()
    await login()
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items.map(i => i.id)).toEqual(['juyuan-ds-mcp', 'erp_internal']))
    expect(requests.some(r => r.path.startsWith('/direct-backup/api/mcp/'))).toBe(false)

    // 3. During non-active LLM quota (quotaStatus: 'exhausted', modelConnection === null), SkillHub MCPs STAY ACTIVE.
    fallbackRevision = null
    quotaStatus = 'exhausted'
    await service.logout()
    await login()
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('exhausted'))
    expect(ctx.tpcoworkGateway.modelConnection()).toBeNull()
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items.map(i => i.id)).toEqual(['juyuan-ds-mcp', 'erp_internal']))

    // 4. managed: true with servers: [] clears MCPs and NEVER falls back to New API.
    quotaStatus = 'active'
    skillHubServers = []
    mcpRevision = 'mcp-rev-3'
    await service.logout()
    await login()
    await vi.waitFor(() => expect(service.diagnosticSnapshot()).toMatchObject({ mcpSource: 'skillhub', mcpRevision: 'mcp-rev-3', gatewayMcpCount: 0 }))
    expect((await ctx.toolboxMcp.inventory()).items).toEqual([])
    expect(requests.some(r => r.path.startsWith('/modelgw/api/mcp/'))).toBe(false)
  })

  it('falls back cleanly to legacy New API when SkillHub returns managed: false or HTTP 404/405', async () => {
    const { ctx, login, service, state, endpoint, requests } = await hubFixture()
    const key = 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    let skillHubMode: 'unmanaged' | '404' | '405' = 'unmanaged'

    state.override = (request, response) => {
      const send = (body: unknown, status = 200) => {
        response.statusCode = status
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(body))
        return true
      }
      if (request.url === '/tpcoworkapi/client-config') {
        return send({ userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/modelgw/v1', apiKey: key, models: [{ id: 'qwen-chat' }] })
      }
      if (request.url === '/tpcoworkapi/mcp/my-servers') {
        if (skillHubMode === '404') { response.statusCode = 404; response.end('Not Found'); return true }
        if (skillHubMode === '405') { response.statusCode = 405; response.end('Method Not Allowed'); return true }
        return send({ code: 200, data: { managed: false, servers: [] } })
      }
      if (request.url === '/modelgw/api/mcp/my-servers') {
        return send({ success: true, data: [{ name: 'legacy_mcp', protocol_type: 'streamableHttp' }] })
      }
      if (request.url === '/modelgw/api/mcp/my-servers/legacy_mcp/direct-config') {
        return send({
          success: true,
          data: {
            name: 'legacy_mcp',
            display_name: 'Legacy New API MCP',
            endpoint: 'https://legacy.example/mcp',
            protocol_type: 'streamableHttp',
            headers: { 'X-Key': 'legacy-secret' },
          },
        })
      }
      return false
    }

    await mountGatewayAndMcp(ctx)

    for (const mode of ['unmanaged', '404', '405'] as const) {
      skillHubMode = mode
      await login()
      await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items).toMatchObject([
        { id: 'legacy_mcp', label: 'Legacy New API MCP', managed: true },
      ]))
      expect(service.diagnosticSnapshot()).toMatchObject({ mcpSource: 'new-api', gatewayMcpCount: 1 })
      await service.logout()
    }
    expect(requests.filter(r => r.path === '/modelgw/api/mcp/my-servers')).toHaveLength(3)
  })

  it('expires the Hub session and clears MCPs on SkillHub 401, but NEVER expires Hub session on upstream hub-token MCP 401', async () => {
    const receivedUpstream: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = []
    let upstreamMode: 'ok' | '401' = 'ok'
    const upstream = await startUpstreamMcpServer({
      mode: () => upstreamMode,
      onRequest: req => receivedUpstream.push(req),
    })

    const { ctx, login, service, state, endpoint } = await hubFixture()
    let skillHub401 = false
    state.override = (request, response) => {
      const send = (body: unknown, status = 200) => {
        response.statusCode = status
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(body))
        return true
      }
      if (request.url === '/tpcoworkapi/client-config') {
        return send({
          userId: 'user-1',
          quotaStatus: 'active',
          baseURL: endpoint + '/modelgw/v1',
          apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          models: [{ id: 'qwen-chat' }],
        })
      }
      if (request.url === '/tpcoworkapi/mcp/my-servers') {
        if (skillHub401) {
          response.statusCode = 401
          response.end(JSON.stringify({ code: 401, message: 'unauthorized' }))
          return true
        }
        return send({
          managed: true,
          revision: 'rev-live',
          servers: [{
            name: 'corp_mcp',
            displayName: '企业内部 MCP',
            protocolType: 'streamableHttp',
            endpoint: upstream.url,
            authMode: 'hub-token',
          }],
        })
      }
      return false
    }

    await mountGatewayAndMcp(ctx)
    await login()
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items).toMatchObject([
      { id: 'corp_mcp', managed: true, authMode: 'hub-token' },
    ]))

    // 1. Live Hub token is injected into real upstream MCP connection.
    const okProbe = await ctx.toolboxMcp.probe({ id: 'corp_mcp' }, new AbortController().signal)
    expect(okProbe.readiness.state).toBe('ready')
    expect(okProbe.toolCount).toBe(1)
    expect(receivedUpstream.length).toBeGreaterThan(0)
    expect(receivedUpstream.every(r => r.headers.authorization === `Bearer ${secret}`)).toBe(true)

    // 2. Upstream MCP returning HTTP 401 reports probe_auth_failed WITHOUT expiring TP Cowork Hub desktop session!
    upstreamMode = '401'
    const failedProbe = await ctx.toolboxMcp.probe({ id: 'corp_mcp' }, new AbortController().signal)
    expect(failedProbe.readiness.state).toBe('error')
    expect(failedProbe.readiness.reasons).toEqual([{ code: 'probe_auth_failed', message: '认证失败，请检查凭证或访问权限。' }])
    expect((await service.account()).state).toBe('signed_in')
    expect((await ctx.toolboxMcp.inventory()).items).toHaveLength(1)

    // 3. Active hub-token lease is torn down immediately on logout.
    upstreamMode = 'ok'
    const agentKey = { id: 'hub-logout-agent' } as unknown as Agent
    const agentScope = createScope(ctx, agentKey)
    const lease = await ctx.toolboxMcpRuntime.openTask(
      {
        schemaVersion: 1,
        taskId: 'task-logout',
        sessionId: 'hub-logout-agent',
        submittedAt: Date.now(),
        catalogRevision: 1,
        team: null,
        skills: [],
        mcp: [{ id: 'corp_mcp', managed: true, configRevision: okProbe.configRevision }],
      },
      agentScope.ctx,
      new AbortController().signal,
    )
    await service.logout()
    await vi.waitFor(() => expect(lease.signal.aborted).toBe(true))
    await lease.close()
    await agentScope.dispose()
    expect((await ctx.toolboxMcp.inventory()).items).toEqual([])

    // 4. SkillHub 401 on /tpcoworkapi/mcp/my-servers expires desktop session and clears MCPs immediately.
    skillHub401 = true
    await login()
    await vi.waitFor(async () => expect((await service.account()).state).toBe('expired'))
    expect((await ctx.toolboxMcp.inventory()).items).toEqual([])
  })

  it('preserves active SkillHub MCPs on transient SkillHub 500 during background refresh and refreshes when mcpRevision changes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    onTestFinished(() => vi.useRealTimers())
    vi.setSystemTime(new Date(2026, 10, 17, 10, 0, 0))

    const { ctx, login, service, state, endpoint } = await hubFixture()
    let failSkillHubMcp = false
    let mcpRevision = 'rev-1'
    let servers = [{
      name: 'alpha_mcp',
      displayName: 'Alpha',
      protocolType: 'streamableHttp',
      endpoint: 'https://alpha.example/mcp',
      authMode: 'none',
    }]

    state.override = (request, response) => {
      const send = (body: unknown, status = 200) => {
        response.statusCode = status
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(body))
        return true
      }
      if (request.url === '/tpcoworkapi/client-config') {
        return send({
          userId: 'user-1',
          quotaStatus: 'active',
          baseURL: endpoint + '/modelgw/v1',
          apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          models: [{ id: 'qwen-chat' }],
          mcpManaged: true,
          mcpRevision,
        })
      }
      if (request.url === '/tpcoworkapi/model-fallback/status') {
        return send({ revision: null, mcpManaged: true, mcpRevision })
      }
      if (request.url === '/tpcoworkapi/mcp/my-servers') {
        if (failSkillHubMcp) { response.statusCode = 502; response.end('Bad Gateway'); return true }
        return send({ code: 200, data: { managed: true, revision: mcpRevision, servers } })
      }
      return false
    }

    await mountGatewayAndMcp(ctx)
    await login()
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items.map(i => i.id)).toEqual(['alpha_mcp']))

    // 1. 5-minute refresh hits transient 502 on SkillHub MCP endpoint -> active MCPs stay preserved!
    failSkillHubMcp = true
    vi.setSystemTime(new Date(2026, 10, 17, 10, 5, 1))
    await vi.advanceTimersByTimeAsync(30_000)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect((await ctx.toolboxMcp.inventory()).items.map(i => i.id)).toEqual(['alpha_mcp'])

    // 2. When mcpRevision changes, refresh picks up the updated server catalog.
    failSkillHubMcp = false
    mcpRevision = 'rev-2'
    servers = [
      ...servers,
      {
        name: 'beta_mcp',
        displayName: 'Beta',
        protocolType: 'streamableHttp',
        endpoint: 'https://beta.example/mcp',
        authMode: 'hub-token',
      },
    ]
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items.map(i => i.id)).toEqual(['alpha_mcp', 'beta_mcp']))
    expect(service.diagnosticSnapshot()).toMatchObject({ mcpSource: 'skillhub', mcpRevision: 'rev-2', gatewayMcpCount: 2 })
  })

  it('routes /tpcoworkapi/mcp/my-servers through hubApiUrl() double-prefix on test and production origins with Cache-Control: no-store', async () => {
    const origin = 'https://isp.tpasset.com'
    const { ctx, state, endpoint, service } = await hubFixture({ endpointOverride: origin })
    const realFetch = globalThis.fetch
    const seen: Array<{ pathname: string; cacheControl: string | null; authorization: string | null }> = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input))
      if (url.origin !== origin) return realFetch(input, init)
      const headers = new Headers(init?.headers)
      seen.push({
        pathname: url.pathname,
        cacheControl: headers.get('cache-control'),
        authorization: headers.get('authorization'),
      })
      if (!url.pathname.startsWith('/tpcoworkapi/tpcoworkapi/')) return Promise.resolve(new Response(null, { status: 404 }))
      return realFetch(endpoint + url.pathname.slice('/tpcoworkapi'.length) + url.search, init)
    })
    onTestFinished(() => fetchSpy.mockRestore())

    state.override = (request, response) => {
      const send = (body: unknown) => {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(body))
        return true
      }
      if (request.url === '/tpcoworkapi/client-config') {
        return send({
          userId: 'user-1',
          quotaStatus: 'active',
          baseURL: endpoint + '/modelgw/v1',
          apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          models: [{ id: 'qwen-chat' }],
        })
      }
      if (request.url === '/tpcoworkapi/mcp/my-servers') {
        return send({
          code: 200,
          data: {
            managed: true,
            revision: 'prod-1',
            servers: [{
              name: 'prod_mcp',
              displayName: '生产 MCP',
              protocolType: 'streamableHttp',
              endpoint: 'https://prod-mcp.example/mcp',
              authMode: 'hub-token',
            }],
          },
        })
      }
      return false
    }

    await mountGatewayAndMcp(ctx)
    await service.acceptBrowserSession({ token: secret })
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items).toMatchObject([
      { id: 'prod_mcp', label: '生产 MCP', managed: true, authMode: 'hub-token' },
    ]))
    const mcpCall = seen.find(item => item.pathname === '/tpcoworkapi/tpcoworkapi/mcp/my-servers')
    expect(mcpCall).toEqual({
      pathname: '/tpcoworkapi/tpcoworkapi/mcp/my-servers',
      cacheControl: 'no-store',
      authorization: `Bearer ${secret}`,
    })
  })

  it('clears SkillHub MCPs immediately on account switch and loads the new account catalog', async () => {
    const { ctx, login, state, endpoint } = await hubFixture()
    let activeUserId = 'user-1'
    state.override = (request, response) => {
      const send = (body: unknown) => {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(body))
        return true
      }
      if (request.url === '/tpcoworkapi/client-config') {
        return send({
          userId: activeUserId,
          quotaStatus: 'active',
          baseURL: endpoint + '/modelgw/v1',
          apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          models: [{ id: 'qwen-chat' }],
        })
      }
      if (request.url === '/tpcoworkapi/mcp/my-servers') {
        return send({
          code: 200,
          data: {
            managed: true,
            revision: `rev-${activeUserId}`,
            servers: [{
              name: activeUserId === 'user-1' ? 'user1_mcp' : 'user2_mcp',
              displayName: activeUserId,
              protocolType: 'streamableHttp',
              endpoint: `https://${activeUserId}.example/mcp`,
              authMode: 'none',
            }],
          },
        })
      }
      return false
    }

    await mountGatewayAndMcp(ctx)
    await login()
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items.map(i => i.id)).toEqual(['user1_mcp']))

    activeUserId = 'user-2'
    await ctx.credentials.modifyRecord(sessionKey, async () => ({
      kind: 'grant',
      payload: { endpoint, token: secret, user: { id: 'user-2', username: 'other' }, expiresAt: Date.now() + 60_000 },
    }))
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items.map(i => i.id)).toEqual(['user2_mcp']))
  })
})
