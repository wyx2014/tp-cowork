import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import { createFloatingToast } from '../../tpcowork-toolbox/src/ui/floating-toast.js'
import { createSettingsLauncher } from '../src/settings-launcher.js'
import { createUpdateCard } from '../src/update-card.js'
import { createUpdateController } from '../src/update-controller.js'

const zh = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/zh.json'), 'utf8')).ui as Record<string, string>
const en = JSON.parse(readFileSync(resolve(import.meta.dirname, '../locale/en.json'), 'utf8')).ui as Record<string, string>
const makeT = (messages: Record<string, string>) => (key: string, params: Record<string, string> = {}) =>
  (messages[key] ?? key).replace(/\{(\w+)\}/gu, (_m, name: string) => params[name] ?? '')

const floatingToast = createFloatingToast(React, createPortal)
const UpdateCard = createUpdateCard(React, createPortal, primitives, floatingToast)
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
afterEach(() => {
  cleanup()
  while (disposers.length > 0) disposers.pop()!()
  vi.restoreAllMocks()
})

function createFixture(options: {
  initialState?: Record<string, unknown>
  signedIn?: boolean
  hasRunningTask?: () => boolean
  installResult?: { ok: boolean; mode?: 'launched' | 'revealed'; error?: string; installerPath?: string }
  locale?: Record<string, string>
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

  const installUpdate = vi.fn(async () => options.installResult ?? { ok: true, mode: 'launched' as const })
  const desktop = { tpcoworkHub: { installUpdate } }

  const controller = createUpdateController(null, account, desktop, {
    appVersion: '0.1.0-rc.84',
    hasRunningTask: options.hasRunningTask ?? (() => false),
    remote,
    rpc,
  })
  disposers.push(() => controller.dispose())

  const t = makeT(options.locale ?? zh)
  const view = render(React.createElement(UpdateCard, { account: account.source, controller, t }))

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

  // Transition to ready and trigger Linux revealed fallback.
  fixture.pushHostState({ phase: 'ready', error: null, percent: 100 })
  await waitFor(() => expect(screen.getByTestId('update-restart')).toBeTruthy())
  await act(async () => { fireEvent.click(screen.getByTestId('update-restart')) })
  await waitFor(() => expect(screen.getByTestId('update-card').getAttribute('data-phase')).toBe('revealed'))
  expect(screen.getByTestId('update-revealed-file').textContent).toContain('sudo dpkg -i "rel-85-tpcowork-linux-0.1.0-rc.85.deb"')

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

it('anchors the update card and minimized pill to the bottom-right corner across desktop and narrow viewports', () => {
  const styles = readFileSync(resolve(import.meta.dirname, '../styles.css'), 'utf8')
  const anchorMatch = styles.match(/body\[data-tpcowork-ui\] \.tpcowork-update-anchor \{([\s\S]*?)\}/u)
  expect(anchorMatch).toBeTruthy()
  const anchorRule = anchorMatch![1]
  expect(anchorRule).toContain('left: auto;')
  expect(anchorRule).toContain('right: 20px;')
  expect(anchorRule).toContain('bottom: 20px;')
  expect(anchorRule).toContain('display: flex;')
  expect(anchorRule).toContain('flex-direction: column;')
  expect(anchorRule).toContain('align-items: flex-end;')

  const mobileMatch = styles.match(/@media \(max-width: 520px\) \{\s*body\[data-tpcowork-ui\] \.tpcowork-update-anchor \{([\s\S]*?)\n\}/u)
  expect(mobileMatch).toBeTruthy()
  expect(mobileMatch![1]).toContain('right: 12px;')
  expect(mobileMatch![1]).toContain('bottom: 16px;')
  expect(mobileMatch![1]).toContain('align-items: flex-end;')
  expect(mobileMatch![1]).toContain('width: 100%;')
})
