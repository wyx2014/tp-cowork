import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import { OnboardingSurface } from '../../../../deepseek-harness/packages/client/ui-settings-account/src/client/OnboardingSurface.tsx'
import { createFirstRunGuide, createFirstRunGuideState } from '../src/first-run-guide.js'
import {
  IMMERSIVE_OVERLAY_BG,
  IMMERSIVE_OVERLAY_BG_VAR,
  IMMERSIVE_OVERLAY_FG,
  IMMERSIVE_OVERLAY_FG_VAR,
  IMMERSIVE_TITLEBAR_ATTR,
  createImmersiveTitlebar,
} from '../src/immersive-titlebar.js'
import { createLoginGate } from '../src/login-gate.js'
import { createTpcoworkHubAccount } from '../src/tpcoworkhub-account.js'

const sharedImmersive = createImmersiveTitlebar()
const LoginGate = createLoginGate(React, primitives, 'data:image/png;base64,', sharedImmersive)
const labels = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/zh.json'), 'utf8')).ui
const inertDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert')
beforeEach(() => {
  // JSDOM does not reflect inert; native Chromium reflects property writes into the attribute.
  Object.defineProperty(HTMLElement.prototype, 'inert', { configurable: true,
    get(this: HTMLElement) { return this.hasAttribute('inert') },
    set(this: HTMLElement, value: boolean) { this.toggleAttribute('inert', value) },
  })
})
afterEach(() => {
  try { cleanup() }
  finally {
    sharedImmersive.dispose()
    document.body.removeAttribute('data-ds-dark-theme')
    if (inertDescriptor) Object.defineProperty(HTMLElement.prototype, 'inert', inertDescriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, 'inert')
  }
})

function mount(initial: { status: string; phase: string; error?: string }) {
  let state = initial
  const subscribers = new Set<() => void>()
  const account = { getSnapshot: () => state, subscribe: (listener: () => void) => { subscribers.add(listener); return () => subscribers.delete(listener) } }
  const startSignIn = vi.fn()
  const cancelSignIn = vi.fn()
  const refreshAccount = vi.fn()
  const view = render(React.createElement(React.Fragment, null,
    React.createElement('button', null, 'Private workspace'),
    React.createElement(LoginGate, { account, startSignIn, cancelSignIn, refreshAccount, t: (key: string) => labels[key] })))
  return { startSignIn, cancelSignIn, refreshAccount, background: view.container,
    publish(next: typeof state) { act(() => { state = next; for (const listener of subscribers) listener() }) } }
}

