import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import React from 'react'
import * as ReactDOM from 'react-dom'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import { Context } from '../../../../deepseek-harness/vendor/cordis/src/index.ts'
import Loader from '../../../../deepseek-harness/vendor/loader/src/index.ts'
import { SlotRegistry } from '../../../../deepseek-harness/packages/client/ui-renderer/src/client/index.ts'
import { LocaleRuntime } from '../../../../deepseek-harness/packages/client/locale/src/client/index.ts'
import { ThemeRuntime } from '../../../../deepseek-harness/packages/client/ui-theme/src/client/index.ts'
import { stubConfigForm } from '../../../../deepseek-harness/packages/test-support/client-runtime/src/config-form.ts'
import { apply as layoutApply, inject as layoutInject } from '../../../../deepseek-harness/packages/client/ui-layout/src/client/index.ts'
import ShortcutsService from '../../../../deepseek-harness/packages/client/shortcuts/src/client/index.ts'
import { createClientModuleSystem } from '../../../../deepseek-harness/packages/client/modules/src/client/index.ts'
import type { ClientBundleRegistration, ClientModuleLoaderTarget, WebBootGraph } from '../../../../deepseek-harness/packages/client/modules/src/client/index.ts'
import {
  RUNNING_BUSY_THRESHOLD_MS,
  RUNNING_INITIAL_COPY,
  RUNNING_INITIAL_HOLD_MS,
  RUNNING_PHRASE_INTERVAL_MS,
  RUNNING_PHRASES,
  createModelWaitState,
  createModelWaitTracker,
  createRunningStatus,
  createRunningStatusRotator,
  createShuffleBag,
  foldModelWaitEvent,
  formatRunningBusyMessage,
  formatRunningDurationSuffix,
  formatRunningElapsed,
  formatRunningWaitSeconds,
  getModelWaitAnchor,
  selectRunningStatusPool,
} from '../src/running-status.js'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  cleanup()
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.removeAttribute('style')
  document.body.removeAttribute('data-ds-dark-theme')
  document.body.removeAttribute('data-tpcowork-ui')
})

function createMockLocaleSource(initial = 'zh') {
  let active = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => ({ active, locales: [{ id: 'zh', label: '中文' }, { id: 'en', label: 'English' }], revision: 1 }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setActive(next: string) {
      active = next
      for (const listener of listeners) listener()
    },
  }
}

function makeDeterministicRng(seed = 0x12345678) {
  let state = seed >>> 0
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 0x100000000
  }
}

type MockSessionEventEntry = {
  type: 'event' | 'transient'
  event: Record<string, unknown>
}

function createMockEventSource(initialEntries: MockSessionEventEntry[] = []) {
  let entries = initialEntries.slice()
  let revision = 0
  let snapshot: {
    entries: readonly MockSessionEventEntry[]
    hasMore: boolean
    revision: number
    change: Record<string, unknown>
  } = {
    entries,
    hasMore: false,
    revision,
    change: { kind: 'replace', entries },
  }
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    append(entry: MockSessionEventEntry) {
      entries = [...entries, entry]
      revision += 1
      snapshot = {
        entries,
        hasMore: false,
        revision,
        change: { kind: 'append', entries: [entry] },
      }
      emit()
    },
    replace(nextEntries: MockSessionEventEntry[]) {
      entries = nextEntries.slice()
      revision += 1
      snapshot = {
        entries,
        hasMore: false,
        revision,
        change: { kind: 'replace', entries },
      }
      emit()
    },
    settleAssistant(attemptId: string, entry?: MockSessionEventEntry) {
      entries = entries.filter(item => item.type !== 'transient' || (item.event.data as { attemptId?: string } | undefined)?.attemptId !== attemptId)
      if (entry) entries = [...entries, entry]
      revision += 1
      snapshot = {
        entries,
        hasMore: false,
        revision,
        change: { kind: 'settle-assistant', attemptId, ...(entry ? { entry } : {}) },
      }
      emit()
    },
  }
}

function createMockSessionStatusHook(initialPendingBySession: Record<string, unknown> = {}) {
  let statusMap = new Map<string, { running: boolean; pendingInteraction?: unknown; completionUnread: boolean }>()
  for (const [id, pending] of Object.entries(initialPendingBySession)) {
    statusMap.set(id, { running: true, pendingInteraction: pending, completionUnread: false })
  }
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const useSessionStatus = <T,>(selector: (snap: typeof statusMap) => T): T =>
    React.useSyncExternalStore(subscribe, () => selector(statusMap), () => selector(statusMap))
  return {
    useSessionStatus,
    setPending(sessionId: string, pendingInteraction: unknown) {
      const next = new Map(statusMap)
      if (pendingInteraction === undefined) {
        next.set(sessionId, { running: true, completionUnread: false })
      } else {
        next.set(sessionId, { running: true, pendingInteraction, completionUnread: false })
      }
      statusMap = next
      for (const listener of listeners) listener()
    },
  }
}

