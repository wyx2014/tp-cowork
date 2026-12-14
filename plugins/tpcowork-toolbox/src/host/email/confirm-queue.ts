/**
 * Host-side hard-confirmation queue for outgoing SMTP messages.
 *
 * Security invariants:
 * - Every `tp_email_send` invocation MUST await explicit user approval through this queue.
 * - Never supports "always allow" or session-wide bypasses.
 * - Enforces single-settlement idempotency across click / Esc / timeout / AbortSignal / disconnect races.
 * - Fails closed in 3 seconds if no active desktop Client watcher is connected (`no_client`),
 *   and auto-cancels after 120 seconds (`timeout`).
 */
import { randomUUID } from 'node:crypto'
import type { EmailSendConfirmationFrame, EmailSendConfirmationRequest } from '../../contracts/email.ts'

export const DEFAULT_CONFIRM_TIMEOUT_MS = 120_000
export const DEFAULT_NO_CLIENT_GRACE_MS = 3_000

export type EmailSendCancelReason = 'user_cancelled' | 'timeout' | 'aborted' | 'no_client'

export type EmailSendConfirmOutcome =
  | { approved: true }
  | { approved: false; reason: EmailSendCancelReason }

export type EmailSendConfirmationDraft = Omit<EmailSendConfirmationRequest, 'id' | 'createdAt' | 'expiresAt'>

interface PendingEntry {
  request: EmailSendConfirmationRequest
  settled: boolean
  timeoutTimer?: ReturnType<typeof setTimeout> | undefined
  noClientTimer?: ReturnType<typeof setTimeout> | undefined
  settle: (outcome: EmailSendConfirmOutcome) => void
}

interface Watcher {
  wake: () => void
  dirty: boolean
}

export interface EmailSendConfirmQueueOptions {
  timeoutMs?: number
  noClientGraceMs?: number
  now?: () => number
}

export class EmailSendConfirmQueue {
  private readonly timeoutMs: number
  private readonly noClientGraceMs: number
  private readonly now: () => number
  private readonly pending = new Map<string, PendingEntry>()
  private readonly watchers = new Set<Watcher>()
  private disposed = false

  constructor(options: EmailSendConfirmQueueOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    this.noClientGraceMs = options.noClientGraceMs ?? DEFAULT_NO_CLIENT_GRACE_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Current immutable snapshot of pending confirmation requests in FIFO order. */
  snapshot(): EmailSendConfirmationRequest[] {
    return [...this.pending.values()].map(entry => entry.request)
  }

  /** Number of active connected Client watchers. */
  watcherCount(): number {
    return this.watchers.size
  }

  /** Queue an outgoing email preview and suspend until the user clicks Confirm/Cancel or timeout fires. */
  request(draft: EmailSendConfirmationDraft, signal?: AbortSignal): Promise<EmailSendConfirmOutcome> {
    if (this.disposed || signal?.aborted) {
      return Promise.resolve({ approved: false, reason: 'aborted' })
    }
    const id = randomUUID()
    const createdAt = this.now()
    const request: EmailSendConfirmationRequest = Object.freeze({
      ...draft,
      id,
      createdAt,
      expiresAt: createdAt + this.timeoutMs,
      to: Object.freeze([...draft.to]) as string[],
      cc: Object.freeze([...draft.cc]) as string[],
      bcc: Object.freeze([...draft.bcc]) as string[],
      attachments: Object.freeze(draft.attachments.map(att => Object.freeze({ ...att }))) as EmailSendConfirmationRequest['attachments'],
    })

    return new Promise<EmailSendConfirmOutcome>(resolve => {
      const entry: PendingEntry = {
        request,
        settled: false,
        settle: (outcome: EmailSendConfirmOutcome) => {
          if (entry.settled) return
          entry.settled = true
          if (entry.timeoutTimer) {
            clearTimeout(entry.timeoutTimer)
            entry.timeoutTimer = undefined
          }
          if (entry.noClientTimer) {
            clearTimeout(entry.noClientTimer)
            entry.noClientTimer = undefined
          }
          signal?.removeEventListener('abort', onAbort)
          this.pending.delete(id)
          this.broadcast()
          resolve(outcome)
        },
      }

      const onAbort = () => entry.settle({ approved: false, reason: 'aborted' })
      signal?.addEventListener('abort', onAbort, { once: true })

      entry.timeoutTimer = setTimeout(() => {
        entry.settle({ approved: false, reason: 'timeout' })
      }, this.timeoutMs)
      entry.timeoutTimer.unref?.()

      if (this.watchers.size === 0) {
        this.armNoClientTimer(entry)
      }

      this.pending.set(id, entry)
      this.broadcast()
    })
  }

  /** Resolve a queued confirmation request from the Client UI. Returns false if already settled/unknown. */
  resolve(id: string, approved: boolean): boolean {
    const entry = this.pending.get(id)
    if (!entry || entry.settled) return false
    entry.settle(approved ? { approved: true } : { approved: false, reason: 'user_cancelled' })
    return true
  }

  /** Stream pending confirmation snapshots to connected desktop Client overlays. */
  async *watch(signal: AbortSignal): AsyncIterable<EmailSendConfirmationFrame> {
    if (this.disposed || signal.aborted) return
    let wakeFn: (() => void) | undefined
    const watcher: Watcher = {
      dirty: false,
      wake: () => {
        watcher.dirty = true
        const current = wakeFn
        wakeFn = undefined
        current?.()
      },
    }
    const onAbort = () => {
      const current = wakeFn
      wakeFn = undefined
      current?.()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    this.watchers.add(watcher)
    // A Client watcher is now connected: disarm any pending no-client fail-closed timers.
    for (const entry of this.pending.values()) {
      if (entry.noClientTimer) {
        clearTimeout(entry.noClientTimer)
        entry.noClientTimer = undefined
      }
    }
    try {
      yield { type: 'snapshot', requests: this.snapshot() }
      while (!this.disposed && !signal.aborted) {
        if (!watcher.dirty) {
          await new Promise<void>(resolve => { wakeFn = resolve })
        }
        if (this.disposed || signal.aborted) break
        watcher.dirty = false
        yield { type: 'snapshot', requests: this.snapshot() }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.watchers.delete(watcher)
      if (!this.disposed && this.watchers.size === 0) {
        for (const entry of this.pending.values()) {
          if (!entry.settled && !entry.noClientTimer) {
            this.armNoClientTimer(entry)
          }
        }
      }
    }
  }

  /** Abort all pending requests belonging to a disposed session. */
  clearSession(sessionId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.request.sessionId === sessionId) {
        entry.settle({ approved: false, reason: 'aborted' })
      }
    }
  }

  /** Abort all pending confirmation requests (e.g. on logout, account switch, or config clear). */
  clearAll(reason: EmailSendCancelReason = 'aborted'): void {
    for (const entry of [...this.pending.values()]) {
      entry.settle({ approved: false, reason })
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearAll('aborted')
    for (const watcher of this.watchers) {
      watcher.wake()
    }
    this.watchers.clear()
  }

  private armNoClientTimer(entry: PendingEntry): void {
    entry.noClientTimer = setTimeout(() => {
      if (this.watchers.size === 0) {
        entry.settle({ approved: false, reason: 'no_client' })
      }
    }, this.noClientGraceMs)
    entry.noClientTimer.unref?.()
  }

  private broadcast(): void {
    for (const watcher of this.watchers) {
      watcher.wake()
    }
  }
}
