import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { fixture } from './fixture.ts'
import { contextRecord, selectionRecord } from '../src/schema.ts'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import FileReferenceLocal, { FILE_REFERENCE_PROMPT } from '@deepseek-ai/dsh-file-reference-local'
import { MockAdapter, textResponse, toolCallResponse } from '../../../../deepseek-harness/packages/core/agent-loop/tests/mock-adapter.ts'
import { startHttpMcpFixture } from '../../../../deepseek-harness/packages/mcp/mcp-client/tests/http-fixture.ts'
import { readContext, readSelection } from '../src/host.ts'
import type { SelectionDraft } from '../../tpcowork-toolbox/src/contracts/index.ts'
import { selectionIssues } from '../../tpcowork-toolbox/src/client/model.ts'
import { capabilityReferences } from '../../tpcowork-toolbox/src/ui/inline-capabilities.ts'

async function choice(h: Awaited<ReturnType<typeof fixture>>): Promise<SelectionDraft> {
  const inventory = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  const team = inventory.teams.items[0]!
  return { expectedRevision: inventory.revision, team: { id: team.id, version: team.version, workflowId: team.workflowId }, skillIds: [], mcpIds: [] }
}
const signal = () => new AbortController().signal

it('uses a pending Session model selection for members before the first parent request', async () => {
  const h = await fixture()
  h.ctx.llm.registerAdapter(['selected'], h.adapter)
  h.adapter.listModels = async provider => [{ provider, id: 'selected-model', name: 'Selected model' }]
  await h.ctx.sessionController.selectModel({ sessionId: h.agent.id, provider: 'selected', model: 'selected-model' })
  expect(h.agent.session.requestHeader()).toBeUndefined()
  await h.submit('asset-research-team')
  expect((await h.wait()).status).toBe('completed')
  expect(h.adapter.requests.length).toBeGreaterThan(6)
  expect(h.adapter.requests.every(request => request.provider === 'selected' && request.model === 'selected-model')).toBe(true)
})

it('checks delivery tools in the Session scope before pinning a team', async () => {
  const h = await fixture()
  const release = h.agent.ctx.tools.restrict({ deny: ['present'] })
  expect((await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })).teams.items.every(team => team.readiness.state === 'blocked')).toBe(true)
  await expect(h.submit('asset-research-team')).rejects.toThrow('prompt rejected')
  expect(await h.ctx.toolboxTasks.context({ sessionId: h.agent.id, taskId: h.agent.id })).toBeNull()
  expect(h.adapter.requests).toHaveLength(0)
  release()
  await h.submit('asset-research-team')
  expect((await h.wait()).status).toBe('completed')
})

it('rejects stale/incomplete catalog admission without pinning or consuming the upload, then accepts the same request', async () => {
  const h = await fixture()
  const upload = await h.ctx.fileUploads.upload(h.agent, { data: '5rWL6K+V5p2Q5paZ', name: '材料.txt' }, signal())
  const selection = await choice(h)
  const message = { sessionId: h.agent.id, requestId: 'receipt-retry' as never, mode: 'steer' as const, clientTimeZone: 'Asia/Shanghai', content: [{ type: 'file' as const, receiptId: upload.receiptId }, { type: 'text' as const, text: '核验材料' }] }
  const submit = () => h.ctx.toolboxTasks.submit({ message, selection }, signal())
  const initial = await h.ctx.get('toolboxTeams')!.inventory()
  const inventory = vi.spyOn(h.ctx.get('toolboxTeams')!, 'inventory')
  inventory.mockResolvedValue({ ...initial, revision: initial.revision + 1 })
  await expect(submit()).rejects.toThrow('prompt rejected')
  expect(h.ctx.fileUploads.resolve(h.agent, upload.receiptId)).toEqual(upload.file)
  expect(h.agent.session.snapshotEvents().some(event => event.type === contextRecord || event.type === selectionRecord)).toBe(false)
  inventory.mockResolvedValue({ ...initial, revision: initial.revision + 2, complete: false })
  selection.expectedRevision = (await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })).revision
  await expect(submit()).rejects.toThrow('prompt rejected')
  expect(await h.ctx.toolboxTasks.context({ sessionId: h.agent.id, taskId: h.agent.id })).toBeNull()
  inventory.mockRestore()
  selection.expectedRevision = (await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })).revision
  await Promise.all([submit(), submit()])
  expect((await h.wait()).status).toBe('completed')
  const events = h.agent.session.snapshotEvents()
  const user = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
  expect(user).toHaveLength(1)
  expect(user[0]!.data).toMatchObject({ source: { rpcId: 'receipt-retry', clientTimeZone: 'Asia/Shanghai' }, content: [{ type: 'file', attachment: upload.file }, { type: 'text', text: '核验材料' }] })
  expect(events.filter(event => event.type === selectionRecord)).toHaveLength(1)
  expect(JSON.stringify(h.adapter.requests[0]!.messages)).toContain(upload.file.attachmentId)
  expect(JSON.stringify(h.adapter.requests[0]!.messages)).not.toContain(upload.receiptId)
})

