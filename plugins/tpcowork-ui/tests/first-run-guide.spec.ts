import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import {
  IMMERSIVE_OVERLAY_BG,
  IMMERSIVE_OVERLAY_BG_VAR,
  IMMERSIVE_OVERLAY_FG,
  IMMERSIVE_OVERLAY_FG_VAR,
  IMMERSIVE_TITLEBAR_ATTR,
  createImmersiveTitlebar,
} from '../src/immersive-titlebar.js'
import {
  FIRST_RUN_GUIDE_KEY,
  FIRST_RUN_THEMES,
  FIRST_RUN_ZOOM_LEVELS,
  createFirstRunGuide,
  createFirstRunGuideState,
  createPartnerPassSimulation,
  isFirstRunGuideCompleted,
} from '../src/first-run-guide.js'

const zh = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/zh.json'), 'utf8')).ui
const en = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/en.json'), 'utf8')).ui
const portraitFixture = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='
const immersiveTitlebar = createImmersiveTitlebar()
const FirstRunGuide = createFirstRunGuide(React, primitives, '0.1.0-rc.85', 'data:image/png;base64,', portraitFixture, createPortal, immersiveTitlebar)

afterEach(() => {
  cleanup()
  immersiveTitlebar.dispose()
  document.documentElement.removeAttribute('data-windows-titlebar')
  document.documentElement.removeAttribute('data-fullscreen')
})

function createStore<T>(initial: T) {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    set(next: T) {
      state = next
      act(() => { for (const listener of [...listeners]) listener() })
    },
  }
}

function mountGuide(
  initialStorage?: [string, string][],
  options?: {
    locales?: { id: string; label: string }[]
    initialLocale?: string
    localePreference?: string
    initialTheme?: 'light' | 'dark' | 'system'
    initialZoomLevel?: number
    zoomAvailable?: boolean
  },
) {
  const storageMap = new Map<string, string>(initialStorage)
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, value) },
  }
  const guideState = createFirstRunGuideState(storage)
  const themePref = options?.initialTheme ?? 'light'
  const themeStore = createStore({
    preference: themePref,
    active: { colorScheme: themePref === 'dark' ? 'dark' : 'light' },
  })
  const initialLocale = options?.initialLocale ?? 'zh-CN'
  const localeStore = createStore({
    active: initialLocale,
    preference: options?.localePreference ?? initialLocale,
    locales: options?.locales ?? [{ id: 'zh-CN', label: '中文' }, { id: 'en', label: 'English' }],
  })
  const zoomStore = createStore({
    available: options?.zoomAvailable ?? true,
    level: options?.initialZoomLevel ?? 0,
    min: -3,
    max: 5,
  })
  const chooseTheme = vi.fn((mode: string) => themeStore.set({
    ...themeStore.get(),
    preference: mode as 'light' | 'dark' | 'system',
    active: { colorScheme: mode === 'dark' ? 'dark' : 'light' },
  }))
  const chooseZoom = vi.fn((level: number) => zoomStore.set({ ...zoomStore.get(), level }))
  const chooseLocale = vi.fn((id: string) => {
    localeStore.set({
      ...localeStore.get(),
      preference: id,
      ...(id !== 'system' ? { active: id } : {}),
    })
  })
  const useGuide = <T,>(selector: (value: boolean) => T) => React.useSyncExternalStore(
    guideState.source.subscribe,
    () => selector(guideState.source.getSnapshot()),
  )
  const Host = () => {
    const activeLocale = React.useSyncExternalStore(localeStore.subscribe, localeStore.get).active
    const dict = activeLocale.startsWith('en') ? en : zh
    return React.createElement(FirstRunGuide, {
      t: (key: string) => dict[key] ?? key,
      useGuide,
      finish: guideState.finish,
      theme: { ...themeStore, choose: chooseTheme },
      locale: { ...localeStore, choose: chooseLocale },
      zoom: { ...zoomStore, choose: chooseZoom },
    })
  }
  const view = render(React.createElement(Host))
  return { view, storageMap, guideState, chooseTheme, chooseZoom, chooseLocale }
}

it('keeps guide constants and bilingual locale dictionaries aligned without removed wizard, work-process, or legacy font keys', () => {
  expect(FIRST_RUN_ZOOM_LEVELS).toEqual([-1, 0, 1])
  expect(FIRST_RUN_THEMES).toEqual(['light', 'dark', 'system'])

  const zhGuideKeys = Object.keys(zh).filter(key => key.startsWith('guide')).sort()
  const enGuideKeys = Object.keys(en).filter(key => key.startsWith('guide')).sort()
  expect(zhGuideKeys).toEqual(enGuideKeys)
  expect(zhGuideKeys.filter(key => key.startsWith('guidePurpose') || key.startsWith('guideProcess') || key.startsWith('guideFont'))).toEqual([])
  expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  expect(zh.guideReopenDescription).not.toContain('工作过程')
  expect(en.guideReopenDescription).not.toMatch(/how much of TP Cowork/i)
  expect(zh.guideCustomizeTp).toBe('配置 TP Cowork 偏好')
  expect(en.guideCustomizeTp).toBe('Customize TP Cowork')
  expect(zh.guideStartWithTp).toBe('和 TP Cowork 开工')
  expect(en.guideStartWithTp).toBe('Start with TP Cowork')
})

