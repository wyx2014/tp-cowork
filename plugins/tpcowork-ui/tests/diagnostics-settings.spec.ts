import React from 'react'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { installDiagnosticsSettings, installRendererDiagnostics } from '../src/diagnostics-settings.js'
import zh from '../locale/zh.json' with { type: 'json' }

afterEach(cleanup)
const t = (key: string) => (zh as { ui: Record<string, string> }).ui[key] ?? key

function mount(bridge: unknown, active = 'zh-CN') {
  const registered: { options: Record<string, unknown>; component: (props: { t: typeof t }) => React.ReactNode }[] = []
  const ctx = {
    locale: { getSnapshot: () => ({ active }) },
    slots: {
      inject: (_name: string, register: () => unknown) => register(),
      register: (options: Record<string, unknown>, component: (props: { t: typeof t }) => React.ReactNode) => { registered.push({ options, component }) },
    },
  }
  installDiagnosticsSettings(ctx, React, primitives, 42, bridge)
  return registered
}

it('adds no row outside the desktop shell', () => {
  expect(mount(undefined)).toEqual([])
  expect(mount({})).toEqual([])
})

it('asks the desktop to export in the interface language via browserAutomation and shows progress while it runs', async () => {
  let finish!: () => void
  const request = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  const [row] = mount({ request })
  expect(row!.options).toMatchObject({ name: 'settings.general.item', id: 'tpcowork-diagnostics', order: 42 })
  render(React.createElement(row!.component, { t }))
  expect(screen.getByText('诊断信息')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '导出…' }))
  expect(request).toHaveBeenCalledWith('diagnostics', { action: 'export', locale: 'zh' })
  expect((screen.getByRole('button', { name: '正在导出…' }) as HTMLButtonElement).disabled).toBe(true)
  finish()
  await waitFor(() => expect(screen.getByRole('button', { name: '导出…' })).toBeTruthy())
})

it('reports failed status and bridge exceptions through logRendererEvent over browserAutomation', async () => {
  const failedRequest = vi.fn(async (_op: string, payload: { action: string }) => {
    if (payload.action === 'export') return { status: 'failed', message: 'disk full' }
    return { accepted: true }
  })
  const [failedRow] = mount({ request: failedRequest }, 'zh-CN')
  const view = render(React.createElement(failedRow!.component, { t }))
  fireEvent.click(screen.getByRole('button', { name: '导出…' }))
  await waitFor(() => expect(screen.getByText(/诊断日志导出失败/u)).toBeTruthy())
  expect(failedRequest).toHaveBeenCalledWith('diagnostics', {
    action: 'logRendererEvent',
    entry: expect.objectContaining({
      level: 'warn',
      module: 'ui',
      event: 'ui.diagnostics.settings_export_failed',
    }),
  })
  view.unmount()

  const throwingRequest = vi.fn(async (_op: string, payload: { action: string }) => {
    if (payload.action === 'export') throw new Error('Unknown operation')
    return { accepted: true }
  })
  const [throwRow] = mount({ request: throwingRequest }, 'en')
  render(React.createElement(throwRow!.component, { t }))
  fireEvent.click(screen.getByRole('button', { name: '导出…' }))
  await waitFor(() => expect(screen.getByText(/当前桌面版本不支持导出诊断信息/u)).toBeTruthy())
  expect(throwingRequest).toHaveBeenCalledWith('diagnostics', {
    action: 'logRendererEvent',
    entry: expect.objectContaining({
      level: 'warn',
      module: 'ui',
      event: 'ui.diagnostics.settings_export_failed',
    }),
  })
})

it('installRendererDiagnostics captures window error and unhandledrejection via browserAutomation and detaches on dispose', async () => {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const targetWindow = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.get(type)?.delete(fn)
    },
  }
  const cleanups: Array<() => void> = []
  const ctx = {
    effect: (fn: () => () => void) => { cleanups.push(fn()) },
  }
  const request = vi.fn(async () => ({ accepted: true }))
  installRendererDiagnostics(ctx, { request }, targetWindow)

  expect(listeners.get('error')?.size).toBe(1)
  expect(listeners.get('unhandledrejection')?.size).toBe(1)

  for (const fn of listeners.get('error') ?? []) {
    fn({
      message: 'Uncaught TypeError: cannot read x',
      filename: 'dsh://app/client.js',
      lineno: 18,
      colno: 4,
      error: new TypeError('cannot read x'),
    })
  }
  for (const fn of listeners.get('unhandledrejection') ?? []) {
    fn({ reason: new Error('async boom') })
  }

  expect(request).toHaveBeenCalledWith('diagnostics', {
    action: 'logRendererEvent',
    entry: expect.objectContaining({
      level: 'error',
      module: 'ui',
      event: 'renderer.error',
      msg: 'Uncaught TypeError: cannot read x',
      data: { filename: 'dsh://app/client.js', lineno: 18, colno: 4 },
      error: expect.objectContaining({ name: 'TypeError', message: 'cannot read x' }),
    }),
  })
  expect(request).toHaveBeenCalledWith('diagnostics', {
    action: 'logRendererEvent',
    entry: expect.objectContaining({
      level: 'error',
      module: 'ui',
      event: 'renderer.unhandled_rejection',
      msg: 'async boom',
      error: expect.objectContaining({ name: 'Error', message: 'async boom' }),
    }),
  })

  for (const dispose of cleanups) dispose()
  expect(listeners.get('error')?.size).toBe(0)
  expect(listeners.get('unhandledrejection')?.size).toBe(0)
})