it('invalid native attachments never fix a team selection', async () => {
  const h = await fixture()
  await expect(h.submit('asset-research-team', { content: [{ type: 'file', receiptId: 'missing' as never }] })).rejects.toMatchObject({ code: 'session/attachment-invalid' })
  expect(await h.ctx.toolboxTasks.context({ sessionId: h.agent.id, taskId: h.agent.id })).toBeNull()
  expect(h.adapter.requests).toHaveLength(0)
  await h.submit('asset-research-team')
  expect((await h.wait()).status).toBe('completed')
  expect((await h.ctx.toolboxTasks.context({ sessionId: h.agent.id, taskId: h.agent.id }))!.team!.id).toBe('asset-research-team')
})

it('later drafts cannot replace the pinned team and task identity must match', async () => {
  const h = await fixture()
  const initial = await h.submit('asset-research-team')
  await h.wait()
  const inventory = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  const later = await h.ctx.toolboxTasks.submit({
    message: { sessionId: h.agent.id, requestId: 'followup-2' as never, mode: 'queue', content: [{ type: 'text', text: '继续补充分析。' }], clientTimeZone: 'Asia/Shanghai' },
    selection: { expectedRevision: inventory.revision, team: { id: 'other-team', version: '1.0.0', workflowId: 'other-workflow' }, skillIds: [], mcpIds: [] },
  }, signal())
  expect(later.context).toEqual(initial.context)
  await h.wait()
  await expect(h.ctx.toolboxTasks.context({ sessionId: h.agent.id, taskId: 'other' })).rejects.toThrow('task-identity-mismatch')
})


it('selected native skill content reaches members, and changed content cannot silently replace a pin', async () => {
  const h = await fixture({ skill: true })
  const accepted = await h.submit('asset-research-team')
  expect(accepted.context.skills).toHaveLength(1)
  expect((await h.wait()).status, JSON.stringify(h.agent.session.snapshotEvents().filter(event => event.type === 'turn/end'))).toBe('completed')
  expect(JSON.stringify(h.adapter.requests[0]!.messages)).toContain('固定技能核验_SKILL')
  await appendFile(join(h.root, 'profile/skills/test-skill/SKILL.md'), '\n新内容。\n')
  await vi.waitFor(async () => expect((await h.ctx.get('toolboxSkills')!.inventory({ sessionId: h.agent.id })).items[0]!.fingerprint).not.toBe(accepted.context.skills[0]!.fingerprint), { timeout: 30000 })
  await expect(h.submit('asset-research-team', { requestId: 'changed-skill' as never })).rejects.toThrow('prompt rejected')
  await expect(h.ctx.experts.rerun({ sessionId: h.agent.id }, signal())).rejects.toThrow('pinned-skill-changed')
})


