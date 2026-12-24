import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isUserInvocable } from '@deepseek-ai/dsh-skill'
import { SessionSkillCatalog } from '@deepseek-ai/dsh-api-session-controller'
import { SessionId } from '@deepseek-ai/dsh-session'
import { hubFixture, deferred, password, sampleFiles, secret } from './tpcoworkhub-fixture.ts'
import { fingerprint, sha256 } from '../src/host/installer/files.ts'
import { sessionKey } from '../src/host/tpcoworkhub/index.ts'
import type { TpcoworkHubApi } from '../src/contracts/tpcoworkhub.ts'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'
import LlmRuntime from '../../../../deepseek-harness/packages/llm/llm/src/index.ts'
import * as PiAi from '../../../../deepseek-harness/packages/llm/llm-pi-ai/src/index.ts'
import * as HubModel from '../../tpcowork-core/src/hub-model.ts'
import * as Mcp from '../src/host/mcp/index.ts'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { assemble } from '../../../../deepseek-harness/packages/llm/llm-pi-ai/tests/assemble.ts'
import { textEvents } from '../../../../deepseek-harness/packages/llm/llm-pi-ai/tests/mock-server.ts'

describe('TpcoworkHub with real HTTP, DSH credentials, Gateway and profile installer', () => {
  it('sends both feedback types to the signed-in Hub while keeping the token in the Host', async () => {
    const { ctx, state, requests, service } = await hubFixture()
    const receipt = '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043'
    const requestId = '30c3d4c1-127f-4403-b2a2-d34885f81ef6'
    const feedbackList = { items: [{ id: receipt, content: 'The task stopped', status: 'new', createdAt: 10 }], total: 1 }
    let uploadedFields: { logStatus?: string; includeLogs?: string; includeSession?: string; archiveBytes?: number } | undefined
    state.override = async (request, response, bytes) => {
      if (!request.url?.startsWith('/tpcoworkapi/feedback/')) return false
      if (request.url.endsWith('/attachments/upload')) {
        const form = await new Request('http://fixture', {
          method: 'POST',
          headers: { 'content-type': request.headers['content-type']! },
          body: new Uint8Array(bytes),
        }).formData()
        const archive = form.get('logArchive')
        uploadedFields = {
          logStatus: String(form.get('logStatus') ?? ''),
          includeLogs: String(form.get('includeLogs') ?? ''),
          includeSession: String(form.get('includeSession') ?? ''),
          archiveBytes: archive instanceof File ? (await archive.arrayBuffer()).byteLength : 0,
        }
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ code: 200, data: { id: receipt, logStatus: 'uploaded', logSizeBytes: uploadedFields.archiveBytes } }))
        return true
      }
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ code: 200, data: request.method === 'GET' ? feedbackList : receipt }))
      return true
    }
    const submit = (request: Parameters<TpcoworkHubApi['submitFeedback']>[0]) => ctx.typertGateway.invoke({
      peer: ownerPeer(ctx), namespace: 'toolboxTpcoworkHub', method: 'submitFeedback', args: { request },
    })
    await service.acceptBrowserSession({ token: secret })
    expect(await submit({ type: 'issue', requestId, content: 'The task stopped', images: [], includeLogs: true, includeSession: false })).toBe(receipt)
    expect(await submit({ type: 'feature', requestId, content: 'Add a shortcut', solution: 'Assign a key' })).toBe(receipt)
    expect(await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx), namespace: 'toolboxTpcoworkHub', method: 'attachFeedbackIssue', args: {
        request: { id: receipt, images: [], logArchive: 'UEsDBBQAAAA=' },
      },
    })).toBe(receipt)
    expect(await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx), namespace: 'toolboxTpcoworkHub', method: 'listFeedbackIssues', args: { request: { page: 1 } },
    })).toEqual(feedbackList)
    const feedbackReqs = requests.filter(request => request.path.startsWith('/tpcoworkapi/feedback/'))
    expect(feedbackReqs).toHaveLength(4)
    expect(feedbackReqs[0]).toMatchObject({
      path: '/tpcoworkapi/feedback/issues',
      authorization: `Bearer ${secret}`,
      body: {
        requestId,
        content: 'The task stopped',
        images: [],
        includeLogs: true,
        includeSession: false,
        arch: expect.any(String),
        osVersion: expect.any(String),
        deviceId: expect.any(String),
      },
    })
    expect(feedbackReqs[1]).toEqual({
      path: '/tpcoworkapi/feedback/feature-requests',
      authorization: `Bearer ${secret}`,
      body: { requestId, content: 'Add a shortcut', solution: 'Assign a key' },
    })
    expect(feedbackReqs[2]?.path).toBe('/tpcoworkapi/feedback/issues/' + receipt + '/attachments/upload')
    expect(feedbackReqs[2]?.authorization).toBe(`Bearer ${secret}`)
    expect(uploadedFields).toEqual({
      logStatus: 'uploaded',
      includeLogs: 'true',
      includeSession: 'false',
      archiveBytes: Buffer.from('UEsDBBQAAAA=', 'base64').byteLength,
    })
    expect(feedbackReqs[3]).toEqual({
      path: '/tpcoworkapi/feedback/issues?page=1',
      authorization: `Bearer ${secret}`,
      body: undefined,
    })
  })

  it.each([
    ['local', 'http://localhost:8080'],
    ['test', 'http://isptest.tpasset.com:54905'],
    ['production', 'https://isp.tpasset.com'],
  ])('uses the prefixed website authorization page for %s', async (_environment, endpoint) => {
    const { service, requests } = await hubFixture({ endpointOverride: endpoint })
    expect(await service.browserAuth()).toEqual({
      loginUrl: endpoint + '/tp-cowork/desktop/authorize', timeoutMs: 300000, mode: 'loopback',
    })
    expect(requests).toHaveLength(0)
  })

  it.each(['http://isptest.tpasset.com:54905', 'https://isp.tpasset.com'])('finishes browser sign-in and loads the model config and skills through %s', async (origin) => {
    const { ctx, state, endpoint, service } = await hubFixture({ endpointOverride: origin })
    const fetch = globalThis.fetch
    const paths: string[] = []
    const gateway = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input))
      if (url.origin !== origin) return fetch(input, init)
      paths.push(url.pathname)
      if (!url.pathname.startsWith('/tpcoworkapi/tpcoworkapi/')) return Promise.resolve(new Response(null, { status: 404 }))
      return fetch(endpoint + url.pathname.slice('/tpcoworkapi'.length) + url.search, init)
    })
    onTestFinished(() => gateway.mockRestore())
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/client-config') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/modelgw/v1',
        apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', defaultModel: 'qwen-chat', models: [{ id: 'qwen-chat' }] }))
      return true
    }
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    expect(await service.acceptBrowserSession({ token: secret })).toEqual({ configured: true })
    expect(await service.account()).toMatchObject({ state: 'signed_in' })
    expect((await service.list({})).items).toHaveLength(2)
    await vi.waitFor(async () => expect((await ctx.llm.listModels(HubModel.providerId)).map(model => model.id)).toEqual(['qwen-chat']))
    expect(paths).toContain('/tpcoworkapi/tpcoworkapi/client-config')
    expect(paths.filter(path => path === '/tpcoworkapi/tpcoworkapi/convex/query')).toHaveLength(3)
  })

  it('loads the personal gateway after login, streams directly with its key and removes it on logout', async () => {
    const { ctx, login, state, endpoint, service, requests } = await hubFixture()
    const key = 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const upstreamToken = 'fixture-juyuan-upstream-token'
    const mcpPath = '/modelgw/api/mcp/my-servers/juyuan_api/direct-config'
    const financePath = '/modelgw/api/mcp/my-servers/caihui_mcp/direct-config'
    const financeSecret = 'fixture-finchina-secret'
    let authorized = true
    state.override = (request, response) => {
      if (request.url === '/tpcoworkapi/client-config') {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/modelgw/v1', apiKey: key, defaultModel: 'qwen-chat', models: [{ id: 'qwen-chat' }] }))
        return true
      }
      if (request.url === '/modelgw/v1/chat/completions') {
        response.setHeader('Content-Type', 'text/event-stream')
        response.end(textEvents.map(event => `data: ${event}\n\n`).join(''))
        return true
      }
      if (request.url === '/modelgw/api/mcp/my-servers') {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ success: true, data: authorized ? [
          { name: 'juyuan_api', display_name: '聚源数据 API', protocol_type: 'streamableHttp', proxy_url: '/modelgw/mcp/juyuan_api' },
          { name: 'caihui_mcp', display_name: '财汇数据助手', protocol_type: 'streamableHttp', proxy_url: '/modelgw/mcp/caihui_mcp' },
          { name: 'legacy_sse', display_name: 'SSE', protocol_type: 'sse', proxy_url: '/modelgw/mcp/legacy_sse' },
        ] : [] }))
        return true
      }
      if (request.url === mcpPath) {
        if (!authorized) { response.statusCode = 403; response.end(); return true }
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ success: true, data: {
          name: 'juyuan_api', display_name: '聚源数据 API', endpoint: 'https://api.gildata.com/mcp-servers/aidata-assistant-srv-api',
          query: { token: upstreamToken }, headers: {}, token: upstreamToken, protocol_type: 'streamableHttp',
        } }))
        return true
      }
      if (request.url === financePath) {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ success: true, data: {
          name: 'caihui_mcp', display_name: '财汇数据助手', endpoint: 'https://mcp.finchina.com/finchina-data-mcp-server/mcp',
          query: {}, headers: { 'X-Api-Key': financeSecret }, protocol_type: 'streamableHttp',
        } }))
        return true
      }
      return false
    }
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    await ctx.plugin(SystemPrompt).await()
    await ctx.plugin(ToolRuntime).await()
    await ctx.plugin(Mcp).await()
    const readConnection = () => ctx.typertGateway.invoke({ peer: ownerPeer(ctx), namespace: 'toolboxTpcoworkHub', method: 'modelConnection', args: {} })
    expect(ctx.llm.listProviders()).toEqual([])
    expect(await readConnection()).toBeNull()
    expect((await ctx.toolboxMcp.inventory()).items).toEqual([])
    await login()
    await vi.waitFor(async () => expect((await ctx.llm.listModels(HubModel.providerId)).map(model => model.id)).toEqual(['qwen-chat']))
    expect((await assemble(ctx, { provider: HubModel.providerId, model: 'qwen-chat', messages: [] })).message.content)
      .toEqual([{ type: 'text', text: 'hello' }])
    expect(requests.find(row => row.path === '/tpcoworkapi/client-config')?.authorization).toBe(`Bearer ${secret}`)
    expect(requests.find(row => row.path === '/modelgw/v1/chat/completions')?.authorization).toBe(`Bearer ${key}`)
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items).toMatchObject([
      { id: 'juyuan_api', label: '聚源数据 API', managed: true, credentials: [] },
      { id: 'caihui_mcp', label: '财汇数据助手', managed: true, credentials: [] },
    ]))
    expect(requests.find(row => row.path === mcpPath)?.authorization).toBe(`Bearer ${key}`)
    expect(requests.find(row => row.path === financePath)?.authorization).toBe(`Bearer ${key}`)
    expect(requests.some(row => row.path.endsWith('/legacy_sse/direct-config'))).toBe(false)
    const definition = await ctx.toolboxMcp.definition({ id: 'juyuan_api' })
    expect(definition).toMatchObject({ endpoint: 'https://api.gildata.com/mcp-servers/aidata-assistant-srv-api', credentials: [] })
    expect(JSON.stringify(definition)).not.toContain(upstreamToken)
    expect(JSON.stringify(await ctx.toolboxMcp.inventory())).not.toContain(financeSecret)
    // The shared account state and durable Hub session contain no model key.
    const connection = await readConnection() as NonNullable<Awaited<ReturnType<TpcoworkHubApi['modelConnection']>>>
    expect(connection).toEqual({ baseURL: endpoint + '/modelgw/v1', api: 'openai-completions', grantId: expect.any(String) })
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey'])
    const publicKey = Buffer.from(await webcrypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
    const revealRequest = { grantId: connection.grantId, publicKey }
    const reveal = () => ctx.typertGateway.invoke({ peer: ownerPeer(ctx), namespace: 'toolboxTpcoworkHub', method: 'revealModelKey', args: { request: revealRequest } })
    await expect(service.revealModelKey(revealRequest)).rejects.toMatchObject({ code: 'tpcoworkhub/model-key-access-denied' })
    const envelope = await reveal() as Awaited<ReturnType<TpcoworkHubApi['revealModelKey']>>
    expect(JSON.stringify(envelope)).not.toContain(key)
    const peer = await webcrypto.subtle.importKey('spki', Buffer.from(envelope.publicKey, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
    const decryptionKey = await webcrypto.subtle.deriveKey({ name: 'ECDH', public: peer }, pair.privateKey, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
    const plaintext = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(envelope.iv, 'base64'), additionalData: Buffer.from(connection.grantId) },
      decryptionKey, Buffer.from(envelope.ciphertext, 'base64'))
    expect(Buffer.from(plaintext).toString()).toBe(key)
    expect(JSON.stringify(await service.account())).not.toContain(key)
    expect(JSON.stringify(await ctx.credentials.readRecord(sessionKey))).not.toContain(key)
    await service.logout()
    expect((await ctx.toolboxMcp.inventory()).items).toEqual([])
    expect(ctx.llm.listProviders()).toEqual([])
    expect(await readConnection()).toBeNull()
    await expect(reveal()).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    authorized = false
    await login()
    await vi.waitFor(async () => expect(await readConnection()).not.toBeNull())
    await vi.waitFor(() => expect(requests.filter(row => row.path === '/modelgw/api/mcp/my-servers')).toHaveLength(2))
    expect((await ctx.toolboxMcp.inventory()).items).toEqual([])
    await expect(reveal()).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    await service.logout()
    authorized = true
    await login()
    await vi.waitFor(async () => expect((await ctx.toolboxMcp.inventory()).items).toMatchObject([
      { id: 'juyuan_api', label: '聚源数据 API', managed: true },
      { id: 'caihui_mcp', label: '财汇数据助手', managed: true },
    ]))
    const restored = await readConnection() as typeof connection
    expect(restored).toMatchObject({ baseURL: endpoint + '/modelgw/v1', api: 'openai-completions' })
    expect(restored.grantId).not.toBe(connection.grantId)
    expect(ctx.tpcoworkGateway.readModelKey(restored.grantId)).toBe(key)
  })

  it('switches a signed-in desktop to the direct fallback provider, keeps it across re-login, and restores the primary gateway', async () => {
    const { ctx, login, service, state, endpoint, requests } = await hubFixture()
    const timer = vi.spyOn(globalThis, 'setInterval')
    onTestFinished(() => timer.mockRestore())
    const backupKey = '40i39S-direct-provider-key-fixture'
    let backup: string | null = null
    let primaryUnavailable = false
    state.override = (request, response) => {
      const send = (value: object) => {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(value))
        return true
      }
      if (request.url === '/tpcoworkapi/model-fallback/status') return send({ revision: backup })
      if (request.url === '/tpcoworkapi/client-config') {
        if (backup) return send({
          userId: 'user-1', quotaStatus: 'active', fallbackRevision: backup, apiKey: backupKey,
          baseURL: endpoint + '/direct-backup/v1', models: [{ id: 'backup-chat', name: 'backup-chat' }], defaultModel: 'backup-chat',
        })
        if (primaryUnavailable) {
          response.statusCode = 502
          return send({})
        }
        return send({
          userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/modelgw/v1',
          apiKey: 'sk-primary-gateway-credential-fixture', models: [{ id: 'primary-chat' }],
        })
      }
      if (request.url === '/direct-backup/v1/chat/completions') {
        response.setHeader('Content-Type', 'text/event-stream')
        response.end(textEvents.map(event => `data: ${event}\n\n`).join(''))
        return true
      }
      if (request.url?.endsWith('/direct-config')) { response.statusCode = 404; response.end(); return true }
      return false
    }
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    await login()
    const modelIds = async () => (await ctx.llm.listModels(HubModel.providerId)).map(model => model.id)
    await vi.waitFor(async () => expect(await modelIds()).toEqual(['primary-chat']))
    const poll = timer.mock.calls.find(([, interval]) => interval === 30_000)?.[0]
    if (typeof poll !== 'function') throw new Error('Missing fallback status poll')

    primaryUnavailable = true
    backup = 'fallback-1'
    await vi.waitFor(async () => { poll(); expect(await modelIds()).toEqual(['backup-chat']) })
    expect(ctx.tpcoworkGateway.modelConnection()?.baseURL).toBe(endpoint + '/direct-backup/v1')
    expect((await assemble(ctx, { provider: HubModel.providerId, model: 'backup-chat', messages: [] })).message.content)
      .toEqual([{ type: 'text', text: 'hello' }])
    expect(requests.find(row => row.path === '/direct-backup/v1/chat/completions')?.authorization).toBe(`Bearer ${backupKey}`)
    expect(requests.some(row => row.path.startsWith('/direct-backup/api/mcp/'))).toBe(false)

    // Signing out and back in while fallback is active loads the direct fallback models cleanly.
    await service.logout()
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('signed_out'))
    await login()
    await vi.waitFor(async () => expect(await modelIds()).toEqual(['backup-chat']))
    expect(ctx.tpcoworkGateway.modelConnection()?.baseURL).toBe(endpoint + '/direct-backup/v1')

    primaryUnavailable = false
    backup = null
    await vi.waitFor(async () => { poll(); expect(await modelIds()).toEqual(['primary-chat']) })
    expect(ctx.tpcoworkGateway.modelConnection()?.baseURL).toBe(endpoint + '/modelgw/v1')
  })

  it('discards delayed config after logout and rejects another users config', async () => {
    const { ctx, login, state, endpoint, service } = await hubFixture()
    const entered = deferred()
    const release = deferred()
    let wrongUser = false
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/client-config') return false
      entered.resolve()
      void release.promise.then(() => {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ userId: wrongUser ? 'other-user' : 'user-1', quotaStatus: 'active', baseURL: endpoint + '/v1', apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', models: [{ id: 'qwen-chat' }] }))
      })
      return true
    }
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    await login()
    await entered.promise
    await service.logout()
    release.resolve()
    expect(ctx.llm.listProviders()).toEqual([])
    wrongUser = true
    const configured = vi.spyOn(ctx.tpcoworkGateway, 'configure')
    await login()
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('unavailable'))
    expect(configured).not.toHaveBeenCalled()
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('awaits in-flight client-config right after login and keeps models active across background refreshes and transient errors', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    onTestFinished(() => vi.useRealTimers())
    vi.setSystemTime(new Date(2026, 10, 17, 10, 0, 0))
    const { ctx, login, state, endpoint } = await hubFixture()
    const key = 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    let releaseConfig = deferred()
    let configEntered = deferred()
    let failConfig = false
    state.override = (request, response) => {
      if (request.url === '/tpcoworkapi/client-config') {
        configEntered.resolve()
        void releaseConfig.promise.then(() => {
          if (failConfig) { response.statusCode = 503; response.end('upstream unavailable'); return }
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify({ userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/modelgw/v1', apiKey: key, defaultModel: 'qwen-chat', models: [{ id: 'qwen-chat' }] }))
        })
        return true
      }
      if (request.url === '/tpcoworkapi/model-fallback/status') {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ revision: null }))
        return true
      }
      if (request.url === '/modelgw/v1/chat/completions' || request.url === '/own/v1/chat/completions') {
        response.setHeader('Content-Type', 'text/event-stream')
        response.end(textEvents.map(event => `data: ${event}\n\n`).join(''))
        return true
      }
      return false
    }
    await ctx.credentials.set('OWN_MODEL_KEY' as never, 'own-secret-key')
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(PiAi, { providers: { own: { api: 'openai-completions', baseURL: endpoint + '/own/v1',
      apiKeyEnv: 'OWN_MODEL_KEY', models: [{ id: 'own-model' }] } } }).await()
    await ctx.plugin(HubModel).await()

    // 1. Right after login, /tpcoworkapi/client-config is still in flight; calling another model waits for it instead of failing.
    await login()
    await configEntered.promise
    expect(ctx.tpcoworkGateway.status).toBe('loading')
    const immediateCall = assemble(ctx, { provider: 'own', model: 'own-model', messages: [] })
    releaseConfig.resolve()
    expect((await immediateCall).message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(ctx.tpcoworkGateway.status).toBe('active')

    // 2. Five-minute background refresh neither drops active status while loading nor wipes config on transient 503.
    configEntered = deferred()
    releaseConfig = deferred()
    failConfig = true
    vi.setSystemTime(new Date(2026, 10, 17, 10, 5, 1))
    await vi.advanceTimersByTimeAsync(30_000)
    await configEntered.promise
    expect(ctx.tpcoworkGateway.status).toBe('active')
    expect((await assemble(ctx, { provider: 'own', model: 'own-model', messages: [] })).message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect((await assemble(ctx, { provider: HubModel.providerId, model: 'qwen-chat', messages: [] })).message.content).toEqual([{ type: 'text', text: 'hello' }])
    releaseConfig.resolve()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(ctx.tpcoworkGateway.status).toBe('active')
    expect((await assemble(ctx, { provider: 'own', model: 'own-model', messages: [] })).message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect((await assemble(ctx, { provider: HubModel.providerId, model: 'qwen-chat', messages: [] })).message.content).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('discards an authorized MCP response that arrives after logout', async () => {
    const { ctx, login, state, endpoint, service } = await hubFixture()
    const entered = deferred()
    const release = deferred()
    const mounted = vi.fn()
    ctx.provide('toolboxMcpRuntime', { setGatewayMcps: mounted, openTask: vi.fn() })
    state.override = (request, response) => {
      if (request.url === '/tpcoworkapi/client-config') {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/modelgw/v1',
          apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', models: [{ id: 'qwen-chat' }] }))
        return true
      }
      if (request.url === '/modelgw/api/mcp/my-servers') {
        entered.resolve()
        void release.promise.then(() => {
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify({ success: true, data: [] }))
        })
        return true
      }
      return false
    }
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    await login()
    await entered.promise
    await service.logout()
    release.resolve()
    expect((await service.account()).state).toBe('signed_out')
    expect(ctx.llm.listProviders()).toEqual([])
    expect(mounted.mock.calls.every(([connections]) => connections.length === 0)).toBe(true)
  })

  it('tracks setGatewayLoading across cold start, failures, fallback, account switch, expired, dispose, and skips it on 5-minute refresh', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 10, 17, 10, 0, 0))
    onTestFinished(() => { vi.useRealTimers() })
    const { ctx, login, state, endpoint, service } = await hubFixture()
    const loadingEvents: boolean[] = []
    const mounted = vi.fn()
    let currentLoading = false
    ctx.provide('toolboxMcpRuntime', {
      setGatewayMcps: mounted,
      setGatewayLoading: (loading: boolean) => { currentLoading = loading; loadingEvents.push(loading) },
      openTask: vi.fn(),
    })

    let mode: 'ok' | 'mcp-500' | 'fallback' | 'config-503' | 'hang-mcp' = 'ok'
    let mcpEntered = deferred()
    let releaseMcp = deferred()
    let configUserId = 'user-1'
    state.override = (request, response) => {
      if (request.url === '/tpcoworkapi/client-config') {
        if (mode === 'config-503') { response.statusCode = 503; response.end('unavailable'); return true }
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({
          userId: configUserId,
          quotaStatus: 'active',
          baseURL: endpoint + '/modelgw/v1',
          apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          models: [{ id: 'qwen-chat' }],
          ...(mode === 'fallback' ? { fallbackRevision: 'fb-1' } : {}),
        }))
        return true
      }
      if (request.url === '/modelgw/api/mcp/my-servers') {
        mcpEntered.resolve()
        const finish = () => {
          if (mode === 'mcp-500') { response.statusCode = 500; response.end('boom'); return }
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify({ success: true, data: [] }))
        }
        if (mode === 'hang-mcp') { void releaseMcp.promise.then(finish) }
        else finish()
        return true
      }
      if (request.url === '/tpcoworkapi/model-fallback/status') {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ revision: mode === 'fallback' ? 'fb-1' : null }))
        return true
      }
      return false
    }

    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    // 1. Cold start while signed out settles to loading=false.
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('signed_out'))
    expect(currentLoading).toBe(false)

    // 2. Login triggers loading=true during gateway MCP fetch, then settles loading=false.
    loadingEvents.length = 0
    mode = 'hang-mcp'
    mcpEntered = deferred(); releaseMcp = deferred()
    await login()
    await mcpEntered.promise
    expect(currentLoading).toBe(true)
    releaseMcp.resolve()
    await vi.waitFor(() => expect(currentLoading).toBe(false))
    expect(loadingEvents).toEqual([true, false])

    // 3. Five-minute background refresh does NOT set loading=true.
    loadingEvents.length = 0
    mode = 'ok'
    vi.setSystemTime(new Date(2026, 10, 17, 10, 5, 1))
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => expect(mounted).toHaveBeenCalled())
    expect(loadingEvents).toEqual([])
    expect(currentLoading).toBe(false)

    // 4. Logout + login with fallbackRevision resets loading=false.
    await service.logout()
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('signed_out'))
    expect(currentLoading).toBe(false)
    loadingEvents.length = 0
    mode = 'fallback'
    await login()
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('active'))
    await vi.waitFor(() => expect(loadingEvents).toEqual([true, false]))
    expect(currentLoading).toBe(false)

    // 5. Account switch triggers loading=true -> false even when gateway MCP fetch returns 500.
    loadingEvents.length = 0
    mode = 'mcp-500'
    configUserId = 'user-2'
    await ctx.credentials.modifyRecord(sessionKey, async () => ({
      kind: 'grant',
      payload: { endpoint, token: secret, user: { id: 'user-2', username: 'other' }, expiresAt: Date.now() + 60_000 },
    }))
    await vi.waitFor(() => expect(loadingEvents).toEqual([true, false]))
    expect(currentLoading).toBe(false)

    // 6. Expired session settles to loading=false.
    await ctx.credentials.modifyRecord(sessionKey, async () => ({
      kind: 'grant',
      payload: { endpoint, expired: true },
    }))
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('expired'))
    expect(currentLoading).toBe(false)

    // 7. Client-config 503 after login resets loading=false.
    loadingEvents.length = 0
    mode = 'config-503'
    configUserId = 'user-1'
    await login()
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('unavailable'))
    expect(currentLoading).toBe(false)
    expect(loadingEvents).toEqual([true, false])

    // 8. Dispose while gateway MCP fetch is in flight forces loading=false.
    await service.logout()
    await vi.waitFor(() => expect(ctx.tpcoworkGateway.status).toBe('signed_out'))
    mode = 'hang-mcp'
    mcpEntered = deferred(); releaseMcp = deferred()
    await login()
    await mcpEntered.promise
    expect(currentLoading).toBe(true)
    await ctx.fiber.dispose()
    expect(currentLoading).toBe(false)
    releaseMcp.resolve()
  })
  it('accepts accessToken/userInfo with a numeric internal user ID and stores only the access token and public profile', async () => {
    const { service, state, login, ctx, requests } = await hubFixture()
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/users/login') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ code: 200, message: 'success', data: {
        sub: 'adminpig', clientId: 'pig', iss: 'https://ispcloud.com', tokenType: 'Bearer', accessToken: secret,
        refreshToken: 'private-refresh-token', aud: ['pig'], license: 'https://ispcloud.com',
        nbf: 1.793758198209E9, iat: 1.793758198209E9, exp: 1.793794198209E9, expiresIn: 36000,
        scope: ['server'], jti: 'fixture-jti', userInfo: { id: 1, username: 'adminpig', name: 'Administrator',
          password: null, authorities: [], accountNonExpired: null, accountNonLocked: null,
          credentialsNonExpired: null, enabled: true, deptId: null, phone: '111****1111', attributes: {} },
      } }))
      return true
    }
    await login()
    expect(await service.account()).toMatchObject({ state: 'signed_in', user: { id: '1', username: 'adminpig', name: 'Administrator' } })
    const record = await ctx.credentials.readRecord(sessionKey)
    expect(record).toMatchObject({ kind: 'grant', payload: { token: secret, user: { id: '1', username: 'adminpig', name: 'Administrator' } } })
    expect(JSON.stringify(record)).not.toContain('private-refresh-token')
    expect(JSON.stringify(record)).not.toContain('111****1111')
    expect((await service.list({})).items).toHaveLength(2)
    expect(requests.at(-1)?.authorization).toBe(`Bearer ${secret}`)
  })
  it('continues to accept legacy token/user responses', async () => {
    const { service, state, login } = await hubFixture()
    state.legacyLogin = true
    await login()
    expect(await service.account()).toMatchObject({ state: 'signed_in', user: { id: 'user-1', username: 'fixture-user' } })
    expect((await service.list({})).items).toHaveLength(2)
  })
  it.each([
    { accessToken: '', userInfo: { id: 1, username: 'admin' } },
    { accessToken: '   ', userInfo: { id: 1, username: 'admin' } },
    { accessToken: secret, tokenType: 'Basic', userInfo: { id: 1, username: 'admin' } },
    { accessToken: secret, userInfo: { username: 'admin' } },
    { accessToken: secret, userInfo: { id: {}, username: 'admin' } },
  ])('rejects malformed new login responses without replacing the saved session (%#)', async data => {
    const { service, state, login, ctx } = await hubFixture()
    await login()
    const previous = await ctx.credentials.readRecord(sessionKey)
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/users/login') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ code: 200, data }))
      return true
    }
    await expect(login()).rejects.toMatchObject({ code: 'tpcoworkhub/protocol' })
    expect(await ctx.credentials.readRecord(sessionKey)).toEqual(previous)
  })
  it('loads website catalog metadata with null optional fields and uses the published version', async () => {
    const { service, state, ctx } = await hubFixture()
    await service.acceptBrowserSession({ token: secret })
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/convex/query') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ hasMore: false, nextCursor: null, page: [
        { skill: { _id: 'published', slug: 'published-skill', displayName: null, description: null, summary: null, version: null, latestVersionId: 'v1', tags: null, visibility: 'public', approvalStatus: 'approved' }, latestVersion: { _id: 'v1', version: '1.0.0' } },
        { skill: { _id: 'pending', slug: 'pending-skill', version: null, latestVersionId: null, visibility: 'public', approvalStatus: 'pending' } },
      ] }))
      return true
    }
    const page = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'list', args: { request: {} } })
    expect(page).toEqual({ items: [
      { id: 'published', name: 'published-skill', description: '', versionId: 'v1', version: '1.0.0', visibility: 'public', approvalStatus: 'approved' },
      { id: 'pending', name: 'pending-skill', description: '', versionId: '', version: '', visibility: 'public', approvalStatus: 'pending' },
    ] })
    expect(await service.account()).toMatchObject({ state: 'signed_in' })
  })
  it('rejects catalog metadata of the wrong type instead of treating it as an empty value', async () => {
    const { service, login, state } = await hubFixture()
    await login()
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/convex/query') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ page: [{ skill: { _id: 'invalid', version: 42 } }] }))
      return true
    }
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/protocol' })
  })
  it('retains store metadata, searches tags and display names, and filters unpublished entries before pagination', async () => {
    const { service, login, state, ctx } = await hubFixture({ pageSize: 1 })
    await login()
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/convex/query') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ isDone: true, page: [
        { skill: { id: 'approved', slug: 'research', displayName: 'Industry insights', tags: ' AI, research, AI, ', visibility: 'public', approvalStatus: 'approved' } },
        { skill: { id: 'private', slug: 'private', visibility: 'private', approvalStatus: 'approved' } },
        { skill: { id: 'pending', slug: 'submitted', tags: ['AI'], visibility: 'public', approvalStatus: 'pending' } },
        { skill: { id: 'rejected', slug: 'rejected', approvalStatus: 'rejected' } },
        { skill: { id: 'draft', slug: 'draft', visibility: 'public', approvalStatus: 'draft' } },
      ] }))
      return true
    }
    const page = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'list', args: { request: { query: 'AI' } } }) as Awaited<ReturnType<typeof service.list>>
    expect(page.items).toEqual([expect.objectContaining({ id: 'approved', displayName: 'Industry insights', tags: ['AI', 'research'], visibility: 'public', approvalStatus: 'approved' })])
    expect((await service.list({ query: 'AI', cursor: page.cursor })).items.map(item => item.id)).toEqual(['pending'])
    expect((await service.list({ query: 'INSIGHTS' })).items.map(item => item.id)).toEqual(['approved'])
    expect((await service.list({ query: 'private' })).items).toEqual([])
    expect((await service.list({ query: 'draft' })).items).toEqual([])
    expect((await service.list({ query: 'rejected' })).items.map(item => item.id)).toEqual(['rejected'])
  })
  it('previews verified SKILL.md through the Gateway without installing or downloading other resources', async () => {
    const { service, login, ctx, state, requests } = await hubFixture()
    await login()
    const result = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'detail', args: { request: { id: 'store-1', preview: true } } }) as Awaited<ReturnType<typeof service.detail>>
    expect(result.content).toBe(Buffer.from(state.files[0]!.bytes).toString('utf8'))
    expect(requests.filter(row => row.path.startsWith('/tpcoworkapi/skill-versions/files?'))).toHaveLength(1)
    expect((await ctx.toolboxSkills.inventory({})).items).toEqual([])
    const warnings: string[] = []
    const origWarn = ctx.logger.warn.bind(ctx.logger)
    const spy = vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
      return origWarn(...args as [string])
    })
    try {
      state.corrupt = true
      const mismatched = await service.detail({ id: 'store-1', preview: true })
      expect(mismatched.content).toBe('corrupted')
      expect(warnings.some(line => line.includes('file-metadata-mismatch'))).toBe(true)
    } finally { spy.mockRestore() }
  })
  it('previews skills whose files have no stored content type, which the Hub schema allows', async () => {
    const { service, login, ctx, state } = await hubFixture()
    await login()
    state.nullContentType = true
    const result = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'detail', args: { request: { id: 'store-1', preview: true } } }) as Awaited<ReturnType<typeof service.detail>>
    expect(result.content).toBe(Buffer.from(state.files[0]!.bytes).toString('utf8'))
    expect(result.files[0]!.contentType).toBe('application/octet-stream')
  })
  it('previews and installs when the Hub serializes file sizes as numeric strings', async () => {
    const { service, login, ctx, state, installRequest, dir } = await hubFixture()
    await login()
    state.stringSizes = true
    const preview = await service.detail({ id: 'store-1', preview: true })
    expect(preview.files[0]!.size).toBe(state.files[0]!.bytes.byteLength)
    expect(preview.content).toBe(Buffer.from(state.files[0]!.bytes).toString('utf8'))
    const result = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'install', args: { request: installRequest('string-sizes') } }) as Awaited<ReturnType<typeof service.install>>
    expect(result.state).toBe('installed')
    expect(await readFile(join(dir, 'skills/hub-sample/SKILL.md'))).toEqual(Buffer.from(state.files[0]!.bytes))
  })
  it.each(['', '-1', '1.5', 'abc', '99999999999999999'])('rejects the malformed file size %j', async size => {
    const { service, login, state } = await hubFixture()
    await login()
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/skills/store-1') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ code: 200, data: { skill: { id: 'store-1' }, latestVersion: { id: 'v', version: '1.0.0' }, files: [{ path: 'SKILL.md', size, sha256: 'a'.repeat(64), contentType: 'text/plain' }] } }))
      return true
    }
    await expect(service.detail({ id: 'store-1' })).rejects.toMatchObject({ code: 'tpcoworkhub/protocol', details: { field: 'files.0.size' } })
  })
  it('names the rejected field, never its value, when a detail response breaks the protocol', async () => {
    const { service, login, state } = await hubFixture()
    await login()
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/skills/store-1') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ code: 200, data: { skill: { id: 'store-1' }, latestVersion: { id: 'v', version: '1.0.0' }, files: [{ path: 'SKILL.md', size: 1, sha256: secret, contentType: 'text/plain' }] } }))
      return true
    }
    const error = await service.detail({ id: 'store-1' }).catch(value => value)
    expect(error).toMatchObject({ code: 'tpcoworkhub/protocol', details: { field: 'files.0.sha256' } })
    expect(JSON.stringify(error.details)).not.toContain(secret)
  })
  it('allows read-only details for submissions without a version while rejecting them as install packages', async () => {
    const { service, login, state } = await hubFixture()
    await login()
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/skills/pending') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ code: 200, data: { skill: { id: 'pending', slug: 'submitted', approvalStatus: 'pending', visibility: 'public' }, latestVersion: null, files: [] } }))
      return true
    }
    expect(await service.detail({ id: 'pending', preview: true })).toMatchObject({ skill: { approvalStatus: 'pending', versionId: '' }, files: [] })
    await expect(service.detail({ id: 'pending' })).rejects.toMatchObject({ code: 'tpcoworkhub/invalid-package' })
  })
  it('ignores environment overrides of the Hub address and uses the build\'s Hub', async () => {
    const previous = { ...process.env }
    Object.assign(process.env, { DSH_DESKTOP_DEV_APP: '1', DSH_TPCOWORKHUB_URL: 'http://10.0.0.9:1' })
    try {
      const { service } = await hubFixture({ endpointOverride: '' })
      // Unbuilt source has no baked address and uses the local Hub, as `npm run dev` does.
      expect((await service.browserAuth()).loginUrl).toBe('http://localhost:8080/tp-cowork/desktop/authorize')
    } finally { process.env = previous }
  })
  it('ignores the Hub address older release patches wrote into profiles', async () => {
    const { service } = await hubFixture({ endpointOverride: '', endpoint: 'http://10.17.12.229:20255' } as never)
    expect((await service.browserAuth()).loginUrl).toBe('http://localhost:8080/tp-cowork/desktop/authorize')
  })
  it('honours a profile override, including a local Hub on localhost', async () => {
    const { service } = await hubFixture({ endpointOverride: 'http://localhost:8080/' })
    expect((await service.browserAuth()).loginUrl).toBe('http://localhost:8080/tp-cowork/desktop/authorize')
  })
  it('validates the website session, restores the shared desktop account and clears it on sign-out', async () => {
    const { ctx, endpoint, requests, service, start, attach } = await hubFixture()
    expect(await service.browserAuth()).toEqual({ loginUrl: endpoint + '/tp-cowork/desktop/authorize', timeoutMs: 300000, mode: 'loopback' })
    await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'acceptBrowserSession', args: { request: { token: secret } } })
    expect(requests.some(request => (request.body as { path?: string })?.path === 'users:me')).toBe(true)
    const account = await service.account()
    expect(account).toMatchObject({ state: 'signed_in', user: { id: 'user-1', username: 'fixture-user', name: 'Fixture User' } })
    expect(JSON.stringify(account)).not.toContain(secret)
    expect((await service.list({})).items).toHaveLength(2)
    await expect(service.acceptBrowserSession({ token: 'invalid-website-token' })).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(await service.account()).toMatchObject({ state: 'signed_in', user: account.user })
    await ctx.fiber.dispose()
    const restarted = await start()
    const restored = (await attach(restarted)).service
    expect(await restored.account()).toMatchObject({ state: 'signed_in', user: account.user })
    await restored.logout()
    expect(await restored.account()).toMatchObject({ state: 'signed_out' })
    expect(await restarted.credentials.readRecord(sessionKey)).toBeUndefined()
  })
  it('logs in, searches/pages, validates details, installs binary resources and exposes /name and loader inventory', async () => {
    const { ctx, dir, home, service, state, requests, login, installRequest, start, attach } = await hubFixture({ pageSize: 1 })
    expect(await service.account()).toMatchObject({ configured: false, writable: true, state: 'signed_out' })
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/login-required' })
    expect(await login()).toEqual({ configured: true })
    expect(state.loginHash).toBe(password)
    expect(await service.account()).toMatchObject({ configured: true, state: 'signed_in' })
    const page = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'list', args: { request: {} } }) as Awaited<ReturnType<typeof service.list>>
    expect(page.items[0]!.name).toBe('hub-sample'); expect(page.cursor).toBeTruthy()
    expect((await service.list({ cursor: page.cursor! })).items[0]!.name).toBe('another')
    expect((await service.list({ query: 'ANOTHER' })).items).toHaveLength(1)
    expect(state.cursorRequests).toBe(2)
    await expect(service.list({ query: 'different', cursor: page.cursor! })).rejects.toMatchObject({ code: 'tpcoworkhub/catalog-expired' })
    const detail = await service.detail({ id: 'store-1' })
    expect(detail.fingerprint).toBe(fingerprint(state.files))
    const request = installRequest('first')
    const result = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'install', args: { request } }) as Awaited<ReturnType<typeof service.install>>
    expect(result.state).toBe('installed')
    expect(await service.install(request)).toEqual(result)
    expect((await service.install(installRequest('again'))).state).toBe('unchanged')
    expect(await readFile(join(dir, 'skills/hub-sample/assets/template.bin'))).toEqual(Buffer.from([0, 255, 10, 128, 200]))
    expect((await ctx.toolboxSkills.inventory({})).items).toEqual([expect.objectContaining({ id: result.skillId, origin: 'tpcoworkhub', enabled: true, readiness: { state: 'ready', checkedAt: expect.any(Number), reasons: [] } })])
    expect((await ctx.skills.list()).filter(isUserInvocable).map(item => item.name)).toContain('hub-sample')
    expect((await ctx.skills.get('hub-sample'))?.content).toContain('[helper]')
    // Exercise the actual cold-session /name catalog, with an isolated session observation.
    ctx.provide('agents', { get: () => undefined } as never)
    ctx.provide('sessionQuery', { observeSession: async () => ({ projections: { values: { workingDirectory: home } }, header: { cwd: home }, [Symbol.dispose]() {} }) } as never)
    ctx.provide('workingDirectory', { defaultDirectory: home } as never)
    const commandCatalog = new SessionSkillCatalog(ctx)
    expect((await commandCatalog.list({ sessionId: SessionId('cold-session') }, new AbortController().signal)).skills.map(item => item.name)).toContain('hub-sample')
    const restarted = await start()
    const restored = await attach(restarted)
    expect(await restored.service.account()).toMatchObject({ configured: true })
    expect((await restarted.skills.get('hub-sample'))?.resourceBase?.kind).toBe('directory')
    const profile = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
    expect(profile).not.toContain(secret); expect(profile).not.toContain(password)
    expect(await readFile(join(home, '.test-credentials.yaml'), 'utf8')).toContain('toolbox-tpcoworkhub/session')
    expect(JSON.stringify([page, detail, result])).not.toContain(secret)
    expect(requests.filter(row => row.path !== '/tpcoworkapi/users/login').every(row => row.authorization === `Bearer ${secret}`)).toBe(true)
  })
  it('marks expired credentials for explicit re-login and clears them on logout', async () => {
    const { service, state, login, ctx } = await hubFixture()
    await login(); state.expired = true
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(await service.account()).toEqual({ configured: false, writable: true, state: 'expired' })
    expect(JSON.stringify(await ctx.credentials.readRecord(sessionKey))).not.toContain(secret)
    state.expired = false; await login()
    expect((await service.list({})).items.length).toBe(2)
    await service.logout()
    expect(await ctx.credentials.readRecord(sessionKey)).toBeUndefined()
    expect(await service.account()).toMatchObject({ state: 'signed_out' })
  })
  it.each(['password', 'browser'])('persists %s login without a local midnight deadline and keeps it valid across midnight until the server expires it', async method => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => vi.useRealTimers())
    vi.setSystemTime(new Date(2026, 10, 17, 12, 30))
    const { ctx, service, login, start, attach, state } = await hubFixture()
    if (method === 'password') await login()
    else await service.acceptBrowserSession({ token: secret })
    const saved = (await ctx.credentials.readRecord(sessionKey))!
    expect(saved.payload).not.toHaveProperty('expiresAt')
    await ctx.fiber.dispose()

    // Crossing local midnight keeps the session valid when the server confirms the token.
    vi.setSystemTime(new Date(2026, 10, 18, 8, 30))
    const nextDay = await start()
    const nextDayService = (await attach(nextDay)).service
    expect(await nextDayService.account()).toMatchObject({ configured: true, state: 'signed_in' })
    expect((await nextDayService.list({})).items.length).toBe(2)

    // Once the server expires the token (HTTP 401), the session is immediately expired and cleared.
    state.expired = true
    await expect(nextDayService.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(await nextDayService.account()).toMatchObject({ configured: false, state: 'expired' })
    expect(JSON.stringify(await nextDay.credentials.readRecord(sessionKey))).not.toContain(secret)

    state.expired = false
    await nextDayService.acceptBrowserSession({ token: secret })
    expect(await nextDayService.account()).toMatchObject({ configured: true, state: 'signed_in' })
    expect((await nextDay.credentials.readRecord(sessionKey))?.payload).not.toHaveProperty('expiresAt')
  })
  it('keeps model gateway and managed MCPs active across midnight and revokes them immediately on server 401 or logout', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => vi.useRealTimers())
    vi.setSystemTime(new Date(2026, 10, 17, 23, 59, 30))
    const { ctx, service, login, state, endpoint } = await hubFixture()
    const gatewayMcps: unknown[][] = []
    ctx.provide('toolboxMcpRuntime', {
      openTask: async () => { throw new Error('unused') },
      setGatewayMcps: connections => { gatewayMcps.push([...connections]) },
      setGatewayLoading: () => {},
      setHubTokenResolver: () => {},
    })
    state.override = (request, response) => {
      if (request.url === '/tpcoworkapi/client-config') {
        if (state.expired) { response.statusCode = 401; response.end(JSON.stringify({ code: 401 })); return true }
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/v1', apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', models: [{ id: 'qwen-chat' }] }))
        return true
      }
      if (request.url === '/tpcoworkapi/mcp/my-servers') {
        if (state.expired) { response.statusCode = 401; response.end(JSON.stringify({ code: 401 })); return true }
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({
          code: 200,
          data: {
            managed: true,
            revision: 'rev-1',
            servers: [{ name: 'juyuan_mcp', displayName: '聚源', protocolType: 'streamableHttp', endpoint: 'https://mcp.example/juyuan', authMode: 'none' }],
          },
        }))
        return true
      }
      return false
    }
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    await login()
    await vi.waitFor(async () => expect(await ctx.llm.listModels(HubModel.providerId)).toHaveLength(1))
    await vi.waitFor(() => expect(gatewayMcps.at(-1)?.length).toBe(1))

    // Crossing midnight keeps models and managed MCPs active.
    vi.setSystemTime(new Date(2026, 10, 18, 0, 5, 0))
    expect(await service.modelConnection()).not.toBeNull()
    expect(await service.account()).toMatchObject({ configured: true, state: 'signed_in' })
    expect(gatewayMcps.at(-1)?.length).toBe(1)

    // Server 401 immediately revokes gateway models, managed MCPs, and credentials.
    state.expired = true
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    await vi.waitFor(async () => expect((await ctx.credentials.readRecord(sessionKey))?.payload).toEqual({ endpoint, expired: true }))
    expect(await service.account()).toMatchObject({ state: 'expired' })
    expect(await service.modelConnection()).toBeNull()
    expect(ctx.llm.listProviders()).toEqual([])
    expect(gatewayMcps.at(-1)).toEqual([])
    await expect(assemble(ctx, { provider: HubModel.providerId, model: 'qwen-chat', messages: [] })).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })

    // Re-login restores models and MCPs cleanly.
    state.expired = false
    await service.acceptBrowserSession({ token: secret })
    await vi.waitFor(async () => expect(await ctx.llm.listModels(HubModel.providerId)).toHaveLength(1))
    await vi.waitFor(() => expect(gatewayMcps.at(-1)?.length).toBe(1))
  })
  it('does not blindly expire legacy sessions with a past expiresAt; defers validity to server verification', async () => {
    const { ctx, service, state, endpoint, start, attach } = await hubFixture()
    // Seed a legacy persisted session whose old local-midnight expiresAt is in the past.
    await ctx.credentials.modifyRecord(sessionKey, async () => ({
      kind: 'grant',
      payload: { endpoint, token: secret, user: { id: 'user-1', username: 'fixture-user' }, expiresAt: Date.now() - 86_400_000 },
    }))
    // When server confirms the token is still valid, legacy session stays signed in and models configure cleanly.
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/client-config') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/v1', apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', models: [{ id: 'qwen-chat' }] }))
      return true
    }
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    expect(await service.account()).toMatchObject({ configured: true, state: 'signed_in' })
    await vi.waitFor(async () => expect(await ctx.llm.listModels(HubModel.providerId)).toHaveLength(1))
    await ctx.fiber.dispose()

    // On restart when server returns 401, legacy session expires immediately.
    state.override = undefined
    state.expired = true
    const restarted = await start()
    const restored = (await attach(restarted)).service
    expect(await restored.account()).toEqual({ configured: false, writable: true, state: 'expired' })
    expect(JSON.stringify(await restarted.credentials.readRecord(sessionKey))).not.toContain(secret)
  })
  it('denies server-expired read-only grants once without repeatedly publishing expiry', async () => {
    const { ctx, service, login, state } = await hubFixture()
    await login()
    ctx.credentials.modifyRecord = async () => { throw new Error('read-only') }
    state.expired = true
    const changed = vi.fn()
    ctx.on('toolbox/changed', changed)
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    const count = changed.mock.calls.length
    expect(count).toBeGreaterThanOrEqual(1)
    expect(await service.account()).toMatchObject({ state: 'expired' })
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(changed).toHaveBeenCalledTimes(count)
  })
  it('reports a restored login the Hub has expired as expired instead of signed in', async () => {
    const { ctx, service, state, login, start, attach } = await hubFixture()
    await login()
    expect(await service.account()).toMatchObject({ state: 'signed_in' })
    await ctx.fiber.dispose()
    // Overnight the Hub expires the access token; the restarted app must not keep showing the account.
    state.expired = true
    const restarted = await start()
    const restored = (await attach(restarted)).service
    expect(await restored.account()).toEqual({ configured: false, writable: true, state: 'expired' })
    expect(JSON.stringify(await restarted.credentials.readRecord(sessionKey))).not.toContain(secret)
  })
  it('treats users:me answering null or HTTP 200 { code: 401 } as an expired login', async () => {
    const { ctx, service, state, login, start, attach } = await hubFixture()
    await login()
    await ctx.fiber.dispose()
    // 1. users:me returns null with HTTP 200.
    state.override = (req, res) => {
      if (req.url !== '/tpcoworkapi/convex/query') return false
      res.setHeader('content-type', 'application/json'); res.end('null'); return true
    }
    const nullCtx = await start()
    const restoredNull = (await attach(nullCtx)).service
    expect(await restoredNull.account()).toEqual({ configured: false, writable: true, state: 'expired' })
    await expect(restoredNull.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    await nullCtx.fiber.dispose()

    // 2. users:me returns HTTP 200 with { code: 401 }.
    state.override = undefined
    const secondCtx = await start()
    const secondService = (await attach(secondCtx)).service
    await secondService.acceptBrowserSession({ token: secret })
    await secondCtx.fiber.dispose()
    state.override = (req, res) => {
      if (req.url !== '/tpcoworkapi/convex/query') return false
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ code: 401, message: 'expired' })); return true
    }
    const envCtx = await start()
    const restoredEnv = (await attach(envCtx)).service
    expect(await restoredEnv.account()).toEqual({ configured: false, writable: true, state: 'expired' })
    await expect(restoredEnv.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
  })
  it('does not mark malformed non-user JSON as verified and expires on user mismatch', async () => {
    const { ctx, service, state, login, start, attach, requests } = await hubFixture()
    await login()
    await ctx.fiber.dispose()

    // Malformed non-user JSON leaves the session unverified so a subsequent check queries the server again.
    state.override = (req, res) => {
      if (req.url !== '/tpcoworkapi/convex/query') return false
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, unexpected: 'payload' }))
      return true
    }
    const restarted = await start()
    const restored = (await attach(restarted)).service
    expect(await restored.account()).toMatchObject({ state: 'signed_in' })
    const afterFirst = requests.filter(row => (row.body as { path?: string } | undefined)?.path === 'users:me').length
    // Because the malformed payload was NOT cached as verified, calling account() again hits users:me.
    state.override = (req, res) => {
      if (req.url !== '/tpcoworkapi/convex/query') return false
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ _id: 'different-user', username: 'someone-else' }))
      return true
    }
    expect(await restored.account()).toEqual({ configured: false, writable: true, state: 'expired' })
    const afterSecond = requests.filter(row => (row.body as { path?: string } | undefined)?.path === 'users:me').length
    expect(afterSecond).toBeGreaterThan(afterFirst)
  })
  it('schedules background re-verification after startup network failure and expires immediately when server later responds 401', async () => {
    const { ctx, service, state, login, start, attach } = await hubFixture()
    await login()
    await ctx.fiber.dispose()

    // Simulate VM boot where intranet is temporarily unreachable (503).
    state.override = (_req, res) => { res.statusCode = 503; res.end(); return true }
    const restarted = await start()
    const restored = (await attach(restarted)).service
    // Speed up retry backoff for deterministic testing.
    ;(restored as unknown as { verifyRetryDelays: readonly number[] }).verifyRetryDelays = [25, 50, 100]
    const changes: unknown[] = []
    restarted.on('toolbox/changed', event => { if (event.domain === 'tpcoworkhub') changes.push(event) })

    // Optimistically allows entering workbench while unverified.
    expect(await restored.account()).toMatchObject({ configured: true, state: 'signed_in' })

    // Intranet comes back and server reports token expired (HTTP 401).
    state.override = undefined
    state.expired = true
    await vi.waitFor(async () => {
      expect(await restored.account()).toEqual({ configured: false, writable: true, state: 'expired' })
    }, { timeout: 2000 })
    expect(changes.length).toBeGreaterThanOrEqual(1)
  })
  it('recovers unavailable model gateway seamlessly when background re-verification succeeds after startup network failure', async () => {
    const { ctx, service, state, login, endpoint, start, attach } = await hubFixture()
    await login()
    await ctx.fiber.dispose()

    let offline = true
    state.override = (req, res) => {
      if (offline) { res.statusCode = 503; res.end(); return true }
      if (req.url === '/tpcoworkapi/client-config') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/v1', apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', models: [{ id: 'qwen-chat' }] }))
        return true
      }
      return false
    }
    const restarted = await start()
    await restarted.plugin(LlmRuntime).await()
    await restarted.plugin(HubModel).await()
    const restored = (await attach(restarted)).service
    ;(restored as unknown as { verifyRetryDelays: readonly number[] }).verifyRetryDelays = [25, 50, 100]

    // Both startup account verify and initial gateway refresh fail while offline.
    expect(await restored.account()).toMatchObject({ configured: true, state: 'signed_in' })
    await vi.waitFor(() => expect(restarted.tpcoworkGateway.status).toBe('unavailable'))

    // Network comes back; background verify succeeds and automatically refreshes the gateway.
    offline = false
    await vi.waitFor(() => expect(restarted.tpcoworkGateway.status).toBe('active'), { timeout: 2000 })
    expect(await restarted.llm.listModels(HubModel.providerId)).toHaveLength(1)
  })
  it('expires session immediately when Skill Store list, detail, readFile, or downloadZip receives HTTP 200 { code: 401 }', async () => {
    // 1. list() uses enveloped=false; HTTP 200 { code: 401 } must expire the session and throw session-expired.
    const listHub = await hubFixture()
    await listHub.login()
    listHub.state.override = (req, res) => {
      if (req.url !== '/tpcoworkapi/convex/query') return false
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 401, message: 'unauthorized' }))
      return true
    }
    await expect(listHub.service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(await listHub.service.account()).toEqual({ configured: false, writable: true, state: 'expired' })

    // 2. detail() receiving HTTP 200 { code: 401 } must expire the session.
    const detailHub = await hubFixture()
    await detailHub.login()
    detailHub.state.override = (req, res) => {
      if (req.url !== '/tpcoworkapi/skills/store-1') return false
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 401, message: 'unauthorized' }))
      return true
    }
    await expect(detailHub.service.detail({ id: 'store-1' })).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(await detailHub.service.account()).toEqual({ configured: false, writable: true, state: 'expired' })

    // 3. readFile() receiving HTTP 200 { code: 401 } during detail preview must expire the session.
    const fileHub = await hubFixture()
    await fileHub.login()
    fileHub.state.override = (req, res) => {
      if (!req.url?.startsWith('/tpcoworkapi/skill-versions/files?')) return false
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 401, message: 'unauthorized' }))
      return true
    }
    await expect(fileHub.service.detail({ id: 'store-1', preview: true })).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(await fileHub.service.account()).toEqual({ configured: false, writable: true, state: 'expired' })

    // 4. downloadZip() receiving HTTP 200 { code: 401 } during install must expire the session.
    const zipHub = await hubFixture()
    await zipHub.login()
    zipHub.state.override = (req, res) => {
      if (!req.url?.startsWith('/tpcoworkapi/convex/skill-version-download?')) return false
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 401, message: 'unauthorized' }))
      return true
    }
    const installRes = await zipHub.service.install(zipHub.installRequest('zip-401'))
    expect(installRes.state).toBe('failed')
    expect(installRes.error?.code).toBe('skills/tpcoworkhub-session-expired')
    expect(await zipHub.service.account()).toEqual({ configured: false, writable: true, state: 'expired' })
  })
  it('keeps a restored login while the Hub is unreachable and checks it at most once per interval', async () => {
    const { ctx, service, state, login, start, attach, requests } = await hubFixture()
    await login()
    await ctx.fiber.dispose()
    state.override = (_req, res) => { res.statusCode = 503; res.end(); return true }
    const restarted = await start()
    const restored = (await attach(restarted)).service
    expect(await restored.account()).toMatchObject({ state: 'signed_in' })
    state.override = undefined
    expect(await restored.account()).toMatchObject({ state: 'signed_in' })
    const checks = requests.filter(row => (row.body as { path?: string } | undefined)?.path === 'users:me').length
    expect(await restored.account()).toMatchObject({ state: 'signed_in' })
    expect(requests.filter(row => (row.body as { path?: string } | undefined)?.path === 'users:me')).toHaveLength(checks)
  })
  it('supports explicitly configured SHA-256 login and rejects raw secrets in reference fields', async () => {
    const { login, state, service, requests } = await hubFixture({ passwordEncoding: 'sha256' })
    await login(); expect(state.loginHash).toBe(sha256(password))
    const count = requests.filter(row => row.path === '/tpcoworkapi/users/login').length
    await expect(service.login({ username: 'test', passwordRef: 'literal secret value' })).rejects.toMatchObject({ code: 'tpcoworkhub/invalid-request' })
    expect(requests.filter(row => row.path === '/tpcoworkapi/users/login')).toHaveLength(count)
  })
  it('rejects stale versions and path traversal without committing a directory, while tolerating missing Markdown links and metadata drift', async () => {
    const { login, service, state, dir, installRequest } = await hubFixture()
    await login()
    const stale = installRequest('stale'); state.versionId = 'version-2'
    expect((await service.install(stale)).error?.code).toBe('skills/tpcoworkhub-package-changed')
    state.badMetadata = true
    expect((await service.install(installRequest('traversal'))).error?.code).toBe('skills/unsafe-resource-path')
    await expect(readFile(join(dir, 'skills/hub-sample/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    state.badMetadata = false; state.missingResource = true
    const ok = await service.install({ requestId: 'missing-link-allowed', source: { kind: 'tpcoworkhub', skillId: 'store-1' }, scope: { kind: 'user' }, conflict: 'reject' })
    expect(ok.state).toBe('installed')
    expect(await readFile(join(dir, 'skills/hub-sample/SKILL.md'), 'utf8')).toContain('A shared skill')
  })
  it('gently normalizes common SKILL.md format defects during Hub download while preserving package-changed and bad-base64 rejection', async () => {
    const { login, service, ctx, state, dir, installRequest } = await hubFixture()
    await login()
    const makeEntry = (path: string, content: string | Buffer) => {
      const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
      return { path, bytes, sha256: sha256(bytes) }
    }

    // 1. UTF-8 BOM SKILL.md is gently stripped and installed cleanly.
    state.files = [makeEntry('SKILL.md', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('---\nname: hub-sample\ndescription: BOM frontmatter\n---\nBody\n')]))]
    state.versionId = 'ver-bom'
    expect((await service.install({ requestId: 'norm-bom', source: { kind: 'tpcoworkhub', skillId: 'store-1' }, scope: { kind: 'user' }, conflict: 'replace-user' })).state).toBe('installed')
    expect((await readFile(join(dir, 'skills/hub-sample/SKILL.md'), 'utf8')).startsWith('\uFEFF')).toBe(false)
    expect((await ctx.skills.get('hub-sample'))?.content).toBe('Body')

    // 2. Missing frontmatter gets minimal valid frontmatter from Hub metadata while preserving full Markdown body.
    state.files = [makeEntry('SKILL.md', '# Missing frontmatter completely\nKeep every instruction line.\n')]
    state.versionId = 'ver-no-fm'
    expect((await service.install({ requestId: 'norm-no-fm', source: { kind: 'tpcoworkhub', skillId: 'store-1' }, scope: { kind: 'user' }, conflict: 'replace-user' })).state).toBe('installed')
    expect((await ctx.skills.get('hub-sample'))?.content).toContain('Keep every instruction line.')

    // 3. Missing declared Markdown link and malformed percent-encoding in Markdown prose no longer block download.
    state.files = [makeEntry('SKILL.md', '---\nname: hub-sample\ndescription: Needs script\n---\nRun [tool](scripts/missing.py) and [bad](scripts/%E0%A4%A.py).\n')]
    state.versionId = 'ver-missing'
    expect((await service.install({ requestId: 'norm-links', source: { kind: 'tpcoworkhub', skillId: 'store-1' }, scope: { kind: 'user' }, conflict: 'replace-user' })).state).toBe('installed')

    // 4. Non-bundled bad toolbox.json checksums no longer block download.
    const validSkill = makeEntry('SKILL.md', '---\nname: hub-sample\ndescription: Checksummed\n---\nHello\n')
    const badManifest = makeEntry('toolbox.json', JSON.stringify({ requiredFiles: ['SKILL.md'], checksums: { 'SKILL.md': '0'.repeat(64) } }))
    state.files = [validSkill, badManifest]
    state.versionId = 'ver-bad-hash'
    expect((await service.install({ requestId: 'norm-manifest', source: { kind: 'tpcoworkhub', skillId: 'store-1' }, scope: { kind: 'user' }, conflict: 'replace-user' })).state).toBe('installed')

    // 5. Stale versionId snapshot -> skills/tpcoworkhub-package-changed
    state.files = sampleFiles()
    state.versionId = 'ver-live-1'
    const liveDetail = await service.detail({ id: 'store-1' })
    state.versionId = 'ver-live-2'
    expect((await service.install({
      requestId: 'stale-version',
      source: { kind: 'tpcoworkhub', skillId: 'store-1', versionId: liveDetail.skill.versionId },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).error?.code).toBe('skills/tpcoworkhub-package-changed')

    // 6. Undecodable base64 file payload still fails with skills/tpcoworkhub-invalid-package
    state.files = [validSkill, makeEntry('assets/logo.bin', Buffer.from([1, 2, 3, 4]))]
    state.corrupt = true
    state.versionId = 'ver-bad-b64'
    expect((await service.install({ ...installRequest('corrupt-b64'), conflict: 'replace-user' })).error?.code).toBe('skills/tpcoworkhub-invalid-package')
  })
  it('only replaces its own unchanged tree and preserves user content on conflicts', async () => {
    const { login, service, state, dir, installRequest } = await hubFixture()
    await login()
    await service.install(installRequest('first'))
    state.files = sampleFiles('Updated [helper](scripts/helper.py).'); state.versionId = 'version-2'
    expect((await service.install(installRequest('no-replace'))).error?.code).toBe('skills/name-conflict')
    expect((await service.install({ ...installRequest('replace'), conflict: 'replace-owned' })).state).toBe('installed')
    await writeFile(join(dir, 'skills/hub-sample/scripts/helper.py'), 'user changes')
    expect((await service.install({ ...installRequest('preserve'), conflict: 'replace-owned' })).error?.code).toBe('skills/user-modified')
    expect(await readFile(join(dir, 'skills/hub-sample/scripts/helper.py'), 'utf8')).toBe('user changes')
  })
  it('installs and updates a store skill whose slug differs from SKILL.md name and exposes hubSkillId', async () => {
    const { ctx, login, service, state, dir, installRequest } = await hubFixture()
    await login()
    const makeFiles = (body: string) => [
      ['SKILL.md', Buffer.from(`---\nname: self-improvement\ndescription: Continuous improvement\nmetadata:\n---\n${body}\n`)],
      ['scripts/helper.py', Buffer.from('print("ok")\n')],
    ].map(([path, bytes]) => ({ path: path as string, bytes: bytes as Buffer, sha256: sha256(bytes as Buffer) }))
    state.files = makeFiles('Version 1 instructions with [helper](scripts/helper.py).')
    // Store slug stays 'hub-sample' (id 'store-1') while SKILL.md name is 'self-improvement'.
    const first = await service.install(installRequest('slug-mismatch-v1'))
    expect(first.state).toBe('installed')
    expect((await ctx.skills.get('self-improvement'))?.content).toContain('Version 1 instructions')
    expect(await readFile(join(dir, 'skills/self-improvement/SKILL.md'), 'utf8')).toContain('name: self-improvement')
    const catalog = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx), namespace: 'toolboxSkills', method: 'inventory', args: { request: {} } }) as Awaited<ReturnType<typeof ctx.toolboxSkills.inventory>>
    expect(catalog.items).toEqual([expect.objectContaining({
      id: first.skillId, name: 'self-improvement', origin: 'tpcoworkhub', hubSkillId: 'store-1', managed: true,
    })])
    state.files = makeFiles('Version 2 instructions with [helper](scripts/helper.py).')
    state.versionId = 'version-2'
    const updated = await service.install({ ...installRequest('slug-mismatch-v2'), conflict: 'replace-owned' })
    expect(updated.state).toBe('installed')
    expect((await ctx.skills.get('self-improvement'))?.content).toContain('Version 2 instructions')
  })
  it('cancels a download through the Gateway and retries with a new request, then withdraws its resolver on unload', async () => {
    const { login, service, state, ctx, dir, installRequest, fiber, installer } = await hubFixture()
    await login(); state.hold = deferred()
    const controller = new AbortController()
    const pending = ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'install', args: { request: installRequest('cancel') }, signal: controller.signal })
    await state.entered.promise
    controller.abort()
    await pending.catch(() => undefined)
    await installer.cancel({ operationId: 'cancel' })
    await expect(readFile(join(dir, 'skills/hub-sample/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    state.hold.resolve(); state.hold = undefined
    expect((await service.install(installRequest('retry'))).state).toBe('installed')
    await fiber.dispose()
    expect((await installer.install(installRequest('after-unload'))).error?.code).toBe('skills/source-unavailable')
    await expect(ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'account', args: {} })).rejects.toMatchObject({ code: 'gateway/definition-unavailable' })
  })
  it('times out network operations, refuses redirects and never exposes remote error bodies', async () => {
    const { login, service, state } = await hubFixture({ requestTimeoutMs: 100 })
    await login(); state.hold = deferred()
    const detail = await service.detail({ id: 'store-1' })
    const failed = await service.install({ requestId: 'timeout', source: { kind: 'tpcoworkhub', skillId: 'store-1', versionId: detail.skill.versionId, fingerprint: detail.fingerprint }, scope: { kind: 'user' }, conflict: 'reject' })
    expect(failed.error?.code).toBe('skills/tpcoworkhub-timeout')
    state.hold.resolve(); state.hold = undefined
    state.override = (req, res) => { if (req.url !== '/tpcoworkapi/convex/query') return false; res.statusCode = 302; res.setHeader('Location', 'http://127.0.0.1:1/' + secret); res.end(); return true }
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/network' })
    state.override = (_req, res) => { res.statusCode = 503; res.end(secret); return true }
    try { await service.list({}); throw new Error('expected failure') } catch (error) { expect(String(error)).not.toContain(secret); expect(error).toMatchObject({ code: 'tpcoworkhub/server-error' }) }
  })
  it('uploads the complete snapshot only on publish, excludes private files, and replays request IDs without duplicate publication', async () => {
    const { login, service, ctx, dir, installRequest, requests, state } = await hubFixture()
    await login(); const installed = await service.install(installRequest('first'))
    const path = join(dir, 'skills/hub-sample')
    await writeFile(join(path, '.env'), 'API_KEY=private')
    await writeFile(join(path, 'USER.md'), 'private profile')
    await mkdir(join(path, '.git')); await writeFile(join(path, '.git/config'), 'private')
    expect(requests.filter(row => row.path === '/tpcoworkapi/skills/publish')).toHaveLength(0)
    const request = { requestId: 'publish-once', sourceSkillId: installed.skillId!, slug: 'hub-sample', displayName: 'Shared sample', version: '1.0.0' }
    const result = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxTpcoworkHub', method: 'publish', args: { request } })
    expect(result).toMatchObject({ skillId: 'published-1', fileCount: 3 })
    expect(state.uploaded.map(file => file.path).sort()).toEqual(['SKILL.md', 'assets/template.bin', 'scripts/helper.py'])
    expect(state.uploaded.find(file => file.path === 'assets/template.bin')?.bytes).toEqual(new Uint8Array([0, 255, 10, 128, 200]))
    expect(await service.publish(request)).toEqual(result)
    expect(requests.filter(row => row.path === '/tpcoworkapi/skills/publish')).toHaveLength(1)
    await expect(service.publish({ ...request, version: '2.0.0' })).rejects.toMatchObject({ code: 'tpcoworkhub/request-conflict' })
  })
  it('blocks embedded secrets, resource links to excluded personal files, symlinks and unlisted sources before any upload', async () => {
    const { login, service, dir, installRequest, requests } = await hubFixture()
    await login(); const installed = await service.install(installRequest('first'))
    const path = join(dir, 'skills/hub-sample')
    const request = { requestId: 'unsafe', sourceSkillId: installed.skillId!, slug: 'hub-sample', displayName: 'Sample', version: '1.0.0' }
    await writeFile(join(path, 'scripts/helper.py'), 'api_key = "a-real-looking-sensitive-value"')
    await expect(service.publish(request)).rejects.toMatchObject({ code: 'tpcoworkhub/unsafe-upload' })
    await writeFile(join(path, 'scripts/helper.py'), 'print("safe")')
    await symlink('/etc/hosts', join(path, 'assets/link'))
    await expect(service.publish({ ...request, requestId: 'link' })).rejects.toMatchObject({ code: 'tpcoworkhub/unsafe-upload' })
    await unlink(join(path, 'assets/link'))
    await writeFile(join(path, 'SKILL.md'), '---\nname: hub-sample\ndescription: Sample\n---\nRead [profile](USER.md).')
    await writeFile(join(path, 'USER.md'), 'personal profile')
    await expect(service.publish({ ...request, requestId: 'private-dependency' })).rejects.toMatchObject({ code: 'tpcoworkhub/invalid-package' })
    await expect(service.publish({ ...request, requestId: 'unknown', sourceSkillId: 'unknown' })).rejects.toMatchObject({ code: 'tpcoworkhub/source-changed' })
    expect(requests.filter(row => row.path === '/tpcoworkapi/skills/publish')).toHaveLength(0)
  })
  it('reports a rejected or uncertain upload without automatic publication retries', async () => {
    const { login, service, installRequest, requests, state } = await hubFixture()
    await login(); const installed = await service.install(installRequest('first'))
    const request = { requestId: 'rejected', sourceSkillId: installed.skillId!, slug: 'hub-sample', displayName: 'Sample', version: '1.0.0' }
    state.publishMode = 'rejected'
    await expect(service.publish(request)).rejects.toMatchObject({ code: 'tpcoworkhub/publish-rejected' })
    state.publishMode = 'business-failed'
    await expect(service.publish({ ...request, requestId: 'business-failed' })).rejects.toMatchObject({ code: 'tpcoworkhub/publish-rejected' })
    state.publishMode = 'invalid'
    const ambiguous = { ...request, requestId: 'ambiguous' }
    await expect(service.publish(ambiguous)).rejects.toMatchObject({ code: 'tpcoworkhub/publish-uncertain' })
    await expect(service.publish(ambiguous)).rejects.toMatchObject({ code: 'tpcoworkhub/publish-uncertain' })
    expect(requests.filter(row => row.path === '/tpcoworkapi/skills/publish')).toHaveLength(3)
  })
  it('does not log out on publish permission errors, and reports invalid sessions even with read-only credentials', async () => {
    const { login, service, state, installRequest, ctx } = await hubFixture()
    await login(); const installed = await service.install(installRequest('first'))
    state.override = (req, res) => { if (req.url !== '/tpcoworkapi/skills/publish') return false; res.statusCode = 403; res.end(secret); return true }
    await expect(service.publish({ requestId: 'forbidden', sourceSkillId: installed.skillId!, slug: 'hub-sample', displayName: 'Sample', version: '1.0.0' })).rejects.toMatchObject({ code: 'tpcoworkhub/publish-rejected' })
    expect(await service.account()).toMatchObject({ configured: true })
    ctx.credentials.modifyRecord = async () => { throw new Error('read-only') }
    state.expired = true
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(await service.account()).toMatchObject({ configured: false, state: 'expired' })
    await expect(service.list({})).rejects.toMatchObject({ code: 'tpcoworkhub/session-expired' })
  })
  it('switches between protocol and loopback login modes, resets to protocol after login/logout, and safely ignores legacy retired-channel cache', async () => {
    const { ctx, service, endpoint } = await hubFixture({
      // Legacy profiles may still carry retired channel keys; Host must ignore them without failing.
      ...({ outsourceEndpointOverride: 'https://api.isp.tpasset.com' } as Record<string, unknown>),
    })
    const internal = service as unknown as {
      defaultHubEndpoint: string
      defaultSsoPortalUrl: string
    }
    internal.defaultHubEndpoint = endpoint
    internal.defaultSsoPortalUrl = 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler'

    expect(await service.browserAuth()).toEqual({
      loginUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
      timeoutMs: 300000,
      mode: 'protocol',
    })
    expect(await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'selectLoginAuthMode',
      args: { request: { mode: 'loopback' } },
    })).toEqual({ mode: 'loopback' })
    expect(await service.browserAuth()).toEqual({
      loginUrl: `${endpoint}/tp-cowork/desktop/authorize`,
      timeoutMs: 300000,
      mode: 'loopback',
    })

    // Completing browser sign-in resets preferred auth mode back to default protocol.
    expect(await service.acceptBrowserSession({ token: secret })).toEqual({ configured: true })
    expect(await service.account()).toMatchObject({ configured: true, state: 'signed_in' })
    expect(await service.browserAuth()).toEqual({
      loginUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
      timeoutMs: 300000,
      mode: 'protocol',
    })

    // Switching to loopback then logging out also resets back to protocol.
    await service.selectLoginAuthMode({ mode: 'loopback' })
    await service.logout()
    expect(await service.browserAuth()).toEqual({
      loginUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
      timeoutMs: 300000,
      mode: 'protocol',
    })

    // Legacy stored session pointing to a retired endpoint is gracefully treated as signed_out without throwing.
    await ctx.credentials.modifyRecord(sessionKey, async () => ({
      kind: 'grant',
      payload: { endpoint: 'https://api.isp.tpasset.com', token: secret, user: { id: 'u-old', username: 'old-user' } },
    }))
    expect(await service.account()).toMatchObject({ configured: false, state: 'signed_out' })
  })

  it('injects normalized client metadata headers on every Hub request and persists a non-legacy deviceId across restarts', async () => {
    vi.stubEnv('TPCOWORK_APP_VERSION', 'v1.4.2-rc.1')
    vi.stubEnv('DSH_CLIENT_VERSION', '0.2.1-rc.3')
    onTestFinished(() => vi.unstubAllEnvs())
    const { ctx, endpoint, state, received, service, login, start, attach } = await hubFixture()
    state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/client-config') return false
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({
        userId: 'user-1', quotaStatus: 'active', baseURL: endpoint + '/modelgw/v1',
        apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', models: [{ id: 'qwen-chat' }],
      }))
      return true
    }
    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()
    await login()
    await service.list({})
    await vi.waitFor(() => expect(received.some(row => row.path === '/tpcoworkapi/client-config')).toBe(true))
    await vi.waitFor(() => expect(received.some(row => row.path === '/tpcoworkapi/client/heartbeat')).toBe(true))

    const expectedPlatform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'unknown'
    const expectedArch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch
    const expectedUa = `TPCowork/1.4.2-rc.1 (${expectedPlatform}; ${expectedArch})`

    const hubCalls = received.filter(row => row.path.startsWith('/tpcoworkapi/'))
    const paths = new Set(hubCalls.map(row => row.path))
    expect(paths).toContain('/tpcoworkapi/users/login')
    expect(paths).toContain('/tpcoworkapi/client-config')
    expect(paths).toContain('/tpcoworkapi/convex/query')
    expect(paths).toContain('/tpcoworkapi/client/heartbeat')

    const firstDeviceId = String(hubCalls[0]?.headers['x-cowork-device-id'] ?? '')
    expect(firstDeviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(firstDeviceId.toLowerCase()).not.toBe('legacy')
    for (const row of hubCalls) {
      expect(row.headers['user-agent']).toBe(expectedUa)
      expect(row.headers['x-cowork-version']).toBe('1.4.2-rc.1')
      expect(row.headers['x-cowork-platform']).toBe(expectedPlatform)
      expect(row.headers['x-cowork-arch']).toBe(expectedArch)
      expect(row.headers['x-cowork-device-id']).toBe(firstDeviceId)
    }

    const heartbeat = hubCalls.find(row => row.path === '/tpcoworkapi/client/heartbeat')
    expect(heartbeat?.body).toEqual({
      deviceId: firstDeviceId,
      appVersion: '1.4.2-rc.1',
      platform: expectedPlatform,
      arch: expectedArch,
    })

    await ctx.fiber.dispose()
    const countBeforeRestart = received.length
    const restarted = await start()
    await attach(restarted)
    await vi.waitFor(() => expect(received.slice(countBeforeRestart).some(row => row.path === '/tpcoworkapi/client/heartbeat')).toBe(true))
    const restartedBeat = received.slice(countBeforeRestart).find(row => row.path === '/tpcoworkapi/client/heartbeat')
    expect(restartedBeat?.headers['x-cowork-device-id']).toBe(firstDeviceId)
    expect(restartedBeat?.body).toMatchObject({ deviceId: firstDeviceId, appVersion: '1.4.2-rc.1' })
  })

  it('sends best-effort offline on logout, account switch, and plugin dispose, and sends nothing when signed out', async () => {
    const { ctx, endpoint, received, service, login, start, attach } = await hubFixture()
    expect(received).toHaveLength(0)

    await login()
    await vi.waitFor(() => expect(received.some(row => row.path === '/tpcoworkapi/client/heartbeat')).toBe(true))
    const deviceId = String(received.find(row => row.path === '/tpcoworkapi/client/heartbeat')?.headers['x-cowork-device-id'])

    await service.logout()
    await vi.waitFor(() => expect(received.some(row => row.path === '/tpcoworkapi/client/offline')).toBe(true))
    const logoutOffline = received.find(row => row.path === '/tpcoworkapi/client/offline')
    expect(logoutOffline?.headers.authorization).toBe(`Bearer ${secret}`)
    expect(logoutOffline?.body).toEqual({ deviceId })

    // Switching to another account without explicit logout sends /offline for the previous account before /heartbeat for the next.
    const switchHub = await hubFixture()
    const switchUser2Token = 'fixture-user-2-token'
    switchHub.state.override = (request, response) => {
      if (request.url === '/tpcoworkapi/convex/query' && request.headers.authorization === `Bearer ${switchUser2Token}`) {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ _id: 'user-2', username: 'second-user', name: 'Second User' }))
        return true
      }
      if (request.url === '/tpcoworkapi/client/heartbeat' || request.url === '/tpcoworkapi/client/offline') {
        if (request.headers.authorization === `Bearer ${switchUser2Token}`) {
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify({ code: 200, message: 'ok', data: request.url.endsWith('/heartbeat') ? { serverTime: Date.now(), nextIntervalSec: 60 } : null }))
          return true
        }
      }
      return false
    }
    await switchHub.login()
    await vi.waitFor(() => expect(switchHub.received.some(row => row.path === '/tpcoworkapi/client/heartbeat' && row.headers.authorization === `Bearer ${secret}`)).toBe(true))
    await switchHub.service.acceptBrowserSession({ token: switchUser2Token })
    await vi.waitFor(() => {
      expect(switchHub.received.some(row => row.path === '/tpcoworkapi/client/offline' && row.headers.authorization === `Bearer ${secret}`)).toBe(true)
      expect(switchHub.received.some(row => row.path === '/tpcoworkapi/client/heartbeat' && row.headers.authorization === `Bearer ${switchUser2Token}`)).toBe(true)
    })

    // Plugin disposal (host shutdown) while the server is still listening sends best-effort /offline before closing.
    const shutdownCtx = await start()
    const attached = await attach(shutdownCtx)
    expect(endpoint).toBeTruthy()
    await attached.service.login({ username: 'fixture-user', passwordRef: 'HUB_PASSWORD' })
    await vi.waitFor(() => expect(received.filter(row => row.path === '/tpcoworkapi/client/heartbeat').length).toBeGreaterThanOrEqual(2))
    const offlineBeforeDispose = received.filter(row => row.path === '/tpcoworkapi/client/offline').length
    await attached.fiber.dispose()
    expect(received.filter(row => row.path === '/tpcoworkapi/client/offline').length).toBe(offlineBeforeDispose + 1)
    expect(received.filter(row => row.path === '/tpcoworkapi/client/offline').at(-1)?.body).toEqual({ deviceId })
    // Context disposal completed without error and cleaned up.
    expect(shutdownCtx.get('toolboxTpcoworkHub')).toBeUndefined()
    expect(ctx.get('toolboxTpcoworkHub')).toBeDefined()
  })

  it('silently tolerates heartbeat/offline server failures and stops heartbeat on 401 expiration', async () => {
    const { service, state, login, received } = await hubFixture()
    state.override = (request, response) => {
      if (request.url === '/tpcoworkapi/client/heartbeat' || request.url === '/tpcoworkapi/client/offline') {
        response.statusCode = 500
        response.end('internal error ' + secret)
        return true
      }
      return false
    }

    await expect(login()).resolves.toEqual({ configured: true })
    await vi.waitFor(() => expect(received.some(row => row.path === '/tpcoworkapi/client/heartbeat')).toBe(true))
    expect(await service.account()).toMatchObject({ state: 'signed_in' })
    expect((await service.list({})).items).toHaveLength(2)
    await expect(service.logout()).resolves.toBeUndefined()
    expect(received.some(row => row.path === '/tpcoworkapi/client/offline')).toBe(true)
    expect(await service.account()).toMatchObject({ state: 'signed_out' })

    // Drive an explicit 401 heartbeat on a fresh fixture to assert session expiration and timer shutdown.
    const expiredFixture = await hubFixture()
    expiredFixture.state.override = (request, response) => {
      if (request.url !== '/tpcoworkapi/client/heartbeat') return false
      response.statusCode = 401
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ code: 401, message: 'expired' }))
      return true
    }
    await expiredFixture.login()
    await vi.waitFor(() => expect(expiredFixture.received.some(row => row.path === '/tpcoworkapi/client/heartbeat')).toBe(true))
    await vi.waitFor(async () => expect(await expiredFixture.service.account()).toMatchObject({ state: 'expired' }))
  })

  it('parses ownerHandle and skillName, falls back to SKILL.md on preview, and handles separateUserRoot same-source update vs cross-source replace-user', async () => {
    const { ctx, endpoint, userRoot, dir, service, state, login } = await hubFixture({ separateUserRoot: true })
    await login()
    const makeSkill = (body: string) => [
      ['SKILL.md', Buffer.from(`---\nname: self-improvement\ndescription: Learn continuously\n---\n${body}\n`)],
      ['scripts/helper.py', Buffer.from('print("ok")\n')],
    ].map(([path, bytes]) => ({ path: path as string, bytes: bytes as Buffer, sha256: sha256(bytes as Buffer) }))
    const filesWang = makeSkill('Wang v1')
    const filesAdminV1 = makeSkill('Admin v1')
    const filesAdminV2 = makeSkill('Admin v2')
    let adminVersion: 'v1' | 'v2' = 'v1'
    state.override = (req, res) => {
      const send = (data: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); return true }
      const env = (data: unknown) => send({ code: 200, message: 'ok', data })
      if (req.url === '/tpcoworkapi/convex/query') {
        return false
      }
      if (req.url === '/tpcoworkapi/skills/skill-wang') {
        return env({
          skill: { id: 'skill-wang', slug: 'self-improving-agent', description: 'Wang skill' },
          ownerHandle: 'wangyb',
          latestVersion: { id: 'ver-wang-1', version: '1.0.0' },
          files: filesWang.map(file => ({ path: file.path, size: file.bytes.byteLength, sha256: file.sha256, contentType: 'text/plain' })),
        })
      }
      if (req.url === '/tpcoworkapi/skills/skill-admin') {
        const current = adminVersion === 'v1' ? filesAdminV1 : filesAdminV2
        return env({
          skill: { id: 'skill-admin', slug: 'self-improvement', skillName: 'self-improvement', description: 'Admin skill' },
          ownerHandle: 'admin',
          latestVersion: { id: adminVersion === 'v1' ? 'ver-admin-1' : 'ver-admin-2', version: adminVersion === 'v1' ? '1.0.0' : '1.0.2' },
          files: current.map(file => ({ path: file.path, size: file.bytes.byteLength, sha256: file.sha256, contentType: 'text/plain' })),
        })
      }
      if (req.url?.startsWith('/tpcoworkapi/skill-versions/files?')) {
        const params = new URL(req.url, 'http://fixture').searchParams
        const versionId = params.get('versionId')
        const path = params.get('path')
        const pool = versionId === 'ver-wang-1' ? filesWang : versionId === 'ver-admin-1' ? filesAdminV1 : filesAdminV2
        const file = pool.find(item => item.path === path)!
        return env({ path: file.path, size: file.bytes.byteLength, sha256: file.sha256, contentType: 'text/plain', encoding: 'utf8', content: Buffer.from(file.bytes).toString('utf8') })
      }
      return false
    }

    // List parses ownerHandle & skillName and searches across both
    const prevOverride = state.override
    state.override = (req, res) => {
      if (req.url === '/tpcoworkapi/convex/query') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          isDone: true,
          page: [
            { skill: { _id: 'skill-wang', slug: 'self-improving-agent', latestVersionId: 'ver-wang-1', visibility: 'public', approvalStatus: 'approved' }, latestVersion: { version: '1.0.0' }, ownerHandle: 'wangyb' },
            { skill: { _id: 'skill-admin', slug: 'self-improvement', skillName: 'self-improvement', latestVersionId: 'ver-admin-2', visibility: 'public', approvalStatus: 'approved' }, latestVersion: { version: '1.0.2' }, owner: { username: 'admin' } },
          ],
        }))
        return true
      }
      return prevOverride(req, res)
    }
    const listed = await service.list({})
    expect(listed.items).toEqual([
      expect.objectContaining({ id: 'skill-wang', name: 'self-improving-agent', ownerHandle: 'wangyb', versionId: 'ver-wang-1', version: '1.0.0' }),
      expect.objectContaining({ id: 'skill-admin', name: 'self-improvement', ownerHandle: 'admin', skillName: 'self-improvement', versionId: 'ver-admin-2', version: '1.0.2' }),
    ])
    expect((await service.list({ query: 'wangyb' })).items.map(item => item.id)).toEqual(['skill-wang'])

    // Detail preview infers skillName from SKILL.md when older server omits skillName
    const wangPreview = await service.detail({ id: 'skill-wang', preview: true })
    expect(wangPreview.skill).toMatchObject({ id: 'skill-wang', ownerHandle: 'wangyb', skillName: 'self-improvement' })

    // Install wangyb/self-improving-agent into userRoot (not profile root)
    const installedWang = await service.install({
      requestId: 'hub-sep-wang',
      source: { kind: 'tpcoworkhub', skillId: 'skill-wang', versionId: 'ver-wang-1', fingerprint: wangPreview.fingerprint },
      scope: { kind: 'user' },
      conflict: 'reject',
    })
    expect(installedWang.state).toBe('installed')
    await expect(readFile(join(dir, 'skills/self-improvement/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    const wangMarker = JSON.parse(await readFile(join(userRoot, 'self-improvement/.toolbox-install.json'), 'utf8'))
    expect(wangMarker).toMatchObject({ source: 'tpcoworkhub:skill-wang', version: 'ver-wang-1', hubEndpoint: endpoint, slug: 'self-improving-agent' })

    // Updating with admin/self-improvement under replace-owned fails with skills/source-mismatch
    const adminV1 = await service.detail({ id: 'skill-admin' })
    expect((await service.install({
      requestId: 'hub-sep-mismatch',
      source: { kind: 'tpcoworkhub', skillId: 'skill-admin', versionId: 'ver-admin-1', fingerprint: adminV1.fingerprint },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })).error?.code).toBe('skills/source-mismatch')

    // Explicit replace-user switches ownership to admin/self-improvement
    expect((await service.install({
      requestId: 'hub-sep-replace-user',
      source: { kind: 'tpcoworkhub', skillId: 'skill-admin', versionId: 'ver-admin-1', fingerprint: adminV1.fingerprint },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).state).toBe('installed')
    expect((await ctx.skills.get('self-improvement'))?.content).toContain('Admin v1')
    expect(JSON.parse(await readFile(join(userRoot, 'self-improvement/.toolbox-install.json'), 'utf8'))).toMatchObject({
      source: 'tpcoworkhub:skill-admin',
      version: 'ver-admin-1',
      hubEndpoint: endpoint,
      slug: 'self-improvement',
    })

    // Subsequent same-source update to admin v2 succeeds under replace-owned in separateUserRoot
    adminVersion = 'v2'
    const adminV2 = await service.detail({ id: 'skill-admin' })
    expect((await service.install({
      requestId: 'hub-sep-admin-v2',
      source: { kind: 'tpcoworkhub', skillId: 'skill-admin', versionId: 'ver-admin-2', fingerprint: adminV2.fingerprint },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })).state).toBe('installed')
    expect((await ctx.skills.get('self-improvement'))?.content).toContain('Admin v2')
  })

  it('returns protocol mode with allowlisted SSO portal by default and switches to loopback when requested or on endpointOverride', async () => {
    const { service } = await hubFixture({ endpointOverride: '' })
    const internal = service as unknown as {
      defaultHubEndpoint: string
      defaultSsoPortalUrl: string
    }
    internal.defaultHubEndpoint = 'http://isptest.tpasset.com:54905'
    internal.defaultSsoPortalUrl = 'https://login.test.cntaiping.com'
    expect(await service.browserAuth()).toEqual({
      loginUrl: 'https://login.test.cntaiping.com',
      timeoutMs: 300000,
      mode: 'protocol',
    })
    await service.selectLoginAuthMode({ mode: 'loopback' })
    expect(await service.browserAuth()).toEqual({
      loginUrl: 'http://isptest.tpasset.com:54905/tp-cowork/desktop/authorize',
      timeoutMs: 300000,
      mode: 'loopback',
    })

    await service.selectLoginAuthMode({ mode: 'protocol' })
    internal.defaultHubEndpoint = 'https://isp.tpasset.com'
    internal.defaultSsoPortalUrl = 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler'
    expect(await service.browserAuth()).toEqual({
      loginUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
      timeoutMs: 300000,
      mode: 'protocol',
    })
    await service.selectLoginAuthMode({ mode: 'loopback' })
    expect(await service.browserAuth()).toEqual({
      loginUrl: 'https://isp.tpasset.com/tp-cowork/desktop/authorize',
      timeoutMs: 300000,
      mode: 'loopback',
    })

    // Manual endpointOverride pointing to a local/custom Hub must use loopback rather than the SSO portal.
    const overridden = await hubFixture({ endpointOverride: 'http://localhost:8080' })
    const overriddenInternal = overridden.service as unknown as {
      defaultHubEndpoint: string
      defaultSsoPortalUrl: string
    }
    overriddenInternal.defaultHubEndpoint = 'https://isp.tpasset.com'
    overriddenInternal.defaultSsoPortalUrl = 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler'
    expect(await overridden.service.browserAuth()).toEqual({
      loginUrl: 'http://localhost:8080/tp-cowork/desktop/authorize',
      timeoutMs: 300000,
      mode: 'loopback',
    })
  })

  it('exchanges a one-time handoff code via desktop-handoff-exchange, loads models/MCP/skillAuth, handles account switching and redacts secrets', async () => {
    const validCode = 'HandoffCode_0123456789abcdef0123456789ABCDE'
    const switchCode = 'SwitchCode_9876543210fedcba9876543210ZYXWVU'
    const expiredCode = 'ExpiredCode_0123456789abcdef0123456789ABCDE'
    const user2Token = 'handoff-user-2-access-token-secret'
    const diagnosticRecords: unknown[] = []
    const { ctx, endpoint, state, received, service } = await hubFixture()
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (record: unknown) => { diagnosticRecords.push(record) },
    } as never)

    let flatResponse = false
    state.override = (request, response) => {
      if (request.url === '/tpcoworkapi/users/desktop-handoff-exchange') {
        const last = received.at(-1)
        const code = (last?.body as { code?: string } | undefined)?.code
        response.setHeader('Content-Type', 'application/json')
        if (code === validCode) {
          response.end(JSON.stringify(flatResponse
            ? { accessToken: secret }
            : { code: 200, message: 'ok', data: { accessToken: secret } }))
          return true
        }
        if (code === switchCode) {
          response.end(JSON.stringify({ code: 200, message: 'ok', data: { accessToken: user2Token } }))
          return true
        }
        response.statusCode = 401
        response.end(JSON.stringify({ code: 401, message: `expired ${String(code)}` }))
        return true
      }
      if (request.url === '/tpcoworkapi/convex/query' && request.headers.authorization === `Bearer ${user2Token}`) {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ _id: 'user-2', username: 'portal-user-2', name: 'Portal User 2' }))
        return true
      }
      if (request.url === '/tpcoworkapi/client-config') {
        const isUser2 = request.headers.authorization === `Bearer ${user2Token}`
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({
          userId: isUser2 ? 'user-2' : 'user-1',
          quotaStatus: 'active',
          baseURL: endpoint + '/modelgw/v1',
          apiKey: isUser2 ? 'sk-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' : 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          defaultModel: isUser2 ? 'model-user-2' : 'model-user-1',
          models: [{ id: isUser2 ? 'model-user-2' : 'model-user-1' }],
        }))
        return true
      }
      if ((request.url === '/tpcoworkapi/client/heartbeat' || request.url === '/tpcoworkapi/client/offline')
        && request.headers.authorization === `Bearer ${user2Token}`) {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ code: 200, message: 'ok', data: request.url.endsWith('/heartbeat') ? { serverTime: Date.now(), nextIntervalSec: 60 } : null }))
        return true
      }
      return false
    }

    await ctx.plugin(LlmRuntime).await()
    await ctx.plugin(HubModel).await()

    // Invalid handoff code format is rejected before hitting the Hub.
    await expect(service.acceptHandoffCode({ code: 'too-short' })).rejects.toMatchObject({ code: 'tpcoworkhub/invalid-request' })
    await expect(service.acceptHandoffCode({ code: `${'a'.repeat(42)}!` })).rejects.toMatchObject({ code: 'tpcoworkhub/invalid-request' })
    expect(received.some(row => row.path === '/tpcoworkapi/users/desktop-handoff-exchange')).toBe(false)

    // Standard enveloped exchange via Typert Gateway sends no Authorization header and loads models.
    expect(await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'acceptHandoffCode',
      args: { request: { code: validCode } },
    })).toEqual({ configured: true })
    const exchangeCall = received.find(row => row.path === '/tpcoworkapi/users/desktop-handoff-exchange')
    expect(exchangeCall?.method).toBe('POST')
    expect(exchangeCall?.headers.authorization).toBeUndefined()
    expect(exchangeCall?.body).toEqual({ code: validCode })
    expect(await service.account()).toMatchObject({ state: 'signed_in', user: { id: 'user-1', username: 'fixture-user' } })
    await vi.waitFor(async () => expect((await ctx.llm.listModels(HubModel.providerId)).map(model => model.id)).toEqual(['model-user-1']))

    // Expired/invalid handoff code fails cleanly without touching the existing signed-in session or leaking the code.
    const expiredErr = await service.acceptHandoffCode({ code: expiredCode }).catch(error => error)
    expect(expiredErr).toMatchObject({ code: 'tpcoworkhub/login-failed' })
    expect(JSON.stringify(expiredErr)).not.toContain(expiredCode)
    expect(await service.account()).toMatchObject({ state: 'signed_in', user: { id: 'user-1', username: 'fixture-user' } })

    // Switching account via a new handoff code sends /offline for user-1, updates models to user-2, and sends /heartbeat for user-2.
    expect(await service.acceptHandoffCode({ code: switchCode })).toEqual({ configured: true })
    expect(await service.account()).toMatchObject({ state: 'signed_in', user: { id: 'user-2', username: 'portal-user-2' } })
    await vi.waitFor(async () => expect((await ctx.llm.listModels(HubModel.providerId)).map(model => model.id)).toEqual(['model-user-2']))
    await vi.waitFor(() => {
      expect(received.some(row => row.path === '/tpcoworkapi/client/offline' && row.headers.authorization === `Bearer ${secret}`)).toBe(true)
      expect(received.some(row => row.path === '/tpcoworkapi/client/heartbeat' && row.headers.authorization === `Bearer ${user2Token}`)).toBe(true)
    })

    // Flat `{ accessToken }` response shape is also supported.
    flatResponse = true
    expect(await service.acceptHandoffCode({ code: validCode })).toEqual({ configured: true })
    expect(await service.account()).toMatchObject({ state: 'signed_in', user: { id: 'user-1', username: 'fixture-user' } })

    // Failures during exchange or subsequent users:me verification must redact both handoff code and exchanged accessToken.
    const leakyCode = 'LeakyCode_0123456789abcdef0123456789ABCDEFG'
    const leakyTokenCode = 'LeakyTokCode_0123456789abcdef0123456789ABCD'
    const leakyAccessToken = 'handoff-leaky-access-token-must-redact'
    const originalFetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/tpcoworkapi/users/desktop-handoff-exchange') && typeof init?.body === 'string') {
        if (init.body.includes(leakyCode)) return Promise.reject(new Error(`connect failed for ${leakyCode}`))
        if (init.body.includes(leakyTokenCode)) {
          return Promise.resolve(new Response(JSON.stringify({ code: 200, message: 'ok', data: { accessToken: leakyAccessToken } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }))
        }
      }
      if (url.endsWith('/tpcoworkapi/convex/query') && init?.headers && new Headers(init.headers).get('authorization') === `Bearer ${leakyAccessToken}`) {
        return Promise.reject(new Error(`verify failed for ${leakyTokenCode} and ${leakyAccessToken}`))
      }
      return originalFetch(input, init)
    })
    onTestFinished(() => fetchSpy.mockRestore())
    expect(await service.acceptHandoffCode({ code: leakyCode }).catch(error => error)).toMatchObject({ code: 'tpcoworkhub/network' })
    expect(await service.acceptHandoffCode({ code: leakyTokenCode }).catch(error => error)).toMatchObject({ code: 'tpcoworkhub/network' })
    const serializedLogs = JSON.stringify(diagnosticRecords)
    expect(serializedLogs).not.toContain(expiredCode)
    expect(serializedLogs).not.toContain(leakyCode)
    expect(serializedLogs).not.toContain(leakyTokenCode)
    expect(serializedLogs).not.toContain(leakyAccessToken)
    expect(serializedLogs).not.toContain(validCode)
    expect(serializedLogs).not.toContain(switchCode)
    expect(serializedLogs).not.toContain(secret)
    expect(serializedLogs).not.toContain(user2Token)
  })
})
