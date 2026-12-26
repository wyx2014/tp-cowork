import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import {
  ASK_AUTO_CONTINUE_NOTE, GENERAL_CARDS, createGeneralPreferences, generalLayout, installGeneralSettings, markLaterReasoning, watchQuestionAutoContinue,
} from '../src/general-settings.js'

afterEach(() => { cleanup(); vi.useRealTimers() })

it('orders rows card by card with one break between cards and omits developer-tools and current-version from General', () => {
  const { rows, breaks } = generalLayout([['a'], ['b', 'c'], ['d']])
  expect(rows).toEqual({ a: 0, b: 2, c: 3, d: 5 })
  expect(breaks).toEqual([1, 4])
  expect(GENERAL_CARDS.flat()).not.toContain('developer-tools')
  expect(GENERAL_CARDS.flat()).not.toContain('current-version')
  expect(GENERAL_CARDS.flat()).not.toContain('tpcowork-notifications')
  expect(GENERAL_CARDS.flat()).not.toContain('tpcowork-notification-sound')
  expect(generalLayout().rows['developer-tools']).toBeUndefined()
  expect(generalLayout().rows['current-version']).toBeUndefined()
  expect(generalLayout().rows['tpcowork-notifications']).toBeUndefined()
  expect(generalLayout().rows['tpcowork-notification-sound']).toBeUndefined()
})

it('keeps the switches in storage with the reference defaults without a separate followSystemLanguage key', () => {
  const storage = new Map<string, string>([['tpcowork-ask-auto-continue', 'false']])
  const preferences = createGeneralPreferences({ getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value) } })
  expect(preferences.get()).toEqual({ askAutoContinue: false, showReasoning: true, showTodos: false })
  const listener = vi.fn()
  preferences.subscribe(listener)
  preferences.set('showTodos', true)
  expect(listener).toHaveBeenCalledOnce()
  expect(storage.get('tpcowork-show-todos')).toBe('true')
  expect(preferences.get().showTodos).toBe(true)
})

function questionCard(key: string) {
  let waitState = 'counting'
  const listeners = new Set<() => void>()
  return {
    kind: 'question', key, questions: [{ id: 'q1', question: 'Which file?' }, { id: 'q2', question: 'Why?' }],
    answer: vi.fn(async () => {}),
    snapshot: () => ({ waitState, countdown: undefined }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    set(state: string) { waitState = state; for (const listener of listeners) listener() },
  }
}

function sessionStatus() {
  let status = new Map<string, { pendingInteraction?: unknown }>()
  const listeners = new Set<() => void>()
  return {
    uiSession: { sessionStatus: { getSnapshot: () => status, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) } } },
    publish(entries: [string, unknown][]) {
      status = new Map(entries.map(([id, pendingInteraction]) => [id, { pendingInteraction }]))
      for (const listener of listeners) listener()
    },
  }
}

it('continues an untouched question after the window, pausing while it has focus', () => {
  vi.useFakeTimers()
  const status = sessionStatus()
  const card = questionCard('q:1')
  const stop = watchQuestionAutoContinue(status.uiSession, () => true, () => () => {}, 1000)
  status.publish([['one', card]])
  vi.advanceTimersByTime(600)
  card.set('focused')
  vi.advanceTimersByTime(5000)
  expect(card.answer).not.toHaveBeenCalled()
  card.set('counting')
  vi.advanceTimersByTime(399)
  expect(card.answer).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(card.answer).toHaveBeenCalledWith({ answers: [
    { id: 'q1', selected: [], custom: ASK_AUTO_CONTINUE_NOTE }, { id: 'q2', selected: [], custom: ASK_AUTO_CONTINUE_NOTE },
  ] })
  stop()
})

it('leaves edited questions, plan reviews and questions asked while the switch is off waiting', () => {
  vi.useFakeTimers()
  const status = sessionStatus()
  let enabled = true
  const toggles = new Set<() => void>()
  const stop = watchQuestionAutoContinue(status.uiSession, () => enabled, (listener: () => void) => { toggles.add(listener); return () => toggles.delete(listener) }, 1000)
  const edited = questionCard('q:edited')
  const review = { ...questionCard('plan:1'), kind: 'plan-review' }
  const later = questionCard('q:later')
  status.publish([['one', edited], ['two', review], ['three', later]])
  edited.set('editing')
  vi.advanceTimersByTime(500)
  enabled = false
  for (const listener of toggles) listener()
  vi.advanceTimersByTime(5000)
  expect(edited.answer).not.toHaveBeenCalled()
  expect(review.answer).not.toHaveBeenCalled()
  expect(later.answer).not.toHaveBeenCalled()
  stop()
})

