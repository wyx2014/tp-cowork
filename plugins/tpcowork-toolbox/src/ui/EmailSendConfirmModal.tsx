/**
 * Client hard-confirmation overlay for outgoing SMTP emails.
 *
 * Security invariants:
 * - Mounted globally on `shell.overlay` so any send request immediately prompts the user.
 * - Focus always starts on "Cancel" (`data-modal-autofocus`); Esc and backdrop dismissal cancel.
 * - Never provides a "remember / don't ask again" bypass toggle.
 * - Streams pending requests from Host `toolboxEmail.watchSendConfirmations` with auto-reconnect.
 */
import * as React from 'react'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { EmailSendConfirmationRequest } from '../contracts/email.ts'
import { emailSendConfirmationFrameSchema } from '../host/email/remote.ts'
import type { T } from './types.ts'

const RETRY_FIRST_MS = 1_000
const RETRY_LONGEST_MS = 30_000

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export class EmailSendConfirmWatch {
  readonly state: ObservableSnapshot<readonly EmailSendConfirmationRequest[]>
  private readonly store = createSnapshotStore<readonly EmailSendConfirmationRequest[]>([])
  private stream: ReturnType<ClientRemote['$stream']> | undefined
  private pumping: Promise<void> | undefined
  private replacement: Promise<void> = Promise.resolve()
  private stopped = false
  private retry: ReturnType<typeof setTimeout> | undefined
  private retryDelay = RETRY_FIRST_MS
  private readonly seenIds = new Set<string>()

  constructor(
    private readonly remote: Pick<ClientRemote, '$stream' | 'toolboxEmail'>,
    private readonly onNewRequest?: (request: EmailSendConfirmationRequest) => void,
  ) {
    this.state = this.store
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
      const stream = this.remote.$stream({
        name: 'toolbox email send confirmations',
        open: signal => this.remote.toolboxEmail.watchSendConfirmations(signal),
        ended: () => new Error('email send confirmation stream ended'),
      })
      this.stream = stream
      this.pumping = this.pump(stream)
    }).catch(() => undefined)
  }

  private async pump(stream: NonNullable<EmailSendConfirmWatch['stream']>): Promise<void> {
    try {
      for await (const frame of stream) {
        const parsed = emailSendConfirmationFrameSchema.parse(frame.value)
        if (this.stopped || this.stream !== stream) return
        frame.accept()
        this.retryDelay = RETRY_FIRST_MS
        const requests: EmailSendConfirmationRequest[] = parsed.requests.map(req => ({
          id: req.id,
          ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
          createdAt: req.createdAt,
          expiresAt: req.expiresAt,
          from: req.from,
          to: req.to,
          cc: req.cc,
          bcc: req.bcc,
          subject: req.subject,
          bodyPreview: req.bodyPreview,
          bodyLength: req.bodyLength,
          bodyTruncated: req.bodyTruncated,
          isReply: req.isReply,
          ...(req.inReplyToSubject !== undefined ? { inReplyToSubject: req.inReplyToSubject } : {}),
          attachments: req.attachments,
          totalAttachmentBytes: req.totalAttachmentBytes,
        }))
        this.store.set(requests)
        for (const req of requests) {
          if (!this.seenIds.has(req.id)) {
            this.seenIds.add(req.id)
            this.onNewRequest?.(req)
          }
        }
        // Keep seenIds bounded to active ids so memory never grows unboundedly.
        const activeIds = new Set(requests.map(req => req.id))
        for (const id of [...this.seenIds]) {
          if (!activeIds.has(id)) this.seenIds.delete(id)
        }
      }
    } catch {
      /* reconnect below */
    }
    this.lost(stream)
  }

  private lost(stream: NonNullable<EmailSendConfirmWatch['stream']>): void {
    if (this.stopped || this.stream !== stream) return
    this.store.set([])
    this.retry = setTimeout(() => { this.reconnect() }, this.retryDelay)
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_LONGEST_MS)
  }

  async dispose(): Promise<void> {
    this.stopped = true
    clearTimeout(this.retry)
    this.store.set([])
    await this.replacement
    await this.stream?.dispose()
    await this.pumping
  }
}

export interface EmailSendConfirmModalProps {
  requests: readonly EmailSendConfirmationRequest[]
  onResolve(id: string, approved: boolean): Promise<void>
  t: T
  now?: () => number
}