it('starts no members when the native durability barrier is unavailable, then retries the same pin', async () => {
  const h = await fixture()
  const flush = vi.spyOn(h.ctx.sessions, 'flush').mockResolvedValue(false)
  await expect(h.submit('asset-research-team')).rejects.toThrow('prompt rejected')
  expect(h.adapter.requests).toHaveLength(0)
  flush.mockRestore()
  await h.submit('asset-research-team')
  expect((await h.wait()).status).toBe('completed')
})

it('sends the named connector and its callable tools on the first ordinary chat request with file references enabled', async () => {
  const h = await fixture({ skill: true, mcp: true })
  await h.ctx.plugin(FileReferenceLocal)
  const http = await startHttpMcpFixture()
  try {
    h.ctx.toolboxMcpRuntime.setGatewayMcps!([{ name: 'juyuan_api', label: '全量-取数版', endpoint: http.url, query: {}, headers: {}, expiresAt: Date.now() + 60_000 }])
    const catalog = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
    const draft = { expectedRevision: catalog.revision, team: null, skillIds: [], mcpIds: ['juyuan_api'] }
    const [connector] = capabilityReferences({ catalog, draft, context: null, phase: 'draft', unavailable: false })
    const tool = 'mcp__juyuan_api__ping'
    const adapter = new MockAdapter([toolCallResponse('connector-query', tool, {}), textResponse('查询完成')])
    adapter.listModels = async provider => [{ provider, id: 'mock', name: 'Mock' }]
    h.ctx.llm.registerAdapter(['connector-test'], adapter)
    await h.ctx.sessionController.selectModel({ sessionId: h.agent.id, provider: 'connector-test', model: 'mock' })
    await h.ctx.toolboxTasks.submit({ selection: draft, message: {
      sessionId: h.agent.id, requestId: 'connector-first' as never, mode: 'queue',
      content: [{ type: 'text', text: `${connector!.clipboardText} 帮我看下青岛啤酒情况` }],
    } }, signal())
    await h.agent.whenIdle()
    const first = adapter.requests[0]!
    expect(first.messages.flatMap(message => message.content)).toContainEqual({ type: 'text', text: '#MCP[juyuan_api "全量-取数版"] 帮我看下青岛啤酒情况' })
    expect(first.messages.filter(message => message.role === 'system').flatMap(message => message.content)
      .some(part => part.type === 'text' && part.text.includes(FILE_REFERENCE_PROMPT))).toBe(true)
    expect(first.tools?.map(item => item.name)).toContain(tool)
    expect(http.calls).toEqual(['ping'])
  } finally { await http.close() }
})

