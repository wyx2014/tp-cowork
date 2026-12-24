// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { EmailConfigSnapshot, EmailSendConfirmationRequest } from '../src/contracts/email.ts'
import type { ToolboxState } from '../src/client/model.ts'
import { EmailSendConfirmDialog } from '../src/ui/EmailSendConfirmModal.tsx'
import type { EmailSettingsApi } from '../src/ui/EmailSettingsCard.tsx'
import { MailPhoneSettings } from '../src/ui/MailPhoneSettings.tsx'
import { createMailPhoneFocusStore } from '../src/ui/mail-phone-focus.ts'
import type { PhoneSettingsApi } from '../src/ui/PhoneSettingsCard.tsx'
import { Skills } from '../src/ui/Skills.tsx'
import { zh, type UiKey } from '../src/ui/locales.ts'
import { actions, catalog, phoneSetup } from './ui-fixture.ts'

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

describe('Email & Mail-Phone Settings UI components', () => {
  it('jumps from the Office Email skill card to Settings → Mail & Phone without rendering an inline subpage', () => {
    const api = actions()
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

    expect(api.openMailPhoneSettings).toHaveBeenCalledExactlyOnceWith('email')
    expect(screen.queryByTestId('email-address')).toBeNull()
  })

  it('renders unified Mail & Phone settings cards, hides server/protocol fields, tests/saves/clears cleanly, and highlights deep-linked target', async () => {
    let current = makeSnapshot({ accountClearedNotice: true })
    const onChanged = vi.fn()
    const emailApi: EmailSettingsApi = {
      getConfig: vi.fn(async () => current),
      testConnection: vi.fn(async () => ({
        ok: true,
        incoming: { protocol: 'imap' as const, ok: true, message: '连接成功（收件箱共 18 封邮件）', messageCount: 18 },
        smtp: { ok: true, message: '连接与认证成功' },
      })),
      saveConfig: vi.fn(async req => {
        current = makeSnapshot({
          configured: true,
          passwordConfigured: true,
          encryptionBackend: 'safeStorage',
          email: req.email,
          username: req.email,
        })
        return current
      }),
      clearConfig: vi.fn(async () => {
        current = makeSnapshot()
        return current
      }),
    }
    const phoneApi: PhoneSettingsApi = {
      callSetup: vi.fn(async () => ({ ...phoneSetup, type: 'cisco', confirmed: true })),
      saveCallSetup: vi.fn(async () => ({ ...phoneSetup, type: 'cisco', confirmed: true })),
    }
    const focusStore = createMailPhoneFocusStore()
    focusStore.request('email')

    render(React.createElement(MailPhoneSettings, {
      emailApi,
      phoneApi,
      focusStore,
      onChanged,
      t: tZh,
    }))

    await screen.findByTestId('email-address')
    expect(screen.getByTestId('mail-phone-settings-page')).toBeTruthy()
    expect(screen.getByTestId('mail-settings-card').getAttribute('data-highlighted')).toBe('true')
    expect(screen.getByTestId('phone-settings-card').getAttribute('data-highlighted')).toBeNull()
    expect(focusStore.getSnapshot()).toBeNull()
    expect(screen.getByTestId('email-account-cleared-notice')).toBeTruthy()
    expect(screen.getByTestId('email-status-pill').textContent).toContain('未配置')
    expect((screen.getByTestId('email-clear-btn') as HTMLButtonElement).disabled).toBe(true)

    // Strictly verify NO login username, IMAP/POP3/SMTP server, port, protocol, encryption, or self-signed controls exist
    const emailCard = screen.getByTestId('mail-settings-card')
    expect(emailCard.querySelector('select')).toBeNull()
    expect(emailCard.querySelector('[role="switch"]')).toBeNull()
    expect(emailCard.querySelectorAll('input').length).toBe(2)
    expect(emailCard.textContent).not.toMatch(/登录账号|服务器地址|加密方式|无加密|自签名证书|IMAP|POP3|SMTP/)

    fireEvent.change(screen.getByTestId('email-address'), { target: { value: 'zhangsan@cntaiping.com' } })
    fireEvent.change(screen.getByTestId('email-password'), { target: { value: 'Secret#123' } })

    fireEvent.click(screen.getByTestId('email-test-btn'))
    await screen.findByTestId('email-test-result')
    expect(screen.getByTestId('email-test-result').textContent).toContain('收信测试')
    expect(screen.getByTestId('email-test-result').textContent).toContain('18 封邮件')
    expect(screen.getByTestId('email-test-result').textContent).toContain('发信测试')
    expect(screen.getByTestId('email-test-result').textContent).toContain('连接与认证成功')
    expect(screen.getByTestId('email-settings-banner').textContent).toContain('收信与发信连接测试均已通过')
    expect(emailApi.testConnection).toHaveBeenCalledWith(
      { email: 'zhangsan@cntaiping.com', password: 'Secret#123' },
      expect.any(AbortSignal),
    )

    fireEvent.click(screen.getByTestId('email-save-btn'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(emailApi.saveConfig).toHaveBeenCalledWith({
      email: 'zhangsan@cntaiping.com',
      password: 'Secret#123',
    })
    expect((screen.getByTestId('email-password') as HTMLInputElement).value).toBe('')
    expect(screen.getByTestId('email-status-pill').textContent).toContain('已配置')
    expect((screen.getByTestId('email-clear-btn') as HTMLButtonElement).disabled).toBe(false)

    // Saving again with blank password preserves stored secret without sending password
    fireEvent.click(screen.getByTestId('email-save-btn'))
    await waitFor(() => expect(emailApi.saveConfig).toHaveBeenCalledTimes(2))
    expect(emailApi.saveConfig).toHaveBeenLastCalledWith({ email: 'zhangsan@cntaiping.com' })

    // Clear config opens confirmation modal with Cancel autofocus
    fireEvent.click(screen.getByTestId('email-clear-btn'))
    const confirmBtn = await screen.findByTestId('email-clear-confirm-btn')
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(emailApi.clearConfig).toHaveBeenCalledOnce())
    expect(screen.getByTestId('email-status-pill').textContent).toContain('未配置')
    expect((screen.getByTestId('email-clear-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId('email-return-continue-btn')).toBeNull()
  })

  it('shows the Return & continue shortcut button after save only when entered with returnToDraft and closes Settings on click', async () => {
    let current = makeSnapshot()
    const close = vi.fn()
    const emailApi: EmailSettingsApi = {
      getConfig: vi.fn(async () => current),
      saveConfig: vi.fn(async req => {
        current = makeSnapshot({ configured: true, passwordConfigured: true, email: req.email, username: req.email })
        return current
      }),
      clearConfig: vi.fn(async () => makeSnapshot()),
      testConnection: vi.fn(async () => ({
        ok: true,
        incoming: { protocol: 'imap' as const, ok: true, message: 'ok', messageCount: 0 },
        smtp: { ok: true, message: 'ok' },
      })),
    }
    const focusStore = createMailPhoneFocusStore()
    focusStore.request('email', { returnToDraft: true })

    render(React.createElement(MailPhoneSettings, {
      emailApi,
      focusStore,
      close,
      t: tZh,
    }))

    await screen.findByTestId('email-address')
    expect(screen.queryByTestId('email-return-continue-btn')).toBeNull()
    fireEvent.change(screen.getByTestId('email-address'), { target: { value: 'zhangsan@cntaiping.com' } })
    fireEvent.change(screen.getByTestId('email-password'), { target: { value: 'Secret#123' } })
    fireEvent.click(screen.getByTestId('email-save-btn'))

    const returnBtn = await screen.findByTestId('email-return-continue-btn')
    expect(returnBtn.textContent).toBe('返回并继续')
    fireEvent.click(returnBtn)
    expect(close).toHaveBeenCalledOnce()
  })

  it('shows disabled skill re-enable notice on the email card and omits absent service cards cleanly', async () => {
    const currentCatalog = catalog()
    const emailItem = { ...currentCatalog.skills.items[0]!, id: 'skill:email', name: 'email', enabled: false }
    currentCatalog.skills.items = [emailItem]
    const toolboxState = createSnapshotStore<ToolboxState>({
      epoch: 1,
      tab: 'skills',
      description: null,
      skills: { value: currentCatalog.skills, loading: false, failed: false },
      mcp: { value: null, loading: false, failed: false },
      teams: { value: null, loading: false, failed: false },
      choices: {},
      connection: 'live',
      failed: false,
    })
    const onEnableSkill = vi.fn(async () => currentCatalog.skills)
    const emailApi: EmailSettingsApi = {
      getConfig: vi.fn(async () => makeSnapshot()),
      saveConfig: vi.fn(async () => makeSnapshot()),
      clearConfig: vi.fn(async () => makeSnapshot()),
      testConnection: vi.fn(async () => ({
        ok: true,
        incoming: { protocol: 'imap' as const, ok: true, message: 'ok', messageCount: 0 },
        smtp: { ok: true, message: 'ok' },
      })),
    }

    render(React.createElement(MailPhoneSettings, {
      emailApi,
      toolboxState,
      onEnableSkill,
      t: tZh,
    }))

    await screen.findByTestId('email-address')
    expect(screen.queryByTestId('phone-settings-card')).toBeNull()
    fireEvent.click(screen.getByTestId('email-skill-enable-btn'))
    await waitFor(() => expect(onEnableSkill).toHaveBeenCalledWith(emailItem, currentCatalog.skills.revision))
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
