import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import React from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import {
  SESSION_SEARCH_ACTIVE_HIGHLIGHT,
  SESSION_SEARCH_HIGHLIGHT,
  applySessionSearchHighlights,
  clearSessionSearchHighlights,
  createSessionSearchControl,
  createSessionSearchRegistry,
  escapeRegExpLiteral,
  findSessionSearchMatches,
  isSessionSearchShortcut,
} from '../src/session-search.js'

const h = React.createElement
const SessionSearchControl = createSessionSearchControl(React, createPortal, primitives)
const zhLabels = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/zh.json'), 'utf8')).ui
const enLabels = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/en.json'), 'utf8')).ui
const makeT = (dict: Record<string, string>) => (key: string) => dict[key] ?? key

class FakeHighlight extends Set<Range> {
  priority = 0
  constructor(...ranges: Range[]) {
    super(ranges)
  }
}

let highlightRegistry: Map<string, FakeHighlight>

beforeEach(() => {
  highlightRegistry = new Map()
  vi.stubGlobal('CSS', { highlights: highlightRegistry })
  vi.stubGlobal('Highlight', FakeHighlight)
})

afterEach(() => {
  cleanup()
  clearSessionSearchHighlights(highlightRegistry)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.platform
  delete document.documentElement.dataset.tpcoworkShortcutRecording
})

function keyEvent(code: string, init: Partial<KeyboardEvent> = {}) {
  return {
    code, key: code === 'KeyF' ? 'f' : '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    isComposing: false, keyCode: 0, ...init,
  } as KeyboardEvent
}

function SessionHarness({
  sessionId = 'session-1',
  phase = 'active',
  locale = 'zh',
  registry,
  children,
}: {
  sessionId?: string
  phase?: 'active' | 'hero'
  locale?: 'zh' | 'en'
  registry: ReturnType<typeof createSessionSearchRegistry>
  children?: React.ReactNode
}) {
  const t = makeT(locale === 'en' ? enLabels : zhLabels)
  return h('div', { 'data-phase': phase },
    h('aside', { 'data-testid': 'left-sidebar' }, 'Alpha sidebar item'),
    h('header', null,
      h('span', null, 'Alpha header title'),
      h('div', { 'data-header-utilities': '' },
        h(SessionSearchControl, { sessionId, registry, shortcuts: undefined, t })),
      h('div', { 'data-conversation-header-corner': '' },
        h('button', { type: 'button', 'data-sidebar-right-expand': '' }, 'Expand'))),
    h('div', { 'data-conversation-content': '', 'data-conversation-session': sessionId, 'data-content-phase': phase },
      h('div', { 'data-conversation-scroll': '' },
        h('div', { 'data-chat-flow': '' }, children),
        h('div', { 'data-composer-seat': '' },
          h('textarea', { 'data-testid': 'composer-textarea', defaultValue: 'Alpha composer draft' }),
          h('span', null, 'Alpha composer hint'))),
      h('aside', { className: 'tpcowork-task-panel' }, 'Alpha task card')),
    h('aside', { 'data-sidebar-right-panel': 'push' }, 'Alpha file explorer'))
}

