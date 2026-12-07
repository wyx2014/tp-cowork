import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import zh from '../locale/zh.json'
import en from '../locale/en.json'
import { createDesktopUpdateToast } from '../src/update-toast.js'

const primitives = {
  Button: ({ children, onClick, disabled }: { children?: React.ReactNode; onClick?: () => void; disabled?: boolean }) =>
    React.createElement('button', { type: 'button', onClick, disabled }, children),
}

function translator(messages: Record<string, string>) {
  return (key: string, params?: Record<string, string>) =>
    (messages[key] ?? key).replace(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name] ?? ''))
}

afterEach(() => {
  cleanup()
  delete (globalThis as Record<string, unknown>).dshDesktop
})

describe('DesktopUpdateToast', () => {
  it('stays hidden in non-desktop environments', () => {
    const Toast = createDesktopUpdateToast(React, primitives)
    const { container } = render(React.createElement(Toast, { t: translator(zh.ui) }))
    expect(container.firstChild).toBeNull()
  })

  it('shows progress across downloading, verifying, ready, and installing states', async () => {
    let listener: ((state: { phase: string; version?: string; percent?: number; failure?: string }) => void) | undefined
    const unsubscribe = vi.fn()
    const open = vi.fn(async () => {})
    const bridge = {
      status: vi.fn(async () => ({ phase: 'available', version: '0.2.4' })),
      subscribe: vi.fn((cb: (state: { phase: string; version?: string; percent?: number; failure?: string }) => void) => {
        listener = cb
        return unsubscribe
      }),
      open,
    }

    const Toast = createDesktopUpdateToast(React, primitives, { resolveBridge: () => bridge })
    const { unmount } = render(React.createElement(Toast, { t: translator(zh.ui) }))

    await waitFor(() => {
      expect(screen.getByText('发现新版本 v0.2.4')).toBeTruthy()
    })

    // Dismissing hides 0.2.4 for the current session.
    fireEvent.click(screen.getByText('稍后提醒'))
    expect(screen.queryByText('发现新版本 v0.2.4')).toBeNull()

    // Re-emitting the same available version stays hidden.
    await act(async () => { listener?.({ phase: 'available', version: '0.2.4' }) })
    expect(screen.queryByText('发现新版本 v0.2.4')).toBeNull()

    // A newer version re-opens the toast.
    await act(async () => { listener?.({ phase: 'available', version: '0.2.5' }) })
    expect(screen.getByText('发现新版本 v0.2.5')).toBeTruthy()

    // Clicking "立即更新" triggers bridge.open() and hides available prompt.
    fireEvent.click(screen.getByText('立即更新'))
    expect(open).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('发现新版本 v0.2.5')).toBeNull()

    // Downloading shows live percentage and progressbar.
    await act(async () => { listener?.({ phase: 'downloading', version: '0.2.5', percent: 42 }) })
    expect(screen.getByText('正在下载 v0.2.5')).toBeTruthy()
    expect(screen.getByText('42%')).toBeTruthy()
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42')

    // Hiding during download suppresses downloading state, then ready re-opens the toast.
    fireEvent.click(screen.getByText('后台下载'))
    expect(screen.queryByText('正在下载 v0.2.5')).toBeNull()

    await act(async () => { listener?.({ phase: 'downloading', version: '0.2.5', percent: 80 }) })
    expect(screen.queryByText('正在下载 v0.2.5')).toBeNull()

    await act(async () => { listener?.({ phase: 'verifying', version: '0.2.5' }) })
    expect(screen.getByText('正在校验 v0.2.5')).toBeTruthy()

    // Transitioning to ready prompts restart.
    await act(async () => { listener?.({ phase: 'ready', version: '0.2.5' }) })
    expect(screen.getByText('新版本 v0.2.5 已就绪')).toBeTruthy()
    expect(screen.getByText('重启更新')).toBeTruthy()

    // Clicking restart transitions to installing state.
    fireEvent.click(screen.getByText('重启更新'))
    expect(open).toHaveBeenCalledTimes(2)
    await act(async () => { listener?.({ phase: 'installing', version: '0.2.5' }) })
    expect(screen.getByText('正在准备安装 v0.2.5')).toBeTruthy()

    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('shows retry action on download or install failure and ignores check-only errors', async () => {
    let listener: ((state: { phase: string; version?: string; failure?: string }) => void) | undefined
    const open = vi.fn(async () => {})
    const bridge = {
      status: vi.fn(async () => ({ phase: 'idle' })),
      subscribe: vi.fn((cb: (state: { phase: string; version?: string; failure?: string }) => void) => {
        listener = cb
        return () => {}
      }),
      open,
    }

    const Toast = createDesktopUpdateToast(React, primitives, { resolveBridge: () => bridge })
    render(React.createElement(Toast, { t: translator(zh.ui) }))

    await act(async () => { listener?.({ phase: 'error', failure: 'check-network' }) })
    expect(screen.queryByText('更新失败')).toBeNull()

    await act(async () => { listener?.({ phase: 'error', version: '0.2.5', failure: 'download-network' }) })
    expect(screen.getByText('更新 v0.2.5 失败')).toBeTruthy()
    fireEvent.click(screen.getByText('重试'))
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('renders English copy correctly', async () => {
    const bridge = {
      status: vi.fn(async () => ({ phase: 'downloading', version: '0.2.5', percent: 65 })),
      subscribe: vi.fn(() => () => {}),
      open: vi.fn(async () => {}),
    }
    const Toast = createDesktopUpdateToast(React, primitives, { resolveBridge: () => bridge })
    render(React.createElement(Toast, { t: translator(en.ui) }))

    await waitFor(() => {
      expect(screen.getByText('Downloading v0.2.5')).toBeTruthy()
      expect(screen.getByText('65%')).toBeTruthy()
    })
  })
})
