import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import { OnboardingSurface } from '../../../../deepseek-harness/packages/client/ui-settings-account/src/client/OnboardingSurface.tsx'
import { createLoginGate } from '../src/login-gate.js'
import { createTpcoworkHubAccount } from '../src/tpcoworkhub-account.js'

const LoginGate = createLoginGate(React, primitives, 'data:image/png;base64,')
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
  expect(fixture.background.hidden).toBe(true)
  expect(fixture.background.hasAttribute('inert')).toBe(true)
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
  fixture.publish({ status: 'signed_out', phase: 'idle' })
  expect(screen.getByRole('heading', { name: '欢迎来到 TP Cowork' })).toBeTruthy()
  expect(screen.getByText('连接账号，开始使用 TP Cowork')).toBeTruthy()
  expect(screen.getAllByRole('button')).toHaveLength(1)
  expect(screen.queryByRole('radiogroup')).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(document.querySelector('.tpcowork-login-page')?.textContent).not.toMatch(/SkillHub|模型|配置|请先登录/)
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(document.querySelector('[data-dsh-modal-part="mask"]')!)
  expect(screen.getByRole('dialog', { name: '欢迎来到 TP Cowork' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '开始登录' }))
  expect(fixture.startSignIn).toHaveBeenCalledExactlyOnceWith('internal')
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
  fixture.publish({ status: 'signed_in', phase: 'idle' })
  fixture.publish({ status: 'expired', phase: 'idle' })
  expect(screen.getByText('登录已过期，请重新登录')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
  portal.remove()
})

it('keeps waiting and failed authentication on the login page with cancel and retry', () => {
  const fixture = mount({ status: 'signed_out', phase: 'waiting' })
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
  expect(screen.getByRole('button', { name: '等待浏览器登录…' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '取消登录' }))
  expect(fixture.cancelSignIn).toHaveBeenCalledOnce()
  fixture.publish({ status: 'signed_out', phase: 'idle' })
  expect(screen.getByRole('dialog', { name: '欢迎来到 TP Cowork' })).toBeTruthy()
  fixture.publish({ status: 'unavailable', phase: 'idle', error: 'failed' })
  expect(screen.getByRole('alert').textContent).toContain('暂时无法登录')
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(fixture.refreshAccount).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: 'Private workspace' })).toBeNull()
})

it('keeps the desktop caption menu available when it mounts before or after login', async () => {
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
    expect(firstMenu.hidden || firstMenu.inert).toBe(false)
    firstMenu.remove()
    const { host, button } = addMenu()
    lateMenu = host
    const laterPortal = document.createElement('div')
    document.body.appendChild(laterPortal)
    try {
      await waitFor(() => expect(laterPortal.hidden && laterPortal.inert).toBe(true))
      expect(host.hidden || host.inert).toBe(false)
      expect(host.hasAttribute('aria-hidden')).toBe(false)
      expect(other.hidden && other.inert).toBe(true)
      const login = screen.getByRole('button', { name: '开始登录' })
      login.focus()
      expect(fireEvent.keyDown(login, { key: 'Tab' })).toBe(true)
      button.focus()
      expect(document.activeElement).toBe(host)
      expect(fireEvent.keyDown(button, { key: 'Tab', shiftKey: true })).toBe(true)

      root.setAttribute('data-fullscreen', '')
      login.focus()
      expect(fireEvent.keyDown(login, { key: 'Tab' })).toBe(false)
      root.removeAttribute('data-fullscreen')
      fixture.publish({ status: 'signed_in', phase: 'idle' })
      expect(laterPortal.hidden || laterPortal.inert).toBe(false)
      fixture.publish({ status: 'expired', phase: 'idle' })
      expect(laterPortal.hidden && laterPortal.inert).toBe(true)
      expect(host.hidden || host.inert).toBe(false)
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

it.each(['internal', 'outsource'])('selects %s on Host before starting browser sign-in', async channel => {
  const order: string[] = []
  const bridge = {
    state: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
    start: vi.fn(async () => { order.push('start'); return { status: 'signed_in', phase: 'idle' } }),
    cancel: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
    signOut: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
    subscribe: () => () => {},
  }
  const selectChannel = vi.fn(async (selected: string) => { order.push(`channel:${selected}`); return { ok: true, value: { channel: selected } } })
  const account = createTpcoworkHubAccount(bridge, selectChannel)
  await account.startSignIn(channel)
  expect(order).toEqual([`channel:${channel}`, 'start'])
  await account.dispose()
})

it('re-checks account state on online, visibilitychange (visible), and focus with cooldown, and removes listeners on dispose', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(2026, 10, 17, 9, 0, 0))
    const bridge = {
      state: vi.fn(async () => ({ status: 'signed_in', phase: 'idle' })),
      start: vi.fn(async () => ({ status: 'signed_in', phase: 'idle' })),
      cancel: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
      signOut: vi.fn(async () => ({ status: 'signed_out', phase: 'idle' })),
      subscribe: () => () => {},
    }
    const account = createTpcoworkHubAccount(bridge, undefined, { focusCooldownMs: 20_000 })
    await Promise.resolve()
    expect(bridge.state).toHaveBeenCalledTimes(1)

    // Focus within cooldown does NOT spam RPCs.
    vi.setSystemTime(new Date(2026, 10, 17, 9, 0, 5))
    window.dispatchEvent(new Event('focus'))
    expect(bridge.state).toHaveBeenCalledTimes(1)

    // Network coming back online always triggers an immediate re-check regardless of cooldown.
    window.dispatchEvent(new Event('online'))
    await Promise.resolve()
    expect(bridge.state).toHaveBeenCalledTimes(2)

    // After cooldown elapses, focus triggers a re-check.
    vi.setSystemTime(new Date(2026, 10, 17, 9, 0, 30))
    window.dispatchEvent(new Event('focus'))
    await Promise.resolve()
    expect(bridge.state).toHaveBeenCalledTimes(3)

    // visibilitychange when hidden is ignored; when visible after cooldown it re-checks.
    vi.setSystemTime(new Date(2026, 10, 17, 9, 1, 0))
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(bridge.state).toHaveBeenCalledTimes(3)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
    expect(bridge.state).toHaveBeenCalledTimes(4)

    // Auto-refresh does NOT interfere while an interactive sign-in is in progress.
    let finishStart!: (value: { status: string; phase: string }) => void
    bridge.start.mockImplementationOnce(() => new Promise(resolve => { finishStart = resolve }))
    const signingIn = account.startSignIn('internal')
    vi.setSystemTime(new Date(2026, 10, 17, 9, 5, 0))
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('online'))
    expect(bridge.state).toHaveBeenCalledTimes(4)
    finishStart({ status: 'signed_in', phase: 'idle' })
    await signingIn

    // Disposing removes all event listeners cleanly.
    await account.dispose()
    vi.setSystemTime(new Date(2026, 10, 17, 9, 10, 0))
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(bridge.state).toHaveBeenCalledTimes(4)
  } finally {
    vi.useRealTimers()
  }
})
