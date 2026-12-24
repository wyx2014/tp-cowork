/**
 * Settings → Mail & Phone: Office Email configuration card.
 *
 * Security & UX invariants:
 * - Only collects mailbox email address and password; corporate incoming/SMTP endpoints,
 *   login username, and `allowSelfSigned: false` stay fixed on Host (with deployment/test overrides).
 * - Never reads back plaintext passwords; local input state is cleared immediately upon save.
 * - Preserves 20s connection test timeout, AbortController cancellation, and Cancel-autofocus clear confirmation.
 */
import * as React from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  EmailApi,
  EmailConfigSnapshot,
  EmailConnectionTestResult,
  SaveEmailConfigRequest,
  TestEmailConnectionRequest,
} from '../contracts/email.ts'
import type { T } from './types.ts'

export type EmailSettingsApi = Pick<EmailApi, 'getConfig' | 'saveConfig' | 'clearConfig' | 'testConnection'>

export interface EmailSettingsCardProps {
  api: EmailSettingsApi
  t: T
  highlighted?: boolean
  focusSeq?: number
  cardRef?: React.Ref<HTMLElement>
  skillDisabled?: boolean
  enablingSkill?: boolean
  onEnableSkill?: () => void
  onChanged?: () => void
  onReturnToDraft?: () => void
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message.trim()) {
    return error.message.trim()
  }
  return fallback
}

