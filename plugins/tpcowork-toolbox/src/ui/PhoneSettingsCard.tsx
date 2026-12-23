/**
 * Settings → Mail & Phone: Office Phone configuration card (Cisco / Yealink).
 *
 * Preserves existing local phone storage (`call-phone.json` + DSH credentials),
 * preview matching, legacy directory import, and zero-network save semantics verbatim.
 */
import * as React from 'react'
import type { CallSetup as Setup, CallSetupRequest, PhoneType, SaveCallSetup } from '../contracts/call.ts'
import type { SkillsClientApi } from '../client/remote.ts'
import type { T } from './types.ts'

export interface PhoneSettingsApi {
  callSetup: SkillsClientApi['callSetup']
  saveCallSetup: SkillsClientApi['saveCallSetup']
}

export interface PhoneSettingsCardProps {
  api: PhoneSettingsApi
  t: T
  highlighted?: boolean
  focusSeq?: number
  cardRef?: React.Ref<HTMLElement>
  skillDisabled?: boolean
  enablingSkill?: boolean
  onEnableSkill?: () => void
  onChanged?: () => void
}

function phoneStatusOf(setup: Setup, t: T): { tone: 'ready' | 'warn' | 'idle'; label: string } {
  if (setup.type === 'cisco') {
    if (setup.issues.length > 0) return { tone: 'warn', label: t('phoneStatusCiscoUnconfigured') }
    if (setup.confirmed) return { tone: 'ready', label: t('phoneStatusCiscoReady') }
    return { tone: 'idle', label: t('phoneStatusCiscoPending') }
  }
  if (setup.confirmed && setup.issues.length === 0 && setup.caller) {
    return { tone: 'ready', label: t('phoneStatusYealinkReady', { caller: setup.caller }) }
  }
  return { tone: 'idle', label: t('phoneStatusYealinkUnconfigured') }
}

