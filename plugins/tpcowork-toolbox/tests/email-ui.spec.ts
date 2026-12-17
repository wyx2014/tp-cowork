// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import type { EmailConfigSnapshot, EmailSendConfirmationRequest } from '../src/contracts/email.ts'
import { EmailSendConfirmDialog } from '../src/ui/EmailSendConfirmModal.tsx'
import { Skills } from '../src/ui/Skills.tsx'
import { zh, type UiKey } from '../src/ui/locales.ts'
import { actions, catalog } from './ui-fixture.ts'

afterEach(cleanup)

const tZh = (key: UiKey, params?: Record<string, string | number>) => {
  const template: string = zh[key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? ''))
}

function makeSnapshot(overrides: Partial<EmailConfigSnapshot> = {}): EmailConfigSnapshot {
  return {
    configured: false,
    passwordConfigured: false,
    encryptionBackend: 'none',
    email: '',
    username: '',
    incoming: { protocol: 'imap', host: 'imap.intra.cntaiping.com', port: 143, security: 'none' },
    smtp: { host: 'smtp.intra.cntaiping.com', port: 25, security: 'none' },
    allowSelfSigned: false,
    hasDefaults: true,
    ...overrides,
  }
}

describe('Email UI components', () => {
  it('opens Office Email skill setup inside Skills, hides all server/advanced fields, tests/saves/clears cleanly, and restores focus on close', async () => {
    let current = makeSnapshot({ accountClearedNotice: true })
    const api = actions()
    api.emailGetConfig = vi.fn(async () => current)
    api.emailTestConnection = vi.fn(async () => ({
      ok: true,
      incoming: { protocol: 'imap' as const, ok: true, message: '连接成功（收件箱共 18 封邮件）', messageCount: 18 },
      smtp: { ok: true, message: '连接与认证成功' },
    }))
    api.emailSaveConfig = vi.fn(async req => {
      current = makeSnapshot({
        configured: true,
        passwordConfigured: true,
        encryptionBackend: 'safeStorage',
        email: req.email,
        username: req.email,
      })
      return current
    })
    api.emailClearConfig = vi.fn(async () => {
      current = makeSnapshot()
      return current
    })

    const currentCatalog = catalog()
    currentCatalog.skills.items = [{ ...currentCatalog.skills.items[0]!, id: 'skill:email', name: 'email', origin: 'bundled' }]

    render(React.createElement(Skills, {
      load: { value: currentCatalog.skills, loading: false, failed: false },
      available: true,
      query: '',
      actions: api,
      t: tZh,
    }))

    const setupBtn = screen.getByTestId('email-setup')
    expect(setupBtn.textContent).toBe('设置邮箱')
    expect(screen.getByText('办公邮箱')).toBeTruthy()
    fireEvent.click(setupBtn)

    await screen.findByTestId('email-address')
    expect(screen.getByTestId('email-setup-page')).toBeTruthy()
    expect(screen.getByTestId('email-account-cleared-notice')).toBeTruthy()
    expect(screen.getByTestId('email-status-pill').textContent).toContain('未配置')
    expect((screen.getByTestId('email-clear-btn') as HTMLButtonElement).disabled).toBe(true)

    // Strictly verify NO login username, IMAP/POP3/SMTP server, port, protocol, encryption, or self-signed controls exist
    expect(screen.queryByTestId('email-username')).toBeNull()
    expect(screen.queryByTestId('email-incoming-protocol')).toBeNull()
    expect(screen.queryByTestId('email-incoming-host')).toBeNull()
    expect(screen.queryByTestId('email-pop3-host')).toBeNull()
    expect(screen.queryByTestId('email-pop3-port')).toBeNull()
    expect(screen.queryByTestId('email-pop3-security')).toBeNull()
    expect(screen.queryByTestId('email-smtp-host')).toBeNull()
    expect(screen.queryByTestId('email-smtp-port')).toBeNull()
    expect(screen.queryByTestId('email-smtp-security')).toBeNull()
    expect(document.querySelector('select')).toBeNull()
    expect(document.querySelector('[role="switch"]')).toBeNull()
    expect(screen.queryByText(/登录账号|服务器地址|加密方式|无加密|自签名证书/)).toBeNull()

    fireEvent.change(screen.getByTestId('email-address'), { target: { value: 'zhangsan@cntaiping.com' } })
    fireEvent.change(screen.getByTestId('email-password'), { target: { value: 'Secret#123' } })

    fireEvent.click(screen.getByTestId('email-test-btn'))
    await screen.findByTestId('email-test-result')
    expect(screen.getByTestId('email-test-result').textContent).toContain('IMAP 收信')
    expect(screen.getByTestId('email-test-result').textContent).toContain('18 封邮件')
    expect(screen.getByTestId('email-settings-banner').textContent).toContain('IMAP 与 SMTP 连接测试均已通过')
    expect(api.emailTestConnection).toHaveBeenCalledWith(
      { email: 'zhangsan@cntaiping.com', password: 'Secret#123' },
      expect.any(AbortSignal),
    )

    // When Host uses explicit POP3 override, test result badge and banner dynamically show POP3
    api.emailTestConnection = vi.fn(async () => ({
      ok: true,
      incoming: { protocol: 'pop3' as const, ok: true, message: '连接成功（收件箱共 5 封邮件）', messageCount: 5 },
      smtp: { ok: true, message: '连接与认证成功' },
    }))
    fireEvent.click(screen.getByTestId('email-test-btn'))
    await waitFor(() => expect(screen.getByTestId('email-test-result').textContent).toContain('POP3 收信'))
    expect(screen.getByTestId('email-settings-banner').textContent).toContain('POP3 与 SMTP 连接测试均已通过')

    fireEvent.click(screen.getByTestId('email-save-btn'))
    await waitFor(() => expect(api.refreshSkills).toHaveBeenCalledTimes(1))
    expect(api.emailSaveConfig).toHaveBeenCalledWith({
      email: 'zhangsan@cntaiping.com',
      password: 'Secret#123',
    })
    expect((screen.getByTestId('email-password') as HTMLInputElement).value).toBe('')
    expect(screen.getByTestId('email-status-pill').textContent).toContain('已加密保存')
    expect((screen.getByTestId('email-clear-btn') as HTMLButtonElement).disabled).toBe(false)

    // Saving again with blank password preserves stored secret without sending password
    fireEvent.click(screen.getByTestId('email-save-btn'))
    await waitFor(() => expect(api.emailSaveConfig).toHaveBeenCalledTimes(2))
    expect(api.emailSaveConfig).toHaveBeenLastCalledWith({ email: 'zhangsan@cntaiping.com' })

    // Clear config opens confirmation modal with Cancel autofocus
    fireEvent.click(screen.getByTestId('email-clear-btn'))
    const confirmBtn = await screen.findByTestId('email-clear-confirm-btn')
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(api.emailClearConfig).toHaveBeenCalledOnce())
    expect(screen.getByTestId('email-status-pill').textContent).toContain('未配置')
    expect((screen.getByTestId('email-clear-btn') as HTMLButtonElement).disabled).toBe(true)

    // Cancel returns to the Skills list and restores focus to 「设置邮箱」
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('email-setup')))
  })

  it('renders hard-confirmation modal with all fields, cancel autofocus, no bypass checkbox, and single-submit resolution', async () => {
    const onResolve = vi.fn(async () => undefined)
    const now = 1_700_000_000_000
    const request: EmailSendConfirmationRequest = {
      id: 'confirm-1',
      createdAt: now,
      expiresAt: now + 95_000,
      from: 'zhangsan@cntaiping.com',
      to: ['lisi@cntaiping.com', 'wangwu@cntaiping.com'],
      cc: ['manager@cntaiping.com'],
      bcc: ['audit@cntaiping.com'],
      subject: 'Re: 季度项目进展同步',
      bodyPreview: '各位好，附件为最新进展汇报，请查收。',
      bodyLength: 18,
      bodyTruncated: false,
      isReply: true,
      attachments: [
        { filename: 'Q1汇报.pdf', path: 'reports/Q1汇报.pdf', size: 1_572_864, contentType: 'application/pdf' },
      ],
      totalAttachmentBytes: 1_572_864,
    }

    render(React.createElement(EmailSendConfirmDialog, { requests: [request], onResolve, t: tZh, now: () => now }))
    expect(screen.getByTestId('email-confirm-from').textContent).toBe('zhangsan@cntaiping.com')
    expect(screen.getByTestId('email-confirm-to').textContent).toContain('lisi@cntaiping.com')
    expect(screen.getByTestId('email-confirm-cc').textContent).toContain('manager@cntaiping.com')
    expect(screen.getByTestId('email-confirm-bcc').textContent).toContain('audit@cntaiping.com')
    expect(screen.getByTestId('email-confirm-subject').textContent).toBe('Re: 季度项目进展同步')
    expect(screen.getByTestId('email-confirm-attachments').textContent).toContain('Q1汇报.pdf')
    expect(screen.getByTestId('email-confirm-attachments').textContent).toContain('1.50 MB')
    expect(screen.getByTestId('email-send-confirm-countdown').textContent).toContain('95 秒后自动取消')

    // Never renders any "don't ask again" checkbox
    expect(document.querySelector('input[type="checkbox"]')).toBeNull()
    // Cancel button carries modal autofocus
    expect(screen.getByTestId('email-send-cancel').hasAttribute('data-modal-autofocus')).toBe(true)

    fireEvent.click(screen.getByTestId('email-send-approve'))
    fireEvent.click(screen.getByTestId('email-send-approve')) // second click ignored
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1))
    expect(onResolve).toHaveBeenCalledWith('confirm-1', true)
  })
})