it('blocks every workbench surface until login and restores the barrier on logout or expiry', async () => {
  const fixture = mount({ status: 'loading', phase: 'idle' })
  expect(screen.getByText('正在确认账号…')).toBeTruthy()
  expect(screen.getByTestId('login-mode-toggle').hasAttribute('disabled')).toBe(true)
  expect(fixture.background.hidden).toBe(true)
  expect(fixture.background.hasAttribute('inert')).toBe(true)
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
  fixture.publish({ status: 'signed_out', phase: 'idle' })
  expect(screen.getByRole('heading', { name: '欢迎来到 TP Cowork' })).toBeTruthy()
  expect(screen.getByText('通过公司统一门户扫码连接你的账号')).toBeTruthy()
  expect(screen.getAllByRole('button')).toHaveLength(2)
  expect(screen.queryByRole('radiogroup')).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(document.querySelector('.tpcowork-login-page')?.textContent).not.toMatch(/SkillHub|模型|配置|请先登录/)
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(document.querySelector('[data-dsh-modal-part="mask"]')!)
  expect(screen.getByRole('dialog', { name: '欢迎来到 TP Cowork' })).toBeTruthy()
  const modeToggle = screen.getByTestId('login-mode-toggle')
  expect(modeToggle.getAttribute('aria-label')).toBe('切换账号密码登录')
  expect(modeToggle.getAttribute('data-login-mode')).toBe('protocol')
  expect(modeToggle.querySelector('[data-icon="key-round"]')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '扫码登录' }))
  expect(fixture.startSignIn).toHaveBeenCalledExactlyOnceWith('protocol')
  // Toggling to password mode updates copy, icon, and sign-in mode without immediately launching the browser.
  fireEvent.click(modeToggle)
  expect(fixture.startSignIn).toHaveBeenCalledTimes(1)
  expect(screen.getByText('使用账号密码连接你的工作空间')).toBeTruthy()
  expect(modeToggle.getAttribute('aria-label')).toBe('切换扫码登录')
  expect(modeToggle.getAttribute('data-login-mode')).toBe('loopback')
  expect(modeToggle.querySelector('[data-icon="qr-code"]')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '账号密码登录' }))
  expect(fixture.startSignIn).toHaveBeenLastCalledWith('loopback')
  // A settings portal opened by an application command must also remain hidden and inert.
  const portal = document.createElement('div')
  portal.textContent = 'Private settings'
  portal.setAttribute('aria-hidden', 'false')
  document.body.appendChild(portal)
  await waitFor(() => expect(portal.hidden).toBe(true))
  expect(portal.hasAttribute('inert')).toBe(true)
  fixture.publish({ status: 'signed_in', phase: 'idle' })
  expect(screen.queryByRole('dialog', { name: '欢迎来到 TP Cowork' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Private workspace' })).toBeTruthy()
  expect(fixture.background.hidden).toBe(false)
  expect(fixture.background.hasAttribute('inert')).toBe(false)
  expect(portal.hidden).toBe(false)
  expect(portal.getAttribute('aria-hidden')).toBe('false')
  fixture.publish({ status: 'signed_out', phase: 'idle' })
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
  // Signing out after authentication resets the login gate back to default QR mode.
  expect(screen.getByTestId('login-mode-toggle').getAttribute('data-login-mode')).toBe('protocol')
  expect(screen.getByRole('button', { name: '扫码登录' })).toBeTruthy()
  fixture.publish({ status: 'signed_in', phase: 'idle' })
  fixture.publish({ status: 'expired', phase: 'idle' })
  expect(screen.getByText('登录已过期，请重新登录')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
  portal.remove()
})

it('shows hover tooltips inside the modal overlay for both login modes without being hidden by workbench isolation', async () => {
  const fixture = mount({ status: 'signed_out', phase: 'idle' })
  const toggle = screen.getByTestId('login-mode-toggle')
  fireEvent.mouseEnter(toggle)
  const qrTooltip = await screen.findByRole('tooltip')
  expect(qrTooltip.textContent).toBe('切换账号密码登录')
  expect(qrTooltip.closest('[data-dsh-modal-part="overlay"]')).toBeTruthy()
  expect(qrTooltip.hasAttribute('hidden')).toBe(false)
  fireEvent.click(toggle)
  fireEvent.mouseLeave(toggle)
  fireEvent.mouseEnter(toggle)
  const pwdTooltip = await screen.findByRole('tooltip')
  expect(pwdTooltip.textContent).toBe('切换扫码登录')
  expect(pwdTooltip.closest('[data-dsh-modal-part="overlay"]')).toBeTruthy()
  expect(pwdTooltip.hasAttribute('hidden')).toBe(false)
  fixture.publish({ status: 'signed_out', phase: 'waiting' })
  expect(toggle.hasAttribute('disabled')).toBe(true)
  expect(screen.queryByRole('tooltip')).toBeNull()
})

it('keeps waiting and failed authentication on the login page with cancel and retry', () => {
  const fixture = mount({ status: 'signed_out', phase: 'waiting' })
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
  expect(screen.getByRole('button', { name: '等待浏览器登录…' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByTestId('login-mode-toggle').hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '取消登录' }))
  expect(fixture.cancelSignIn).toHaveBeenCalledOnce()
  fixture.publish({ status: 'signed_out', phase: 'committing' })
  expect(screen.getByTestId('login-mode-toggle').hasAttribute('disabled')).toBe(true)
  fixture.publish({ status: 'signed_out', phase: 'idle' })
  expect(screen.getByRole('dialog', { name: '欢迎来到 TP Cowork' })).toBeTruthy()
  expect(screen.getByTestId('login-mode-toggle').hasAttribute('disabled')).toBe(false)
  fixture.publish({ status: 'unavailable', phase: 'idle', error: 'failed' })
  expect(screen.getByRole('alert').textContent).toContain('暂时无法登录')
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(fixture.refreshAccount).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
})

it('activates immersive titlebar, hides the desktop caption menu while signed out, and restores everything on sign-in', async () => {
  const root = document.documentElement
  root.setAttribute('data-windows-titlebar', '')
  const addMenu = () => {
    const host = document.createElement('div')
    host.setAttribute('data-windows-menu', '')
    const button = document.createElement('button')
    button.textContent = 'Application'
    host.attachShadow({ mode: 'open' }).appendChild(button)
    document.body.appendChild(host)
    return { host, button }
  }
  const { host: firstMenu } = addMenu()
  const other = document.createElement('div')
  document.body.appendChild(other)
  let lateMenu: HTMLElement | undefined
  try {
    const fixture = mount({ status: 'signed_out', phase: 'idle' })
    expect(root.getAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe('')
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR)).toBe(IMMERSIVE_OVERLAY_BG)
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.light)
    expect(firstMenu.hidden && firstMenu.inert).toBe(true)
    expect(firstMenu.getAttribute('aria-hidden')).toBe('true')
    firstMenu.remove()

    document.body.setAttribute('data-ds-dark-theme', '')
    await waitFor(() => expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.dark))

    const { host } = addMenu()
    lateMenu = host
    const laterPortal = document.createElement('div')
    document.body.appendChild(laterPortal)
    try {
      await waitFor(() => expect(laterPortal.hidden && laterPortal.inert).toBe(true))
      expect(host.hidden && host.inert).toBe(true)
      expect(host.getAttribute('aria-hidden')).toBe('true')
      expect(other.hidden && other.inert).toBe(true)

      // Tab stays trapped inside the LoginGate modal instead of escaping to hidden caption menus.
      const login = screen.getByRole('button', { name: '扫码登录' })
      login.focus()
      expect(fireEvent.keyDown(login, { key: 'Tab' })).toBe(false)

      fixture.publish({ status: 'signed_in', phase: 'idle' })
      expect(root.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(false)
      expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR)).toBe('')
      expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe('')
      expect(laterPortal.hidden || laterPortal.inert).toBe(false)
      expect(host.hidden || host.inert).toBe(false)
      expect(host.hasAttribute('aria-hidden')).toBe(false)

      fixture.publish({ status: 'expired', phase: 'idle' })
      expect(root.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(true)
      expect(laterPortal.hidden && laterPortal.inert).toBe(true)
      expect(host.hidden && host.inert).toBe(true)
    } finally {
      laterPortal.remove()
    }
  } finally {
    root.removeAttribute('data-windows-titlebar')
    root.removeAttribute('data-fullscreen')
    firstMenu.remove()
    lateMenu?.remove()
    other.remove()
  }
})

