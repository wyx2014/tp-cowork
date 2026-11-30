import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import {
  FIRST_RUN_FONT_SIZES,
  FIRST_RUN_GUIDE_KEY,
  FIRST_RUN_PROCESSES,
  FIRST_RUN_STEPS,
  createFirstRunGuide,
  createFirstRunGuideState,
  resolveFirstRunStep,
} from '../src/first-run-guide.js'

const zh = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/zh.json'), 'utf8')).ui
const en = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/en.json'), 'utf8')).ui
const FirstRunGuide = createFirstRunGuide(React, primitives, '0.1.0-rc.71', 'data:image/png;base64,')

afterEach(() => { cleanup() })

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

function mountGuide(initialStorage?: [string, string][]) {
  const storageMap = new Map<string, string>(initialStorage)
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, value) },
  }
  const guideState = createFirstRunGuideState(storage)
  const themeStore = createStore({ preference: 'light', fontSizes: { text: 14 } })
  const prefStore = createStore({ followSystemLanguage: false })
  const localeStore = createStore({
    active: 'zh-CN',
    locales: [{ id: 'zh-CN', label: '简体中文' }, { id: 'en', label: 'English' }],
  })
  const workStore = createStore({ process: 'standard' })
  const chooseTheme = vi.fn((mode: string) => themeStore.set({ ...themeStore.get(), preference: mode }))
  const chooseFontSize = vi.fn((px: number) => themeStore.set({ ...themeStore.get(), fontSizes: { text: px } }))
  const chooseLocale = vi.fn((id: string) => {
    prefStore.set({ followSystemLanguage: id === 'system' })
    if (id !== 'system') localeStore.set({ ...localeStore.get(), active: id })
  })
  const chooseProcess = vi.fn((mode: string) => workStore.set({ process: mode }))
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
      theme: { ...themeStore, choose: chooseTheme, chooseFontSize },
      preferences: prefStore,
      locale: { ...localeStore, choose: chooseLocale },
      work: { ...workStore, chooseProcess },
    })
  }
  const view = render(React.createElement(Host))
  return { view, storageMap, guideState, chooseTheme, chooseFontSize, chooseLocale, chooseProcess }
}

