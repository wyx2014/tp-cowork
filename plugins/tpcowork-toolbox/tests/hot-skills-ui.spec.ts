// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import { SessionInputShell } from '../../../../deepseek-harness/packages/client/ui-conversation/src/client/input/facade.ts'
import type { InputTriggerController } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { Catalog, SkillItem, TpcoworkHubSkill } from '../src/contracts/index.ts'
import type { ToolboxState } from '../src/client/model.ts'
import { HotSkills, formatHotSkillDownloads } from '../src/ui/HotSkills.tsx'
import { Skills } from '../src/ui/Skills.tsx'
import { TpcoworkHub } from '../src/ui/tpcoworkhub/index.tsx'
import { registerToolboxUi } from '../src/ui/index.tsx'
import { capabilityClipboardText } from '../src/ui/inline-capabilities.ts'
import { actions, catalog, t } from './ui-fixture.ts'

const disposers: Array<() => void> = []
afterEach(() => {
  cleanup()
  disposers.splice(0).forEach(fn => fn())
})

function makeState(skills: Catalog<SkillItem> | null = catalog().skills, overrides: Partial<ToolboxState> = {}): ToolboxState {
  const current = catalog()
  return {
    epoch: 1,
    tab: 'teams',
    pendingStoreSkill: null,
    pendingLocalSkill: null,
    description: {
      version: '1',
      modules: { skills: true, mcp: true, teams: true, tpcoworkhub: true },
      initialization: { state: 'ready', failures: [] },
    },
    skills: { value: skills, loading: false, failed: false },
    mcp: { value: current.mcp, loading: false, failed: false },
    teams: { value: current.teams, loading: false, failed: false },
    choices: {},
    connection: 'live',
    failed: false,
    ...overrides,
  }
}

function makePopularSkill(index: number, overrides: Partial<TpcoworkHubSkill> = {}): TpcoworkHubSkill {
  return {
    id: `hub-${index}`,
    name: `skill-${index}`,
    displayName: `Skill ${index}`,
    description: `Description for skill ${index}`,
    versionId: `ver-${index}`,
    version: `1.0.${index}`,
    downloads: 1000 - index * 50,
    visibility: 'public',
    approvalStatus: 'approved',
    ...overrides,
  }
}

function renderHotSkills(initialState: ToolboxState, api = actions()) {
  const store = createSnapshotStore<ToolboxState>(initialState)
  const useToolbox = <R,>(selector: (value: ToolboxState) => R): R =>
    React.useSyncExternalStore(store.subscribe, () => selector(store.getSnapshot()))
  const props = {
    ...api,
    t,
    useToolbox,
  } as unknown as React.ComponentProps<typeof HotSkills>
  const rendered = render(React.createElement(HotSkills, props))
  return { ...rendered, store, api }
}

