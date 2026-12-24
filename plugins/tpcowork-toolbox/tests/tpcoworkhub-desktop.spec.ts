import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  buildLinuxPackageOpenerSpawnSpec,
  buildLinuxUpdaterSpawnSpec,
  createDesktopTpcoworkHub,
  createTpcoworkHubClient,
  DesktopTpcoworkHub,
  type DesktopAuthLogEntry,
  type DesktopOwnerAlwaysOnTopLevel,
  type DesktopOwnerWindow,
  type TpcoworkHubAccountState,
} from '../native/tpcoworkhub-desktop.ts'

const native = vi.hoisted(() => ({
  open: vi.fn<(url: string) => Promise<void>>(),
  appFocus: vi.fn<(options?: { steal?: boolean }) => void>(),
}))
vi.mock('electron', () => ({
  app: { focus: native.appFocus },
  shell: { openExternal: native.open },
}))

const websiteToken = 'fixture-website-session'
const user = { id: 'fixture-user', username: 'fixture', name: 'Fixture account' }
const changed = vi.fn<(state: TpcoworkHubAccountState) => void>()
const owner: DesktopOwnerWindow = { isDestroyed: () => false, isMinimized: () => false, show: vi.fn(), restore: vi.fn(), focus: vi.fn() }
let auth: DesktopTpcoworkHub
const extraAuths: DesktopTpcoworkHub[] = []
let loggedIn: boolean
let invoke: ReturnType<typeof vi.fn<(method: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>>>

beforeEach(() => {
  vi.clearAllMocks()
  loggedIn = false
  native.open.mockResolvedValue()
  invoke = vi.fn(async (method, args) => {
    if (method === 'browserAuth') return { loginUrl: 'https://hub.example.com/tp-cowork/desktop/authorize', timeoutMs: 1000 }
    if (method === 'acceptBrowserSession') {
      expect(args).toEqual({ request: { token: websiteToken } }); loggedIn = true; return { configured: true }
    }
    if (method === 'logout') { loggedIn = false; return }
    if (method === 'account') {
      return { configured: loggedIn, writable: true, state: loggedIn ? 'signed_in' : 'signed_out', ...(loggedIn ? { user } : {}) }
    }
    throw new Error('unexpected operation')
  })
  auth = new DesktopTpcoworkHub(() => owner, invoke, changed)
})
afterEach(async () => {
  await auth.dispose()
  while (extraAuths.length > 0) await extraAuths.pop()!.dispose()
})

async function callback() {
  await vi.waitFor(() => { expect(native.open).toHaveBeenCalledOnce() })
  const url = new URL(native.open.mock.calls[0]![0])
  const target = url.searchParams.get('redirect_uri')!
  const state = url.searchParams.get('state')!
  return { url, target, state,
    post: (payload: object, origin = url.origin) => fetch(target, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ state, ...payload }),
    }),
  }
}

it('opens the system browser and publishes only the Host-verified account after website confirmation', async () => {
  const pending = auth.start()
  const browser = await callback()
  expect(browser.url.origin + browser.url.pathname).toBe('https://hub.example.com/tp-cowork/desktop/authorize')
  expect(browser.state).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(new URL(browser.target).hostname).toBe('127.0.0.1')
  expect(native.open.mock.calls[0]![0]).not.toContain(websiteToken)
  expect(changed).toHaveBeenCalledWith({ status: 'signed_out', phase: 'waiting' })
  expect(invoke.mock.calls.some(call => call[0] === 'acceptBrowserSession')).toBe(false)
  const response = await browser.post({ action: 'confirm', token: websiteToken })
  expect(await response.json()).toEqual({ status: 'signed_in' })
  expect(await pending).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(owner.focus).toHaveBeenCalledOnce()
  expect(JSON.stringify(changed.mock.calls)).not.toContain(websiteToken)
  await expect(browser.post({ action: 'confirm', token: websiteToken })).rejects.toThrow()
  expect(await auth.signOut()).toEqual({ status: 'signed_out', phase: 'idle' })
})

it('accepts the website preflight and rejects foreign origins, wrong state and oversized requests without consuming the attempt', async () => {
  const pending = auth.start()
  const browser = await callback()
  const preflight = await fetch(browser.target, {
    method: 'OPTIONS', headers: { origin: browser.url.origin, 'access-control-request-method': 'POST' },
  })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-origin')).toBe(browser.url.origin)
  expect((await browser.post({ action: 'confirm', token: websiteToken }, 'https://untrusted.example.com')).status).toBe(403)
  expect((await browser.post({ action: 'confirm', token: websiteToken, state: 'another-attempt' })).status).toBe(403)
  expect((await browser.post({ action: 'confirm', token: 'x'.repeat(66000) })).status).toBe(413)
  expect(invoke.mock.calls.some(call => call[0] === 'acceptBrowserSession')).toBe(false)
  expect((await browser.post({ action: 'confirm', token: websiteToken })).status).toBe(200)
  expect((await pending).status).toBe('signed_in')
})

it.each(['desktop', 'website'])('coalesces login clicks and cancels from the %s without accepting a later token', async (source) => {
  const pending = auth.start()
  expect(auth.start()).toBe(pending)
  const browser = await callback()
  if (source === 'desktop') await auth.cancel()
  else expect(await (await browser.post({ action: 'cancel' })).json()).toEqual({ status: 'cancelled' })
  expect(await pending).toEqual({ status: 'signed_out', phase: 'idle' })
  expect(invoke.mock.calls.some(call => call[0] === 'acceptBrowserSession')).toBe(false)
  await expect(browser.post({ action: 'confirm', token: websiteToken })).rejects.toThrow()
})

it('closes the callback listener on timeout', async () => {
  const pending = auth.start()
  const browser = await callback()
  expect(await pending).toMatchObject({ status: 'signed_out', error: 'timeout' })
  await expect(browser.post({ action: 'confirm', token: websiteToken })).rejects.toThrow()
})

it('preserves an existing account when the Host rejects the browser token', async () => {
  loggedIn = true
  const implementation = invoke.getMockImplementation()!
  invoke.mockImplementation(async (method, args, signal) => {
    if (method === 'acceptBrowserSession') throw new Error(websiteToken)
    return implementation(method, args, signal)
  })
  const pending = auth.start()
  const browser = await callback()
  const response = await browser.post({ action: 'confirm', token: websiteToken })
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ status: 'failed' })
  expect(await pending).toEqual({ status: 'signed_in', phase: 'idle', user, error: 'failed' })
  expect(JSON.stringify(changed.mock.calls)).not.toContain(websiteToken)
})

