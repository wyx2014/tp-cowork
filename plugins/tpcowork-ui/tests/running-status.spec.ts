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
  RUNNING_INITIAL_COPY,
  RUNNING_INITIAL_HOLD_MS,
  RUNNING_PHRASE_INTERVAL_MS,
  RUNNING_PHRASES,
  createRunningStatus,
  createRunningStatusRotator,
  createShuffleBag,
  formatRunningDurationSuffix,
  formatRunningElapsed,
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

  // Unload @tpcowork/dsh-ui and verify the DSH default slot entry is restored.
  await modules.entries.sync(graph(layoutId))
  const remaining = slotsService.entries('conversation.chat.running-status')
  expect(remaining).toHaveLength(1)
  expect(remaining[0].component).toBe(DshDefaultRunningStatus)
})
