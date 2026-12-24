// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import { SessionInputShell } from '../../../../deepseek-harness/packages/client/ui-conversation/src/client/input/facade.ts'
import type { InputTriggerController, InputZone } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ToolboxModel } from '../src/client/model.ts'
import { bindInlineCapabilities, capabilityClipboardText } from '../src/ui/inline-capabilities.ts'
import { prepareSuggestion, upgradeSuggestionWithSkill } from '../src/ui/suggestions/prepare.ts'
import { suggestions, suggestionSkillLabel } from '../src/ui/suggestions/catalog.ts'
import { Suggestions, SuggestionsSetting } from '../src/ui/suggestions/Suggestions.tsx'
import { createSuggestionPreferences } from '../src/ui/suggestions/preferences.ts'
import { registerSuggestions, SuggestionsDock } from '../src/ui/suggestions/register.tsx'
import { registerToolboxUi } from '../src/ui/index.tsx'
import { createSettingsShellStore } from '../../../../deepseek-harness/packages/client/ui-settings-general/src/client/shell-store.ts'
import { catalog, t } from './ui-fixture.ts'

const dispose: Array<() => void> = []
afterEach(() => { cleanup(); dispose.splice(0).forEach(fn => fn()); localStorage.clear(); vi.useRealTimers() })

it('extends native list slots without redeclaring or replacing the composer and disposes cleanly', () => {
  const core = new SlotCore()
  core.register({ name: 'root', children: {
    'conversation.input.dock': { kind: 'list', scope: 'session' },
    'settings.general.item': { kind: 'list', scope: 'root' },
    'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' },
  } }, (() => null) as never)
  const NativeComposer = () => null
  core.register({ name: 'conversation.composer.bar', children: {
    'conversation.input.attachments': { kind: 'single', scope: 'session' },
  } } as never, NativeComposer as never)
  const cleanups: Array<() => void> = []
  const ctx = { effect: (fn: () => () => void) => cleanups.push(fn()), slots: {
    register: core.register.bind(core), inject: (_name: string, fn: () => () => void) => cleanups.push(fn()),
  } } as unknown as Context
  expect(() => registerSuggestions(ctx, { t, prepare: async () => ({ kind: 'ready' }) })).not.toThrow()
  expect(core.entriesOfSlot('conversation.composer.bar').map(entry => entry.component)).toEqual([NativeComposer])
  expect(core.entriesOfSlot('conversation.input.dock')).toHaveLength(1)
  cleanups.reverse().forEach(fn => fn())
  expect(core.entriesOfSlot('conversation.input.dock')).toHaveLength(0)
  expect(core.entriesOfSlot('settings.general.item')).toHaveLength(0)
})

it('renders below the owning native editor and disappears when that pane becomes active', async () => {
  const preferences = createSuggestionPreferences(); dispose.push(preferences.dispose)
  const session = { sessionId: 's1', blank: true, openState: 'open', running: false, awaitingFirstTurn: false, pendingSubmissions: [] } as unknown as InputZone['session']
  function Pane({ id, phase }: { id: string; phase: string }) {
    return React.createElement('div', { 'data-conversation-content': '', 'data-content-phase': phase, 'data-testid': id },
      React.createElement('div', { 'data-composer-seat': '' }, React.createElement('div', { 'data-stack': '' },
        React.createElement('div', { 'data-slot': 'conversation.input.dock', style: { display: 'contents' } },
          React.createElement(SuggestionsDock, { session: { ...session, sessionId: id } as InputZone['session'], input: { phase: 'plain' } as InputZone['input'], preferences, t, prepare: async () => ({ kind: 'ready' }) })),
        React.createElement('div', { 'data-native-editor': '', 'data-slot': 'conversation.composer.bar', style: { display: 'contents' } },
          React.createElement('div', {}, React.createElement('div', { 'data-composer-dock': '' }))))))
  }
  const view = (phase: string) => React.createElement(React.Fragment, null, React.createElement(Pane, { id: 'first', phase }), React.createElement(Pane, { id: 'second', phase: 'active' }))
  const result = render(view('hero'))
  const section = await within(screen.getByTestId('first')).findByTestId('task-suggestions')
  for (const card of section.querySelectorAll('[data-suggested-task]')) {
    expect(card.querySelector('.tp-suggestion-copy strong')?.textContent).toBeTruthy()
    expect(card.querySelector('.tp-suggestion-copy span')?.textContent).toBeTruthy()
  }
  expect([...section.querySelectorAll('[data-suggested-task]')].map(el => el.getAttribute('data-suggested-task'))).toEqual([
    'disk', 'email-digest', 'presentation',
  ])
  expect(section.previousElementSibling?.hasAttribute('data-native-editor')).toBe(true)
  expect(within(screen.getByTestId('second')).queryByTestId('task-suggestions')).toBeNull()
  result.rerender(view('active'))
  await waitFor(() => expect(screen.queryByTestId('task-suggestions')).toBeNull())
  result.rerender(view('hero'))
  await screen.findByTestId('task-suggestions')
  result.unmount()
  expect(screen.queryByTestId('task-suggestions')).toBeNull()
})

