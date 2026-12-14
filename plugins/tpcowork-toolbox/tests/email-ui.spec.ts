// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import type { EmailConfigSnapshot, EmailSendConfirmationRequest } from '../src/contracts/email.ts'
import { EmailSettings, type EmailSettingsApi } from '../src/ui/EmailSettings.tsx'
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
    pop3: { host: '', port: 995, security: 'ssl' },
    smtp: { host: '', port: 465, security: 'ssl' },
    allowSelfSigned: false,
    hasDefaults: false,
    ...overrides,
  }
}

describe('Email UI components', () => {
  it('auto-updates default ports, tests connection, saves without retaining password, and supports clear confirmation', async () => {
    let current = makeSnapshot({ accountClearedNotice: true })
    const api: EmailSettingsApi = {
      getConfig: vi.fn(async () => current),
      testConnection: vi.fn(async () => ({
        ok: true,
        pop3: { ok: true, message: '连接成功（收件箱共 18 封邮件）', messageCount: 18 },
        smtp: { ok: true, message: '连接与认证成功' },
      })),
      saveConfig: vi.fn(async req => {
        current = makeSnapshot({
          configured: true,
          passwordConfigured: true,
          encryptionBackend: 'safeStorage',
          email: req.email,
          username: req.username ?? '',
          pop3: req.pop3,
          smtp: req.smtp,
          allowSelfSigned: req.allowSelfSigned,
        })
        return current
      }),
      clearConfig: vi.fn(async () => {
        current = makeSnapshot()
        return current
      }),
    }
    const onChanged = vi.fn()

    render(React.createElement(EmailSettings, { api, t: tZh, onChanged }))
    await screen.findByTestId('email-address')
    expect(screen.getByTestId('email-account-cleared-notice')).toBeTruthy()
    expect(screen.getByTestId('email-status-pill').textContent).toContain('未配置')

    // Switch SMTP security to STARTTLS -> port automatically changes 465 -> 587
    fireEvent.change(screen.getByTestId('email-smtp-security'), { target: { value: 'starttls' } })
    expect((screen.getByTestId('email-smtp-port') as HTMLInputElement).value).toBe('587')

    fireEvent.change(screen.getByTestId('email-address'), { target: { value: 'zhangsan@corp.local' } })
    fireEvent.change(screen.getByTestId('email-password'), { target: { value: 'Secret#123' } })
    fireEvent.change(screen.getByTestId('email-pop3-host'), { target: { value: 'pop3.corp.local' } })
    fireEvent.change(screen.getByTestId('email-smtp-host'), { target: { value: 'smtp.corp.local' } })

    fireEvent.click(screen.getByTestId('email-test-btn'))
    await screen.findByTestId('email-test-result')
    expect(screen.getByTestId('email-test-result').textContent).toContain('18 封邮件')

    fireEvent.click(screen.getByTestId('email-save-btn'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect((screen.getByTestId('email-password') as HTMLInputElement).value).toBe('')
    expect(screen.getByTestId('email-status-pill').textContent).toContain('已加密保存')

    // Clear config opens confirmation modal with Cancel autofocus
    fireEvent.click(screen.getByTestId('email-clear-btn'))
    const confirmBtn = await screen.findByTestId('email-clear-confirm-btn')
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(api.clearConfig).toHaveBeenCalledOnce())
    expect(screen.getByTestId('email-status-pill').textContent).toContain('未配置')
  })

  it('renders hard-confirmation modal with all fields, cancel autofocus, no bypass checkbox, and single-submit resolution', async () => {
    const onResolve = vi.fn(async () => undefined)
    const now = 1_700_000_000_000
    const request: EmailSendConfirmationRequest = {
      id: 'confirm-1',
      createdAt: now,
      expiresAt: now + 95_000,
      from: 'zhangsan@corp.local',
      to: ['lisi@corp.local', 'wangwu@corp.local'],
      cc: ['manager@corp.local'],
      bcc: ['audit@corp.local'],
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
    expect(screen.getByTestId('email-confirm-from').textContent).toBe('zhangsan@corp.local')
    expect(screen.getByTestId('email-confirm-to').textContent).toContain('lisi@corp.local')
    expect(screen.getByTestId('email-confirm-cc').textContent).toContain('manager@corp.local')
    expect(screen.getByTestId('email-confirm-bcc').textContent).toContain('audit@corp.local')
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

  it('shows configure email button on the built-in email skill card', () => {
    const api = actions()
    const openEmailSettings = vi.fn()
    api.openEmailSettings = openEmailSettings
    const current = catalog()
    current.skills.items = [{ ...current.skills.items[0]!, id: 'skill:email', name: 'email', origin: 'bundled' }]

    render(React.createElement(Skills, {
      load: { value: current.skills, loading: false, failed: false },
      available: true,
      query: '',
      actions: api,
      t: tZh,
    }))
    const btn = screen.getByTestId('email-setup')
    expect(btn.textContent).toBe('设置邮箱')
    expect(screen.getByText('办公邮箱')).toBeTruthy()
    fireEvent.click(btn)
    expect(openEmailSettings).toHaveBeenCalledOnce()
  })
})
