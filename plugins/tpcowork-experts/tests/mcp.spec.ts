import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { fixture } from './fixture.ts'
import { selectionRecord } from '../src/schema.ts'
import { startHttpMcpFixture } from '../../../../deepseek-harness/packages/mcp/mcp-client/tests/http-fixture.ts'
import { GATEWAY_CONFIG_REVISION_BASE } from '../../tpcowork-toolbox/src/task-context.ts'
import type { ToolboxMcp } from '../../tpcowork-toolbox/src/host/mcp/index.ts'

it.each(['success', 'cancel', 'revoke'] as const)('native MCP scopes on the lead and children drain after %s', async outcome => {
  const h = await fixture({ mcp: true, hang: outcome !== 'success' })
  const service = h.ctx.get('toolboxMcp')! as ToolboxMcp
  const errors: unknown[] = []
  h.ctx.on('workflow/agent-end', (_, member) => { if (member.outcome !== 'completed') errors.push(member) })
  const opened: string[] = []
  const leases: Awaited<ReturnType<ToolboxMcp['openTask']>>[] = []
  const runtime = h.ctx.get('toolboxMcpRuntime')!
  const open = runtime.openTask.bind(runtime)
  vi.spyOn(runtime, 'openTask').mockImplementation(async (context, ctx, signal, options) => {
    const lease = await open(context, ctx, signal, options)
    opened.push(context.sessionId); leases.push(lease)
    return lease
  })
  await h.submit('asset-research-team')
  if (outcome === 'success') {
    const value = await h.wait()
    expect(value.status, JSON.stringify({ run: value.run, errors })).toBe('completed')
    // Structured research mounts MCP only on preflight (1) + 4 analysts (4) + review (1) = 6;
    // synthesis and initial Lead delivery skip MCP connections completely.
    expect(new Set(opened).size).toBe(6)
    expect(opened).not.toContain(h.agent.id)
    const synthesisReq = h.adapter.requests.find(req => JSON.stringify(req.messages).includes('【目标单一真源 Markdown 文件路径】'))
    expect(synthesisReq).toBeDefined()
    expect(synthesisReq?.tools?.some(t => t.name.startsWith('mcp__'))).toBe(false)
    expect(synthesisReq?.tools?.some(t => t.name === 'use_mcp')).toBe(false)
    expect(JSON.stringify(synthesisReq?.messages)).not.toContain('<available_mcps>')
    const leadReq = h.adapter.requests.find(req => JSON.stringify(req.messages).includes('团队研究状态：'))
    expect(leadReq).toBeDefined()
    expect(leadReq?.tools?.some(t => t.name.startsWith('mcp__'))).toBe(false)
    expect(leadReq?.tools?.some(t => t.name === 'todo_write')).toBe(true)
    const childReqs = h.adapter.requests.filter(req => !JSON.stringify(req.messages).includes('团队研究状态：'))
    expect(childReqs.length).toBeGreaterThanOrEqual(7)
    for (const req of childReqs) {
      expect(req.tools?.some(t => t.name === 'todo_write')).toBe(false)
    }
  } else {
    await vi.waitFor(() => expect(opened.length).toBeGreaterThanOrEqual(5), { timeout: 30000 })
    const { run } = await h.ctx.experts.snapshot({ sessionId: h.agent.id })
    if (outcome === 'revoke') await service.setEnabled({ id: 'local', enabled: false, expectedRevision: (await service.inventory()).revision })
    else await h.ctx.experts.cancel({ runId: run!.runId })
    const value = await h.wait()
    expect(value.status).toBe(outcome === 'revoke' ? 'failed' : 'cancelled')
    if (outcome === 'revoke') expect(value.run!.code).toBe('mcp_revoked')
    expect(h.ctx.agents.list().map(agent => agent.id)).toEqual([h.agent.id])
  }
  await vi.waitFor(() => expect(leases.every(lease => lease.signal.aborted)).toBe(true), { timeout: 30000 })
  expect(h.agent.ctx.tools.get('mcp__local__ping', h.agent)).toBeUndefined()
})