export function EmailSendConfirmDialog({ requests, onResolve, t, now = Date.now }: EmailSendConfirmModalProps) {
  const active = requests[0]
  const [submittingId, setSubmittingId] = React.useState<string | null>(null)
  const [tickNow, setTickNow] = React.useState<number>(() => now())
  const submittingRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (!active) {
      submittingRef.current = null
      setSubmittingId(null)
      return
    }
    setTickNow(now())
    const timer = setInterval(() => {
      setTickNow(now())
    }, 1000)
    return () => clearInterval(timer)
  }, [active?.id, now])

  if (!active) return null

  const remainingSec = Math.max(0, Math.ceil((active.expiresAt - tickNow) / 1000))
  const busy = submittingId === active.id

  const submit = async (approved: boolean) => {
    if (submittingRef.current === active.id) return
    submittingRef.current = active.id
    setSubmittingId(active.id)
    try {
      await onResolve(active.id, approved)
    } catch {
      submittingRef.current = null
      setSubmittingId(null)
    }
  }

  return (
    <Modal
      open
      className="tp-toolbox-dialog tp-email-confirm-dialog"
      contentClassName="tp-email-confirm-content"
      title={t('emailConfirmTitle')}
      description={t('emailConfirmSubtitle')}
      closeLabel={t('close')}
      showCloseButton={false}
      onClose={() => { if (!busy) void submit(false) }}
      footer={(
        <div className="tp-email-confirm-footer">
          <span className="tp-email-confirm-timer" data-testid="email-send-confirm-countdown">
            {t('emailConfirmCountdown', { seconds: remainingSec })}
          </span>
          <div className="tp-email-confirm-buttons">
            <Button
              type="button"
              variant="outline"
              data-modal-autofocus
              data-testid="email-send-cancel"
              disabled={busy}
              onClick={() => { void submit(false) }}
            >
              {t('emailConfirmCancel')}
            </Button>
            <Button
              type="button"
              variant="primary"
              data-testid="email-send-approve"
              disabled={busy}
              onClick={() => { void submit(true) }}
            >
              {busy ? t('emailConfirmSending') : t('emailConfirmApprove')}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="tp-email-confirm-stack" data-testid="email-send-confirm-modal">
        {(active.isReply || requests.length > 1) ? (
          <div className="tp-email-confirm-badges">
            {active.isReply ? <span className="tp-email-confirm-tag">{t('emailConfirmReplyBadge')}</span> : null}
            {requests.length > 1 ? (
              <span className="tp-email-confirm-tag tp-email-confirm-queue">
                {t('emailConfirmQueueBadge', { count: requests.length - 1 })}
              </span>
            ) : null}
          </div>
        ) : null}

        <dl className="tp-email-confirm-meta">
          <div className="tp-email-confirm-row">
            <dt>{t('emailConfirmFrom')}</dt>
            <dd data-testid="email-confirm-from">{active.from}</dd>
          </div>
          <div className="tp-email-confirm-row">
            <dt>{t('emailConfirmTo')}</dt>
            <dd data-testid="email-confirm-to">
              <div className="tp-email-confirm-chips">
                {active.to.map(addr => <span className="tp-email-confirm-chip" key={addr}>{addr}</span>)}
              </div>
            </dd>
          </div>
          {active.cc.length > 0 ? (
            <div className="tp-email-confirm-row">
              <dt>{t('emailConfirmCc')}</dt>
              <dd data-testid="email-confirm-cc">
                <div className="tp-email-confirm-chips">
                  {active.cc.map(addr => <span className="tp-email-confirm-chip" key={addr}>{addr}</span>)}
                </div>
              </dd>
            </div>
          ) : null}
          {active.bcc.length > 0 ? (
            <div className="tp-email-confirm-row">
              <dt>{t('emailConfirmBcc')}</dt>
              <dd data-testid="email-confirm-bcc">
                <div className="tp-email-confirm-chips">
                  {active.bcc.map(addr => <span className="tp-email-confirm-chip" key={addr}>{addr}</span>)}
                </div>
              </dd>
            </div>
          ) : null}
          <div className="tp-email-confirm-row">
            <dt>{t('emailConfirmSubject')}</dt>
            <dd className="tp-email-confirm-subject" data-testid="email-confirm-subject">{active.subject}</dd>
          </div>
        </dl>

        {active.attachments.length > 0 ? (
          <div className="tp-email-confirm-section" data-testid="email-confirm-attachments">
            <div className="tp-email-confirm-section-head">
              <span className="tp-email-confirm-section-title">{t('emailConfirmAttachments')}</span>
              <span>
                {t('emailConfirmAttachmentsSummary', {
                  count: active.attachments.length,
                  size: formatBytes(active.totalAttachmentBytes),
                })}
              </span>
            </div>
            <ul className="tp-email-confirm-attachments">
              {active.attachments.map(att => (
                <li className="tp-email-confirm-attachment" key={att.path}>
                  <span className="tp-email-confirm-att-name" title={att.path}>{att.filename}</span>
                  <span className="tp-email-confirm-att-meta">{att.path} · {formatBytes(att.size)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="tp-email-confirm-section">
          <div className="tp-email-confirm-section-head">
            <span className="tp-email-confirm-section-title">{t('emailConfirmBody')}</span>
            {active.bodyTruncated ? (
              <span>{t('emailConfirmBodyTruncated', { total: active.bodyLength })}</span>
            ) : null}
          </div>
          <pre className="tp-email-confirm-body" data-testid="email-confirm-body">{active.bodyPreview}</pre>
        </div>
      </div>
    </Modal>
  )
}

export interface EmailSendConfirmOverlayProps {
  source: ObservableSnapshot<readonly EmailSendConfirmationRequest[]>
  onResolve(id: string, approved: boolean): Promise<void>
  t: T
}

export function EmailSendConfirmOverlay({ source, onResolve, t }: EmailSendConfirmOverlayProps) {
  const requests = React.useSyncExternalStore(
    listener => source.subscribe(listener),
    () => source.getSnapshot(),
  )
  return <EmailSendConfirmDialog requests={requests} onResolve={onResolve} t={t} />
}