it('marks each reasoning row after the first of its Turn', () => {
  document.body.innerHTML = `
    <div data-chat-turn="1"><div data-variant="think" id="a"></div></div>
    <div data-chat-turn="1"><div data-variant="think" id="b"></div></div>
    <div data-chat-turn="2"><div data-variant="think" id="c"></div><div data-variant="think" id="d"></div></div>`
  expect(markLaterReasoning(document).map(row => row.id)).toEqual(['b', 'd'])
  expect([...document.querySelectorAll('[data-tpcowork-later-reasoning]')].map(row => row.id)).toEqual(['b', 'd'])
  document.querySelector('#a')!.remove()
  markLaterReasoning(document)
  expect([...document.querySelectorAll('[data-tpcowork-later-reasoning]')].map(row => row.id)).toEqual(['d'])
})

it('unsets locale.preference when selecting System default in General settings and syncs the language summary pill', () => {
  const formListeners = new Set<() => void>()
  let formSnap: { value: { preference?: string } } = { value: { preference: 'en' } }
  const unset = vi.fn(async () => {
    formSnap = { value: {} }
    act(() => { for (const fn of formListeners) fn() })
    return true
  })
  const localeForm = {
    getSnapshot: () => formSnap,
    subscribe: (fn: () => void) => { formListeners.add(fn); return () => formListeners.delete(fn) },
    unset,
  }
  const localeSnap = { active: 'en', locales: [{ id: 'zh', label: '中文' }, { id: 'en', label: 'English' }] }
  const nativeRows: { options: { id: string; priority?: number }; component: React.FunctionComponent<Record<string, unknown>>; inject?: () => Record<string, unknown> }[] = []
  const registered: typeof nativeRows = []
  const NativeLanguageRow = ({ useStore, setLocale }: { useStore: (sel: (s: { active: string; options: { id: string; label: string }[] }) => unknown) => { active: string; options: { id: string; label: string }[] }; setLocale: (id: string) => void }) => {
    const state = useStore(s => s)
    return React.createElement('div', { 'data-active': state.active },
      ...state.options.map(opt => React.createElement('button', { key: opt.id, type: 'button', onClick: () => setLocale(opt.id) }, opt.label)))
  }
  nativeRows.push({ options: { id: 'language', priority: 0 }, component: NativeLanguageRow })
  const ctx = {
    locale: { bind: () => (k: string) => ({ languageSystem: '系统默认', languageTitle: '界面语言', languageDescription: 'desc' }[k] ?? k), subscribe: () => () => {}, getSnapshot: () => localeSnap },
    configForms: { get: () => localeForm },
    effect: (fn: () => () => void) => { fn() },
    inject: () => {},
    slots: {
      entries: () => nativeRows,
      subscribe: () => () => {},
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (options: { id: string; priority?: number }, component: React.FunctionComponent<Record<string, unknown>>) => {
        registered.push({ options, component })
        return () => {}
      },
    },
  }
  const prefs = createGeneralPreferences({ getItem: () => null, setItem: () => {} })
  installGeneralSettings(ctx, React, primitives, prefs)
  const summary = registered.find(r => r.options.id === 'tpcowork-general-summary')!.component
  const langRow = registered.find(r => r.options.id === 'language')!.component
  const nativeSetLocale = vi.fn()
  const baseState = { active: 'en', options: localeSnap.locales }
  render(React.createElement(React.Fragment, null,
    React.createElement(summary, { t: (k: string) => ({ languageSystem: '系统默认' }[k] ?? k) }),
    React.createElement(langRow, { t: (k: string) => k, useStore: (sel: (s: typeof baseState) => unknown) => sel(baseState), setLocale: nativeSetLocale }),
  ))
  expect(document.querySelector('.tpcowork-general-pill')?.textContent).toBe('English')
  fireEvent.click(screen.getByRole('button', { name: '系统默认' }))
  expect(unset).toHaveBeenCalledWith('preference')
  expect(nativeSetLocale).not.toHaveBeenCalled()
  expect(document.querySelector('.tpcowork-general-pill')?.textContent).toBe('系统默认')
})
