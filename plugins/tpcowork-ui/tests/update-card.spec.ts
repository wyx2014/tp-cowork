import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import { createFloatingToast } from '../../tpcowork-toolbox/src/ui/floating-toast.js'
import { createSettingsLauncher } from '../src/settings-launcher.js'
import { createUpdateCard } from '../src/update-card.js'
import { createUpdateController } from '../src/update-controller.js'

const zh = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/zh.json'), 'utf8')).ui as Record<string, string>
const en = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/en.json'), 'utf8')).ui as Record<string, string>
const upstreamClasses = JSON.parse(readFileSync(resolve(import.meta.dirname, '../upstream-classes.json'), 'utf8'))
const makeT = (messages: Record<string, string>) => (key: string, params: Record<string, string> = {}) =>
  (messages[key] ?? key).replace(/\{(\w+)\}/gu, (_m, name: string) => params[name] ?? '')

const floatingToast = createFloatingToast(React, createPortal)
const UpdateCard = createUpdateCard(React, createPortal, primitives, floatingToast)
const SidebarAwareUpdateCard = createUpdateCard(React, createPortal, primitives, floatingToast, {
  sidebar: upstreamClasses.sidebar,
  frame: upstreamClasses.frame,
  settings: upstreamClasses.settings,
})
const SettingsLauncher = createSettingsLauncher(React, primitives)

const sampleRelease = {
  id: 'rel-85',
  version: '0.1.0-rc.85',
  platform: 'windows',
  arch: 'x64',
  fileName: 'tpcowork-0.1.0-rc.85-win-x64.exe',
  fileSize: 152_400_000,
  sha256: 'a'.repeat(64),
  releaseNotes: '1. 新增在线更新卡片与断点续传下载\n2. 优化内网弱网下的重连体验',
  publishedAt: 1765939200000,
  isGray: true,
}

const disposers: Array<() => void> = []
const inertDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert')
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'inert', {
    configurable: true,
    get(this: HTMLElement) { return this.hasAttribute('inert') },
    set(this: HTMLElement, value: boolean) { this.toggleAttribute('inert', value) },
  })
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  while (disposers.length > 0) disposers.pop()!()
  vi.restoreAllMocks()
  if (inertDescriptor) Object.defineProperty(HTMLElement.prototype, 'inert', inertDescriptor)
  else Reflect.deleteProperty(HTMLElement.prototype, 'inert')
})

function createFixture(options: {
  initialState?: Record<string, unknown>
  signedIn?: boolean
  hasRunningTask?: () => boolean
  subscribeRunningTask?: (listener: () => void) => () => void
  installResult?: { ok: boolean; mode?: 'launched' | 'revealed'; error?: string; installerPath?: string }
  installImpl?: (version: string) => Promise<{ ok: boolean; mode?: 'launched' | 'revealed'; error?: string; installerPath?: string }>
  locale?: Record<string, string>
  now?: () => number
  withWorkbench?: boolean
  withSidebar?: boolean
  sidebarCollapsed?: boolean
  sidebarPaddingInline?: number
} = {}) {
  let accountState = options.signedIn === false
    ? { status: 'signed_out', phase: 'idle' }
    : { status: 'signed_in', phase: 'idle', user: { id: 'u1', username: 'alice', name: 'Alice' } }
  const accountListeners = new Set<() => void>()
  const account = {
    source: {
      getSnapshot: () => accountState,
      subscribe: (listener: () => void) => { accountListeners.add(listener); return () => accountListeners.delete(listener) },
    },
  }

  let hostState = {
    phase: 'idle',
    currentVersion: '0.1.0-rc.84',
    platform: 'windows',
    arch: 'x64',
    release: null as typeof sampleRelease | null,
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    error: null as string | null,
    dismissedVersion: null as string | null,
    checkedAt: null as number | null,
    upToDateNotice: false,
    forceUpdate: false,
    versionsBehind: 0,
    pendingForceOnNextOpen: false,
    forceWarningAcknowledged: false,
    ...(options.initialState ?? {}),
  }

  const streamFrames: Array<typeof hostState> = []
  let wakeStream: (() => void) | null = null
  let streamClosed = false

  const pushHostState = (next: Partial<typeof hostState>) => {
    hostState = { ...hostState, ...next }
    streamFrames.push({ ...hostState })
    wakeStream?.()
  }

  const rpc = {
    updateState: vi.fn(async () => ({ ok: true, value: { ...hostState } })),
    checkForUpdates: vi.fn(async (req: { manual?: boolean }) => ({
      ok: true,
      value: { ...hostState, upToDateNotice: Boolean(req?.manual && !hostState.release) },
    })),
    startUpdateDownload: vi.fn(async () => {
      hostState = { ...hostState, phase: 'downloading', percent: 8, downloadedBytes: 12_000_000, error: null }
      return { ok: true, value: { ...hostState } }
    }),
    cancelUpdateDownload: vi.fn(async () => {
      hostState = { ...hostState, phase: 'available', percent: 0, downloadedBytes: 0, error: null }
      return { ok: true, value: { ...hostState } }
    }),
    dismissUpdate: vi.fn(async ({ version }: { version: string }) => {
      hostState = { ...hostState, dismissedVersion: version }
      return { ok: true, value: { ...hostState } }
    }),
    acknowledgeForceUpdateWarning: vi.fn(async () => {
      hostState = { ...hostState, forceWarningAcknowledged: true }
      return { ok: true, value: { ...hostState } }
    }),
    watchUpdateState: vi.fn((signal: AbortSignal) => {
      signal.addEventListener('abort', () => { streamClosed = true; wakeStream?.() }, { once: true })
      return {
        async *[Symbol.asyncIterator]() {
          yield { value: { ...hostState }, accept: () => {} }
          while (!streamClosed && !signal.aborted) {
            if (streamFrames.length > 0) {
              const next = streamFrames.shift()!
              yield { value: next, accept: () => {} }
              continue
            }
            await new Promise<void>(resolve => { wakeStream = resolve })
            wakeStream = null
          }
        },
        dispose: () => { streamClosed = true; wakeStream?.() },
      }
    }),
  }

  const remote = {
    $stream: ({ open }: { open: (signal: AbortSignal) => ReturnType<typeof rpc.watchUpdateState> }) => {
      const controller = new AbortController()
      const handle = open(controller.signal)
      return {
        [Symbol.asyncIterator]: () => handle[Symbol.asyncIterator](),
        dispose: () => { controller.abort(); handle.dispose() },
      }
    },
  }

  const installUpdate = vi.fn(options.installImpl ?? (async () => options.installResult ?? { ok: true, mode: 'launched' as const }))
  const desktop = { tpcoworkHub: { installUpdate } }

  const controller = createUpdateController(null, account, desktop, {
    appVersion: '0.1.0-rc.84',
    hasRunningTask: options.hasRunningTask ?? (() => false),
    ...(options.subscribeRunningTask ? { subscribeRunningTask: options.subscribeRunningTask } : {}),
    ...(options.now ? { now: options.now } : {}),
    remote,
    rpc,
  })
  disposers.push(() => controller.dispose())

  const t = makeT(options.locale ?? zh)
  const CardComponent = options.withSidebar ? SidebarAwareUpdateCard : UpdateCard
  const tree = options.withSidebar
    ? React.createElement('div', {
        className: upstreamClasses.frame.frame,
        'data-testid': 'mock-app-frame',
        'data-sidebar-collapsed': options.sidebarCollapsed ? 'true' : undefined,
      },
      React.createElement('div', { className: upstreamClasses.frame.sidebarCol, 'data-testid': 'mock-sidebar-col' },
        React.createElement('aside', {
          className: [upstreamClasses.sidebar.root, options.sidebarCollapsed ? upstreamClasses.sidebar.collapsed : ''].filter(Boolean).join(' '),
          'data-testid': 'mock-sidebar-root',
          style: {
            width: options.sidebarCollapsed ? '0px' : '256px',
            paddingLeft: `${options.sidebarPaddingInline ?? 12}px`,
            paddingRight: `${options.sidebarPaddingInline ?? 12}px`,
          },
        },
        React.createElement('div', { className: upstreamClasses.sidebar.regionArea, 'data-testid': 'mock-session-list' }, 'Recent chats'),
        React.createElement('div', { className: upstreamClasses.sidebar.footArea, 'data-testid': 'mock-foot-area' },
          React.createElement('div', { className: upstreamClasses.sidebar.footerActions }),
          React.createElement('div', { className: upstreamClasses.sidebar.settingsArea, 'data-testid': 'mock-settings-area' },
            React.createElement('div', { className: 'tpcowork-settings-launcher', 'data-collapsed': options.sidebarCollapsed ? 'true' : 'false' }, 'Account Footer'))))),
      React.createElement('div', { className: upstreamClasses.frame.centerCol }, 'Main canvas'),
      React.createElement('div', { className: upstreamClasses.frame.overlayLayer, 'data-shell-overlay': '' },
        React.createElement(CardComponent, { account: account.source, controller, t })))
    : options.withWorkbench
      ? React.createElement(React.Fragment, null,
          React.createElement('button', { type: 'button' }, 'Workbench action'),
          React.createElement(CardComponent, { account: account.source, controller, t }))
      : React.createElement(CardComponent, { account: account.source, controller, t })
  const view = render(tree)

  return {
    view,
    controller,
    rpc,
    installUpdate,
    pushHostState: (patch: Partial<typeof hostState>) => act(() => { pushHostState(patch) }),
    setSignedIn: (signedIn: boolean) => act(() => {
      accountState = signedIn
        ? { status: 'signed_in', phase: 'idle', user: { id: 'u1', username: 'alice', name: 'Alice' } }
        : { status: 'signed_out', phase: 'idle' }
      for (const listener of accountListeners) listener()
    }),
  }
}

