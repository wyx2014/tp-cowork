/**
 * Settings → Email configuration panel (standard POP3 + SMTP).
 *
 * Security & UX invariants:
 * - Never reads back plaintext passwords; local input state is cleared immediately upon save.
 * - Matches existing TP Cowork Settings cards (12px border-radius, DSH light/dark tokens).
 * - Displays no internal version numbers or status timestamps next to headings.
 */
import * as React from 'react'
import { Button, Modal, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  EmailApi,
  EmailConfigSnapshot,
  EmailConnectionTestResult,
  EmailSecurity,
  SaveEmailConfigRequest,
  TestEmailConnectionRequest,
} from '../contracts/email.ts'
import type { T } from './types.ts'

export type EmailSettingsApi = Pick<EmailApi, 'getConfig' | 'saveConfig' | 'clearConfig' | 'testConnection'>

export interface EmailSettingsProps {
  api: EmailSettingsApi
  t: T
  onChanged?: () => void
}

const POP3_DEFAULT_PORTS: Record<EmailSecurity, number> = { ssl: 995, starttls: 110, none: 110 }
const SMTP_DEFAULT_PORTS: Record<EmailSecurity, number> = { ssl: 465, starttls: 587, none: 25 }

function isKnownDefaultPort(protocol: 'pop3' | 'smtp', portStr: string): boolean {
  const port = Number(portStr.trim())
  const table = protocol === 'pop3' ? POP3_DEFAULT_PORTS : SMTP_DEFAULT_PORTS
  return Object.values(table).includes(port)
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message.trim()) {
    return error.message.trim()
  }
  return fallback
}

interface FormState {
  email: string
  username: string
  password: string
  pop3Host: string
  pop3Port: string
  pop3Security: EmailSecurity
  smtpHost: string
  smtpPort: string
  smtpSecurity: EmailSecurity
  allowSelfSigned: boolean
}

function formFromSnapshot(snapshot: EmailConfigSnapshot): FormState {
  return {
    email: snapshot.email,
    username: snapshot.username,
    password: '',
    pop3Host: snapshot.pop3.host,
    pop3Port: String(snapshot.pop3.port),
    pop3Security: snapshot.pop3.security,
    smtpHost: snapshot.smtp.host,
    smtpPort: String(snapshot.smtp.port),
    smtpSecurity: snapshot.smtp.security,
    allowSelfSigned: snapshot.allowSelfSigned,
  }
}