it('adds and removes skills and MCP in an existing ordinary chat, retaining each request snapshot', async () => {
  const h = await fixture({ skill: true, mcp: true })
  const message = (id: string) => ({ sessionId: h.agent.id, requestId: id as never, mode: 'queue' as const, content: [{ type: 'text' as const, text: id }], clientTimeZone: 'Asia/Shanghai' })
  await h.ctx.sessionController.prompt(message('ordinary-before'), signal())
  await h.agent.whenIdle()
  const inventory = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  const selection = { expectedRevision: inventory.revision, team: null, skillIds: inventory.skills.items.map(item => item.id), mcpIds: ['local'] }
  const before = h.adapter.requests.length
  const request = { message: message('ordinary-selected'), selection }
  const [accepted, duplicate] = await Promise.all([h.ctx.toolboxTasks.submit(request, signal()), h.ctx.toolboxTasks.submit(request, signal())])
  expect(duplicate.context).toEqual(accepted.context)
  await h.agent.whenIdle()
  expect(accepted.context).toMatchObject({ taskId: 'message:ordinary-selected', team: null })
  expect(accepted.context.skills).toHaveLength(1)
  const selectedRequest = h.adapter.requests[before]!
  expect(JSON.stringify(selectedRequest.messages)).toContain('固定技能核验_SKILL')
  expect(selectedRequest.tools?.map(tool => tool.name)).toContain('mcp__local__ping')
  expect(JSON.stringify(selectedRequest.messages.filter(message => message.role === 'system'))).toContain('TOOLBOX_PRIVATE_INSTRUCTIONS')
  const current = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  expect(current.revision).toBe(inventory.revision)
  const continuedAt = h.adapter.requests.length
  await h.ctx.toolboxTasks.submit({ message: message('ordinary-continued'), selection }, signal())
  await h.agent.whenIdle()
  expect(h.adapter.requests[continuedAt]!.tools?.map(tool => tool.name)).toContain('mcp__local__ping')
  const after = h.adapter.requests.length
  const cleared = await h.ctx.toolboxTasks.submit({ message: message('ordinary-cleared'), selection: { expectedRevision: current.revision, team: null, skillIds: [], mcpIds: [] } }, signal())
  await h.agent.whenIdle()
  expect(cleared.context).toMatchObject({ taskId: 'message:ordinary-cleared', skills: [], mcp: [] })
  expect(h.adapter.requests[after]!.tools?.map(tool => tool.name)).not.toContain('mcp__local__ping')
  const notices = h.agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' && event.data.source.kind === 'tpcowork-experts' ? [event.data] : [])
  expect(JSON.stringify(notices.at(-1))).toContain('本次消息的技能：无')
  const events = h.agent.session.snapshotEvents()
  expect(events.filter(event => event.type === selectionRecord)).toHaveLength(3)
  expect(readSelection(events, 'ordinary-selected')).toEqual(accepted.context)
  expect(readSelection(events, 'ordinary-cleared')).toEqual(cleared.context)
  expect(readContext(events)).toBeNull()
  expect(await h.ctx.toolboxTasks.context({ sessionId: h.agent.id, taskId: h.agent.id })).toEqual(cleared.context)
})

it('keeps choices current through MCP probes while invalidating failed or disabled connectors', async () => {
  const h = await fixture({ mcp: true })
  const initial = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  await h.ctx.toolboxMcp.probe({ id: 'local' }, signal())
  const observed = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  expect(observed.mcp.revision).toBeGreaterThan(initial.mcp.revision)
  expect(observed.revision).toBe(initial.revision)
  const failed = structuredClone(observed.mcp)
  failed.items[0]!.readiness = { state: 'error', reasons: [{ code: 'probe_failed', message: 'Connection failed' }] }
  const inventory = vi.spyOn(h.ctx.toolboxMcp, 'inventory').mockResolvedValue(failed)
  expect((await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })).revision).toBeGreaterThan(observed.revision)
  inventory.mockRestore()
  await h.ctx.toolboxMcp.setEnabled({ id: 'local', expectedRevision: (await h.ctx.toolboxMcp.inventory()).revision, enabled: false })
  expect((await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })).revision).toBeGreaterThan(observed.revision)
  await expect(h.ctx.toolboxTasks.submit({
    message: { sessionId: h.agent.id, requestId: 'disabled-connector' as never, mode: 'queue', content: [{ type: 'text', text: '继续' }] },
    selection: { expectedRevision: observed.revision, team: null, skillIds: [], mcpIds: ['local'] },
  }, signal())).rejects.toThrow('prompt rejected')
  expect(h.agent.session.snapshotEvents().filter(event => event.type === selectionRecord)).toHaveLength(0)
})