it('renders available -> downloading -> verifying -> ready states, minimize pill, release notes modal, and cancel', async () => {
  const fixture = createFixture({
    initialState: { phase: 'available', release: sampleRelease, totalBytes: sampleRelease.fileSize },
  })

  const card = await screen.findByTestId('update-card')
  expect(card.getAttribute('data-phase')).toBe('available')
  expect(within(card).getByText('发现新版本')).toBeTruthy()
  expect(within(card).getByText(/TP Cowork v0\.1\.0-rc\.85 已发布/)).toBeTruthy()

  // Open Release Notes modal and verify version, gray badge, formatted size, and multiline notes.
  fireEvent.click(within(card).getByTestId('update-release-notes'))
  const notesModal = await screen.findByTestId('update-release-notes-modal')
  expect(within(notesModal).getByText('TP Cowork v0.1.0-rc.85')).toBeTruthy()
  expect(within(notesModal).getByText('灰度版本')).toBeTruthy()
  expect(within(notesModal).getByText('145.3 MB')).toBeTruthy()
  expect(within(notesModal).getByText(/新增在线更新卡片与断点续传下载/)).toBeTruthy()
  fireEvent.click(screen.getByTestId('update-notes-close'))
  await waitFor(() => expect(screen.queryByTestId('update-release-notes-modal')).toBeNull())

  // Click "立即更新" -> transitions to downloading 8%.
  await act(async () => { fireEvent.click(within(card).getByTestId('update-now')) })
  expect(fixture.rpc.startUpdateDownload).toHaveBeenCalledOnce()
  expect(screen.getByTestId('update-card').getAttribute('data-phase')).toBe('downloading')
  expect(screen.getByTestId('update-progress-text').textContent).toBe('下载中... 8%')

  // Minimize via "—" button -> turns into bottom-right pill showing "更新 8%".
  fireEvent.click(screen.getByTestId('update-minimize'))
  expect(screen.queryByTestId('update-card')).toBeNull()
  const pill = screen.getByTestId('update-pill')
  expect(pill.textContent).toBe('更新 8%')

  // Click pill -> immediately expands card again.
  fireEvent.click(pill)
  expect(screen.getByTestId('update-card').getAttribute('data-phase')).toBe('downloading')

  // Cancel returns to available.
  await act(async () => { fireEvent.click(screen.getByTestId('update-cancel')) })
  expect(fixture.rpc.cancelUpdateDownload).toHaveBeenCalledOnce()
  expect(screen.getByTestId('update-card').getAttribute('data-phase')).toBe('available')

  // Verifying -> Ready transitions.
  fixture.pushHostState({ phase: 'verifying', percent: 100 })
  await waitFor(() => expect(screen.getByTestId('update-progress-text').textContent).toBe('正在校验安装包…'))
  expect(screen.queryByTestId('update-cancel')).toBeNull()

  fixture.pushHostState({ phase: 'ready', percent: 100 })
  await waitFor(() => expect(screen.getByTestId('update-card').getAttribute('data-phase')).toBe('ready'))
  expect(screen.getByTestId('update-restart').textContent).toBe('立即重启更新')

  // Clicking "立即重启更新" invokes desktop.tpcoworkHub.installUpdate(version).
  await act(async () => { fireEvent.click(screen.getByTestId('update-restart')) })
  expect(fixture.installUpdate).toHaveBeenCalledWith('0.1.0-rc.85')
  expect(screen.getByTestId('update-installing')).toBeTruthy()
})

it('shows secondary confirmation before restarting when a conversation task is actively running', async () => {
  const fixture = createFixture({
    initialState: { phase: 'ready', release: sampleRelease, percent: 100, totalBytes: sampleRelease.fileSize },
    hasRunningTask: () => true,
  })

  await screen.findByTestId('update-restart')
  fireEvent.click(screen.getByTestId('update-restart'))
  expect(fixture.installUpdate).not.toHaveBeenCalled()
  expect(await screen.findByTestId('update-confirm-restart-modal')).toBeTruthy()

  await act(async () => { fireEvent.click(screen.getByTestId('update-confirm-restart')) })
  expect(fixture.installUpdate).toHaveBeenCalledWith('0.1.0-rc.85')
})

