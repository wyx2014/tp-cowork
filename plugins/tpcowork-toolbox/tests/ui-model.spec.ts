import { describe, expect, it, vi } from 'vitest'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import { ToolboxModel, matchingReadyTeamMcps, needsToolboxAdmission, selectionIssues } from '../src/client/model.ts'
import { GATEWAY_CONFIG_REVISION_BASE, pinTaskContext } from '../src/task-context.ts'
import { catalog } from './ui-fixture.ts'
import { visibleMcp } from '../src/client/visibility.ts'
import { mcpForm, parseMcp } from '../src/ui/mcp-form.ts'
import type { FirstSubmissionRequest } from '../src/contracts/index.ts'

const ok = <T>(value: T) => ({ ok: true as const, value })
const description = { contractVersion: 1 as const, initialization: { state: 'ready' as const, issues: [] }, modules: { skills: true, mcp: true, apiTools: true, teams: true, installer: true, tpcoworkhub: true }, defaultMcpIds: [] }
function bench() {
  const current = catalog()
  const remote = {
    toolbox: { describe: vi.fn(async () => ok(description)), retryInitialization: vi.fn(async () => ok(description)) },
    toolboxSkills: { inventory: vi.fn(async () => ok(current.skills)), setEnabled: vi.fn(async () => ok(current.skills)) },
    toolboxMcp: { inventory: vi.fn(async () => ok(current.mcp)) },
    toolboxTeams: { inventory: vi.fn(async () => ok(current.teams)) },
    toolboxTasks: {
      selection: vi.fn(async () => ok(current)), context: vi.fn(async () => ok(null)),
      submit: vi.fn(async ({ message, selection }: FirstSubmissionRequest) => ok({ accepted: true as const, context: pinTaskContext({ sessionId: message.sessionId, taskId: selection.team ? message.sessionId : `message:${message.requestId}`, submittedAt: 1 }, selection, current) })),
    },
  }
  const model = new ToolboxModel(remote as ConstructorParameters<typeof ToolboxModel>[0])
  return { current, remote, model }
}
const message = { sessionId: 's1', requestId: 'request-1', mode: 'steer', clientTimeZone: 'Asia/Shanghai', content: [{ type: 'text', text: '/office-docx prepare a report' }, { type: 'file', receiptId: 'receipt-1' }] } as SessionPromptRequest

