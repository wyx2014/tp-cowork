import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import React from 'react'
import * as ReactDOM from 'react-dom'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { HeroShell } from '../../../../deepseek-harness/packages/client/ui-conversation/src/client/skeleton/EmptyHero.tsx'
import { en } from '../../../../deepseek-harness/packages/client/ui-conversation/src/client/locales.ts'
import { en as commonEn } from '../../../../deepseek-harness/packages/client/locale/src/locales/en.ts'
import { makeTranslate } from '../../../../deepseek-harness/packages/test-support/client-runtime/src/index.ts'
import { upstreamStyles } from '../src/upstream-styles.js'
import { upstreamCss } from '../src/upstream-css.js'
import { installAppearanceSettings, resetLegacyTextFontSize } from '../src/appearance-settings.js'
import { act, fireEvent } from '@testing-library/react'

vi.mock('../../../../deepseek-harness/packages/client/ui-conversation/src/client/skeleton/HeroShell.module.css', async () => {
  const { readFile } = await import('node:fs/promises')
  const maps = JSON.parse(await readFile(resolve(import.meta.dirname, '../upstream-classes.json'), 'utf8'))
  return { default: maps.hero }
})

const maps: Record<string, Record<string, string>> = JSON.parse(readFileSync(resolve(import.meta.dirname, '../upstream-classes.json'), 'utf8'))
const styles: HTMLStyleElement[] = []
afterEach(() => {
  cleanup()
  for (const style of styles.splice(0)) style.remove()
  document.body.removeAttribute('data-tpcowork-ui')
})

function style(text: string): void {
  const node = document.createElement('style')
  node.textContent = text
  document.head.appendChild(node)
  styles.push(node)
}