it('handles Linux revealed fallback, checksum errors with retry, 稍后再说 dismiss, and hides when signed out', async () => {
  const linuxRelease = { ...sampleRelease, platform: 'linux', fileName: 'tpcowork-linux-0.1.0-rc.85.deb' }
  const fixture = createFixture({
    initialState: { phase: 'available', platform: 'linux', release: linuxRelease, totalBytes: linuxRelease.fileSize },
    installResult: { ok: true, mode: 'revealed', installerPath: '/home/u/.dsh/pending-updates/rel-85-tpcowork-linux-0.1.0-rc.85.deb' },
  })

  await screen.findByTestId('update-card')

  // Click "稍后再说" -> dismisses version for this session and collapses into corner pill.
  await act(async () => { fireEvent.click(screen.getByTestId('update-later')) })
  expect(fixture.rpc.dismissUpdate).toHaveBeenCalledWith({ version: '0.1.0-rc.85' })
  expect(screen.getByTestId('update-pill').textContent).toBe('有新版本')

  // Expand pill, enter error state, verify checksum message & retry.
  fireEvent.click(screen.getByTestId('update-pill'))
  fixture.pushHostState({ phase: 'error', error: 'checksum-mismatch' })
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('安装包校验失败，请重试下载'))
  expect(screen.getByTestId('update-retry').textContent).toBe('重试下载')

  // Transition to ready and trigger Linux revealed fallback without exposing technical filenames or shell commands.
  fixture.pushHostState({ phase: 'ready', error: null, percent: 100 })
  await waitFor(() => expect(screen.getByTestId('update-restart')).toBeTruthy())
  await act(async () => { fireEvent.click(screen.getByTestId('update-restart')) })
  const revealedCard = await waitFor(() => {
    const card = screen.getByTestId('update-card')
    expect(card.getAttribute('data-phase')).toBe('revealed')
    return card
  })
  expect(screen.queryByTestId('update-revealed-file')).toBeNull()
  expect(revealedCard.textContent).toContain('已为你打开安装程序，按提示完成安装后重新打开 TP Cowork 即可。')
  expect(revealedCard.textContent).not.toMatch(/sudo dpkg|rel-85|\.deb/)
  expect(within(revealedCard).getByTestId('update-reveal-again').textContent).toBe('打开安装包')

  // Signing out hides the entire update surface immediately.
  fixture.setSignedIn(false)
  expect(screen.queryByTestId('update-card')).toBeNull()
  expect(screen.queryByTestId('update-pill')).toBeNull()
})

it('shows 检查更新 in the signed-in account menu, triggers manual check toast when up-to-date, and expands minimized updates', async () => {
  const fixture = createFixture({ initialState: { phase: 'idle', release: null } })
  const signedInAccount = { status: 'signed_in', phase: 'idle', user: { id: 'u1', username: 'alice', name: 'Alice' } }
  const prefs = { locales: [{ id: 'zh', label: '简体中文' }], localePreference: 'system', themePreference: 'system' }

  render(React.createElement(SettingsLauncher, {
    wide: true,
    openSettings: vi.fn(),
    openUsage: vi.fn(() => true),
    usageAvailable: () => true,
    useInterfacePreferences: (s: (v: typeof prefs) => typeof prefs) => s(prefs),
    setInterfacePreference: vi.fn(),
    refreshPreferences: vi.fn(),
    useTpcoworkHub: (s: (v: typeof signedInAccount) => typeof signedInAccount) => s(signedInAccount),
    startSignIn: vi.fn(),
    cancelSignIn: vi.fn(),
    signOut: vi.fn(),
    refreshAccount: vi.fn(async () => signedInAccount),
    onCheckUpdates: fixture.controller.checkForUpdatesManual,
    t: makeT(zh),
  }))

  // 1. Manual check when already up-to-date shows floating toast.
  fireEvent.click(screen.getByRole('button', { name: /账号菜单/ }))
  const checkItem = await screen.findByRole('menuitem', { name: '检查更新' })
  await act(async () => { fireEvent.click(checkItem) })
  expect(fixture.rpc.checkForUpdates).toHaveBeenCalledWith({ manual: true })
  expect(await screen.findByText('当前已是最新版本（v0.1.0-rc.84）')).toBeTruthy()

  // 2. When an update is already minimized as a pill, clicking "检查更新" expands the card without re-querying.
  fixture.rpc.checkForUpdates.mockClear()
  fixture.pushHostState({ phase: 'available', release: sampleRelease, totalBytes: sampleRelease.fileSize })
  await screen.findByTestId('update-card')
  fireEvent.click(screen.getByTestId('update-minimize'))
  expect(screen.getByTestId('update-pill')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: /账号菜单/ }))
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: '检查更新' })) })
  expect(fixture.rpc.checkForUpdates).not.toHaveBeenCalled()
  expect(screen.getByTestId('update-card')).toBeTruthy()
})

it('renders English locale cleanly', async () => {
  createFixture({
    initialState: { phase: 'available', release: sampleRelease, totalBytes: sampleRelease.fileSize },
    locale: en,
  })
  const card = await screen.findByTestId('update-card')
  expect(within(card).getByText('Update available')).toBeTruthy()
  expect(within(card).getByText('Update now')).toBeTruthy()
  expect(within(card).getByText('Release notes')).toBeTruthy()
})