describe('session search pure helpers', () => {
  it('escapes regex metacharacters and matches Ctrl+F / Cmd+F per platform', () => {
    expect(escapeRegExpLiteral('a(b)[c]*+?^$.|\\{1}')).toBe('a\\(b\\)\\[c\\]\\*\\+\\?\\^\\$\\.\\|\\\\\\{1\\}')
    // Windows / Linux: Ctrl+F only
    expect(isSessionSearchShortcut(keyEvent('KeyF', { ctrlKey: true }), false)).toBe(true)
    expect(isSessionSearchShortcut(keyEvent('KeyF', { metaKey: true }), false)).toBe(false)
    // macOS: both Ctrl+F and Cmd+F (Meta+F)
    expect(isSessionSearchShortcut(keyEvent('KeyF', { ctrlKey: true }), true)).toBe(true)
    expect(isSessionSearchShortcut(keyEvent('KeyF', { metaKey: true }), true)).toBe(true)
    // Reject extra modifiers, both modifiers, IME composition, and other keys
    expect(isSessionSearchShortcut(keyEvent('KeyF', { ctrlKey: true, metaKey: true }), true)).toBe(false)
    expect(isSessionSearchShortcut(keyEvent('KeyF', { ctrlKey: true, shiftKey: true }), false)).toBe(false)
    expect(isSessionSearchShortcut(keyEvent('KeyF', { ctrlKey: true, altKey: true }), false)).toBe(false)
    expect(isSessionSearchShortcut(keyEvent('KeyF', { ctrlKey: true, isComposing: true }), false)).toBe(false)
    expect(isSessionSearchShortcut(keyEvent('KeyF', { ctrlKey: true, keyCode: 229 }), false)).toBe(false)
    expect(isSessionSearchShortcut(keyEvent('KeyK', { ctrlKey: true }), false)).toBe(false)
  })

  it('finds case-insensitive Chinese, English, regex literals, inline spans, and excludes hidden/chrome subtrees', () => {
    const flow = document.createElement('div')
    flow.innerHTML = [
      '<div data-chat-flow-key="u1"><p>搜索 <strong>Alpha</strong> 和 [test]*(x)+\\y</p></div>',
      '<div data-chat-flow-key="a1">',
      '  <div data-code-block-banner><span>ts</span><button>Copy alpha</button></div>',
      '  <pre><code><span class="line"><span>const</span><span> alphaVal = 1;</span></span>\n<span class="line"><span>beta();</span></span></code></pre>',
      '  <div hidden="until-found">collapsed alpha reasoning</div>',
      '  <div style="display:none">hidden alpha block</div>',
      '  <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0px, 0px, 0px, 0px)">sr-only alpha</span>',
      '  <div data-clock="end"><span>alpha clock</span></div>',
      '  <div class="expanded-reasoning"><p>展开的思考：ALPHA 说明</p></div>',
      '</div>',
      '<div data-chat-flow-key="u2"><p>foo</p><p>bar</p></div>',
    ].join('')
    document.body.appendChild(flow)
    try {
      const alphaMatches = findSessionSearchMatches(flow, 'alpha')
      expect(alphaMatches.map(m => m.range.toString())).toEqual(['Alpha', 'alpha', 'ALPHA'])

      // Cross-span match inside syntax-highlighted code block
      const codeMatches = findSessionSearchMatches(flow, 'const alphaVal')
      expect(codeMatches).toHaveLength(1)
      expect(codeMatches[0].range.toString()).toBe('const alphaVal')

      // Block boundary prevents cross-paragraph concatenation
      expect(findSessionSearchMatches(flow, 'foobar')).toEqual([])

      // Regex special characters match literally without throwing
      const literalMatches = findSessionSearchMatches(flow, '[test]*(x)+\\y')
      expect(literalMatches).toHaveLength(1)
      expect(literalMatches[0].range.toString()).toBe('[test]*(x)+\\y')

      // Chinese match inside expanded reasoning
      const zhMatches = findSessionSearchMatches(flow, '展开的思考')
      expect(zhMatches).toHaveLength(1)

      // Highlight registry splits passive (priority 1) and active (priority 2) without mutating DOM
      const snapshotHtml = flow.innerHTML
      applySessionSearchHighlights(alphaMatches, 1, highlightRegistry, FakeHighlight)
      expect(highlightRegistry.get(SESSION_SEARCH_HIGHLIGHT)?.size).toBe(2)
      expect(highlightRegistry.get(SESSION_SEARCH_HIGHLIGHT)?.priority).toBe(1)
      expect(highlightRegistry.get(SESSION_SEARCH_ACTIVE_HIGHLIGHT)?.size).toBe(1)
      expect(highlightRegistry.get(SESSION_SEARCH_ACTIVE_HIGHLIGHT)?.priority).toBe(2)
      expect(flow.innerHTML).toBe(snapshotHtml)

      clearSessionSearchHighlights(highlightRegistry)
      expect(highlightRegistry.size).toBe(0)
    } finally {
      flow.remove()
    }
  })
})