export function EmailSettings({ api, t, onChanged }: EmailSettingsProps) {
  const idPrefix = React.useId()
  const [snapshot, setSnapshot] = React.useState<EmailConfigSnapshot | null>(null)
  const [form, setForm] = React.useState<FormState | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [clearing, setClearing] = React.useState(false)
  const [clearModalOpen, setClearModalOpen] = React.useState(false)
  const [banner, setBanner] = React.useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [testResult, setTestResult] = React.useState<EmailConnectionTestResult | null>(null)
  const testControllerRef = React.useRef<AbortController | null>(null)
  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    setLoading(true)
    setLoadError(null)
    void api.getConfig().then(
      data => {
        if (!mountedRef.current) return
        setSnapshot(data)
        setForm(formFromSnapshot(data))
      },
      error => {
        if (!mountedRef.current) return
        setLoadError(errorMessageOf(error, t('emailLoadFailed')))
      },
    ).finally(() => {
      if (mountedRef.current) setLoading(false)
    })
    return () => {
      mountedRef.current = false
      testControllerRef.current?.abort()
    }
  }, [api, t])

  const patch = (next: Partial<FormState>) => {
    setForm(prev => (prev ? { ...prev, ...next } : prev))
    setBanner(null)
  }

  const changeSecurity = (protocol: 'pop3' | 'smtp', nextSec: EmailSecurity) => {
    setForm(prev => {
      if (!prev) return prev
      if (protocol === 'pop3') {
        const nextPort = isKnownDefaultPort('pop3', prev.pop3Port) || !prev.pop3Port.trim()
          ? String(POP3_DEFAULT_PORTS[nextSec])
          : prev.pop3Port
        return { ...prev, pop3Security: nextSec, pop3Port: nextPort }
      }
      const nextPort = isKnownDefaultPort('smtp', prev.smtpPort) || !prev.smtpPort.trim()
        ? String(SMTP_DEFAULT_PORTS[nextSec])
        : prev.smtpPort
      return { ...prev, smtpSecurity: nextSec, smtpPort: nextPort }
    })
    setBanner(null)
  }

  const buildRequest = (requirePassword: boolean): SaveEmailConfigRequest | null => {
    if (!form || !snapshot) return null
    const email = form.email.trim()
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
      setBanner({ tone: 'error', text: t('emailValidationAddress') })
      return null
    }
    const pop3Host = form.pop3Host.trim()
    const smtpHost = form.smtpHost.trim()
    if (!pop3Host || !smtpHost) {
      setBanner({ tone: 'error', text: t('emailValidationHost') })
      return null
    }
    const pop3Port = Number(form.pop3Port.trim())
    const smtpPort = Number(form.smtpPort.trim())
    if (
      !Number.isInteger(pop3Port) || pop3Port < 1 || pop3Port > 65535
      || !Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535
    ) {
      setBanner({ tone: 'error', text: t('emailValidationPort') })
      return null
    }
    if (requirePassword && !form.password && !snapshot.passwordConfigured) {
      setBanner({ tone: 'error', text: t('emailValidationPassword') })
      return null
    }
    const username = form.username.trim()
    return {
      email,
      ...(username ? { username } : {}),
      ...(form.password ? { password: form.password } : {}),
      pop3: { host: pop3Host, port: pop3Port, security: form.pop3Security },
      smtp: { host: smtpHost, port: smtpPort, security: form.smtpSecurity },
      allowSelfSigned: form.allowSelfSigned,
    }
  }

  const handleTest = async () => {
    const request = buildRequest(true) as TestEmailConnectionRequest | null
    if (!request) return
    testControllerRef.current?.abort()
    const controller = new AbortController()
    testControllerRef.current = controller
    setTesting(true)
    setBanner(null)
    setTestResult(null)
    try {
      const result = await api.testConnection(request, controller.signal)
      if (!mountedRef.current || controller.signal.aborted) return
      setTestResult(result)
      setBanner({
        tone: result.ok ? 'success' : 'error',
        text: result.ok ? t('emailTestAllOk') : t('emailTestPartialFail'),
      })
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return
      setBanner({ tone: 'error', text: errorMessageOf(error, t('emailTestFailed')) })
    } finally {
      if (testControllerRef.current === controller) testControllerRef.current = null
      if (mountedRef.current) setTesting(false)
    }
  }

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault()
    const request = buildRequest(true)
    if (!request) return
    setSaving(true)
    setBanner(null)
    try {
      const next = await api.saveConfig(request)
      if (!mountedRef.current) return
      setSnapshot(next)
      setForm(formFromSnapshot(next))
      setBanner({ tone: 'success', text: t('emailSavedToast') })
      onChanged?.()
    } catch (error) {
      if (!mountedRef.current) return
      setBanner({ tone: 'error', text: errorMessageOf(error, t('emailSaveFailed')) })
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  const handleClear = async () => {
    setClearing(true)
    setBanner(null)
    setTestResult(null)
    try {
      const next = await api.clearConfig()
      if (!mountedRef.current) return
      setSnapshot(next)
      setForm(formFromSnapshot(next))
      setClearModalOpen(false)
      setBanner({ tone: 'success', text: t('emailClearedToast') })
      onChanged?.()
    } catch (error) {
      if (!mountedRef.current) return
      setBanner({ tone: 'error', text: errorMessageOf(error, t('emailClearFailed')) })
    } finally {
      if (mountedRef.current) setClearing(false)
    }
  }

  if (loading) {
    return <div className="tp-email-page" data-testid="email-settings"><p className="tp-email-intro" role="status">{t('loading')}</p></div>
  }
  if (loadError || !form || !snapshot) {
    return <div className="tp-email-page" data-testid="email-settings">
      <div className="tp-email-banner" data-tone="error" role="alert">{loadError ?? t('emailLoadFailed')}</div>
    </div>
  }

  const busy = saving || testing || clearing

  return (
    <form className="tp-email-page" data-testid="email-settings" onSubmit={event => { void handleSave(event) }} noValidate>
      <p className="tp-email-intro">{t('emailSettingsSubtitle')}</p>

      {snapshot.accountClearedNotice ? (
        <div className="tp-email-banner" data-tone="info" data-testid="email-account-cleared-notice" role="status">
          {t('emailAccountClearedNotice')}
        </div>
      ) : null}

      <section className="tp-email-card">
        <div className="tp-email-card-header">
          <h3 className="tp-email-card-title">{t('emailAccountSection')}</h3>
          <span
            className="tp-email-status-pill"
            data-configured={snapshot.configured ? 'true' : 'false'}
            data-testid="email-status-pill"
          >
            <span className="tp-email-status-dot" aria-hidden="true" />
            {snapshot.configured ? t('emailSavedStatus') : t('emailNotConfiguredStatus')}
          </span>
        </div>
        <div className="tp-email-section-body">
          <div className="tp-email-two-col">
            <div className="tp-email-field">
              <label htmlFor={`${idPrefix}-email`}>{t('emailAddressLabel')}</label>
              <input
                id={`${idPrefix}-email`}
                data-testid="email-address"
                className="tp-email-input"
                type="email"
                autoComplete="off"
                spellCheck={false}
                maxLength={320}
                disabled={busy}
                value={form.email}
                placeholder={snapshot.emailDomainHint ? `name@${snapshot.emailDomainHint}` : t('emailAddressPlaceholder')}
                onChange={event => patch({ email: event.target.value })}
              />
            </div>

            <div className="tp-email-field">
              <label htmlFor={`${idPrefix}-password`}>{t('emailPasswordLabel')}</label>
              <input
                id={`${idPrefix}-password`}
                data-testid="email-password"
                className="tp-email-input"
                type="password"
                autoComplete="new-password"
                maxLength={4096}
                disabled={busy}
                value={form.password}
                placeholder={snapshot.passwordConfigured ? t('emailPasswordSavedPlaceholder') : t('emailPasswordPlaceholder')}
                onChange={event => patch({ password: event.target.value })}
              />
              {snapshot.passwordConfigured ? (
                <p className="tp-email-field-hint">{t('emailPasswordSavedHint')}</p>
              ) : null}
            </div>
          </div>

          <div className="tp-email-field">
            <label htmlFor={`${idPrefix}-username`}>{t('emailUsernameLabel')}</label>
            <input
              id={`${idPrefix}-username`}
              data-testid="email-username"
              className="tp-email-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              maxLength={320}
              disabled={busy}
              value={form.username}
              placeholder={t('emailUsernamePlaceholder')}
              onChange={event => patch({ username: event.target.value })}
            />
            <p className="tp-email-field-hint">{t('emailUsernameHint')}</p>
          </div>
        </div>
      </section>

      <section className="tp-email-card">
        <div className="tp-email-card-header">
          <h3 className="tp-email-card-title">{t('emailServerSection')}</h3>
        </div>
        <div className="tp-email-section-body">
          <div className="tp-email-protocol-block">
            <h4 className="tp-email-protocol-heading">{t('emailPop3Title')}</h4>
            <div className="tp-email-endpoint-grid">
              <div className="tp-email-field">
                <label htmlFor={`${idPrefix}-pop3-host`}>{t('emailHostLabel')}</label>
                <input
                  id={`${idPrefix}-pop3-host`}
                  data-testid="email-pop3-host"
                  className="tp-email-input"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={255}
                  disabled={busy}
                  value={form.pop3Host}
                  placeholder={t('emailHostPlaceholder')}
                  onChange={event => patch({ pop3Host: event.target.value })}
                />
              </div>
              <div className="tp-email-field">
                <label htmlFor={`${idPrefix}-pop3-port`}>{t('emailPortLabel')}</label>
                <input
                  id={`${idPrefix}-pop3-port`}
                  data-testid="email-pop3-port"
                  className="tp-email-input"
                  type="text"
                  inputMode="numeric"
                  maxLength={5}
                  disabled={busy}
                  value={form.pop3Port}
                  onChange={event => patch({ pop3Port: event.target.value.replace(/[^0-9]/gu, '') })}
                />
              </div>
              <div className="tp-email-field">
                <label htmlFor={`${idPrefix}-pop3-sec`}>{t('emailSecurityLabel')}</label>
                <select
                  id={`${idPrefix}-pop3-sec`}
                  data-testid="email-pop3-security"
                  className="tp-email-select"
                  disabled={busy}
                  value={form.pop3Security}
                  onChange={event => changeSecurity('pop3', event.target.value as EmailSecurity)}
                >
                  <option value="ssl">{t('emailSecuritySsl')}</option>
                  <option value="starttls">{t('emailSecurityStarttls')}</option>
                  <option value="none">{t('emailSecurityNone')}</option>
                </select>
              </div>
            </div>
          </div>

          <div className="tp-email-protocol-block">
            <h4 className="tp-email-protocol-heading">{t('emailSmtpTitle')}</h4>
            <div className="tp-email-endpoint-grid">
              <div className="tp-email-field">
                <label htmlFor={`${idPrefix}-smtp-host`}>{t('emailHostLabel')}</label>
                <input
                  id={`${idPrefix}-smtp-host`}
                  data-testid="email-smtp-host"
                  className="tp-email-input"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={255}
                  disabled={busy}
                  value={form.smtpHost}
                  placeholder={t('emailHostPlaceholder')}
                  onChange={event => patch({ smtpHost: event.target.value })}
                />
              </div>
              <div className="tp-email-field">
                <label htmlFor={`${idPrefix}-smtp-port`}>{t('emailPortLabel')}</label>
                <input
                  id={`${idPrefix}-smtp-port`}
                  data-testid="email-smtp-port"
                  className="tp-email-input"
                  type="text"
                  inputMode="numeric"
                  maxLength={5}
                  disabled={busy}
                  value={form.smtpPort}
                  onChange={event => patch({ smtpPort: event.target.value.replace(/[^0-9]/gu, '') })}
                />
              </div>
              <div className="tp-email-field">
                <label htmlFor={`${idPrefix}-smtp-sec`}>{t('emailSecurityLabel')}</label>
                <select
                  id={`${idPrefix}-smtp-sec`}
                  data-testid="email-smtp-security"
                  className="tp-email-select"
                  disabled={busy}
                  value={form.smtpSecurity}
                  onChange={event => changeSecurity('smtp', event.target.value as EmailSecurity)}
                >
                  <option value="ssl">{t('emailSecuritySsl')}</option>
                  <option value="starttls">{t('emailSecurityStarttls')}</option>
                  <option value="none">{t('emailSecurityNone')}</option>
                </select>
              </div>
            </div>
          </div>
        </div>

        <div className="tp-email-switch-row">
          <div className="tp-email-switch-text">
            <div className="tp-email-switch-label">{t('emailSelfSignedLabel')}</div>
            <div className="tp-email-switch-desc">{t('emailSelfSignedHint')}</div>
          </div>
          <Switch
            checked={form.allowSelfSigned}
            label={t('emailSelfSignedLabel')}
            disabled={busy}
            onChange={checked => patch({ allowSelfSigned: checked })}
          />
        </div>
      </section>

      {testResult ? (
        <div className="tp-email-test-panel" data-testid="email-test-result" role="status">
          <div className="tp-email-test-row">
            <span className="tp-email-test-badge" data-ok={testResult.pop3.ok ? 'true' : 'false'}>
              {t('emailTestPop3Label')}
            </span>
            <span className="tp-email-test-msg">{testResult.pop3.message}</span>
          </div>
          <div className="tp-email-test-row">
            <span className="tp-email-test-badge" data-ok={testResult.smtp.ok ? 'true' : 'false'}>
              {t('emailTestSmtpLabel')}
            </span>
            <span className="tp-email-test-msg">{testResult.smtp.message}</span>
          </div>
        </div>
      ) : null}

      {banner ? (
        <div
          className="tp-email-banner"
          data-tone={banner.tone}
          data-testid="email-settings-banner"
          role={banner.tone === 'error' ? 'alert' : 'status'}
        >
          {banner.text}
        </div>
      ) : null}

      <div className="tp-email-actions">
        <div className="tp-email-actions-main">
          <Button
            type="button"
            variant="outline"
            data-testid="email-test-btn"
            disabled={busy}
            onClick={() => { void handleTest() }}
          >
            {testing ? t('emailTestingConnection') : t('emailTestConnection')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            data-testid="email-save-btn"
            disabled={busy}
          >
            {saving ? t('emailSaving') : t('emailSave')}
          </Button>
        </div>

        {snapshot.configured ? (
          <Button
            type="button"
            variant="outline"
            className="tp-email-clear-btn"
            data-testid="email-clear-btn"
            disabled={busy}
            onClick={() => setClearModalOpen(true)}
          >
            {t('emailClear')}
          </Button>
        ) : null}
      </div>

      {clearModalOpen ? (
        <Modal
          open
          className="tp-toolbox-dialog tp-confirm-dialog"
          contentClassName="tp-toolbox-dialog-content"
          title={t('emailClearTitle')}
          description={t('emailClearDescription')}
          closeLabel={t('close')}
          showCloseButton={false}
          onClose={() => { if (!clearing) setClearModalOpen(false) }}
          footer={(
            <>
              <Button variant="outline" data-modal-autofocus disabled={clearing} onClick={() => setClearModalOpen(false)}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                className="tp-dialog-danger"
                data-testid="email-clear-confirm-btn"
                disabled={clearing}
                onClick={() => { void handleClear() }}
              >
                {clearing ? t('emailClearing') : t('emailClearConfirm')}
              </Button>
            </>
          )}
        >
          {null}
        </Modal>
      ) : null}
    </form>
  )
}