function fixture() {
  const ctx = new Context()
  const model = new ToolboxModel({} as ConstructorParameters<typeof ToolboxModel>[0])
  const current = catalog()
  current.skills.items.push(
    { ...current.skills.items[0]!, id: 'pptx', name: 'office-pptx' },
    { ...current.skills.items[0]!, id: 'skill:email', name: 'email', origin: 'bundled' },
  )
  model.state.update(state => { state.choices.s1 = { draft: { expectedRevision: current.revision, team: null, skillIds: [], mcpIds: [] }, catalog: current, phase: 'draft', context: null, unavailable: false } })
  const sink = vi.fn(async () => ({ kind: 'success' as const }))
  const triggers: InputTriggerController = { launcher: createSnapshotStore<string | null>(null), lexicon: createSnapshotStore<ReadonlyMap<'/' | '@', readonly string[]>>(new Map()),
    track: () => {}, arbitrate: () => 'pass', onSpace: () => false, serializeReference: async (_source, ref) => capabilityClipboardText(ref),
    adjudicate: async () => undefined, openReference: () => false, toggleSource: () => {} }
  const input = new SessionInputShell({ actx: ctx, defaultSink: sink, inputTriggers: () => triggers,
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: token => token } })
  const unbind = bindInlineCapabilities(model, 's1', input, createSnapshotStore({ open: false }), name => suggestionSkillLabel(name, t))
  dispose.push(() => { unbind(); input.dispose(); model.dispose(); void ctx.fiber.dispose() })
  return { input, model, sink, sessionId: 's1', t, loadChoice: async () => {}, signal: new AbortController().signal, item: suggestions[2]! }
}

it('replaces prose with one native presentation reference, keeps its canonical skill and never sends', async () => {
  const f = fixture()
  f.input.setDraft('Old editable draft')
  expect(await prepareSuggestion(f)).toEqual({ kind: 'ready' })
  await waitFor(() => expect(f.input.snapshot.occurrences).toHaveLength(1))
  expect(f.input.snapshot.draft).not.toContain('Old editable draft')
  expect(f.input.snapshot.occurrences[0]).toMatchObject({ label: 'Presentations', clipboardText: '$office-pptx', appearance: 'skill' })
  expect(f.model.state.getSnapshot().choices.s1?.draft.skillIds).toEqual(['pptx'])
  await prepareSuggestion(f)
  await waitFor(() => expect(f.input.snapshot.occurrences).toHaveLength(1))
  expect(f.sink).not.toHaveBeenCalled()
  await prepareSuggestion({ ...f, item: suggestions[0]! })
  await waitFor(() => expect(f.input.snapshot.occurrences).toHaveLength(0))
  expect(f.model.state.getSnapshot().choices.s1?.draft.skillIds).toEqual([])
  expect(f.sink).not.toHaveBeenCalled()
})

