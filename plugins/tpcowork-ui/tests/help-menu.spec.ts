import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as React from 'react'
import { createPortal } from 'react-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as primitives from '../../../../deepseek-harness/packages/client/ui-primitives/src/index.ts'
import zh from '../locale/zh.json'
import en from '../locale/en.json'
import { createHelpMenu } from '../src/help-menu.js'

const pluginStyles = readFileSync(resolve(import.meta.dirname, '../styles.css'), 'utf8')
const productVersion = (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../package.json'), 'utf8')) as { version: string }).version

afterEach(() => {
  cleanup()
  document.body.removeAttribute('data-tpcowork-ui')
  document.getElementById('tpcowork-ui-test-styles')?.remove()
})

function translator(messages: Record<string, string>) {
  return (key: string, params?: Record<string, string>) =>
    (messages[key] ?? key).replace(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name] ?? ''))
}

it('renders the reference About TP Cowork card with dynamic product version, Apple Silicon note, copyright and OK dismissal', async () => {
  expect((zh.ui as Record<string, unknown>).aboutVersionValue).toBeUndefined()
  expect((en.ui as Record<string, unknown>).aboutVersionValue).toBeUndefined()
  const HelpMenu = createHelpMenu(React, createPortal, primitives, 'data:image/png;base64,AA==', 'frame', {
    FloatingToastStack: () => null,
    successDuration: 3500,
  }, productVersion)
  const snapshot = { status: 'signed_in', phase: 'idle', user: { id: 'u1' } }
  const account = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
  }
  const desktop = {
    deviceInfo: vi.fn(async () => 'platform=darwin; app_arch=arm64; memory_gib=32.0'),
  }
  const year = String(new Date().getFullYear())

  document.body.setAttribute('data-tpcowork-ui', '')
  const style = document.createElement('style')
  style.id = 'tpcowork-ui-test-styles'
  style.textContent = pluginStyles
  document.head.append(style)

  const view = render(React.createElement(HelpMenu, {
    t: translator(zh.ui),
    submitFeedback: vi.fn(),
    attachFeedbackIssue: vi.fn(),
    listFeedbackIssues: vi.fn(),
    account,
    desktop,
    workspace: false,
  }))

  await waitFor(() => expect(desktop.deviceInfo).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByRole('button', { name: '帮助' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '关于 TP Cowork' }))

  const dialog = await screen.findByRole('dialog', { name: '关于 TP Cowork' })
  expect(dialog.getAttribute('data-dsh-modal')).toBe('headless')
  expect(dialog.classList.contains('tpcowork-about-dialog')).toBe(true)
  expect(getComputedStyle(dialog).getPropertyValue('--dsh-modal-width').trim()).toBe('256px')
  expect(getComputedStyle(dialog).maxWidth).toBe('256px')
  expect(within(dialog).getByRole('heading', { level: 2 }).textContent).toBe(`TP Cowork版本 ${productVersion}`)
  expect(within(dialog).getByText('已针对 Apple Silicon 优化。')).toBeTruthy()
  expect(within(dialog).getByText(`版权所有 © ${year} TP Cowork。`)).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('button', { name: '确定' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '关于 TP Cowork' })).toBeNull())

  // English locale without Apple Silicon omits the optimization line and closes on Enter.
  view.rerender(React.createElement(HelpMenu, {
    t: translator(en.ui),
    submitFeedback: vi.fn(),
    attachFeedbackIssue: vi.fn(),
    listFeedbackIssues: vi.fn(),
    account,
    desktop: { deviceInfo: vi.fn(async () => 'platform=win32; app_arch=x64') },
    workspace: false,
  }))
  fireEvent.click(screen.getByRole('button', { name: 'Help' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About TP Cowork' }))

  const enDialog = await screen.findByRole('dialog', { name: 'About TP Cowork' })
  expect(within(enDialog).getByRole('heading', { level: 2 }).textContent).toBe(`TP Coworkversion ${productVersion}`)
  expect(within(enDialog).queryByText('Optimized for Apple Silicon.')).toBeNull()
  expect(within(enDialog).getByText(`Copyright © ${year} TP Cowork.`)).toBeTruthy()
  expect(within(enDialog).getByRole('button', { name: 'OK' })).toBeTruthy()
  fireEvent.keyDown(enDialog, { key: 'Enter' })
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'About TP Cowork' })).toBeNull())
})