it('waits for a credential commit before completing sign-out and rejects a duplicate callback', async () => {
  let finishCommit: () => void = () => {}
  const committed = new Promise<void>((resolve) => { finishCommit = resolve })
  const implementation = invoke.getMockImplementation()!
  invoke.mockImplementation(async (method, args, signal) => {
    if (method === 'acceptBrowserSession') await committed
    return implementation(method, args, signal)
  })
  const pending = auth.start()
  const browser = await callback()
  const confirmation = browser.post({ action: 'confirm', token: websiteToken })
  await vi.waitFor(() => { expect(invoke.mock.calls.some(call => call[0] === 'acceptBrowserSession')).toBe(true) })
  expect((await browser.post({ action: 'confirm', token: websiteToken })).status).toBe(409)
  const signingOut = auth.signOut()
  expect(invoke.mock.calls.some(call => call[0] === 'logout')).toBe(false)
  finishCommit()
  expect((await confirmation).status).toBe(200)
  expect((await pending).status).toBe('signed_in')
  expect(await signingOut).toEqual({ status: 'signed_out', phase: 'idle' })
  expect(loggedIn).toBe(false)
})

it('reports a system-browser launch failure without storing credentials', async () => {
  native.open.mockRejectedValue(new Error('No system browser'))
  expect(await auth.start()).toMatchObject({ status: 'signed_out', phase: 'idle', error: 'failed' })
  expect(invoke.mock.calls.some(call => call[0] === 'acceptBrowserSession')).toBe(false)
})

it('uses authenticated Host RPC and rejects uncorrelated replies', async () => {
  let invalid = false
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    if (typeof init.body !== 'string') throw new Error('Expected a JSON RPC request')
    const request: unknown = JSON.parse(init.body)
    if (typeof request !== 'object' || request === null || !('rpcId' in request) || typeof request.rpcId !== 'string') {
      throw new Error('Expected an RPC correlation ID')
    }
    return Response.json({ type: 'server-response', rpcId: invalid ? 'other-call' : request.rpcId, result: { ok: true, value: { configured: true } } })
  })
  const call = createTpcoworkHubClient(() => 'http://127.0.0.1:4567', send)
  expect(await call('acceptBrowserSession', { request: { token: websiteToken } })).toEqual({ configured: true })
  expect(send.mock.calls[0]![0]).toBe('http://127.0.0.1:4567/api/toolboxTpcoworkHub/acceptBrowserSession')
  expect(send.mock.calls[0]![1]).toMatchObject({ credentials: 'include', redirect: 'error' })
  expect(send.mock.calls[0]![1].headers).toEqual({ 'content-type': 'application/json' })
  expect(await call('account', {})).toEqual({ configured: true })
  expect(send.mock.calls[1]![1].headers).toEqual({ 'content-type': 'application/json', connection: 'close' })
  invalid = true
  await expect(call('account', {})).rejects.toThrow('failed')
})

function createMockSend() {
  return vi.fn(async (url: string, init: RequestInit) => {
    const method = url.split('/').at(-1)!
    const request = JSON.parse(String(init.body)) as { rpcId: string; payload: { args: Record<string, unknown> } }
    const value = await invoke(method, request.payload.args, init.signal ?? undefined)
    return Response.json({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value } })
  })
}

async function completeSignIn(target: DesktopTpcoworkHub): Promise<TpcoworkHubAccountState> {
  const pending = target.start()
  const browser = await callback()
  const response = await browser.post({ action: 'confirm', token: websiteToken })
  expect(response.status).toBe(200)
  return await pending
}

function createTrackedOwner(events: string[], config: {
  destroyed?: () => boolean
  minimized?: boolean
  alwaysOnTop?: boolean
  onMoveTop?: () => void
  onFocus?: () => void
} = {}) {
  return {
    isDestroyed: vi.fn(() => config.destroyed?.() ?? false),
    isMinimized: vi.fn(() => config.minimized ?? false),
    restore: vi.fn(() => { events.push('restore') }),
    show: vi.fn(() => { events.push('show') }),
    isAlwaysOnTop: vi.fn(() => config.alwaysOnTop ?? false),
    setAlwaysOnTop: vi.fn((flag: boolean, level?: DesktopOwnerAlwaysOnTopLevel) => {
      events.push(level === undefined ? `setAlwaysOnTop(${String(flag)})` : `setAlwaysOnTop(${String(flag)}, ${level})`)
    }),
    moveTop: vi.fn(() => {
      events.push('moveTop')
      config.onMoveTop?.()
    }),
    focus: vi.fn(() => {
      events.push('focus')
      config.onFocus?.()
    }),
  }
}

it('publishes signed_in state before focusing the window and raises minimized win32 windows via transient topmost', async () => {
  const events: string[] = []
  const winOwner = createTrackedOwner(events, { minimized: true, alwaysOnTop: false })
  const onChanged = vi.fn((state: TpcoworkHubAccountState) => {
    events.push(`publish:${state.status}:${state.phase}`)
  })
  const focusApp = vi.fn(() => { events.push('focusApp') })
  const winAuth = createDesktopTpcoworkHub({
    owner: () => winOwner,
    hostUrl: () => 'http://127.0.0.1:4567',
    send: createMockSend(),
    changed: onChanged,
    platform: 'win32',
    focusApp,
  })
  extraAuths.push(winAuth)

  const result = await completeSignIn(winAuth)
  expect(result).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(events).toEqual([
    'publish:signed_out:waiting',
    'publish:signed_out:committing',
    'publish:signed_in:idle',
    'restore',
    'show',
    'setAlwaysOnTop(true, screen-saver)',
    'moveTop',
    'focus',
    'setAlwaysOnTop(false)',
  ])
  expect(focusApp).not.toHaveBeenCalled()
  expect(native.appFocus).not.toHaveBeenCalled()
})

it.each(['moveTop', 'focus'] as const)(
  'always resets always-on-top on win32 when %s throws without blocking sign-in',
  async (failingMethod) => {
    const events: string[] = []
    const logs: DesktopAuthLogEntry[] = []
    const winOwner = createTrackedOwner(events, {
      ...(failingMethod === 'moveTop' ? { onMoveTop: () => { throw new Error('moveTop failed') } } : {}),
      ...(failingMethod === 'focus' ? { onFocus: () => { throw new Error('focus failed') } } : {}),
    })
    const winAuth = createDesktopTpcoworkHub({
      owner: () => winOwner,
      hostUrl: () => 'http://127.0.0.1:4567',
      send: createMockSend(),
      changed: (state) => { events.push(`publish:${state.status}:${state.phase}`) },
      log: (entry) => { logs.push(entry) },
      platform: 'win32',
    })
    extraAuths.push(winAuth)

    const result = await completeSignIn(winAuth)
    expect(result).toEqual({ status: 'signed_in', phase: 'idle', user })
    expect(winOwner.setAlwaysOnTop.mock.calls).toEqual([[true, 'screen-saver'], [false]])
    expect(events.at(-1)).toBe('setAlwaysOnTop(false)')
    expect(logs).toContainEqual(expect.objectContaining({
      level: 'warn',
      module: 'auth',
      event: 'auth.focus.failed',
    }))
  },
)

it('skips resetting always-on-top in win32 finally if the window was destroyed during focus', async () => {
  let destroyed = false
  const events: string[] = []
  const winOwner = createTrackedOwner(events, {
    destroyed: () => destroyed,
    onFocus: () => { destroyed = true; throw new Error('window closed') },
  })
  const winAuth = new DesktopTpcoworkHub(() => winOwner, invoke, changed, undefined, () => {}, { platform: 'win32' })
  extraAuths.push(winAuth)

  const result = await completeSignIn(winAuth)
  expect(result).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(winOwner.setAlwaysOnTop.mock.calls).toEqual([[true, 'screen-saver']])
})