it('inserts Office Email chip directly with no popover when email skill is ready', async () => {
  const f = fixture()
  const preferences = createSuggestionPreferences(); dispose.push(preferences.dispose)
  render(React.createElement(Suggestions, {
    sessionId: f.sessionId,
    disabled: false,
    preferences,
    t,
    prepare: (sessionId, item, signal) => prepareSuggestion({ ...f, sessionId, item, signal }),
  }))
  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  await waitFor(() => expect(f.input.snapshot.occurrences).toHaveLength(1))
  expect(f.input.snapshot.occurrences[0]).toMatchObject({ label: 'Office Email', clipboardText: '$email', appearance: 'skill' })
  expect(f.model.state.getSnapshot().choices.s1?.draft.skillIds).toEqual(['skill:email'])
  expect(screen.queryByTestId('suggestion-popover')).toBeNull()
  expect(f.sink).not.toHaveBeenCalled()
})

it('guides unconfigured email via anchored popover, opens Mail & Phone with returnToDraft, and auto-attaches chip when returning from Settings', async () => {
  const f = fixture()
  const preferences = createSuggestionPreferences(); dispose.push(preferences.dispose)
  let emailConfigured = false
  f.model.state.update(state => {
    const email = state.choices.s1!.catalog!.skills.items.find(skill => skill.id === 'skill:email')!
    email.readiness = { state: 'blocked', reasons: [{ code: 'needs-configuration', message: 'Configure email' }] }
  })
  const loadChoice = vi.fn(async () => {
    f.model.state.update(state => {
      const email = state.choices.s1!.catalog!.skills.items.find(skill => skill.id === 'skill:email')!
      email.readiness = emailConfigured
        ? { state: 'ready', reasons: [] }
        : { state: 'blocked', reasons: [{ code: 'needs-configuration', message: 'Configure email' }] }
    })
  })
  const listeners = new Set<(open: boolean) => void>()
  const emitSettingsOpen = (open: boolean) => { for (const fn of listeners) fn(open) }
  const openEmailSettings = vi.fn(() => { emitSettingsOpen(true); return true })

  render(React.createElement(Suggestions, {
    sessionId: f.sessionId,
    disabled: false,
    preferences,
    t,
    prepare: (sessionId, item, signal) => prepareSuggestion({ ...f, sessionId, item, signal, loadChoice }),
    upgradeSuggestion: (sessionId, item, expectedDraftRev, expectedPlainText, signal) =>
      upgradeSuggestionWithSkill({ ...f, sessionId, item, expectedDraftRev, expectedPlainText, signal, loadChoice }),
    openEmailSettings,
    subscribeSettingsOpen: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }))

  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  const popover = await screen.findByTestId('suggestion-popover')
  expect(popover.getAttribute('data-popover-kind')).toBe('needs-email-config')
  expect(popover.textContent).toContain(t('suggestionEmailConfigHint'))
  expect(f.input.snapshot.draft).toContain('Office Email')
  expect(f.input.snapshot.occurrences).toHaveLength(0)

  fireEvent.click(screen.getByTestId('suggestion-popover-action'))
  expect(openEmailSettings).toHaveBeenCalledExactlyOnceWith({ returnToDraft: true })
  expect(screen.queryByTestId('suggestion-popover')).toBeNull()

  // Simulate user saving email config in Settings and closing Settings
  emailConfigured = true
  act(() => { emitSettingsOpen(false) })

  await waitFor(() => expect(f.input.snapshot.occurrences).toHaveLength(1))
  expect(f.input.snapshot.occurrences[0]).toMatchObject({ label: 'Office Email', clipboardText: '$email', appearance: 'skill' })
  expect(f.model.state.getSnapshot().choices.s1?.draft.skillIds).toEqual(['skill:email'])
  const readyPopover = await screen.findByTestId('suggestion-popover')
  expect(readyPopover.getAttribute('data-popover-kind')).toBe('ready')
  expect(readyPopover.textContent).toContain(t('suggestionEmailReadyHint'))
  // Ready toast auto-dismisses after 2000ms
  await waitFor(() => expect(screen.queryByTestId('suggestion-popover')).toBeNull(), { timeout: 3000 })
  expect(f.sink).not.toHaveBeenCalled()
})