it('omits the removed purpose step from step definitions, fallback normalization, and locale dictionaries', () => {
  expect(FIRST_RUN_STEPS).toEqual(['welcome', 'language', 'theme', 'fontSize', 'process', 'success'])
  expect(FIRST_RUN_STEPS).not.toContain('purpose')
  expect(FIRST_RUN_FONT_SIZES).toEqual([13, 14, 16])
  expect(FIRST_RUN_PROCESSES).toEqual(['compact', 'standard', 'detailed'])
  expect(resolveFirstRunStep('purpose')).toBe('process')
  expect(resolveFirstRunStep('unknown-step')).toBe('welcome')
  expect(resolveFirstRunStep(null as never)).toBe('welcome')
  expect(resolveFirstRunStep('fontSize')).toBe('fontSize')

  const zhGuideKeys = Object.keys(zh).filter(key => key.startsWith('guide')).sort()
  const enGuideKeys = Object.keys(en).filter(key => key.startsWith('guide')).sort()
  expect(zhGuideKeys).toEqual(enGuideKeys)
  expect(zhGuideKeys.filter(key => key.startsWith('guidePurpose'))).toEqual([])
  expect(zh.guideWelcomeBody).not.toContain('使用场景')
  expect(zh.guideReopenDescription).not.toContain('使用场景')
  expect(en.guideWelcomeBody).not.toMatch(/how you'll use/i)
  expect(en.guideReopenDescription).not.toMatch(/how you'll use/i)
})

it('preserves saved done/skipped completion states and handles storage failures safely', () => {
  const done = mountGuide([[FIRST_RUN_GUIDE_KEY, 'done']])
  expect(screen.queryByRole('dialog')).toBeNull()
  act(() => { done.guideState.show() })
  expect(screen.getByRole('dialog', { name: '设置 TP Cowork' })).toBeTruthy()

  cleanup()
  const skipped = mountGuide([[FIRST_RUN_GUIDE_KEY, 'skipped']])
  expect(screen.queryByRole('dialog')).toBeNull()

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

it('walks through all 6 steps in order, skips purpose completely, and summarizes saved choices on completion', () => {
  const fixture = mountGuide()
  const progress = () => document.querySelector('.tpcowork-guide-progress > span')?.textContent
  const heading = () => screen.getByRole('heading', { level: 1 }).textContent

  // 1 / 6: welcome
  expect(progress()).toBe('1 / 6')
  expect(heading()).toBe('欢迎使用 TP Cowork')
  expect(document.querySelector('.tpcowork-guide-badge')?.textContent).toBe('预览版 · v0.1.0-rc.71')
  const overview = [...document.querySelectorAll('[data-testid="guide-overview-items"] .tpcowork-guide-overview-text')]
    .map(node => node.textContent)
  expect(overview).toEqual(['界面语言', '界面主题', '界面字号', '工作过程'])
  expect(screen.queryByRole('button', { name: '上一步' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '开始设置' }))

  // 2 / 6: language
  expect(progress()).toBe('2 / 6')
  expect(heading()).toBe('选择界面语言')
  fireEvent.click(screen.getByLabelText('English'))
  expect(fixture.chooseLocale).toHaveBeenCalledWith('en')
  expect(heading()).toBe('Choose a language')
  fireEvent.click(screen.getByLabelText('简体中文'))
  expect(heading()).toBe('选择界面语言')
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))

  // 3 / 6: theme
  expect(progress()).toBe('3 / 6')
  expect(heading()).toBe('选择界面主题')
  fireEvent.click(screen.getByText('深色'))
  expect(fixture.chooseTheme).toHaveBeenCalledWith('dark')
  fireEvent.click(screen.getByRole('button', { name: '上一步' }))
  expect(progress()).toBe('2 / 6')
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))
  expect((document.querySelector('input[value="dark"]') as HTMLInputElement).checked).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))

  // 4 / 6: fontSize -> advances straight to process (5 / 6)
  expect(progress()).toBe('4 / 6')
  expect(heading()).toBe('选择界面字号')
  fireEvent.click(screen.getByText('大 · 16px'))
  expect(fixture.chooseFontSize).toHaveBeenCalledWith(16)
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))

  // 5 / 6: process (no purpose step)
  expect(progress()).toBe('5 / 6')
  expect(heading()).toBe('你希望看到多少工作过程？')
  expect(document.body.textContent).not.toContain('帮你做什么')
  fireEvent.click(screen.getByText('聚焦结果'))
  expect(fixture.chooseProcess).toHaveBeenCalledWith('compact')
  // Back returns to fontSize
  fireEvent.click(screen.getByRole('button', { name: '上一步' }))
  expect(progress()).toBe('4 / 6')
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))
  expect(progress()).toBe('5 / 6')
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))

  // 6 / 6: success
  expect(progress()).toBe('6 / 6')
  expect(heading()).toBe('设置完成')
  expect(screen.queryByRole('button', { name: '跳过设置' })).toBeNull()
  const summaryValues = [...document.querySelectorAll('[data-testid="guide-summary-card"] dd')].map(node => node.textContent)
  expect(summaryValues).toEqual(['简体中文', '深色', '大 · 16px', '聚焦结果'])
  fireEvent.click(screen.getByRole('button', { name: '开始使用' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fixture.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('done')

  // Reopen resets to step 1 and supports skip confirmation
  act(() => { fixture.guideState.show() })
  expect(progress()).toBe('1 / 6')
  fireEvent.click(screen.getByRole('button', { name: '跳过设置' }))
  const confirm = screen.getByRole('dialog', { name: '跳过设置？' })
  fireEvent.click(confirm.querySelector('button')!)
  expect(screen.getByRole('dialog', { name: '设置 TP Cowork' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '跳过设置' }))
  const confirmAgain = screen.getByRole('dialog', { name: '跳过设置？' })
  const buttons = confirmAgain.querySelectorAll('button')
  fireEvent.click(buttons[buttons.length - 1]!)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fixture.storageMap.get(FIRST_RUN_GUIDE_KEY)).toBe('skipped')
})