it('shows 需求许愿池 in the Chinese help menu and feature request dialog title', async () => {
  const HelpMenu = createHelpMenu(React, createPortal, primitives, 'data:image/png;base64,AA==', 'frame', {
    FloatingToastStack: () => null,
    successDuration: 3500,
  }, productVersion)
  const snapshot = { status: 'signed_in', phase: 'idle', user: { id: 'u1' } }
  const account = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
  }

  render(React.createElement(HelpMenu, {
    t: translator(zh.ui),
    submitFeedback: vi.fn(),
    attachFeedbackIssue: vi.fn(),
    listFeedbackIssues: vi.fn(),
    account,
    desktop: {},
    workspace: false,
  }))

  fireEvent.click(screen.getByRole('button', { name: '帮助' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '需求许愿池' }))

  const dialog = await screen.findByRole('dialog', { name: '需求许愿池' })
  expect(within(dialog).getByRole('button', { name: '提交需求' })).toBeTruthy()
})

it('shows session transcript switch default-ON only from session header, honors toggle, and keeps local export includeSession=false', async () => {
  const HelpMenu = createHelpMenu(React, createPortal, primitives, 'data:image/png;base64,AA==', 'frame', {
    FloatingToastStack: () => null,
    successDuration: 3500,
  }, productVersion)
  const snapshot = { status: 'signed_in', phase: 'idle', user: { id: 'u-session' } }
  const account = { subscribe: () => () => {}, getSnapshot: () => snapshot }
  const submitFeedback = vi.fn(async () => '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043')
  const attachFeedbackIssue = vi.fn(async () => '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043')
  const nativeRequest = vi.fn(async (_op: string, payload: { action: string }) => {
    if (payload.action === 'export') return { status: 'exported', path: '/tmp/diag.zip' }
    if (payload.action === 'logRendererEvent') return { accepted: true }
    return null
  })

  render(React.createElement(HelpMenu, {
    t: translator(zh.ui),
    submitFeedback,
    attachFeedbackIssue,
    listFeedbackIssues: vi.fn(),
    account,
    desktop: {
      browserAutomation: { request: nativeRequest },
    },
    currentSession: () => ({ id: 'sess_42', title: '研报分析任务' }),
    workspace: true,
  }))

  // 1) Session header entry: switch is visible and defaults ON -> submitting uploads current sessionId.
  fireEvent.click(screen.getByRole('button', { name: '帮助' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '问题上报' }))

  const dialog = await screen.findByRole('dialog', { name: '问题上报' })
  const logsSwitch = within(within(dialog).getByTestId('feedback-include-logs')).getByRole('switch')
  const sessionSwitch = within(within(dialog).getByTestId('feedback-include-session')).getByRole('switch')
  expect(logsSwitch.getAttribute('aria-checked')).toBe('true')
  expect(sessionSwitch.getAttribute('aria-checked')).toBe('true')
  expect(within(dialog).getByTestId('feedback-session-meta').textContent).toContain('研报分析任务')
  expect(within(dialog).getByTestId('feedback-session-meta').textContent).toContain('sess_42')

  fireEvent.change(within(dialog).getByLabelText('问题描述'), { target: { value: '默认附带当前会话' } })
  fireEvent.click(within(dialog).getByRole('button', { name: '提交问题' }))
  await waitFor(() => expect(attachFeedbackIssue).toHaveBeenCalledTimes(1))
  expect(submitFeedback).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: 'issue', includeLogs: true, includeSession: true }),
    expect.any(AbortSignal),
  )
  expect(attachFeedbackIssue).toHaveBeenLastCalledWith(
    { id: '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043', images: [], includeLogs: true, includeSession: true, sessionId: 'sess_42' },
    expect.any(AbortSignal),
  )

  // 2) User can uncheck session switch -> sends includeSession=false and omits sessionId.
  fireEvent.click(screen.getByRole('button', { name: '帮助' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '问题上报' }))
  const dialog2 = await screen.findByRole('dialog', { name: '问题上报' })
  const sessionSwitch2 = within(within(dialog2).getByTestId('feedback-include-session')).getByRole('switch')
  fireEvent.click(sessionSwitch2)
  expect(sessionSwitch2.getAttribute('aria-checked')).toBe('false')
  fireEvent.change(within(dialog2).getByLabelText('问题描述'), { target: { value: '手动取消会话记录' } })
  fireEvent.click(within(dialog2).getByRole('button', { name: '提交问题' }))

  await waitFor(() => expect(attachFeedbackIssue).toHaveBeenCalledTimes(2))
  expect(attachFeedbackIssue).toHaveBeenLastCalledWith(
    { id: '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043', images: [], includeLogs: true, includeSession: false },
    expect.any(AbortSignal),
  )
  expect(nativeRequest).not.toHaveBeenCalledWith('diagnostics', expect.objectContaining({ action: 'feedbackLogs' }))

  // 3) Local export from Help menu ALWAYS uses browserAutomation.request('diagnostics', { action: 'export', locale }) without sessionId, even inside a session.
  fireEvent.click(screen.getByRole('button', { name: '帮助' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '导出日志' }))
  await waitFor(() => expect(nativeRequest).toHaveBeenCalledWith('diagnostics', {
    action: 'export',
    locale: 'zh',
  }))
})