it('does not overwrite a user-edited draft when returning from Settings after saving email config', async () => {
  const f = fixture()
  const preferences = createSuggestionPreferences(); dispose.push(preferences.dispose)
  let emailConfigured = false
  f.model.state.update(state => {
    const email = state.choices.s1!.catalog!.skills.items.find(skill => skill.id === 'skill:email')!
    email.readiness = { state: 'blocked', reasons: [{ code: 'needs-configuration', message: 'Configure email' }] }
  })
  const loadChoice = vi.fn(async () => {
    f.model.state.update(state => {
      const email = state.choices.s1!.catalog!.skills.items.find(skill => skill.id === 'skill:email')!
      email.readiness = emailConfigured
        ? { state: 'ready', reasons: [] }
        : { state: 'blocked', reasons: [{ code: 'needs-configuration', message: 'Configure email' }] }
    })
  })
  const listeners = new Set<(open: boolean) => void>()
  const emitSettingsOpen = (open: boolean) => { for (const fn of listeners) fn(open) }
  const openEmailSettings = vi.fn(() => { emitSettingsOpen(true); return true })

  render(React.createElement(Suggestions, {
    sessionId: f.sessionId,
    disabled: false,
    preferences,
    t,
    prepare: (sessionId, item, signal) => prepareSuggestion({ ...f, sessionId, item, signal, loadChoice }),
    upgradeSuggestion: (sessionId, item, expectedDraftRev, expectedPlainText, signal) =>
      upgradeSuggestionWithSkill({ ...f, sessionId, item, expectedDraftRev, expectedPlainText, signal, loadChoice }),
    openEmailSettings,
    subscribeSettingsOpen: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }))

  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  await screen.findByTestId('suggestion-popover')
  // User manually edits the draft before leaving for Settings
  f.input.setDraft('My custom edited email request')
  fireEvent.click(screen.getByTestId('suggestion-popover-action'))
  emailConfigured = true
  act(() => { emitSettingsOpen(false) })

  await new Promise(resolve => setTimeout(resolve, 30))
  expect(f.input.snapshot.draft).toBe('My custom edited email request')
  expect(f.input.snapshot.occurrences).toHaveLength(0)
  expect(screen.queryByTestId('suggestion-popover')).toBeNull()
})

