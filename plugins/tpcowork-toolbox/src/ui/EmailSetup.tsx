/**
 * Built-in "Office Email" skill configuration page, mirroring CallSetup's ToolboxEditor layout.
 *
 * Security & UX invariants:
 * - Only collects mailbox email address and password; corporate IMAP/POP3 and SMTP endpoints,
 *   login username, and `allowSelfSigned: false` are fixed on Host (with deployment/test overrides).
 * - Never reads back plaintext passwords; local input state is cleared immediately upon save.
 * - Displays no internal version numbers or status timestamps next to headings.
 */
import * as React from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  EmailConfigSnapshot,
  EmailConnectionTestResult,
  SaveEmailConfigRequest,
  TestEmailConnectionRequest,
} from '../contracts/email.ts'
import { EditorField, ToolboxEditor } from './Editor.tsx'
import type { SectionProps } from './shared.tsx'

export type EmailSetupProps = Pick<SectionProps, 'actions' | 't'> & {
  onClose(): void
  returnFocusId: string
  returnScrollTop: number
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message.trim()) {
    return error.message.trim()
  }
  return fallback
}

export function EmailSetup({ actions, t, onClose, returnFocusId, returnScrollTop }: EmailSetupProps) {
  const [snapshot, setSnapshot] = React.useState<EmailConfigSnapshot | null>(null)
  const [email, setEmail] = React.useState('')
  const [password, setPassword] = React.useState('')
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
    void actions.emailGetConfig().then(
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
  }, [actions.emailGetConfig, t])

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
      const result = await actions.emailTestConnection(request, controller.signal)
      if (!mountedRef.current || controller.signal.aborted) return
      setTestResult(result)
      setBanner({
        tone: result.ok ? 'success' : 'error',
        text: result.ok
          ? (result.incoming.protocol === 'imap' ? t('emailTestAllOk') : t('emailTestPop3AllOk'))
          : t('emailTestPartialFail'),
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
      const next = await actions.emailSaveConfig(request)
      if (!mountedRef.current) return
      setSnapshot(next)
      setEmail(next.email)
      setPassword('')
      setBanner({ tone: 'success', text: t('emailSavedToast') })
      await actions.refreshSkills()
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
      const next = await actions.emailClearConfig()
      if (!mountedRef.current) return
      setSnapshot(next)
      setEmail(next.email)
      setPassword('')
      setClearModalOpen(false)
      setBanner({ tone: 'success', text: t('emailClearedToast') })
      await actions.refreshSkills()
    } catch (error) {
      if (!mountedRef.current) return
      setBanner({ tone: 'error', text: errorMessageOf(error, t('emailClearFailed')) })
    } finally {
      if (mountedRef.current) setClearing(false)
    }
  }

  const busy = loading || saving || testing || clearing

  const feedback = (testResult || banner) ? (
    <div className="tp-email-feedback-stack">
      {testResult ? (
        <div className="tp-email-test-panel" data-testid="email-test-result" role="status">
          <div className="tp-email-test-row">
            <span className="tp-email-test-badge" data-ok={testResult.incoming.ok ? 'true' : 'false'}>
              {testResult.incoming.protocol === 'imap' ? t('emailTestImapLabel') : t('emailTestPop3Label')}
            </span>
            <span className="tp-email-test-msg">{testResult.incoming.message}</span>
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
    </div>
  ) : undefined

  return (
    <div data-testid="email-setup-page">
      <ToolboxEditor
        title={t('emailSetupTitle')}
        subtitle={t('emailSetupSubtitle')}
        section="skills"
        className="tp-email-editor"
        noValidate
        t={t}
        pending={busy}
        disabled={!snapshot}
        onClose={onClose}
        onSubmit={() => { void handleSave() }}
        returnFocusId={returnFocusId}
        returnScrollTop={returnScrollTop}
        toolbarActions={(
          <>
            <button type="button" disabled={busy} onClick={onClose}>{t('cancel')}</button>
            <button
              type="submit"
              className="tp-toolbox-primary"
              data-testid="email-save-btn"
              disabled={busy || !snapshot}
            >
              {saving ? t('emailSaving') : t('emailSave')}
            </button>
          </>
        )}
        feedback={feedback}
      >
        {loading ? (
          <p role="status">{t('loading')}</p>
        ) : loadError || !snapshot ? (
          <div className="tp-email-banner" data-tone="error" role="alert">{loadError ?? t('emailLoadFailed')}</div>
        ) : (
          <>
            {snapshot.accountClearedNotice ? (
              <div className="tp-email-banner" data-tone="info" data-testid="email-account-cleared-notice" role="status">
                {t('emailAccountClearedNotice')}
              </div>
            ) : null}

            <EditorField label={t('emailAddressLabel')}>
              <input
                data-testid="email-address"
                type="email"
                autoComplete="off"
                spellCheck={false}
                maxLength={320}
                value={email}
                placeholder={snapshot.emailDomainHint ? `name@${snapshot.emailDomainHint}` : t('emailAddressPlaceholder')}
                onChange={event => { setEmail(event.target.value); setBanner(null) }}
              />
            </EditorField>

            <EditorField
              label={t('emailPasswordLabel')}
              {...(snapshot.passwordConfigured ? { hint: t('emailPasswordSavedHint') } : {})}
            >
              <input
                data-testid="email-password"
                type="password"
                autoComplete="new-password"
                maxLength={4096}
                value={password}
                placeholder={snapshot.passwordConfigured ? t('emailPasswordSavedPlaceholder') : t('emailPasswordPlaceholder')}
                onChange={event => { setPassword(event.target.value); setBanner(null) }}
              />
            </EditorField>

            <div className="tp-email-inline-actions">
              <div className="tp-email-inline-actions-left">
                <button
                  type="button"
                  className="tp-email-outline"
                  data-testid="email-test-btn"
                  disabled={busy}
                  onClick={() => { void handleTest() }}
                >
                  {testing ? t('emailTestingConnection') : t('emailTestConnection')}
                </button>
                <span
                  className="tp-email-status-pill"
                  data-configured={snapshot.configured ? 'true' : 'false'}
                  data-testid="email-status-pill"
                >
                  <span className="tp-email-status-dot" aria-hidden="true" />
                  {snapshot.configured ? t('emailSavedStatus') : t('emailNotConfiguredStatus')}
                </span>
              </div>

              <button
                type="button"
                className="tp-email-clear-btn"
                data-testid="email-clear-btn"
                disabled={busy || !snapshot.configured}
                onClick={() => setClearModalOpen(true)}
              >
                {t('emailClear')}
              </button>
            </div>
          </>
        )}
      </ToolboxEditor>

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
    </div>
  )
}