it('a changed pinned MCP configuration rejects later submissions and explicit rerun', async () => {
  const h = await fixture({ mcp: true })
  await h.submit('asset-research-team'); await h.wait()
  const service = h.ctx.get('toolboxMcp')! as ToolboxMcp
  const definition = await service.definition({ id: 'local' })
  await service.update({ id: 'local', definition: { ...definition, label: 'Changed' }, expectedRevision: (await service.inventory()).revision })
  await expect(h.submit('asset-research-team', { requestId: 'changed-config' as never })).rejects.toThrow('prompt rejected')
  await expect(h.ctx.experts.rerun({ sessionId: h.agent.id }, new AbortController().signal)).rejects.toThrow('pinned-mcp-changed')
})

it('keeps fixed gateway-MCP expert team sessions usable across restart for both deterministic and legacy pins, and rejects real endpoint changes', async () => {
  const http1 = await startHttpMcpFixture()
  const http2 = await startHttpMcpFixture()
  const root = await mkdtemp(join(tmpdir(), 'experts-gateway-restart-'))
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
  try {
    // Session 1: submit a fixed expert team bound to a deterministic gateway MCP.
    const h1 = await fixture({ mcp: true, root })
    const now = Date.now()
    const conn1 = { name: 'juyuan_api', label: '聚源金融数据', endpoint: http1.url, query: { token: 'tok-1' }, headers: {}, expiresAt: now + 60_000 }
    h1.ctx.toolboxMcpRuntime.setGatewayMcps!([conn1])
    const inv1 = await h1.ctx.toolboxTasks.selection({ sessionId: h1.agent.id })
    const team = inv1.teams.items.find(item => item.id === 'asset-research-team')!
    const gwItem1 = inv1.mcp.items.find(item => item.id === 'juyuan_api')!
    expect(gwItem1.configRevision).toBeGreaterThanOrEqual(GATEWAY_CONFIG_REVISION_BASE)
    const admitted = await h1.ctx.toolboxTasks.submit({
      message: { sessionId: h1.agent.id, requestId: 'gw-team-1' as never, mode: 'queue', content: [{ type: 'text', text: '研究测试公司材料。' }], clientTimeZone: 'Asia/Shanghai' },
      selection: { expectedRevision: inv1.revision, team: { id: team.id, version: team.version, workflowId: team.workflowId }, skillIds: [], mcpIds: ['juyuan_api'] },
    }, new AbortController().signal)
    expect(admitted.context.mcp).toEqual([{ id: 'juyuan_api', configRevision: gwItem1.configRevision }])
    expect((await h1.wait()).status).toBe('completed')
    await h1.ctx.fiber.dispose()

    // Restart Host on the same persisted session root with reordered gateway list & extended expiresAt.
    const h2 = await fixture({ mcp: true, root })
    h2.ctx.toolboxMcpRuntime.setGatewayMcps!([
      { name: 'other_mcp', label: '其他', endpoint: http2.url, query: {}, headers: {}, expiresAt: now + 180_000 },
      { ...conn1, query: { token: 'tok-2' }, expiresAt: now + 180_000 },
    ])
    const inv2 = await h2.ctx.toolboxTasks.selection({ sessionId: h2.agent.id })
    expect(inv2.mcp.items.find(item => item.id === 'juyuan_api')!.configRevision).toBe(gwItem1.configRevision)
    // Follow-up submit and explicit rerun both succeed across restart.
    await h2.ctx.toolboxTasks.submit({
      message: { sessionId: h2.agent.id, requestId: 'gw-team-followup' as never, mode: 'queue', content: [{ type: 'text', text: '继续补充分析。' }], clientTimeZone: 'Asia/Shanghai' },
      selection: { expectedRevision: inv2.revision, team: { id: team.id, version: team.version, workflowId: team.workflowId }, skillIds: [], mcpIds: ['juyuan_api'] },
    }, new AbortController().signal)
    expect((await h2.wait()).status).toBe('completed')
    await h2.ctx.experts.rerun({ sessionId: h2.agent.id }, new AbortController().signal)
    expect((await h2.wait()).status).toBe('completed')

    // Genuine endpoint change must still reject follow-up submit and rerun.
    h2.ctx.toolboxMcpRuntime.setGatewayMcps!([{ ...conn1, endpoint: http2.url, expiresAt: now + 180_000 }])
    const invChanged = await h2.ctx.toolboxTasks.selection({ sessionId: h2.agent.id })
    await expect(h2.ctx.toolboxTasks.submit({
      message: { sessionId: h2.agent.id, requestId: 'gw-team-changed' as never, mode: 'queue', content: [{ type: 'text', text: '端点变更后继续。' }], clientTimeZone: 'Asia/Shanghai' },
      selection: { expectedRevision: invChanged.revision, team: { id: team.id, version: team.version, workflowId: team.workflowId }, skillIds: [], mcpIds: ['juyuan_api'] },
    }, new AbortController().signal)).rejects.toMatchObject({ message: 'prompt rejected', details: { reason: expect.stringContaining('toolbox/pinned-mcp-changed') } })
    await expect(h2.ctx.experts.rerun({ sessionId: h2.agent.id }, new AbortController().signal)).rejects.toThrow('pinned-mcp-changed')

    // Pre-upgrade legacy fixed team session persisted with small-integer configRevision=2 also passes after restart.
    const legacyRoot = await mkdtemp(join(tmpdir(), 'experts-gateway-legacy-'))
    onTestFinished(async () => { await rm(legacyRoot, { recursive: true, force: true }) })
    const hLegacy1 = await fixture({ mcp: true, root: legacyRoot })
    hLegacy1.ctx.toolboxMcpRuntime.setGatewayMcps!([conn1])
    const invLegacy1 = await hLegacy1.ctx.toolboxTasks.selection({ sessionId: hLegacy1.agent.id })
    const teamLegacy = invLegacy1.teams.items.find(item => item.id === 'asset-research-team')!
    // Run one completed session then append a historical small-integer pin (simulating pre-upgrade persisted session).
    appendPluginRecord(hLegacy1.agent.session, selectionRecord, {
      version: 1,
      requestId: 'legacy-req-1',
      context: {
        schemaVersion: 1,
        taskId: hLegacy1.agent.id,
        sessionId: hLegacy1.agent.id,
        submittedAt: 1,
        catalogRevision: 1,
        team: { id: teamLegacy.id, version: teamLegacy.version, workflowId: teamLegacy.workflowId },
        skills: [],
        mcp: [{ id: 'juyuan_api', configRevision: 2 }],
      },
    })
    await hLegacy1.ctx.sessions.flush(hLegacy1.agent.session)
    await hLegacy1.ctx.fiber.dispose()

    const hLegacy2 = await fixture({ mcp: true, root: legacyRoot })
    hLegacy2.ctx.toolboxMcpRuntime.setGatewayMcps!([conn1])
    const invLegacy2 = await hLegacy2.ctx.toolboxTasks.selection({ sessionId: hLegacy2.agent.id })
    const legacyAccepted = await hLegacy2.ctx.toolboxTasks.submit({
      message: { sessionId: hLegacy2.agent.id, requestId: 'legacy-req-1' as never, mode: 'queue', content: [{ type: 'text', text: '旧会话升级后继续研究。' }], clientTimeZone: 'Asia/Shanghai' },
      selection: { expectedRevision: invLegacy2.revision, team: { id: teamLegacy.id, version: teamLegacy.version, workflowId: teamLegacy.workflowId }, skillIds: [], mcpIds: ['juyuan_api'] },
    }, new AbortController().signal)
    expect(legacyAccepted.context.mcp).toEqual([{ id: 'juyuan_api', configRevision: 2 }])
    expect((await hLegacy2.wait()).status).toBe('completed')
    const legacyFollowup = await hLegacy2.ctx.toolboxTasks.submit({
      message: { sessionId: hLegacy2.agent.id, requestId: 'legacy-followup-2' as never, mode: 'queue', content: [{ type: 'text', text: '旧会话追问。' }], clientTimeZone: 'Asia/Shanghai' },
      selection: { expectedRevision: invLegacy2.revision, team: { id: teamLegacy.id, version: teamLegacy.version, workflowId: teamLegacy.workflowId }, skillIds: [], mcpIds: ['juyuan_api'] },
    }, new AbortController().signal)
    expect(legacyFollowup.context.mcp).toEqual([{ id: 'juyuan_api', configRevision: 2 }])
    expect((await hLegacy2.wait()).status).toBe('completed')
    await hLegacy2.ctx.experts.rerun({ sessionId: hLegacy2.agent.id }, new AbortController().signal)
    expect((await hLegacy2.wait()).status).toBe('completed')
  } finally {
    await http1.close()
    await http2.close()
  }
})