describe('HotSkills sidebar pill and Top 10 dropdown', () => {
  it('formats download counts cleanly and hides zero or missing values', () => {
    expect(formatHotSkillDownloads(undefined)).toBe('')
    expect(formatHotSkillDownloads(0)).toBe('')
    expect(formatHotSkillDownloads(-5)).toBe('')
    expect(formatHotSkillDownloads(42)).toBe('42')
    expect(formatHotSkillDownloads(1234)).toBe('1,234')
    expect(formatHotSkillDownloads(10000)).toBe('10k')
    expect(formatHotSkillDownloads(12500)).toBe('12.5k')
  })

  it('opens portaled Top 10 menu, supports Escape focus restore, outside pointer dismiss, and keyboard navigation', async () => {
    const api = actions()
    const popularItems = Array.from({ length: 10 }, (_, i) => makePopularSkill(i + 1, {
      downloads: i === 9 ? 0 : (i === 0 ? 12500 : 1200 - i * 100),
    }))
    api.hubPopular = vi.fn(async () => ({ items: popularItems, updatedAt: Date.now() }))
    const { container } = renderHotSkills(makeState(), api)

    const trigger = screen.getByTestId('hot-skills-trigger')
    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger.getAttribute('type')).toBe('button')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    const menu = await screen.findByTestId('hot-skills-menu')
    expect(container.contains(menu)).toBe(false)
    expect(document.body.contains(menu)).toBe(true)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(api.hubPopular).toHaveBeenCalledWith({ limit: 10 }, expect.any(AbortSignal))

    for (let i = 0; i < 10; i++) {
      expect(screen.getByTestId(`hot-skills-item-${i}`)).toBeTruthy()
    }
    expect(screen.getByTestId('hot-skills-downloads-0').textContent).toContain('12.5k')
    expect(screen.queryByTestId('hot-skills-downloads-9')).toBeNull()

    // Keyboard navigation moves across menu items and footer.
    const row0 = screen.getByTestId('hot-skills-row-main-0')
    row0.focus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByTestId('hot-skills-row-main-1'))
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(screen.getByTestId('hot-skills-browse-all'))
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(document.activeElement).toBe(row0)

    // Escape closes menu and restores focus to trigger.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('hot-skills-menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Reopen and dismiss via outside pointerdown.
    fireEvent.click(trigger)
    await screen.findByTestId('hot-skills-menu')
    fireEvent.pointerDown(document.body)
    expect(screen.queryByTestId('hot-skills-menu')).toBeNull()
  })

  it('branches actions by local skill status: installed, protected, update-available, not-installed, conflict, and modified', async () => {
    const baseSkill = catalog().skills.items[0]!
    const installedLocal: SkillItem = { ...baseSkill, id: 'local-installed', name: 'installed-skill', origin: 'tpcoworkhub', hubSkillId: 'hub-installed', version: 'v1', installed: true, managed: true, enabled: true }
    const protectedLocal: SkillItem = { ...baseSkill, id: 'local-bundled', name: 'office-pptx', origin: 'bundled', installed: true, managed: true, enabled: true }
    const updateLocal: SkillItem = { ...baseSkill, id: 'local-update', name: 'update-skill', origin: 'tpcoworkhub', hubSkillId: 'hub-update', version: 'v-old', installed: true, managed: true, enabled: true }
    const conflictLocal: SkillItem = { ...baseSkill, id: 'local-conflict', name: 'conflict-skill', origin: 'user', installed: true, managed: true, enabled: true }
    const modifiedLocal: SkillItem = { ...baseSkill, id: 'local-modified', name: 'modified-skill', origin: 'tpcoworkhub', hubSkillId: 'hub-modified', version: 'v1', installed: true, managed: false, enabled: true }

    const skillsCatalog: Catalog<SkillItem> = {
      revision: 10,
      complete: true,
      items: [installedLocal, protectedLocal, updateLocal, conflictLocal, modifiedLocal],
    }

    const items: TpcoworkHubSkill[] = [
      makePopularSkill(1, { id: 'hub-installed', name: 'installed-skill', versionId: 'v1' }),
      makePopularSkill(2, { id: 'hub-protected', name: 'office-pptx', versionId: 'v1' }),
      makePopularSkill(3, { id: 'hub-update', name: 'update-skill', versionId: 'v-new' }),
      makePopularSkill(4, { id: 'hub-new', name: 'brand-new', versionId: 'v1' }),
      makePopularSkill(5, { id: 'hub-conflict', name: 'conflict-skill', versionId: 'v1' }),
      makePopularSkill(6, { id: 'hub-modified', name: 'modified-skill', versionId: 'v1' }),
    ]

    const api = actions()
    api.hubPopular = vi.fn(async () => ({ items }))
    const installedIds = new Set<string>()
    api.hubInstall = vi.fn(async request => {
      installedIds.add(request.source.skillId)
      return { operationId: 'hub-install', state: 'installed' as const }
    })
    let storeRef!: ReturnType<typeof renderHotSkills>['store']
    api.refreshSkills = vi.fn(async () => {
      storeRef.update(s => {
        if (!s.skills.value) return
        if (installedIds.has('hub-new') && !s.skills.value.items.some(item => item.hubSkillId === 'hub-new')) {
          s.skills.value.items.push({
            ...baseSkill,
            id: 'local-brand-new',
            name: 'brand-new',
            origin: 'tpcoworkhub',
            hubSkillId: 'hub-new',
            version: 'v1',
            installed: true,
            managed: true,
            enabled: true,
          })
        }
        if (installedIds.has('hub-update')) {
          const updated = s.skills.value.items.find(item => item.hubSkillId === 'hub-update')
          if (updated) updated.version = 'v-new'
        }
      })
    })

    const rendered = renderHotSkills(makeState(skillsCatalog), api)
    storeRef = rendered.store

    // 1. Installed & current → launches session immediately.
    fireEvent.click(screen.getByTestId('hot-skills-trigger'))
    await screen.findByTestId('hot-skills-item-0')
    expect(screen.getByTestId('hot-skills-badge-0').textContent).toBe('Installed')
    fireEvent.click(screen.getByTestId('hot-skills-row-main-0'))
    expect(screen.queryByTestId('hot-skills-menu')).toBeNull()
    expect(api.useInstalledSkill).toHaveBeenCalledWith(installedLocal)

    // 2. Protected built-in same-name skill → launches local built-in skill.
    fireEvent.click(screen.getByTestId('hot-skills-trigger'))
    await screen.findByTestId('hot-skills-item-1')
    expect(screen.getByTestId('hot-skills-badge-1').textContent).toBe('Installed')
    fireEvent.click(screen.getByTestId('hot-skills-row-main-1'))
    expect(api.useInstalledSkill).toHaveBeenCalledWith(protectedLocal)

    // 3a. Update-available row body → launches currently installed version.
    fireEvent.click(screen.getByTestId('hot-skills-trigger'))
    await screen.findByTestId('hot-skills-item-2')
    fireEvent.click(screen.getByTestId('hot-skills-row-main-2'))
    expect(api.useInstalledSkill).toHaveBeenCalledWith(updateLocal)
    expect(api.hubInstall).not.toHaveBeenCalled()

    // 3b. Update-available trailing button → updates in place with conflict: 'replace-owned' without launching session.
    vi.mocked(api.useInstalledSkill).mockClear()
    fireEvent.click(screen.getByTestId('hot-skills-trigger'))
    await screen.findByTestId('hot-skills-action-2')
    fireEvent.click(screen.getByTestId('hot-skills-action-2'))
    await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(
      expect.objectContaining({
        conflict: 'replace-owned',
        scope: { kind: 'user' },
        source: { kind: 'tpcoworkhub', skillId: 'hub-update', versionId: 'v-new' },
      }),
      expect.any(AbortSignal),
    ))
    await waitFor(() => expect(screen.getByTestId('hot-skills-badge-2').textContent).toBe('Installed'))
    expect(api.useInstalledSkill).not.toHaveBeenCalled()
    expect(screen.getByRole('status').getAttribute('data-state')).toBe('success')

    // 4a. Not-installed row body → opens Skill Store detail page.
    fireEvent.click(screen.getByTestId('hot-skills-row-main-3'))
    expect(screen.queryByTestId('hot-skills-menu')).toBeNull()
    expect(api.openStoreSkill).toHaveBeenCalledWith(items[3])

    // 4b. Not-installed trailing Install button → installs in place, refreshes skills, flips to Installed, then row launches new session!
    vi.mocked(api.hubInstall).mockClear()
    vi.mocked(api.openStoreSkill).mockClear()
    fireEvent.click(screen.getByTestId('hot-skills-trigger'))
    await screen.findByTestId('hot-skills-action-3')
    fireEvent.click(screen.getByTestId('hot-skills-action-3'))
    await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(
      expect.objectContaining({
        conflict: 'reject',
        scope: { kind: 'user' },
        source: { kind: 'tpcoworkhub', skillId: 'hub-new', versionId: 'v1' },
      }),
      expect.any(AbortSignal),
    ))
    await waitFor(() => expect(screen.getByTestId('hot-skills-badge-3').textContent).toBe('Installed'))
    expect(api.openStoreSkill).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('hot-skills-row-main-3'))
    expect(api.useInstalledSkill).toHaveBeenCalledWith(expect.objectContaining({ id: 'local-brand-new', name: 'brand-new' }))

    // 5. Same-name conflict & locally modified → always jump to Skill Store detail page, never overwrite in dropdown.
    vi.mocked(api.hubInstall).mockClear()
    vi.mocked(api.useInstalledSkill).mockClear()
    fireEvent.click(screen.getByTestId('hot-skills-trigger'))
    await screen.findByTestId('hot-skills-item-4')
    expect(screen.getByTestId('hot-skills-badge-4').textContent).toBe('Conflict')
    fireEvent.click(screen.getByTestId('hot-skills-row-main-4'))
    expect(api.openStoreSkill).toHaveBeenCalledWith(items[4])
    expect(api.hubInstall).not.toHaveBeenCalled()
    expect(api.useInstalledSkill).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('hot-skills-trigger'))
    await screen.findByTestId('hot-skills-item-5')
    expect(screen.getByTestId('hot-skills-badge-5').textContent).toBe('Modified')
    fireEvent.click(screen.getByTestId('hot-skills-row-main-5'))
    expect(api.openStoreSkill).toHaveBeenCalledWith(items[5])
    expect(api.hubInstall).not.toHaveBeenCalled()
    expect(api.useInstalledSkill).not.toHaveBeenCalled()
  })

  it('supports header refresh, footer browse-all navigation, empty state, and sanitized error retry', async () => {
    const api = actions()
    api.hubPopular = vi.fn()
      .mockRejectedValueOnce({ code: 'tpcoworkhub/network', message: 'http://internal-secret-host/api failed' })
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ items: [makePopularSkill(1)] })

    renderHotSkills(makeState(), api)
    fireEvent.click(screen.getByTestId('hot-skills-trigger'))

    // Error state hides internal URL/stack and offers Retry.
    const alert = await screen.findByTestId('hot-skills-error')
    expect(alert.textContent).not.toContain('internal-secret-host')
    fireEvent.click(screen.getByTestId('hot-skills-retry'))
    await screen.findByTestId('hot-skills-empty')
    expect(api.hubPopular).toHaveBeenNthCalledWith(2, { limit: 10, forceRefresh: true }, expect.any(AbortSignal))

    // Header refresh button triggers forceRefresh: true and populates items.
    fireEvent.click(screen.getByTestId('hot-skills-refresh'))
    await screen.findByTestId('hot-skills-item-0')
    expect(api.hubPopular).toHaveBeenNthCalledWith(3, { limit: 10, forceRefresh: true }, expect.any(AbortSignal))

    // Footer closes dropdown and opens Skill Store tab.
    fireEvent.click(screen.getByTestId('hot-skills-browse-all'))
    expect(screen.queryByTestId('hot-skills-menu')).toBeNull()
    expect(api.openStoreTab).toHaveBeenCalledOnce()
  })

  it('opens pending store skill detail in TpcoworkHub and opens blocked/disabled local skill setup in Skills with a notice', async () => {
    const api = actions()
    const consumeStore = vi.fn()
    const pendingSkill = makePopularSkill(1, { id: 'hub-1', name: 'Research skill' })
    render(React.createElement(TpcoworkHub, {
      available: true,
      epoch: 1,
      skills: catalog().skills,
      t,
      query: '',
      actions: api,
      pendingSkill,
      onConsumePendingSkill: consumeStore,
    }))
    await screen.findByText('# Research instructions')
    expect(consumeStore).toHaveBeenCalledOnce()
    cleanup()

    // Blocked email skill shows a gentle notice toast and routes to unified Settings → Mail & Phone.
    const consumeLocal = vi.fn()
    const skillsCat = catalog().skills
    skillsCat.items.push({
      ...skillsCat.items[0]!,
      id: 'skill-email',
      name: 'email',
      readiness: { state: 'blocked', checkedAt: 1, reasons: [{ kind: 'missing-config', message: 'Configure email' }] },
    })
    render(React.createElement('section', { className: 'tp-toolbox' },
      React.createElement(Skills, {
        load: { value: skillsCat, loading: false, failed: false },
        available: true,
        query: '',
        t,
        actions: api,
        pendingLocalSkill: { id: 'skill-email', mode: 'email', notice: 'Email needs configuration.' },
        onConsumePendingLocalSkill: consumeLocal,
      })))
    await waitFor(() => expect(consumeLocal).toHaveBeenCalledOnce())
    expect(screen.getByRole('status').textContent).toContain('Email needs configuration.')
    expect(api.openMailPhoneSettings).toHaveBeenCalledWith('email')
  })

  it('registers sidebar.brand.actions in registerToolboxUi, starts a session with mounted skill for ready skills, and falls back to setup for blocked skills', async () => {
    const core = new SlotCore()
    core.register({
      name: 'root',
      children: {
        main: { kind: 'keyed', scope: 'root' },
        'sidebar.brand.actions': { kind: 'list', scope: 'root' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        'conversation.input.selection': { kind: 'list', scope: 'session' },
        'conversation.input.dock': { kind: 'list', scope: 'session' },
        'settings.general.item': { kind: 'list', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    }, (() => null) as never)

    const current = catalog()
    const readySkill: SkillItem = { ...current.skills.items[0]!, id: 'skill-ready', name: 'weekly-report', installed: true, enabled: true, readiness: { state: 'ready', checkedAt: 1, reasons: [] } }
    const blockedEmail: SkillItem = { ...current.skills.items[0]!, id: 'skill-email', name: 'email', installed: true, enabled: true, readiness: { state: 'blocked', checkedAt: 1, reasons: [{ kind: 'missing-config', message: 'Configure email' }] } }
    const disabledSkill: SkillItem = { ...current.skills.items[0]!, id: 'skill-disabled', name: 'paused-skill', installed: true, enabled: false, readiness: { state: 'ready', checkedAt: 1, reasons: [] } }
    current.skills.items = [readySkill, blockedEmail, disabledSkill]

    const sessionCtx = new Context()
    const sink = vi.fn(async () => ({ kind: 'success' as const }))
    const triggers: InputTriggerController = {
      launcher: createSnapshotStore<string | null>(null),
      lexicon: createSnapshotStore<ReadonlyMap<'/' | '@', readonly string[]>>(new Map()),
      track: () => {},
      arbitrate: () => 'pass',
      onSpace: () => false,
      serializeReference: async (_source, ref) => capabilityClipboardText(ref),
      adjudicate: async () => undefined,
      openReference: () => false,
      toggleSource: () => {},
    }
    const input = new SessionInputShell({
      actx: sessionCtx,
      defaultSink: sink,
      inputTriggers: () => triggers,
      commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: token => token },
    })
    const focusSpy = vi.spyOn(input, 'focus')
    disposers.push(() => { input.dispose(); void sessionCtx.fiber.dispose() })

    const selectPanel = vi.fn()
    const startSession = vi.fn((_workspaceId?: string, opts?: { prompt?: string; reuseBlank?: boolean; whenDraftExists?: string; onPrepared?: (id: string) => void }) => {
      opts?.onPrepared?.('session-new-1')
    })
    const cleanups: Array<() => void> = []
    let providedNav: { open(tab?: string): void; openStoreSkill(skill: TpcoworkHubSkill): void } | undefined

    const fakeCtx = {
      effect: (fn: () => (() => void) | void) => {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
      on: () => () => {},
      inject: () => () => {},
      provide: (name: string, value: unknown) => {
        if (name === 'toolboxNavigation') providedNav = value as typeof providedNav
      },
      locale: {
        register: () => () => {},
        bind: () => t,
      },
      layout: { selectPanel },
      sessions: {
        binding: (id: string) => (id === 'session-new-1' ? { sessionId: id, ctx: sessionCtx } : undefined),
        subagentAddress: () => undefined,
      },
      uiWorkspace: { startSession, pickDirectory: async () => null },
      commandUi: {
        register: () => () => {},
        popupFor: () => ({ state: createSnapshotStore({ open: false }) }),
      },
      conversation: { input: { for: () => input } },
      inputTriggers: {
        registerSource: () => () => {},
        registerPresenter: () => () => {},
      },
      slots: {
        register: core.register.bind(core),
        inject: (_name: string, fn: () => () => void) => cleanups.push(fn()),
      },
      remote: {
        $stream: () => ({
          async *[Symbol.asyncIterator]() {},
          dispose: async () => {},
        }),
        toolbox: { describe: async () => ({ ok: true, value: { version: '1', modules: { skills: true, mcp: true, teams: true, tpcoworkhub: true }, initialization: { state: 'ready', failures: [] } } }) },
        toolboxChanges: { watch: async () => ({}) },
        toolboxSkills: { inventory: async () => ({ ok: true, value: current.skills }) },
        toolboxMcp: { inventory: async () => ({ ok: true, value: current.mcp }) },
        toolboxTeams: { inventory: async () => ({ ok: true, value: current.teams }) },
        toolboxTasks: {
          selection: async () => ({ ok: true, value: current }),
          context: async () => ({ ok: true, value: null }),
        },
        toolboxTpcoworkHub: {
          popular: async () => ({ ok: true, value: { items: [], updatedAt: Date.now() } }),
        },
      },
    } as unknown as Context

    registerToolboxUi(fakeCtx)
    disposers.push(() => { cleanups.reverse().forEach(fn => fn()) })

    const brandEntries = core.entriesOfSlot('sidebar.brand.actions')
    expect(brandEntries).toHaveLength(1)
    expect(brandEntries[0]?.component).toBe(HotSkills)

    const injected = (brandEntries[0]!.inject as () => Record<string, unknown>)()
    const useInstalledSkill = injected.useInstalledSkill as (skill: SkillItem) => { started: boolean }
    const toolboxStore = (injected.hooks as { toolbox: { getSnapshot(): ToolboxState } }).toolbox

    // 1. Ready skill starts fresh independent session with skill reference & selection, focused and never submitted.
    expect(useInstalledSkill(readySkill)).toEqual({ started: true })
    expect(startSession).toHaveBeenCalledWith(undefined, expect.objectContaining({
      prompt: '',
      reuseBlank: false,
      whenDraftExists: 'replace',
      onPrepared: expect.any(Function),
    }))
    await waitFor(() => expect(toolboxStore.getSnapshot().choices['session-new-1']?.draft.skillIds).toEqual(['skill-ready']))
    expect(input.state.getSnapshot().occurrences.some(item => item.source === 'toolbox-capabilities' && item.ref.includes('skill-ready'))).toBe(true)
    expect(focusSpy).toHaveBeenCalled()
    expect(sink).not.toHaveBeenCalled()

    // 2. Blocked email skill degrades smoothly to Toolbox Skills EmailSetup with notice.
    expect(useInstalledSkill(blockedEmail)).toEqual({ started: false })
    expect(selectPanel).toHaveBeenCalledWith('toolbox')
    expect(toolboxStore.getSnapshot().tab).toBe('skills')
    expect(toolboxStore.getSnapshot().pendingLocalSkill).toEqual({
      id: 'skill-email',
      mode: 'email',
      notice: expect.stringContaining('configuration'),
    })

    // 3. Disabled skill degrades smoothly to Toolbox Skills Detail with notice.
    expect(useInstalledSkill(disabledSkill)).toEqual({ started: false })
    expect(toolboxStore.getSnapshot().pendingLocalSkill).toEqual({
      id: 'skill-disabled',
      mode: 'detail',
      notice: expect.stringContaining('disabled'),
    })

    // 4. toolboxNavigation.openStoreSkill sets pendingStoreSkill and opens toolbox panel.
    const storeItem = makePopularSkill(9)
    providedNav?.openStoreSkill(storeItem)
    expect(toolboxStore.getSnapshot().tab).toBe('tpcoworkhub')
    expect(toolboxStore.getSnapshot().pendingStoreSkill).toEqual(storeItem)
  })
})