it('handles disabled email skill inline: transitions to ready chip when configured, or to config guidance when still unconfigured', async () => {
  const f = fixture()
  const preferences = createSuggestionPreferences(); dispose.push(preferences.dispose)
  let emailEnabled = false
  let emailConfigured = false
  const syncEmail = () => {
    f.model.state.update(state => {
      const email = state.choices.s1!.catalog!.skills.items.find(skill => skill.id === 'skill:email')!
      email.enabled = emailEnabled
      email.readiness = emailConfigured
        ? { state: 'ready', reasons: [] }
        : { state: 'blocked', reasons: [{ code: 'needs-configuration', message: 'Configure email' }] }
    })
  }
  syncEmail()
  const loadChoice = vi.fn(async () => { syncEmail() })
  const enableSkill = vi.fn(async () => { emailEnabled = true; syncEmail() })

  render(React.createElement(Suggestions, {
    sessionId: f.sessionId,
    disabled: false,
    preferences,
    t,
    prepare: (sessionId, item, signal) => prepareSuggestion({ ...f, sessionId, item, signal, loadChoice }),
    upgradeSuggestion: (sessionId, item, expectedDraftRev, expectedPlainText, signal) =>
      upgradeSuggestionWithSkill({ ...f, sessionId, item, expectedDraftRev, expectedPlainText, signal, loadChoice }),
    enableSkill,
  }))

  // Case 1: Disabled + unconfigured -> enable transitions in-place to needs-email-config popover
  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  const disabledPopover = await screen.findByTestId('suggestion-popover')
  expect(disabledPopover.getAttribute('data-popover-kind')).toBe('skill-disabled')
  expect(disabledPopover.textContent).toContain(t('suggestionEmailDisabledHint'))
  fireEvent.click(screen.getByTestId('suggestion-popover-action'))
  await waitFor(() => expect(enableSkill).toHaveBeenCalledWith('s1', 'skill:email', f.model.state.getSnapshot().choices.s1!.catalog!.skills.revision))
  await waitFor(() => expect(screen.getByTestId('suggestion-popover').getAttribute('data-popover-kind')).toBe('needs-email-config'))
  expect(f.input.snapshot.occurrences).toHaveLength(0)

  // Case 2: Disabled + already configured -> enable upgrades draft with $email chip & ready toast
  emailEnabled = false
  emailConfigured = true
  syncEmail()
  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  await waitFor(() => expect(screen.getByTestId('suggestion-popover').getAttribute('data-popover-kind')).toBe('skill-disabled'))
  fireEvent.click(screen.getByTestId('suggestion-popover-action'))
  await waitFor(() => expect(f.input.snapshot.occurrences).toHaveLength(1))
  expect(f.input.snapshot.occurrences[0]).toMatchObject({ label: 'Office Email', clipboardText: '$email', appearance: 'skill' })
  await waitFor(() => expect(screen.getByTestId('suggestion-popover').getAttribute('data-popover-kind')).toBe('ready'))
})

it('dismisses the anchored popover silently on outside pointer, Escape, switching card, or Refresh while preserving the plain draft', async () => {
  const f = fixture()
  const preferences = createSuggestionPreferences(); dispose.push(preferences.dispose)
  f.model.state.update(state => {
    const email = state.choices.s1!.catalog!.skills.items.find(skill => skill.id === 'skill:email')!
    email.readiness = { state: 'blocked', reasons: [{ code: 'needs-configuration', message: 'Configure email' }] }
  })
  render(React.createElement('div', null,
    React.createElement('button', { type: 'button', 'data-testid': 'outside' }, 'outside'),
    React.createElement(Suggestions, {
      sessionId: f.sessionId,
      disabled: false,
      preferences,
      t,
      prepare: (sessionId, item, signal) => prepareSuggestion({ ...f, sessionId, item, signal }),
    }),
  ))

  // Outside pointerdown dismisses popover and preserves plain draft
  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  await screen.findByTestId('suggestion-popover')
  const draftAfterClick = f.input.snapshot.draft
  fireEvent.pointerDown(screen.getByTestId('outside'))
  await waitFor(() => expect(screen.queryByTestId('suggestion-popover')).toBeNull())
  expect(f.input.snapshot.draft).toBe(draftAfterClick)

  // Escape dismisses popover
  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  await screen.findByTestId('suggestion-popover')
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByTestId('suggestion-popover')).toBeNull())
  expect(f.input.snapshot.draft).toBe(draftAfterClick)

  // Switching to another suggestion card dismisses popover
  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  await screen.findByTestId('suggestion-popover')
  fireEvent.click(screen.getByText(t('suggestionDiskTitle')))
  await waitFor(() => expect(screen.queryByTestId('suggestion-popover')).toBeNull())
  expect(f.input.snapshot.draft).toBe(t('suggestionDiskPrompt'))

  // Refresh dismisses popover
  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  await screen.findByTestId('suggestion-popover')
  fireEvent.click(screen.getByTestId('suggestions-refresh'))
  await waitFor(() => expect(screen.queryByTestId('suggestion-popover')).toBeNull())
})