it('ships exactly 74 unique Chinese phrases (55 playful + 7 longWait + 12 tips) and unique non-empty English phrases', () => {
  expect(RUNNING_PHRASES.zh.playful).toHaveLength(55)
  expect(RUNNING_PHRASES.zh.longWait).toHaveLength(7)
  expect(RUNNING_PHRASES.zh.tips).toHaveLength(12)

  const allZh = [
    ...RUNNING_PHRASES.zh.playful,
    ...RUNNING_PHRASES.zh.longWait,
    ...RUNNING_PHRASES.zh.tips,
  ]
  expect(allZh).toHaveLength(74)
  for (const phrase of allZh) {
    expect(typeof phrase).toBe('string')
    expect(phrase.trim()).toBe(phrase)
    expect(phrase.length).toBeGreaterThan(0)
  }
  expect(new Set(allZh).size).toBe(74)

  // Spot-check exact boundary phrases from each Chinese pool.
  expect(RUNNING_PHRASES.zh.playful[0]).toBe('比起快，我更想给你一个不出错的答案')
  expect(RUNNING_PHRASES.zh.playful[54]).toBe('正在给答案抛光，马上端上桌')
  expect(RUNNING_PHRASES.zh.longWait[0]).toBe('我没死机，我在沉思')
  expect(RUNNING_PHRASES.zh.longWait[6]).toBe('放心切去忙别的，做好了会提醒你')
  expect(RUNNING_PHRASES.zh.tips[0]).toBe('每个开启的技能都会占一点上下文，精简后响应更快')
  expect(RUNNING_PHRASES.zh.tips[11]).toBe('跑完不满意不用重头来，顺着当前对话直接追问微调就行')

  expect(RUNNING_PHRASES.en.playful).toHaveLength(10)
  expect(RUNNING_PHRASES.en.longWait).toHaveLength(4)
  expect(RUNNING_PHRASES.en.tips).toHaveLength(4)
  const allEn = [
    ...RUNNING_PHRASES.en.playful,
    ...RUNNING_PHRASES.en.longWait,
    ...RUNNING_PHRASES.en.tips,
  ]
  expect(allEn).toHaveLength(18)
  for (const phrase of allEn) {
    expect(typeof phrase).toBe('string')
    expect(phrase.trim()).toBe(phrase)
    expect(phrase.length).toBeGreaterThan(0)
  }
  expect(new Set(allEn).size).toBe(18)
})

it('formats elapsed durations in Chinese and English with <1000ms clamped to 1s', () => {
  expect(formatRunningElapsed(0, 'zh')).toBe('1秒')
  expect(formatRunningElapsed(450, 'zh-CN')).toBe('1秒')
  expect(formatRunningElapsed(1000, 'zh')).toBe('1秒')
  expect(formatRunningElapsed(59_000, 'zh')).toBe('59秒')
  expect(formatRunningElapsed(65_000, 'zh')).toBe('1分5秒')
  expect(formatRunningElapsed(3_903_000, 'zh')).toBe('1小时5分3秒')

  expect(formatRunningElapsed(0, 'en')).toBe('1s')
  expect(formatRunningElapsed(450, 'en-US')).toBe('1s')
  expect(formatRunningElapsed(1000, 'en')).toBe('1s')
  expect(formatRunningElapsed(59_000, 'en')).toBe('59s')
  expect(formatRunningElapsed(65_000, 'en')).toBe('1m 5s')
  expect(formatRunningElapsed(3_903_000, 'en')).toBe('1h 5m 3s')

  expect(RUNNING_INITIAL_HOLD_MS).toBe(12_000)
  expect(RUNNING_PHRASE_INTERVAL_MS).toBe(30_000)
  expect(RUNNING_INITIAL_COPY).toEqual({ zh: '深度求索中', en: 'Deep diving' })

  expect(formatRunningDurationSuffix(undefined, 5000, 'zh', 'initial')).toBeNull()
  expect(formatRunningDurationSuffix(undefined, 5000, 'en', 'phrase')).toBeNull()
  expect(formatRunningDurationSuffix(1000, 1200, 'zh', 'initial')).toBe('，用时 1秒 ···')
  expect(formatRunningDurationSuffix(1000, 1200, 'zh', 'phrase')).toBe('，用时 1秒 ···')
  expect(formatRunningDurationSuffix(1000, 66_000, 'zh', 'phrase')).toBe('，用时 1分5秒 ···')
  expect(formatRunningDurationSuffix(1000, 1200, 'en', 'initial')).toBe(' for 1s ···')
  expect(formatRunningDurationSuffix(1000, 66_000, 'en', 'initial')).toBe(' for 1m 5s ···')
  expect(formatRunningDurationSuffix(1000, 1200, 'en', 'phrase')).toBe(', 1s ···')
  expect(formatRunningDurationSuffix(1000, 66_000, 'en', 'phrase')).toBe(', 1m 5s ···')
})

it('shuffles bags without repeating the previous bag tail at the next bag head', () => {
  const items = ['a', 'b', 'c', 'd']
  const bag = createShuffleBag(items, makeDeterministicRng(42))
  let previous: string | undefined
  for (let round = 0; round < 20; round += 1) {
    const drawn: string[] = []
    for (let i = 0; i < items.length; i += 1) {
      const value = bag.next()
      if (previous !== undefined) expect(value).not.toBe(previous)
      drawn.push(value)
      previous = value
    }
    expect(new Set(drawn)).toEqual(new Set(items))
  }
})

it('follows the layered rotation rhythm: playful on steps 0 & 1, alternating longWait/tips every 3rd step, no consecutive duplicates', () => {
  expect(selectRunningStatusPool(0, 'tips')).toBe('playful')
  expect(selectRunningStatusPool(1, 'tips')).toBe('playful')
  expect(selectRunningStatusPool(2, 'tips')).toBe('tips')
  expect(selectRunningStatusPool(3, 'tips')).toBe('playful')
  expect(selectRunningStatusPool(4, 'tips')).toBe('playful')
  expect(selectRunningStatusPool(5, 'tips')).toBe('longWait')
  expect(selectRunningStatusPool(8, 'tips')).toBe('tips')

  // Test both initial secondary orderings (longWait-first and tips-first).
  for (const firstRandom of [0.1, 0.9]) {
    let usedFirst = false
    const innerRng = makeDeterministicRng(firstRandom < 0.5 ? 7 : 99)
    const rotator = createRunningStatusRotator({
      rng: () => {
        if (!usedFirst) {
          usedFirst = true
          return firstRandom
        }
        return innerRng()
      },
    })

    let state = rotator.startTurn()
    const seenZh = [state.phrases.zh]
    const seenEn = [state.phrases.en]
    expect(state.pool).toBe('playful')
    expect(RUNNING_PHRASES.zh.playful).toContain(state.phrases.zh)
    expect(RUNNING_PHRASES.en.playful).toContain(state.phrases.en)

    const secondarySequence: string[] = []
    for (let step = 1; step <= 14; step += 1) {
      state = rotator.advanceTurn(state)
      if (step % 3 !== 2) {
        expect(state.pool).toBe('playful')
      } else {
        secondarySequence.push(state.pool)
      }
      expect(state.phrases.zh).not.toBe(seenZh.at(-1))
      expect(state.phrases.en).not.toBe(seenEn.at(-1))
      seenZh.push(state.phrases.zh)
      seenEn.push(state.phrases.en)
    }

    const expectedFirst = firstRandom < 0.5 ? 'longWait' : 'tips'
    const expectedSecond = expectedFirst === 'longWait' ? 'tips' : 'longWait'
    expect(secondarySequence).toEqual([
      expectedFirst,
      expectedSecond,
      expectedFirst,
      expectedSecond,
      expectedFirst,
    ])
  }

  // Shuffle bags retain progress across turns instead of restarting from the same prefix.
  const rotator = createRunningStatusRotator({ rng: makeDeterministicRng(1337) })
  const firstTurn = rotator.startTurn()
  const secondTurn = rotator.startTurn()
  expect(secondTurn.phrases.zh).not.toBe(firstTurn.phrases.zh)
})