export function PhoneSettingsCard({
  api,
  t,
  highlighted = false,
  focusSeq = 0,
  cardRef,
  skillDisabled = false,
  enablingSkill = false,
  onEnableSkill,
  onChanged,
}: PhoneSettingsCardProps) {
  const idPrefix = React.useId()
  const ciscoBtnRef = React.useRef<HTMLButtonElement | null>(null)
  const yealinkBtnRef = React.useRef<HTMLButtonElement | null>(null)
  const callerInputRef = React.useRef<HTMLInputElement | null>(null)
  const pendingFocusRef = React.useRef(0)

  const [setup, setSetup] = React.useState<Setup | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const [saved, setSaved] = React.useState(false)
  const [username, setUsername] = React.useState('')
  const [password, setPassword] = React.useState('')
  const generation = React.useRef(0)

  React.useEffect(() => {
    const id = ++generation.current
    setLoading(true)
    setFailed(false)
    void api.callSetup({}).then(
      value => { if (generation.current === id) setSetup(value) },
      () => { if (generation.current === id) setFailed(true) },
    ).finally(() => {
      if (generation.current === id) setLoading(false)
    })
    return () => { generation.current++ }
  }, [api])

  React.useEffect(() => {
    if (focusSeq > 0) pendingFocusRef.current = focusSeq
  }, [focusSeq])

  React.useEffect(() => {
    if (loading || !setup || pendingFocusRef.current === 0) return
    pendingFocusRef.current = 0
    const frame = requestAnimationFrame(() => {
      if (setup.type === 'yealink' && callerInputRef.current) {
        callerInputRef.current.focus({ preventScroll: true })
      } else {
        ;(setup.type === 'cisco' ? ciscoBtnRef.current : yealinkBtnRef.current)?.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [loading, setup, focusSeq])

  const patch = (value: Partial<Setup>) => {
    setSetup(previous => previous && { ...previous, ...value, confirmed: false, issues: [] })
    setSaved(false)
    setFailed(false)
  }

  const preview = async (request: CallSetupRequest) => {
    const id = ++generation.current
    setBusy(true)
    setFailed(false)
    setSaved(false)
    try {
      const value = await api.callSetup(request)
      if (generation.current === id) setSetup(value)
    } catch {
      if (generation.current === id) setFailed(true)
    } finally {
      if (generation.current === id) setBusy(false)
    }
  }

  const selectType = (type: PhoneType) => {
    if (!setup || setup.type === type || busy) return
    setUsername('')
    setPassword('')
    void preview({ type })
  }

  const save = async () => {
    if (!setup) return
    const request: SaveCallSetup = setup.type === 'cisco'
      ? { type: 'cisco' }
      : {
          type: 'yealink',
          caller: setup.caller,
          sourceDirectory: setup.sourceDirectory,
          phoneUrl: setup.phoneUrl,
          pbx: setup.pbx,
          outgoingPrefix: setup.outgoingPrefix,
          ...(username ? { username } : {}),
          ...(password ? { password } : {}),
        }
    const id = ++generation.current
    setBusy(true)
    setFailed(false)
    setSaved(false)
    try {
      const value = await api.saveCallSetup(request)
      if (generation.current !== id) return
      setSetup(value)
      if (value.confirmed) {
        setUsername('')
        setPassword('')
        setSaved(true)
        onChanged?.()
      }
    } catch {
      if (generation.current === id) setFailed(true)
    } finally {
      if (generation.current === id) setBusy(false)
    }
  }

  const pending = loading || busy
  const status = setup ? phoneStatusOf(setup, t) : null
  const callerId = `${idPrefix}-caller`
  const callerHintId = `${idPrefix}-caller-hint`
  const usernameId = `${idPrefix}-username`
  const passwordId = `${idPrefix}-password`
  const phoneUrlId = `${idPrefix}-phone-url`
  const phoneUrlHintId = `${idPrefix}-phone-url-hint`
  const pbxId = `${idPrefix}-pbx`
  const prefixId = `${idPrefix}-prefix`
  const sourceId = `${idPrefix}-source`
  const sourceHintId = `${idPrefix}-source-hint`
  const saveDisabled = pending || !setup || (setup.type === 'yealink' && !/^\d{4}$/.test(setup.caller))

  return (
    <section
      ref={cardRef}
      className="tp-mp-card"
      data-testid="phone-settings-card"
      data-highlighted={highlighted ? 'true' : undefined}
      aria-labelledby={`${idPrefix}-title`}
    >
      <header className="tp-mp-card-header">
        <div className="tp-mp-card-heading">
          <h2 id={`${idPrefix}-title`} className="tp-mp-card-title">{t('phoneCardTitle')}</h2>
          <p className="tp-mp-card-desc">{t('phoneCardSubtitle')}</p>
        </div>
        {status ? (
          <span className="tp-mp-pill" data-tone={status.tone} data-testid="phone-status-pill">
            <span className="tp-mp-pill-dot" aria-hidden="true" />
            {status.label}
          </span>
        ) : null}
      </header>

      <div className="tp-mp-card-body">
        {skillDisabled ? (
          <div className="tp-mp-banner" data-tone="warn" data-testid="phone-skill-disabled-banner" role="status">
            <span>{t('phoneSkillDisabledNotice')}</span>
            {onEnableSkill ? (
              <button
                type="button"
                className="tp-mp-btn tp-mp-btn-outline tp-mp-btn-sm"
                data-testid="phone-skill-enable-btn"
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
        ) : !setup ? (
          <div className="tp-mp-banner" data-tone="error" role="alert">{t('callFailure')}</div>
        ) : (
          <form
            className="tp-mp-form"
            aria-busy={pending}
            onSubmit={event => {
              event.preventDefault()
              if (!saveDisabled) void save()
            }}
            onInvalidCapture={event => {
              const details = (event.target as HTMLElement).closest('details')
              if (details) details.open = true
            }}
          >
            <div className="tp-mp-segment-row">
              <span id={`${idPrefix}-type-label`} className="tp-mp-segment-label">{t('callType')}</span>
              <div
                className="tp-mp-segment"
                role="radiogroup"
                aria-labelledby={`${idPrefix}-type-label`}
                onKeyDown={event => {
                  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                    event.preventDefault()
                    const next: PhoneType = setup.type === 'cisco' ? 'yealink' : 'cisco'
                    selectType(next)
                    ;(next === 'cisco' ? ciscoBtnRef.current : yealinkBtnRef.current)?.focus()
                  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                    event.preventDefault()
                    const next: PhoneType = setup.type === 'cisco' ? 'yealink' : 'cisco'
                    selectType(next)
                    ;(next === 'cisco' ? ciscoBtnRef.current : yealinkBtnRef.current)?.focus()
                  }
                }}
              >
                <button
                  ref={ciscoBtnRef}
                  type="button"
                  role="radio"
                  className="tp-mp-segment-btn"
                  data-testid="phone-type-cisco"
                  aria-checked={setup.type === 'cisco'}
                  tabIndex={setup.type === 'cisco' ? 0 : -1}
                  disabled={pending}
                  onClick={() => selectType('cisco')}
                >
                  {t('callTypeCisco')}
                </button>
                <button
                  ref={yealinkBtnRef}
                  type="button"
                  role="radio"
                  className="tp-mp-segment-btn"
                  data-testid="phone-type-yealink"
                  aria-checked={setup.type === 'yealink'}
                  tabIndex={setup.type === 'yealink' ? 0 : -1}
                  disabled={pending}
                  onClick={() => selectType('yealink')}
                >
                  {t('callTypeYealink')}
                </button>
              </div>
            </div>

            {setup.type === 'cisco' ? (
              <p className="tp-mp-note">{t('callCiscoHint')}</p>
            ) : (
              <>
                <div className="tp-mp-field">
                  <label htmlFor={callerId}>{t('callCaller')}</label>
                  <div className="tp-mp-extension-row">
                    <input
                      ref={callerInputRef}
                      id={callerId}
                      className="tp-mp-input tp-mp-extension-input"
                      data-testid="call-caller"
                      inputMode="numeric"
                      autoComplete="off"
                      required
                      pattern="[0-9]{4}"
                      maxLength={4}
                      disabled={pending}
                      aria-describedby={callerHintId}
                      value={setup.caller}
                      placeholder="1234"
                      onChange={event => patch({ caller: event.target.value, phoneUrl: '' })}
                    />
                    <button
                      type="button"
                      className="tp-mp-btn tp-mp-btn-outline"
                      data-testid="call-match-btn"
                      disabled={pending || !/^\d{4}$/.test(setup.caller)}
                      onClick={() => { void preview({ type: 'yealink', caller: setup.caller, sourceDirectory: setup.sourceDirectory }) }}
                    >
                      {t('callMatch')}
                    </button>
                    {setup.phoneUrl ? (
                      <span className="tp-mp-matched-chip" data-testid="call-matched-phone">
                        {setup.caller} → {setup.phoneUrl}
                      </span>
                    ) : null}
                  </div>
                  <p id={callerHintId} className="tp-mp-field-hint">{t('callCallerHint')}</p>
                </div>

                {(!setup.usernameConfigured || !setup.passwordConfigured) ? (
                  <p className="tp-mp-hint">{t('callCredentialHint')}</p>
                ) : null}

                <div className="tp-mp-grid-2">
                  <div className="tp-mp-field">
                    <label htmlFor={usernameId}>{t('callUsername')}</label>
                    <input
                      id={usernameId}
                      className="tp-mp-input"
                      data-testid="call-username"
                      autoComplete="off"
                      maxLength={255}
                      disabled={pending}
                      value={username}
                      placeholder={setup.usernameConfigured ? t('callCredentialSaved') : ''}
                      onChange={event => { setUsername(event.target.value); setSaved(false) }}
                    />
                  </div>

                  <div className="tp-mp-field">
                    <label htmlFor={passwordId}>{t('callPassword')}</label>
                    <input
                      id={passwordId}
                      className="tp-mp-input"
                      data-testid="call-password"
                      type="password"
                      autoComplete="new-password"
                      maxLength={1024}
                      disabled={pending}
                      value={password}
                      placeholder={setup.passwordConfigured ? t('callCredentialSaved') : ''}
                      onChange={event => { setPassword(event.target.value); setSaved(false) }}
                    />
                  </div>
                </div>

                <details className="tp-mp-details">
                  <summary>{t('callAdvanced')}</summary>
                  <div className="tp-mp-details-body">
                    <div className="tp-mp-field">
                      <label htmlFor={phoneUrlId}>{t('callPhone')}</label>
                      <input
                        id={phoneUrlId}
                        className="tp-mp-input"
                        type="url"
                        disabled={pending}
                        aria-describedby={phoneUrlHintId}
                        value={setup.phoneUrl}
                        placeholder="https://192.168.1.100"
                        onChange={event => patch({ phoneUrl: event.target.value })}
                      />
                      <p id={phoneUrlHintId} className="tp-mp-field-hint">{t('callPhoneHint')}</p>
                    </div>

                    <div className="tp-mp-grid-2">
                      <div className="tp-mp-field">
                        <label htmlFor={pbxId}>{t('callPbx')}</label>
                        <input
                          id={pbxId}
                          className="tp-mp-input"
                          disabled={pending}
                          value={setup.pbx}
                          onChange={event => patch({ pbx: event.target.value })}
                        />
                      </div>

                      <div className="tp-mp-field">
                        <label htmlFor={prefixId}>{t('callPrefix')}</label>
                        <input
                          id={prefixId}
                          className="tp-mp-input"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          disabled={pending}
                          value={setup.outgoingPrefix}
                          onChange={event => patch({ outgoingPrefix: event.target.value })}
                        />
                      </div>
                    </div>

                    <div className="tp-mp-field">
                      <label htmlFor={sourceId}>{t('callSource')}</label>
                      <div className="tp-mp-directory-row">
                        <input
                          id={sourceId}
                          className="tp-mp-input"
                          disabled={pending}
                          aria-describedby={sourceHintId}
                          value={setup.sourceDirectory}
                          onChange={event => patch({ sourceDirectory: event.target.value })}
                        />
                        <button
                          type="button"
                          className="tp-mp-btn tp-mp-btn-outline"
                          data-testid="call-import-btn"
                          disabled={pending}
                          onClick={() => { void preview({ type: 'yealink', sourceDirectory: setup.sourceDirectory }) }}
                        >
                          {t('callImport')}
                        </button>
                      </div>
                      <p id={sourceHintId} className="tp-mp-field-hint">{t('callSourceHint')}</p>
                    </div>
                  </div>
                </details>
              </>
            )}

            <div className="tp-mp-actions">
              <div className="tp-mp-actions-main">
                <button
                  type="submit"
                  className="tp-mp-btn tp-mp-btn-primary"
                  data-testid="phone-save-btn"
                  disabled={saveDisabled}
                >
                  {busy ? t('saving') : t('callSave')}
                </button>
              </div>
              <p className="tp-mp-actions-hint">{t('callReadyHint')}</p>
            </div>

            {(failed || saved || setup.issues.length > 0) ? (
              <div className="tp-mp-feedback">
                {failed ? (
                  <div className="tp-mp-banner" data-tone="error" role="alert">{t('callFailure')}</div>
                ) : null}
                {saved ? (
                  <div className="tp-mp-banner" data-tone="success" data-testid="phone-settings-banner" role="status">
                    {t(setup.type === 'cisco' ? 'callCiscoSaved' : 'callConfigured')}
                  </div>
                ) : null}
                {setup.issues.length > 0 ? (
                  <ul className="tp-mp-issues" data-testid="phone-issues" role="status">
                    {setup.issues.map(issue => <li key={issue}>{issue}</li>)}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </form>
        )}
      </div>
    </section>
  )
}