it('falls back to gentle status text when email skill has an unexpected error or is missing', async () => {
  const f = fixture()
  const preferences = createSuggestionPreferences(); dispose.push(preferences.dispose)
  f.model.state.update(state => {
    const email = state.choices.s1!.catalog!.skills.items.find(skill => skill.id === 'skill:email')!
    email.readiness = { state: 'error', reasons: [{ code: 'credentials-unavailable', message: 'vault error' }] }
  })
  render(React.createElement(Suggestions, {
    sessionId: f.sessionId,
    disabled: false,
    preferences,
    t,
    prepare: (sessionId, item, signal) => prepareSuggestion({ ...f, sessionId, item, signal }),
  }))
  fireEvent.click(screen.getByText(t('suggestionEmailDigestTitle')))
  expect((await screen.findByRole('status')).textContent).toBe(t('suggestionsUnavailable', { name: 'Office Email' }))
  expect(screen.queryByTestId('suggestion-popover')).toBeNull()
})

it('reports a missing task service without overwriting the draft and prepares the suggestion after module recovery', async () => {
  const f = fixture()
  const current = f.model.state.getSnapshot().choices.s1!.catalog!
  const preferences = createSuggestionPreferences(); dispose.push(preferences.dispose)
  let ready = false
  const ok = <T,>(value: T) => ({ ok: true as const, value })
  const selection = vi.fn(async () => ok(current))
  Object.assign(f.model.remote, {
    toolbox: { describe: async () => ok({ contractVersion: 1, initialization: { state: ready ? 'ready' : 'failed', issues: [] },
      modules: { skills: true, installer: true, mcp: ready, teams: ready, tpcoworkhub: ready }, defaultMcpIds: [] }) },
    toolboxSkills: { inventory: async () => ok(current.skills) },
    toolboxMcp: { inventory: async () => ok(current.mcp) },
    toolboxTeams: { inventory: async () => ok(current.teams) },
    toolboxTasks: { selection, context: async () => ok(null) },
  })
  f.model.state.update(state => { state.choices = {}; state.description = null })
  f.input.setDraft('Keep my current draft')
  render(React.createElement(Suggestions, { sessionId: f.sessionId, disabled: false, preferences, t,
    prepare: (sessionId, item, signal) => prepareSuggestion({ ...f, sessionId, item, signal, loadChoice: () => f.model.loadChoice(sessionId) }),
  }))
  fireEvent.click(screen.getByText(t('suggestionPresentation')))
  expect((await screen.findByRole('status')).textContent).toBe(t('suggestionsFailed'))
  expect(f.input.snapshot.draft).toBe('Keep my current draft')
  expect(selection).not.toHaveBeenCalled()
  ready = true
  await f.model.refresh()
  fireEvent.click(screen.getByText(t('suggestionPresentation')))
  await waitFor(() => expect(f.input.snapshot.occurrences).toHaveLength(1))
  expect(screen.queryByRole('status')).toBeNull()
  expect(f.input.snapshot.occurrences[0]?.clipboardText).toBe('$office-pptx')
  expect(f.sink).not.toHaveBeenCalled()
})

it.each(['edited', 'cancelled'])('does not overwrite a %s draft when skill lookup finishes late', async reason => {
  const f = fixture(), abort = new AbortController()
  let finish!: () => void
  const pending = prepareSuggestion({ ...f, signal: abort.signal, loadChoice: () => new Promise<void>(done => { finish = done }) })
  if (reason === 'edited') f.input.setDraft('User is still writing')
  else abort.abort()
  finish()
  expect(await pending).toEqual({ kind: 'cancelled' })
  expect(f.input.snapshot.occurrences).toHaveLength(0)
  expect(f.model.state.getSnapshot().choices.s1?.draft.skillIds).toEqual([])
  if (reason === 'edited') expect(f.input.snapshot.draft).toBe('User is still writing')
})