it('retires bottom-right positioning and enforces Plan A bottom-left sidebar docking, collapsed fallback, compact button rules, and paired light/dark tokens', () => {
  const styles = readFileSync(resolve(import.meta.dirname, '../styles.css'), 'utf8')
  const theme = JSON.parse(readFileSync(resolve(import.meta.dirname, '../theme.json'), 'utf8')) as Record<string, { light: string; dark: string }>

  // Old bottom-right positioning must be completely removed.
  const anchorMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-anchor \{([\s\S]*?)\}/u)
  expect(anchorMatch).toBeTruthy()
  const anchorRule = anchorMatch![1]
  expect(anchorRule).toContain('position: fixed;')
  expect(anchorRule).toContain('left: 16px;')
  expect(anchorRule).toContain('right: auto;')
  expect(anchorRule).toContain('bottom: 16px;')
  expect(anchorRule).toContain('align-items: flex-start;')
  expect(anchorRule).not.toContain('right: 20px;')
  expect(anchorRule).not.toContain('align-items: flex-end;')
  expect(styles).not.toMatch(/@media \(max-width: 520px\) \{\s*body\[data-tpcowork-ui\] \.tpcowork-update-anchor/u)

  // Expanded sidebar docked anchor uses in-flow static positioning filling sidebar width.
  const dockedAnchorMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-anchor\[data-placement='sidebar'\] \{([\s\S]*?)\}/u)
  expect(dockedAnchorMatch).toBeTruthy()
  expect(dockedAnchorMatch![1]).toContain('position: static;')
  expect(dockedAnchorMatch![1]).toContain('width: 100%;')
  expect(dockedAnchorMatch![1]).toContain('align-items: stretch;')

  // Narrow card and non-wrapping action buttons match approved Plan A geometry.
  const cardMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-card \{([\s\S]*?)\}/u)
  expect(cardMatch).toBeTruthy()
  expect(cardMatch![1]).toContain('width: 280px;')
  expect(cardMatch![1]).toContain('max-width: calc(100vw - 32px);')
  expect(cardMatch![1]).toContain('padding: 12px 13px;')
  expect(cardMatch![1]).toContain('border-radius: 12px;')

  const actionsMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-actions \{([\s\S]*?)\}/u)
  expect(actionsMatch).toBeTruthy()
  expect(actionsMatch![1]).toContain('flex-wrap: nowrap;')
  expect(actionsMatch![1]).toContain('gap: 6px;')

  const btnMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-btn \{([\s\S]*?)\}/u)
  expect(btnMatch).toBeTruthy()
  expect(btnMatch![1]).toContain('font-size: 12px;')
  expect(btnMatch![1]).toContain('white-space: nowrap;')

  const primaryBtnMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-btn-primary \{([\s\S]*?)\}/u)
  expect(primaryBtnMatch).toBeTruthy()
  expect(primaryBtnMatch![1]).toContain('flex: 1 1 auto;')

  // Minimized pill: compact bottom-left capsule when floating, full-width 10px-radius bar inside sidebar.
  const pillMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-pill \{([\s\S]*?)\}/u)
  expect(pillMatch).toBeTruthy()
  expect(pillMatch![1]).toContain('min-width: 148px;')
  expect(pillMatch![1]).toContain('height: 34px;')
  expect(pillMatch![1]).toContain('border-radius: 999px;')

  const dockedPillMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-anchor\[data-placement='sidebar'\] \.tpcowork-update-pill \{([\s\S]*?)\}/u)
  expect(dockedPillMatch).toBeTruthy()
  expect(dockedPillMatch![1]).toContain('width: 100%;')
  expect(dockedPillMatch![1]).toContain('border-radius: 10px;')

  // Every update theme token provides clean paired light/dark values with bright daylight surface.
  const updateTokenKeys = Object.keys(theme).filter(key => key.startsWith('--tpcowork-update-') || key.startsWith('--tpcowork-force-update-'))
  expect(updateTokenKeys.length).toBeGreaterThanOrEqual(23)
  for (const key of updateTokenKeys) {
    expect(typeof theme[key].light).toBe('string')
    expect(typeof theme[key].dark).toBe('string')
    expect(theme[key].light.length).toBeGreaterThan(0)
    expect(theme[key].dark.length).toBeGreaterThan(0)
  }
  expect(theme['--tpcowork-update-surface'].light).toBe('#ffffff')
})

it('docks inside expanded sidebar right above the account footer, computes 10px side insets, and switches to floating bottom-left when collapsed or re-expanded', async () => {
  const fixture = createFixture({
    withSidebar: true,
    sidebarPaddingInline: 12,
    initialState: { phase: 'available', release: sampleRelease, totalBytes: sampleRelease.fileSize },
  })

  const footArea = screen.getByTestId('mock-foot-area')
  const settingsArea = screen.getByTestId('mock-settings-area')
  const anchor = await screen.findByTestId('update-anchor')
  const card = screen.getByTestId('update-card')

  // Docked inside footArea directly above settingsArea (account footer), never inside document.body directly.
  const slot = footArea.querySelector('.tpcowork-update-sidebar-slot') as HTMLElement | null
  expect(slot).toBeTruthy()
  expect(slot!.nextSibling).toBe(settingsArea)
  expect(slot!.contains(anchor)).toBe(true)
  expect(anchor.getAttribute('data-placement')).toBe('sidebar')
  expect(card.getAttribute('data-placement')).toBe('sidebar')
  expect(slot!.style.marginLeft).toBe('-2px')
  expect(slot!.style.marginRight).toBe('-2px')

  // Minimizing keeps the pill docked in the sidebar with upward chevron icon and clean textContent.
  fireEvent.click(screen.getByTestId('update-minimize'))
  const dockedPill = screen.getByTestId('update-pill')
  expect(dockedPill.getAttribute('data-placement')).toBe('sidebar')
  expect(slot!.contains(dockedPill)).toBe(true)
  expect(dockedPill.textContent).toBe('有新版本')
  expect(dockedPill.querySelector('.tpcowork-update-pill-chevron')).toBeTruthy()

  // Expanding from sidebar pill restores the card inside the same sidebar slot.
  fireEvent.click(dockedPill)
  expect(screen.getByTestId('update-card').getAttribute('data-placement')).toBe('sidebar')

  // Collapsing the sidebar removes the sidebar slot and floats the card at the bottom-left corner of document.body.
  const frame = screen.getByTestId('mock-app-frame')
  act(() => { frame.setAttribute('data-sidebar-collapsed', 'true') })
  await waitFor(() => {
    expect(screen.getByTestId('update-anchor').getAttribute('data-placement')).toBe('floating')
  })
  expect(footArea.querySelector('.tpcowork-update-sidebar-slot')).toBeNull()
  expect(screen.getByTestId('update-anchor').parentElement).toBe(document.body)
  expect(screen.getByTestId('update-card').getAttribute('data-placement')).toBe('floating')

  // Minimized pill while collapsed also stays floating at bottom-left with chevron icon.
  fireEvent.click(screen.getByTestId('update-minimize'))
  const floatingPill = screen.getByTestId('update-pill')
  expect(floatingPill.getAttribute('data-placement')).toBe('floating')
  expect(floatingPill.querySelector('.tpcowork-update-pill-chevron')).toBeTruthy()
  expect(screen.getByTestId('update-anchor').parentElement).toBe(document.body)

  // Re-expanding the sidebar smoothly re-docks the pill right above the account footer.
  act(() => { frame.removeAttribute('data-sidebar-collapsed') })
  await waitFor(() => {
    expect(screen.getByTestId('update-anchor').getAttribute('data-placement')).toBe('sidebar')
  })
  const redockedSlot = footArea.querySelector('.tpcowork-update-sidebar-slot')
  expect(redockedSlot).toBeTruthy()
  expect(redockedSlot!.nextSibling).toBe(settingsArea)
  expect(redockedSlot!.contains(screen.getByTestId('update-pill'))).toBe(true)

  // Every floating phase stays docked inside the expanded sidebar; signing out cleans up the slot completely.
  fireEvent.click(screen.getByTestId('update-pill'))
  for (const patch of [
    { phase: 'available', pendingForceOnNextOpen: true, dismissedVersion: null },
    { phase: 'downloading', pendingForceOnNextOpen: false, percent: 36 },
    { phase: 'verifying', percent: 100 },
    { phase: 'ready', percent: 100 },
    { phase: 'error', error: 'network' },
  ]) {
    fixture.pushHostState(patch)
    await waitFor(() => {
      expect(screen.getByTestId('update-anchor').getAttribute('data-placement')).toBe('sidebar')
    })
  }

  fixture.setSignedIn(false)
  await waitFor(() => expect(screen.queryByTestId('update-anchor')).toBeNull())
  expect(footArea.querySelector('.tpcowork-update-sidebar-slot')).toBeNull()
})