it('renders the 18px animated TP bot SVG, holds Deep diving for 12s without mount fade, rotates every 30s thereafter, and resets on a new Turn startTime', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-18T10:00:00.000Z'))
  const localeSource = createMockLocaleSource('zh')
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(2026),
  })

  const view = render(React.createElement(RunningStatus, { startTime: undefined }))

  // Plan A bot SVG icon sits first in the fragment with expected head/antenna/ear/visor/eyes geometry.
  const icon = view.container.firstElementChild as HTMLElement
  expect(icon.classList.contains('tpcowork-running-icon')).toBe(true)
  expect(icon.getAttribute('aria-hidden')).toBe('true')
  const svg = icon.querySelector('svg')!
  expect(svg.getAttribute('viewBox')).toBe('0 0 18 18')
  expect(svg.getAttribute('stroke')).toBe('currentColor')
  expect(svg.querySelector('.tpcowork-running-bot-head')).not.toBeNull()
  expect(svg.querySelector('.tpcowork-running-bot-antenna line')).not.toBeNull()
  expect(svg.querySelector('.tpcowork-running-bot-antenna circle')).not.toBeNull()
  expect(svg.querySelector('path')?.getAttribute('d')).toBe('M2.2 8.2v2.8M15.8 8.2v2.8')
  expect(svg.querySelector('rect')?.getAttribute('rx')).toBe('3.9')
  expect(svg.querySelectorAll('.tpcowork-running-bot-eye')).toHaveLength(2)

  const status = view.container.querySelector('[role="status"]')!
  expect(status.getAttribute('aria-live')).toBe('polite')
  expect(status.getAttribute('aria-atomic')).toBe('true')
  expect(status.textContent).toBe('TP Cowork 正在处理中')

  const initialPhraseEl = view.container.querySelector('.tpcowork-running-phrase')!
  expect(initialPhraseEl.textContent).toBe('深度求索中')
  expect(initialPhraseEl.classList.contains('tpcowork-running-phrase--entering')).toBe(false)
  expect(view.container.querySelector('.tpcowork-running-duration')).toBeNull()
  expect(view.container.querySelector('[data-shimmer="true"]')?.textContent).toBe('深度求索中')

  // Receiving startTime shortly after mount adds duration without flicker or jumping to phrases.
  act(() => { vi.advanceTimersByTime(500) })
  const turn1Start = Date.now()
  view.rerender(React.createElement(RunningStatus, { startTime: turn1Start }))

  const phraseAfterStart = view.container.querySelector('.tpcowork-running-phrase')!
  const durationEl = view.container.querySelector('.tpcowork-running-duration')!
  expect(phraseAfterStart).toBe(initialPhraseEl)
  expect(phraseAfterStart.classList.contains('tpcowork-running-phrase--entering')).toBe(false)
  expect(phraseAfterStart.textContent).toBe('深度求索中')
  expect(durationEl.textContent).toBe('，用时 1秒 ···')
  expect(view.container.querySelector('[data-shimmer="true"]')?.textContent).toBe('深度求索中，用时 1秒 ···')

  // At 11s (11_000ms after turn1Start), opening copy is still held without entering phrases.
  act(() => { vi.advanceTimersByTime(11_000) })
  expect(view.container.querySelector('.tpcowork-running-phrase')!.textContent).toBe('深度求索中')
  expect(view.container.querySelector('.tpcowork-running-duration')).toBe(durationEl)
  expect(durationEl.textContent).toBe('，用时 11秒 ···')

  // English opening copy format at 11s.
  act(() => { localeSource.setActive('en') })
  expect(view.container.querySelector('.tpcowork-running-phrase')!.textContent).toBe('Deep diving')
  expect(view.container.querySelector('.tpcowork-running-duration')!.textContent).toBe(' for 11s ···')
  act(() => { localeSource.setActive('zh') })

  // Reaching 12_000ms transitions into step 0 playful phrase with fade-in while duration node stays mounted.
  act(() => { vi.advanceTimersByTime(1000) })
  const firstPhraseEl = view.container.querySelector('.tpcowork-running-phrase')!
  const firstPhrase = firstPhraseEl.textContent
  expect(firstPhraseEl).not.toBe(initialPhraseEl)
  expect(firstPhraseEl.classList.contains('tpcowork-running-phrase--entering')).toBe(true)
  expect(RUNNING_PHRASES.zh.playful).toContain(firstPhrase)
  expect(view.container.querySelector('.tpcowork-running-duration')).toBe(durationEl)
  expect(durationEl.textContent).toBe('，用时 12秒 ···')
  expect(view.container.querySelector('[data-shimmer="true"]')?.textContent).toBe(`${firstPhrase}，用时 12秒 ···`)

  // 41s (29s into phrase phase): still on first phrase.
  act(() => { vi.advanceTimersByTime(29_000) })
  expect(view.container.querySelector('.tpcowork-running-phrase')!.textContent).toBe(firstPhrase)
  expect(durationEl.textContent).toBe('，用时 41秒 ···')

  // 42s (30s after 12s): rotates to step 1 playful phrase.
  act(() => { vi.advanceTimersByTime(1000) })
  const secondPhraseEl = view.container.querySelector('.tpcowork-running-phrase')!
  const secondPhrase = secondPhraseEl.textContent
  expect(secondPhraseEl).not.toBe(firstPhraseEl)
  expect(secondPhraseEl.classList.contains('tpcowork-running-phrase--entering')).toBe(true)
  expect(secondPhrase).not.toBe(firstPhrase)
  expect(RUNNING_PHRASES.zh.playful).toContain(secondPhrase)
  expect(durationEl.textContent).toBe('，用时 42秒 ···')

  // 72s (+30s): rotates to step 2 (longWait or tips), and verify English phrase format.
  act(() => { vi.advanceTimersByTime(30_000) })
  const thirdPhrase = view.container.querySelector('.tpcowork-running-phrase')!.textContent
  expect([...RUNNING_PHRASES.zh.longWait, ...RUNNING_PHRASES.zh.tips]).toContain(thirdPhrase)
  expect(durationEl.textContent).toBe('，用时 1分12秒 ···')

  act(() => { localeSource.setActive('en') })
  const enThirdPhrase = view.container.querySelector('.tpcowork-running-phrase')!.textContent
  expect([...RUNNING_PHRASES.en.longWait, ...RUNNING_PHRASES.en.tips]).toContain(enThirdPhrase)
  expect(durationEl.textContent).toBe(', 1m 12s ···')
  expect(view.container.querySelector('[role="status"]')!.textContent).toBe('TP Cowork is working')

  // Starting a new Turn with a new startTime immediately resets back to opening copy and a fresh 12s hold.
  act(() => { localeSource.setActive('zh') })
  const turn2Start = Date.now()
  expect(turn2Start).not.toBe(turn1Start)
  view.rerender(React.createElement(RunningStatus, { startTime: turn2Start }))
  const resetPhraseEl = view.container.querySelector('.tpcowork-running-phrase')!
  expect(resetPhraseEl.textContent).toBe('深度求索中')
  expect(resetPhraseEl.classList.contains('tpcowork-running-phrase--entering')).toBe(false)
  expect(view.container.querySelector('.tpcowork-running-duration')!.textContent).toBe('，用时 1秒 ···')

  // Verify Turn 2 stays in opening copy for 11s and flips to playful phrase at 12s.
  act(() => { vi.advanceTimersByTime(11_000) })
  expect(view.container.querySelector('.tpcowork-running-phrase')!.textContent).toBe('深度求索中')
  act(() => { vi.advanceTimersByTime(1000) })
  const turn2Phrase = view.container.querySelector('.tpcowork-running-phrase')!.textContent
  expect(RUNNING_PHRASES.zh.playful).toContain(turn2Phrase)
  expect(view.container.querySelector('.tpcowork-running-duration')!.textContent).toBe('，用时 12秒 ···')
})