it('hides session switch and omits sessionId from settings/non-session entries and logs actionable errors via browserAutomation', async () => {
  const HelpMenu = createHelpMenu(React, createPortal, primitives, 'data:image/png;base64,AA==', 'frame', {
    FloatingToastStack: () => null,
    successDuration: 3500,
  }, productVersion)
  const snapshot = { status: 'signed_in', phase: 'idle', user: { id: 'u-nosess' } }
  const account = { subscribe: () => () => {}, getSnapshot: () => snapshot }
  const nativeRequest = vi.fn(async () => ({ accepted: true }))
  const submitFeedback = vi.fn(async () => '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043')
  const attachFeedbackIssue = vi.fn(async () => '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043')

  // Settings entry (workspace=false): even if currentSession were provided, session switch MUST stay hidden & omitted.
  const view = render(React.createElement(HelpMenu, {
    t: translator(zh.ui),
    submitFeedback,
    attachFeedbackIssue,
    listFeedbackIssues: vi.fn(),
    account,
    desktop: { browserAutomation: { request: nativeRequest } },
    currentSession: () => ({ id: 'sess_should_not_leak', title: 'Hidden' }),
    workspace: false,
  }))

  fireEvent.click(screen.getByRole('button', { name: '帮助' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '问题上报' }))

  const dialog = await screen.findByRole('dialog', { name: '问题上报' })
  expect(within(dialog).queryByTestId('feedback-include-session')).toBeNull()

  fireEvent.change(within(dialog).getByLabelText('问题描述'), { target: { value: '设置页上报问题' } })
  fireEvent.click(within(dialog).getByRole('button', { name: '提交问题' }))
  await waitFor(() => expect(attachFeedbackIssue).toHaveBeenCalledOnce())
  expect(submitFeedback).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'issue', includeLogs: true, includeSession: false }),
    expect.any(AbortSignal),
  )
  expect(attachFeedbackIssue).toHaveBeenCalledWith(
    { id: '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043', images: [], includeLogs: true, includeSession: false },
    expect.any(AbortSignal),
  )

  // Non-session workspace screen (workspace=true, currentSession=null): also hides session switch and logs actionable submit errors.
  const timeoutErr = Object.assign(new Error('Request timed out'), { code: 'tpcoworkhub/timeout' })
  const failingSubmit = vi.fn(async () => { throw timeoutErr })
  view.rerender(React.createElement(HelpMenu, {
    t: translator(zh.ui),
    submitFeedback: failingSubmit,
    attachFeedbackIssue: vi.fn(),
    listFeedbackIssues: vi.fn(),
    account,
    desktop: { browserAutomation: { request: nativeRequest } },
    currentSession: () => null,
    workspace: true,
  }))

  fireEvent.click(screen.getByRole('button', { name: '帮助' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '问题上报' }))
  const dialog2 = await screen.findByRole('dialog', { name: '问题上报' })
  expect(within(dialog2).queryByTestId('feedback-include-session')).toBeNull()

  fireEvent.change(within(dialog2).getByLabelText('问题描述'), { target: { value: '无法连接服务' } })
  fireEvent.click(within(dialog2).getByRole('button', { name: '提交问题' }))

  await waitFor(() => expect(within(dialog2).getByRole('alert').textContent).toContain('连接反馈服务超时'))
  expect(nativeRequest).toHaveBeenCalledWith('diagnostics', {
    action: 'logRendererEvent',
    entry: expect.objectContaining({
      level: 'warn',
      module: 'ui',
      event: 'ui.feedback.submit_failed',
      data: expect.objectContaining({ code: 'tpcoworkhub/timeout', errorKey: 'feedbackErrorTimeout' }),
    }),
  })
})