it('falls back to floating bottom-left when sidebar is absent, fading, or narrowed below dock threshold, and docks inside Settings sidebar when open', async () => {
  // 1. Absent sidebar DOM -> floating bottom-left.
  const standalone = createFixture({
    initialState: { phase: 'available', release: sampleRelease, totalBytes: sampleRelease.fileSize },
  })
  const standaloneAnchor = await screen.findByTestId('update-anchor')
  expect(standaloneAnchor.getAttribute('data-placement')).toBe('floating')
  expect(standaloneAnchor.parentElement).toBe(document.body)
  standalone.view.unmount()
  cleanup()

  // 2. Sidebar fading/narrowing -> floating fallback, and Settings dialog open -> docks above Settings footer.
  createFixture({
    withSidebar: true,
    sidebarPaddingInline: 0,
    initialState: { phase: 'ready', release: sampleRelease, percent: 100, totalBytes: sampleRelease.fileSize },
  })
  const sidebarRoot = screen.getByTestId('mock-sidebar-root')
  const footArea = screen.getByTestId('mock-foot-area')
  await waitFor(() => expect(screen.getByTestId('update-anchor').getAttribute('data-placement')).toBe('sidebar'))
  const zeroPadSlot = footArea.querySelector('.tpcowork-update-sidebar-slot') as HTMLElement
  expect(zeroPadSlot.style.marginLeft).toBe('10px')
  expect(zeroPadSlot.style.marginRight).toBe('10px')

  // Narrowing below 180px triggers floating bottom-left fallback.
  act(() => {
    sidebarRoot.style.width = '56px'
    window.dispatchEvent(new Event('resize'))
  })
  await waitFor(() => expect(screen.getByTestId('update-anchor').getAttribute('data-placement')).toBe('floating'))

  // Restoring width re-docks inside workspace sidebar.
  act(() => {
    sidebarRoot.style.width = '256px'
    window.dispatchEvent(new Event('resize'))
  })
  await waitFor(() => expect(screen.getByTestId('update-anchor').getAttribute('data-placement')).toBe('sidebar'))

  // Opening full-window Settings dialog moves the update card above the Settings account footer.
  const settingsDialog = document.createElement('div')
  settingsDialog.setAttribute('role', 'dialog')
  settingsDialog.setAttribute('data-shortcut-modal', 'settings')
  const settingsNav = document.createElement('nav')
  settingsNav.className = upstreamClasses.settings.nav
  settingsNav.style.paddingLeft = '8px'
  settingsNav.style.paddingRight = '8px'
  const settingsFooter = document.createElement('div')
  settingsFooter.className = 'tpcowork-settings-footer'
  settingsNav.appendChild(settingsFooter)
  settingsDialog.appendChild(settingsNav)

  act(() => { document.body.appendChild(settingsDialog) })
  await waitFor(() => {
    const settingsSlot = settingsNav.querySelector('.tpcowork-update-sidebar-slot') as HTMLElement | null
    expect(settingsSlot).toBeTruthy()
    expect(settingsSlot!.dataset.tpcoworkUpdateSlot).toBe('settings-sidebar')
    expect(settingsSlot!.nextSibling).toBe(settingsFooter)
    expect(settingsSlot!.style.marginLeft).toBe('2px')
    expect(settingsSlot!.style.marginRight).toBe('2px')
    expect(settingsSlot!.contains(screen.getByTestId('update-card'))).toBe(true)
  })

  // Closing Settings returns the update card cleanly to the main workspace sidebar.
  act(() => { settingsDialog.remove() })
  await waitFor(() => {
    const restoredSlot = footArea.querySelector('.tpcowork-update-sidebar-slot')
    expect(restoredSlot).toBeTruthy()
    expect(restoredSlot!.contains(screen.getByTestId('update-card'))).toBe(true)
  })
})