it('starts directly in phrase phase when mounted >= 12s into a Turn and completes remaining hold when mounted < 12s', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-18T10:00:30.000Z'))
  const localeSource = createMockLocaleSource('zh')
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(99),
  })

  // Case 1: mounted 20s into an active Turn -> immediately shows a playful phrase without mount fade, rotates in 30s.
  const oldView = render(React.createElement(RunningStatus, { startTime: Date.now() - 20_000 }))
  const mountedPhraseEl = oldView.container.querySelector('.tpcowork-running-phrase')!
  const mountedPhrase = mountedPhraseEl.textContent
  expect(RUNNING_PHRASES.zh.playful).toContain(mountedPhrase)
  expect(mountedPhraseEl.classList.contains('tpcowork-running-phrase--entering')).toBe(false)
  expect(oldView.container.querySelector('.tpcowork-running-duration')!.textContent).toBe('，用时 20秒 ···')

  act(() => { vi.advanceTimersByTime(29_000) })
  expect(oldView.container.querySelector('.tpcowork-running-phrase')!.textContent).toBe(mountedPhrase)
  expect(oldView.container.querySelector('.tpcowork-running-duration')!.textContent).toBe('，用时 49秒 ···')

  act(() => { vi.advanceTimersByTime(1000) })
  const rotatedPhraseEl = oldView.container.querySelector('.tpcowork-running-phrase')!
  expect(rotatedPhraseEl.textContent).not.toBe(mountedPhrase)
  expect(rotatedPhraseEl.classList.contains('tpcowork-running-phrase--entering')).toBe(true)
  expect(oldView.container.querySelector('.tpcowork-running-duration')!.textContent).toBe('，用时 50秒 ···')
  oldView.unmount()

  // Case 2: mounted 5s into an active Turn -> holds opening copy for remaining 7s, then switches at 12s.
  const midView = render(React.createElement(RunningStatus, { startTime: Date.now() - 5000 }))
  expect(midView.container.querySelector('.tpcowork-running-phrase')!.textContent).toBe('深度求索中')
  expect(midView.container.querySelector('.tpcowork-running-duration')!.textContent).toBe('，用时 5秒 ···')

  act(() => { vi.advanceTimersByTime(6000) })
  expect(midView.container.querySelector('.tpcowork-running-phrase')!.textContent).toBe('深度求索中')
  expect(midView.container.querySelector('.tpcowork-running-duration')!.textContent).toBe('，用时 11秒 ···')

  act(() => { vi.advanceTimersByTime(1000) })
  const switchedEl = midView.container.querySelector('.tpcowork-running-phrase')!
  expect(RUNNING_PHRASES.zh.playful).toContain(switchedEl.textContent)
  expect(switchedEl.classList.contains('tpcowork-running-phrase--entering')).toBe(true)
  expect(midView.container.querySelector('.tpcowork-running-duration')!.textContent).toBe('，用时 12秒 ···')
})

