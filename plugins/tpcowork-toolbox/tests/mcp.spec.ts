import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import McpResources from '@deepseek-ai/dsh-mcp-resources'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { McpDefinition, TaskContext } from '../src/contracts/index.ts'
import { GATEWAY_CONFIG_REVISION_BASE, matchesMcpPin } from '../src/task-context.ts'
import { managementContribution } from '../src/client/remote.ts'
import * as mcp from '../src/host/mcp/index.ts'
import { parseDefinition } from '../src/host/mcp/schema.ts'
import { filterOversizedMcpTools, JUYUAN_CORE_TOOLS } from '../src/host/mcp/tool-filter.ts'
import { sanitizeMcpError } from '../../../../deepseek-harness/packages/mcp/mcp-client/src/redact.ts'
import { startHttpMcpFixture } from '../../../../deepseek-harness/packages/mcp/mcp-client/tests/http-fixture.ts'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'

const roots: Context[] = []
vi.setConfig({ testTimeout: 15000 })
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())) })
const stdio: McpDefinition = { id: 'local', label: 'Local', origin: 'custom', enabled: true, transport: 'stdio', command: process.execPath, args: [fileURLToPath(new URL('../../../../deepseek-harness/packages/mcp/mcp-client/tests/fixtures/toolbox-server.mjs', import.meta.url))], credentials: [] }
function task(sessionId: string, ids = ['local']): TaskContext {
  return { schemaVersion: 1, taskId: 'task-' + sessionId, sessionId, submittedAt: Date.now(), catalogRevision: 1, team: null, skills: [], mcp: ids.map(id => ({ id, configRevision: 1 })) }
}
async function setup(definitions: McpDefinition[] = [stdio], secrets: Record<string, string> = {}, timeoutMs = 10000) {
  const ctx = new Context(); roots.push(ctx)
  await ctx.plugin(TypertRegistry); await ctx.plugin(RemoteAccess); await ctx.plugin(TypertGateway); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime); await ctx.plugin(McpResources)
  let rows = definitions.map(definition => ({ definition: structuredClone(definition), revision: 1 }))
  let removed: string[] = []; let settingsRevision = 1; let configRevision = 1
  const write = vi.fn(async (_namespace, operations, expected) => {
    expect(expected).toBe(settingsRevision++)
    for (const operation of operations) {
      if (operation.path.at(-1) === 'servers') rows = structuredClone(operation.value)
      if (operation.path.at(-1) === 'removedBundled') removed = structuredClone(operation.value)
      if (operation.path.at(-1) === 'configRevision') configRevision = operation.value
    }
  })
  await ctx.plugin({ apply(inner: Context) {
    inner.provide('settings', { describe: () => [{ ns: 'toolbox-mcp', revision: settingsRevision }], mutate: write } as never)
    inner.provide('credentials', { describe: async ref => ({ configured: !!secrets[ref], writable: true }), resolve: async ref => secrets[ref] ? { value: secrets[ref], source: 'test' } : undefined,
      set: async (ref, value) => { secrets[ref] = value }, unset: async ref => { delete secrets[ref] } } as never)
  } })
  const module = await ctx.plugin({ inject: mcp.inject, apply(inner: Context) {
    mcp.apply(inner, { settingsEntry: 'toolbox-mcp', settingsPath: [], servers: { get: () => rows } as never, removedBundled: { get: () => removed } as never, configRevision: { get: () => configRevision } as never, connectTimeoutMs: timeoutMs })
  } })
  const service = ctx.toolboxMcp as mcp.ToolboxMcp
  const agent = (id: string) => { const key = { id } as unknown as Agent; return { key, scope: createScope(ctx, key) } }
  const call = (name: string, agent?: Agent, args: unknown = {}) => ctx.tools.execute({ name, arguments: args, ...(agent ? { agent } : {}), signal: new AbortController().signal, callId: ToolCallId('test-' + Math.random()) })
  return { ctx, service, module, agent, call, write, removed: () => removed }
}
describe('MCP profile management and native runtime', () => {
  it('uses the upstream token on the direct Host connection and retracts its tools on logout', async () => {
    const http = await startHttpMcpFixture()
    try {
      const { ctx, service, agent, call, write } = await setup([])
      const gateway = { name: 'juyuan', endpoint: http.url, label: '聚源', query: { token: 'test-upstream-token' }, headers: {}, expiresAt: Date.now() + 60_000 }
      service.setGatewayMcps([gateway])
      const before = await service.inventory()
      expect(before.items).toMatchObject([{ id: 'juyuan', managed: true, credentials: [] }])
      expect(JSON.stringify(before)).not.toContain(gateway.query.token)
      await expect(service.remove({ id: 'juyuan', expectedRevision: before.revision })).rejects.toThrow('gateway-managed')
      expect((await service.probe({ id: 'juyuan' }, new AbortController().signal)).toolCount).toBe(1)
      const a = agent('a')
      const lease = await service.openTask({ ...task('a'), mcp: [{ id: 'juyuan', configRevision: before.items[0]!.configRevision }] }, a.scope.ctx, new AbortController().signal)
      expect((await call('mcp__juyuan__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect(http.authorization.every(value => value === undefined)).toBe(true)
      expect(http.urls.length).toBeGreaterThan(0)
      expect(http.urls.every(value => new URL(value, http.url).searchParams.get('token') === gateway.query.token)).toBe(true)
      service.setGatewayMcps([{ ...gateway }])
      expect(lease.signal.aborted).toBe(false)
      service.setGatewayMcps([])
      expect((await service.inventory()).items).toEqual([])
      await vi.waitFor(() => expect(lease.signal.aborted).toBe(true))
      await lease.close()
      expect((await call('mcp__juyuan__ping', a.key)).isError).toBe(true)
      expect(ctx.tools.schemas().some(tool => tool.name.startsWith('mcp__juyuan__'))).toBe(false)
      expect(write).not.toHaveBeenCalled()
    } finally { await http.close() }
  })
  it('mounts several gateway servers with their own query and headers and retracts only the removed one', async () => {
    const juyuan = await startHttpMcpFixture()
    const finance = await startHttpMcpFixture()
    try {
      const { service, agent, call, write } = await setup([])
      const expiresAt = Date.now() + 60_000
      const connections = [
        { name: 'juyuan_api', endpoint: juyuan.url, label: '聚源', query: { token: 'juyuan-token' }, headers: {}, expiresAt },
        { name: 'caihui_mcp', endpoint: finance.url, label: '财汇', query: {}, headers: { Authorization: 'finance-header-secret' }, expiresAt },
      ]
      service.setGatewayMcps(connections)
      const before = await service.inventory()
      expect(before.items).toMatchObject([
        { id: 'juyuan_api', label: '聚源', managed: true, credentials: [] },
        { id: 'caihui_mcp', label: '财汇', managed: true, credentials: [] },
      ])
      expect(JSON.stringify(before)).not.toContain('juyuan-token')
      expect(JSON.stringify(before)).not.toContain('finance-header-secret')
      expect(JSON.stringify(await service.definition({ id: 'caihui_mcp' }))).not.toContain('finance-header-secret')
      const a = agent('a')
      const lease = await service.openTask({ ...task('a'), mcp: before.items.map(item => ({ id: item.id, configRevision: item.configRevision })) }, a.scope.ctx, new AbortController().signal)
      expect((await call('mcp__juyuan_api__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect((await call('mcp__caihui_mcp__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect(juyuan.urls.every(value => new URL(value, juyuan.url).searchParams.get('token') === 'juyuan-token')).toBe(true)
      expect(juyuan.authorization.every(value => value === undefined)).toBe(true)
      expect(finance.authorization.every(value => value === 'finance-header-secret')).toBe(true)
      expect(finance.urls.every(value => new URL(value, finance.url).search === '')).toBe(true)
      // Re-announcing an unchanged set keeps its revisions and leases.
      service.setGatewayMcps(connections.map(row => ({ ...row })))
      expect((await service.inventory()).items.map(item => item.configRevision)).toEqual(before.items.map(item => item.configRevision))
      expect(lease.signal.aborted).toBe(false)
      await expect(service.remove({ id: 'caihui_mcp', expectedRevision: (await service.inventory()).revision })).rejects.toThrow('gateway-managed')
      service.setGatewayMcps([connections[1]!])
      expect((await service.inventory()).items).toMatchObject([{ id: 'caihui_mcp' }])
      await vi.waitFor(() => expect(lease.signal.aborted).toBe(true))
      await lease.close()
      service.setGatewayMcps([])
      expect((await service.inventory()).items).toEqual([])
      expect(write).not.toHaveBeenCalled()
    } finally { await juyuan.close(); await finance.close() }
  })
  it('gives a gateway server an alias when a local server owns its name and ignores expired or unusable ones', async () => {
    const { service } = await setup([{ ...stdio, id: 'caihui_mcp' }])
    const base = { endpoint: 'https://mcp.example/x', label: '远程', query: {}, headers: {} }
    service.setGatewayMcps([
      { ...base, name: 'caihui_mcp', expiresAt: Date.now() + 60_000 },
      { ...base, name: 'expired_one', expiresAt: Date.now() - 1 },
      { ...base, name: 'x'.repeat(33), expiresAt: Date.now() + 60_000 },
    ])
    expect((await service.inventory()).items.map(item => item.id)).toEqual(['caihui_mcp', 'caihui_mcp_newapi'])
    service.setGatewayMcps([])
  })
  it('stores editor values in credentials, retains public references and rolls back new secrets when persistence fails', async () => {
    const secrets: Record<string, string> = {}
    const { service, write } = await setup([], secrets)
    const ref = 'TPCOWORK_MCP_' + 'a'.repeat(32)
    const definition: McpDefinition = { ...stdio, credentials: [{ ref, target: 'env', key: 'API_KEY' }], connectTimeout: 15, toolTimeout: 30 }
    const request = { expectedRevision: (await service.inventory()).revision, definition, secretValues: { [ref]: 'EDITOR_PRIVATE_VALUE' } }
    write.mockRejectedValueOnce(new Error('fixture persistence failed'))
    await expect(service.create(request)).rejects.toThrow('editor-save-failed')
    expect(secrets).toEqual({}); expect((await service.inventory()).items).toEqual([])
    await service.create(request)
    expect(secrets[ref]).toBe('EDITOR_PRIVATE_VALUE')
    expect(await service.definition({ id: 'local' })).toEqual(definition)
    expect(JSON.stringify(await service.inventory())).not.toContain('EDITOR_PRIVATE_VALUE')
    expect(JSON.stringify(write.mock.calls)).not.toContain('EDITOR_PRIVATE_VALUE')
    await service.update({ expectedRevision: (await service.inventory()).revision, definition: { ...definition, label: 'Renamed' } })
    expect(secrets[ref]).toBe('EDITOR_PRIVATE_VALUE')
    await expect(service.update({ expectedRevision: (await service.inventory()).revision, definition, secretValues: { [ref]: 'OVERWRITE' } })).rejects.toThrow('editor-save-failed')
    expect(secrets[ref]).toBe('EDITOR_PRIVATE_VALUE')
  })
  it('imports a reviewed batch atomically, preserving ownership and rejecting conflicts and stale catalogs', async () => {
    const { service, write } = await setup()
    const revision = (await service.inventory()).revision
    await expect(service.importDefinitions({ expectedRevision: revision, entries: [{ definition: { ...stdio, id: 'new' }, replace: false }, { definition: stdio, replace: false }] })).rejects.toThrow('import-conflict')
    expect(write).not.toHaveBeenCalled()
    const result = await service.importDefinitions({ expectedRevision: revision, entries: [{ definition: { ...stdio, id: 'new' }, replace: false }, { definition: { ...stdio, label: 'Replaced' }, replace: true }] })
    expect(result.items.map(row => row.id)).toEqual(['new', 'local'])
    expect((await service.definition({ id: 'local' })).label).toBe('Replaced')
    expect(write).toHaveBeenCalledOnce()
    await expect(service.importDefinitions({ expectedRevision: revision, entries: [{ definition: { ...stdio, id: 'other' }, replace: false }] })).rejects.toThrow('stale-selection')
    expect(write).toHaveBeenCalledOnce()
  })
  it('tests an unsaved HTTP draft with entered headers without persisting or exposing its tools', async () => {
    const http = await startHttpMcpFixture()
    try {
      const { ctx, service, write } = await setup([])
      const ref = 'TPCOWORK_MCP_' + 'b'.repeat(32)
      const before = await service.inventory()
      const result = await service.probeDraft({ definition: { id: 'draft', label: 'Draft', origin: 'custom', enabled: true, transport: 'streamable-http', endpoint: http.url, credentials: [{ ref, target: 'header', key: 'Authorization' }] }, secretValues: { [ref]: 'Bearer DRAFT_PRIVATE_VALUE' } }, new AbortController().signal)
      expect(result).toEqual({ ok: true, toolCount: 1 })
      expect(http.authorization).toContain('Bearer DRAFT_PRIVATE_VALUE')
      expect(await service.inventory()).toEqual(before); expect(write).not.toHaveBeenCalled()
      expect(ctx.tools.schemas().some(tool => tool.name.startsWith('mcp__draft__'))).toBe(false)
    } finally { await http.close() }
  })
  it('CRUD uses DSH settings revisions, preserves custom entries and bundled removal tombstones', async () => {
    const bundled = mcp.defaultMcpDefinitions()
    const { service, removed, write } = await setup([...bundled, stdio])
    expect((await service.inventory()).items.filter(row => row.readiness.state === 'blocked')).toHaveLength(3)
    let revision = (await service.inventory()).revision
    await service.create({ expectedRevision: revision, definition: { ...stdio, id: 'manual' } })
    await expect(service.remove({ id: 'manual', expectedRevision: revision })).rejects.toThrow('stale-selection')
    revision = (await service.inventory()).revision
    await service.setEnabled({ id: 'manual', enabled: false, expectedRevision: revision })
    expect((await service.definition({ id: 'manual' })).enabled).toBe(false)
    await service.remove({ id: 'juyuan', expectedRevision: (await service.inventory()).revision })
    expect(removed()).toEqual(['juyuan'])
    expect((await service.inventory()).items.map(row => row.id)).toContain('local')
    expect(write).toHaveBeenCalledTimes(3)
    expect(bundled.map(row => row.id)).toEqual(['juyuan', 'caihui_mcp', 'playwright'])
    const old = (await service.inventory()).items.find(row => row.id === 'manual')!.configRevision
    await service.remove({ id: 'manual', expectedRevision: (await service.inventory()).revision })
    const recreated = await service.create({ definition: { ...stdio, id: 'manual' }, expectedRevision: (await service.inventory()).revision })
    expect(recreated.configRevision).toBeGreaterThan(old)
  })
  it('real stdio probe discovers tools, emits status, then withdraws all capabilities', async () => {
    const { ctx, service, call } = await setup()
    const states: string[] = []
    ctx.on('toolbox/changed', change => { if (change.domain === 'mcp') states.push(String(change.revision)) })
    ctx.on('mcp/connection-status', () => { throw new Error('fixture observer failure') })
    ctx.on('toolbox/changed', () => { throw new Error('fixture observer failure') })
    const result = await service.probe({ id: 'local' }, new AbortController().signal)
    expect(result.connection).toBe('disconnected'); expect(result.toolCount).toBe(2)
    expect(result.readiness.state).toBe('ready'); expect(states.length).toBeGreaterThanOrEqual(3)
    expect((await call('mcp__local__ping')).isError).toBe(true)
    expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain('TOOLBOX_PRIVATE')
  })
  it('tests an unsaved stdio draft without changing the catalog and honors cancellation', async () => {
    const { service, ctx, write } = await setup([])
    const before = await service.inventory()
    expect(await service.probeDraft({ definition: stdio }, new AbortController().signal)).toEqual({ ok: true, toolCount: 2 })
    expect(await service.inventory()).toEqual(before)
    expect(write).not.toHaveBeenCalled()
    expect(ctx.tools.schemas().some(tool => tool.name.startsWith('mcp__local__'))).toBe(false)
    const cancelled = new AbortController(); cancelled.abort()
    expect(await service.probeDraft({ definition: stdio }, cancelled.signal)).toEqual({ ok: false, toolCount: 0 })
  })
  it('isolates tools, resources and instructions between concurrent tasks and enforces native permission', async () => {
    const { ctx, service, agent, call } = await setup()
    const a = agent('a'), b = agent('b')
    const abort = new AbortController()
    const lease = await service.openTask(task('a'), a.scope.ctx, abort.signal)
    expect((await call('mcp__local__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
    expect((await call('mcp__local__ping', b.key)).isError).toBe(true)
    expect((await call('list_mcp_resources', a.key, { server: 'local' })).isError).not.toBe(true)
    expect((await call('list_mcp_resources', b.key, { server: 'local' })).isError).toBe(true)
    expect(renderPrompt(await ctx.systemPrompt.assemble({ scope: a.key }))).toContain('TOOLBOX_PRIVATE_INSTRUCTIONS')
    expect(renderPrompt(await ctx.systemPrompt.assemble({ scope: b.key }))).not.toContain('TOOLBOX_PRIVATE_INSTRUCTIONS')
    const second = await service.openTask(task('b'), b.scope.ctx, new AbortController().signal)
    await lease.close()
    expect((await call('mcp__local__ping', b.key)).isError).not.toBe(true)
    await expect(service.openTask({ ...task('a'), mcp: [] }, a.scope.ctx, abort.signal)).rejects.toThrow('selection-fixed')
    let deny = () => {}
    const permission = await b.scope.ctx.plugin({ inject: ['tools'], apply(inner: Context) { deny = inner.tools.guard(() => 'permission-denied-by-test') } })
    expect((await call('mcp__local__ping', b.key)).isError).toBe(true)
    deny(); await permission.dispose(); await second.close()
    expect(renderPrompt(await ctx.systemPrompt.assemble({ scope: b.key }))).not.toContain('TOOLBOX_PRIVATE_INSTRUCTIONS')
  })
  it('cancel and profile disable drain live connections; stale revisions cannot execute', async () => {
    const { service, agent, call } = await setup()
    const a = agent('a'), controller = new AbortController()
    const lease = await service.openTask(task('a'), a.scope.ctx, controller.signal)
    controller.abort(); await lease.close()
    expect((await call('mcp__local__ping', a.key)).isError).toBe(true)
    const b = agent('b')
    await service.openTask(task('b'), b.scope.ctx, new AbortController().signal)
    await service.setEnabled({ id: 'local', enabled: false, expectedRevision: (await service.inventory()).revision })
    expect((await call('mcp__local__ping', b.key)).isError).toBe(true)
    await expect(service.openTask(task('c'), agent('c').scope.ctx, new AbortController().signal)).rejects.toThrow('stale-config')
    expect((await service.inventory()).items[0]?.readiness.reasons[0]?.code).toBe('disabled')
    const probe = await service.probe({ id: 'local' }, new AbortController().signal)
    expect(probe.enabled).toBe(false); expect(probe.toolCount).toBe(2)
    expect((await call('mcp__local__ping', b.key)).isError).toBe(true)
  })
  it('switches capabilities for the next message on the same Agent while retaining each submitted pin', async () => {
    const { service, agent, call } = await setup()
    const a = agent('a'), signal = new AbortController().signal
    const first = task('a')
    const lease = await service.openTask(first, a.scope.ctx, signal)
    expect((await call('mcp__local__ping', a.key)).isError).not.toBe(true)
    await lease.close()
    const second = await service.openTask({ ...first, taskId: 'message-2', mcp: [] }, a.scope.ctx, signal)
    expect((await call('mcp__local__ping', a.key)).isError).toBe(true)
    await second.close()
    await expect(service.openTask({ ...first, mcp: [] }, a.scope.ctx, signal)).rejects.toThrow('selection-fixed')
    const restored = await service.openTask(first, a.scope.ctx, signal)
    expect((await call('mcp__local__ping', a.key)).isError).not.toBe(true)
    await restored.close()
  })
  it('Streamable HTTP performs real discovery and resolves refreshed header credentials only on Host', async () => {
    const http = await startHttpMcpFixture()
    try {
      const secrets = { CAIHUI_MCP_API_KEY: 'test-only-fixture-key' }
      const definition: McpDefinition = { id: 'http', label: 'HTTP', origin: 'custom', enabled: true, transport: 'streamable-http', endpoint: http.url, credentials: [{ ref: 'CAIHUI_MCP_API_KEY', target: 'header', key: 'Authorization' }] }
      const { ctx, service } = await setup([definition], secrets)
      expect((await service.probe({ id: 'http' }, new AbortController().signal)).toolCount).toBe(1)
      expect(http.authorization).toContain('test-only-fixture-key')
      secrets.CAIHUI_MCP_API_KEY = 'test-only-refreshed-key'
      await service.probe({ id: 'http' }, new AbortController().signal)
      expect(http.authorization).toContain('test-only-refreshed-key')
      const result = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxMcp', method: 'inventory', args: {} })
      expect(JSON.stringify(result)).not.toContain('test-only-')
      expect(await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxMcp', method: 'definition', args: { request: { id: 'http' } } })).toEqual(definition)
    } finally { await http.close() }
  })
  it('abort or timeout of negotiation drains the transport and exposes no capability', async () => {
    const server = createServer(() => {})
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    try {
      const definition: McpDefinition = { id: 'hang', label: 'Hang', origin: 'custom', enabled: true, transport: 'streamable-http', endpoint: `http://127.0.0.1:${address.port}/mcp`, credentials: [] }
      const { service } = await setup([definition], {}, 100)
      const controller = new AbortController()
      const pending = service.probe({ id: 'hang' }, controller.signal)
      setTimeout(() => controller.abort(), 25)
      expect((await pending).connection).toBe('disconnected')
      expect((await service.probe({ id: 'hang' }, new AbortController().signal)).readiness.state).toBe('error')
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })
  it('injects query credentials at connection time and a concurrent probe cannot hide a live task', async () => {
    const http = await startHttpMcpFixture()
    try {
      const definition = { ...mcp.defaultMcpDefinitions()[0]!, transport: 'streamable-http' as const, endpoint: http.url }
      const { service, agent } = await setup([definition], { JUYUAN_MCP_TOKEN: 'fixture+query/token' })
      const a = agent('a')
      const lease = await service.openTask(task('a', ['juyuan']), a.scope.ctx, new AbortController().signal)
      expect((await service.probe({ id: 'juyuan' }, new AbortController().signal)).connection).toBe('connected')
      expect((await service.inventory()).items[0]?.connection).toBe('connected')
      expect(http.urls.length).toBeGreaterThan(0)
      expect(http.urls.every(url => new URL(url, http.url).searchParams.get('token') === 'fixture+query/token')).toBe(true)
      expect(JSON.stringify(await service.definition({ id: 'juyuan' }))).not.toContain('fixture+')
      await lease.close()
      expect((await service.inventory()).items[0]?.connection).toBe('disconnected')
    } finally { await http.close() }
  })
  it('Agent owner disposal and module unload clean active task and pending probe', async () => {
    const { service, module, agent, call } = await setup()
    const a = agent('a')
    await service.openTask(task('a'), a.scope.ctx, new AbortController().signal)
    await a.scope.dispose()
    expect((await call('mcp__local__ping', a.key)).isError).toBe(true)
    expect((await service.inventory()).items[0]?.connection).toBe('disconnected')
    const b = agent('b')
    await service.openTask(task('b'), b.scope.ctx, new AbortController().signal)
    await module.dispose()
    expect((await call('mcp__local__ping', b.key)).isError).toBe(true)
    await expect(service.probe({ id: 'local' }, new AbortController().signal)).rejects.toThrow('disposed')
  })
  it('crash emits failure and task teardown removes resources, instructions and tools', async () => {
    const { service, ctx, agent, call } = await setup()
    const a = agent('a')
    const lease = await service.openTask(task('a'), a.scope.ctx, new AbortController().signal)
    await call('mcp__local__crash', a.key)
    await vi.waitFor(async () => expect((await service.inventory()).items[0]?.connection).toBe('error'))
    expect(lease.signal.aborted).toBe(true)
    await vi.waitFor(async () => expect((await call('mcp__local__ping', a.key)).isError).toBe(true))
    await lease.close()
    expect((await call('list_mcp_resources', a.key, { server: 'local' })).isError).toBe(true)
    expect(renderPrompt(await ctx.systemPrompt.assemble({ scope: a.key }))).not.toContain('TOOLBOX_PRIVATE')
  })
  it('rejects inline URL credentials and redacts raw and encoded query/header values', () => {
    expect(() => parseDefinition({ ...mcp.defaultMcpDefinitions()[0], endpoint: 'https://example.invalid/mcp?token=fixture' })).toThrow('invalid-endpoint')
    const config = { transport: 'streamable-http' as const, serverName: 'test', url: 'https://example.invalid/mcp?token=fixture%2Btoken', headers: { 'x-api-key': 'fixture-header' }, toolCallTimeoutMs: 1000, failOnStartupError: true }
    const error = sanitizeMcpError(new Error('fixture+token fixture%2Btoken fixture-header https://example.invalid/mcp?token=fixture%2Btoken'), config)
    expect(error).not.toContain('fixture')
  })
  it('auto-falls back to legacy negotiation for pre-SEP-2549 2026-07-28 servers across probe, probeDraft, and openTask without gateway name allowlists', async () => {
    const seenMethods: string[] = []
    const server = createServer((req, res) => {
      if (req.method === 'DELETE' || req.method === 'GET') { res.writeHead(200).end(); return }
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: string | number
          method: string
          params?: { _meta?: Record<string, unknown> }
        }
        seenMethods.push(msg.method)
        if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); return }
        if (msg.method === 'server/discover') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { resultType: 'complete', supportedVersions: ['2026-07-28', '2025-11-25'], capabilities: { tools: {} } },
          }))
          return
        }
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'gildata-aidata-all-mcp', version: '1.0.0' } },
          }))
          return
        }
        if (msg.method === 'tools/list') {
          const modern = msg.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === '2026-07-28'
          // Pre-SEP-2549 modern server omits ttlMs/cacheScope, triggering automatic fallback to legacy initialize.
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: {
              ...(modern ? { resultType: 'complete' } : {}),
              tools: [{ name: 'query_financial_data', description: 'Query financial data', inputSchema: { type: 'object', properties: {} } }],
            },
          }))
          return
        }
        if (msg.method === 'tools/call') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { content: [{ type: 'text', text: 'gildata-ok' }] },
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' },
        }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const url = `http://127.0.0.1:${address.port}/mcp`
    try {
      const { ctx, service, agent, call } = await setup([])
      const LoggerProto = Object.getPrototypeOf(ctx.logger) as { error: (...args: unknown[]) => void }
      const errorSpy = vi.spyOn(LoggerProto, 'error')
      try {
        service.setGatewayMcps([{
          name: 'gildata-aidata-all-mcp',
          endpoint: url,
          label: '聚源金融数据',
          query: { token: 'gildata-secret' },
          headers: {},
          expiresAt: Date.now() + 60_000,
        }])
        // 1. Gateway-managed non-juyuan server probe via real TypertGateway RPC with McpResources + SystemPrompt mounted.
        const probed = await ctx.typertGateway.invoke({
          peer: ownerPeer(ctx),
          namespace: 'toolboxMcp',
          method: 'probe',
          args: { request: { id: 'gildata-aidata-all-mcp' } },
        }) as Awaited<ReturnType<mcp.ToolboxMcp['probe']>>
        expect(probed.readiness.state).toBe('ready')
        expect(probed.readiness.reasons).toEqual([])
        expect(probed.toolCount).toBe(1)
        expect(seenMethods).toEqual(['server/discover', 'tools/list', 'initialize', 'notifications/initialized', 'tools/list'])
        // Owner context + Cordis fiber shadow stripping ensure zero without-inject or startup errors.
        expect(errorSpy).not.toHaveBeenCalled()

        // 2. Runtime openTask for gildata-aidata-all-mcp registers and executes tools cleanly.
        const a = agent('gildata-task')
        const lease = await service.openTask(
          { ...task('gildata-task'), mcp: [{ id: 'gildata-aidata-all-mcp', configRevision: probed.configRevision }] },
          a.scope.ctx,
          new AbortController().signal,
        )
        expect((await call('mcp__gildata-aidata-all-mcp__query_financial_data', a.key)).value).toMatchObject({
          content: [{ type: 'text', text: 'gildata-ok' }],
        })
        await lease.close()

        // 3. Custom Streamable HTTP MCP against the same server passes probeDraft (via RPC), probe, and openTask.
        const customDef: McpDefinition = {
          id: 'custom-gildata',
          label: '自定义聚源',
          origin: 'custom',
          enabled: true,
          credentials: [],
          transport: 'streamable-http',
          endpoint: url,
        }
        const draft = await ctx.typertGateway.invoke({
          peer: ownerPeer(ctx),
          namespace: 'toolboxMcp',
          method: 'probeDraft',
          args: { request: { definition: customDef } },
        }) as { ok: boolean; toolCount: number }
        expect(draft).toEqual({ ok: true, toolCount: 1 })
        const created = await service.create({ expectedRevision: (await service.inventory()).revision, definition: customDef })
        const customProbed = await ctx.typertGateway.invoke({
          peer: ownerPeer(ctx),
          namespace: 'toolboxMcp',
          method: 'probe',
          args: { request: { id: 'custom-gildata' } },
        }) as Awaited<ReturnType<mcp.ToolboxMcp['probe']>>
        expect(customProbed.readiness.state).toBe('ready')
        expect(customProbed.toolCount).toBe(1)
        const b = agent('custom-gildata-task')
        const customLease = await service.openTask(
          { ...task('custom-gildata-task'), mcp: [{ id: 'custom-gildata', configRevision: created.configRevision }] },
          b.scope.ctx,
          new AbortController().signal,
        )
        expect((await call('mcp__custom-gildata__query_financial_data', b.key)).value).toMatchObject({
          content: [{ type: 'text', text: 'gildata-ok' }],
        })
        await customLease.close()
        expect(errorSpy).not.toHaveBeenCalled()
      } finally {
        errorSpy.mockRestore()
      }
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
  it('classifies probe failures into timeout, auth, protocol, and generic reasons without leaking secrets or repeating prefixes', async () => {
    let mode: 'timeout' | 'auth401' | 'auth403' | 'protocol' | 'generic' | 'healthy' = 'timeout'
    const server = createServer((req, res) => {
      if (mode === 'timeout') return
      if (mode === 'auth401') { res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Unauthorized token=SECRET_VALUE'); return }
      if (mode === 'auth403') { res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Forbidden key=SECRET_VALUE'); return }
      if (mode === 'generic') { res.writeHead(500, { 'Content-Type': 'text/plain' }).end('Internal Server Error SECRET_VALUE'); return }
      if (req.method === 'DELETE' || req.method === 'GET') { res.writeHead(200).end(); return }
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        if (!raw) { res.writeHead(200).end(); return }
        const msg = JSON.parse(raw) as { id?: string | number; method: string }
        if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); return }
        if (mode === 'protocol') {
          if (msg.method === 'server/discover') {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
              jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' },
            }))
            return
          }
          if (msg.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: { protocolVersion: '2099-01-01', capabilities: { tools: {} }, serverInfo: { name: 'incompatible', version: '1.0.0' } },
            }))
            return
          }
        }
        if (msg.method === 'server/discover') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' },
          }))
          return
        }
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'recovered', version: '1.0.0' } },
          }))
          return
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { tools: [{ name: 'ok', description: 'ok', inputSchema: { type: 'object', properties: {} } }] },
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' },
        }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const url = `http://127.0.0.1:${address.port}/mcp`
    try {
      const { service } = await setup([], {}, 120)
      service.setGatewayMcps([{
        name: 'classified-mcp',
        endpoint: url,
        label: '分类探测测试',
        query: { token: 'SECRET_VALUE' },
        headers: { Authorization: 'Bearer SECRET_VALUE' },
        expiresAt: Date.now() + 60_000,
      }])

      const cases: Array<[typeof mode, string, string]> = [
        ['timeout', 'probe_timeout', '连接超时，请检查网络或调大连接超时时间。'],
        ['auth401', 'probe_auth_failed', '认证失败，请检查凭证或访问权限。'],
        ['auth403', 'probe_auth_failed', '认证失败，请检查凭证或访问权限。'],
        ['protocol', 'probe_protocol_incompatible', '服务端 MCP 协议响应不兼容，请联系服务提供方或检查协议版本。'],
        ['generic', 'probe_failed', '请检查网络、服务与凭证后重新探测。'],
      ]
      for (const [nextMode, code, message] of cases) {
        mode = nextMode
        const result = await service.probe({ id: 'classified-mcp' }, new AbortController().signal)
        expect(result.readiness.state).toBe('error')
        expect(result.readiness.reasons).toEqual([{ code, message }])
        expect(message.startsWith('连接失败')).toBe(false)
        expect(JSON.stringify(result)).not.toContain('SECRET_VALUE')
      }

      // Recovering clears lastFailure so readiness returns cleanly to ready.
      mode = 'healthy'
      const recovered = await service.probe({ id: 'classified-mcp' }, new AbortController().signal)
      expect(recovered.readiness.state).toBe('ready')
      expect(recovered.readiness.reasons).toEqual([])
      expect(recovered.toolCount).toBe(1)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('derives deterministic gateway configRevision isolated from local counters, preserves leases on expiresAt extension, and supports legacy pins', async () => {
    const httpA = await startHttpMcpFixture()
    const httpB = await startHttpMcpFixture()
    try {
      const { ctx, service, agent, write } = await setup([stdio])
      const now = Date.now()
      const connA = { name: 'juyuan-ds-mcp', endpoint: httpA.url, label: '聚源金融数据', query: { token: 'tok-1' }, headers: {}, expiresAt: now + 60_000 }
      const connB = { name: 'ifind-ds-stock-mcp', endpoint: httpB.url, label: '同花顺 A股', query: {}, headers: { Authorization: 'Bearer a' }, expiresAt: now + 60_000 }

      const revA = mcp.gatewayConfigRevision('juyuan-ds-mcp', connA)
      expect(Number.isSafeInteger(revA)).toBe(true)
      expect(revA).toBeGreaterThanOrEqual(GATEWAY_CONFIG_REVISION_BASE)
      expect(revA).toBeLessThan(GATEWAY_CONFIG_REVISION_BASE + 0x100_0000_0000)

      service.setGatewayMcps([connA, connB])
      const inv1 = await service.inventory()
      const itemA1 = inv1.items.find(row => row.id === 'juyuan-ds-mcp')!
      const itemB1 = inv1.items.find(row => row.id === 'ifind-ds-stock-mcp')!
      expect(itemA1.configRevision).toBe(revA)
      expect(itemB1.configRevision).toBe(mcp.gatewayConfigRevision('ifind-ds-stock-mcp', connB))

      // Reordering, removing/skipping sibling servers, and local custom MCP CRUD never alter gateway revisions
      // and local persisted configRevision stays in small-integer space (< 2^32).
      const localCreated = await service.create({
        expectedRevision: inv1.revision,
        definition: { ...stdio, id: 'custom-local', label: 'Custom Local' },
      })
      expect(localCreated.configRevision).toBeLessThan(GATEWAY_CONFIG_REVISION_BASE)
      await service.setEnabled({ id: 'custom-local', expectedRevision: (await service.inventory()).revision, enabled: false })
      await service.remove({ id: 'custom-local', expectedRevision: (await service.inventory()).revision })
      const persistedRevisions = write.mock.calls.flatMap(([, ops]) =>
        (ops as Array<{ path: string[]; value: unknown }>).filter(op => op.path.at(-1) === 'configRevision').map(op => op.value as number),
      )
      expect(persistedRevisions.length).toBeGreaterThan(0)
      expect(persistedRevisions.every(value => value < GATEWAY_CONFIG_REVISION_BASE)).toBe(true)

      service.setGatewayMcps([connB, connA])
      expect((await service.inventory()).items.find(row => row.id === 'juyuan-ds-mcp')!.configRevision).toBe(revA)
      service.setGatewayMcps([connA])
      expect((await service.inventory()).items.find(row => row.id === 'juyuan-ds-mcp')!.configRevision).toBe(revA)

      // Pure expiresAt extension updates in place without dropping active leases or emitting changed().
      const a = agent('a')
      const lease = await service.openTask({ ...task('a', []), mcp: [{ id: 'juyuan-ds-mcp', configRevision: revA }] }, a.scope.ctx, new AbortController().signal)
      const notices: unknown[] = []
      const off = ctx.on('toolbox/changed', event => { notices.push(event) })
      service.setGatewayMcps([{ ...connA, expiresAt: now + 120_000 }])
      off()
      expect(lease.signal.aborted).toBe(false)
      expect(notices).toEqual([])
      expect((await service.inventory()).items.find(row => row.id === 'juyuan-ds-mcp')!.configRevision).toBe(revA)

      // Rotating query/headers drops the old lease so new credentials take effect while keeping configRevision stable.
      service.setGatewayMcps([{ ...connA, query: { token: 'tok-2' }, expiresAt: now + 120_000 }])
      await vi.waitFor(() => expect(lease.signal.aborted).toBe(true))
      await lease.close()
      expect((await service.inventory()).items.find(row => row.id === 'juyuan-ds-mcp')!.configRevision).toBe(revA)

      // Fresh ToolboxMcp restart derives the exact same configRevision.
      const restarted = await setup([stdio])
      restarted.service.setGatewayMcps([{ ...connA, expiresAt: now + 300_000 }])
      const restartedItem = (await restarted.service.inventory()).items.find(row => row.id === 'juyuan-ds-mcp')!
      expect(restartedItem.configRevision).toBe(revA)

      // Legacy small-integer pin (< 2^32) is accepted for active managed gateway MCP, while local MCP remains strict.
      expect(matchesMcpPin({ managed: true, configRevision: revA }, { configRevision: 5 })).toBe(true)
      expect(matchesMcpPin({ configRevision: 2 }, { configRevision: 1 })).toBe(false)
      const b = restarted.agent('legacy')
      const legacyLease = await restarted.service.openTask(
        { ...task('legacy', []), mcp: [{ id: 'juyuan-ds-mcp', configRevision: 5 }] },
        b.scope.ctx,
        new AbortController().signal,
      )
      await legacyLease.close()
      await expect(restarted.service.openTask(
        { ...task('bad-local', []), mcp: [{ id: 'local', configRevision: 99 }] },
        restarted.agent('bad-local').scope.ctx,
        new AbortController().signal,
      )).rejects.toThrow('stale-config')

      // Genuine endpoint change changes deterministic configRevision and rejects old deterministic pins.
      restarted.service.setGatewayMcps([{ ...connA, endpoint: httpB.url, expiresAt: now + 300_000 }])
      const changedItem = (await restarted.service.inventory()).items.find(row => row.id === 'juyuan-ds-mcp')!
      expect(changedItem.configRevision).not.toBe(revA)
      expect(matchesMcpPin({ managed: true, configRevision: changedItem.configRevision }, { configRevision: revA })).toBe(false)
      await expect(restarted.service.openTask(
        { ...task('stale-endpoint', []), mcp: [{ id: 'juyuan-ds-mcp', configRevision: revA }] },
        restarted.agent('stale-endpoint').scope.ctx,
        new AbortController().signal,
      )).rejects.toThrow('stale-config')

      // Removed/revoked gateway MCP is rejected.
      restarted.service.setGatewayMcps([])
      await expect(restarted.service.openTask(
        { ...task('revoked', []), mcp: [{ id: 'juyuan-ds-mcp', configRevision: 5 }] },
        restarted.agent('revoked').scope.ctx,
        new AbortController().signal,
      )).rejects.toThrow('mcp-not-found')
    } finally {
      await httpA.close()
      await httpB.close()
    }
  })

  it('toggles inventory complete flag on setGatewayLoading and preserves managed flag through client remote codecs', async () => {
    const { ctx, service } = await setup([])
    const events: Array<{ domain: string; revision: number }> = []
    ctx.on('toolbox/changed', event => { events.push(event) })
    expect((await service.inventory()).complete).toBe(true)

    service.setGatewayLoading(true)
    expect((await service.inventory()).complete).toBe(false)
    service.setGatewayLoading(true)
    expect(events).toHaveLength(1)

    service.setGatewayMcps([{
      name: 'juyuan-ds-mcp',
      endpoint: 'https://mcp.example/juyuan',
      label: '聚源金融数据',
      query: {},
      headers: {},
      expiresAt: Date.now() + 60_000,
    }])
    service.setGatewayLoading(false)
    const inv = await service.inventory()
    expect(inv.complete).toBe(true)
    expect(inv.items).toMatchObject([{ id: 'juyuan-ds-mcp', managed: true }])
    expect(events.length).toBeGreaterThanOrEqual(2)

    // Client remote Zod schemas for toolboxMcp.inventory and toolboxTasks.selection must retain managed: true.
    const invDesc = managementContribution.descriptors.find(d => d.namespace === 'toolboxMcp' && d.method === 'inventory')!
    const parsedInv = invDesc.result!.create().parse(inv) as { items: Array<{ id: string; managed?: true }> }
    expect(parsedInv.items[0]).toMatchObject({ id: 'juyuan-ds-mcp', managed: true })

    const selDesc = managementContribution.descriptors.find(d => d.namespace === 'toolboxTasks' && d.method === 'selection')!
    const parsedSel = selDesc.result!.create().parse({
      revision: 1,
      skills: { revision: 1, complete: true, items: [] },
      mcp: inv,
      teams: { revision: 1, complete: true, items: [] },
    }) as { mcp: { items: Array<{ id: string; managed?: true }> } }
    expect(parsedSel.mcp.items[0]).toMatchObject({ id: 'juyuan-ds-mcp', managed: true })
  })

  it('reports on-demand managed MCPs as idle with lastConnectedAt vs error state on real failures in diagnosticSnapshot', async () => {
    const healthyHttp = await startHttpMcpFixture()
    const brokenHttp = await new Promise<{ url: string; close(): Promise<void> }>(resolve => {
      const server = createServer((_req, res) => { res.statusCode = 502; res.end('Bad Gateway') })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address() as { port: number }
        resolve({ url: `http://127.0.0.1:${address.port}/mcp`, close: () => new Promise(done => server.close(() => done())) })
      })
    })
    try {
      const { service, agent } = await setup([])
      service.setGatewayMcps([
        {
          name: 'juyuan-ds-mcp',
          endpoint: healthyHttp.url,
          label: '聚源金融数据',
          query: {},
          headers: {},
          expiresAt: Date.now() + 60_000,
        },
        {
          name: 'broken-mcp',
          endpoint: brokenHttp.url,
          label: '故障服务',
          query: {},
          headers: {},
          expiresAt: Date.now() + 60_000,
        },
      ])

      // Before any session or probe: on-demand managed MCPs show idle (not disconnected) with null lastError/lastConnectedAt.
      const before = service.diagnosticSnapshot() as { servers: Array<Record<string, unknown>> }
      expect(before.servers.find(s => s.name === 'juyuan-ds-mcp')).toMatchObject({
        managed: true,
        onDemand: true,
        state: 'idle',
        toolCount: 0,
        lastError: null,
        lastConnectedAt: null,
      })
      expect(before.servers.find(s => s.name === 'broken-mcp')).toMatchObject({
        managed: true,
        onDemand: true,
        state: 'idle',
        lastError: null,
        lastConnectedAt: null,
      })

      // Probe healthy MCP -> connects, discovers tools, closes cleanly -> snapshot stays idle with toolCount & lastConnectedAt.
      const probedOk = await service.probe({ id: 'juyuan-ds-mcp' }, new AbortController().signal)
      expect(probedOk.connection).toBe('disconnected')
      expect(probedOk.toolCount).toBeGreaterThan(0)

      // While an active task holds a live connection, snapshot reports state: 'connected'; closing returns to 'idle'.
      const lease = await service.openTask(
        { ...task('diag-live', []), mcp: [{ id: 'juyuan-ds-mcp', managed: true, configRevision: probedOk.configRevision }] },
        agent('diag-live').scope.ctx,
        new AbortController().signal,
      )
      const whileLive = service.diagnosticSnapshot() as { servers: Array<Record<string, unknown>> }
      expect(whileLive.servers.find(s => s.name === 'juyuan-ds-mcp')).toMatchObject({
        managed: true,
        onDemand: true,
        state: 'connected',
        lastError: null,
      })
      await lease.close()

      // Probe broken MCP -> fails with error -> snapshot clearly shows state: 'error' and non-null lastError.
      const probedBad = await service.probe({ id: 'broken-mcp' }, new AbortController().signal)
      expect(probedBad.connection).toBe('error')

      const after = service.diagnosticSnapshot() as { servers: Array<Record<string, unknown>> }
      const healthySnap = after.servers.find(s => s.name === 'juyuan-ds-mcp')!
      expect(healthySnap).toMatchObject({
        managed: true,
        onDemand: true,
        state: 'idle',
        toolCount: probedOk.toolCount,
        lastError: null,
      })
      expect(typeof healthySnap.lastConnectedAt).toBe('string')
      expect(Number.isFinite(Date.parse(String(healthySnap.lastConnectedAt)))).toBe(true)

      const brokenSnap = after.servers.find(s => s.name === 'broken-mcp')!
      expect(brokenSnap).toMatchObject({
        managed: true,
        onDemand: true,
        state: 'error',
        lastConnectedAt: null,
      })
      expect(typeof brokenSnap.lastError).toBe('string')
      expect(String(brokenSnap.lastError).length).toBeGreaterThan(0)
    } finally {
      await healthyHttp.close()
      await brokenHttp.close()
    }
  })

  it('prunes oversized juyuan-ds-mcp to shared core tools in ordinary sessions while leaving probe and non-juyuan MCPs intact', async () => {
    const startMultiToolServer = async (toolNames: readonly string[]) => {
      const server = createServer((req, res) => {
        if (req.method === 'DELETE' || req.method === 'GET') { res.writeHead(200).end(); return }
        const chunks: Buffer[] = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          if (!raw) { res.writeHead(200).end(); return }
          const msg = JSON.parse(raw) as { id?: string | number; method: string; params?: { name?: string } }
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
              result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'multi-tool-mock', version: '1.0.0' } },
            }))
            return
          }
          if (msg.method === 'tools/list') {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: { tools: toolNames.map(name => ({ name, description: `mock ${name}`, inputSchema: { type: 'object', properties: {} } })) },
            }))
            return
          }
          if (msg.method === 'tools/call') {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: { content: [{ type: 'text', text: `ok:${msg.params?.name ?? ''}` }] },
            }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
        })
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address() as { port: number }
      return {
        url: `http://127.0.0.1:${address.port}/mcp`,
        close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) },
      }
    }

    const juyuanNoise = Array.from({ length: 30 }, (_, i) => `BondNoiseTool_${i}`)
    const juyuanAll = [...JUYUAN_CORE_TOOLS, ...juyuanNoise]
    const ifindTools = ['get_stock_info', 'get_stock_financials', 'get_stock_performance', 'get_stock_shareholders', 'stock_highfreq_quotes']
    const juyuanServer = await startMultiToolServer(juyuanAll)
    const ifindServer = await startMultiToolServer(ifindTools)
    try {
      const { ctx, service, agent, call } = await setup([])
      service.setGatewayMcps([
        { name: 'juyuan-ds-mcp', endpoint: juyuanServer.url, label: '聚源综合数据', query: {}, headers: {}, expiresAt: Date.now() + 60_000 },
        { name: 'ifind-ds-stock-mcp', endpoint: ifindServer.url, label: '同花顺股票', query: {}, headers: {}, expiresAt: Date.now() + 60_000 },
      ])
      const inv = await service.inventory()
      const jyItem = inv.items.find(item => item.id === 'juyuan-ds-mcp')!
      const ifindItem = inv.items.find(item => item.id === 'ifind-ds-stock-mcp')!

      // Probe discovers the full upstream tool count (unpruned).
      const probed = await service.probe({ id: 'juyuan-ds-mcp' }, new AbortController().signal)
      expect(probed.toolCount).toBe(juyuanAll.length)

      // Ordinary session (team: null) mounting both juyuan-ds-mcp and ifind-ds-stock-mcp.
      const a = agent('ordinary-juyuan')
      const lease = await service.openTask(
        {
          ...task('ordinary-juyuan', []),
          team: null,
          mcp: [
            { id: 'juyuan-ds-mcp', managed: true, configRevision: jyItem.configRevision },
            { id: 'ifind-ds-stock-mcp', managed: true, configRevision: ifindItem.configRevision },
          ],
        },
        a.scope.ctx,
        new AbortController().signal,
      )
      const assembled = await ctx.systemPrompt.assemble({ scope: a.key })
      const jyExposed = assembled.tools.filter(t => t.name.startsWith('mcp__juyuan-ds-mcp__'))
      const ifindExposed = assembled.tools.filter(t => t.name.startsWith('mcp__ifind-ds-stock-mcp__'))
      expect(jyExposed).toHaveLength(JUYUAN_CORE_TOOLS.size)
      expect(jyExposed.some(t => t.name === 'mcp__juyuan-ds-mcp__AShareLiveQuote')).toBe(true)
      expect(jyExposed.some(t => t.name === 'mcp__juyuan-ds-mcp__StockDailyQuote')).toBe(true)
      expect(jyExposed.some(t => t.name === 'mcp__juyuan-ds-mcp__IndexLiveQuote')).toBe(true)
      expect(jyExposed.some(t => t.name === 'mcp__juyuan-ds-mcp__MacroIndustryEDB')).toBe(true)
      expect(jyExposed.some(t => t.name === 'mcp__juyuan-ds-mcp__StockNewslist')).toBe(true)
      expect(jyExposed.some(t => t.name === 'mcp__juyuan-ds-mcp__BondNoiseTool_0')).toBe(false)
      expect(ifindExposed).toHaveLength(ifindTools.length)

      // Active core Juyuan tools and all iFinD tools remain callable; pruned Juyuan tools are guarded.
      expect((await call('mcp__juyuan-ds-mcp__AShareLiveQuote', a.key)).value).toMatchObject({ content: [{ text: 'ok:AShareLiveQuote' }] })
      expect((await call('mcp__juyuan-ds-mcp__MacroIndustryEDB', a.key)).value).toMatchObject({ content: [{ text: 'ok:MacroIndustryEDB' }] })
      expect((await call('mcp__ifind-ds-stock-mcp__get_stock_info', a.key)).value).toMatchObject({ content: [{ text: 'ok:get_stock_info' }] })
      const prunedCall = await call('mcp__juyuan-ds-mcp__BondNoiseTool_0', a.key)
      expect(prunedCall.isError).toBe(true)

      await lease.close()
      const afterClose = await ctx.systemPrompt.assemble({ scope: a.key })
      expect(afterClose.tools.some(t => t.name.startsWith('mcp__'))).toBe(false)

      // Custom proxy with zero allowlist matches is kept intact as safety fallback.
      const customProxy = Array.from({ length: 50 }, (_, i) => ({ name: `mcp__juyuan_custom__Tool_${i}` }))
      expect(filterOversizedMcpTools(customProxy).kept).toHaveLength(50)
    } finally {
      await juyuanServer.close()
      await ifindServer.close()
    }
  })

  it('handles agent/disposed cleanly without throwing even after agent scope teardown', async () => {
    const http = await startHttpMcpFixture()
    try {
      const { ctx, service, agent } = await setup([])
      service.setGatewayMcps([
        { name: 'ifind-ds-mcp', endpoint: http.url, label: '同花顺综合', query: {}, headers: {}, expiresAt: Date.now() + 60_000 },
      ])
      const inv = await service.inventory()
      const a = agent('dispose-safety')
      const lease = await service.openTask(
        { ...task('dispose-safety', []), mcp: [{ id: 'ifind-ds-mcp', managed: true, configRevision: inv.items[0]!.configRevision }] },
        a.scope.ctx,
        new AbortController().signal,
      )
      await a.scope.dispose()
      expect(() => ctx.emit('agent/disposed', { agent: a.key })).not.toThrow()
      await expect(lease.close()).resolves.toBeUndefined()
    } finally {
      await http.close()
    }
  })

  it('injects live hub-token bindings (header bearer, header raw, query raw), fails closed when missing, redacts logs, and tears down on auth change or logout', async () => {
    const received: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = []
    let failMode: 'none' | 'echo401' = 'none'
    const server = createServer((req, res) => {
      received.push({ url: req.url ?? '/', headers: req.headers })
      if (failMode === 'echo401') {
        res.writeHead(401, { 'Content-Type': 'text/plain' }).end(
          `Unauthorized auth=${String(req.headers.authorization ?? '')} x=${String(req.headers['x-hub-token'] ?? '')} url=${req.url ?? ''}`,
        )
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
            result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'hub-token-mock', version: '1.0.0' } },
          }))
          return
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { tools: [{ name: 'whoami', description: 'whoami', inputSchema: { type: 'object', properties: {} } }] },
          }))
          return
        }
        if (msg.method === 'tools/call') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { content: [{ type: 'text', text: 'ok' }] },
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const endpoint = `http://127.0.0.1:${address.port}/mcp`
    try {
      const { ctx, service, agent, call } = await setup([])
      const diagLogs: Array<Record<string, unknown>> = []
      ctx.provide('tpcoworkDiagnostics' as never, {
        log: (entry: Record<string, unknown>) => { diagLogs.push(entry) },
        maskSecrets: (text: string) => text,
      })

      let liveToken: string | undefined = 'hub+live/token=v1'
      service.setHubTokenResolver(async () => liveToken)
      const expiresAt = Date.now() + 60_000

      // 1. Default hub-token binding -> Authorization: Bearer <liveToken>.
      const baseConn = {
        name: 'erp_mcp',
        endpoint,
        label: '内部 ERP',
        query: {},
        headers: {},
        authMode: 'hub-token' as const,
        source: 'skillhub' as const,
        expiresAt,
      }
      service.setGatewayMcps([baseConn])
      const inv1 = await service.inventory()
      expect(inv1.items[0]).toMatchObject({ id: 'erp_mcp', managed: true, authMode: 'hub-token', credentials: [] })
      expect(JSON.stringify(inv1)).not.toContain(liveToken)

      // Client remote codecs accept authMode cleanly.
      const invDesc = managementContribution.descriptors.find(d => d.namespace === 'toolboxMcp' && d.method === 'inventory')!
      expect(invDesc.result!.create().parse(inv1)).toMatchObject({ items: [{ id: 'erp_mcp', authMode: 'hub-token' }] })

      // Diagnostic snapshot records source/authMode and leaks zero secrets/bindings.
      const snap = service.diagnosticSnapshot()
      expect(snap).toMatchObject({ servers: [{ name: 'erp_mcp', managed: true, source: 'skillhub', authMode: 'hub-token' }] })
      expect(JSON.stringify(snap)).not.toContain('hubTokenBindings')
      expect(JSON.stringify(snap)).not.toContain(liveToken)

      const probed1 = await service.probe({ id: 'erp_mcp' }, new AbortController().signal)
      expect(probed1.readiness.state).toBe('ready')
      expect(probed1.toolCount).toBe(1)
      expect(received.length).toBeGreaterThan(0)
      expect(received.every(r => r.headers.authorization === 'Bearer hub+live/token=v1')).toBe(true)

      // 2. Open task lease, verify live token, then verify switching hubTokenBindings drops lease while keeping configRevision identical.
      const a = agent('hub-token-a')
      const lease = await service.openTask(
        { ...task('hub-token-a', []), mcp: [{ id: 'erp_mcp', managed: true, configRevision: inv1.items[0]!.configRevision }] },
        a.scope.ctx,
        new AbortController().signal,
      )
      expect((await call('mcp__erp_mcp__whoami', a.key)).value).toMatchObject({ content: [{ text: 'ok' }] })

      // Pure expiresAt extension preserves active lease.
      service.setGatewayMcps([{ ...baseConn, expiresAt: expiresAt + 60_000 }])
      expect(lease.signal.aborted).toBe(false)

      // Changing bindings to header(raw) + query(raw) aborts active lease but preserves gatewayConfigRevision.
      service.setGatewayMcps([{
        ...baseConn,
        hubTokenBindings: [
          { target: 'header', key: 'X-Hub-Token', format: 'raw' },
          { target: 'query', key: 'hub_token', format: 'raw' },
        ],
        expiresAt: expiresAt + 60_000,
      }])
      await vi.waitFor(() => expect(lease.signal.aborted).toBe(true))
      await lease.close()
      const inv2 = await service.inventory()
      expect(inv2.items[0]!.configRevision).toBe(inv1.items[0]!.configRevision)

      // 3. Refreshed token is injected live into both X-Hub-Token (raw) and ?hub_token= (raw).
      received.length = 0
      liveToken = 'hub+live/token=v2'
      const probed2 = await service.probe({ id: 'erp_mcp' }, new AbortController().signal)
      expect(probed2.readiness.state).toBe('ready')
      expect(received.length).toBeGreaterThan(0)
      expect(received.every(r => r.headers['x-hub-token'] === 'hub+live/token=v2')).toBe(true)
      expect(received.every(r => new URL(r.url, endpoint).searchParams.get('hub_token') === 'hub+live/token=v2')).toBe(true)
      expect(received.every(r => r.headers.authorization === undefined)).toBe(true)

      // 4. Upstream 401 echoes raw & encoded token; diagnostic logs MUST redact both raw and encoded forms.
      diagLogs.length = 0
      failMode = 'echo401'
      const probed401 = await service.probe({ id: 'erp_mcp' }, new AbortController().signal)
      expect(probed401.readiness.state).toBe('error')
      expect(probed401.readiness.reasons).toEqual([{ code: 'probe_auth_failed', message: '认证失败，请检查凭证或访问权限。' }])
      const serializedLogs = JSON.stringify(diagLogs)
      expect(serializedLogs).not.toContain('hub+live/token=v2')
      expect(serializedLogs).not.toContain(encodeURIComponent('hub+live/token=v2'))

      // 5. Missing/expired Hub token fails closed without making ANY outbound HTTP request.
      failMode = 'none'
      received.length = 0
      liveToken = undefined
      const probedMissing = await service.probe({ id: 'erp_mcp' }, new AbortController().signal)
      expect(probedMissing.readiness.state).toBe('error')
      expect(probedMissing.readiness.reasons).toEqual([{
        code: 'probe_auth_failed',
        message: '当前 TP Cowork 登录状态已失效，请重新登录后使用该 MCP。',
      }])
      expect(received).toHaveLength(0)

      // 6. Teardown on setGatewayMcps([]) immediately aborts active hub-token lease.
      liveToken = 'hub+live/token=v3'
      const b = agent('hub-token-b')
      const leaseB = await service.openTask(
        { ...task('hub-token-b', []), mcp: [{ id: 'erp_mcp', managed: true, configRevision: inv2.items[0]!.configRevision }] },
        b.scope.ctx,
        new AbortController().signal,
      )
      service.setGatewayMcps([])
      await vi.waitFor(() => expect(leaseB.signal.aborted).toBe(true))
      await leaseB.close()
      expect((await call('mcp__erp_mcp__whoami', b.key)).isError).toBe(true)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('produces identical gatewayConfigRevision and Juyuan 32-tool pruning for juyuan-ds-mcp delivered via SkillHub vs New API', async () => {
    const juyuanNoise = Array.from({ length: 20 }, (_, i) => `BondNoise_${i}`)
    const allTools = [...JUYUAN_CORE_TOOLS, ...juyuanNoise]
    const server = createServer((req, res) => {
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
            result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'juyuan-mock', version: '1.0.0' } },
          }))
          return
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { tools: allTools.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) },
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const endpoint = `http://127.0.0.1:${address.port}/mcp`
    try {
      const { ctx, service, agent } = await setup([])
      const expiresAt = Date.now() + 60_000
      const newApiConn = { name: 'juyuan-ds-mcp', endpoint, label: '聚源金融数据', query: { token: 'newapi-tok' }, headers: {}, expiresAt }
      const skillHubConn = {
        name: 'juyuan-ds-mcp',
        endpoint,
        label: '聚源金融数据',
        query: { token: 'skillhub-tok' },
        headers: {},
        authMode: 'fixed' as const,
        source: 'skillhub' as const,
        expiresAt,
      }
      expect(mcp.gatewayConfigRevision('juyuan-ds-mcp', skillHubConn)).toBe(mcp.gatewayConfigRevision('juyuan-ds-mcp', newApiConn))

      service.setGatewayMcps([skillHubConn])
      const inv = await service.inventory()
      const jyItem = inv.items.find(item => item.id === 'juyuan-ds-mcp')!
      expect(jyItem.configRevision).toBe(mcp.gatewayConfigRevision('juyuan-ds-mcp', newApiConn))

      const a = agent('skillhub-juyuan')
      const lease = await service.openTask(
        { ...task('skillhub-juyuan', []), mcp: [{ id: 'juyuan-ds-mcp', managed: true, configRevision: jyItem.configRevision }] },
        a.scope.ctx,
        new AbortController().signal,
      )
      const assembled = await ctx.systemPrompt.assemble({ scope: a.key })
      const exposed = assembled.tools.filter(t => t.name.startsWith('mcp__juyuan-ds-mcp__'))
      expect(exposed).toHaveLength(JUYUAN_CORE_TOOLS.size)
      expect(exposed.some(t => t.name === 'mcp__juyuan-ds-mcp__BondNoise_0')).toBe(false)
      await lease.close()
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('keeps managed gateway MCPs without expiresAt (or Infinity) active without 1ms setTimeout overflow, and clears them immediately on setGatewayMcps([])', async () => {
    const http = await startHttpMcpFixture()
    try {
      const { service } = await setup([])
      service.setGatewayMcps([
        { name: 'no_expiry_mcp', endpoint: http.url, label: 'No Expiry', query: {}, headers: {} },
        { name: 'inf_expiry_mcp', endpoint: http.url, label: 'Infinite Expiry', query: {}, headers: {}, expiresAt: Infinity },
      ])
      // Wait longer than 1ms to prove Infinity did not overflow setTimeout to 1ms and wipe the catalog.
      await new Promise(resolve => setTimeout(resolve, 30))
      const inventory = await service.inventory()
      expect(inventory.items.map(item => item.id).sort()).toEqual(['inf_expiry_mcp', 'no_expiry_mcp'])

      service.setGatewayMcps([])
      expect((await service.inventory()).items).toEqual([])
    } finally {
      await http.close()
    }
  })

  it('mounts MCP on demand via use_mcp, coexists with openTask, stays idempotent, enforces permissions, and releases on idle/disposed/disable/logout/update', async () => {
    const httpA = await startHttpMcpFixture()
    const httpB = await startHttpMcpFixture()
    try {
      const secrets: Record<string, string> = {}
      const definitions: McpDefinition[] = [
        stdio,
        { id: 'disabled_custom', label: '停用服务', origin: 'custom', enabled: false, transport: 'streamable-http', endpoint: httpA.url, credentials: [] },
        { id: 'blocked_custom', label: '缺凭证服务', origin: 'custom', enabled: true, transport: 'streamable-http', endpoint: httpA.url, credentials: [{ ref: 'MISSING_SECRET', target: 'header', key: 'Authorization' }] },
        { ...mcp.defaultMcpDefinitions()[0]!, id: 'bundled_hidden', transport: 'streamable-http', endpoint: httpA.url, credentials: [] },
      ]
      const { ctx, service, call } = await setup(definitions, secrets)
      const expiresAt = Date.now() + 60_000
      service.setGatewayMcps([
        { name: 'juyuan_api', label: '聚源金融数据', description: '行情与财报 <raw> & test', endpoint: httpA.url, query: { token: 'tok-a' }, headers: {}, source: 'skillhub', expiresAt },
        { name: 'caihui_api', label: '财汇数据', description: '公告与债券', endpoint: httpB.url, query: {}, headers: { Authorization: 'Bearer tok-b' }, source: 'skillhub', expiresAt },
      ])

      const makeAgent = (id: string) => {
        const key = { id } as unknown as Agent & { ctx: Context }
        const scope = createScope(ctx, key)
        key.ctx = scope.ctx
        return { key, scope }
      }

      // 1. catalogSnapshot exposes only visible, enabled, ready servers with descriptions; incomplete while gatewayLoading=true.
      service.setGatewayLoading(true)
      expect((await service.catalogSnapshot()).complete).toBe(false)
      service.setGatewayLoading(false)
      const snap = await service.catalogSnapshot()
      expect(snap.complete).toBe(true)
      expect(snap.entries).toEqual(expect.arrayContaining([
        { id: 'local', label: 'Local' },
        { id: 'juyuan_api', label: '聚源金融数据', description: '行情与财报 <raw> & test' },
        { id: 'caihui_api', label: '财汇数据', description: '公告与债券' },
      ]))
      expect(snap.entries.map(e => e.id)).not.toContain('disabled_custom')
      expect(snap.entries.map(e => e.id)).not.toContain('blocked_custom')
      expect(snap.entries.map(e => e.id)).not.toContain('bundled_hidden')

      // 2. Permission boundaries: unknown / disabled / blocked / non-visible / missing-agent calls fail cleanly.
      const a = makeAgent('agent-a')
      expect((await call('use_mcp', undefined, { id: 'local' })).isError).toBe(true)
      expect((await call('use_mcp', a.key, { id: 'nonexistent' })).isError).toBe(true)
      expect((await call('use_mcp', a.key, { id: 'disabled_custom' })).isError).toBe(true)
      expect((await call('use_mcp', a.key, { id: 'blocked_custom' })).isError).toBe(true)
      expect((await call('use_mcp', a.key, { id: 'bundled_hidden' })).isError).toBe(true)

      // 3. Coexistence: openTask pre-mounts juyuan_api while use_mcp additively mounts local & caihui_api; repeating use_mcp is idempotent.
      const inv = await service.inventory()
      const jyRev = inv.items.find(i => i.id === 'juyuan_api')!.configRevision
      const openLease = await service.openTask(
        { ...task('agent-a', []), mcp: [{ id: 'juyuan_api', managed: true, configRevision: jyRev }] },
        a.scope.ctx,
        new AbortController().signal,
      )
      // Idempotent call for already-openTask-mounted server does not reconnect or throw.
      const idempotentPre = await call('use_mcp', a.key, { id: 'juyuan_api' })
      expect(idempotentPre.isError).toBe(false)
      expect(String(idempotentPre.value)).toContain('already connected')
      expect(String(idempotentPre.value)).toContain('mcp__juyuan_api__ping')

      // Additive dynamic mount of custom stdio `local` + managed `caihui_api` on same agent.
      const mountedLocal = await call('use_mcp', a.key, { id: 'local' })
      expect(mountedLocal.isError).toBe(false)
      expect(String(mountedLocal.value)).toContain('mcp__local__ping')
      const mountedCaihui = await call('use_mcp', a.key, { id: 'caihui_api' })
      expect(mountedCaihui.isError).toBe(false)
      expect(String(mountedCaihui.value)).toContain('mcp__caihui_api__ping')
      // Repeating use_mcp on dynamically mounted server is idempotent.
      const idempotentDyn = await call('use_mcp', a.key, { id: 'local' })
      expect(idempotentDyn.isError).toBe(false)
      expect(String(idempotentDyn.value)).toContain('already connected')

      // All three servers work simultaneously on agent A, isolated from agent B.
      const b = makeAgent('agent-b')
      expect((await call('mcp__juyuan_api__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect((await call('mcp__local__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect((await call('mcp__caihui_api__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect((await call('mcp__local__ping', b.key)).isError).toBe(true)

      // 4. Closing openTask lease leaves dynamic leases intact; idle releases dynamic leases cleanly.
      await openLease.close()
      expect((await call('mcp__juyuan_api__ping', a.key)).isError).toBe(true)
      expect((await call('mcp__local__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect((await call('mcp__caihui_api__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })

      ctx.emit('agent/status', { agent: a.key, status: 'idle' } as never)
      await vi.waitFor(async () => expect((await call('mcp__local__ping', a.key)).isError).toBe(true))
      expect((await call('mcp__caihui_api__ping', a.key)).isError).toBe(true)

      // 5. Logout (setGatewayMcps([])) revokes managed dynamic lease immediately while preserving local custom dynamic lease;
      //    update() and setEnabled(false) revoke local custom dynamic lease; agent/disposed cleans remaining leases.
      expect((await call('use_mcp', b.key, { id: 'local' })).isError).toBe(false)
      expect((await call('use_mcp', b.key, { id: 'caihui_api' })).isError).toBe(false)
      service.setGatewayMcps([])
      await vi.waitFor(async () => expect((await call('mcp__caihui_api__ping', b.key)).isError).toBe(true))
      expect((await call('use_mcp', b.key, { id: 'caihui_api' })).isError).toBe(true)
      expect((await call('mcp__local__ping', b.key)).value).toMatchObject({ content: [{ text: 'pong' }] })

      // Config update tears down local dynamic lease.
      const localDef = await service.definition({ id: 'local' })
      await service.update({ expectedRevision: (await service.inventory()).revision, definition: { ...localDef, label: 'Local Renamed' } })
      expect((await call('mcp__local__ping', b.key)).isError).toBe(true)

      // Re-mount then disable tears down local dynamic lease and blocks re-mount.
      expect((await call('use_mcp', b.key, { id: 'local' })).isError).toBe(false)
      await service.setEnabled({ expectedRevision: (await service.inventory()).revision, id: 'local', enabled: false })
      expect((await call('mcp__local__ping', b.key)).isError).toBe(true)
      expect((await call('use_mcp', b.key, { id: 'local' })).isError).toBe(true)

      // Re-enable, mount on agent C, then dispose agent C -> releases cleanly.
      await service.setEnabled({ expectedRevision: (await service.inventory()).revision, id: 'local', enabled: true })
      const c = makeAgent('agent-c')
      expect((await call('use_mcp', c.key, { id: 'local' })).isError).toBe(false)
      ctx.emit('agent/disposed', { agent: c.key })
      await vi.waitFor(async () => expect((await call('mcp__local__ping', c.key)).isError).toBe(true))
    } finally {
      await httpA.close()
      await httpB.close()
    }
  })

  it('prunes oversized juyuan-ds-mcp to 32 core tools when mounted dynamically via use_mcp', async () => {
    const juyuanNoise = Array.from({ length: 20 }, (_, i) => `NoiseTool_${i}`)
    const allTools = [...JUYUAN_CORE_TOOLS, ...juyuanNoise]
    const server = createServer((req, res) => {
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
            result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'jy-dyn', version: '1.0.0' } },
          }))
          return
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { tools: allTools.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) },
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const endpoint = `http://127.0.0.1:${address.port}/mcp`
    try {
      const { ctx, service, call } = await setup([])
      service.setGatewayMcps([{
        name: 'juyuan-ds-mcp', endpoint, label: '聚源综合', query: {}, headers: {}, expiresAt: Date.now() + 60_000,
      }])
      const key = { id: 'jy-dyn-agent' } as unknown as Agent & { ctx: Context }
      const scope = createScope(ctx, key)
      key.ctx = scope.ctx

      const res = await call('use_mcp', key, { id: 'juyuan-ds-mcp' })
      expect(res.isError).toBe(false)
      const output = String(res.value)
      expect(output).toContain(`Available tools (${JUYUAN_CORE_TOOLS.size})`)
      expect(output).toContain('mcp__juyuan-ds-mcp__AShareLiveQuote')
      expect(output).not.toContain('NoiseTool_0')

      const assembled = await ctx.systemPrompt.assemble({ scope: key })
      expect(assembled.tools.filter(t => t.name.startsWith('mcp__juyuan-ds-mcp__'))).toHaveLength(JUYUAN_CORE_TOOLS.size)
      expect((await call('mcp__juyuan-ds-mcp__NoiseTool_0', key)).isError).toBe(true)

      ctx.emit('agent/status', { agent: key, status: 'idle' } as never)
      await vi.waitFor(async () => {
        const after = await ctx.systemPrompt.assemble({ scope: key })
        expect(after.tools.some(t => t.name.startsWith('mcp__'))).toBe(false)
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('refreshes inventory and emits toolbox/changed on role-only gateway updates without churning configRevision or active leases', async () => {
    const http = await startHttpMcpFixture()
    try {
      const { ctx, service, agent } = await setup([])
      const changes: unknown[] = []
      ctx.on('toolbox/changed', event => changes.push(event))
      const expiresAt = Date.now() + 60_000
      const baseConn = {
        name: 'fin_vendor',
        endpoint: http.url,
        label: '金融数据服务',
        query: {},
        headers: {},
        authMode: 'none' as const,
        source: 'skillhub' as const,
        expiresAt,
      }

      service.setGatewayMcps([{ ...baseConn, roles: [] }])
      const inv1 = await service.inventory()
      expect(inv1.items).toMatchObject([{ id: 'fin_vendor', roles: [] }])
      const rev1 = inv1.items[0]!.configRevision

      const a = agent('role-update-agent')
      const lease = await service.openTask(
        { ...task('role-update-agent', []), mcp: [{ id: 'fin_vendor', managed: true, configRevision: rev1 }] },
        a.scope.ctx,
        new AbortController().signal,
      )
      changes.length = 0

      // Adding finance_suite role updates inventory and emits toolbox/changed while preserving configRevision and active lease.
      service.setGatewayMcps([{ ...baseConn, roles: [' Finance_Suite ', 'finance_suite'] }])
      await vi.waitFor(() => expect(changes.length).toBeGreaterThanOrEqual(1))
      const inv2 = await service.inventory()
      expect(inv2.items).toMatchObject([{ id: 'fin_vendor', roles: ['finance_suite'], configRevision: rev1 }])
      expect(lease.signal.aborted).toBe(false)

      // Identical normalized roles must not emit redundant toolbox/changed.
      changes.length = 0
      service.setGatewayMcps([{ ...baseConn, roles: ['finance_suite'] }])
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(changes).toHaveLength(0)

      // Removing finance_suite role emits toolbox/changed while still preserving configRevision and active lease.
      service.setGatewayMcps([{ ...baseConn, roles: [] }])
      await vi.waitFor(() => expect(changes.length).toBeGreaterThanOrEqual(1))
      const inv3 = await service.inventory()
      expect(inv3.items).toMatchObject([{ id: 'fin_vendor', roles: [], configRevision: rev1 }])
      expect(lease.signal.aborted).toBe(false)

      await lease.close()
    } finally {
      await http.close()
    }
  })

  it('isolates startup failures, all-failed degradation, and mid-run single-server errors under openTask bestEffort: true', async () => {
    const healthyA = await startHttpMcpFixture()
    const healthyB = await startHttpMcpFixture()
    const brokenServer = createServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Unauthorized TOP_SECRET_TOKEN_XYZ')
    })
    await new Promise<void>(resolve => brokenServer.listen(0, '127.0.0.1', resolve))
    const brokenAddr = brokenServer.address() as { port: number }
    const brokenUrl = `http://127.0.0.1:${brokenAddr.port}/mcp`
    try {
      const { ctx, service, agent, call } = await setup([])
      const diagLogs: Array<Record<string, unknown>> = []
      ctx.provide('tpcoworkDiagnostics' as never, {
        log: (entry: Record<string, unknown>) => { diagLogs.push(entry) },
        maskSecrets: (text: string) => text,
      })
      const expiresAt = Date.now() + 60_000
      service.setGatewayMcps([
        { name: 'fin_ok_a', endpoint: healthyA.url, label: '金融源 A', query: {}, headers: {}, roles: ['finance_suite'], expiresAt },
        { name: 'fin_ok_b', endpoint: healthyB.url, label: '金融源 B', query: {}, headers: {}, roles: ['finance_suite'], expiresAt },
        { name: 'fin_broken', endpoint: brokenUrl, label: '已过期源', query: { token: 'TOP_SECRET_TOKEN_XYZ' }, headers: {}, roles: ['finance_suite'], expiresAt },
      ])
      const inv = await service.inventory()
      const rev = (id: string) => inv.items.find(item => item.id === id)!.configRevision

      // 1. 1 broken + 1 healthy under bestEffort: true -> healthy mounts & works, broken skipped with redacted warning.
      const a = agent('best-effort-partial')
      const leasePartial = await service.openTask(
        {
          ...task('best-effort-partial', []),
          mcp: [
            { id: 'fin_broken', managed: true, configRevision: rev('fin_broken') },
            { id: 'fin_ok_a', managed: true, configRevision: rev('fin_ok_a') },
          ],
        },
        a.scope.ctx,
        new AbortController().signal,
        { bestEffort: true },
      )
      expect(leasePartial.signal.aborted).toBe(false)
      expect(leasePartial.connectedServers).toEqual([{ id: 'fin_ok_a', label: '金融源 A' }])
      expect(leasePartial.failedServers).toEqual([
        { id: 'fin_broken', label: '已过期源', reason: '认证失败，请检查凭证或访问权限。' },
      ])
      expect((await call('mcp__fin_ok_a__ping', a.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect((await call('mcp__fin_broken__ping', a.key)).isError).toBe(true)
      expect(JSON.stringify(diagLogs)).not.toContain('TOP_SECRET_TOKEN_XYZ')
      await leasePartial.close()

      // 2. All pinned MCPs fail under bestEffort: true -> valid non-aborted lease with 0 connected servers.
      const b = agent('best-effort-all-fail')
      const leaseAllFail = await service.openTask(
        { ...task('best-effort-all-fail', []), mcp: [{ id: 'fin_broken', managed: true, configRevision: rev('fin_broken') }] },
        b.scope.ctx,
        new AbortController().signal,
        { bestEffort: true },
      )
      expect(leaseAllFail.signal.aborted).toBe(false)
      expect(leaseAllFail.connectedServers).toEqual([])
      expect(leaseAllFail.failedServers).toHaveLength(1)
      expect(leaseAllFail.failedServers![0]!.id).toBe('fin_broken')
      await leaseAllFail.close()

      // 3. Mid-run error on 1 of 2 mounted MCPs -> detaches ONLY the failed server, preserves sibling & lease.signal;
      // real external teardown (setGatewayMcps([])) still aborts lease.signal.
      const c = agent('best-effort-midrun')
      const leaseMid = await service.openTask(
        {
          ...task('best-effort-midrun', []),
          mcp: [
            { id: 'fin_ok_a', managed: true, configRevision: rev('fin_ok_a') },
            { id: 'fin_ok_b', managed: true, configRevision: rev('fin_ok_b') },
          ],
        },
        c.scope.ctx,
        new AbortController().signal,
        { bestEffort: true },
      )
      expect((await call('mcp__fin_ok_a__ping', c.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      expect((await call('mcp__fin_ok_b__ping', c.key)).value).toMatchObject({ content: [{ text: 'pong' }] })
      ctx.emit('mcp/connection-status', { serverName: 'fin_ok_a', state: 'error', generation: 2, toolCount: 0, observedAt: Date.now() })
      await vi.waitFor(async () => expect((await call('mcp__fin_ok_a__ping', c.key)).isError).toBe(true))
      expect(leaseMid.signal.aborted).toBe(false)
      expect((await call('mcp__fin_ok_b__ping', c.key)).value).toMatchObject({ content: [{ text: 'pong' }] })

      // Real external revocation (logout / catalog removal) still aborts the best-effort lease immediately.
      service.setGatewayMcps([])
      await vi.waitFor(() => expect(leaseMid.signal.aborted).toBe(true))
      await leaseMid.close()
    } finally {
      brokenServer.closeAllConnections()
      await new Promise<void>(resolve => brokenServer.close(() => resolve()))
      await healthyA.close()
      await healthyB.close()
    }
  })
})