it('keeps a disabled presentation skill disabled and fills a plain prompt with an unavailable result', async () => {
  const f = fixture()
  f.model.state.update(state => { state.choices.s1!.catalog!.skills.items.find(skill => skill.id === 'pptx')!.enabled = false })
  expect(await prepareSuggestion(f)).toEqual({ kind: 'unavailable' })
  expect(f.input.snapshot.draft).toContain('Presentations')
  expect(f.input.snapshot.occurrences).toHaveLength(0)
  expect(f.model.state.getSnapshot().choices.s1?.draft.skillIds).toEqual([])
})

it('shows three tasks, rotates only its own pane, cancels pending picks and persists closing with a settings switch', async () => {
  const preferences = createSuggestionPreferences()
  dispose.push(preferences.dispose)
  const prepare = vi.fn(async (_session: string, _item: unknown, _signal: AbortSignal) => ({ kind: 'ready' as const }))
  render(React.createElement(React.Fragment, null,
    React.createElement('div', { 'data-testid': 'first' }, React.createElement(Suggestions, { sessionId: 's1', disabled: false, t, preferences, prepare })),
    React.createElement('div', { 'data-testid': 'second' }, React.createElement(Suggestions, { sessionId: 's2', disabled: false, t, preferences, prepare })),
    React.createElement(SuggestionsSetting, { preferences, t })))
  const first = within(screen.getByTestId('first')), second = within(screen.getByTestId('second'))
  expect(first.getAllByRole('listitem')).toHaveLength(3)
  fireEvent.click(first.getByText('Slides ready to share'))
  await waitFor(() => expect(prepare).toHaveBeenCalledOnce())
  expect(prepare.mock.calls[0]?.[1]).toMatchObject({ skill: 'office-pptx' })
  fireEvent.click(first.getByRole('button', { name: 'Show more' }))
  expect(first.queryByText('Slides ready to share')).toBeNull()
  expect(first.getByText('An editable Word proposal')).toBeTruthy()
  expect(second.getByText('Slides ready to share')).toBeTruthy()
  fireEvent.click(first.getByRole('button', { name: 'Turn off task suggestions?' }))
  const dialog = await screen.findByRole('dialog', { name: 'Turn off task suggestions?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
  expect(screen.queryByTestId('task-suggestions')).toBeNull()
  const restored = createSuggestionPreferences(); dispose.push(restored.dispose)
  expect(restored.state.getSnapshot().enabled).toBe(false)
  fireEvent.click(screen.getByRole('switch', { name: 'Proactive task suggestions' }))
  expect(screen.getAllByTestId('task-suggestions')).toHaveLength(2)
})

it('wires registerToolboxUi settings open/close lifecycle to clear mailPhoneFocus and upgrade untouched email-digest draft', async () => {
  const ctx = new Context()
  const shellHandle = createSettingsShellStore()
  const shellInstance = shellHandle.create()
  const shellStore = { ...shellHandle, create: () => shellInstance }
  const current = catalog()
  current.skills.items.push({
    ...current.skills.items[0]!,
    id: 'skill:email',
    name: 'email',
    origin: 'bundled',
    readiness: { state: 'blocked', reasons: [{ code: 'needs-configuration', message: 'Configure email' }] },
  })
  let emailConfigured = false
  const ok = <T,>(value: T) => ({ ok: true as const, value })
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
    actx: ctx,
    defaultSink: sink,
    inputTriggers: () => triggers,
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: token => token },
  })
  const popup = { state: createSnapshotStore({ open: false }) }
  const cleanups: Array<() => void> = []
  const registeredSlots: Record<string, Array<{ options: Record<string, unknown>; component: React.ComponentType<any> }>> = {}
  const fakeCtx = {
    effect: (fn: () => (() => void) | void) => {
      const off = fn()
      if (typeof off === 'function') cleanups.push(off)
    },
    on: () => () => {},
    get: () => undefined,
    inject: () => {},
    provide: () => {},
    locale: {
      register: () => () => {},
      bind: () => t,
    },
    layout: { selectPanel: vi.fn() },
    uiWorkspace: { startSession: vi.fn(), pickDirectory: vi.fn(async () => null) },
    commandUi: {
      register: () => () => {},
      popupFor: () => popup,
    },
    inputTriggers: {
      registerSource: () => () => {},
      registerPresenter: () => () => {},
    },
    conversation: {
      input: { for: () => input },
    },
    sessions: {
      binding: (id: string) => (id === 's1' ? { sessionId: 's1', ctx: { effect: (fn: () => () => void) => cleanups.push(fn()) } } : undefined),
      subagentAddress: () => undefined,
    },
    slots: {
      entries: (name: string) => (name === 'sidebar.settings' ? [{ store: shellStore }] : []),
      subscribe: () => () => {},
      inject: (_name: string, fn: () => () => void) => { cleanups.push(fn()) },
      register: (options: Record<string, unknown>, component: React.ComponentType<any>) => {
        const slotName = String(options.name)
        ;(registeredSlots[slotName] ??= []).push({ options, component })
        return () => {}
      },
    },
    remote: {
      $stream: () => ({ [Symbol.asyncIterator]: async function* () {}, dispose: async () => {} }),
      toolboxChanges: { watch: async () => ({ [Symbol.asyncIterator]: async function* () {} }) },
      toolbox: {
        describe: async () => ok({
          contractVersion: 1,
          initialization: { state: 'ready', issues: [] },
          modules: { skills: true, installer: true, mcp: true, teams: true, tpcoworkhub: true },
          defaultMcpIds: [],
        }),
      },
      toolboxSkills: { inventory: async () => ok(current.skills) },
      toolboxMcp: { inventory: async () => ok(current.mcp) },
      toolboxTeams: { inventory: async () => ok(current.teams) },
      toolboxTasks: {
        selection: async () => {
          const snapshot = structuredClone(current)
          const email = snapshot.skills.items.find(item => item.id === 'skill:email')!
          email.readiness = emailConfigured
            ? { state: 'ready', reasons: [] }
            : { state: 'blocked', reasons: [{ code: 'needs-configuration', message: 'Configure email' }] }
          return ok(snapshot)
        },
        context: async () => ok(null),
      },
    },
  } as unknown as Context

  registerToolboxUi(fakeCtx)
  dispose.push(() => {
    cleanups.reverse().forEach(fn => fn())
    input.dispose()
    void ctx.fiber.dispose()
  })

  const dockEntry = registeredSlots['conversation.input.dock']?.find(entry => entry.options.id === 'toolbox.task-suggestions')
  expect(dockEntry).toBeTruthy()
  const DockComponent = dockEntry!.component
  const session = { sessionId: 's1', blank: true, openState: 'open', running: false, awaitingFirstTurn: false, pendingSubmissions: [] } as unknown as InputZone['session']
  render(React.createElement('div', { 'data-conversation-content': '', 'data-content-phase': 'hero' },
    React.createElement('div', { 'data-composer-seat': '' }, React.createElement('div', { 'data-stack': '' },
      React.createElement(DockComponent, { session, input: { phase: 'plain' } as InputZone['input'] }),
      React.createElement('div', { 'data-composer-dock': '' })))))

  const emailCard = await screen.findByText(t('suggestionEmailDigestTitle'))
  fireEvent.click(emailCard)
  const popover = await screen.findByTestId('suggestion-popover')
  expect(popover.getAttribute('data-popover-kind')).toBe('needs-email-config')

  fireEvent.click(screen.getByTestId('suggestion-popover-action'))
  expect(shellInstance.getSnapshot()).toEqual({ open: true, activeId: 'mail-phone' })

  emailConfigured = true
  act(() => { shellInstance.actions.close() })

  await waitFor(() => expect(input.snapshot.occurrences).toHaveLength(1))
  expect(input.snapshot.occurrences[0]).toMatchObject({ label: 'Office Email', clipboardText: '$email', appearance: 'skill' })
  const ready = await screen.findByTestId('suggestion-popover')
  expect(ready.getAttribute('data-popover-kind')).toBe('ready')
})