it('shows the greeting without a sidebar preview badge with shipped upstream styles and restores the Hero when disabled', async () => {
  const upstream = await upstreamCss(pathToFileURL(resolve(import.meta.dirname, '../../../../deepseek-harness/packages/client/ui-conversation/src/client/skeleton/HeroShell.module.css')))
  expect(maps.hero).toEqual(upstream.classes)
  style(upstream.css)
  style(readFileSync(resolve(import.meta.dirname, '../styles.css'), 'utf8'))
  style(readFileSync(resolve(import.meta.dirname, '../upstream.css'), 'utf8'))
  let factory: (require: (id: string) => unknown) => { apply: (ctx: object) => void }
  vm.runInNewContext(readFileSync(resolve(import.meta.dirname, '../client.js'), 'utf8'), {
    window: { __ModuleLoader__: { load(entry: { factory: typeof factory }) { factory = entry.factory } } }, document, URL,
  })
  const plugin = factory!(id => id === 'react-dom' ? ReactDOM : id === 'react' ? React : primitives)
  const entries = new Map<string, React.FunctionComponent<{ t: (key: string) => string }>>()
  const registrations: { name: string; id?: string }[] = []
  const disposers: (() => void)[] = []
  const snapshot = { layoutInfo: { sidebar: 280 } }
  const instance = { getSnapshot: () => snapshot, actions: { setSidebar: (width: number) => { snapshot.layoutInfo.sidebar = width } },
    subscribe: () => () => {} }
  plugin.apply({
    inject: () => () => {},
    effect: (effect: () => () => void) => { disposers.push(effect()) },
    theme: { overrideTokens: () => () => {}, getTheme: () => ({ preference: 'system' }) },
    locale: { register: () => () => {}, bind: () => () => '', getLocale: () => ({ locales: [] }), subscribe: () => () => {} },
    configForms: { get: () => ({ getSnapshot: () => ({}), subscribe: () => () => {} }),
      developerTools: { enabled: { getSnapshot: () => false, subscribe: () => () => {} } } }, on: () => () => {},
    slots: {
      entries: (name: string) => name === 'root' ? [{ options: {}, component: () => null, store: { create: () => instance } }] : [],
      subscribe: () => () => {},
      inject: (_name: string, effect: () => () => void) => { const dispose = effect(); disposers.push(dispose); return dispose },
      register: (options: { name: string; id?: string }, component: React.FunctionComponent<{ t: (key: string) => string }>) => {
        registrations.push(options)
        entries.set(options.name, component)
        return () => { entries.delete(options.name) }
      },
    },
  })
  // The shipped client must use the shell's live overlay seat, preserving the root's child declarations.
  expect(registrations.find(options => options.id === 'tpcowork-login')?.name).toBe('shell.overlay')
  expect(registrations.some(options => options.name === 'root')).toBe(false)
  const zh = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/zh.json'), 'utf8')).ui
  const Brand = entries.get('sidebar.brand.name')!
  const Mark = entries.get('sidebar.brand.mark')!
  const mark = render(React.createElement(Mark, { t: (key: string) => zh[key] }))
  expect(mark.container.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${readFileSync(resolve(import.meta.dirname, '../icon.png')).toString('base64')}`)
  const brand = render(React.createElement(Brand, { t: (key: string) => zh[key] }))
  expect(brand.container.querySelector('.tpcowork-brand-name')?.textContent).toBe('TP Cowork')
  expect(brand.container.querySelector('.tpcowork-preview-badge')).toBeNull()
  expect(brand.container.textContent).not.toContain('预览版')
  const view = render(React.createElement(HeroShell, {
    t: makeTranslate(en, commonEn),
    renderSlot: (name, _owner, options) => {
      const component = entries.get(name)
      return component === undefined ? options?.fallback ?? null : React.createElement(component, { t: (key: string) => zh[key] })
    },
  }))
  // The first line greets by the hour, so the heading is matched by its fixed second line.
  const heading = view.getByRole('heading', { name: new RegExp(`${zh.greetingTitle}$`) })
  expect([zh.greetingMorning, zh.greetingAfternoon, zh.greetingEvening]).toContain(heading.firstElementChild?.textContent)
  expect(view.getByText(zh.greetingSubtitle)).toBeTruthy()
  const original = view.getByText('Into the Unknown').closest(`.${maps.hero.titleGroup}`)!
  expect(getComputedStyle(original).display).toBe('none')
  expect(view.container.textContent).not.toContain('预览版')
  for (const dispose of disposers.reverse()) dispose()
  view.rerender(React.createElement(HeroShell, { t: makeTranslate(en, commonEn),
    renderSlot: (_name, _owner, options) => options?.fallback ?? null }))
  expect(view.queryByRole('heading', { name: new RegExp(`${zh.greetingTitle}$`) })).toBeNull()
  expect(getComputedStyle(view.getByText('Into the Unknown').closest(`.${maps.hero.titleGroup}`)!).display).toBe('flex')
  expect(view.getByText('Preview')).toBeTruthy()
})

it('keeps sidebar rail and hero input rules out of the expanded and docked overrides', () => {
  style(readFileSync(resolve(import.meta.dirname, '../upstream.css'), 'utf8'))
  document.body.setAttribute('data-tpcowork-ui', '')
  const sidebar = document.createElement('div')
  sidebar.className = `${maps.sidebar.root} ${maps.sidebar.collapsed}`
  const button = document.createElement('button')
  button.className = maps.sidebar.newSession
  sidebar.appendChild(button)
  document.body.appendChild(sidebar)
  const selectors = [...styles[0].sheet!.cssRules].filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule)
  expect(selectors.filter(rule => rule.style.getPropertyValue('height') !== '').some(rule => button.matches(rule.selectorText))).toBe(false)
  sidebar.classList.remove(maps.sidebar.collapsed)
  expect(selectors.some(rule => rule.style.getPropertyValue('height') !== '' && button.matches(rule.selectorText))).toBe(true)
  sidebar.remove()
  const inputRoot = document.createElement('div')
  inputRoot.className = `${maps.input.root} ${maps.input.hero}`
  const input = document.createElement('div')
  input.className = maps.input.input
  inputRoot.appendChild(input)
  document.body.appendChild(inputRoot)
  const minimums = selectors.filter(rule => rule.style.getPropertyValue('min-height') !== '')
  expect(minimums.some(rule => input.matches(rule.selectorText))).toBe(false)
  inputRoot.classList.remove(maps.input.hero)
  expect(minimums.some(rule => input.matches(rule.selectorText))).toBe(true)
  inputRoot.remove()
})

it('starts the Windows settings sidebar directly below the caption row', () => {
  const css = upstreamStyles(maps)
  const windows = 'html[data-windows-titlebar] body[data-tpcowork-ui]'
  expect(css).toContain(`${windows} .tpcowork-settings-back-target { top: 12px; }`)
  expect(css).toMatch(new RegExp(`${windows.replace(/[[\]]/g, '\\$&')} \\.${maps.settings.nav}\\s*\\{\\s*padding-top: 60px;`))
})

it('renders the first-run guide and login gate full-screen immersive on Windows and Linux without caption offsets', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../styles.css'), 'utf8')
  expect(css).not.toContain('html[data-windows-titlebar] .tpcowork-guide { top:')
  expect(css).not.toContain('html[data-windows-titlebar] body[data-tpcowork-ui] .tpcowork-guide-drag {\n  top:')
  expect(css).not.toContain('html[data-windows-titlebar] body[data-tpcowork-ui] .tpcowork-pass-backdrop {\n  top:')
  expect(css).not.toContain('inset-block-start: var(--dsh-frame-chrome-top')
  expect(css).toMatch(/body\[data-tpcowork-ui\] \.tpcowork-guide\s*\{[\s\S]*?z-index:\s*1150;/u)
  expect(css).toContain('body[data-tpcowork-ui] .tpcowork-guide[hidden] {\n  display: none;\n}')
  expect(css).toMatch(/body\[data-tpcowork-ui\] \.tpcowork-guide-drag\s*\{[\s\S]*?-webkit-app-region:\s*drag;[\s\S]*?z-index:\s*3;/u)
  expect(css).toMatch(/body\[data-tpcowork-ui\] \.tpcowork-pass-stage\s*\{[^}]*\}/u)
  expect(css.match(/body\[data-tpcowork-ui\] \.tpcowork-pass-stage\s*\{[^}]*\}/u)?.[0]).not.toContain('-webkit-app-region: no-drag')
  expect(css).toMatch(/body\[data-tpcowork-ui\] \.tpcowork-pass-actions\s*\{[\s\S]*?-webkit-app-region:\s*no-drag;/u)
  expect(css).toContain('html[data-windows-titlebar]:not([data-fullscreen]) body[data-tpcowork-ui] .tpcowork-pass-header {\n  top: calc(var(--dsh-frame-chrome-top, var(--dsh-windows-titlebar-height, 40px)) + 12px);\n}')
  expect(css).toContain('body[data-tpcowork-ui] [data-dsh-modal-part="overlay"]:has(> .tpcowork-login-modal) {\n  z-index: 1180;\n}')
  expect(css).toContain('html[data-windows-titlebar][data-windows-titlebar-immersive] body[data-tpcowork-ui] > [data-windows-menu]')
  expect(css).toContain('html[data-windows-titlebar][data-windows-titlebar-immersive] body[data-tpcowork-ui] .tpcowork-navigation')
})

it('shows the home skyline at full strength with a blue send button', () => {
  const theme = JSON.parse(readFileSync(resolve(import.meta.dirname, '../theme.json'), 'utf8'))
  expect(theme['--tpcowork-home-art-opacity']).toEqual({ light: '1', dark: '1' })
  const css = upstreamStyles(maps)
  expect(css).toContain(`.${maps.input.trailing} .${maps.input.primary} { color: #fff; background: #2983ff;`)
  expect(css).toContain(`.${maps.input.trailing} .${maps.input.primary}:disabled { color: #ffffffd9; background: #72a9f6;`)
})

it('gives Appearance rows the same text styling as General rows', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../styles.css'), 'utf8')
  expect(css).toContain('.tpcowork-appearance-copy strong { display:block; font-size:14px; line-height:20px; font-weight:500; }')
  expect(css).toContain('.tpcowork-appearance-copy p { margin:4px 0 0; color:var(--tpcowork-settings-subtle); font-size:14px; line-height:24px; }')
})

it('keeps row text consistent across every settings page', () => {
  const plugin = (path: string) => readFileSync(resolve(import.meta.dirname, '../..', path), 'utf8')
  const subtle = 'var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary))'
  for (const [path, rule] of [
    ['tpcowork-memory/src/client.tsx', '.tpm-description'],
    ['tpcowork-archives/src/client.tsx', '.tpa-description'],
    ['tpcowork-computer-use/src/client.tsx', '.tcu-description'],
    ['tpcowork-browser/src/styles.css', '.tpcb-settings .tpcb-settings-copy p'],
  ] as const) {
    const line = plugin(path).split('\n').find(row => row.startsWith(`${rule} {`))
    expect(line, rule).toContain(subtle)
  }
  expect(plugin('tpcowork-browser/src/styles.css')).toContain('.tpcb-settings .tpcb-settings-copy strong { display:block; font-size:14px; line-height:20px; font-weight:500; }')
  const css = upstreamStyles(maps)
  expect(css).toContain(`.${maps.agentPreset.cardName} { font-size: 14px; line-height: 20px; font-weight: 500; }`)
})

it('counts the Windows caption row in the home layout height', () => {
  expect(upstreamStyles(maps)).toContain(`html[data-windows-titlebar] body[data-tpcowork-ui] .${maps.frame.frame} { --tpcowork-home-chrome: calc(40px + var(--dsh-windows-titlebar-height, 0px)); }`)
})

it.each([['input', 'card'], ['input', 'hero'], ['sidebar', 'collapsed']])('fails the plugin build when upstream class %s.%s disappears', (module, local) => {
  const changed = structuredClone(maps)
  delete changed[module][local]
  expect(() => upstreamStyles(changed)).toThrow(`${module}.${local} is missing`)
})

it('omits interface font size from Appearance, keeps code/terminal sizes, and shares windowZoom', () => {
  const zh = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/zh.json'), 'utf8')).ui
  let themeState = {
    preference: 'light',
    fontSizes: { text: 14, code: 12, terminal: 13 },
    fontFamilies: { text: '', code: '', terminal: '' },
  }
  const themeListeners = new Set<() => void>()
  let zoomState = { available: true, level: -1, min: -3, max: 5 }
  const zoomListeners = new Set<() => void>()
  const zoom = {
    source: {
      getSnapshot: () => zoomState,
      subscribe: (fn: () => void) => { zoomListeners.add(fn); return () => zoomListeners.delete(fn) },
    },
    run: vi.fn((action: string, level?: number) => {
      if (action === 'set' && typeof level === 'number') zoomState = { ...zoomState, level }
      else if (action === 'reset') zoomState = { ...zoomState, level: 0 }
      act(() => { for (const fn of zoomListeners) fn() })
    }),
  }
  let AppearanceComp: React.FunctionComponent | undefined
  const ctx = {
    locale: { bind: () => (key: string) => zh[key] ?? key },
    on: (_event: string, fn: () => void) => { themeListeners.add(fn); return () => themeListeners.delete(fn) },
    theme: {
      getTheme: () => themeState,
      setTheme: (mode: string) => { themeState = { ...themeState, preference: mode }; act(() => { for (const fn of themeListeners) fn() }) },
      setFontSize: vi.fn((role: 'code' | 'terminal', value: number) => {
        themeState = { ...themeState, fontSizes: { ...themeState.fontSizes, [role]: value } }
        act(() => { for (const fn of themeListeners) fn() })
      }),
      setFontFamily: vi.fn(),
    },
    slots: {
      inject: (_slot: string, fn: () => () => void) => fn(),
      register: (options: { name: string; id: string }, component: React.FunctionComponent) => {
        if (options.name === 'settings.section' && options.id === 'appearance') AppearanceComp = component
        return () => {}
      },
    },
  }
  installAppearanceSettings(ctx, React, primitives, zoom, (action: string) => ({ in: ['⌘', '='], out: ['⌘', '-'], reset: ['⌘', '0'] }[action]))
  const view = render(React.createElement(AppearanceComp!))
  expect(view.queryByRole('spinbutton', { name: '界面字号' })).toBeNull()
  expect(view.getByRole('spinbutton', { name: '代码字号' })).toBeTruthy()
  expect(view.getByRole('spinbutton', { name: '终端字号' })).toBeTruthy()
  const zoomBtn = view.getByTestId('appearance-zoom-selector')
  expect(zoomBtn.textContent).toContain('小 · 91%')
  fireEvent.click(zoomBtn)
  fireEvent.click(view.getByRole('menuitem', { name: '大 · 110%' }))
  expect(zoom.run).toHaveBeenCalledWith('set', 1)
  expect(view.getByTestId('appearance-zoom-selector').textContent).toContain('大 · 110%')
})

it('resets legacy ui-theme.fontSize overrides without touching codeFontSize or terminalFontSize', () => {
  const listeners = new Set<() => void>()
  let snap: { status: string; writable: boolean; value: Record<string, number>; user: Record<string, number>; base: Record<string, number> } = {
    status: 'ready', writable: true, value: { fontSize: 18, codeFontSize: 14, terminalFontSize: 16 }, user: { fontSize: 18, codeFontSize: 14, terminalFontSize: 16 }, base: {},
  }
  const unset = vi.fn(async (field: string) => {
    delete snap.user[field]
    snap = { ...snap, value: { ...snap.value, [field]: 14 } }
    for (const fn of listeners) fn()
    return true
  })
  const set = vi.fn(async () => true)
  const dispose = resetLegacyTextFontSize({
    get: () => ({ getSnapshot: () => snap, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) }, unset, set }),
  })
  expect(unset).toHaveBeenCalledTimes(1)
  expect(unset).toHaveBeenCalledWith('fontSize')
  expect(set).not.toHaveBeenCalled()
  expect(snap.value.codeFontSize).toBe(14)
  expect(snap.value.terminalFontSize).toBe(16)
  dispose()
})