it('preserves existing always-on-top windows on win32 without clearing topmost state', async () => {
  const events: string[] = []
  const winOwner = createTrackedOwner(events, { alwaysOnTop: true })
  const winAuth = new DesktopTpcoworkHub(() => winOwner, invoke, changed, undefined, () => {}, { platform: 'win32' })
  extraAuths.push(winAuth)

  const result = await completeSignIn(winAuth)
  expect(result).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(winOwner.setAlwaysOnTop).not.toHaveBeenCalled()
  expect(events).toEqual(['show', 'moveTop', 'focus'])
})

it('supports minimal mock owner windows without optional win32 Z-order methods', async () => {
  const events: string[] = []
  const minimalOwner: DesktopOwnerWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(() => { events.push('restore') }),
    show: vi.fn(() => { events.push('show') }),
    focus: vi.fn(() => { events.push('focus') }),
  }
  const winAuth = new DesktopTpcoworkHub(() => minimalOwner, invoke, changed, undefined, () => {}, { platform: 'win32' })
  extraAuths.push(winAuth)

  const result = await completeSignIn(winAuth)
  expect(result).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(events).toEqual(['show', 'focus'])
})

it.each(['win32', 'darwin', 'linux'] as const)(
  'skips all window operations on %s when owner is destroyed',
  async (platform) => {
    const events: string[] = []
    const destroyedOwner = createTrackedOwner(events, { destroyed: () => true, minimized: true })
    const focusApp = vi.fn(() => { events.push('focusApp') })
    const targetAuth = new DesktopTpcoworkHub(() => destroyedOwner, invoke, changed, undefined, () => {}, { platform, focusApp })
    extraAuths.push(targetAuth)

    const result = await completeSignIn(targetAuth)
    expect(result).toEqual({ status: 'signed_in', phase: 'idle', user })
    expect(destroyedOwner.isDestroyed).toHaveBeenCalledOnce()
    expect(destroyedOwner.isMinimized).not.toHaveBeenCalled()
    expect(destroyedOwner.restore).not.toHaveBeenCalled()
    expect(destroyedOwner.show).not.toHaveBeenCalled()
    expect(destroyedOwner.isAlwaysOnTop).not.toHaveBeenCalled()
    expect(destroyedOwner.setAlwaysOnTop).not.toHaveBeenCalled()
    expect(destroyedOwner.moveTop).not.toHaveBeenCalled()
    expect(destroyedOwner.focus).not.toHaveBeenCalled()
    expect(focusApp).not.toHaveBeenCalled()
    expect(events).toEqual([])
  },
)

it('uses focusApp and owner.focus on darwin without toggling always-on-top', async () => {
  const events: string[] = []
  const macOwner = createTrackedOwner(events)
  const focusApp = vi.fn(() => { events.push('focusApp') })
  const macAuth = createDesktopTpcoworkHub({
    owner: () => macOwner,
    hostUrl: () => 'http://127.0.0.1:4567',
    send: createMockSend(),
    changed: (state) => { events.push(`publish:${state.status}:${state.phase}`) },
    platform: 'darwin',
    focusApp,
  })
  extraAuths.push(macAuth)

  const result = await completeSignIn(macAuth)
  expect(result).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(events).toEqual([
    'publish:signed_out:waiting',
    'publish:signed_out:committing',
    'publish:signed_in:idle',
    'show',
    'focusApp',
    'focus',
  ])
  expect(macOwner.setAlwaysOnTop).not.toHaveBeenCalled()
  expect(macOwner.moveTop).not.toHaveBeenCalled()
  expect(native.appFocus).not.toHaveBeenCalled()

  // Default darwin focusApp delegates to Electron app.focus({ steal: true }).
  loggedIn = false
  native.open.mockClear()
  const defaultMacEvents: string[] = []
  const defaultMacOwner = createTrackedOwner(defaultMacEvents)
  const defaultMacAuth = new DesktopTpcoworkHub(() => defaultMacOwner, invoke, changed, undefined, () => {}, { platform: 'darwin' })
  extraAuths.push(defaultMacAuth)
  expect(await completeSignIn(defaultMacAuth)).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(native.appFocus).toHaveBeenCalledExactlyOnceWith({ steal: true })
  expect(defaultMacOwner.setAlwaysOnTop).not.toHaveBeenCalled()
  expect(defaultMacEvents).toEqual(['show', 'focus'])
})

it('uses show, moveTop and focus on linux without toggling always-on-top or calling focusApp', async () => {
  const events: string[] = []
  const linuxOwner = createTrackedOwner(events)
  const focusApp = vi.fn(() => { events.push('focusApp') })
  const linuxAuth = createDesktopTpcoworkHub({
    owner: () => linuxOwner,
    hostUrl: () => 'http://127.0.0.1:4567',
    send: createMockSend(),
    changed: (state) => { events.push(`publish:${state.status}:${state.phase}`) },
    platform: 'linux',
    focusApp,
  })
  extraAuths.push(linuxAuth)

  const result = await completeSignIn(linuxAuth)
  expect(result).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(events).toEqual([
    'publish:signed_out:waiting',
    'publish:signed_out:committing',
    'publish:signed_in:idle',
    'show',
    'moveTop',
    'focus',
  ])
  expect(linuxOwner.setAlwaysOnTop).not.toHaveBeenCalled()
  expect(focusApp).not.toHaveBeenCalled()
  expect(native.appFocus).not.toHaveBeenCalled()
})

