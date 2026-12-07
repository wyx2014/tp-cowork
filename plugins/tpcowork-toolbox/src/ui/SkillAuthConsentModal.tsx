/** In-app confirmation modal for local/unverified skill authentication requests. */
import * as React from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type {
  SkillAuthConsentDecision,
  SkillAuthConsentRequest,
  SkillAuthTrustStatus,
} from '../contracts/index.ts'
import { skillAuthConsentFrameSchema } from '../host/tpcoworkhub/remote.ts'
import type { UiKey } from './locales.ts'

export interface SkillAuthConsentState {
  requests: SkillAuthConsentRequest[]
}

const RETRY_FIRST_MS = 1000
const RETRY_LONGEST_MS = 30000

/** Watches the Host's pending Skill Auth consent stream across reconnections. */
export class SkillAuthConsentWatch {
  readonly state = createSnapshotStore<SkillAuthConsentState>({ requests: [] })
  private stream: ReturnType<ClientRemote['$stream']> | undefined
  private pumping: Promise<void> | undefined
  private replacement: Promise<void> = Promise.resolve()
  private stopped = false
  private retry: ReturnType<typeof setTimeout> | undefined
  private retryDelay = RETRY_FIRST_MS

  constructor(private readonly remote: Pick<ClientRemote, '$stream' | 'toolboxTpcoworkHub'>) {
    this.reconnect()
  }

  reconnect(): void {
    clearTimeout(this.retry)
    this.replacement = this.replacement.then(async () => {
      const previous = this.stream
      this.stream = undefined
      await previous?.dispose()
      await this.pumping
      if (this.stopped) return
      if (typeof this.remote.toolboxTpcoworkHub?.watchSkillAuthConsents !== 'function') return
      const stream = this.remote.$stream({
        name: 'skill auth consents',
        open: signal => this.remote.toolboxTpcoworkHub.watchSkillAuthConsents(signal),
        ended: () => new Error('skill auth consent stream ended'),
      })
      this.stream = stream
      this.pumping = this.pump(stream)
    }).catch(() => {
      if (!this.stopped) this.state.set({ requests: [] })
    })
  }

  private async pump(stream: NonNullable<SkillAuthConsentWatch['stream']>): Promise<void> {
    try {
      for await (const frame of stream) {
        const parsed = skillAuthConsentFrameSchema.parse(frame.value)
        if (this.stopped || this.stream !== stream) return
        frame.accept()
        this.retryDelay = RETRY_FIRST_MS
        this.state.set({ requests: parsed.requests })
      }
    } catch { /* stream interrupted; retry below */ }
    this.lost(stream)
  }

  private lost(stream: NonNullable<SkillAuthConsentWatch['stream']>): void {
    if (this.stopped || this.stream !== stream) return
    this.state.set({ requests: [] })
    this.retry = setTimeout(() => { this.reconnect() }, this.retryDelay)
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_LONGEST_MS)
  }

  async dispose(): Promise<void> {
    this.stopped = true
    clearTimeout(this.retry)
    this.state.set({ requests: [] })
    await this.replacement
    await this.stream?.dispose()
    await this.pumping
  }
}

export interface SkillAuthConsentInjected {
  hooks: { consent: HostObservable<SkillAuthConsentState> }
  resolveConsent(request: { id: string; decision: SkillAuthConsentDecision }): Promise<{ resolved: boolean }>
}

export type SkillAuthConsentModalProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'tpcowork.toolbox'>
  & InjectFace<SkillAuthConsentInjected>

function statusLabelKey(status: SkillAuthTrustStatus): UiKey {
  switch (status) {
    case 'local': return 'skillAuthStatusLocal'
    case 'modified': return 'skillAuthStatusModified'
    case 'pending': return 'skillAuthStatusPending'
    case 'revoked': return 'skillAuthStatusRevoked'
    case 'unapproved': return 'skillAuthStatusUnapproved'
    case 'unattributed': return 'skillAuthStatusUnattributed'
  }
}

function injectModeLabelKey(mode: 'header' | 'query' | 'jsonBody'): UiKey {
  switch (mode) {
    case 'header': return 'skillAuthInjectHeader'
    case 'query': return 'skillAuthInjectQuery'
    case 'jsonBody': return 'skillAuthInjectJsonBody'
  }
}

export function SkillAuthConsentModal({ useConsent, resolveConsent, t }: SkillAuthConsentModalProps) {
  const requests = useConsent(state => state.requests)
  const active = requests[0]
  const [busyId, setBusyId] = React.useState<string | null>(null)
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null)

  React.useEffect(() => {
    setErrorMsg(null)
    if (!active || busyId !== active.id) setBusyId(null)
  }, [active?.id])

  if (!active) return null
  const busy = busyId === active.id
  const remaining = requests.length - 1

  const respond = (decision: SkillAuthConsentDecision) => {
    if (busy) return
    setBusyId(active.id)
    setErrorMsg(null)
    void resolveConsent({ id: active.id, decision }).catch(() => {
      setBusyId(null)
      setErrorMsg(t('failed'))
    })
  }

  return (
    <Modal
      open
      className="tp-toolbox-dialog tp-confirm-dialog tp-skill-auth-consent-dialog"
      contentClassName="tp-toolbox-dialog-content"
      title={t('skillAuthConsentTitle')}
      description={t('skillAuthConsentDescription')}
      closeLabel={t('skillAuthDeny')}
      showCloseButton={false}
      onClose={() => { if (!busy) respond('deny') }}
      footer={
        <>
          <Button
            variant="outline"
            data-modal-autofocus
            data-testid="skill-auth-deny"
            disabled={busy}
            onClick={() => respond('deny')}
          >
            {t('skillAuthDeny')}
          </Button>
          <Button
            variant="outline"
            data-testid="skill-auth-allow-session"
            disabled={busy}
            onClick={() => respond('allow-session')}
          >
            {t('skillAuthAllowSession')}
          </Button>
          {active.canAllowAlways && (
            <Button
              variant="primary"
              data-testid="skill-auth-allow-always"
              disabled={busy}
              onClick={() => respond('allow-always')}
            >
              {t('skillAuthAllowAlways')}
            </Button>
          )}
        </>
      }
    >
      <div className="tp-skill-auth-consent-body" data-testid="skill-auth-consent-modal">
        <dl className="tp-skill-auth-consent-facts">
          <div>
            <dt>{t('skillAuthConsentSkills')}</dt>
            <dd>
              <ul className="tp-skill-auth-skill-list">
                {active.skills.map((skill, index) => (
                  <li key={`${skill.name}-${index}`}>
                    <span className="tp-skill-auth-skill-name">{skill.name}</span>
                    <span className="tp-toolbox-badge" data-skill-auth-status={skill.status}>
                      {t(statusLabelKey(skill.status))}
                    </span>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
          <div>
            <dt>{t('skillAuthConsentTarget')}</dt>
            <dd>
              <div className="tp-skill-auth-target-label">{active.targetLabel}</div>
              <code className="tp-skill-auth-target-url">{active.targetUrl}</code>
            </dd>
          </div>
          <div>
            <dt>{t('skillAuthConsentInject')}</dt>
            <dd>{active.injectModes.map(mode => t(injectModeLabelKey(mode))).join(' / ')}</dd>
          </div>
        </dl>
        <p className="tp-skill-auth-consent-note">{t('skillAuthConsentSecurityNote')}</p>
        {remaining > 0 && (
          <p className="tp-skill-auth-consent-queue">{t('skillAuthConsentRemaining', { count: remaining })}</p>
        )}
        {errorMsg && <p role="alert">{errorMsg}</p>}
      </div>
    </Modal>
  )
}