describe('session search control and shortcut boundaries', () => {
  it('opens via button and Ctrl+F / Meta+F, navigates cyclically, handles no-results, and restores focus on Esc', () => {
    document.documentElement.dataset.platform = 'darwin'
    const registry = createSessionSearchRegistry(primitives.modalSelector)
    const unlisten = registry.listen(window, true)
    try {
      const view = render(h(SessionHarness, { registry },
        h('div', { 'data-chat-flow-key': 'm1' }, h('p', null, 'Alpha first match')),
        h('div', { 'data-chat-flow-key': 'm2' }, h('p', null, 'Second alpha hit and ALPHA third'))))

      const composer = view.getByTestId('composer-textarea') as HTMLTextAreaElement
      composer.focus()
      expect(document.activeElement).toBe(composer)

      // Ctrl+F on macOS opens search bar, prevents default, and focuses input
      const ctrlF = new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      act(() => { window.dispatchEvent(ctrlF) })
      expect(ctrlF.defaultPrevented).toBe(true)
      const input = view.getByTestId('session-search-input') as HTMLInputElement
      expect(document.activeElement).toBe(input)

      // Typing matches ONLY inside [data-chat-flow], strictly excluding sidebar/header/composer/rightbar/task-panel
      fireEvent.change(input, { target: { value: 'alpha' } })
      expect(view.getByTestId('session-search-count').textContent).toBe('1 / 3')
      expect(highlightRegistry.get(SESSION_SEARCH_HIGHLIGHT)?.size).toBe(2)
      expect(highlightRegistry.get(SESSION_SEARCH_ACTIVE_HIGHLIGHT)?.size).toBe(1)

      // Enter / Shift+Enter wrap cyclically
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(view.getByTestId('session-search-count').textContent).toBe('2 / 3')
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(view.getByTestId('session-search-count').textContent).toBe('3 / 3')
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(view.getByTestId('session-search-count').textContent).toBe('1 / 3')
      fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
      expect(view.getByTestId('session-search-count').textContent).toBe('3 / 3')

      // Meta+F while already open refocuses input and selects all existing text
      const prevBtn = view.getByTestId('session-search-prev')
      prevBtn.focus()
      const metaF = new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', metaKey: true, bubbles: true, cancelable: true })
      act(() => { window.dispatchEvent(metaF) })
      expect(metaF.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(input)
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe('alpha'.length)

      // No matches shows 0 / 0 + localized empty notice and disables nav buttons
      fireEvent.change(input, { target: { value: 'nonexistent-keyword' } })
      expect(view.getByTestId('session-search-count').textContent).toBe('0 / 0')
      expect(view.getByTestId('session-search-empty').textContent).toBe('未找到匹配内容')
      expect((view.getByTestId('session-search-prev') as HTMLButtonElement).disabled).toBe(true)
      expect((view.getByTestId('session-search-next') as HTMLButtonElement).disabled).toBe(true)
      expect(highlightRegistry.size).toBe(0)

      // Clear button empties query and retains focus on input
      fireEvent.click(view.getByTestId('session-search-clear'))
      expect(input.value).toBe('')
      expect(view.queryByTestId('session-search-count')).toBeNull()
      expect(document.activeElement).toBe(input)

      // Esc closes bar, clears highlights, and restores focus to composer
      fireEvent.change(input, { target: { value: 'alpha' } })
      expect(highlightRegistry.size).toBe(2)
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(view.queryByTestId('session-search-bar')).toBeNull()
      expect(highlightRegistry.size).toBe(0)
      expect(document.activeElement).toBe(composer)

      // Header button opens and toggles closed
      const trigger = view.getByTestId('session-search-trigger')
      fireEvent.click(trigger)
      expect(view.getByTestId('session-search-bar')).toBeTruthy()
      expect(trigger.getAttribute('aria-pressed')).toBe('true')
      fireEvent.click(trigger)
      expect(view.queryByTestId('session-search-bar')).toBeNull()
      expect(trigger.getAttribute('aria-pressed')).toBe('false')
    } finally {
      unlisten()
      registry.dispose()
    }
  })

  it('resets state and clears highlights on session switch, and live-updates debounced streaming content', async () => {
    vi.useFakeTimers()
    const registry = createSessionSearchRegistry(primitives.modalSelector)
    const view = render(h(SessionHarness, { sessionId: 'session-a', registry },
      h('div', { 'data-chat-flow-key': 'm1' }, h('p', null, 'Stream alpha'))))

    fireEvent.click(view.getByTestId('session-search-trigger'))
    const input = view.getByTestId('session-search-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'alpha' } })
    expect(view.getByTestId('session-search-count').textContent).toBe('1 / 1')

    // Simulate streaming append into [data-chat-flow]
    const flow = view.container.querySelector('[data-chat-flow]')!
    const streamed = document.createElement('p')
    streamed.textContent = 'More alpha tokens arriving'
    await act(async () => {
      flow.appendChild(streamed)
      await Promise.resolve()
      vi.advanceTimersByTime(150)
    })
    expect(view.getByTestId('session-search-count').textContent).toBe('1 / 2')

    // Switch to another session: clears highlights and closes/resets search state
    view.rerender(h(SessionHarness, { sessionId: 'session-b', registry },
      h('div', { 'data-chat-flow-key': 'm1' }, h('p', null, 'Fresh session beta'))))
    expect(view.queryByTestId('session-search-bar')).toBeNull()
    expect(highlightRegistry.size).toBe(0)
    registry.dispose()
  })

  it('does not hijack Ctrl+F on hero phase, behind a modal dialog, during shortcut recording, or inside terminal', () => {
    const registry = createSessionSearchRegistry(primitives.modalSelector)
    const unlisten = registry.listen(window, false)
    try {
      // Hero (non-active) session
      const view = render(h(SessionHarness, { phase: 'hero', registry }))
      const heroEvent = new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      act(() => { window.dispatchEvent(heroEvent) })
      expect(heroEvent.defaultPrevented).toBe(false)
      expect(view.queryByTestId('session-search-bar')).toBeNull()

      // Active session blocked by foreground modal dialog (e.g., Settings or LoginGate)
      view.rerender(h(React.Fragment, null,
        h(SessionHarness, { phase: 'active', locale: 'en', registry },
          h('div', { 'data-chat-flow-key': 'm1' }, h('p', null, 'Alpha'))),
        h('div', { role: 'dialog', 'aria-modal': 'true' }, 'Settings')))
      const modalEvent = new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      act(() => { window.dispatchEvent(modalEvent) })
      expect(modalEvent.defaultPrevented).toBe(false)
      expect(view.queryByTestId('session-search-bar')).toBeNull()

      // Active session without modal, but shortcut recording active
      view.rerender(h(SessionHarness, { phase: 'active', locale: 'en', registry },
        h('div', { 'data-chat-flow-key': 'm1' }, h('p', null, 'Alpha'))))
      document.documentElement.dataset.tpcoworkShortcutRecording = ''
      const recEvent = new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      act(() => { window.dispatchEvent(recEvent) })
      expect(recEvent.defaultPrevented).toBe(false)
      delete document.documentElement.dataset.tpcoworkShortcutRecording

      // Target inside xterm terminal
      const xterm = document.createElement('div')
      xterm.className = 'xterm'
      const termInput = document.createElement('textarea')
      xterm.appendChild(termInput)
      document.body.appendChild(xterm)
      const termEvent = new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      act(() => { termInput.dispatchEvent(termEvent) })
      expect(termEvent.defaultPrevented).toBe(false)
      xterm.remove()

      // Normal active session opens with English copy
      const okEvent = new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      act(() => { window.dispatchEvent(okEvent) })
      expect(okEvent.defaultPrevented).toBe(true)
      const enBar = view.getByTestId('session-search-bar')
      expect(within(enBar).getByPlaceholderText('Search in session…')).toBeTruthy()
      fireEvent.change(within(enBar).getByTestId('session-search-input'), { target: { value: 'missing' } })
      expect(within(enBar).getByTestId('session-search-empty').textContent).toBe('No matches found')
    } finally {
      unlisten()
      registry.dispose()
    }
  })
})