it('re-checks account state on Electron powerMonitor resume and unlock-screen events and cleans up listeners on dispose', async () => {
  const listeners = new Map<string, Set<() => void>>()
  const powerMonitor = {
    on: vi.fn((event: 'resume' | 'unlock-screen', listener: () => void) => {
      let set = listeners.get(event)
      if (!set) { set = new Set(); listeners.set(event, set) }
      set.add(listener)
    }),
    off: vi.fn((event: 'resume' | 'unlock-screen', listener: () => void) => {
      listeners.get(event)?.delete(listener)
    }),
  }
  const emit = (event: 'resume' | 'unlock-screen') => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener()
  }

  loggedIn = true
  const wakeChanged = vi.fn<(state: TpcoworkHubAccountState) => void>()
  const wakeAuth = new DesktopTpcoworkHub(() => owner, invoke, wakeChanged, undefined, () => {}, { powerMonitor })
  extraAuths.push(wakeAuth)

  expect(powerMonitor.on).toHaveBeenCalledWith('resume', expect.any(Function))
  expect(powerMonitor.on).toHaveBeenCalledWith('unlock-screen', expect.any(Function))

  // Wake from sleep triggers a fresh Host account check.
  emit('resume')
  await vi.waitFor(() => expect(wakeChanged).toHaveBeenCalledWith({ status: 'signed_in', phase: 'idle', user }))

  // A transient loopback error on wake preserves signed_in instead of locking behind unavailable.
  wakeChanged.mockClear()
  invoke.mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
  emit('resume')
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(wakeChanged).not.toHaveBeenCalled()

  // Server expires the session while locked; unlock-screen re-checks and publishes expired.
  invoke.mockImplementationOnce(async (method) => {
    expect(method).toBe('account')
    return { configured: false, writable: true, state: 'expired' }
  })
  emit('unlock-screen')
  await vi.waitFor(() => expect(wakeChanged).toHaveBeenCalledWith({ status: 'expired', phase: 'idle' }))

  // Explicit signed_out on wake/unlock also locks immediately.
  emit('resume')
  await vi.waitFor(() => expect(wakeChanged).toHaveBeenLastCalledWith({ status: 'signed_in', phase: 'idle', user }))
  loggedIn = false
  emit('unlock-screen')
  await vi.waitFor(() => expect(wakeChanged).toHaveBeenLastCalledWith({ status: 'signed_out', phase: 'idle' }))

  // Disposal removes both powerMonitor listeners and prevents further checks.
  const callsBeforeDispose = invoke.mock.calls.length
  await wakeAuth.dispose()
  expect(powerMonitor.off).toHaveBeenCalledWith('resume', expect.any(Function))
  expect(powerMonitor.off).toHaveBeenCalledWith('unlock-screen', expect.any(Function))
  expect(listeners.get('resume')?.size ?? 0).toBe(0)
  expect(listeners.get('unlock-screen')?.size ?? 0).toBe(0)
  emit('resume')
  emit('unlock-screen')
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(invoke.mock.calls).toHaveLength(callsBeforeDispose)
})

it('preserves signed_in on transient account read errors while publishing unavailable on cold start', async () => {
  const logs: DesktopAuthLogEntry[] = []
  const stateChanged = vi.fn<(state: TpcoworkHubAccountState) => void>()
  const tracked = new DesktopTpcoworkHub(() => owner, invoke, stateChanged, undefined, entry => { logs.push(entry) }, { powerMonitor: null })
  extraAuths.push(tracked)

  // Cold start (signed_out) read failure still publishes unavailable.
  const resetError = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
  invoke.mockRejectedValueOnce(resetError)
  expect(await tracked.state()).toEqual({ status: 'unavailable', phase: 'idle', error: 'failed' })
  expect(stateChanged).toHaveBeenLastCalledWith({ status: 'unavailable', phase: 'idle', error: 'failed' })
  expect(logs.at(-1)).toMatchObject({
    level: 'warn', event: 'auth.state.read_failed', data: { previousStatus: 'signed_out', keptSignedIn: false },
  })

  // Signed-in transient ECONNRESET / fetch failed keeps signed_in without broadcasting unavailable.
  loggedIn = true
  expect(await tracked.state()).toEqual({ status: 'signed_in', phase: 'idle', user })
  stateChanged.mockClear()

  invoke.mockRejectedValueOnce(resetError)
  expect(await tracked.state()).toEqual({ status: 'signed_in', phase: 'idle', user })
  invoke.mockRejectedValueOnce(new TypeError('fetch failed'))
  expect(await tracked.state()).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(stateChanged).not.toHaveBeenCalled()
  expect(logs.slice(-2)).toEqual([
    expect.objectContaining({ level: 'warn', event: 'auth.state.read_failed', data: { previousStatus: 'signed_in', keptSignedIn: true } }),
    expect.objectContaining({ level: 'warn', event: 'auth.state.read_failed', data: { previousStatus: 'signed_in', keptSignedIn: true } }),
  ])

  // Explicit signed_out from Host still locks immediately.
  loggedIn = false
  expect(await tracked.state()).toEqual({ status: 'signed_out', phase: 'idle' })
  expect(stateChanged).toHaveBeenCalledExactlyOnceWith({ status: 'signed_out', phase: 'idle' })
})

const validHandoffCode = 'ProtocolCode_0123456789abcdef0123456789ABCD'
const secondHandoffCode = 'SecondCode_9876543210fedcba9876543210ZYXWVU'
const secondUser = { id: 'fixture-user-2', username: 'portal2', name: 'Portal User 2' }