it('handles fresh, done, skipped, legacy v1 upgrades, non-completed values, and storage failures safely', () => {
  expect(FIRST_RUN_GUIDE_KEY).toBe('tpcowork.first-run-guide.v2')
  expect(isFirstRunGuideCompleted('done')).toBe(true)
  expect(isFirstRunGuideCompleted('skipped')).toBe(true)
  expect(isFirstRunGuideCompleted(null)).toBe(false)
  expect(isFirstRunGuideCompleted('')).toBe(false)
  expect(isFirstRunGuideCompleted('welcome')).toBe(false)
  expect(isFirstRunGuideCompleted('purpose')).toBe(false)
  expect(isFirstRunGuideCompleted('process')).toBe(false)

  const done = mountGuide([[FIRST_RUN_GUIDE_KEY, 'done']])
  expect(screen.queryByRole('dialog')).toBeNull()
  act(() => { done.guideState.show() })
  expect(screen.getByRole('dialog', { name: '设置 TP Cowork' })).toBeTruthy()

  cleanup()
  mountGuide([[FIRST_RUN_GUIDE_KEY, 'skipped']])
  expect(screen.queryByRole('dialog')).toBeNull()

  // Upgraded installs that only recorded legacy v1 ('done' or 'skipped') see v2 once without
  // mutating existing preferences, work cleanly with the two-step primary CTA and one-step Skip,
  // and stop auto-opening once v2 is completed or skipped.
  for (const [legacyValue, mode, expectedV2] of [
    ['done', 'two-step-start', 'done'],
    ['skipped', 'direct-skip', 'skipped'],
  ] as const) {
    cleanup()
    const upgraded = mountGuide([['tpcowork.first-run-guide.v1', legacyValue]], {
      initialTheme: 'dark',
      initialZoomLevel: 2,
      localePreference: 'system',
    })
    const dialog = screen.getByTestId('first-run-guide')
    expect(dialog.getAttribute('data-theme-resolved')).toBe('dark')
    expect(dialog.getAttribute('data-guide-side')).toBe('front')
    expect(screen.getByTestId('guide-start').textContent).toBe('配置 TP Cowork 偏好')
    expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('customize')
    if (mode === 'two-step-start') {
      // First click on primary CTA flips to back preferences without closing or writing v2.
      fireEvent.click(screen.getByTestId('guide-start'))
      expect(dialog.getAttribute('data-guide-side')).toBe('back')
      expect(upgraded.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBeUndefined()
      expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
      expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')
      expect((dialog.querySelector('input[name="tpcowork-guide-theme"][value="dark"]') as HTMLInputElement).checked).toBe(true)
      expect((dialog.querySelector('input[name="tpcowork-guide-language"][value="system"]') as HTMLInputElement).checked).toBe(true)
      expect(screen.getByTestId('guide-zoom-value').textContent).toBe('121%')
      expect([...dialog.querySelectorAll('input[name="tpcowork-guide-zoom"]')].every(input => !(input as HTMLInputElement).checked)).toBe(true)
      fireEvent.click(screen.getByTestId('guide-start'))
    } else {
      // Top-right Skip dismisses directly from the front face in one step.
      fireEvent.click(screen.getByTestId('guide-skip'))
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(upgraded.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe(expectedV2)
    expect(upgraded.chooseTheme).not.toHaveBeenCalled()
    expect(upgraded.chooseZoom).not.toHaveBeenCalled()
    expect(upgraded.chooseLocale).not.toHaveBeenCalled()
    const nextRun = createFirstRunGuideState({
      getItem: (key: string) => upgraded.storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => { upgraded.storageMap.set(key, value) },
    })
    expect(nextRun.source.getSnapshot()).toBe(false)
    nextRun.show()
    expect(nextRun.source.getSnapshot()).toBe(true)
  }

  cleanup()
  const partialV2 = mountGuide([[FIRST_RUN_GUIDE_KEY, 'process']])
  const partialDialog = screen.getByRole('dialog', { name: '设置 TP Cowork' })
  expect(partialDialog).toBeTruthy()
  expect(screen.getByTestId('guide-start').textContent).toBe('配置 TP Cowork 偏好')
  fireEvent.click(screen.getByTestId('guide-start'))
  expect(partialDialog.getAttribute('data-guide-side')).toBe('back')
  expect(partialV2.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('process')
  expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
  fireEvent.click(screen.getByTestId('guide-start'))
  expect(partialV2.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('done')

  const broken = createFirstRunGuideState({
    getItem() { throw new Error('denied') },
    setItem() { throw new Error('denied') },
  })
  expect(broken.source.getSnapshot()).toBe(false)
  broken.show()
  expect(broken.source.getSnapshot()).toBe(true)
  broken.finish('done')
  expect(broken.source.getSnapshot()).toBe(false)
})

it('renders the TP Cowork partner pass front, flips to back preferences, persists live choices, and never touches work process', () => {
  const fixture = mountGuide()
  const dialog = screen.getByTestId('first-run-guide')
  expect(dialog.getAttribute('data-guide-side')).toBe('front')
  expect(dialog.getAttribute('data-theme-resolved')).toBe('light')

  // Front face content & portrait
  const portrait = screen.getByTestId('guide-portrait') as HTMLImageElement
  expect(portrait.getAttribute('src')).toBe(portraitFixture)
  const front = screen.getByTestId('guide-card-front')
  expect(front.textContent).toContain('TP Cowork')
  expect(front.textContent).toContain('你的 AI 办公搭档')
  expect(front.textContent).toContain('很高兴与你共事。')
  expect(front.textContent).toContain('今天想从哪里开始？')
  expect(front.textContent).toContain('CREW PASS')
  expect(front.textContent).toContain('TP—001')
  expect(front.querySelector('.tpcowork-pass-seal')).toBeTruthy()
  expect(front.querySelector('.tpcowork-pass-fluke')).toBeNull()
  expect(front.querySelector('#tpcowork-pass-foil, #tpcowork-pass-foiledge')).toBeNull()
  expect(front.querySelector('.tpcowork-pass-barcode')).toBeTruthy()
  expect(dialog.textContent).not.toContain('工作过程')
  expect(dialog.textContent).not.toMatch(/gemini/i)
  expect(screen.getByTestId('guide-watermark').textContent).toBe('TP Cowork')
  expect(screen.getByTestId('guide-start').textContent).toBe('配置 TP Cowork 偏好')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('customize')
  expect(screen.getByTestId('guide-backdrop').getAttribute('aria-hidden')).toBe('true')

  // First click on the primary CTA flips to back preferences instead of closing the guide
  fireEvent.click(screen.getByTestId('guide-start'))
  expect(dialog.getAttribute('data-guide-side')).toBe('back')
  expect(fixture.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBeUndefined()
  expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')
  expect(screen.getByTestId('guide-flip').textContent).toContain('翻回正面')
  expect(screen.getByRole('heading', { name: '搭档偏好' })).toBeTruthy()

  // Ice Waterline back artwork & footer metadata stay aria-hidden without Concept A leftovers or forbidden motifs
  const back = screen.getByTestId('guide-card-back')
  expect(back.querySelector('.tpcowork-pass-back-prism')?.getAttribute('aria-hidden')).toBe('true')
  expect(back.querySelector('.tpcowork-pass-back-art')?.getAttribute('aria-hidden')).toBe('true')
  expect(back.querySelector('.tpcowork-pass-back-top')?.getAttribute('aria-hidden')).toBe('true')
  expect(back.querySelector('.tpcowork-pass-back-gloss')?.getAttribute('aria-hidden')).toBe('true')
  expect(back.querySelector('.tpcowork-pass-back-footer')?.getAttribute('aria-hidden')).toBe('true')
  expect(back.querySelectorAll('.tpcowork-pass-back-orbit')).toHaveLength(2)
  expect(back.querySelectorAll('.tpcowork-pass-back-wave')).toHaveLength(6)
  expect(back.querySelector('.tpcowork-pass-back-edition i')).toBeTruthy()
  expect(back.querySelector('.tpcowork-pass-back-barcode')).toBeTruthy()
  expect(back.querySelector('.tpcowork-pass-back-stamp-ring')).toBeTruthy()
  expect(back.querySelector('.tpcowork-pass-back-dash, .tpcowork-pass-back-chip, .tpcowork-pass-back-star, .tpcowork-pass-back-watermark')).toBeNull()
  expect(back.textContent).toContain('TP Cowork')
  expect(back.textContent).toContain('CREW PASS')
  expect(back.textContent).toContain('CREW PASS · TP—001')
  expect(back.textContent).toContain('AI 办公搭档')

  // Only Language, Theme, and Interface zoom fieldsets exist on the back, with live percentage readout
  const fieldsets = dialog.querySelectorAll('.tpcowork-pass-prefs fieldset')
  expect(fieldsets).toHaveLength(3)
  expect(screen.getByTestId('guide-zoom-value').textContent).toBe('100%')
  expect(screen.getByTestId('guide-card-back').textContent).not.toMatch(/\b\d+\s*px\b/i)
  const zoomSpans = [...dialog.querySelectorAll('input[name="tpcowork-guide-zoom"] + span')] as HTMLElement[]
  expect(zoomSpans.map(span => span.textContent)).toEqual(['小', '标准', '大'])
  expect(zoomSpans.every(span => !span.style.getPropertyValue('--tpcowork-pass-sample') && !span.style.fontSize)).toBe(true)

  // Clicking on a preference legend inside the back panel never flips back to front
  fireEvent.pointerDown(fieldsets[0].querySelector('legend')!, { isPrimary: true, button: 0, pointerId: 1 })
  fireEvent.pointerUp(fieldsets[0].querySelector('legend')!, { isPrimary: true, button: 0, pointerId: 1 })
  expect(dialog.getAttribute('data-guide-side')).toBe('back')

  // Selecting each preference updates live and stays firmly on the back face
  fireEvent.click(screen.getByLabelText('English'))
  expect(fixture.chooseLocale).toHaveBeenCalledWith('en')
  expect(dialog.getAttribute('data-guide-side')).toBe('back')
  expect(screen.getByRole('heading', { name: 'Preferences' })).toBeTruthy()
  expect(back.textContent).toContain('Your AI coworker')
  expect(screen.getByTestId('guide-start').textContent).toBe('Start with TP Cowork')

  fireEvent.click(dialog.querySelector('input[name="tpcowork-guide-language"][value="system"]')!)
  expect(fixture.chooseLocale).toHaveBeenCalledWith('system')
  expect(dialog.getAttribute('data-guide-side')).toBe('back')

  fireEvent.click(screen.getByLabelText('中文'))
  expect(fixture.chooseLocale).toHaveBeenCalledWith('zh-CN')
  expect(dialog.getAttribute('data-guide-side')).toBe('back')

  fireEvent.click(screen.getByLabelText('深色'))
  expect(fixture.chooseTheme).toHaveBeenCalledWith('dark')
  expect(dialog.getAttribute('data-theme-resolved')).toBe('dark')
  expect(dialog.getAttribute('data-guide-side')).toBe('back')

  fireEvent.click(screen.getByLabelText('小 · 91%'))
  expect(fixture.chooseZoom).toHaveBeenCalledWith(-1)
  expect(screen.getByTestId('guide-zoom-value').textContent).toBe('91%')
  expect(dialog.getAttribute('data-guide-side')).toBe('back')

  fireEvent.click(screen.getByLabelText('大 · 110%'))
  expect(fixture.chooseZoom).toHaveBeenCalledWith(1)
  expect(screen.getByTestId('guide-zoom-value').textContent).toBe('110%')
  expect(screen.getByTestId('guide-card-back').textContent).not.toMatch(/\b\d+\s*px\b/i)
  expect(dialog.getAttribute('data-guide-side')).toBe('back')

  // Escape on back flips back to front, preserving chosen values and keeping the Start CTA
  fireEvent.keyDown(dialog, { key: 'Escape' })
  expect(dialog.getAttribute('data-guide-side')).toBe('front')
  expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')

  // Keyboard click (detail: 0) on front flips back to preferences and preserves selections
  fireEvent.click(screen.getByTestId('guide-card-front'))
  expect(dialog.getAttribute('data-guide-side')).toBe('back')
  expect((dialog.querySelector('input[name="tpcowork-guide-theme"][value="dark"]') as HTMLInputElement).checked).toBe(true)
  expect((dialog.querySelector('input[name="tpcowork-guide-zoom"][value="1"]') as HTMLInputElement).checked).toBe(true)

  // Start with TP Cowork records done and closes without simulated conversation or replay
  fireEvent.click(screen.getByTestId('guide-start'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fixture.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('done')

  // Reopen resets to front face and two-step customize CTA, and Skip dismisses directly in one step
  act(() => { fixture.guideState.show() })
  const reopened = screen.getByTestId('first-run-guide')
  expect(reopened.getAttribute('data-guide-side')).toBe('front')
  expect(screen.getByTestId('guide-start').textContent).toBe('配置 TP Cowork 偏好')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('customize')
  fireEvent.click(screen.getByTestId('guide-skip'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fixture.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('skipped')
})

it('handles two-step primary CTA transitions across flip-back, direct card tap, English locale, skip, and reopen', () => {
  // 1. Flip to back via primary CTA, flip back to front -> CTA stays "和 TP Cowork 开工" and finishes on click
  const zhFixture = mountGuide()
  const zhDialog = screen.getByTestId('first-run-guide')
  expect(screen.getByTestId('guide-start').textContent).toBe('配置 TP Cowork 偏好')
  fireEvent.click(screen.getByTestId('guide-start'))
  expect(zhDialog.getAttribute('data-guide-side')).toBe('back')
  expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
  fireEvent.click(screen.getByTestId('guide-flip'))
  expect(zhDialog.getAttribute('data-guide-side')).toBe('front')
  expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')
  fireEvent.click(screen.getByTestId('guide-start'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(zhFixture.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('done')

  // Reopening resets CTA back to "配置 TP Cowork 偏好"
  act(() => { zhFixture.guideState.show() })
  expect(screen.getByTestId('first-run-guide').getAttribute('data-guide-side')).toBe('front')
  expect(screen.getByTestId('guide-start').textContent).toBe('配置 TP Cowork 偏好')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('customize')

  // 2. Directly tapping the front badge flips to back and automatically switches CTA to "和 TP Cowork 开工"
  const stage = screen.getByTestId('guide-stage')
  const front = screen.getByTestId('guide-card-front')
  vi.spyOn(front, 'getBoundingClientRect').mockReturnValue({
    x: 490, y: 129, left: 490, top: 129, right: 790, bottom: 551, width: 300, height: 422, toJSON: () => ({}),
  } as DOMRect)
  fireEvent.pointerDown(front, { isPrimary: true, button: 0, pointerId: 7, clientX: 640, clientY: 320 })
  fireEvent.pointerUp(stage, { isPrimary: true, button: 0, pointerId: 7, clientX: 640, clientY: 320 })
  expect(screen.getByTestId('first-run-guide').getAttribute('data-guide-side')).toBe('back')
  expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')

  // 3. English locale shows "Customize TP Cowork" initially, then switches to "Start with TP Cowork" after flip
  cleanup()
  const enFixture = mountGuide(undefined, { initialLocale: 'en' })
  const enDialog = screen.getByTestId('first-run-guide')
  expect(enDialog.getAttribute('data-guide-side')).toBe('front')
  expect(screen.getByTestId('guide-start').textContent).toBe('Customize TP Cowork')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('customize')
  fireEvent.click(screen.getByTestId('guide-start'))
  expect(enDialog.getAttribute('data-guide-side')).toBe('back')
  expect(enFixture.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBeUndefined()
  expect(screen.getByTestId('guide-start').textContent).toBe('Start with TP Cowork')
  expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')
  fireEvent.click(screen.getByTestId('guide-flip'))
  expect(enDialog.getAttribute('data-guide-side')).toBe('front')
  expect(screen.getByTestId('guide-start').textContent).toBe('Start with TP Cowork')

  // 4. Top-right Skip dismisses immediately from initial front without flipping
  cleanup()
  const skipFixture = mountGuide(undefined, { initialLocale: 'en' })
  expect(screen.getByTestId('guide-start').textContent).toBe('Customize TP Cowork')
  fireEvent.click(screen.getByTestId('guide-skip'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(skipFixture.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('skipped')
})

it('portals to document.body, locks only #root, syncs immersive titlebar colors with theme, and traps Tab on Windows/Linux', () => {
  const inertDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert')
  Object.defineProperty(HTMLElement.prototype, 'inert', {
    configurable: true,
    get(this: HTMLElement) { return this.hasAttribute('inert') },
    set(this: HTMLElement, value: boolean) { this.toggleAttribute('inert', value) },
  })
  const html = document.documentElement
  html.setAttribute('data-windows-titlebar', '')
  const appRoot = document.createElement('div')
  appRoot.id = 'root'
  const siblingModal = document.createElement('div')
  siblingModal.setAttribute('data-dsh-modal-part', 'overlay')
  document.body.append(appRoot, siblingModal)

  try {
    mountGuide()
    const dialog = screen.getByTestId('first-run-guide')
    expect(dialog.parentElement).toBe(document.body)
    expect(appRoot.hasAttribute('inert')).toBe(true)
    expect(appRoot.getAttribute('aria-hidden')).toBe('true')
    expect(appRoot.hasAttribute('hidden')).toBe(false)
    // Sibling overlays such as LoginGate or ForceUpdateLockModal must never be inerted or hidden by FirstRunGuide.
    expect(siblingModal.hasAttribute('inert')).toBe(false)
    expect(siblingModal.hasAttribute('aria-hidden')).toBe(false)
    expect(siblingModal.hasAttribute('hidden')).toBe(false)

    // Immersive titlebar attribute and light overlay colors are active immediately.
    expect(html.getAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe('')
    expect(html.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR)).toBe(IMMERSIVE_OVERLAY_BG)
    expect(html.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.light)

    // Tab wraps strictly inside the guide even under data-windows-titlebar (no caption menu bypass).
    const skipBtn = screen.getByTestId('guide-skip')
    const flipBtn = screen.getByTestId('guide-flip')
    flipBtn.focus()
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(document.activeElement).toBe(skipBtn)
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(flipBtn)

    // Flipping to back and toggling dark/light theme syncs --dsh-windows-titlebar-overlay-fg live.
    fireEvent.click(flipBtn)
    fireEvent.click(screen.getByLabelText('深色'))
    expect(html.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.dark)
    fireEvent.click(screen.getByLabelText('浅色'))
    expect(html.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.light)

    // Finishing the guide unlocks #root and removes immersive titlebar state completely.
    fireEvent.click(screen.getByTestId('guide-start'))
    expect(appRoot.hasAttribute('inert')).toBe(false)
    expect(appRoot.hasAttribute('aria-hidden')).toBe(false)
    expect(html.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(false)
    expect(html.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR)).toBe('')
    expect(html.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe('')
  } finally {
    appRoot.remove()
    siblingModal.remove()
    if (inertDescriptor) Object.defineProperty(HTMLElement.prototype, 'inert', inertDescriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, 'inert')
  }
})

it('supports extra registered locales, non-preset zoom levels, and hides zoom when desktop zoom is unavailable', () => {
  mountGuide(undefined, {
    locales: [
      { id: 'zh-CN', label: '中文' },
      { id: 'en', label: 'English' },
      { id: 'ja', label: '日本語' },
    ],
    initialZoomLevel: -2,
  })
  fireEvent.click(screen.getByTestId('guide-flip'))
  const dialog = screen.getByTestId('first-run-guide')
  expect(dialog.querySelector('.tpcowork-pass-prefs')?.getAttribute('data-compact')).toBe('true')
  const langInputs = [...dialog.querySelectorAll('input[name="tpcowork-guide-language"]')] as HTMLInputElement[]
  expect(langInputs.map(input => input.value)).toEqual(['zh-CN', 'en', 'ja', 'system'])
  expect(screen.getByTestId('guide-zoom-value').textContent).toBe('83%')
  expect(screen.getByTestId('guide-card-back').textContent).not.toMatch(/\b\d+\s*px\b/i)
  const zoomInputs = [...dialog.querySelectorAll('input[name="tpcowork-guide-zoom"]')] as HTMLInputElement[]
  expect(zoomInputs.every(input => !input.checked)).toBe(true)

  // Plain browser without desktop zoom bridge omits the zoom fieldset cleanly.
  cleanup()
  mountGuide(undefined, { zoomAvailable: false })
  fireEvent.click(screen.getByTestId('guide-flip'))
  const webDialog = screen.getByTestId('first-run-guide')
  expect(webDialog.querySelectorAll('.tpcowork-pass-prefs fieldset')).toHaveLength(2)
  expect(webDialog.querySelector('input[name="tpcowork-guide-zoom"]')).toBeNull()
})

it('simulates elastic pull-down bounce, entry drop, and 180° lanyard twist coupling on flip', () => {
  const scale = 422 / 2.25
  const hangY = 2.25 / 2 - 13 / scale
  const restPx = 116
  const rig = createPartnerPassSimulation()

  // Resting equilibrium sits right at 116px under gravity with finite strap tension stretch.
  for (let i = 0; i < 180; i++) rig.step(1 / 60)
  const eqY = -rig.sim.nodes[4].y * scale
  expect(eqY).toBeGreaterThan(114)
  expect(eqY).toBeLessThan(118)

  // Entry drop starts elevated above rest, bounces past rest, and settles cleanly.
  rig.place(false, true)
  const dropStartY = -rig.sim.nodes[4].y * scale
  expect(dropStartY).toBeLessThan(40)
  let dropMaxY = -Infinity
  let dropMinAfterPeak = Infinity
  let sawDropPeak = false
  for (let i = 0; i < 240; i++) {
    rig.step(1 / 60)
    const y = -rig.sim.nodes[4].y * scale
    if (y > dropMaxY) dropMaxY = y
    if (y > eqY + 12) sawDropPeak = true
    if (sawDropPeak && y < dropMinAfterPeak) dropMinAfterPeak = y
  }
  expect(dropMaxY - restPx).toBeGreaterThan(15)
  expect(dropMinAfterPeak - restPx).toBeLessThan(-6)

  // Pulling down +95px stretches the chain, and releasing yields a clear upward overshoot and secondary bounce.
  rig.place(false, false)
  rig.sim.grab = {
    local: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    from: { x: 0, y: rig.sim.body.position.y, z: 0 },
    target: { x: 0, y: -(restPx + 95) / scale - hangY, z: 0 },
  }
  for (let i = 0; i < 18; i++) rig.step(1 / 60)
  const stretchedY = -rig.sim.nodes[4].y * scale
  expect(stretchedY - restPx).toBeGreaterThan(85)
  rig.sim.grab = null
  let minY = Infinity
  let secondMaxY = -Infinity
  let settledFrame = 0
  for (let i = 1; i <= 300; i++) {
    rig.step(1 / 60)
    const y = -rig.sim.nodes[4].y * scale
    if (y < minY) minY = y
    if (i > 12 && y > secondMaxY) secondMaxY = y
    if (!settledFrame && rig.sim.calm > 0.25) settledFrame = i
  }
  expect(minY).toBeGreaterThan(10)
  expect(minY - restPx).toBeLessThan(-40)
  expect(secondMaxY - restPx).toBeGreaterThan(12)
  expect(settledFrame).toBeGreaterThan(0)

  // Flipping injects spin and a slight hop, passes through 65°-115°, settles twisted 180°, and flips back to 0°.
  rig.place(false, false)
  rig.flip(1)
  let sawMidTwist = false
  let minFlipY = Infinity
  let maxTwistDeg = 0
  for (let i = 0; i < 240; i++) {
    rig.step(1 / 60)
    const deg = (rig.sim.twist * 180) / Math.PI
    const y = -rig.sim.nodes[4].y * scale
    if (deg >= 65 && deg <= 115) sawMidTwist = true
    if (y < minFlipY) minFlipY = y
    if (deg > maxTwistDeg) maxTwistDeg = deg
  }
  expect(sawMidTwist).toBe(true)
  expect(minFlipY).toBeLessThan(restPx - 4)
  expect(maxTwistDeg).toBeGreaterThan(185)
  expect((rig.sim.twist * 180) / Math.PI).toBeGreaterThan(178)
  expect((rig.sim.twist * 180) / Math.PI).toBeLessThan(182)

  rig.flip(-1)
  for (let i = 0; i < 240; i++) rig.step(1 / 60)
  expect(Math.abs((rig.sim.twist * 180) / Math.PI)).toBeLessThan(2)
})

it('skips automatic entry motion under prefers-reduced-motion while preserving full drag rebound and flip twist physics', () => {
  const originalMatchMedia = window.matchMedia
  const originalRAF = window.requestAnimationFrame
  const originalCancelRAF = window.cancelAnimationFrame
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  let nextFrameId = 1
  const pendingFrames = new Map<number, FrameRequestCallback>()
  const raf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextFrameId++
    pendingFrames.set(id, cb)
    return id
  })
  const cancelRaf = vi.fn((id: number) => { pendingFrames.delete(id) })
  const flushFrames = (maxCount: number, startNow: number, onStep?: () => void) => {
    let now = startNow
    for (let i = 0; i < maxCount && pendingFrames.size > 0; i++) {
      now += 16
      const batch = [...pendingFrames.values()]
      pendingFrames.clear()
      for (const cb of batch) cb(now)
      onStep?.()
    }
    return now
  }
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  })) as typeof window.matchMedia
  window.requestAnimationFrame = raf
  window.cancelAnimationFrame = cancelRaf
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1280 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 820 })
  try {
    mountGuide()
    const dialog = screen.getByTestId('first-run-guide')
    const stage = screen.getByTestId('guide-stage')
    const front = screen.getByTestId('guide-card-front')
    const grip = screen.getByTestId('guide-grip')
    const portrait = screen.getByTestId('guide-portrait')
    const scene = dialog.querySelector('.tpcowork-pass-scene')!

    // Grip precedes scene in DOM order so cutout slot hole and upper metal ring remain grabbable without blocking card face.
    expect(Boolean(grip.compareDocumentPosition(scene) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(parseFloat(grip.style.height)).toBeGreaterThan(150)
    expect(front.getAttribute('draggable')).toBe('false')
    expect(portrait.getAttribute('draggable')).toBe('false')

    const dragEvent = new Event('dragstart', { bubbles: true, cancelable: true })
    front.dispatchEvent(dragEvent)
    expect(dragEvent.defaultPrevented).toBe(true)

    // (a) Initial open skips automatic entry drop animation under reduced motion (zero queued frames).
    expect(pendingFrames.size).toBe(0)
    const restY = Number(stage.getAttribute('data-pass-hang-y'))
    expect(restY).toBeCloseTo(116, 0)

    vi.spyOn(front, 'getBoundingClientRect').mockReturnValue({
      x: 490, y: 129, left: 490, top: 129, right: 790, bottom: 551, width: 300, height: 422, toJSON: () => ({}),
    } as DOMRect)

    // (b) Dragging down stretches the pass, releasing plays full upward rebound overshoot, then settles and stops rAF.
    let now = performance.now()
    fireEvent.pointerDown(front, { isPrimary: true, button: 0, pointerId: 1, clientX: 640, clientY: 280 })
    fireEvent.pointerMove(stage, { isPrimary: true, button: 0, pointerId: 1, clientX: 640, clientY: 430 })
    expect(dialog.classList.contains('tpcowork-guide-dragging')).toBe(true)
    now = flushFrames(16, now)
    expect(Number(stage.getAttribute('data-pass-hang-y')) - restY).toBeGreaterThan(60)

    fireEvent.pointerUp(stage, { isPrimary: true, button: 0, pointerId: 1, clientX: 640, clientY: 430 })
    expect(dialog.classList.contains('tpcowork-guide-dragging')).toBe(false)
    expect(dialog.getAttribute('data-guide-side')).toBe('front')
    expect(pendingFrames.size).toBeGreaterThan(0)
    let minReboundY = Infinity
    now = flushFrames(360, now, () => {
      const y = Number(stage.getAttribute('data-pass-hang-y'))
      if (y < minReboundY) minReboundY = y
    })
    expect(minReboundY).toBeLessThan(restY - 25)
    expect(Number(stage.getAttribute('data-pass-hang-y'))).toBeCloseTo(116, 0)
    expect(pendingFrames.size).toBe(0)

    // (c) Clicking primary "配置 TP Cowork 偏好" CTA runs the full 0°→90°→180° lanyard twist animation
    // under prefers-reduced-motion, does not close the guide, switches CTA to "和 TP Cowork 开工", and stops rAF.
    expect(screen.getByTestId('guide-start').textContent).toBe('配置 TP Cowork 偏好')
    expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('customize')
    fireEvent.click(screen.getByTestId('guide-start'))
    expect(screen.queryByRole('dialog')).toBe(dialog)
    expect(dialog.getAttribute('data-guide-side')).toBe('back')
    expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
    expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')
    expect(pendingFrames.size).toBeGreaterThan(0)
    let sawMidFlipToBack = false
    now = flushFrames(360, now, () => {
      const deg = Math.abs(Number(stage.getAttribute('data-pass-twist-deg')))
      if (deg >= 65 && deg <= 115) sawMidFlipToBack = true
    })
    expect(sawMidFlipToBack).toBe(true)
    expect(Math.abs(Number(stage.getAttribute('data-pass-twist-deg')))).toBeGreaterThan(175)
    expect(pendingFrames.size).toBe(0)

    // (d) Flipping again unwinds through 65°–115° back to front (< 5°), stops rAF, and keeps the Start CTA.
    fireEvent.click(screen.getByTestId('guide-flip'))
    expect(dialog.getAttribute('data-guide-side')).toBe('front')
    expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
    expect(screen.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')
    expect(pendingFrames.size).toBeGreaterThan(0)
    let sawMidFlipToFront = false
    flushFrames(360, now, () => {
      const deg = Math.abs(Number(stage.getAttribute('data-pass-twist-deg')))
      if (deg >= 65 && deg <= 115) sawMidFlipToFront = true
    })
    expect(sawMidFlipToFront).toBe(true)
    expect(Math.abs(Number(stage.getAttribute('data-pass-twist-deg')))).toBeLessThan(5)
    expect(pendingFrames.size).toBe(0)
  } finally {
    window.matchMedia = originalMatchMedia
    window.requestAnimationFrame = originalRAF
    window.cancelAnimationFrame = originalCancelRAF
    if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth)
    else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
    if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight)
    else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
  }
})

it('defers the entry drop while #dsh-startup covers the page, plays once ready/removed or timed out, and cleans up on unmount', async () => {
  const originalMatchMedia = window.matchMedia
  const originalRAF = window.requestAnimationFrame
  const originalCancelRAF = window.cancelAnimationFrame
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  let reducedMotion = false
  let nextFrameId = 1
  const pendingFrames = new Map<number, FrameRequestCallback>()
  const raf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextFrameId++
    pendingFrames.set(id, cb)
    return id
  })
  const cancelRaf = vi.fn((id: number) => { pendingFrames.delete(id) })
  const flushFrames = (maxCount: number, startNow: number) => {
    let now = startNow
    for (let i = 0; i < maxCount && pendingFrames.size > 0; i++) {
      now += 16
      const batch = [...pendingFrames.values()]
      pendingFrames.clear()
      for (const cb of batch) cb(now)
    }
    return now
  }
  window.matchMedia = vi.fn((query: string) => ({
    matches: reducedMotion && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  })) as typeof window.matchMedia
  window.requestAnimationFrame = raf
  window.cancelAnimationFrame = cancelRaf
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1280 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 820 })

  const addStartupCover = () => {
    const cover = document.createElement('div')
    cover.id = 'dsh-startup'
    document.body.classList.remove('dsh-startup-ready')
    document.body.appendChild(cover)
    return cover
  }

  try {
    // (1) Adding body.dsh-startup-ready triggers the deferred entry drop immediately.
    const coverA = addStartupCover()
    mountGuide()
    const stageA = screen.getByTestId('guide-stage')
    expect(pendingFrames.size).toBe(0)
    expect(Number(stageA.getAttribute('data-pass-hang-y'))).toBeLessThan(40)

    document.body.classList.add('dsh-startup-ready')
    await Promise.resolve()
    expect(pendingFrames.size).toBeGreaterThan(0)
    flushFrames(360, performance.now())
    expect(Number(stageA.getAttribute('data-pass-hang-y'))).toBeCloseTo(116, 0)
    expect(pendingFrames.size).toBe(0)
    coverA.remove()
    document.body.classList.remove('dsh-startup-ready')
    cleanup()

    // (2) Removing #dsh-startup directly also triggers the deferred entry drop immediately.
    const coverB = addStartupCover()
    mountGuide()
    expect(pendingFrames.size).toBe(0)
    coverB.remove()
    await Promise.resolve()
    expect(pendingFrames.size).toBeGreaterThan(0)
    flushFrames(360, performance.now())
    expect(pendingFrames.size).toBe(0)
    cleanup()

    // (3) Timeout fallback plays the entry drop if #dsh-startup never clears, and unmount cleans up timers/observers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const coverC = addStartupCover()
    mountGuide()
    expect(pendingFrames.size).toBe(0)
    vi.advanceTimersByTime(2600)
    expect(pendingFrames.size).toBeGreaterThan(0)
    pendingFrames.clear()
    coverC.remove()
    cleanup()

    const coverD = addStartupCover()
    const unmounted = mountGuide()
    expect(pendingFrames.size).toBe(0)
    unmounted.view.unmount()
    document.body.classList.add('dsh-startup-ready')
    coverD.remove()
    await Promise.resolve()
    vi.advanceTimersByTime(5000)
    expect(pendingFrames.size).toBe(0)
    document.body.classList.remove('dsh-startup-ready')
    vi.useRealTimers()
    cleanup()

    // (4) Clicking two-step primary CTA ("配置 TP Cowork 偏好") or Skip while #dsh-startup is still
    // covering interrupts the startup wait cleanly without leaking timers or observers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const coverF = addStartupCover()
    mountGuide()
    const dialogF = screen.getByTestId('first-run-guide')
    const stageF = screen.getByTestId('guide-stage')
    expect(pendingFrames.size).toBe(0)
    expect(screen.getByTestId('guide-start').textContent).toBe('配置 TP Cowork 偏好')
    fireEvent.click(screen.getByTestId('guide-start'))
    expect(dialogF.getAttribute('data-guide-side')).toBe('back')
    expect(screen.getByTestId('guide-start').textContent).toBe('和 TP Cowork 开工')
    expect(pendingFrames.size).toBeGreaterThan(0)
    flushFrames(360, performance.now())
    expect(Number(stageF.getAttribute('data-pass-hang-y'))).toBeCloseTo(116, 0)
    expect(Math.abs(Number(stageF.getAttribute('data-pass-twist-deg')))).toBeGreaterThan(175)
    expect(pendingFrames.size).toBe(0)
    document.body.classList.add('dsh-startup-ready')
    coverF.remove()
    await Promise.resolve()
    vi.advanceTimersByTime(5000)
    expect(pendingFrames.size).toBe(0)
    document.body.classList.remove('dsh-startup-ready')
    cleanup()

    const coverG = addStartupCover()
    const skippedWhileCovering = mountGuide()
    expect(pendingFrames.size).toBe(0)
    fireEvent.click(screen.getByTestId('guide-skip'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(skippedWhileCovering.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('skipped')
    document.body.classList.add('dsh-startup-ready')
    coverG.remove()
    await Promise.resolve()
    vi.advanceTimersByTime(5000)
    expect(pendingFrames.size).toBe(0)
    document.body.classList.remove('dsh-startup-ready')
    vi.useRealTimers()
    cleanup()

    // (5) Under prefers-reduced-motion, #dsh-startup causes zero delay and settles immediately at rest.
    reducedMotion = true
    const coverE = addStartupCover()
    mountGuide()
    expect(pendingFrames.size).toBe(0)
    expect(Number(screen.getByTestId('guide-stage').getAttribute('data-pass-hang-y'))).toBeCloseTo(116, 0)
    document.body.classList.add('dsh-startup-ready')
    await Promise.resolve()
    expect(pendingFrames.size).toBe(0)
    coverE.remove()
    document.body.classList.remove('dsh-startup-ready')
  } finally {
    vi.useRealTimers()
    document.getElementById('dsh-startup')?.remove()
    document.body.classList.remove('dsh-startup-ready')
    window.matchMedia = originalMatchMedia
    window.requestAnimationFrame = originalRAF
    window.cancelAnimationFrame = originalCancelRAF
    if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth)
    else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
    if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight)
    else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
  }
})