describe('toolbox draft and authoritative admission', () => {
  it('keeps a cold-start draft until task endpoints are available and restores it on the module notification', async () => {
    const { model, remote, current } = bench()
    remote.toolbox.describe.mockResolvedValue(ok({ ...description, modules: { ...description.modules, teams: false } }))
    model.prepareTeam('s1', current.teams.items[0]!)
    await model.loadChoice('s1')
    await model.refresh()
    expect(remote.toolboxTasks.selection).not.toHaveBeenCalled()
    expect(remote.toolboxTasks.context).not.toHaveBeenCalled()
    expect(model.state.getSnapshot().choices.s1).toMatchObject({ unavailable: true,
      draft: { team: { id: current.teams.items[0]!.id } } })
    remote.toolbox.describe.mockResolvedValue(ok(description))
    await model.refresh('modules')
    expect(remote.toolboxTasks.selection).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1' })
    expect(remote.toolboxTasks.context).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', taskId: 's1' })
    expect(model.state.getSnapshot().choices.s1).toMatchObject({ unavailable: false,
      draft: { team: { id: current.teams.items[0]!.id } }, catalog: current })
  })

  it('refreshes only the changed catalog and selected drafts without reloading unrelated panels or empty drafts', async () => {
    const { model, remote } = bench()
    await model.refresh(); await model.loadChoice('selected'); await model.loadChoice('blank')
    model.choose('selected', { skillIds: ['bundled:office-docx'] })
    for (const service of [remote.toolbox.describe, remote.toolboxSkills.inventory, remote.toolboxMcp.inventory, remote.toolboxTeams.inventory, remote.toolboxTasks.selection]) service.mockClear()
    await model.refresh('skills')
    expect(remote.toolboxSkills.inventory).toHaveBeenCalledOnce()
    expect(remote.toolboxTasks.selection).toHaveBeenCalledExactlyOnceWith({ sessionId: 'selected' })
    expect(remote.toolbox.describe).not.toHaveBeenCalled()
    expect(remote.toolboxMcp.inventory).not.toHaveBeenCalled()
    expect(remote.toolboxTeams.inventory).not.toHaveBeenCalled()
    expect(model.state.getSnapshot().mcp.loading).toBe(false)
  })
  it('applies the toggle response immediately and prevents an earlier inventory from restoring the old state', async () => {
    const { model, remote, current } = bench()
    await model.refresh()
    let finish!: (value: ReturnType<typeof ok<typeof current.skills>>) => void
    remote.toolboxSkills.inventory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = model.refresh('skills')
    const disabled = structuredClone(current.skills)
    disabled.revision++
    disabled.items[0]!.enabled = false
    remote.toolboxSkills.setEnabled.mockResolvedValueOnce(ok(disabled))
    await model.setSkillEnabled({ id: disabled.items[0]!.id, expectedRevision: current.skills.revision, enabled: false })
    expect(model.state.getSnapshot().skills).toMatchObject({ value: disabled, loading: false, failed: false })
    finish(ok(current.skills)); await pending
    expect(model.state.getSnapshot().skills.value).toEqual(disabled)
    expect(remote.toolboxSkills.inventory).toHaveBeenCalledTimes(2)
    expect(remote.toolbox.describe).toHaveBeenCalledOnce()
    expect(remote.toolboxMcp.inventory).toHaveBeenCalledOnce()
  })
  it('ignores catalog and choice replies from requests made before a connection interruption', async () => {
    const { model, remote, current } = bench()
    await model.refresh(); await model.loadChoice('s1')
    let finishInventory!: (value: ReturnType<typeof ok<typeof current.skills>>) => void
    let finishChoice!: (value: ReturnType<typeof ok<typeof current>>) => void
    remote.toolboxSkills.inventory.mockImplementationOnce(() => new Promise(resolve => { finishInventory = resolve }))
    remote.toolboxTasks.selection.mockImplementationOnce(() => new Promise(resolve => { finishChoice = resolve }))
    const pending = model.refresh()
    await vi.waitFor(() => { expect(finishInventory).toBeDefined(); expect(finishChoice).toBeDefined() })
    model.interrupted()
    finishInventory(ok(current.skills)); finishChoice(ok(current))
    await pending
    expect(model.state.getSnapshot()).toMatchObject({ connection: 'interrupted', skills: { loading: false, failed: true }, choices: { s1: { unavailable: true } } })
    model.live(); await model.refresh()
    expect(model.state.getSnapshot()).toMatchObject({ connection: 'live', skills: { failed: false }, choices: { s1: { unavailable: false } } })
  })
  it('preselects ready matching financial MCP connectors (including _newapi aliases) and skips unready/invisible ones', async () => {
    const { current, model } = bench()
    await model.refresh()
    const base = current.mcp.items[0]!
    const items = [
      { ...base, id: 'juyuan_api_newapi', label: '聚源 API 网关', enabled: true, installed: true, readiness: { state: 'ready' as const, reasons: [] } },
      { ...base, id: 'caihui_mcp', label: '财汇 MCP', enabled: true, installed: true, readiness: { state: 'blocked' as const, reasons: [{ code: 'missing_credentials', message: 'missing' }] } },
      { ...base, id: 'juyuan', label: '聚源（已停用）', enabled: false, installed: true, readiness: { state: 'ready' as const, reasons: [] } },
      { ...base, id: 'other_mcp', label: '其他连接器', enabled: true, installed: true, readiness: { state: 'ready' as const, reasons: [] } },
    ]
    const team = { ...current.teams.items[0]!, optionalMcpIds: ['juyuan_api', 'juyuan', 'caihui_mcp'] }
    expect(matchingReadyTeamMcps(team, items).map(item => item.id)).toEqual(['juyuan_api_newapi'])
    model.state.update(s => { s.mcp.value = { ...current.mcp, items } })
    model.prepareTeam('s-auto', team)
    expect(model.state.getSnapshot().choices['s-auto']!.draft.mcpIds).toEqual(['juyuan_api_newapi'])
  })
  it('preselects real gateway Juyuan and core stock iFinD MCPs while skipping non-equity MCPs and blocked entries', async () => {
    const { current, model } = bench()
    await model.refresh()
    const base = current.mcp.items[0]!
    const ready = (id: string, label: string, state: 'ready' | 'checking' = 'ready') => ({
      ...base, id, label, enabled: true, installed: true, managed: true, origin: 'bundled' as const,
      readiness: { state, reasons: [] },
    })
    const items = [
      ready('juyuan-ds-mcp', '聚源金融数据', 'ready'),
      ready('ifind-ds-stock-mcp', '同花顺 iFinD A股', 'checking'),
      ready('ifind-ds-global-stock-mcp', '同花顺 iFinD 全球股', 'ready'),
      ready('ifind-ds-mcp', '同花顺 iFinD 基础', 'ready'),
      ready('ifind-ds-news-mcp', '同花顺 iFinD 资讯', 'ready'),
      ready('ifind-ds-edb-mcp', '同花顺宏观 EDB', 'ready'),
      ready('ifind-ds-index-mcp', '同花顺指数', 'ready'),
      ready('ifind-ds-bond-mcp', '同花顺债券', 'ready'),
      ready('ifind-ds-fund-mcp', '同花顺基金', 'ready'),
      ready('ifind-kuaicha-enterprise-mcp', '同花顺企查查', 'ready'),
      ready('ifind-hexin-law-mcp', '同花顺法规', 'ready'),
      ready('ifind-watchlist-mcp', '同花顺自选', 'ready'),
      ready('ifind-ds-futures-mcp', '同花顺期货', 'ready'),
      ready('ifind-help-mcp', '同花顺帮助', 'ready'),
      ready('caihui-ds-mcp', '财汇网关', 'ready'),
      { ...ready('ifind-ds-stock-mcp_blocked', '被阻断', 'checking'), id: 'juyuan-blocked', readiness: { state: 'checking' as const, reasons: [{ code: 'missing_credentials', message: 'missing' }] } },
    ]
    const team = {
      ...current.teams.items[0]!,
      optionalMcpIds: [
        'juyuan-ds-mcp', 'juyuan_api', 'juyuan', 'caihui_mcp', 'caihui',
        'ifind-ds-stock-mcp', 'ifind-ds-global-stock-mcp', 'ifind-ds-mcp', 'ifind-ds-news-mcp',
      ],
    }
    expect(matchingReadyTeamMcps(team, items).map(item => item.id)).toEqual([
      'juyuan-ds-mcp',
      'ifind-ds-stock-mcp',
      'ifind-ds-global-stock-mcp',
      'ifind-ds-mcp',
      'ifind-ds-news-mcp',
      'caihui-ds-mcp',
    ])
    model.state.update(s => { s.mcp.value = { ...current.mcp, items } })
    model.prepareTeam('s-gateway', team)
    expect(model.state.getSnapshot().choices['s-gateway']!.draft.mcpIds).toEqual([
      'juyuan-ds-mcp',
      'ifind-ds-stock-mcp',
      'ifind-ds-global-stock-mcp',
      'ifind-ds-mcp',
      'ifind-ds-news-mcp',
      'caihui-ds-mcp',
    ])
  })
  it('prepares a team without executing it, retains native request fields and fixes accepted choices', async () => {
    const { current, remote, model } = bench()
    model.prepareTeam('s1', current.teams.items[0]!)
    expect(remote.toolboxTasks.submit).not.toHaveBeenCalled()
    await model.loadChoice('s1')
    model.choose('s1', { skillIds: [current.skills.items[0]!.id], mcpIds: ['juyuan'] })
    expect(selectionIssues(model.state.getSnapshot().choices.s1!)).toEqual([])
    const signal = new AbortController().signal
    await model.submit(message, signal)
    expect(remote.toolboxTasks.submit).toHaveBeenCalledWith({ message, selection: expect.objectContaining({ expectedRevision: 8, mcpIds: ['juyuan'] }) }, signal)
    const pinned = model.state.getSnapshot().choices.s1!
    expect(pinned.phase).toBe('fixed')
    model.choose('s1', { team: null, mcpIds: [] })
    expect(model.state.getSnapshot().choices.s1!.draft).toEqual(pinned.draft)
    await model.loadChoice('s2')
    expect(model.state.getSnapshot().choices.s2!.draft.mcpIds).toEqual([])
  })
  it('does not silently upgrade a stale choice or erase it when an item disappears', async () => {
    const { model, remote } = bench()
    await model.loadChoice('s1'); model.choose('s1', { mcpIds: ['juyuan'] })
    const updated = catalog(); updated.revision = 9; updated.mcp.items = []
    remote.toolboxTasks.selection.mockResolvedValueOnce(ok(updated))
    await model.loadChoice('s1')
    expect(model.state.getSnapshot().choices.s1!.draft.expectedRevision).toBe(8)
    expect(selectionIssues(model.state.getSnapshot().choices.s1!)).toEqual(['stale', 'juyuan'])
  })

  it('restores unchanged selected capabilities after a Host restart and admits the next message with the current revision', async () => {
    const { model, remote, current } = bench()
    const context = pinTaskContext({ sessionId: 's1', taskId: 'message:old', submittedAt: 1 }, { expectedRevision: current.revision, team: null, skillIds: [current.skills.items[0]!.id], mcpIds: ['juyuan'] }, current)
    remote.toolboxTasks.context.mockResolvedValue(ok(context) as never)
    current.revision += 100
    await model.loadChoice('s1')
    const choice = model.state.getSnapshot().choices.s1!
    expect(choice.draft).toMatchObject({ expectedRevision: current.revision, skillIds: [current.skills.items[0]!.id], mcpIds: ['juyuan'] })
    expect(selectionIssues(choice)).toEqual([])
    expect(choice.context).toEqual(context)
    expect(context.catalogRevision).toBe(8)
    await model.submit(message, new AbortController().signal)
    expect(remote.toolboxTasks.submit).toHaveBeenCalledWith(expect.objectContaining({ selection: expect.objectContaining({ expectedRevision: current.revision }) }), expect.any(AbortSignal))
    expect(model.state.getSnapshot().choices.s1!.context).toMatchObject({ taskId: 'message:request-1', catalogRevision: current.revision, skills: context.skills, mcp: context.mcp })
    expect(context.catalogRevision).toBe(8)
  })

  it('keeps a selected draft usable across unrelated catalog changes and temporary incomplete reads', async () => {
    const { model, remote, current } = bench()
    await model.loadChoice('s1')
    model.choose('s1', { skillIds: [current.skills.items[0]!.id], mcpIds: ['juyuan'] })
    const updated = catalog(); updated.revision = 9
    updated.skills.items.push({ ...updated.skills.items[0]!, id: 'unrelated', name: 'other-skill', enabled: false })
    remote.toolboxTasks.selection.mockResolvedValue(ok(updated))
    await model.refresh('skills')
    expect(model.state.getSnapshot().choices.s1!.draft.expectedRevision).toBe(9)
    expect(selectionIssues(model.state.getSnapshot().choices.s1!)).toEqual([])
    const partial = structuredClone(updated); partial.revision = 10; partial.skills.complete = false
    remote.toolboxTasks.selection.mockResolvedValueOnce(ok(partial))
    await model.loadChoice('s1')
    expect(selectionIssues(model.state.getSnapshot().choices.s1!)).toContain('incomplete')
    const recovered = structuredClone(updated); recovered.revision = 11
    remote.toolboxTasks.selection.mockResolvedValueOnce(ok(recovered))
    await model.loadChoice('s1')
    expect(model.state.getSnapshot().choices.s1!.draft).toMatchObject({ expectedRevision: 11, skillIds: [current.skills.items[0]!.id], mcpIds: ['juyuan'] })
    expect(selectionIssues(model.state.getSnapshot().choices.s1!)).toEqual([])
  })

  it.each(['skill content', 'skill version', 'connector config', 'disabled skill', 'missing skill', 'unready skill'] as const)('requires review of %s changes, including after restoring a session', async change => {
    for (const restored of [false, true]) {
      const { model, remote, current } = bench()
      const draft = { expectedRevision: current.revision, team: null, skillIds: [current.skills.items[0]!.id], mcpIds: ['juyuan'] }
      if (restored) {
        remote.toolboxTasks.context.mockResolvedValue(ok(pinTaskContext({ sessionId: 's1', taskId: 'message:old', submittedAt: 1 }, draft, current)) as never)
      } else {
        await model.loadChoice('s1')
        model.choose('s1', draft)
      }
      const updated = catalog(); updated.revision = 9
      if (change === 'skill content') updated.skills.items[0]!.fingerprint += '-changed'
      if (change === 'skill version') updated.skills.items[0]!.version += '-changed'
      if (change === 'connector config') updated.mcp.items[0]!.configRevision++
      if (change === 'disabled skill') updated.skills.items[0]!.enabled = false
      if (change === 'missing skill') updated.skills.items = []
      if (change === 'unready skill') updated.skills.items[0]!.readiness.state = 'error'
      remote.toolboxTasks.selection.mockResolvedValue(ok(updated))
      await model.loadChoice('s1')
      await model.loadChoice('s1')
      // Native editor restoration may report the same references after the catalog arrives.
      model.choose('s1', { ...draft, skillIds: [...draft.skillIds], mcpIds: [...draft.mcpIds] })
      expect(model.state.getSnapshot().choices.s1!.draft.expectedRevision).toBe(8)
      expect(selectionIssues(model.state.getSnapshot().choices.s1!)).toContain('stale')
      await model.loadChoice('s1', true)
      const issues = selectionIssues(model.state.getSnapshot().choices.s1!)
      if (['disabled skill', 'missing skill', 'unready skill'].includes(change)) expect(issues).toContain(draft.skillIds[0])
      else expect(issues).toEqual([])
    }
  })

  it('retains a newer catalog when an admitted selection reply arrives after an unrelated refresh', async () => {
    const { model, remote, current } = bench()
    await model.loadChoice('s1')
    model.choose('s1', { skillIds: [current.skills.items[0]!.id] })
    const context = pinTaskContext({ sessionId: 's1', taskId: 'message:request-1', submittedAt: 1 }, model.state.getSnapshot().choices.s1!.draft, current)
    let finish!: (value: ReturnType<typeof ok<{ accepted: true; context: typeof context }>>) => void
    remote.toolboxTasks.submit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const sending = model.submit(message, new AbortController().signal)
    const updated = catalog(); updated.revision = 9
    remote.toolboxTasks.selection.mockResolvedValueOnce(ok(updated))
    await model.loadChoice('s1')
    finish(ok({ accepted: true, context }))
    await sending
    const choice = model.state.getSnapshot().choices.s1!
    expect(choice.context?.catalogRevision).toBe(8)
    expect(choice.draft.expectedRevision).toBe(9)
    expect(selectionIssues(choice)).toEqual([])
  })

  it('restores an empty historical selection against the current catalog and lets ordinary chat use native admission', async () => {
    const { model, remote, current } = bench()
    const context = pinTaskContext({ sessionId: 's1', taskId: 'message:old', submittedAt: 1 }, { expectedRevision: current.revision, team: null, skillIds: [], mcpIds: [] }, current)
    remote.toolboxTasks.context.mockResolvedValue(ok(context) as never)
    current.revision += 100
    await model.loadChoice('s1')
    const choice = model.state.getSnapshot().choices.s1!
    expect(choice.context?.catalogRevision).toBe(8)
    expect(choice.draft.expectedRevision).toBe(current.revision)
    expect(selectionIssues(choice)).toEqual([])
    expect(needsToolboxAdmission(choice)).toBe(false)
    model.interrupted()
    expect(needsToolboxAdmission(model.state.getSnapshot().choices.s1)).toBe(false)
    expect(remote.toolboxTasks.submit).not.toHaveBeenCalled()
  })
  it('waits for a superseding choice read before returning the catalog to a popup', async () => {
    const { model, remote, current } = bench()
    await model.refresh()
    let first!: (value: ReturnType<typeof ok<typeof current>>) => void
    let latest!: (value: ReturnType<typeof ok<typeof current>>) => void
    remote.toolboxTasks.selection.mockImplementationOnce(() => new Promise(resolve => { first = resolve }))
    remote.toolboxTasks.selection.mockImplementationOnce(() => new Promise(resolve => { latest = resolve }))
    let settled = false
    const opening = model.loadChoice('s1').then(() => { settled = true })
    const refresh = model.loadChoice('s1')
    first(ok(current))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    expect(model.state.getSnapshot().choices.s1?.catalog).toBeNull()
    const updated = catalog(); updated.revision = current.revision + 1
    latest(ok(updated))
    await Promise.all([opening, refresh])
    expect(settled).toBe(true)
    expect(model.state.getSnapshot().choices.s1?.catalog?.revision).toBe(updated.revision)
  })

  it('keeps an explicit catalog confirmation when a notification supersedes its request', async () => {
    const { model, remote, current } = bench()
    await model.loadChoice('s1')
    model.choose('s1', { mcpIds: ['juyuan'] })
    let finish!: (value: ReturnType<typeof ok<typeof current>>) => void
    remote.toolboxTasks.selection.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const confirming = model.loadChoice('s1', true)
    const updated = catalog(); updated.revision = 9
    remote.toolboxTasks.selection.mockResolvedValueOnce(ok(updated))
    await model.loadChoice('s1')
    finish(ok(current))
    await confirming
    expect(model.state.getSnapshot().choices.s1!.draft).toMatchObject({ expectedRevision: 9, mcpIds: ['juyuan'] })
    expect(selectionIssues(model.state.getSnapshot().choices.s1!)).toEqual([])
  })
  it('blocks edits during admission and unlocks a rejected draft without showing acceptance', async () => {
    const { model, remote } = bench()
    await model.loadChoice('s1'); model.choose('s1', { mcpIds: ['juyuan'] })
    let reject!: (error: Error) => void
    remote.toolboxTasks.submit.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const sending = model.submit(message, new AbortController().signal)
    model.choose('s1', { mcpIds: [] })
    expect(model.state.getSnapshot().choices.s1!.draft.mcpIds).toEqual(['juyuan'])
    reject(new Error('offline'))
    await expect(sending).rejects.toThrow('offline')
    expect(model.state.getSnapshot().choices.s1!.phase).toBe('draft')
    expect(model.state.getSnapshot().choices.s1!.context).toBeNull()
  })
  it('keeps a Host-restored context fixed when the original admission response is lost', async () => {
    const { model, remote, current } = bench()
    model.prepareTeam('s1', current.teams.items[0]!)
    await model.loadChoice('s1'); model.choose('s1', { mcpIds: ['juyuan'] })
    const context = pinTaskContext({ sessionId: 's1', taskId: 's1', submittedAt: 1 }, model.state.getSnapshot().choices.s1!.draft, current)
    let reject!: (error: Error) => void
    remote.toolboxTasks.submit.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const sending = model.submit(message, new AbortController().signal)
    remote.toolboxTasks.context.mockResolvedValueOnce(ok(context) as never)
    await model.loadChoice('s1')
    reject(new Error('response lost'))
    await expect(sending).rejects.toThrow('response lost')
    expect(model.state.getSnapshot().choices.s1!.phase).toBe('fixed')
    model.choose('s1', { mcpIds: [] })
    expect(model.state.getSnapshot().choices.s1!.draft.mcpIds).toEqual(['juyuan'])
  })
  it('keeps ordinary chat editable after sending and preserves the next draft across catalog refreshes', async () => {
    const { model, remote } = bench()
    await model.loadChoice('s1')
    model.choose('s1', { skillIds: ['bundled:office-docx'], mcpIds: ['juyuan'] })
    await model.submit(message, new AbortController().signal)
    const context = model.state.getSnapshot().choices.s1!.context!
    expect(model.state.getSnapshot().choices.s1!.phase).toBe('draft')
    expect(context.taskId).toBe('message:request-1')
    remote.toolboxTasks.context.mockResolvedValue(ok(context) as never)
    model.choose('s1', { skillIds: [], mcpIds: [] })
    await model.loadChoice('s1')
    expect(model.state.getSnapshot().choices.s1!.draft).toMatchObject({ skillIds: [], mcpIds: [] })
    expect(needsToolboxAdmission(model.state.getSnapshot().choices.s1)).toBe(true)
    await model.submit({ ...message, requestId: 'request-2' as never }, new AbortController().signal)
    expect(remote.toolboxTasks.submit).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ skillIds: [], mcpIds: [] }) }), expect.any(AbortSignal))
    expect(model.state.getSnapshot().choices.s1!.context).toMatchObject({ taskId: 'message:request-2', skills: [], mcp: [] })
    expect(needsToolboxAdmission(model.state.getSnapshot().choices.s1)).toBe(false)
    expect(context.skills).toHaveLength(1)
  })
  it('restores ordinary selections without fixing them and keeps admission locked during a background read', async () => {
    const { model, remote, current } = bench()
    const context = pinTaskContext({ sessionId: 's1', taskId: 'message:previous', submittedAt: 1 }, { expectedRevision: current.revision, team: null, skillIds: [], mcpIds: ['juyuan'] }, current)
    remote.toolboxTasks.context.mockResolvedValue(ok(context) as never)
    await model.loadChoice('s1')
    expect(model.state.getSnapshot().choices.s1!.phase).toBe('draft')
    model.choose('s1', { mcpIds: [] })
    let reject!: (error: Error) => void
    remote.toolboxTasks.submit.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const sending = model.submit(message, new AbortController().signal)
    await model.loadChoice('s1')
    expect(model.state.getSnapshot().choices.s1!.phase).toBe('submitting')
    reject(new Error('offline'))
    await expect(sending).rejects.toThrow('offline')
    expect(model.state.getSnapshot().choices.s1!).toMatchObject({ phase: 'draft', draft: { mcpIds: [] } })
  })
  it('upgrades legacy small-integer gateway MCP pins on restore and still flags subsequent genuine endpoint changes', async () => {
    const { model, remote, current } = bench()
    const managedRev1 = GATEWAY_CONFIG_REVISION_BASE + 0x12345
    const managedRev2 = GATEWAY_CONFIG_REVISION_BASE + 0x99999
    current.mcp.items = [{ ...current.mcp.items[0]!, id: 'juyuan-ds-mcp', label: '聚源金融数据', origin: 'bundled', managed: true, configRevision: managedRev1 }]
    // Historical persisted session context with pre-deterministic legacy configRevision=5
    const legacyContext = {
      schemaVersion: 1 as const,
      taskId: 'message:legacy',
      sessionId: 's1',
      submittedAt: 1,
      catalogRevision: 1,
      team: null,
      skills: [],
      mcp: [{ id: 'juyuan-ds-mcp', configRevision: 5 }],
    }
    remote.toolboxTasks.context.mockResolvedValue(ok(legacyContext) as never)
    current.revision = 50
    await model.loadChoice('s1')
    const restored = model.state.getSnapshot().choices.s1!
    expect(restored.draft).toMatchObject({ expectedRevision: 50, mcpIds: ['juyuan-ds-mcp'] })
    expect(selectionIssues(restored)).toEqual([])

    // After memory pin upgrade to managedRev1, a genuine endpoint change (managedRev2) must require confirmation.
    const changed = structuredClone(current)
    changed.revision = 51
    changed.mcp.items[0]!.configRevision = managedRev2
    remote.toolboxTasks.selection.mockResolvedValue(ok(changed))
    await model.loadChoice('s1')
    const afterEndpointChange = model.state.getSnapshot().choices.s1!
    expect(afterEndpointChange.draft.expectedRevision).toBe(50)
    expect(selectionIssues(afterEndpointChange)).toEqual(['stale'])
  })

  it('survives cold-start incomplete MCP catalogs without erasing context pins and refreshes fixed sessions', async () => {
    const { model, remote, current } = bench()
    const managedRev = GATEWAY_CONFIG_REVISION_BASE + 0xabcde
    const completeCatalog = structuredClone(current)
    completeCatalog.revision = 20
    completeCatalog.mcp.items = [{ ...current.mcp.items[0]!, id: 'juyuan-ds-mcp', label: '聚源金融数据', origin: 'bundled', managed: true, configRevision: managedRev }]
    const incompleteCatalog = structuredClone(current)
    incompleteCatalog.revision = 10
    incompleteCatalog.mcp.complete = false
    incompleteCatalog.mcp.items = []

    const ordinaryContext = {
      schemaVersion: 1 as const, taskId: 'message:old', sessionId: 's-draft', submittedAt: 1, catalogRevision: 2,
      team: null, skills: [], mcp: [{ id: 'juyuan-ds-mcp', configRevision: 3 }],
    }
    const fixedContext = {
      schemaVersion: 1 as const, taskId: 's-fixed', sessionId: 's-fixed', submittedAt: 1, catalogRevision: 2,
      team: { id: current.teams.items[0]!.id, version: current.teams.items[0]!.version, workflowId: current.teams.items[0]!.workflowId },
      skills: [], mcp: [{ id: 'juyuan-ds-mcp', configRevision: 4 }],
    }

    remote.toolboxTasks.selection.mockResolvedValue(ok(incompleteCatalog))
    remote.toolboxTasks.context.mockImplementation(async ({ sessionId }) => ok(
      sessionId === 's-draft' ? ordinaryContext : sessionId === 's-fixed' ? fixedContext : null,
    ) as never)

    // Cold-start prepareTeam draft opened while mcp.complete === false.
    model.prepareTeam('s-team-draft', current.teams.items[0]!, ['juyuan-ds-mcp'])
    await Promise.all([model.loadChoice('s-draft'), model.loadChoice('s-fixed'), model.loadChoice('s-team-draft')])

    // Calling choose() during incomplete catalog must be ignored and never erase historical context pins.
    model.choose('s-draft', { mcpIds: [] })
    expect(model.state.getSnapshot().choices['s-draft']!.draft.mcpIds).toEqual(['juyuan-ds-mcp'])
    expect(model.state.getSnapshot().choices['s-fixed']!.phase).toBe('fixed')

    // Gateway finishes loading -> refresh('mcp') reloads draft, fixed, and incomplete team-draft sessions.
    remote.toolboxTasks.selection.mockResolvedValue(ok(completeCatalog))
    await model.refresh('mcp')

    for (const id of ['s-draft', 's-fixed', 's-team-draft']) {
      const choice = model.state.getSnapshot().choices[id]!
      expect(choice.catalog?.mcp.complete, id).toBe(true)
      expect(choice.draft.expectedRevision, id).toBe(20)
      expect(selectionIssues(choice), id).toEqual([])
    }
  })

  it('retains the last snapshot as untrusted on failure and ignores a response after disposal', async () => {
    const { model, remote } = bench()
    await model.refresh()
    remote.toolboxSkills.inventory.mockRejectedValueOnce(new Error('offline'))
    await model.refresh()
    expect(model.state.getSnapshot().skills).toMatchObject({ failed: true, value: { items: [{ name: 'office-docx' }] } })
    model.dispose(); const snapshot = model.state.getSnapshot()
    await model.refresh()
    expect(model.state.getSnapshot().skills.value).toEqual(snapshot.skills.value)
  })
})
describe('public MCP configuration', () => {
  it('preserves stdio arguments and credential references, and rejects credential-bearing HTTP URLs', () => {
    const form = mcpForm(); Object.assign(form, { id: 'custom', label: 'Custom', transport: 'stdio', command: 'node', args: '--flag\nvalue with spaces', cwd: '/workspace' })
    expect(parseMcp(form)).toMatchObject({ args: ['--flag', 'value with spaces'], cwd: '/workspace', credentials: [] })
    Object.assign(form, { transport: 'streamable-http', endpoint: 'https://example.test/mcp?token=secret' })
    expect(() => parseMcp(form)).toThrow()
    form.endpoint = 'https://example.test/mcp'; form.credentials = [{ ref: 'DSH_TOKEN', key: 'Authorization', target: 'header' }]
    expect(parseMcp(form)).toMatchObject({ credentials: [{ ref: 'DSH_TOKEN' }] })
  })
  it('shows managed or custom MCPs and hides legacy bundled entries', () => {
    const item = catalog().mcp.items[0]!
    expect(visibleMcp({ ...item, id: 'anysearch', origin: 'bundled' })).toBe(false)
    expect(visibleMcp({ ...item, id: 'ifind-company', origin: 'bundled' })).toBe(false)
    expect(visibleMcp({ ...item, id: 'ifind-company', origin: 'custom' })).toBe(true)
    expect(visibleMcp(item)).toBe(true)
    expect(visibleMcp({ ...item, origin: 'bundled', managed: true })).toBe(true)
  })
})