it('keeps a selected MCP ready in chat selection and admission while its task connection is checking', async () => {
  const h = await fixture({ skill: true, mcp: true })
  const initial = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  const draft: SelectionDraft = { expectedRevision: initial.revision, team: null, skillIds: [], mcpIds: ['local'] }
  const observedWhileChecking: Array<{ revision: number; readiness: string; issues: string[] }> = []
  const off = h.ctx.on('toolbox/changed', async change => {
    if (change.domain !== 'mcp') return
    const raw = await h.ctx.toolboxMcp.inventory()
    if (raw.items[0]?.readiness.state !== 'checking') return
    const catalog = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
    observedWhileChecking.push({
      revision: catalog.revision,
      readiness: catalog.mcp.items[0]!.readiness.state,
      issues: selectionIssues({ draft, catalog, phase: 'draft', context: null, unavailable: false }),
    })
  })
  try {
    await h.ctx.toolboxTasks.submit({
      message: { sessionId: h.agent.id, requestId: 'connecting-check' as never, mode: 'queue', content: [{ type: 'text', text: '调用本地 MCP' }], clientTimeZone: 'Asia/Shanghai' },
      selection: draft,
    }, signal())
    await h.agent.whenIdle()
  } finally { off() }
  expect(observedWhileChecking.length).toBeGreaterThan(0)
  for (const snapshot of observedWhileChecking) {
    expect(snapshot).toEqual({ revision: initial.revision, readiness: 'ready', issues: [] })
  }
  const checkingInventory = structuredClone(await h.ctx.toolboxMcp.inventory())
  checkingInventory.items[0]!.connection = 'connecting'
  checkingInventory.items[0]!.readiness = { state: 'checking', reasons: [] }
  const spy = vi.spyOn(h.ctx.toolboxMcp, 'inventory').mockResolvedValue(checkingInventory)
  try {
    const duringConnect = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
    expect(duringConnect.revision).toBe(initial.revision)
    expect(duringConnect.mcp.items[0]!.readiness.state).toBe('ready')
    expect(selectionIssues({ draft, catalog: duringConnect, phase: 'draft', context: null, unavailable: false })).toEqual([])
    await h.ctx.toolboxTasks.submit({
      message: { sessionId: h.agent.id, requestId: 'queued-while-connecting' as never, mode: 'queue', content: [{ type: 'text', text: '连接中继续发送' }], clientTimeZone: 'Asia/Shanghai' },
      selection: draft,
    }, signal())
  } finally { spy.mockRestore() }
  await h.agent.whenIdle()
})

it('does not apply a queued capability snapshot to the active message before its native claim', async () => {
  const h = await fixture({ skill: true, mcp: true })
  const adapter = new MockAdapter([toolCallResponse('first-plan', 'todo_write', { todos: [{ content: '当前请求', status: 'completed' }] }), textResponse('当前请求结束'), textResponse('下一请求结束')])
  adapter.listModels = async provider => [{ provider, id: 'mock', name: 'Mock' }]
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const stream = adapter.stream.bind(adapter)
  let entered = false
  adapter.stream = async function* (request) {
    if (!entered) { entered = true; await gate }
    yield* stream(request)
  }
  h.ctx.llm.registerAdapter(['queued-choice'], adapter)
  await h.ctx.sessionController.selectModel({ sessionId: h.agent.id, provider: 'queued-choice', model: 'mock' })
  await h.ctx.sessionController.prompt({ sessionId: h.agent.id, requestId: 'active' as never, mode: 'queue', content: [{ type: 'text', text: '当前请求' }] }, signal())
  await vi.waitFor(() => expect(entered).toBe(true))
  const current = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  await h.ctx.toolboxTasks.submit({ message: { sessionId: h.agent.id, requestId: 'queued' as never, mode: 'queue', content: [{ type: 'text', text: '排队请求' }] }, selection: { expectedRevision: current.revision, team: null, skillIds: [], mcpIds: ['local'] } }, signal())
  release()
  await h.agent.whenIdle()
  expect(adapter.requests).toHaveLength(3)
  expect(adapter.requests[0]!.tools?.map(tool => tool.name)).not.toContain('mcp__local__ping')
  expect(adapter.requests[1]!.tools?.map(tool => tool.name)).not.toContain('mcp__local__ping')
  expect(adapter.requests[2]!.tools?.map(tool => tool.name)).toContain('mcp__local__ping')
})