export function EmailSettingsCard({
  api,
  t,
  highlighted = false,
  focusSeq = 0,
  cardRef,
  skillDisabled = false,
  enablingSkill = false,
  onEnableSkill,
  onChanged,
  onReturnToDraft,
}: EmailSettingsCardProps) {
  const idPrefix = React.useId()
  const addressInputRef = React.useRef<HTMLInputElement | null>(null)
  const pendingFocusRef = React.useRef(0)
  const [snapshot, setSnapshot] = React.useState<EmailConfigSnapshot | null>(null)
  const [email, setEmail] = React.useState('')
  const [password, setPassword] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [clearing, setClearing] = React.useState(false)
  const [clearModalOpen, setClearModalOpen] = React.useState(false)
  const [banner, setBanner] = React.useState<{ tone: 'success' | 'error'; text: string; action?: 'return-to-draft' } | null>(null)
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
        setEmail(data.email)
        setPassword('')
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

  React.useEffect(() => {
    if (focusSeq > 0) pendingFocusRef.current = focusSeq
  }, [focusSeq])

  React.useEffect(() => {
    if (loading || !snapshot || pendingFocusRef.current === 0) return
    pendingFocusRef.current = 0
    const frame = requestAnimationFrame(() => {
      addressInputRef.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [loading, snapshot, focusSeq])

  const buildRequest = (): SaveEmailConfigRequest | null => {
    if (!snapshot) return null
    const trimmedEmail = email.trim()
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(trimmedEmail)) {
      setBanner({ tone: 'error', text: t('emailValidationAddress') })
      return null
    }
    if (!password && !snapshot.passwordConfigured) {
      setBanner({ tone: 'error', text: t('emailValidationPassword') })
      return null
    }
    return {
      email: trimmedEmail,
      ...(password ? { password } : {}),
    }
  }

  const handleTest = async () => {
    const request: TestEmailConnectionRequest | null = buildRequest()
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

  const handleSave = async () => {
    const request = buildRequest()
    if (!request) return
    setSaving(true)
    setBanner(null)
    try {
      const next = await api.saveConfig(request)
      if (!mountedRef.current) return
      setSnapshot(next)
      setEmail(next.email)
      setPassword('')
      setBanner({ tone: 'success', text: t('emailSavedToast'), ...(onReturnToDraft ? { action: 'return-to-draft' as const } : {}) })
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
      setEmail(next.email)
      setPassword('')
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

  const busy = loading || saving || testing || clearing
  const addressId = `${idPrefix}-email-address`
  const passwordId = `${idPrefix}-email-password`

  return (
    <section
      ref={cardRef}
      className="tp-mp-card"
      data-testid="mail-settings-card"
      data-highlighted={highlighted ? 'true' : undefined}
      aria-labelledby={`${idPrefix}-title`}
    >
      <header className="tp-mp-card-header">
        <div className="tp-mp-card-heading">
          <h2 id={`${idPrefix}-title`} className="tp-mp-card-title">{t('mailCardTitle')}</h2>
          <p className="tp-mp-card-desc">{t('mailCardSubtitle')}</p>
        </div>
        {snapshot ? (
          <span
            className="tp-mp-pill"
            data-tone={snapshot.configured ? 'ready' : 'idle'}
            data-configured={snapshot.configured ? 'true' : 'false'}
            data-testid="email-status-pill"
          >
            <span className="tp-mp-pill-dot" aria-hidden="true" />
            {snapshot.configured ? t('emailConfiguredStatus') : t('emailNotConfiguredStatus')}
          </span>
        ) : null}
      </header>

      <div className="tp-mp-card-body">
        {skillDisabled ? (
          <div className="tp-mp-banner" data-tone="warn" data-testid="email-skill-disabled-banner" role="status">
            <span>{t('mailSkillDisabledNotice')}</span>
            {onEnableSkill ? (
              <button
                type="button"
                className="tp-mp-btn tp-mp-btn-outline tp-mp-btn-sm"
                data-testid="email-skill-enable-btn"
                disabled={enablingSkill}
                onClick={onEnableSkill}
              >
                {enablingSkill ? t('mailPhoneEnablingSkill') : t('mailPhoneEnableSkill')}
              </button>
            ) : null}
          </div>
        ) : null}

        {loading ? (
          <p className="tp-mp-loading" role="status">{t('loading')}</p>
        ) : loadError || !snapshot ? (
          <div className="tp-mp-banner" data-tone="error" role="alert">{loadError ?? t('emailLoadFailed')}</div>
        ) : (
          <form
            className="tp-mp-form"
            noValidate
            aria-busy={busy}
            onSubmit={event => {
              event.preventDefault()
              if (!busy) void handleSave()
            }}
          >
            {snapshot.accountClearedNotice ? (
              <div className="tp-mp-banner" data-tone="info" data-testid="email-account-cleared-notice" role="status">
                {t('emailAccountClearedNotice')}
              </div>
            ) : null}

            <div className="tp-mp-grid-2">
              <div className="tp-mp-field">
                <label htmlFor={addressId}>{t('emailAddressLabel')}</label>
                <input
                  ref={addressInputRef}
                  id={addressId}
                  className="tp-mp-input"
                  data-testid="email-address"
                  type="email"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={320}
                  disabled={busy}
                  value={email}
                  placeholder={snapshot.emailDomainHint ? `name@${snapshot.emailDomainHint}` : t('emailAddressPlaceholder')}
                  onChange={event => { setEmail(event.target.value); setBanner(null) }}
                />
              </div>

              <div className="tp-mp-field">
                <label htmlFor={passwordId}>{t('emailPasswordLabel')}</label>
                <input
                  id={passwordId}
                  className="tp-mp-input"
                  data-testid="email-password"
                  type="password"
                  autoComplete="new-password"
                  maxLength={4096}
                  disabled={busy}
                  value={password}
                  placeholder={snapshot.passwordConfigured ? t('emailPasswordSavedPlaceholder') : t('emailPasswordPlaceholder')}
                  onChange={event => { setPassword(event.target.value); setBanner(null) }}
                />
              </div>
            </div>

            <p className="tp-mp-hint">{t('emailSecurityNote')}</p>

            <div className="tp-mp-actions">
              <div className="tp-mp-actions-main">
                <button
                  type="submit"
                  className="tp-mp-btn tp-mp-btn-primary"
                  data-testid="email-save-btn"
                  disabled={busy}
                >
                  {saving ? t('emailSaving') : t('emailSave')}
                </button>
                <button
                  type="button"
                  className="tp-mp-btn tp-mp-btn-outline"
                  data-testid="email-test-btn"
                  disabled={busy}
                  onClick={() => { void handleTest() }}
                >
                  {testing ? t('emailTestingConnection') : t('emailTestConnection')}
                </button>
              </div>

              <button
                type="button"
                className="tp-mp-btn tp-mp-btn-danger"
                data-testid="email-clear-btn"
                disabled={busy || !snapshot.configured}
                onClick={() => setClearModalOpen(true)}
              >
                {t('emailClear')}
              </button>
            </div>

            {(testResult || banner) ? (
              <div className="tp-mp-feedback">
                {testResult ? (
                  <div className="tp-mp-test-panel" data-testid="email-test-result" role="status">
                    <div className="tp-mp-test-row">
                      <span className="tp-mp-test-badge" data-ok={testResult.incoming.ok ? 'true' : 'false'}>
                        {t('emailTestIncomingLabel')}
                      </span>
                      <span className="tp-mp-test-msg">{testResult.incoming.message}</span>
                    </div>
                    <div className="tp-mp-test-row">
                      <span className="tp-mp-test-badge" data-ok={testResult.smtp.ok ? 'true' : 'false'}>
                        {t('emailTestOutgoingLabel')}
                      </span>
                      <span className="tp-mp-test-msg">{testResult.smtp.message}</span>
                    </div>
                  </div>
                ) : null}

                {banner ? (
                  <div
                    className="tp-mp-banner"
                    data-tone={banner.tone}
                    data-testid="email-settings-banner"
                    role={banner.tone === 'error' ? 'alert' : 'status'}
                  >
                    <span>{banner.text}</span>
                    {banner.action === 'return-to-draft' && onReturnToDraft ? (
                      <button
                        type="button"
                        className="tp-mp-btn tp-mp-btn-return tp-mp-btn-sm"
                        data-testid="email-return-continue-btn"
                        onClick={onReturnToDraft}
                      >
                        {t('emailReturnAndContinue')}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </form>
        )}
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
    </section>
  )
}