it('renders distinct UI error copy for 404/unsupported, 413/payload-too-large, 502/server-error, and true network errors', async () => {
  const snapshot = { status: 'signed_in', phase: 'idle', user: { id: 'u-err-copy' } }
  const account = { subscribe: () => () => {}, getSnapshot: () => snapshot }
  const nativeRequest = vi.fn(async () => ({ accepted: true }))

  const cases = [
    { code: 'tpcoworkhub/unsupported', expectedKey: 'feedbackUploadUnsupported', expectedText: '不支持附件上传接口', mustNotContain: '检查网络' },
    { code: 'tpcoworkhub/payload-too-large', expectedKey: 'feedbackUploadTooLarge', expectedText: '超出服务器限制', mustNotContain: '检查网络' },
    { code: 'tpcoworkhub/server-error', expectedKey: 'feedbackUploadServer', expectedText: '反馈服务暂时异常', mustNotContain: '检查网络' },
    { code: 'tpcoworkhub/network', expectedKey: 'feedbackUploadNetwork', expectedText: '请检查网络后重试', mustNotContain: '不支持附件上传接口' },
  ] as const

  for (const testCase of cases) {
    cleanup()
    const toasts: Array<{ message: string; state: string }> = []
    const HelpMenu = createHelpMenu(React, createPortal, primitives, 'data:image/png;base64,AA==', 'frame', {
      FloatingToastStack: ({ entries }: { entries: Array<{ toast: { message: string; state: string } }> }) => {
        toasts.splice(0, toasts.length, ...entries.map(e => e.toast))
        return React.createElement('div', { 'data-testid': 'toast-stack' }, entries.map((e, i) =>
          React.createElement('p', { key: i, role: 'status' }, e.toast.message)))
      },
      successDuration: 3500,
    }, productVersion)
    nativeRequest.mockClear()
    const submitFeedback = vi.fn(async () => '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043')
    const attachFeedbackIssue = vi.fn(async () => {
      throw Object.assign(new Error(`failed ${testCase.code}`), { code: testCase.code })
    })
    render(React.createElement(HelpMenu, {
      t: translator(zh.ui),
      submitFeedback,
      attachFeedbackIssue,
      listFeedbackIssues: vi.fn(),
      account,
      desktop: { browserAutomation: { request: nativeRequest } },
      currentSession: () => null,
      workspace: true,
    }))

    fireEvent.click(screen.getByRole('button', { name: '帮助' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '问题上报' }))
    const dialog = await screen.findByRole('dialog', { name: '问题上报' })
    fireEvent.change(within(dialog).getByLabelText('问题描述'), { target: { value: `触发 ${testCase.code}` } })
    fireEvent.click(within(dialog).getByRole('button', { name: '提交问题' }))

    await waitFor(() => expect(toasts.some(t => t.state === 'failure' && t.message.includes(testCase.expectedText))).toBe(true))
    const latestToast = toasts.find(t => t.state === 'failure')!
    expect(latestToast.message).not.toContain(testCase.mustNotContain)
    expect(nativeRequest).toHaveBeenCalledWith('diagnostics', {
      action: 'logRendererEvent',
      entry: expect.objectContaining({
        event: 'ui.feedback.attach_failed',
        data: expect.objectContaining({ code: testCase.code, errorKey: testCase.expectedKey }),
      }),
    })
  }
})