it('reads an existing singleton context without rewriting or duplicating its record', async () => {
  const h = await fixture()
  const context = { schemaVersion: 1 as const, taskId: h.agent.id, sessionId: h.agent.id, catalogRevision: 1, submittedAt: 1, team: null, skills: [], mcp: [] }
  appendPluginRecord(h.agent.session, contextRecord, { version: 1, requestId: 'legacy', context })
  expect(readContext(h.agent.session.snapshotEvents())).toEqual(context)
  const inventory = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
  await h.ctx.toolboxTasks.submit({ message: { sessionId: h.agent.id, requestId: 'new-message' as never, mode: 'queue', content: [{ type: 'text', text: '继续' }] }, selection: { expectedRevision: inventory.revision, team: null, skillIds: [], mcpIds: [] } }, signal())
  await h.agent.whenIdle()
  expect(h.agent.session.snapshotEvents().filter(event => event.type === contextRecord)).toHaveLength(1)
  expect(readSelection(h.agent.session.snapshotEvents())!.taskId).toBe('message:new-message')
})

it('discovers and mounts unselected managed HTTP and custom stdio MCPs on demand via <available_mcps> + use_mcp, deduplicates/retires catalog, and releases on idle', async () => {
  const h = await fixture({ skill: true, mcp: true })
  const http = await startHttpMcpFixture()
  try {
    h.ctx.toolboxMcpRuntime.setGatewayMcps!([{
      name: 'juyuan_api',
      label: '聚源金融数据',
      description: '查询A股与港股行情财报',
      endpoint: http.url,
      query: { token: 'demo' },
      headers: {},
      source: 'skillhub',
      expiresAt: Date.now() + 60_000,
    }])

    const adapter = new MockAdapter([
      // Turn 1 Step 1 (no "/" selection): call use_mcp for managed HTTP + custom stdio MCP
      toolCallResponse('dyn-mount-gw', 'use_mcp', { id: 'juyuan_api' }),
      // Turn 1 Step 2: call juyuan_api ping and also dynamically add custom stdio `local`
      toolCallResponse('dyn-ping-gw', 'mcp__juyuan_api__ping', {}),
      toolCallResponse('dyn-mount-local', 'use_mcp', { id: 'local' }),
      // Turn 1 Step 4: call local ping
      toolCallResponse('dyn-ping-local', 'mcp__local__ping', {}),
      textResponse('两个未通过 / 选中的 MCP 均已按需连接并调用成功。'),
      // Turn 2 (after gateway logout): catalog retires juyuan_api; calling use_mcp on juyuan_api errors
      toolCallResponse('dyn-after-logout', 'use_mcp', { id: 'juyuan_api' }),
      textResponse('聚源已登出下线。'),
    ])
    adapter.listModels = async provider => [{ provider, id: 'mock', name: 'Mock' }]
    h.ctx.llm.registerAdapter(['dyn-mcp'], adapter)
    await h.ctx.sessionController.selectModel({ sessionId: h.agent.id, provider: 'dyn-mcp', model: 'mock' })

    // Turn 1: native prompt WITHOUT "/" selection
    await h.ctx.sessionController.prompt({
      sessionId: h.agent.id,
      requestId: 'unselected-mcp-1' as never,
      mode: 'queue',
      content: [{ type: 'text', text: '请帮我用聚源金融数据和本地 MCP 分别调用 ping' }],
    }, signal())
    await h.agent.whenIdle()

    // Step 1 saw <available_mcps> with both servers and `use_mcp`, with ZERO eager mcp__* tools.
    const step1 = adapter.requests[0]!
    expect(step1.tools?.map(t => t.name)).toContain('use_mcp')
    expect(step1.tools?.some(t => t.name.startsWith('mcp__'))).toBe(false)
    const step1Catalogs = step1.messages.filter(m => m.role === 'user' && m.source.kind === 'tpcowork-mcp-catalog')
    expect(step1Catalogs).toHaveLength(1)
    expect(JSON.stringify(step1Catalogs[0])).toContain('<available_mcps>')
    expect(JSON.stringify(step1Catalogs[0])).toContain('`juyuan_api` (聚源金融数据): 查询A股与港股行情财报')
    expect(JSON.stringify(step1Catalogs[0])).toContain('`local` (Local fixture)')

    // Step 2 (same turn) immediately received mcp__juyuan_api__ping without duplicating <available_mcps>.
    const step2 = adapter.requests[1]!
    expect(step2.tools?.map(t => t.name)).toContain('mcp__juyuan_api__ping')
    expect(step2.messages.filter(m => m.role === 'user' && m.source.kind === 'tpcowork-mcp-catalog')).toHaveLength(1)

    // Step 4 received BOTH mcp__juyuan_api__ping and mcp__local__ping simultaneously.
    const step4 = adapter.requests[3]!
    expect(step4.tools?.map(t => t.name)).toContain('mcp__juyuan_api__ping')
    expect(step4.tools?.map(t => t.name)).toContain('mcp__local__ping')
    expect(http.calls).toEqual(['ping'])
    expect(JSON.stringify(adapter.requests[4]!.messages.filter(m => m.role === 'tool').at(-1))).toContain('pong')

    // After turn idle, BOTH dynamic MCP leases are released cleanly.
    await vi.waitFor(() => {
      expect(h.agent.ctx.tools.get('mcp__juyuan_api__ping', h.agent)).toBeUndefined()
      expect(h.agent.ctx.tools.get('mcp__local__ping', h.agent)).toBeUndefined()
    })

    // Turn 2: log out gateway MCPs + disable local -> replacement empty retirement catalog published & use_mcp rejects.
    h.ctx.toolboxMcpRuntime.setGatewayMcps!([])
    await h.ctx.toolboxMcp.setEnabled({ id: 'local', expectedRevision: (await h.ctx.toolboxMcp.inventory()).revision, enabled: false })
    await h.ctx.sessionController.prompt({
      sessionId: h.agent.id,
      requestId: 'unselected-mcp-after-logout' as never,
      mode: 'queue',
      content: [{ type: 'text', text: '再查一次聚源' }],
    }, signal())
    await h.agent.whenIdle()

    const turn2Step1 = adapter.requests[5]!
    const allCatalogs = turn2Step1.messages.filter(m => m.role === 'user' && m.source.kind === 'tpcowork-mcp-catalog')
    expect(allCatalogs).toHaveLength(2)
    expect(JSON.stringify(allCatalogs[1])).toContain('No MCP servers are currently available')
    const failedCall = adapter.requests[6]!.messages.filter(m => m.role === 'tool').at(-1)
    expect(failedCall).toMatchObject({ role: 'tool', isError: true })
  } finally {
    await http.close()
  }
})