it('registers into conversation.chat.running-status at priority 50 via client.js, overrides priority 100, and retracts cleanly on unload', async () => {
  const root = new Context()
  let ctx: Context
  const owner = root.plugin((child: Context) => { ctx = child })
  await owner.await()
  cleanups.push(() => owner.dispose())

  await ctx!.plugin(SlotRegistry).await()
  const locale = new LocaleRuntime(ctx!)
  locale.setLocale('zh')
  ctx!.provide('locale', locale)
  ctx!.provide('configForms', {
    get: () => stubConfigForm().scope,
    developerTools: { enabled: { getSnapshot: () => false, subscribe: () => () => {} } },
  } as never)
  ctx!.provide('theme', new ThemeRuntime(ctx!, stubConfigForm().scope))
  await ctx!.plugin(ShortcutsService).await()

  let entry: ClientBundleRegistration
  vm.runInNewContext(readFileSync(resolve(import.meta.dirname, '../client.js'), 'utf8'), {
    window: { __ModuleLoader__: { load(value: ClientBundleRegistration) { entry = value } } },
    document,
    URL,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  })

  const layoutId = '@deepseek-ai/dsh-client-ui-layout'
  const graph = (...ids: string[]): WebBootGraph => ({
    rev: ids.join(','),
    entries: ids.map(id => ({ id, rev: 'test', url: `/plugins/??${id}/client.js&rev=test` })),
    batches: ids.map(id => ({ phase: 'application', url: `/plugins/??${id}/client.js&rev=test`, rev: 'test', entries: [id] })),
  })
  const target: ClientModuleLoaderTarget = {
    mode: 'queue',
    pendingQueue: [],
    load: () => {},
    create: options => createClientModuleSystem(target, { id: 'bootstrap', exports: {} }, options),
  }
  const modules = target.create({
    boot: graph(layoutId),
    staticModules: { react: React, 'react-dom': ReactDOM, '@deepseek-ai/dsh-client-ui-primitives': primitives },
    loadBundle: async url => {
      target.load(url.includes(layoutId)
        ? { id: layoutId, factory: () => ({ apply: layoutApply, inject: layoutInject }) }
        : entry!)
    },
  })

  await ctx!.plugin(Loader).await()
  const loader = ctx!.get('loader') as Loader
  loader.internal = modules as never
  await modules.entries.start(loader, modules.manifest)

  const slotsService = ctx!.get('slots') as SlotRegistry
  slotsService.register({
    name: 'main',
    key: 'conversation',
    children: { 'conversation.chat.running-status': { kind: 'single', scope: 'session' } },
  }, () => null)
  const DshDefaultRunningStatus = () => React.createElement('span', null, '深度求索中')
  slotsService.register({
    name: 'conversation.chat.running-status',
    priority: 100,
    locale: 'chat',
  }, DshDefaultRunningStatus)

  await modules.entries.sync(graph(layoutId, entry!.id))

  const entries = slotsService.entries('conversation.chat.running-status')
  expect(entries).toHaveLength(2)
  expect(entries[0].options.priority).toBe(50)
  expect(entries[0].locale).toBe('tpcowork')
  expect(entries[1].component).toBe(DshDefaultRunningStatus)

  const styleText = document.head.querySelector('[data-plugin="@tpcowork/dsh-ui"]')?.textContent ?? ''
  expect(styleText).toContain('body[data-tpcowork-ui] .tpcowork-running-icon')
  expect(styleText).toContain('body[data-tpcowork-ui] .tpcowork-running-bot-head')
  expect(styleText).toContain('body[data-tpcowork-ui] .tpcowork-running-bot-antenna')
  expect(styleText).toContain('body[data-tpcowork-ui] .tpcowork-running-bot-eye')
  expect(styleText).toContain('body[data-tpcowork-ui] .tpcowork-running-phrase--entering')
  expect(styleText).toContain('body[data-tpcowork-ui] [data-chat-running] > span:has(.tpcowork-running-status)')
  expect(styleText).toContain('tpcowork-running-phrase-enter')

  const rendered = render(React.createElement(entries[0].component, {
    startTime: Date.now() - 1500,
    t: (key: string) => ({ runningStatusInitial: '深度求索中', runningStatusAriaLabel: 'TP Cowork 正在处理中' }[key] ?? key),
  }))
  expect(rendered.container.querySelector('.tpcowork-running-icon svg')).not.toBeNull()
  expect(rendered.container.querySelector('[role="status"]')?.textContent).toBe('TP Cowork 正在处理中')
  expect(rendered.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe('深度求索中')
  expect(rendered.container.querySelector('.tpcowork-running-duration')?.textContent).toBe('，用时 1秒 ···')

  const renderedOld = render(React.createElement(entries[0].component, { startTime: Date.now() - 15_000 }))
  expect(RUNNING_PHRASES.zh.playful).toContain(renderedOld.container.querySelector('.tpcowork-running-phrase')?.textContent)
  expect(renderedOld.container.querySelector('.tpcowork-running-duration')?.textContent).toBe('，用时 15秒 ···')

  // Verify the compiled client.js slot inject(sessionId) reads ctx.sessions.binding(sessionId).eventSource end-to-end.
  const liveNow = Date.now()
  const mockLiveSource = createMockEventSource([
    { type: 'event', event: { type: 'turn/start', seq: 1, time: liveNow - 18_000, data: { turn: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 2, time: liveNow - 18_000, data: { turn: 1, step: 1 } } },
  ])
  ctx!.provide('sessions', {
    binding: (id: string) => (id === 's-injected' ? { sessionId: id, eventSource: mockLiveSource } : undefined),
  } as never)
  const injectedProps = entries[0].inject('s-injected') as { getEventSource?: () => unknown }
  expect(typeof injectedProps.getEventSource).toBe('function')
  expect(injectedProps.getEventSource?.()).toBe(mockLiveSource)
  const renderedBusy = render(React.createElement(entries[0].component, {
    startTime: liveNow - 18_000,
    sessionId: 's-injected',
    ...injectedProps,
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === 'runningStatusBusy') return `当前内网模型算力繁忙，请求排队中（已等待 ${params?.seconds} 秒），请稍候···`
      if (key === 'runningStatusBusyAriaLabel') return '当前内网模型算力繁忙，请求排队中，请稍候'
      return key
    },
  }))
  expect(renderedBusy.container.querySelector('.tpcowork-running-status--busy')).not.toBeNull()
  expect(renderedBusy.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 18 秒），请稍候···',
  )

  // Unload @tpcowork/dsh-ui and verify the DSH default slot entry is restored.
  await modules.entries.sync(graph(layoutId))
  const remaining = slotsService.entries('conversation.chat.running-status')
  expect(remaining).toHaveLength(1)
  expect(remaining[0].component).toBe(DshDefaultRunningStatus)
})

