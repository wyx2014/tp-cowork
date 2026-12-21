// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import { Skills } from '../src/ui/Skills.tsx'
import { Mcp } from '../src/ui/Mcp.tsx'
import { Teams } from '../src/ui/teams/index.tsx'
import { TpcoworkHub } from '../src/ui/tpcoworkhub/index.tsx'
import { actions, catalog, t } from './ui-fixture.ts'
import { zh, type UiKey } from '../src/ui/locales.ts'

const tZh = (key: UiKey, params?: Record<string, unknown>): string => zh[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))

afterEach(cleanup)
describe('toolbox user paths', () => {
  it('creates a manual skill through a staged package and preserves the draft on name conflicts', async () => {
    const api = actions(), current = catalog()
    api.skillInstall = vi.fn(async () => ({ operationId: 'failed', state: 'failed', error: { code: 'skills/name-conflict', message: 'safe error' } }))
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Create skill manually' }))
    const dialog = screen.getByRole('form', { name: 'Create skill manually' })
    for (const [label, value] of [['Skill name', 'my-skill'], ['Trigger description', 'When writing a report: "keep quotes"'], ['Skill instructions (Markdown)', '# Steps\nCheck the sources.']]) {
      fireEvent.change(within(dialog).getByLabelText(label!), { target: { value } })
    }
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create skill' }))
    await waitFor(() => expect(api.prepareManualSkill).toHaveBeenCalledWith({ content: '---\nname: my-skill\ndescription: "When writing a report: \\"keep quotes\\""\n---\n\n# Steps\nCheck the sources.\n' }))
    await within(dialog).findByRole('alert')
    expect(within(dialog).getByDisplayValue('my-skill')).toBeTruthy()
    expect(api.skillInstall).toHaveBeenCalledWith(expect.objectContaining({ source: { kind: 'local', importId: 'manual-1' }, conflict: 'reject' }))
    api.skillInstall = vi.fn(async () => ({ operationId: 'success', state: 'installed' }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Create skill' }).hasAttribute('disabled')).toBe(false))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create skill' }))
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
    expect(api.refreshSkills).toHaveBeenCalledOnce()
  })
  it('validates manual skill names before contacting the Host', async () => {
    const api = actions()
    render(React.createElement(Skills, { load: { value: catalog().skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Create skill manually' }))
    fireEvent.change(screen.getByLabelText('Skill name'), { target: { value: '../invalid' } })
    fireEvent.change(screen.getByLabelText('Trigger description'), { target: { value: 'Use for reports' } })
    fireEvent.change(screen.getByLabelText('Skill instructions (Markdown)'), { target: { value: 'Write a report' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create skill' }))
    expect(screen.getByRole('alert').textContent).toContain('lowercase')
    expect(api.prepareManualSkill).not.toHaveBeenCalled()
  })
  it('returns from the skill editor to the same personal filter and restores keyboard focus without creating a skill', async () => {
    const api = actions(), current = catalog()
    current.skills.items.push({ ...current.skills.items[0]!, id: 'mine', name: 'my-skill', origin: 'user' })
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: 'my-skill', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'My skills (1)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create skill manually' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Create skill manually' }))
    fireEvent.change(screen.getByLabelText('Skill name'), { target: { value: 'unsaved' } })
    fireEvent.click(screen.getByRole('button', { name: 'Skills', exact: true }))
    expect(screen.getByRole('heading', { name: 'my-skill' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'My skills (1)' }).getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Create skill manually' })))
    expect(api.prepareManualSkill).not.toHaveBeenCalled()
  })
  it('opens MCP as a breadcrumb page and prevents duplicate saves or leaving while saving', async () => {
    const api = actions(), current = catalog()
    let finish!: () => void
    api.mcpCreate = vi.fn(async () => { await new Promise<void>(resolve => { finish = resolve }); return current.mcp.items[0]! })
    render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Add MCP' }))
    const editor = screen.getByRole('form', { name: 'Add MCP server' })
    const fields = within(editor)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(fields.getByRole('heading', { name: 'Add MCP server' }))
    fireEvent.change(fields.getByLabelText('Service name'), { target: { value: 'Local tools' } })
    fireEvent.change(fields.getByLabelText('Server URL'), { target: { value: 'https://example.test/mcp' } })
    fireEvent.click(fields.getByRole('button', { name: 'Local program' }))
    fireEvent.change(fields.getByLabelText('Executable'), { target: { value: 'node' } })
    fireEvent.click(fields.getByText('Advanced settings'))
    fireEvent.change(fields.getByLabelText('Server identifier'), { target: { value: 'local-tools' } })
    for (const [i, value] of ['server.mjs', '--verbose'].entries()) {
      fireEvent.click(fields.getByRole('button', { name: 'Add argument' }))
      fireEvent.change(fields.getByLabelText(`Argument ${i + 1}`), { target: { value } })
    }
    fireEvent.submit(editor)
    expect(fields.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true)
    expect(fields.getByRole('button', { name: 'Experts · Skills · Connectors', exact: true }).hasAttribute('disabled')).toBe(true)
    fireEvent.submit(editor)
    expect(api.mcpCreate).toHaveBeenCalledOnce()
    expect(api.mcpCreate).toHaveBeenCalledWith({ expectedRevision: current.mcp.revision, definition: { id: 'local-tools', label: 'Local tools', origin: 'custom', enabled: true, transport: 'stdio', command: 'node', args: ['server.mjs', '--verbose'], credentials: [], connectTimeout: 15, toolTimeout: 30 } })
    finish()
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
    expect(api.refresh).toHaveBeenCalledOnce()
  })
  it('shows the gateway MCP as probe-only and hides legacy bundled entries', async () => {
    const api = actions(), { mcp } = catalog()
    const fixture = mcp.items[0]!
    mcp.items = [
      { ...fixture, id: 'playwright', label: 'Playwright', origin: 'bundled' },
      { ...fixture, label: 'Gateway Juyuan', origin: 'bundled', managed: true, authMode: 'hub-token', credentials: [] },
    ]
    render(React.createElement(Mcp, { load: { value: mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    expect(screen.queryByRole('heading', { name: 'Playwright' })).toBeNull()
    const card = within(screen.getByRole('article'))
    expect(card.getByRole('heading', { name: 'Gateway Juyuan' })).toBeTruthy()
    expect(card.getByText(/Uses sign-in session/)).toBeTruthy()
    expect(card.getAllByRole('button').map(button => button.textContent)).toEqual(['Probe connection'])
    fireEvent.click(card.getByRole('button', { name: 'Probe connection' }))
    await waitFor(() => expect(api.mcpProbe).toHaveBeenCalledWith({ id: 'juyuan' }, expect.any(AbortSignal)))
  })
  it('returns from MCP create and edit pages to the filtered list with its scroll and entry focus restored', async () => {
    const api = actions(), current = catalog()
    const props = { load: { value: current.mcp, failed: false, loading: false }, available: true, query: current.mcp.items[0]!.label, t, actions: api }
    render(React.createElement('section', { className: 'tp-toolbox' }, React.createElement(Mcp, props)))
    const surface = document.querySelector<HTMLElement>('.tp-toolbox')!
    surface.scrollTop = 180
    fireEvent.click(screen.getByRole('button', { name: 'Add MCP' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    const editor = screen.getByRole('form', { name: 'Add MCP server' })
    const navigation = within(editor).getByRole('navigation', { name: 'Back to Experts · Skills · Connectors' })
    expect(navigation.querySelector('[aria-current=page]')?.textContent).toBe('Add MCP server')
    expect(surface.scrollTop).toBe(0)
    fireEvent.change(within(editor).getByLabelText('Service name'), { target: { value: 'Unsaved draft' } })
    fireEvent.click(within(navigation).getByRole('button', { name: 'MCP', exact: true }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add MCP' })))
    expect(surface.scrollTop).toBe(180)
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(api.mcpCreate).not.toHaveBeenCalled()
    surface.scrollTop = 240
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await screen.findByDisplayValue('https://example.test/mcp')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('form', { name: 'Edit MCP server' })).toBeTruthy()
    expect(screen.queryByRole('navigation', { name: 'Connection method' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Experts · Skills · Connectors', exact: true }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit' })))
    expect(surface.scrollTop).toBe(240)
    expect(api.mcpUpdate).not.toHaveBeenCalled()
  })
  it('tests unsaved MCP inputs without saving and aborts the draft when closing', async () => {
    const api = actions(), current = catalog()
    let signal: AbortSignal | undefined
    api.mcpProbeDraft = vi.fn((_request, active) => { signal = active; return new Promise((_, reject) => active.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })) })
    render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Add MCP' }))
    const fields = within(screen.getByRole('form', { name: 'Add MCP server' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.change(fields.getByLabelText('Service name'), { target: { value: 'Unsaved service' } })
    fireEvent.change(fields.getByLabelText('Server URL'), { target: { value: 'https://example.test/mcp' } })
    fireEvent.change(fields.getByLabelText('Authentication'), { target: { value: 'bearer' } })
    fireEvent.change(fields.getByLabelText('Access token'), { target: { value: 'private-token' } })
    fireEvent.click(fields.getByRole('button', { name: 'Test connection' }))
    expect(api.mcpProbeDraft).toHaveBeenCalledOnce()
    expect(api.mcpCreate).not.toHaveBeenCalled()
    fireEvent.click(fields.getByRole('button', { name: 'Cancel' }))
    expect(signal?.aborted).toBe(true)
    expect(screen.queryByRole('form')).toBeNull()
  })
  it('keeps a saved MCP after connection failure and retries it as an update', async () => {
    const api = actions(), current = catalog()
    const definition = { id: 'retry-service', label: 'Retry service', origin: 'custom' as const, enabled: true, transport: 'streamable-http' as const, endpoint: 'https://example.test/mcp', credentials: [] }
    api.mcpDefinition = vi.fn(async () => definition)
    api.mcpProbe = vi.fn(async () => ({ ...current.mcp.items[0]!, readiness: { state: 'error' as const, reasons: [] } }))
    render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Add MCP' }))
    const fields = within(screen.getByRole('form', { name: 'Add MCP server' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.change(fields.getByLabelText('Service name'), { target: { value: definition.label } })
    fireEvent.change(fields.getByLabelText('Server URL'), { target: { value: definition.endpoint } })
    fireEvent.click(fields.getByRole('button', { name: 'Save and connect' }))
    expect((await fields.findByRole('alert')).textContent).toContain('Configuration saved')
    expect(api.mcpCreate).toHaveBeenCalledOnce()
    await waitFor(() => expect(fields.getByRole('button', { name: 'Save and connect' }).hasAttribute('disabled')).toBe(false))
    fireEvent.change(fields.getByLabelText('Service name'), { target: { value: 'Retry edited' } })
    fireEvent.click(fields.getByRole('button', { name: 'Save and connect' }))
    await waitFor(() => expect(api.mcpUpdate).toHaveBeenCalledOnce())
    expect(api.mcpCreate).toHaveBeenCalledOnce()
  })
  it('requires a decision for conflicting MCP imports and submits the reviewed rename in one batch', async () => {
    const api = actions(), current = catalog()
    render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Add MCP' }))
    const fields = within(screen.getByRole('form', { name: 'Add MCP server' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(fields.getByRole('button', { name: 'Import config' }))
    const id = current.mcp.items[0]!.id
    fireEvent.change(fields.getByLabelText('MCP configuration JSON'), { target: { value: JSON.stringify({ mcpServers: { [id]: { url: 'https://example.test/mcp' } } }) } })
    fireEvent.click(fields.getByRole('button', { name: 'Preview' }))
    expect(fields.getByRole('button', { name: 'Import selected' }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(fields.getByLabelText(`${id} import action`), { target: { value: 'rename' } })
    fireEvent.change(fields.getByLabelText(`${id} New server identifier`), { target: { value: 'renamed' } })
    fireEvent.click(fields.getByRole('button', { name: 'Import selected' }))
    await waitFor(() => expect(api.mcpImport).toHaveBeenCalledWith({ expectedRevision: current.mcp.revision, entries: [expect.objectContaining({ definition: expect.objectContaining({ id: 'renamed' }), replace: false })] }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
  it('filters bundled and personal skills without a duplicate skill store entry', () => {
    const api = actions(), current = catalog()
    const bundled = current.skills.items[0]!
    current.skills.items = [{ ...bundled, origin: 'bundled' }, { ...bundled, id: 'mine', name: 'my-skill', origin: 'user' }]
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'My skills (1)' }))
    expect(screen.queryByRole('heading', { name: 'Documents' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'my-skill' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Skill store' })).toBeNull()
  })
  it('hides internal dsh-office subskills from the Skills page cards and filter counts', () => {
    const api = actions(), current = catalog()
    const base = current.skills.items[0]!
    current.skills.items = [
      { ...base, id: 'bundled:office', name: 'office', origin: 'bundled', provider: 'dsh-office' },
      { ...base, id: 'bundled:office-render', name: 'office-render', origin: 'bundled', provider: 'dsh-office' },
      { ...base, id: 'bundled:office-recalculate', name: 'office-recalculate', origin: 'bundled', provider: 'dsh-office' },
      { ...base, id: 'bundled:office-export-pdf', name: 'office-export-pdf', origin: 'bundled', provider: 'dsh-office' },
      { ...base, id: 'bundled:office-docx', name: 'office-docx', origin: 'bundled', provider: 'dsh-office' },
      { ...base, id: 'bundled:office-pptx', name: 'office-pptx', origin: 'bundled', provider: 'dsh-office' },
      { ...base, id: 'bundled:office-xlsx', name: 'office-xlsx', origin: 'bundled', provider: 'dsh-office' },
      { ...base, id: 'mine', name: 'my-skill', origin: 'user', provider: 'toolbox-profile' },
    ]
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    expect(screen.getByRole('button', { name: 'All skills (4)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Built-in skills (3)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'My skills (1)' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Documents' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Presentations' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Spreadsheets' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'my-skill' })).toBeTruthy()
    for (const hidden of ['office', 'office-render', 'office-recalculate', 'office-export-pdf']) {
      expect(screen.queryByRole('heading', { name: hidden })).toBeNull()
    }
  })
  it('shows a disabled badge instead of ready for disabled skills in both the list and detail page', async () => {
    const api = actions(), current = catalog()
    const activeSkill = { ...current.skills.items[0]!, id: 'active-1', name: 'active-skill', enabled: true, readiness: { state: 'ready' as const, reasons: [] } }
    const disabledSkill = { ...current.skills.items[0]!, id: 'disabled-1', name: 'agent-browser', origin: 'user' as const, enabled: false, readiness: { state: 'ready' as const, reasons: [] } }
    current.skills.items = [activeSkill, disabledSkill]
    api.skillDetail = vi.fn(async () => ({ item: disabledSkill, content: '# Disabled skill' }))
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))

    const cards = screen.getAllByRole('article')
    const activeBadge = cards[0]!.querySelector('.tp-toolbox-badge')!
    expect(activeBadge.getAttribute('data-state')).toBe('ready')
    expect(activeBadge.textContent).toBe('Ready')

    const disabledBadge = cards[1]!.querySelector('.tp-toolbox-badge')!
    expect(disabledBadge.getAttribute('data-state')).toBe('disabled')
    expect(disabledBadge.textContent).toBe('Disabled')
    expect(within(cards[1]!).queryByText('Ready')).toBeNull()

    fireEvent.click(within(cards[1]!).getByRole('button', { name: 'Details' }))
    const detailPage = await screen.findByRole('article', { name: 'agent-browser' })
    const detailBadge = detailPage.querySelector('.tp-toolbox-badge')!
    expect(detailBadge.getAttribute('data-state')).toBe('disabled')
    expect(detailBadge.textContent).toBe('Disabled')
    expect(within(detailPage).queryByText('Ready')).toBeNull()
  })
  it('opens a personal skill folder from the right of its detail without showing a directory banner', async () => {
    const api = actions(), current = catalog()
    const userDirectory = 'C:\\Users\\wangyb\\AppData\\Roaming\\tpcowork\\workspace\\skills'
    const path = userDirectory + '\\my-skill\\SKILL.md'
    const personal = { ...current.skills.items[0]!, id: 'mine', name: 'my-skill', origin: 'user' as const, path, managed: false }
    current.skills.items.push(personal)
    api.skillDetail = vi.fn(async () => ({ item: personal, content: 'My personal instructions' }))
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true,
      query: '', t, actions: api }))
    expect(screen.queryByText(userDirectory)).toBeNull()
    expect(screen.queryByText('My skills directory')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'My skills (1)' }))
    expect(screen.queryByText(path)).toBeNull()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    const page = screen.getByRole('article', { name: 'my-skill' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(page).getByText(path)).toBeTruthy()
    expect(within(page).getByText(/Edit or delete the original files/)).toBeTruthy()
    expect(await within(page).findByText('My personal instructions')).toBeTruthy()
    fireEvent.click(within(page).getByRole('button', { name: 'Open skill folder' }))
    await waitFor(() => expect(api.openSkillDirectory).toHaveBeenCalledWith(userDirectory + '\\my-skill\\'))
    const navigation = within(page).getByRole('navigation', { name: 'Back to Experts · Skills · Connectors' })
    expect(navigation.querySelector('[aria-current=page]')?.textContent).toBe('my-skill')
    fireEvent.click(within(navigation).getByRole('button', { name: 'Skills', exact: true }))
    expect(screen.getByRole('button', { name: 'My skills (1)' }).getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Details' })))
  })
  it('does not import when the folder picker is cancelled or the connection fails while choosing', async () => {
    const api = actions(), load = { value: catalog().skills, failed: false, loading: false }
    api.pickSkillDirectory = vi.fn(async () => null)
    const props = { load, available: true, query: '', t, actions: api }
    const view = render(React.createElement(Skills, props))
    fireEvent.click(screen.getByRole('button', { name: 'Import skill' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Import skill folder' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Import skill' }).hasAttribute('disabled')).toBe(false))
    expect(api.prepareImport).not.toHaveBeenCalled()
    expect(screen.queryByText('Installation completed')).toBeNull()
    let choose!: (path: string) => void
    api.pickSkillDirectory = vi.fn(() => new Promise(resolve => { choose = resolve }))
    fireEvent.click(screen.getByRole('button', { name: 'Import skill' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Import skill folder' }))
    view.rerender(React.createElement(Skills, { ...props, load: { ...load, failed: true } }))
    choose('/local/skill-folder')
    await screen.findByRole('alert')
    expect(api.prepareImport).not.toHaveBeenCalled()
    expect(api.skillInstall).not.toHaveBeenCalled()
  })
  it('keeps the reviewed revision when an MCP edit or removal is confirmed after refresh', async () => {
    const api = actions(), current = catalog()
    current.mcp.revision = 17
    const props = { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }
    const view = render(React.createElement(Mcp, props))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await screen.findByDisplayValue('https://example.test/mcp')
    const refreshed = { ...current.mcp, revision: 18 }
    view.rerender(React.createElement(Mcp, { ...props, load: { ...props.load, value: refreshed } }))
    fireEvent.click(screen.getByRole('button', { name: 'Save and connect' }))
    await waitFor(() => expect(api.mcpUpdate).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 17 })))
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    view.rerender(React.createElement(Mcp, { ...props, load: { ...props.load, value: { ...refreshed, revision: 19 } } }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(api.mcpRemove).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 18 })))
  })
  it('shows probe progress and success/failure results in a floating top toast outside the MCP list', async () => {
    const api = actions(), current = catalog()
    const item = { ...current.mcp.items[0]!, connection: 'disconnected' as const, toolCount: 3, readiness: { state: 'ready' as const, checkedAt: 1, reasons: [] } }
    current.mcp.items = [item]
    let finish!: (value: typeof item) => void
    api.mcpProbe = vi.fn(() => new Promise<typeof item>(resolve => { finish = resolve }))
    const { container, rerender } = render(React.createElement('section', { className: 'tp-toolbox' },
      React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api })))
    expect(container.textContent).not.toContain('Disconnected')
    expect(container.textContent).toContain('Enabled · Tools: 3')
    fireEvent.click(screen.getByRole('button', { name: 'Probe connection' }))
    const pendingToast = await screen.findByRole('status')
    expect(pendingToast.getAttribute('data-state')).toBe('pending')
    expect(pendingToast.textContent).toContain(item.label)
    // Toast is portaled above the list, never inserted inline into the toolbox container.
    expect(container.contains(pendingToast)).toBe(false)
    // Refreshing an already-loaded MCP list must not insert an inline loading notice.
    rerender(React.createElement('section', { className: 'tp-toolbox' },
      React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: true }, available: true, query: '', t, actions: api })))
    expect(container.textContent).not.toContain('Loading…')
    rerender(React.createElement('section', { className: 'tp-toolbox' },
      React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api })))
    finish(item)
    await waitFor(() => expect(screen.getByRole('status').getAttribute('data-state')).toBe('success'))
    expect(api.refreshMcp).toHaveBeenCalledOnce()
    expect(api.refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toContain(`${item.label} connected, 3 tools found`)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss probe notice' }))
    expect(screen.queryByRole('status')).toBeNull()
  })
  it('shows failed probe results as failures instead of a completion notice', async () => {
    const api = actions(), current = catalog()
    api.mcpProbe = vi.fn(async () => ({ ...current.mcp.items[0]!, readiness: { state: 'error', reasons: [{ code: 'probe_failed', message: 'Upstream timeout' }] } }))
    const { container } = render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Probe connection' }))
    const alert = await screen.findByRole('alert')
    expect(container.contains(alert)).toBe(false)
    expect(alert.getAttribute('data-state')).toBe('failure')
    expect(alert.textContent).toContain('Upstream timeout')
    expect(screen.queryByText('Probe finished. Review the connection status.')).toBeNull()
  })
  it('renders categorized probe failure toasts without duplicate failure prefixes in Chinese and English', async () => {
    const cases = [
      { code: 'probe_timeout', message: '连接超时，请检查网络或调大连接超时时间。' },
      { code: 'probe_auth_failed', message: '认证失败，请检查凭证或访问权限。' },
      { code: 'probe_protocol_incompatible', message: '服务端 MCP 协议响应不兼容，请联系服务提供方或检查协议版本。' },
      { code: 'probe_failed', message: '请检查网络、服务与凭证后重新探测。' },
      { code: 'probe_failed', message: '连接失败，请检查网络、服务与凭证后重新探测。' },
    ]
    for (const reason of cases) {
      const api = actions(), current = catalog()
      api.mcpProbe = vi.fn(async () => ({ ...current.mcp.items[0]!, readiness: { state: 'error', reasons: [reason] } }))
      const view = render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t: tZh, actions: api }))
      fireEvent.click(screen.getByRole('button', { name: '探测连接' }))
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).not.toContain('连接失败：连接失败')
      expect(alert.textContent).toContain(reason.message.replace(/^连接失败，/, ''))
      view.unmount()
      cleanup()
    }
    const api = actions(), current = catalog()
    api.mcpProbe = vi.fn(async () => ({ ...current.mcp.items[0]!, readiness: { state: 'error', reasons: [{ code: 'probe_failed', message: 'Connection failed: network unreachable' }] } }))
    render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Probe connection' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent?.toLowerCase()).not.toContain('connection failed: connection failed')
    expect(alert.textContent).toContain('network unreachable')
  })
  it('disables a team detail action when the team is removed from the live catalog', () => {
    const api = actions(), current = catalog()
    const props = { load: { value: current.teams, failed: false, loading: false }, available: true, query: '', t, actions: api }
    const view = render(React.createElement(Teams, props))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    view.rerender(React.createElement(Teams, { ...props, load: { ...props.load, value: { ...current.teams, items: [] } } }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(screen.getByRole('article', { name: current.teams.items[0]!.name })).getByRole('button', { name: 'Use team' }).hasAttribute('disabled')).toBe(true)
    for (const button of document.querySelectorAll<HTMLButtonElement>('.tp-team-examples button')) expect(button.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: t('teamStockCaseOne'), exact: true }))
    expect(screen.getByRole('button', { name: t('teamCaseStart') }).hasAttribute('disabled')).toBe(true)
    expect(api.prepareTeam).not.toHaveBeenCalled()
  })
  it('shows a team profile and prepares the specific example or expanded case without submitting', () => {
    const api = actions(), current = catalog(), team = current.teams.items[0]!
    team.members[0]!.goal = 'Verify the business model against primary sources.'
    render(React.createElement(Teams, { load: { value: current.teams, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByText(team.members[0]!.goal)).toBeTruthy()
    expect(screen.getByRole('heading', { name: t('teamHelps') })).toBeTruthy()
    expect(screen.getByRole('heading', { name: t('teamWorkflow') })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('teamStockCaseOne'), exact: true }))
    expect(screen.getByRole('region', { name: t('teamStockCaseOne') }).textContent).toContain(t('teamStockCaseOneScope'))
    expect(api.prepareTeam).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: t('teamStockCaseTwo'), exact: true }))
    expect(screen.queryByRole('region', { name: t('teamStockCaseOne') })).toBeNull()
    expect(screen.getByRole('button', { name: t('teamStockCaseOne'), exact: true }).getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: t('teamCaseStart') }))
    expect(api.prepareTeam).toHaveBeenLastCalledWith(team, `${t('teamStockCaseTwoTask')}\n\n${t('teamResearchDelivery')}`)
    fireEvent.click(screen.getByRole('button', { name: t('teamStockExampleThree') }))
    expect(api.prepareTeam).toHaveBeenLastCalledWith(team, `${t('teamStockFinancialTask')}\n\n${t('teamResearchDelivery')}`)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('keeps unknown teams usable without borrowed stock-research cases', () => {
    const api = actions(), current = catalog()
    const custom = { ...current.teams.items[0]!, id: 'custom-team', name: 'Custom team' }
    render(React.createElement(Teams, { load: { value: { ...current.teams, items: [custom] }, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.queryByRole('button', { name: t('teamStockCaseOne') })).toBeNull()
    expect(screen.queryByRole('heading', { name: t('teamCases') })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Use team' }))
    expect(api.prepareTeam).toHaveBeenLastCalledWith(custom, t('teamPrompt'))
  })
  it('searches skills, opens full details and prepares AI creation without executing it', async () => {
    const api = actions(), current = catalog()
    const view = render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(await screen.findByText('# Office skill Full resources.', { exact: false })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create skill with AI' }))
    expect(api.prepareSkill).toHaveBeenCalledWith(t('createPrompt', { skill: '{skill}' }))
    expect(api.skillInstall).not.toHaveBeenCalled()
    view.rerender(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: 'no-match', t, actions: api }))
    expect(screen.getByText('No matching entries')).toBeTruthy()
  })
  it('retries a failed skill detail read and lets the user return while another read is pending', async () => {
    const api = actions(), current = catalog()
    api.skillDetail = vi.fn().mockRejectedValueOnce(new Error('temporarily unavailable')).mockResolvedValueOnce({ item: current.skills.items[0], content: 'Recovered instructions' })
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByText('Recovered instructions')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    let finish!: (value: Awaited<ReturnType<typeof api.skillDetail>>) => void
    api.skillDetail = vi.fn(() => new Promise(resolve => { finish = resolve }))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByRole('status').textContent).toBe(t('loading'))
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    finish({ item: current.skills.items[0]!, content: 'Late instructions' })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Details' })))
    expect(screen.queryByText('Late instructions')).toBeNull()
  })
  it('omits disable and readiness check actions on skill cards and imports the selected complete folder into personal skills', async () => {
    const api = actions(), current = catalog()
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    expect(screen.queryByRole('button', { name: 'Disable' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Check readiness' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Import skill' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Import skill folder' }))
    await screen.findByText('Installation completed')
    expect(api.pickSkillDirectory).toHaveBeenCalledOnce()
    expect(api.prepareImport).toHaveBeenCalledWith({ path: '/local/skill-folder' })
    expect(api.skillInstall).toHaveBeenCalledWith(expect.objectContaining({ source: { kind: 'local', importId: 'import-1' }, scope: { kind: 'user' }, conflict: 'reject' }))
    expect(api.refreshSkills).toHaveBeenCalledOnce()
    expect(api.refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'My skills (0)' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByRole('form')).toBeNull()
  })
  it('forbids removing bundled skills and removes any personal skill with floating top toast feedback', async () => {
    const api = actions(), current = catalog()
    const base = current.skills.items[0]!
    current.skills.items = [
      { ...base, id: 'bundled-1', name: 'summarize', origin: 'bundled', managed: true },
      { ...base, id: 'mine-managed', name: 'my-managed', origin: 'user', managed: true },
      { ...base, id: 'mine-unmanaged', name: 'my-dropped', origin: 'user', managed: false },
      { ...base, id: 'mine-hub', name: 'hub-skill', origin: 'tpcoworkhub', managed: false },
    ]
    let finish!: () => void
    api.skillRemove = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const { container } = render(React.createElement('section', { className: 'tp-toolbox' },
      React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api })))
    const cards = screen.getAllByRole('article')
    const cardFor = (label: string) => cards.find(card => within(card).queryByRole('heading', { name: label }))!
    expect(within(cardFor('Content Summary')).queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(within(cardFor('my-managed')).getByRole('button', { name: 'Remove' })).toBeTruthy()
    expect(within(cardFor('my-dropped')).getByRole('button', { name: 'Remove' })).toBeTruthy()
    expect(within(cardFor('hub-skill')).getByRole('button', { name: 'Remove' })).toBeTruthy()

    fireEvent.click(within(cardFor('my-dropped')).getByRole('button', { name: 'Remove' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    const pendingToast = await screen.findByRole('status')
    expect(pendingToast.getAttribute('data-state')).toBe('pending')
    expect(pendingToast.textContent).toContain('Removing my-dropped…')
    expect(container.contains(pendingToast)).toBe(false)
    expect(api.skillRemove).toHaveBeenCalledWith({ id: 'mine-unmanaged', expectedRevision: current.skills.revision })

    finish()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(screen.getByRole('status').getAttribute('data-state')).toBe('success'))
    expect(api.refreshSkills).toHaveBeenCalledOnce()
    expect(screen.getByRole('status').textContent).toContain('my-dropped removed')
    expect(container.contains(screen.getByRole('status'))).toBe(false)
    expect(container.textContent).not.toContain('Removed')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss removal notice' }))
    expect(screen.queryByRole('status')).toBeNull()
  })
  it('keeps transient incomplete or failed catalog reads after removal out of the list and re-reads until settled', async () => {
    const api = actions(), current = catalog()
    current.skills.items = [{ ...current.skills.items[0]!, id: 'mine-1', name: 'my-skill', origin: 'user', managed: false }]
    const settled = { ...current.skills, items: [] }
    const renderWith = (load: { value: typeof current.skills; failed: boolean; loading: boolean }) => React.createElement('section', { className: 'tp-toolbox' },
      React.createElement(Skills, { load, available: true, query: '', t, actions: api }))
    let finish!: () => void
    api.skillRemove = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    let reads = 0
    const view = render(renderWith({ value: current.skills, failed: false, loading: false }))
    api.refreshSkills = vi.fn(async () => {
      reads++
      view.rerender(renderWith(reads === 1 ? { value: { ...settled, complete: false }, failed: false, loading: false } : reads === 2 ? { value: { ...settled, complete: false }, failed: true, loading: false } : { value: settled, failed: false, loading: false }))
    })
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
    finish()
    await waitFor(() => expect(api.refreshSkills).toHaveBeenCalled())
    expect(view.container.textContent).not.toContain('The catalog is incomplete')
    expect(view.container.querySelector('[role=alert]')).toBeNull()
    await waitFor(() => expect(screen.getByRole('status').getAttribute('data-state')).toBe('success'), { timeout: 3000 })
    expect(api.refreshSkills).toHaveBeenCalledTimes(3)
    expect(view.container.querySelector('[role=alert]')).toBeNull()
  })
  it('shows skill removal failures in a floating top alert toast outside the list', async () => {
    const api = actions(), current = catalog()
    current.skills.items = [{ ...current.skills.items[0]!, id: 'mine-1', name: 'my-skill', origin: 'user', managed: false }]
    api.skillRemove = vi.fn(async () => { throw { code: 'toolbox/stale-selection' } })
    const { container } = render(React.createElement('section', { className: 'tp-toolbox' },
      React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api })))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const alert = await screen.findByRole('alert')
    expect(container.contains(alert)).toBe(false)
    expect(alert.getAttribute('data-state')).toBe('failure')
    expect(alert.textContent).toContain('Failed to remove my-skill')
    expect(alert.textContent).toContain('The catalog changed')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss removal notice' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('updates only a matching skill folder and keeps a different skill untouched', async () => {
    const api = actions(), current = catalog()
    current.skills.items[0] = { ...current.skills.items[0]!, origin: 'user', managed: true }
    api.prepareImport = vi.fn(async () => ({ importId: 'other', name: 'other-skill' }))
    render(React.createElement(Skills, { load: { value: current.skills, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Update skill' }))
    expect((await screen.findByRole('alert')).textContent).toContain('different skill')
    expect(api.skillInstall).not.toHaveBeenCalled()
    api.prepareImport = vi.fn(async () => ({ importId: 'same', name: current.skills.items[0]!.name }))
    fireEvent.click(screen.getByRole('button', { name: 'Update skill' }))
    await screen.findByText('Installation completed')
    expect(api.skillInstall).toHaveBeenCalledWith(expect.objectContaining({ source: { kind: 'local', importId: 'same' }, conflict: 'replace-owned' }))
  })
  it('shows failed and incomplete reads without presenting a successful empty catalog', () => {
    render(React.createElement(Skills, { load: { value: { revision: 1, complete: false, items: [] }, failed: true, loading: false }, available: true, query: '', t, actions: actions() }))
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0)
    expect(screen.queryByText('No entries yet')).toBeNull()
    expect(screen.getByRole('button', { name: 'Import skill' }).hasAttribute('disabled')).toBe(true)
  })
  it('edits safe MCP fields, keeps credential values absent and sends the inventory revision', async () => {
    const api = actions(), current = catalog()
    current.mcp.revision = 17
    render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await screen.findByDisplayValue('https://example.test/mcp')
    expect(screen.getByLabelText('URL parameter value 1').getAttribute('placeholder')).toBe('Stored (unchanged)')
    expect((screen.getByLabelText('URL parameter value 1') as HTMLInputElement).value).toBe('')
    fireEvent.change(screen.getByLabelText('Service name'), { target: { value: 'New label' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and connect' }))
    await waitFor(() => expect(api.mcpUpdate).toHaveBeenCalledWith({ expectedRevision: 17, definition: expect.objectContaining({ label: 'New label', credentials: [{ ref: 'JUYUAN_MCP_TOKEN', key: 'token', target: 'url-query' }] }) }))
  })
  it('cancels an in-flight probe through its AbortSignal', async () => {
    const api = actions(), current = catalog()
    let signal: AbortSignal | undefined
    api.mcpProbe = vi.fn((_request, active) => { signal = active; return new Promise((_, reject) => active.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })) })
    render(React.createElement(Mcp, { load: { value: current.mcp, failed: false, loading: false }, available: true, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Probe connection' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(signal?.aborted).toBe(true)
    expect(screen.getByText('Operation cancelled')).toBeTruthy()
  })
  it('prepares a selected team draft, shows connector status hint and leaves execution to submission', () => {
    const api = actions(), current = catalog()
    const view = render(React.createElement(Teams, { load: { value: current.teams, failed: false, loading: false }, available: true, mcp: current.mcp, query: '', t, actions: api }))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Team members' })).toBeTruthy()
    expect(screen.getByTestId('team-connector-hint').textContent).toContain('聚源')
    expect(api.prepareTeam).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Use team' }))
    expect(api.prepareTeam).toHaveBeenCalledWith(current.teams.items[0], t('stockResearchPrompt'))
    expect(api.mcpCreate).not.toHaveBeenCalled()
    // When no financial connector is ready, show graceful generic fallback guidance
    view.rerender(React.createElement(Teams, { load: { value: current.teams, failed: false, loading: false }, available: true, mcp: { ...current.mcp, items: [] }, query: '', t, actions: api }))
    expect(screen.getByTestId('team-connector-hint').textContent).toContain('No ready financial data MCP detected')
    expect(screen.getByTestId('team-connector-hint').textContent).not.toMatch(/Juyuan|iFinD|Caihui/i)
  })
  it('loads store details and installs the exact version through the shared installer', async () => {
    const api = actions()
    render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api }))
    const detailsButton = await screen.findByRole('button', { name: /^Details:/ })
    expect(screen.queryByText(/Logged in|Logged out/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Upload skill' })).toBeNull()
    fireEvent.click(detailsButton)
    await screen.findByText('SKILL.md')
    expect(screen.getByText('10 B')).toBeTruthy()
    expect(api.hubDetail).toHaveBeenCalledWith({ id: 'hub-1', preview: true }, expect.anything())
    fireEvent.click(screen.getByRole('button', { name: 'Download to My skills' }))
    await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({ source: { kind: 'tpcoworkhub', skillId: 'hub-1', versionId: 'v1' } }), expect.objectContaining({ aborted: false })))
    expect(api.hubPublish).not.toHaveBeenCalled()
  })
  it('hides account controls when the store requires authentication', async () => {
    const api = actions()
    api.hubAccount = vi.fn(async () => ({ configured: false, writable: true }))
    render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api }))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    expect(screen.queryByText(/Logged in|Logged out/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Upload skill' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Log in' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull()
  })
})

it('shows failed default resources and offers one explicit initialization retry', async () => {
  const { InitializationNotice } = await import('../src/ui/InitializationNotice.tsx')
  const completion = Promise.withResolvers<void>()
  const retry = vi.fn(() => completion.promise)
  const value = { state: 'failed' as const, issues: [{ kind: 'skill' as const, resourceId: 'office-pptx', code: 'skills/filesystem-EACCES' }] }
  const view = render(React.createElement(InitializationNotice, { value, retry, t }))
  expect(screen.getByRole('alert').textContent).toContain('office-pptx')
  expect(screen.getByRole('alert').textContent).toContain('write permissions')
  fireEvent.click(screen.getByRole('button', { name: 'Retry initialization' }))
  fireEvent.click(screen.getByRole('button', { name: 'Retry initialization' }))
  expect(retry).toHaveBeenCalledOnce()
  completion.resolve()
  await waitFor(() => expect(screen.getByRole('button').hasAttribute('disabled')).toBe(false))
  view.rerender(React.createElement(InitializationNotice, { value: { state: 'ready', issues: [] }, retry, t }))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('renders specific zh/en copy for resource-hash and consolidated incomplete-inventory notices and maps all resource validation codes', async () => {
  const { InitializationNotice } = await import('../src/ui/InitializationNotice.tsx')
  const { operationFailure } = await import('../src/ui/shared.tsx')
  const { zh, en } = await import('../src/ui/locales.ts')
  const tZh = (key: keyof typeof zh, params?: Record<string, unknown>) => zh[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))

  expect(operationFailure({ code: 'skills/resource-hash' })).toBe('skillResourceHash')
  expect(operationFailure({ code: 'skills/package-hash' })).toBe('skillPackageHash')
  expect(operationFailure({ code: 'skills/symlink' })).toBe('skillSymlink')
  expect(operationFailure({ code: 'skills/special-file' })).toBe('skillSpecialFile')
  expect(operationFailure({ code: 'skills/resource-conflict' })).toBe('skillResourceConflict')
  expect(operationFailure({ code: 'skills/unsafe-resource-path' })).toBe('skillUnsafeResourcePath')
  expect(operationFailure({ code: 'toolbox/pinned-mcp-changed' })).toBe('pinnedMcpChanged')
  expect(operationFailure({ code: 'toolbox/pinned-skill-changed' })).toBe('pinnedSkillChanged')
  expect(operationFailure({ code: 'toolbox/pinned-team-changed' })).toBe('pinnedTeamChanged')
  expect(operationFailure({ code: 'session/agent-busy', message: 'prompt rejected', details: { reason: 'Error: toolbox/pinned-mcp-changed' } })).toBe('pinnedMcpChanged')
  expect(operationFailure({ code: 'session/agent-busy', message: 'prompt rejected', details: { reason: 'Error: toolbox/pinned-skill-changed' } })).toBe('pinnedSkillChanged')
  expect(operationFailure({ code: 'session/agent-busy', message: 'prompt rejected', details: { reason: 'Error: toolbox/pinned-team-changed' } })).toBe('pinnedTeamChanged')
  expect(operationFailure(new Error('toolbox/stale-selection'))).toBe('stale')
  expect(zh.pinnedMcpChanged).toContain('MCP')
  expect(en.pinnedMcpChanged).toContain('MCP')
  expect(zh.pinnedSkillChanged).toContain('技能')
  expect(en.pinnedSkillChanged).toContain('skill')
  expect(zh.pinnedTeamChanged).toContain('专家团队')
  expect(en.pinnedTeamChanged).toContain('expert team')

  const retry = vi.fn(async () => {})
  const hashValue = { state: 'failed' as const, issues: [{ kind: 'skill' as const, resourceId: 'call', code: 'skills/resource-hash' }] }
  const view = render(React.createElement(InitializationNotice, { value: hashValue, retry, t: tZh }))
  const zhAlert = screen.getByRole('alert').textContent ?? ''
  expect(zhAlert).toContain('call')
  expect(zhAlert).toContain(zh.skillResourceHash)
  expect(zhAlert).not.toContain(zh.failed)

  view.rerender(React.createElement(InitializationNotice, { value: hashValue, retry, t }))
  const enAlert = screen.getByRole('alert').textContent ?? ''
  expect(enAlert).toContain(en.skillResourceHash)
  expect(enAlert).not.toContain(en.failed)

  const inventoryValue = { state: 'failed' as const, issues: [{ kind: 'resources' as const, resourceId: 'bundled-skills', code: 'skills/incomplete-inventory' }] }
  view.rerender(React.createElement(InitializationNotice, { value: inventoryValue, retry, t: tZh }))
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toContain(`${zh.initializationResources}: bundled-skills — ${zh.initializationInventory}`)

  view.rerender(React.createElement(InitializationNotice, { value: inventoryValue, retry, t }))
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toContain(`${en.initializationResources}: bundled-skills — ${en.initializationInventory}`)
})