it('coexists cleanly between /connectors pre-selection and additive use_mcp, and omits misleading "本次消息的 MCP：无" when only skills are selected', async () => {
  const h = await fixture({ skill: true, mcp: true })
  const http = await startHttpMcpFixture()
  try {
    h.ctx.toolboxMcpRuntime.setGatewayMcps!([{
      name: 'juyuan_api',
      label: '聚源金融数据',
      endpoint: http.url,
      query: {},
      headers: {},
      source: 'skillhub',
      expiresAt: Date.now() + 60_000,
    }])

    const adapter = new MockAdapter([
      // Turn 1 (Skill-only selection): model calls use_mcp for local, then calls mcp__local__ping
      toolCallResponse('skill-only-use-mcp', 'use_mcp', { id: 'local' }),
      toolCallResponse('skill-only-ping', 'mcp__local__ping', {}),
      textResponse('仅选技能时也能按需调用 MCP。'),
      // Turn 2 (/connectors pre-selects juyuan_api): model calls use_mcp on juyuan_api (idempotent) + local (additive)
      toolCallResponse('pre-idempotent', 'use_mcp', { id: 'juyuan_api' }),
      toolCallResponse('pre-additive', 'use_mcp', { id: 'local' }),
      toolCallResponse('pre-call-gw', 'mcp__juyuan_api__ping', {}),
      toolCallResponse('pre-call-local', 'mcp__local__ping', {}),
      textResponse('预选与按需叠加共存成功。'),
    ])
    adapter.listModels = async provider => [{ provider, id: 'mock', name: 'Mock' }]
    h.ctx.llm.registerAdapter(['coexist-mcp'], adapter)
    await h.ctx.sessionController.selectModel({ sessionId: h.agent.id, provider: 'coexist-mcp', model: 'mock' })

    // Turn 1: Select ONLY a skill via "/", NO MCP selected.
    const inv1 = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
    await h.ctx.toolboxTasks.submit({
      selection: { expectedRevision: inv1.revision, team: null, skillIds: inv1.skills.items.map(s => s.id), mcpIds: [] },
      message: {
        sessionId: h.agent.id,
        requestId: 'skill-only-req' as never,
        mode: 'queue',
        content: [{ type: 'text', text: '用技能并且调用 local MCP' }],
      },
    }, signal())
    await h.agent.whenIdle()

    const skillNotice = h.agent.session.snapshotEvents()
      .findLast(e => e.type === 'user/message' && e.data.source.kind === 'tpcowork-experts')
    expect(JSON.stringify(skillNotice)).toContain('本次消息的技能：')
    expect(JSON.stringify(skillNotice)).not.toContain('本次消息的 MCP：无')
    expect(adapter.requests[1]!.tools?.map(t => t.name)).toContain('mcp__local__ping')
    expect(JSON.stringify(adapter.requests[2]!.messages.filter(m => m.role === 'tool').at(-1))).toContain('pong')

    // Turn 2: Pre-select juyuan_api via /connectors, then additively use_mcp(local) in the same turn.
    const inv2 = await h.ctx.toolboxTasks.selection({ sessionId: h.agent.id })
    await h.ctx.toolboxTasks.submit({
      selection: { expectedRevision: inv2.revision, team: null, skillIds: [], mcpIds: ['juyuan_api'] },
      message: {
        sessionId: h.agent.id,
        requestId: 'pre-and-dyn-req' as never,
        mode: 'queue',
        content: [{ type: 'text', text: '#MCP[juyuan_api "聚源金融数据"] 同时用 local MCP' }],
      },
    }, signal())
    await h.agent.whenIdle()

    const preStep1 = adapter.requests[3]!
    expect(preStep1.tools?.map(t => t.name)).toContain('mcp__juyuan_api__ping')
    const preNotice = h.agent.session.snapshotEvents()
      .findLast(e => e.type === 'user/message' && e.data.source.kind === 'tpcowork-experts')
    expect(JSON.stringify(preNotice)).toContain('本次消息已预挂载的 MCP：juyuan_api')
    // Idempotent use_mcp(juyuan_api) returns already connected without error.
    expect(JSON.stringify(adapter.requests[4]!.messages.filter(m => m.role === 'tool').at(-1))).toContain('already connected')
    // After additive use_mcp(local), BOTH juyuan_api and local are available and called successfully.
    const bothStep = adapter.requests[5]!
    expect(bothStep.tools?.map(t => t.name)).toContain('mcp__juyuan_api__ping')
    expect(bothStep.tools?.map(t => t.name)).toContain('mcp__local__ping')
    expect(http.calls).toEqual(['ping'])
    expect(JSON.stringify(adapter.requests[7]!.messages.filter(m => m.role === 'tool').at(-1))).toContain('pong')

    await vi.waitFor(() => {
      expect(h.agent.ctx.tools.get('mcp__juyuan_api__ping', h.agent)).toBeUndefined()
      expect(h.agent.ctx.tools.get('mcp__local__ping', h.agent)).toBeUndefined()
    })
  } finally {
    await http.close()
  }
})