it('renders centered non-dismissible update modal with friendly copy, inert background, inline release notes, and zero cancel/later/minimize actions', async () => {
  const formalRelease = { ...sampleRelease, isGray: false }
  const fixture = createFixture({
    withWorkbench: true,
    initialState: {
      phase: 'downloading',
      currentVersion: '0.1.0-rc.80',
      platform: 'windows',
      release: formalRelease,
      percent: 36,
      downloadedBytes: 54_864_000,
      totalBytes: formalRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
  })

  const modal = await screen.findByTestId('force-update-modal')
  expect(modal.getAttribute('data-phase')).toBe('downloading')
  expect(within(modal).getByText('正在更新 TP Cowork')).toBeTruthy()
  expect(within(modal).getByTestId('force-update-summary').textContent).toBe(
    '正在为你准备新版本，完成后会自动继续，请稍候。',
  )
  expect(within(modal).getByTestId('force-update-progress-text').textContent).toBe('正在下载... 36%')
  // No harsh/technical wording, version diff pills, or behind counts.
  expect(modal.textContent).not.toMatch(/强制|落后|→|校验|完整性|145\.3 MB/)

  // No bottom-right card, no pill, no minimize/later/cancel/close buttons.
  expect(screen.queryByTestId('update-card')).toBeNull()
  expect(screen.queryByTestId('update-pill')).toBeNull()
  expect(screen.queryByTestId('update-minimize')).toBeNull()
  expect(screen.queryByTestId('update-later')).toBeNull()
  expect(screen.queryByTestId('update-cancel')).toBeNull()
  expect(screen.queryByTestId('update-close')).toBeNull()

  // Background workbench container is locked via acquireOverlayInert and aria-hidden.
  expect(fixture.view.container.hasAttribute('inert')).toBe(true)
  expect(fixture.view.container.getAttribute('aria-hidden')).toBe('true')

  // Clicking mask and pressing Escape do not dismiss the lock screen.
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(document.querySelector('[data-dsh-modal-part="mask"]')!)
  expect(screen.getByTestId('force-update-modal')).toBeTruthy()

  // Release notes expand inline inside the lock overlay without clutter.
  expect(screen.queryByTestId('force-update-notes-body')).toBeNull()
  expect(within(modal).getByTestId('force-update-notes-toggle').textContent).toBe('查看本次更新内容')
  fireEvent.click(within(modal).getByTestId('force-update-notes-toggle'))
  const notesBody = within(modal).getByTestId('force-update-notes-body')
  expect(notesBody.textContent).toContain('新增在线更新卡片与断点续传下载')

  // Verifying phase uses gentle preparing copy without cancel.
  fixture.pushHostState({ phase: 'verifying', percent: 100 })
  await waitFor(() => expect(screen.getByTestId('force-update-progress-text').textContent).toBe('正在准备安装…'))
  expect(screen.queryByTestId('update-cancel')).toBeNull()

  // Empty release notes hides the disclosure completely.
  fixture.pushHostState({ release: { ...formalRelease, releaseNotes: '   ' } })
  await waitFor(() => expect(screen.queryByTestId('force-update-notes-toggle')).toBeNull())

  // Signing out hides the overlay and restores background inertness cleanly.
  fixture.setSignedIn(false)
  expect(screen.queryByTestId('force-update-modal')).toBeNull()
  expect(fixture.view.container.hasAttribute('inert')).toBe(false)
  expect(fixture.view.container.getAttribute('aria-hidden')).toBeNull()
})

it('runs 3-second Windows auto-restart countdown in ready state and supports immediate restart click', async () => {
  vi.useFakeTimers()
  const formalRelease = { ...sampleRelease, isGray: false }
  const fixture = createFixture({
    initialState: {
      phase: 'ready',
      currentVersion: '0.1.0-rc.80',
      platform: 'windows',
      release: formalRelease,
      percent: 100,
      downloadedBytes: formalRelease.fileSize,
      totalBytes: formalRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
  })

  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(screen.getByText('更新已就绪')).toBeTruthy()
  expect(screen.getByTestId('force-update-summary').textContent).toBe('新版本已准备好，即将为你打开安装程序。')
  expect(screen.getByTestId('force-update-countdown').textContent).toBe('3 秒后将自动打开安装程序…')
  expect(screen.getByTestId('force-update-restart').textContent).toBe('立即打开安装程序')
  expect(fixture.installUpdate).not.toHaveBeenCalled()

  await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
  expect(screen.getByTestId('force-update-countdown').textContent).toBe('2 秒后将自动打开安装程序…')
  expect(fixture.installUpdate).not.toHaveBeenCalled()

  await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
  expect(screen.getByTestId('force-update-countdown').textContent).toBe('1 秒后将自动打开安装程序…')
  expect(fixture.installUpdate).not.toHaveBeenCalled()

  await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
  expect(fixture.installUpdate).toHaveBeenCalledExactlyOnceWith('0.1.0-rc.85')
  expect(screen.getByTestId('force-update-installing')).toBeTruthy()
  expect(screen.getByTestId('force-update-installing').textContent).toContain('正在打开安装程序…')
})

it('shows gentle revealed fallback copy without filenames and retry-open button on Windows normal card and force modal', async () => {
  const normalFixture = createFixture({
    initialState: {
      phase: 'ready',
      currentVersion: '0.1.0-rc.84',
      platform: 'windows',
      release: sampleRelease,
      percent: 100,
      downloadedBytes: sampleRelease.fileSize,
      totalBytes: sampleRelease.fileSize,
    },
    installResult: {
      ok: true,
      mode: 'revealed',
      installerPath: 'C:\\Users\\alice\\.dsh\\pending-updates\\rel-85-tpcowork-0.1.0-rc.85-win-x64.exe',
    },
  })

  const restartBtn = await screen.findByTestId('update-restart')
  await act(async () => { fireEvent.click(restartBtn) })
  const revealedCard = await waitFor(() => {
    const card = screen.getByTestId('update-card')
    expect(card.getAttribute('data-phase')).toBe('revealed')
    return card
  })
  expect(revealedCard.textContent).toContain('安装包已准备好，请在打开的文件夹中双击安装，完成后重新打开 TP Cowork 即可。')
  expect(revealedCard.textContent).not.toMatch(/rel-85|\.exe|powershell|cmd/i)
  expect(within(revealedCard).getByTestId('update-reveal-again').textContent).toBe('打开安装包')
  await act(async () => { fireEvent.click(within(revealedCard).getByTestId('update-reveal-again')) })
  expect(normalFixture.installUpdate).toHaveBeenCalledTimes(2)
  cleanup()

  const formalRelease = { ...sampleRelease, isGray: false }
  const forceFixture = createFixture({
    initialState: {
      phase: 'ready',
      currentVersion: '0.1.0-rc.80',
      platform: 'windows',
      release: formalRelease,
      percent: 100,
      downloadedBytes: formalRelease.fileSize,
      totalBytes: formalRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
    installResult: {
      ok: true,
      mode: 'revealed',
      installerPath: 'C:\\Users\\alice\\.dsh\\pending-updates\\rel-85-tpcowork-0.1.0-rc.85-win-x64.exe',
    },
  })
  const forceRestartBtn = await screen.findByTestId('force-update-restart')
  await act(async () => { fireEvent.click(forceRestartBtn) })
  const modal = await screen.findByTestId('force-update-modal')
  await waitFor(() => expect(modal.getAttribute('data-phase')).toBe('revealed'))
  expect(within(modal).getByTestId('force-update-summary').textContent).toBe(
    '安装包已准备好，请在打开的文件夹中双击安装，完成后重新打开 TP Cowork 即可。',
  )
  expect(modal.textContent).not.toMatch(/rel-85|\.exe|powershell|cmd/i)
  expect(within(modal).getByTestId('force-update-reinstall').textContent).toBe('打开安装包')
  await act(async () => { fireEvent.click(within(modal).getByTestId('force-update-reinstall')) })
  expect(forceFixture.installUpdate).toHaveBeenCalledTimes(2)
  cleanup()

  createFixture({
    initialState: {
      phase: 'ready',
      currentVersion: '0.1.0-rc.80',
      platform: 'windows',
      release: formalRelease,
      percent: 100,
      downloadedBytes: formalRelease.fileSize,
      totalBytes: formalRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
    installResult: { ok: false, error: 'launch-failed' },
  })
  const errRestartBtn = await screen.findByTestId('force-update-restart')
  await act(async () => { fireEvent.click(errRestartBtn) })
  const errModal = await screen.findByTestId('force-update-modal')
  await waitFor(() => expect(errModal.getAttribute('data-phase')).toBe('error'))
  expect(within(errModal).getByTestId('force-update-summary').textContent).toBe('启动安装程序失败，请重试')
  expect(errModal.textContent).not.toMatch(/网络|rel-85|\.exe/)
})

it('allows immediate Windows force-update restart click before countdown reaches zero without double-invoking installUpdate', async () => {
  vi.useFakeTimers()
  const formalRelease = { ...sampleRelease, isGray: false }
  const fixture = createFixture({
    initialState: {
      phase: 'ready',
      currentVersion: '0.1.0-rc.80',
      platform: 'windows',
      release: formalRelease,
      percent: 100,
      downloadedBytes: formalRelease.fileSize,
      totalBytes: formalRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
  })

  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  await act(async () => { fireEvent.click(screen.getByTestId('force-update-restart')) })
  expect(fixture.installUpdate).toHaveBeenCalledExactlyOnceWith('0.1.0-rc.85')

  await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  expect(fixture.installUpdate).toHaveBeenCalledTimes(1)
})

it('auto-launches Kylin Linux installUpdate once on ready and stays locked on revealed fallback with one clean installer button and zero technical filenames', async () => {
  const linuxRelease = {
    ...sampleRelease,
    platform: 'linux',
    fileName: 'tpcowork-linux-0.1.0-rc.85-x64.deb',
    isGray: false,
  }
  const fixture = createFixture({
    initialState: {
      phase: 'ready',
      currentVersion: '0.1.0-rc.80',
      platform: 'linux',
      release: linuxRelease,
      percent: 100,
      downloadedBytes: linuxRelease.fileSize,
      totalBytes: linuxRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
    installResult: {
      ok: true,
      mode: 'revealed',
      installerPath: '/home/kylin/.dsh/pending-updates/rel-85-tpcowork-linux-0.1.0-rc.85-x64.deb',
    },
  })

  await waitFor(() => expect(fixture.installUpdate).toHaveBeenCalledExactlyOnceWith('0.1.0-rc.85'))
  const modal = await screen.findByTestId('force-update-modal')
  expect(modal.getAttribute('data-phase')).toBe('linux-fallback')
  expect(within(modal).getByText('完成最后一步安装')).toBeTruthy()
  expect(within(modal).getByTestId('force-update-summary').textContent).toBe(
    '新版本已准备好，点击下方按钮打开安装程序，完成安装后重新打开 TP Cowork 即可。',
  )
  // Zero technical filenames, shell commands, or duplicate folder buttons.
  expect(screen.queryByTestId('force-update-file-name')).toBeNull()
  expect(screen.queryByTestId('force-update-open-folder')).toBeNull()
  expect(modal.textContent).not.toMatch(/sudo dpkg|rel-85|\.deb/)
  expect(within(modal).getByTestId('force-update-reinstall').textContent).toBe('打开安装包')
  expect(modal.querySelectorAll('.tpcowork-force-update-actions button')).toHaveLength(1)
  expect(screen.queryByTestId('update-close')).toBeNull()
  expect(screen.queryByTestId('update-later')).toBeNull()

  // Clicking "打开安装包" re-invokes installUpdate without unlocking.
  await act(async () => { fireEvent.click(within(modal).getByTestId('force-update-reinstall')) })
  expect(fixture.installUpdate).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('force-update-modal')).toBeTruthy()
})

it('keeps Kylin Linux locked with a single installer button and zero technical filenames when elevated install fails or is cancelled', async () => {
  const linuxRelease = {
    ...sampleRelease,
    platform: 'linux',
    fileName: 'tpcowork-linux-0.1.0-rc.85-x64.deb',
    isGray: false,
  }
  const fixture = createFixture({
    initialState: {
      phase: 'ready',
      currentVersion: '0.1.0-rc.80',
      platform: 'linux',
      release: linuxRelease,
      percent: 100,
      downloadedBytes: linuxRelease.fileSize,
      totalBytes: linuxRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
    installResult: { ok: false, error: 'launch-failed' },
  })

  await waitFor(() => expect(fixture.installUpdate).toHaveBeenCalledExactlyOnceWith('0.1.0-rc.85'))
  const modal = await screen.findByTestId('force-update-modal')
  expect(modal.getAttribute('data-phase')).toBe('linux-fallback')
  expect(within(modal).getByText('完成最后一步安装')).toBeTruthy()
  expect(screen.queryByTestId('force-update-file-name')).toBeNull()
  expect(screen.queryByTestId('force-update-open-folder')).toBeNull()
  expect(modal.textContent).not.toMatch(/sudo dpkg|rel-85|\.deb/)
  expect(within(modal).getByTestId('force-update-reinstall').textContent).toBe('打开安装包')
  expect(modal.querySelectorAll('.tpcowork-force-update-actions button')).toHaveLength(1)
})

it('stays locked on download error with calm copy, light progress hint, retry button, and no skip/close button', async () => {
  const formalRelease = { ...sampleRelease, isGray: false }
  const fixture = createFixture({
    initialState: {
      phase: 'error',
      currentVersion: '0.1.0-rc.80',
      platform: 'windows',
      release: formalRelease,
      percent: 36,
      downloadedBytes: 54_864_000,
      totalBytes: formalRelease.fileSize,
      error: 'network',
      forceUpdate: true,
      versionsBehind: 4,
    },
  })

  const modal = await screen.findByTestId('force-update-modal')
  expect(modal.getAttribute('data-phase')).toBe('error')
  expect(within(modal).getByText('更新暂时中断')).toBeTruthy()
  expect(within(modal).getByTestId('force-update-summary').textContent).toBe(
    '网络不太稳定，已为你保留当前进度，点击重试即可继续。',
  )
  expect(within(modal).getByTestId('force-update-saved-progress').textContent).toBe('已下载 36%')
  expect(within(modal).getByTestId('force-update-retry').textContent).toBe('重试')
  expect(modal.textContent).not.toMatch(/强制|落后|→/)
  expect(screen.queryByTestId('update-close')).toBeNull()
  expect(screen.queryByTestId('update-later')).toBeNull()

  await act(async () => { fireEvent.click(within(modal).getByTestId('force-update-retry')) })
  expect(fixture.rpc.startUpdateDownload).toHaveBeenCalledOnce()
})

it('defers engaging force-update lock modal while an AI conversation task is running and locks immediately once the task ends', async () => {
  let running = true
  const taskListeners = new Set<() => void>()
  const formalRelease = { ...sampleRelease, isGray: false }
  const fixture = createFixture({
    withWorkbench: true,
    hasRunningTask: () => running,
    subscribeRunningTask: listener => {
      taskListeners.add(listener)
      return () => { taskListeners.delete(listener) }
    },
    initialState: {
      phase: 'ready',
      currentVersion: '0.1.0-rc.80',
      platform: 'linux',
      release: formalRelease,
      percent: 100,
      downloadedBytes: formalRelease.fileSize,
      totalBytes: formalRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
  })

  // Wait a microtask tick to ensure initial host state applied, yet lock stays deferred while task runs.
  await act(async () => { await Promise.resolve() })
  expect(screen.queryByTestId('force-update-modal')).toBeNull()
  expect(screen.queryByTestId('update-card')).toBeNull()
  expect(fixture.view.container.hasAttribute('inert')).toBe(false)
  expect(fixture.installUpdate).not.toHaveBeenCalled()

  // The moment the conversation task finishes, the force-update lock engages and triggers install.
  act(() => {
    running = false
    for (const listener of taskListeners) listener()
  })
  await waitFor(() => expect(screen.getByTestId('force-update-modal')).toBeTruthy())
  expect(fixture.view.container.hasAttribute('inert')).toBe(true)
  await waitFor(() => expect(fixture.installUpdate).toHaveBeenCalledExactlyOnceWith('0.1.0-rc.85'))
})

it('does not trigger checkForUpdates on focus, online, or visibilitychange events', async () => {
  const fixture = createFixture({
    initialState: {
      phase: 'idle',
      release: null,
    },
  })
  await act(async () => { await Promise.resolve() })
  fixture.rpc.checkForUpdates.mockClear()

  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('online'))
  document.dispatchEvent(new Event('visibilitychange'))
  await act(async () => { await Promise.resolve() })
  expect(fixture.rpc.checkForUpdates).not.toHaveBeenCalled()
})

it('renders gentle pending-force warning card, force-expands dismissed updates, gates acknowledge on visible window, and deduplicates per currentVersion', async () => {
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  let visState: DocumentVisibilityState = 'hidden'
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visState,
  })
  try {
    const formalRelease = { ...sampleRelease, isGray: false }
    const fixture = createFixture({
      initialState: {
        phase: 'available',
        currentVersion: '0.1.0-rc.80',
        release: formalRelease,
        totalBytes: formalRelease.fileSize,
        forceUpdate: false,
        pendingForceOnNextOpen: false,
      },
    })

    const initialCard = await screen.findByTestId('update-card')
    expect(initialCard.getAttribute('data-phase')).toBe('available')

    // User clicks "稍后再说" on normal update -> minimized to pill.
    await act(async () => { fireEvent.click(within(initialCard).getByTestId('update-later')) })
    expect(screen.getByTestId('update-pill')).toBeTruthy()
    expect(fixture.rpc.acknowledgeForceUpdateWarning).not.toHaveBeenCalled()

    // Host flips pendingForceOnNextOpen false -> true while window is hidden:
    // card MUST force-expand immediately, yet MUST NOT acknowledge until window is visible.
    fixture.pushHostState({ pendingForceOnNextOpen: true, dismissedVersion: null })
    const warningCard = await screen.findByTestId('update-card')
    expect(warningCard.getAttribute('data-phase')).toBe('pending-force')
    expect(warningCard.querySelector('.tpcowork-update-dot')?.getAttribute('data-phase')).toBe('pending-force')
    expect(within(warningCard).getByText('即将自动更新')).toBeTruthy()
    expect(within(warningCard).getByText(/TP Cowork 有重要更新，为保证正常使用，下次打开时将自动为您更新。/)).toBeTruthy()
    expect(within(warningCard).getByTestId('update-release-notes')).toBeTruthy()
    expect(within(warningCard).getByTestId('update-now').textContent).toBe('立即更新')
    expect(within(warningCard).getByTestId('update-later').textContent).toBe('知道了')
    expect(warningCard.textContent).not.toMatch(/强制|版本过旧|落后 \d+ 个版本|需更新后继续使用|\.exe|\.deb/)
    expect(fixture.rpc.acknowledgeForceUpdateWarning).not.toHaveBeenCalled()

    // Window becomes visible -> visibilitychange fires -> acknowledges immediately and only once.
    act(() => {
      visState = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(fixture.rpc.acknowledgeForceUpdateWarning).toHaveBeenCalledTimes(1))
    expect(fixture.rpc.acknowledgeForceUpdateWarning).toHaveBeenCalledWith({ currentVersion: '0.1.0-rc.80' })

    // Repeated visibility flips and target version bumps keep currentVersion deduplicated.
    act(() => {
      visState = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      visState = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
    })
    fixture.pushHostState({ release: { ...formalRelease, version: '0.1.0-rc.86' } })
    await act(async () => { await Promise.resolve() })
    expect(fixture.rpc.acknowledgeForceUpdateWarning).toHaveBeenCalledTimes(1)

    // Clicking "知道了" minimizes into "即将自动更新" pill with data-phase="pending-force".
    await act(async () => { fireEvent.click(within(screen.getByTestId('update-card')).getByTestId('update-later')) })
    const pill = screen.getByTestId('update-pill')
    expect(pill.getAttribute('data-phase')).toBe('pending-force')
    expect(pill.textContent).toBe('即将自动更新')

    // Re-expand and click "立即更新" -> transitions to downloading.
    fireEvent.click(pill)
    await act(async () => { fireEvent.click(within(screen.getByTestId('update-card')).getByTestId('update-now')) })
    expect(fixture.rpc.startUpdateDownload).toHaveBeenCalledOnce()
    expect(screen.getByTestId('update-card').getAttribute('data-phase')).toBe('downloading')
  } finally {
    if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
    else Reflect.deleteProperty(document, 'visibilityState')
  }
})

it('renders gentle English copy for pending-force warning card and pill', async () => {
  const formalRelease = { ...sampleRelease, isGray: false }
  createFixture({
    locale: en,
    initialState: {
      phase: 'available',
      currentVersion: '0.1.0-rc.80',
      release: formalRelease,
      totalBytes: formalRelease.fileSize,
      forceUpdate: false,
      pendingForceOnNextOpen: true,
    },
  })
  const card = await screen.findByTestId('update-card')
  expect(card.getAttribute('data-phase')).toBe('pending-force')
  expect(within(card).getByText('Automatic update upcoming')).toBeTruthy()
  expect(within(card).getByText(/An important TP Cowork update is ready/)).toBeTruthy()
  expect(within(card).getByTestId('update-now').textContent).toBe('Update now')
  expect(within(card).getByTestId('update-later').textContent).toBe('Got it')
  await act(async () => { fireEvent.click(within(card).getByTestId('update-later')) })
  expect(screen.getByTestId('update-pill').textContent).toBe('Update upcoming')
})

it('renders natural English copy across update modal states', async () => {
  const formalRelease = { ...sampleRelease, isGray: false }
  createFixture({
    locale: en,
    initialState: {
      phase: 'downloading',
      currentVersion: '0.1.0-rc.80',
      platform: 'windows',
      release: formalRelease,
      percent: 36,
      downloadedBytes: 54_864_000,
      totalBytes: formalRelease.fileSize,
      forceUpdate: true,
      versionsBehind: 4,
    },
  })
  const modal = await screen.findByTestId('force-update-modal')
  expect(within(modal).getByText('Updating TP Cowork')).toBeTruthy()
  expect(within(modal).getByTestId('force-update-summary').textContent).toBe(
    'Getting the latest version ready for you. This will only take a moment.',
  )
  expect(within(modal).getByTestId('force-update-progress-text').textContent).toBe('Downloading... 36%')
  expect(within(modal).getByTestId('force-update-notes-toggle').textContent).toBe("What's new")
  expect(modal.textContent).not.toMatch(/behind|force|required|→/i)
})