it.each([
  ['test', 'https://login.test.cntaiping.com'],
  ['production', 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler'],
])('opens the unified %s SSO portal directly in protocol mode without loopback params and settles start() via handleProtocolAuth()', async (_env, portalUrl) => {
  const logs: DesktopAuthLogEntry[] = []
  let activeUser = user
  invoke.mockImplementation(async (method, args) => {
    if (method === 'browserAuth') return { loginUrl: portalUrl, timeoutMs: 5000, mode: 'protocol' }
    if (method === 'acceptHandoffCode') {
      expect(args).toEqual({ request: { code: validHandoffCode } })
      loggedIn = true
      return { configured: true }
    }
    if (method === 'account') {
      return { configured: loggedIn, writable: true, state: loggedIn ? 'signed_in' : 'signed_out', ...(loggedIn ? { user: activeUser } : {}) }
    }
    throw new Error(`unexpected method ${method}`)
  })
  const protocolAuth = new DesktopTpcoworkHub(() => owner, invoke, changed, undefined, entry => { logs.push(entry) }, { powerMonitor: null })
  extraAuths.push(protocolAuth)

  const pendingStart = protocolAuth.start()
  await vi.waitFor(() => { expect(native.open).toHaveBeenCalledOnce() })
  expect(native.open).toHaveBeenCalledWith(portalUrl)
  expect(changed).toHaveBeenCalledWith({ status: 'signed_out', phase: 'waiting' })

  const protocolResult = await protocolAuth.handleProtocolAuth(validHandoffCode)
  expect(protocolResult).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(await pendingStart).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(owner.focus).toHaveBeenCalledOnce()
  expect(JSON.stringify(changed.mock.calls)).not.toContain(validHandoffCode)
  expect(JSON.stringify(logs)).not.toContain(validHandoffCode)
})

it('supports cancel and timeout during protocol-mode start() and rejects non-allowlisted portal URLs', async () => {
  // Cancel exits waiting cleanly without error.
  invoke.mockImplementation(async (method) => {
    if (method === 'browserAuth') return { loginUrl: 'https://login.test.cntaiping.com', timeoutMs: 5000, mode: 'protocol' }
    if (method === 'account') return { configured: false, writable: true, state: 'signed_out' }
    throw new Error(`unexpected method ${method}`)
  })
  const cancelAuth = new DesktopTpcoworkHub(() => owner, invoke, changed, undefined, () => {}, { powerMonitor: null })
  extraAuths.push(cancelAuth)
  const pendingCancel = cancelAuth.start()
  await vi.waitFor(() => { expect(native.open).toHaveBeenCalledOnce() })
  expect(await cancelAuth.cancel()).toEqual({ status: 'signed_out', phase: 'idle' })
  expect(await pendingCancel).toEqual({ status: 'signed_out', phase: 'idle' })

  // Timeout exits waiting with error: 'timeout' and opens the full production SSO portal path verbatim.
  native.open.mockClear()
  invoke.mockImplementation(async (method) => {
    if (method === 'browserAuth') return { loginUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler', timeoutMs: 1000, mode: 'protocol' }
    if (method === 'account') return { configured: false, writable: true, state: 'signed_out' }
    throw new Error(`unexpected method ${method}`)
  })
  vi.useFakeTimers()
  try {
    const timeoutAuth = new DesktopTpcoworkHub(() => owner, invoke, changed, undefined, () => {}, { powerMonitor: null })
    extraAuths.push(timeoutAuth)
    const pendingTimeout = timeoutAuth.start()
    await vi.waitFor(() => { expect(native.open).toHaveBeenCalledOnce() })
    expect(native.open).toHaveBeenCalledWith('https://isp.tpasset.com/dlt-cowork/dlt/sso/handler')
    await vi.advanceTimersByTimeAsync(1000)
    expect(await pendingTimeout).toEqual({ status: 'signed_out', phase: 'idle', error: 'timeout' })
  } finally {
    vi.useRealTimers()
  }

  // Non-allowlisted portal URLs (foreign HTTPS, plain HTTP, bare origin, wrong path, query, or retired host) are rejected without opening a browser.
  for (const badPortal of [
    'https://evil.example.com',
    'http://login.test.cntaiping.com',
    'http://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
    'https://isp.tpasset.com',
    'https://isp.tpasset.com/other',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler?next=1',
    'https://login.cntaiping.com',
  ]) {
    native.open.mockClear()
    invoke.mockImplementation(async (method) => {
      if (method === 'browserAuth') return { loginUrl: badPortal, timeoutMs: 5000, mode: 'protocol' }
      if (method === 'account') return { configured: false, writable: true, state: 'signed_out' }
      throw new Error(`unexpected method ${method}`)
    })
    const rejectedAuth = new DesktopTpcoworkHub(() => owner, invoke, changed, undefined, () => {}, { powerMonitor: null })
    extraAuths.push(rejectedAuth)
    expect(await rejectedAuth.start()).toEqual({ status: 'signed_out', phase: 'idle', error: 'failed' })
    expect(native.open).not.toHaveBeenCalled()
  }
})

it('accepts handleProtocolAuth() directly without start() (cold/warm launch) and coalesces duplicate codes', async () => {
  let finishExchange: () => void = () => {}
  const exchangeGate = new Promise<void>((resolve) => { finishExchange = resolve })
  let exchangeCalls = 0
  invoke.mockImplementation(async (method, args) => {
    if (method === 'acceptHandoffCode') {
      exchangeCalls++
      expect(args).toEqual({ request: { code: validHandoffCode } })
      await exchangeGate
      loggedIn = true
      return { configured: true }
    }
    if (method === 'account') {
      return { configured: loggedIn, writable: true, state: loggedIn ? 'signed_in' : 'signed_out', ...(loggedIn ? { user } : {}) }
    }
    throw new Error(`unexpected method ${method}`)
  })
  const directAuth = new DesktopTpcoworkHub(() => owner, invoke, changed, undefined, () => {}, { powerMonitor: null })
  extraAuths.push(directAuth)

  const first = directAuth.handleProtocolAuth(validHandoffCode)
  const duplicate = directAuth.handleProtocolAuth(validHandoffCode)
  await vi.waitFor(() => { expect(exchangeCalls).toBe(1) })
  expect(changed).toHaveBeenCalledWith({ status: 'signed_out', phase: 'committing' })
  finishExchange()

  expect(await first).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(await duplicate).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(exchangeCalls).toBe(1)
  expect(owner.focus).toHaveBeenCalledOnce()
})

it('switches accounts via handleProtocolAuth() when already signed in, and preserves existing session on expired code failure', async () => {
  const logs: DesktopAuthLogEntry[] = []
  let activeUser = user
  loggedIn = true
  const expiredCode = 'ExpiredProtocol_0123456789abcdef0123456789A'
  invoke.mockImplementation(async (method, args) => {
    if (method === 'acceptHandoffCode') {
      const code = (args.request as { code: string }).code
      if (code === expiredCode) throw new Error(`expired handoff ${expiredCode}`)
      if (code === secondHandoffCode) {
        activeUser = secondUser
        loggedIn = true
        return { configured: true }
      }
      throw new Error('unexpected code')
    }
    if (method === 'account') {
      return { configured: loggedIn, writable: true, state: loggedIn ? 'signed_in' : 'signed_out', ...(loggedIn ? { user: activeUser } : {}) }
    }
    throw new Error(`unexpected method ${method}`)
  })
  const switchAuth = new DesktopTpcoworkHub(() => owner, invoke, changed, undefined, entry => { logs.push(entry) }, { powerMonitor: null })
  extraAuths.push(switchAuth)
  expect(await switchAuth.state()).toEqual({ status: 'signed_in', phase: 'idle', user })
  changed.mockClear()

  // Expired code failure preserves existing signed_in session without clearing or clobbering user A, and redacts code.
  expect(await switchAuth.handleProtocolAuth(expiredCode)).toEqual({ status: 'signed_in', phase: 'idle', user })
  expect(changed).toHaveBeenLastCalledWith({ status: 'signed_in', phase: 'idle', user })
  expect(logs).toContainEqual(expect.objectContaining({ level: 'warn', module: 'auth', event: 'auth.protocol.exchange_failed' }))
  expect(JSON.stringify(logs)).not.toContain(expiredCode)

  // Valid switch code transitions to user B and focuses window.
  expect(await switchAuth.handleProtocolAuth(secondHandoffCode)).toEqual({ status: 'signed_in', phase: 'idle', user: secondUser })
  expect(changed).toHaveBeenLastCalledWith({ status: 'signed_in', phase: 'idle', user: secondUser })
  expect(owner.focus).toHaveBeenCalledOnce()
})

it('recovers waiting/signed-out state with retryable error on exchange failure and rejects invalid protocol codes safely', async () => {
  const logs: DesktopAuthLogEntry[] = []
  const expiredCode = 'ExpiredWaiting_0123456789abcdef0123456789AB'
  const badSecretCode = 'bad-invalid-secret-code!'
  invoke.mockImplementation(async (method) => {
    if (method === 'browserAuth') return { loginUrl: 'https://login.test.cntaiping.com', timeoutMs: 5000, mode: 'protocol' }
    if (method === 'acceptHandoffCode') throw new Error(`code expired ${expiredCode}`)
    if (method === 'account') return { configured: false, writable: true, state: 'signed_out' }
    throw new Error(`unexpected method ${method}`)
  })
  const retryAuth = new DesktopTpcoworkHub(() => owner, invoke, changed, undefined, entry => { logs.push(entry) }, { powerMonitor: null })
  extraAuths.push(retryAuth)

  const pendingStart = retryAuth.start()
  await vi.waitFor(() => { expect(native.open).toHaveBeenCalledOnce() })

  // Invalid code does not disrupt the active waiting attempt or leak raw value.
  expect(await retryAuth.handleProtocolAuth(badSecretCode)).toEqual({ status: 'signed_out', phase: 'waiting' })
  expect(invoke.mock.calls.some(call => call[0] === 'acceptHandoffCode')).toBe(false)
  expect(logs).toContainEqual(expect.objectContaining({ level: 'warn', module: 'auth', event: 'auth.protocol.invalid_code' }))
  expect(JSON.stringify(logs)).not.toContain(badSecretCode)

  // Expired valid-format code takes over waiting attempt, exits waiting, and publishes retryable failed state.
  const failedState = await retryAuth.handleProtocolAuth(expiredCode)
  expect(failedState).toEqual({ status: 'signed_out', phase: 'idle', error: 'failed' })
  expect(await pendingStart).toEqual({ status: 'signed_out', phase: 'idle', error: 'failed' })
  expect(JSON.stringify(logs)).not.toContain(expiredCode)

  // State machine is clean and allows starting a fresh retry attempt immediately.
  native.open.mockClear()
  const retryStart = retryAuth.start()
  await vi.waitFor(() => { expect(native.open).toHaveBeenCalledOnce() })
  await retryAuth.cancel()
  expect(await retryStart).toEqual({ status: 'signed_out', phase: 'idle' })
})

it('installUpdate independently verifies containment, extension, and SHA-256 before launching Windows or Linux updaters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpcowork-native-update-'))
  const pendingDir = join(root, 'pending-updates')
  const outsideDir = join(root, 'outside')
  await mkdir(pendingDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  try {
    const exeBytes = Buffer.from('verified-windows-nsis-installer')
    const exeHash = createHash('sha256').update(exeBytes).digest('hex')
    const exePath = join(pendingDir, 'rel-1-tpcowork-0.2.0.exe')
    await writeFile(exePath, exeBytes)

    const debBytes = Buffer.from('verified-kylin-linux-deb-package')
    const debHash = createHash('sha256').update(debBytes).digest('hex')
    const debPath = join(pendingDir, 'rel-2-tpcowork-0.2.0.deb')
    await writeFile(debPath, debBytes)

    const outsideExe = join(outsideDir, 'evil.exe')
    await writeFile(outsideExe, exeBytes)
    const symlinkExe = join(pendingDir, 'rel-sym.exe')
    await symlink(outsideExe, symlinkExe)

    // 1. Reject symlink escape, path traversal, wrong extension, and post-write tampering.
    let preparedPayload: Record<string, unknown> = {
      version: '0.2.0', fileName: 'rel-sym.exe', installerPath: symlinkExe, sha256: exeHash, platform: 'windows',
    }
    const updateInvoke = vi.fn(async (method: string) => {
      if (method === 'preparedUpdate') return preparedPayload
      throw new Error(`unexpected ${method}`)
    })
    const quitAndLaunchUpdater = vi.fn(async (launch?: () => Promise<void> | void) => {
      await launch?.()
      return true
    })
    const openInstaller = vi.fn(async () => '')
    const revealInstaller = vi.fn()
    const events: Array<{ level: string; event: string; data?: Record<string, unknown> }> = []
    const recordLog = (entry: { level: string; event: string; data?: Record<string, unknown> }) => {
      events.push({ level: entry.level, event: entry.event, ...(entry.data ? { data: entry.data } : {}) })
    }
    const spawned: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = []
    const spawnUpdater = vi.fn((command: string, args: readonly string[], options: Record<string, unknown>) => {
      spawned.push({ command, args, options })
      return { unref: vi.fn(), on: vi.fn() }
    })

    const winUpdater = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, recordLog, {
      platform: 'win32',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      openInstaller,
      revealInstaller,
      spawnUpdater: spawnUpdater as never,
    })
    extraAuths.push(winUpdater)

    expect(await winUpdater.installUpdate('0.2.0')).toEqual({ ok: false, error: 'invalid-path' })
    preparedPayload = { version: '0.2.0', fileName: 'evil.exe', installerPath: join(pendingDir, '..', 'outside', 'evil.exe'), sha256: exeHash, platform: 'windows' }
    expect(await winUpdater.installUpdate('0.2.0')).toEqual({ ok: false, error: 'invalid-path' })
    preparedPayload = { version: '0.2.0', fileName: 'rel-2.deb', installerPath: debPath, sha256: debHash, platform: 'windows' }
    expect(await winUpdater.installUpdate('0.2.0')).toEqual({ ok: false, error: 'invalid-extension' })
    preparedPayload = { version: '0.2.0', fileName: 'rel-1.exe', installerPath: exePath, sha256: '0'.repeat(64), platform: 'windows' }
    expect(await winUpdater.installUpdate('0.2.0')).toEqual({ ok: false, error: 'checksum-mismatch' })
    expect(openInstaller).not.toHaveBeenCalled()
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(spawnUpdater).not.toHaveBeenCalled()

    // 2. Valid Windows installer opens visibly via native openInstaller first, then quits cleanly without PowerShell or /S.
    events.length = 0
    const callOrder: string[] = []
    openInstaller.mockImplementationOnce(async () => { callOrder.push('open'); return '' })
    quitAndLaunchUpdater.mockImplementationOnce(async () => { callOrder.push('quit'); return true })
    preparedPayload = { version: '0.2.0', fileName: 'rel-1-tpcowork-0.2.0.exe', installerPath: exePath, sha256: exeHash, platform: 'windows' }
    const winRes = await winUpdater.installUpdate('0.2.0')
    expect(winRes.ok).toBe(true)
    expect(winRes.mode).toBe('launched')
    expect(winRes.installerPath).toContain('rel-1-tpcowork-0.2.0.exe')
    expect(openInstaller).toHaveBeenCalledExactlyOnceWith(winRes.installerPath)
    expect(quitAndLaunchUpdater).toHaveBeenCalledExactlyOnceWith()
    expect(callOrder).toEqual(['open', 'quit'])
    expect(spawnUpdater).not.toHaveBeenCalled()
    expect(revealInstaller).not.toHaveBeenCalled()
    expect(events.map(e => e.event)).toEqual(['update.install.verified', 'update.install.launched'])
    expect(events[1]!.data).toMatchObject({ version: '0.2.0', platform: 'win32', mode: 'visible-installer' })

    // 2b. Windows openInstaller returning a non-empty error MUST NOT quit; logs open_failed and falls back to revealInstaller.
    events.length = 0
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockClear()
    openInstaller.mockImplementationOnce(async () => 'Access is denied')
    const winOpenErrRes = await winUpdater.installUpdate('0.2.0')
    expect(winOpenErrRes).toEqual({ ok: true, mode: 'revealed', installerPath: winRes.installerPath })
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(revealInstaller).toHaveBeenCalledExactlyOnceWith(winRes.installerPath)
    expect(events.map(e => e.event)).toEqual(['update.install.verified', 'update.install.open_failed', 'update.install.revealed'])
    expect(events[1]!.data).toMatchObject({ openError: 'Access is denied', platform: 'win32' })

    // 2c. Windows openInstaller rejection + revealInstaller failure returns launch-failed without quitting.
    events.length = 0
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockImplementationOnce(() => { throw new Error('Explorer unavailable') })
    openInstaller.mockImplementationOnce(async () => { throw new Error('Blocked by policy') })
    const winBothFailRes = await winUpdater.installUpdate('0.2.0')
    expect(winBothFailRes).toEqual({ ok: false, error: 'launch-failed' })
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(events.map(e => e.event)).toEqual(['update.install.verified', 'update.install.open_failed', 'update.install.reveal_failed'])

    // 2d. Windows quitAndLaunchUpdater returning false logs quit_skipped honestly and returns revealed.
    events.length = 0
    openInstaller.mockImplementationOnce(async () => '')
    quitAndLaunchUpdater.mockImplementationOnce(async () => false)
    const winQuitSkippedRes = await winUpdater.installUpdate('0.2.0')
    expect(winQuitSkippedRes).toEqual({ ok: true, mode: 'revealed', installerPath: winRes.installerPath })
    expect(events.map(e => e.event)).toEqual(['update.install.verified', 'update.install.launched', 'update.install.quit_skipped'])

    // 2e. Windows quitAndLaunchUpdater throwing logs quit_failed honestly without reporting launch failure for an already-opened installer.
    events.length = 0
    openInstaller.mockImplementationOnce(async () => '')
    quitAndLaunchUpdater.mockImplementationOnce(async () => { throw new Error('quit failed') })
    const winQuitThrowRes = await winUpdater.installUpdate('0.2.0')
    expect(winQuitThrowRes).toEqual({ ok: true, mode: 'revealed', installerPath: winRes.installerPath })
    expect(events.map(e => e.event)).toEqual(['update.install.verified', 'update.install.launched', 'update.install.quit_failed'])

    // 2f. Older desktop shell without openInstaller safely falls back to revealInstaller without PowerShell or quitting.
    events.length = 0
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockClear()
    const winLegacyShell = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, recordLog, {
      platform: 'win32',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      revealInstaller,
      spawnUpdater: spawnUpdater as never,
    })
    extraAuths.push(winLegacyShell)
    const winLegacyRes = await winLegacyShell.installUpdate('0.2.0')
    expect(winLegacyRes).toEqual({ ok: true, mode: 'revealed', installerPath: winRes.installerPath })
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(spawnUpdater).not.toHaveBeenCalled()
    expect(revealInstaller).toHaveBeenCalledExactlyOnceWith(winRes.installerPath)
    expect(events.map(e => e.event)).toEqual(['update.install.verified', 'update.install.revealed'])
    expect(events[1]!.data).toMatchObject({ reason: 'missing-open-hook' })

    // 3. Kylin Linux with pkexec + dpkg uses quitAndLaunchUpdater with positional argv (zero shell interpolation).
    spawned.length = 0
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockClear()
    preparedPayload = { version: '0.2.0', fileName: 'rel-2-tpcowork-0.2.0.deb', installerPath: debPath, sha256: debHash, platform: 'linux' }
    const linuxUpdater = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, () => {}, {
      platform: 'linux',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      revealInstaller,
      spawnUpdater: spawnUpdater as never,
      findCommand: cmd => (cmd === 'pkexec' ? '/usr/bin/pkexec' : cmd === 'dpkg' ? '/usr/bin/dpkg' : undefined),
    })
    extraAuths.push(linuxUpdater)

    const linuxRes = await linuxUpdater.installUpdate('0.2.0')
    expect(linuxRes.ok).toBe(true)
    expect(linuxRes.mode).toBe('launched')
    expect(quitAndLaunchUpdater).toHaveBeenCalledOnce()
    expect(revealInstaller).not.toHaveBeenCalled()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.command).toBe('/bin/sh')
    expect(spawned[0]!.options.shell).toBe(false)
    expect(spawned[0]!.args[0]).toBe('-c')
    expect(spawned[0]!.args[1]).not.toContain(debPath)
    expect(spawned[0]!.args[3]).toContain('rel-2-tpcowork-0.2.0.deb')
    expect(spawned[0]!.args[4]).toBe('/usr/bin/pkexec')
    expect(spawned[0]!.args[5]).toBe('dpkg')
    expect(spawned[0]!.args[6]).toBe('/usr/bin/dpkg')

    // 3b. Linux pkexec path logs quit_skipped honestly and returns revealed when quitAndLaunchUpdater returns false.
    spawned.length = 0
    events.length = 0
    quitAndLaunchUpdater.mockImplementationOnce(async () => false)
    const linuxQuitSkipped = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, recordLog, {
      platform: 'linux',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      revealInstaller,
      spawnUpdater: spawnUpdater as never,
      findCommand: cmd => (cmd === 'pkexec' ? '/usr/bin/pkexec' : cmd === 'dpkg' ? '/usr/bin/dpkg' : undefined),
    })
    extraAuths.push(linuxQuitSkipped)
    const linuxQuitSkippedRes = await linuxQuitSkipped.installUpdate('0.2.0')
    expect(linuxQuitSkippedRes).toEqual({ ok: true, mode: 'revealed', installerPath: linuxRes.installerPath })
    expect(events.map(e => e.event)).toEqual(['update.install.verified', 'update.install.quit_skipped'])

    // 3c. macOS opens verified .dmg via openInstaller without quitting, and falls back to revealInstaller on error.
    const dmgBytes = Buffer.from('verified-macos-dmg')
    const dmgHash = createHash('sha256').update(dmgBytes).digest('hex')
    const dmgPath = join(pendingDir, 'rel-3-tpcowork-0.2.0.dmg')
    await writeFile(dmgPath, dmgBytes)
    preparedPayload = { version: '0.2.0', fileName: 'rel-3-tpcowork-0.2.0.dmg', installerPath: dmgPath, sha256: dmgHash, platform: 'macos' }
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockClear()
    openInstaller.mockImplementationOnce(async () => '')
    const macUpdater = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, recordLog, {
      platform: 'darwin',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      openInstaller,
      revealInstaller,
    })
    extraAuths.push(macUpdater)
    const macRes = await macUpdater.installUpdate('0.2.0')
    expect(macRes).toEqual({ ok: true, mode: 'revealed', installerPath: macRes.installerPath })
    expect(macRes.installerPath).toContain('rel-3-tpcowork-0.2.0.dmg')
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(revealInstaller).not.toHaveBeenCalled()
    openInstaller.mockImplementationOnce(async () => 'No application knows how to open')
    const macFallbackRes = await macUpdater.installUpdate('0.2.0')
    expect(macFallbackRes).toEqual({ ok: true, mode: 'revealed', installerPath: macRes.installerPath })
    expect(revealInstaller).toHaveBeenCalledExactlyOnceWith(macRes.installerPath)
    preparedPayload = { version: '0.2.0', fileName: 'rel-2-tpcowork-0.2.0.deb', installerPath: debPath, sha256: debHash, platform: 'linux' }

    // 4. Kylin Linux without pkexec prefers opening the verified `.deb` directly via xdg-open (detached, shell:false) without quitting.
    spawned.length = 0
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockClear()
    const linuxXdgOpen = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, () => {}, {
      platform: 'linux',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      revealInstaller,
      spawnUpdater: spawnUpdater as never,
      findCommand: cmd => (cmd === 'xdg-open' ? '/usr/bin/xdg-open' : cmd === 'gio' ? '/usr/bin/gio' : undefined),
    })
    extraAuths.push(linuxXdgOpen)

    const xdgRes = await linuxXdgOpen.installUpdate('0.2.0')
    expect(xdgRes.ok).toBe(true)
    expect(xdgRes.mode).toBe('revealed')
    expect(xdgRes.installerPath).toContain('rel-2-tpcowork-0.2.0.deb')
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(revealInstaller).not.toHaveBeenCalled()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.command).toBe('/usr/bin/xdg-open')
    expect(spawned[0]!.args).toEqual([xdgRes.installerPath])
    expect(spawned[0]!.options.shell).toBe(false)
    expect(spawned[0]!.options.detached).toBe(true)
    expect(spawned[0]!.options.stdio).toBe('ignore')

    // 5. Kylin Linux without pkexec or xdg-open uses `gio open <realPath>` directly (detached, shell:false).
    spawned.length = 0
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockClear()
    const linuxGioOpen = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, () => {}, {
      platform: 'linux',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      revealInstaller,
      spawnUpdater: spawnUpdater as never,
      findCommand: cmd => (cmd === 'gio' ? '/usr/bin/gio' : undefined),
    })
    extraAuths.push(linuxGioOpen)

    const gioRes = await linuxGioOpen.installUpdate('0.2.0')
    expect(gioRes.ok).toBe(true)
    expect(gioRes.mode).toBe('revealed')
    expect(gioRes.installerPath).toContain('rel-2-tpcowork-0.2.0.deb')
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(revealInstaller).not.toHaveBeenCalled()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.command).toBe('/usr/bin/gio')
    expect(spawned[0]!.args).toEqual(['open', gioRes.installerPath])
    expect(spawned[0]!.options.shell).toBe(false)
    expect(spawned[0]!.options.detached).toBe(true)

    // 6. If xdg-open fails to launch, falls through to gio; if both fail (or async error/non-zero exit), falls back to revealInstaller.
    spawned.length = 0
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockClear()
    const failingOpenerSpawn = vi.fn((command: string, args: readonly string[], options: Record<string, unknown>) => {
      spawned.push({ command, args, options })
      if (command === '/usr/bin/xdg-open') throw new Error('EACCES')
      return {
        unref: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'error') listener(new Error('ENOENT'))
        },
      }
    })
    const linuxOpenerFail = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, () => {}, {
      platform: 'linux',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      revealInstaller,
      spawnUpdater: failingOpenerSpawn as never,
      findCommand: cmd => (cmd === 'xdg-open' ? '/usr/bin/xdg-open' : cmd === 'gio' ? '/usr/bin/gio' : undefined),
    })
    extraAuths.push(linuxOpenerFail)

    const openerFailRes = await linuxOpenerFail.installUpdate('0.2.0')
    expect(openerFailRes.ok).toBe(true)
    expect(openerFailRes.mode).toBe('revealed')
    expect(spawned.map(entry => entry.command)).toEqual(['/usr/bin/xdg-open', '/usr/bin/gio'])
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(revealInstaller).toHaveBeenCalledOnce()

    // 7. If xdg-open exits asynchronously with a non-zero code (e.g. no .deb MIME handler), falls back to revealInstaller.
    spawned.length = 0
    revealInstaller.mockClear()
    const exitListeners: Array<(code: number) => void> = []
    const asyncExitSpawn = vi.fn((command: string, args: readonly string[], options: Record<string, unknown>) => {
      spawned.push({ command, args, options })
      return {
        unref: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'exit') exitListeners.push(listener as (code: number) => void)
        },
      }
    })
    const linuxAsyncExit = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, () => {}, {
      platform: 'linux',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      revealInstaller,
      spawnUpdater: asyncExitSpawn as never,
      findCommand: cmd => (cmd === 'xdg-open' ? '/usr/bin/xdg-open' : undefined),
    })
    extraAuths.push(linuxAsyncExit)

    const asyncExitRes = await linuxAsyncExit.installUpdate('0.2.0')
    expect(asyncExitRes.ok).toBe(true)
    expect(asyncExitRes.mode).toBe('revealed')
    expect(revealInstaller).not.toHaveBeenCalled()
    expect(exitListeners).toHaveLength(1)
    exitListeners[0]!(3)
    expect(revealInstaller).toHaveBeenCalledOnce()

    // 8. Kylin Linux without pkexec, xdg-open, or gio falls back directly to revealInstaller without quitting.
    spawned.length = 0
    quitAndLaunchUpdater.mockClear()
    revealInstaller.mockClear()
    const linuxNoPkexec = new DesktopTpcoworkHub(() => owner, updateInvoke, changed, undefined, () => {}, {
      platform: 'linux',
      powerMonitor: null,
      pendingUpdatesDir: pendingDir,
      quitAndLaunchUpdater,
      revealInstaller,
      spawnUpdater: spawnUpdater as never,
      findCommand: () => undefined,
    })
    extraAuths.push(linuxNoPkexec)

    const revealedRes = await linuxNoPkexec.installUpdate('0.2.0')
    expect(revealedRes.ok).toBe(true)
    expect(revealedRes.mode).toBe('revealed')
    expect(revealedRes.installerPath).toContain('rel-2-tpcowork-0.2.0.deb')
    expect(quitAndLaunchUpdater).not.toHaveBeenCalled()
    expect(spawned).toHaveLength(0)
    expect(revealInstaller).toHaveBeenCalledOnce()

    // Pure Linux spec helper checks for apt-get and desktop package openers.
    const aptSpec = buildLinuxUpdaterSpawnSpec({
      installerPath: debPath,
      pkexecPath: '/usr/bin/pkexec',
      toolKind: 'apt-get',
      toolPath: '/usr/bin/apt-get',
      relaunchPath: '/opt/TP Cowork Linux/tpcowork-linux',
    })
    expect(aptSpec.options.shell).toBe(false)
    expect(aptSpec.args[5]).toBe('apt-get')
    expect(aptSpec.args[7]).toBe('/opt/TP Cowork Linux/tpcowork-linux')

    const xdgSpec = buildLinuxPackageOpenerSpawnSpec({
      installerPath: debPath,
      openerKind: 'xdg-open',
      openerPath: '/usr/bin/xdg-open',
    })
    expect(xdgSpec).toMatchObject({ command: '/usr/bin/xdg-open', args: [debPath], options: { shell: false, detached: true, stdio: 'ignore' } })

    const gioSpec = buildLinuxPackageOpenerSpawnSpec({
      installerPath: debPath,
      openerKind: 'gio',
      openerPath: '/usr/bin/gio',
    })
    expect(gioSpec).toMatchObject({ command: '/usr/bin/gio', args: ['open', debPath], options: { shell: false, detached: true, stdio: 'ignore' } })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