it('hands off immersive titlebar and #root locking seamlessly from LoginGate to FirstRunGuide without flicker', async () => {
  const html = document.documentElement
  html.setAttribute('data-windows-titlebar', '')
  const appRoot = document.createElement('div')
  appRoot.id = 'root'
  appRoot.inert = false
  document.body.appendChild(appRoot)

  const storageMap = new Map<string, string>()
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, value) },
  }
  const guideState = createFirstRunGuideState(storage)
  const FirstRunGuide = createFirstRunGuide(React, primitives, '0.1.0-rc.93', 'data:image/png;base64,', '', createPortal, sharedImmersive)
  const useGuide = <T,>(selector: (value: boolean) => T) => React.useSyncExternalStore(
    guideState.source.subscribe,
    () => selector(guideState.source.getSnapshot()),
  )
  const noopStore = <T,>(value: T) => ({ get: () => value, subscribe: () => () => {} })

  let accountState: { status: string; phase: string } = { status: 'signed_out', phase: 'idle' }
  const accountListeners = new Set<() => void>()
  const account = {
    getSnapshot: () => accountState,
    subscribe: (listener: () => void) => { accountListeners.add(listener); return () => accountListeners.delete(listener) },
  }
  const publishAccount = (next: { status: string; phase: string }) => act(() => {
    accountState = next
    for (const listener of accountListeners) listener()
  })

  let droppedDuringHandoff = false
  const observer = new MutationObserver(() => {
    if (!html.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)) droppedDuringHandoff = true
  })

  try {
    render(React.createElement(React.Fragment, null,
      React.createElement(FirstRunGuide, {
        t: (key: string) => labels[key] ?? key,
        useGuide,
        finish: guideState.finish,
        theme: { ...noopStore({ preference: 'light', active: { colorScheme: 'light' }, fontSizes: { text: 14 } }), choose: () => {}, chooseFontSize: () => {} },
        preferences: noopStore({ followSystemLanguage: false }),
        locale: { ...noopStore({ active: 'zh-CN', locales: [{ id: 'zh-CN', label: '中文' }] }), choose: () => {} },
      }),
      React.createElement(LoginGate, {
        account,
        startSignIn: () => {},
        cancelSignIn: () => {},
        refreshAccount: () => {},
        t: (key: string) => labels[key] ?? key,
      }),
    ))

    const guide = document.body.querySelector('[data-testid="first-run-guide"]') as HTMLElement
    expect(guide).toBeTruthy()
    expect(guide.parentElement).toBe(document.body)
    expect(guide.hidden).toBe(true)
    expect(guide.inert).toBe(true)
    expect(appRoot.hidden).toBe(true)
    expect(appRoot.inert).toBe(true)
    expect(appRoot.getAttribute('aria-hidden')).toBe('true')
    expect(html.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(true)

    observer.observe(html, { attributes: true, attributeFilter: [IMMERSIVE_TITLEBAR_ATTR] })
    publishAccount({ status: 'signed_in', phase: 'idle' })
    await Promise.resolve()
    observer.disconnect()

    expect(droppedDuringHandoff).toBe(false)
    expect(html.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(true)
    expect(guide.hidden).toBe(false)
    expect(guide.inert).toBe(false)
    expect(appRoot.hidden).toBe(false)
    expect(appRoot.inert).toBe(true)
    expect(appRoot.getAttribute('aria-hidden')).toBe('true')

    fireEvent.click(screen.getByTestId('guide-skip'))
    expect(document.body.querySelector('[data-testid="first-run-guide"]')).toBeNull()
    expect(appRoot.inert).toBe(false)
    expect(appRoot.hasAttribute('aria-hidden')).toBe(false)
    expect(html.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(false)
    expect(html.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR)).toBe('')
    expect(html.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe('')
  } finally {
    observer.disconnect()
    html.removeAttribute('data-windows-titlebar')
    appRoot.remove()
  }
})

it.each([
  ['startup-first', 'startup-first'], ['login-first', 'startup-first'],
  ['startup-first', 'login-first'], ['login-first', 'login-first'],
])('shares native onboarding isolation with login (mount: %s, release: %s)', async (order, release) => {
  const root = document.createElement('div')
  root.id = 'root'
  root.inert = false
  document.body.appendChild(root)
  try {
    const startup = order === 'startup-first' ? render(React.createElement(OnboardingSurface, null, 'Startup')) : null
    const fixture = mount({ status: 'signed_out', phase: 'idle' })
    const laterStartup = order === 'login-first' ? render(React.createElement(OnboardingSurface, null, 'Startup')) : null
    expect(root.inert).toBe(true)
    if (release === 'login-first') {
      fixture.publish({ status: 'signed_in', phase: 'idle' })
      expect(root.hidden).toBe(false)
      expect(root.inert).toBe(true)
    }
    startup?.unmount()
    laterStartup?.unmount()
    if (release === 'startup-first') {
      await waitFor(() => expect(root.hidden && root.inert).toBe(true))
      fixture.publish({ status: 'signed_in', phase: 'idle' })
    }
    expect(root.hidden).toBe(false)
    expect(root.inert).toBe(false)
  } finally {
    root.remove()
  }
})

it.each(['protocol', 'loopback'])('selects %s auth mode on Host before starting browser sign-in', async mode => {
  const order: string[] = []
  const bridge = {
    state: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
    start: vi.fn(async () => { order.push('start'); return { status: 'signed_in', phase: 'idle' } }),
    cancel: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
    signOut: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
    subscribe: () => () => {},
  }
  const selectAuthMode = vi.fn(async (selected: string) => { order.push(`mode:${selected}`); return { ok: true, value: { mode: selected } } })
  const account = createTpcoworkHubAccount(bridge, selectAuthMode)
  await account.startSignIn(mode)
  expect(order).toEqual([`mode:${mode}`, 'start'])
  await account.dispose()
})

it('checks state on startup, ignores focus/online/visibilitychange, and applies explicit refreshes and native pushes', async () => {
  let push: ((state: { status: string; phase: string }) => void) | undefined
  const unsubscribe = vi.fn()
  const bridge = {
    state: vi.fn(async () => ({ status: 'signed_in', phase: 'idle' })),
    start: vi.fn(async () => ({ status: 'signed_in', phase: 'idle' })),
    cancel: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
    signOut: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
    subscribe: vi.fn((listener: (state: { status: string; phase: string }) => void) => {
      push = listener
      return unsubscribe
    }),
  }
  const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  const account = createTpcoworkHubAccount(bridge)
  const onUpdate = vi.fn()
  const stopListening = account.source.subscribe(onUpdate)
  try {
    await waitFor(() => expect(account.source.getSnapshot()).toEqual({ status: 'signed_in', phase: 'idle' }))
    expect(bridge.state).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('online'))
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
    expect(bridge.state).toHaveBeenCalledTimes(1)

    expect(await account.refreshAccount()).toEqual({ status: 'signed_in', phase: 'idle' })
    expect(bridge.state).toHaveBeenCalledTimes(2)

    onUpdate.mockClear()
    push?.({ status: 'expired', phase: 'idle' })
    expect(account.source.getSnapshot()).toEqual({ status: 'expired', phase: 'idle' })
    push?.({ status: 'signed_out', phase: 'idle' })
    expect(account.source.getSnapshot()).toEqual({ status: 'signed_out', phase: 'idle' })
    expect(onUpdate).toHaveBeenCalledTimes(2)
  } finally {
    stopListening()
    await account.dispose()
    if (visibilityDescriptor) Object.defineProperty(document, 'visibilityState', visibilityDescriptor)
    else Reflect.deleteProperty(document, 'visibilityState')
  }
  expect(unsubscribe).toHaveBeenCalledOnce()
})