it('formats busy copy verbatim in Chinese and English and keeps pure integer seconds past 60s', () => {
  expect(RUNNING_BUSY_THRESHOLD_MS).toBe(10_000)
  expect(formatRunningWaitSeconds(1000, 1000)).toBe(1)
  expect(formatRunningWaitSeconds(1000, 11_000)).toBe(10)
  expect(formatRunningWaitSeconds(1000, 76_400)).toBe(75)

  expect(formatRunningBusyMessage(1000, 11_000, 'zh')).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 10 秒），请稍候···',
  )
  expect(formatRunningBusyMessage(1000, 76_000, 'zh-CN')).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 75 秒），请稍候···',
  )
  expect(formatRunningBusyMessage(1000, 11_000, 'en')).toBe(
    'Intranet model capacity is busy, request queued (waited 10s), please wait···',
  )
  expect(formatRunningBusyMessage(1000, 76_000, 'en-US')).toBe(
    'Intranet model capacity is busy, request queued (waited 75s), please wait···',
  )
})

it('stays normal for 0-9s first-token wait, switches to busy at 10s with pure seconds past 60s, and immediately recovers to rotating phrases on assistant/live-chunk', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'))
  const t0 = Date.now()
  const localeSource = createMockLocaleSource('zh')
  const eventSource = createMockEventSource([
    { type: 'event', event: { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 2, time: t0, data: { turn: 1, step: 1 } } },
  ])
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(2026),
  })

  const view = render(React.createElement(RunningStatus, {
    startTime: t0,
    sessionId: 's-1',
    eventSource,
  }))

  // 0..9s: normal opening copy, never busy.
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe('深度求索中')
  act(() => { vi.advanceTimersByTime(9_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe('深度求索中')
  expect(view.container.querySelector('.tpcowork-running-duration')?.textContent).toBe('，用时 9秒 ···')

  // Exactly 10s: enters busy mode with exact Chinese copy, keeps bot icon, drops normal duration suffix.
  act(() => { vi.advanceTimersByTime(1_000) })
  expect(view.container.querySelector('.tpcowork-running-icon svg')).not.toBeNull()
  expect(view.container.querySelector('.tpcowork-running-status--busy')).not.toBeNull()
  expect(view.container.querySelector('.tpcowork-running-duration')).toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 10 秒），请稍候···',
  )
  expect(view.container.querySelector('[role="status"]')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中，请稍候',
  )

  // Ticks smoothly every second and keeps pure integer seconds past 60s (e.g. 75s).
  act(() => { vi.advanceTimersByTime(1_000) })
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 11 秒），请稍候···',
  )
  act(() => { vi.advanceTimersByTime(64_000) })
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 75 秒），请稍候···',
  )

  // Switching locale to English renders exact English busy copy and ARIA status.
  act(() => { localeSource.setActive('en') })
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    'Intranet model capacity is busy, request queued (waited 75s), please wait···',
  )
  expect(view.container.querySelector('[role="status"]')?.textContent).toBe(
    'Intranet model capacity is busy, request queued, please wait',
  )
  act(() => { localeSource.setActive('zh') })

  // Receiving assistant/live-chunk immediately exits busy and resumes normal playful phrase rotation (turn >= 12s).
  act(() => {
    eventSource.append({
      type: 'transient',
      event: {
        type: 'assistant/live-chunk',
        seq: 2.5,
        time: Date.now(),
        data: { attemptId: 's-1:1', turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '你好' } },
      },
    })
  })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  const recoveredPhrase = view.container.querySelector('.tpcowork-running-phrase')?.textContent
  expect([...RUNNING_PHRASES.zh.playful, ...RUNNING_PHRASES.zh.longWait, ...RUNNING_PHRASES.zh.tips]).toContain(recoveredPhrase)
  expect(view.container.querySelector('.tpcowork-running-duration')?.textContent).toBe('，用时 1分15秒 ···')
  expect(view.container.querySelector('[role="status"]')?.textContent).toBe('TP Cowork 正在处理中')
})