it('isolates broken MCPs during expert team runs (partial failure, all-failed degradation, and mid-run single-server error)', async () => {
  const healthyA = await startHttpMcpFixture()
  const healthyB = await startHttpMcpFixture()
  const brokenServer = createServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Unauthorized')
  })
  await new Promise<void>(resolve => brokenServer.listen(0, '127.0.0.1', resolve))
  const brokenUrl = `http://127.0.0.1:${(brokenServer.address() as { port: number }).port}/mcp`
  try {
    // 1. 1 broken MCP + 1 healthy MCP -> healthy mounts & works, broken skipped cleanly, run succeeds with status notice.
    const h1 = await fixture({ mcp: true })
    const now = Date.now()
    h1.ctx.toolboxMcpRuntime.setGatewayMcps!([
      { name: 'fin_healthy', label: '健康金融源', endpoint: healthyA.url, query: {}, headers: {}, roles: ['finance_suite'], expiresAt: now + 60_000 },
      { name: 'fin_dead', label: '失效金融源', endpoint: brokenUrl, query: {}, headers: {}, roles: ['finance_suite'], expiresAt: now + 60_000 },
    ])
    const inv1 = await h1.ctx.toolboxTasks.selection({ sessionId: h1.agent.id })
    const team1 = inv1.teams.items.find(item => item.id === 'asset-research-team')!
    await h1.ctx.toolboxTasks.submit({
      message: { sessionId: h1.agent.id, requestId: 'partial-mcp-1' as never, mode: 'queue', content: [{ type: 'text', text: '研究测试公司材料。' }], clientTimeZone: 'Asia/Shanghai' },
      selection: { expectedRevision: inv1.revision, team: { id: team1.id, version: team1.version, workflowId: team1.workflowId }, skillIds: [], mcpIds: ['fin_dead', 'fin_healthy'] },
    }, new AbortController().signal)
    const res1 = await h1.wait()
    expect(res1.status, JSON.stringify(res1.run)).toBe('completed')
    const preflightReq1 = h1.adapter.requests.find(req => JSON.stringify(req.messages).includes('阶段任务：研究前置定级（Preflight）'))
    expect(preflightReq1).toBeDefined()
    expect(preflightReq1?.tools?.some(t => t.name === 'mcp__fin_healthy__ping')).toBe(true)
    expect(preflightReq1?.tools?.some(t => t.name.startsWith('mcp__fin_dead__'))).toBe(false)
    const preflightText1 = JSON.stringify(preflightReq1?.messages)
    expect(preflightText1).toContain('【金融 MCP 挂载状态说明】')
    expect(preflightText1).toContain('健康金融源 (fin_healthy)')
    expect(preflightText1).toContain('失效金融源 (fin_dead)')

    // 2. All pinned MCPs fail -> run degrades gracefully without throwing toolbox/mcp-task-unavailable or experts/mcp_revoked.
    const h2 = await fixture({ mcp: true })
    h2.ctx.toolboxMcpRuntime.setGatewayMcps!([
      { name: 'fin_dead_only', label: '失效金融源', endpoint: brokenUrl, query: {}, headers: {}, roles: ['finance_suite'], expiresAt: now + 60_000 },
    ])
    const inv2 = await h2.ctx.toolboxTasks.selection({ sessionId: h2.agent.id })
    const team2 = inv2.teams.items.find(item => item.id === 'asset-research-team')!
    await h2.ctx.toolboxTasks.submit({
      message: { sessionId: h2.agent.id, requestId: 'all-fail-mcp-1' as never, mode: 'queue', content: [{ type: 'text', text: '研究测试公司材料。' }], clientTimeZone: 'Asia/Shanghai' },
      selection: { expectedRevision: inv2.revision, team: { id: team2.id, version: team2.version, workflowId: team2.workflowId }, skillIds: [], mcpIds: ['fin_dead_only'] },
    }, new AbortController().signal)
    const res2 = await h2.wait()
    expect(res2.status, JSON.stringify(res2.run)).toBe('completed')
    const preflightReq2 = h2.adapter.requests.find(req => JSON.stringify(req.messages).includes('阶段任务：研究前置定级（Preflight）'))
    expect(JSON.stringify(preflightReq2?.messages)).toContain('本次已选金融数据 MCP 均连接失败')
    expect(JSON.stringify(preflightReq2?.messages)).toContain('失效金融源 (fin_dead_only)')

    // 3. Mid-run error on 1 of 2 mounted MCPs -> does NOT revoke/kill the expert team run.
    const h3 = await fixture({ mcp: true })
    h3.ctx.toolboxMcpRuntime.setGatewayMcps!([
      { name: 'fin_a', label: '金融源 A', endpoint: healthyA.url, query: {}, headers: {}, roles: ['finance_suite'], expiresAt: now + 60_000 },
      { name: 'fin_b', label: '金融源 B', endpoint: healthyB.url, query: {}, headers: {}, roles: ['finance_suite'], expiresAt: now + 60_000 },
    ])
    let emittedMidRunError = false
    h3.ctx.on('workflow/agent-start', () => {
      if (!emittedMidRunError) {
        emittedMidRunError = true
        h3.ctx.emit('mcp/connection-status', { serverName: 'fin_a', state: 'error', generation: 2, toolCount: 0, observedAt: Date.now() })
      }
    })
    const inv3 = await h3.ctx.toolboxTasks.selection({ sessionId: h3.agent.id })
    const team3 = inv3.teams.items.find(item => item.id === 'asset-research-team')!
    await h3.ctx.toolboxTasks.submit({
      message: { sessionId: h3.agent.id, requestId: 'midrun-err-mcp-1' as never, mode: 'queue', content: [{ type: 'text', text: '研究测试公司材料。' }], clientTimeZone: 'Asia/Shanghai' },
      selection: { expectedRevision: inv3.revision, team: { id: team3.id, version: team3.version, workflowId: team3.workflowId }, skillIds: [], mcpIds: ['fin_a', 'fin_b'] },
    }, new AbortController().signal)
    const res3 = await h3.wait()
    expect(emittedMidRunError).toBe(true)
    expect(res3.status, JSON.stringify(res3.run)).toBe('completed')
    expect(res3.run!.code).toBeUndefined()
  } finally {
    brokenServer.closeAllConnections()
    await new Promise<void>(resolve => brokenServer.close(() => resolve()))
    await healthyA.close()
    await healthyB.close()
  }
})
