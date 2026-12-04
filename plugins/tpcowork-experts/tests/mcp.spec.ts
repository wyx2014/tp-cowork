import { expect, it, vi } from 'vitest'
import { fixture } from './fixture.ts'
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
  vi.spyOn(runtime, 'openTask').mockImplementation(async (context, ctx, signal) => {
    const lease = await open(context, ctx, signal)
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