it('triggers busy after 10s of mid-stream silence and immediately recovers on the next chunk', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T10:05:00.000Z'))
  const t0 = Date.now()
  const localeSource = createMockLocaleSource('zh')
  const eventSource = createMockEventSource([
    { type: 'event', event: { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 2, time: t0, data: { turn: 1, step: 1 } } },
  ])
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(77),
  })
  const view = render(React.createElement(RunningStatus, {
    startTime: t0,
    sessionId: 's-stream',
    eventSource,
  }))

  // Stream chunks smoothly at t=2s, t=6s, t=12s -> never triggers busy while streaming.
  for (const offset of [2_000, 4_000, 6_000]) {
    act(() => { vi.advanceTimersByTime(offset) })
    act(() => {
      eventSource.append({
        type: 'transient',
        event: {
          type: 'assistant/live-chunk',
          seq: 2 + offset / 100_000,
          time: Date.now(),
          data: { attemptId: 's-stream:1', turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: '思考中' } },
        },
      })
    })
    expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  }

  // Silence for 9s after last chunk (t=12s -> t=21s): still normal playful phrase.
  act(() => { vi.advanceTimersByTime(9_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  expect(RUNNING_PHRASES.zh.playful).toContain(view.container.querySelector('.tpcowork-running-phrase')?.textContent)

  // Reaching 10s since last chunk (t=22s): enters busy with waited 10s (not turn total 22s).
  act(() => { vi.advanceTimersByTime(1_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).not.toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 10 秒），请稍候···',
  )

  // New chunk arrives at t=25s -> immediately recovers to normal state.
  act(() => { vi.advanceTimersByTime(3_000) })
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 13 秒），请稍候···',
  )
  act(() => {
    eventSource.append({
      type: 'transient',
      event: {
        type: 'assistant/live-chunk',
        seq: 2.9,
        time: Date.now(),
        data: { attemptId: 's-stream:1', turn: 1, step: 1, chunk: { type: 'text-delta', index: 1, text: '继续输出' } },
      },
    })
  })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  expect(view.container.querySelector('.tpcowork-running-duration')?.textContent).toBe('，用时 25秒 ···')
})

it('never false-positives during parallel multi-tool execution and counts only the fresh step wait afterwards', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T10:10:00.000Z'))
  const t0 = Date.now()
  const localeSource = createMockLocaleSource('zh')
  const eventSource = createMockEventSource([
    { type: 'event', event: { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 2, time: t0, data: { turn: 1, step: 1 } } },
  ])
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(55),
  })
  const view = render(React.createElement(RunningStatus, {
    startTime: t0,
    sessionId: 's-tools',
    eventSource,
  }))

  // Step 1 completes model response and dispatches two parallel tool calls at t=2s.
  act(() => { vi.advanceTimersByTime(2_000) })
  act(() => {
    eventSource.append({
      type: 'event',
      event: { type: 'assistant/message', seq: 3, time: Date.now(), surfaceOp: 'append', data: { turn: 1, step: 1 } },
    })
    eventSource.append({
      type: 'event',
      event: { type: 'tool/call', seq: 4, time: Date.now(), data: { turn: 1, step: 1, callId: 'call-a', name: 'read', arguments: '{}' } },
    })
    eventSource.append({
      type: 'event',
      event: { type: 'tool/call', seq: 5, time: Date.now(), data: { turn: 1, step: 1, callId: 'call-b', name: 'bash', arguments: '{}' } },
    })
  })

  // Tool A finishes after 8s, Tool B keeps running another 15s (total tool time 23s > 10s) -> never busy!
  act(() => { vi.advanceTimersByTime(8_000) })
  act(() => {
    eventSource.append({
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 6,
        time: Date.now(),
        surfaceOp: 'append',
        data: { turn: 1, step: 1, message: { source: { callId: 'call-a' }, content: [] } },
      },
    })
  })
  act(() => { vi.advanceTimersByTime(15_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  expect(view.container.querySelector('.tpcowork-running-duration')?.textContent).toBe('，用时 25秒 ···')

  // Tool B finishes at t=25s, step 1 closes, and step 2 starts waiting for model at t=25s.
  act(() => {
    eventSource.append({
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 7,
        time: Date.now(),
        surfaceOp: 'append',
        data: { turn: 1, step: 1, message: { source: { callId: 'call-b' }, content: [] } },
      },
    })
    eventSource.append({
      type: 'event',
      event: { type: 'step/end', seq: 8, time: Date.now(), data: { turn: 1, step: 1 } },
    })
    eventSource.append({
      type: 'event',
      event: { type: 'step/start', seq: 9, time: Date.now(), data: { turn: 1, step: 2 } },
    })
  })

  // 9s into step 2 wait (t=34s): still normal playful phrase.
  act(() => { vi.advanceTimersByTime(9_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()

  // 10s into step 2 wait (t=35s): triggers busy counting ONLY step 2 wait (10s, NOT turn total 35s).
  act(() => { vi.advanceTimersByTime(1_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).not.toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 10 秒），请稍候···',
  )
})

it('excludes pendingInteraction, active expert workflow runs, and active compaction runs from busy detection', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T10:20:00.000Z'))
  const t0 = Date.now()
  const localeSource = createMockLocaleSource('zh')
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(33),
  })

  // 1) pendingInteraction suppresses busy even when open step >= 10s, and clears busy if it arrives mid-wait.
  const pendingEventSource = createMockEventSource([
    { type: 'event', event: { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 2, time: t0, data: { turn: 1, step: 1 } } },
  ])
  const sessionStatus = createMockSessionStatusHook({ 's-approval': { key: 'req-1', kind: 'approval', sessionId: 's-approval' } })
  const approvalView = render(React.createElement(RunningStatus, {
    startTime: t0,
    sessionId: 's-approval',
    eventSource: pendingEventSource,
    useSessionStatus: sessionStatus.useSessionStatus,
  }))
  act(() => { vi.advanceTimersByTime(15_000) })
  expect(approvalView.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  approvalView.unmount()

  // 2) Active tool-workflow/run-start (expert team run) > 10s never triggers busy.
  const workflowStart = Date.now()
  const workflowEventSource = createMockEventSource([
    { type: 'event', event: { type: 'turn/start', seq: 1, time: workflowStart, data: { turn: 1 } } },
    { type: 'event', event: { type: 'tool-workflow/run-start', seq: 2, time: workflowStart, data: { runId: 'wf-1', name: '资产研究队' } } },
    // Even if a step were open alongside an unclosed workflow run, activeWorkflows still excludes busy.
    { type: 'event', event: { type: 'step/start', seq: 3, time: workflowStart, data: { turn: 1, step: 1 } } },
  ])
  const workflowView = render(React.createElement(RunningStatus, {
    startTime: workflowStart,
    sessionId: 's-workflow',
    eventSource: workflowEventSource,
  }))
  act(() => { vi.advanceTimersByTime(20_000) })
  expect(workflowView.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  workflowView.unmount()

  // 3) Active compaction/start > 10s never triggers busy.
  const compactStart = Date.now()
  const compactEventSource = createMockEventSource([
    { type: 'event', event: { type: 'turn/start', seq: 1, time: compactStart, data: { turn: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 2, time: compactStart, data: { turn: 1, step: 1 } } },
    { type: 'event', event: { type: 'compaction/start', seq: 3, time: compactStart, data: { compactionId: 'cmp-1' } } },
  ])
  const compactView = render(React.createElement(RunningStatus, {
    startTime: compactStart,
    sessionId: 's-compact',
    eventSource: compactEventSource,
  }))
  act(() => { vi.advanceTimersByTime(20_000) })
  expect(compactView.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  compactView.unmount()
})

it('accumulates wait time continuously across same-step llm/retry without resetting or flickering', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T10:30:00.000Z'))
  const t0 = Date.now()
  const localeSource = createMockLocaleSource('zh')
  const eventSource = createMockEventSource([
    { type: 'event', event: { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 2, time: t0, data: { turn: 1, step: 1 } } },
  ])
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(11),
  })
  const view = render(React.createElement(RunningStatus, {
    startTime: t0,
    sessionId: 's-retry',
    eventSource,
  }))

  // Attempt fails at t=5s, schedules retry backoff, retry starts at t=8s -> reaches 10s continuously at t=10s!
  act(() => { vi.advanceTimersByTime(5_000) })
  act(() => {
    eventSource.settleAssistant('s-retry:1', {
      type: 'event',
      event: { type: 'assistant/attempt', seq: 3, time: Date.now(), data: { turn: 1, step: 1, stream: [] } },
    })
    eventSource.append({
      type: 'event',
      event: { type: 'llm/retry', seq: 4, time: Date.now(), data: { retryId: 'r-1', turn: 1, step: 1, retry: 1, delayMs: 3000 } },
    })
  })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()

  act(() => { vi.advanceTimersByTime(3_000) })
  act(() => {
    eventSource.append({
      type: 'event',
      event: { type: 'llm/retry-started', seq: 5, time: Date.now(), data: { retryId: 'r-1', turn: 1, step: 1, retry: 1 } },
    })
  })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()

  // At t=10s (only 2s after retry-started, 10s total from step/start): smoothly enters busy at 10s.
  act(() => { vi.advanceTimersByTime(2_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).not.toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 10 秒），请稍候···',
  )

  // A second retry at t=14s does NOT flicker back to normal or reset the counter.
  act(() => { vi.advanceTimersByTime(4_000) })
  act(() => {
    eventSource.append({
      type: 'event',
      event: { type: 'llm/retry', seq: 6, time: Date.now(), data: { retryId: 'r-1', turn: 1, step: 1, retry: 2, delayMs: 4000 } },
    })
  })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).not.toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 14 秒），请稍候···',
  )
})

it('restores accurate busy wait timing on session switch / eventSource replace replay and ignores pre-seed crash artifacts', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T10:40:30.000Z'))
  const now = Date.now()
  const localeSource = createMockLocaleSource('zh')
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(88),
  })

  // Case 1: Switching into a session whose step/start happened 24s ago (after a prior crashed workflow before session/end-seed).
  const eventSource = createMockEventSource([
    { type: 'event', event: { type: 'tool-workflow/run-start', seq: 1, time: now - 120_000, data: { runId: 'stale-wf' } } },
    { type: 'event', event: { type: 'session/end-seed', seq: 2, time: now - 100_000, data: {} } },
    { type: 'event', event: { type: 'turn/start', seq: 3, time: now - 25_000, data: { turn: 2 } } },
    { type: 'event', event: { type: 'step/start', seq: 4, time: now - 24_000, data: { turn: 2, step: 1 } } },
  ])
  const view = render(React.createElement(RunningStatus, {
    startTime: now - 25_000,
    sessionId: 's-reattach',
    eventSource,
  }))
  expect(view.container.querySelector('.tpcowork-running-status--busy')).not.toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.classList.contains('tpcowork-running-phrase--entering')).toBe(false)
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 24 秒），请稍候···',
  )

  // Case 2: Live replace event switches window to a step that started 6s ago -> exits busy and enters busy 4s later.
  act(() => {
    eventSource.replace([
      { type: 'event', event: { type: 'turn/start', seq: 10, time: now - 6_000, data: { turn: 3 } } },
      { type: 'event', event: { type: 'step/start', seq: 11, time: now - 6_000, data: { turn: 3, step: 1 } } },
    ])
  })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  act(() => { vi.advanceTimersByTime(3_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  act(() => { vi.advanceTimersByTime(1_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).not.toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe(
    '当前内网模型算力繁忙，请求排队中（已等待 10 秒），请稍候···',
  )
})

it('safely degrades to normal state when eventSource is absent and verifies tracker edge cases directly', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T10:50:00.000Z'))
  const t0 = Date.now()
  const localeSource = createMockLocaleSource('zh')
  const RunningStatus = createRunningStatus(React, primitives, localeSource, {
    rng: makeDeterministicRng(19),
  })

  // No eventSource / no getEventSource -> stays completely normal past 10s, 12s, and 42s.
  const view = render(React.createElement(RunningStatus, { startTime: t0 }))
  act(() => { vi.advanceTimersByTime(10_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  expect(view.container.querySelector('.tpcowork-running-phrase')?.textContent).toBe('深度求索中')
  act(() => { vi.advanceTimersByTime(2_000) })
  expect(view.container.querySelector('.tpcowork-running-status--busy')).toBeNull()
  expect(RUNNING_PHRASES.zh.playful).toContain(view.container.querySelector('.tpcowork-running-phrase')?.textContent)

  // Direct pure-function check: mid-stream retry shifts anchor to last chunk time instead of jumping to step/start.
  const state = createModelWaitState()
  foldModelWaitEvent(state, { type: 'step/start', time: 1_000, data: { turn: 1, step: 1 } })
  expect(getModelWaitAnchor(state)).toBe(1_000)
  foldModelWaitEvent(state, {
    type: 'assistant/live-chunk',
    time: 20_000,
    data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '部分内容' } },
  })
  expect(getModelWaitAnchor(state)).toBe(20_000)
  foldModelWaitEvent(state, { type: 'llm/retry', time: 20_500, data: { turn: 1, step: 1, retry: 1 } })
  expect(getModelWaitAnchor(state)).toBe(20_000)

  // Direct tracker check with undefined/null eventSource.
  expect(createModelWaitTracker(null).sync()).toBeNull()
})
