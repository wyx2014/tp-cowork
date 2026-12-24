/** Lightweight client-only focus intent store for deep-linking from Skills cards or home suggestions into Settings → Mail & Phone. */

export type MailPhoneFocusTarget = 'email' | 'phone'

export interface MailPhoneFocusOptions {
  readonly returnToDraft?: boolean
}

export interface MailPhoneFocusIntent {
  readonly target: MailPhoneFocusTarget
  readonly seq: number
  readonly returnToDraft: boolean
}

export interface MailPhoneFocusStore {
  getSnapshot(): MailPhoneFocusIntent | null
  subscribe(listener: () => void): () => void
  request(target: MailPhoneFocusTarget, options?: MailPhoneFocusOptions): MailPhoneFocusIntent
  consume(seq: number): void
  clear(): void
}

export function createMailPhoneFocusStore(): MailPhoneFocusStore {
  let current: MailPhoneFocusIntent | null = null
  let seq = 0
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    request(target, options) {
      current = { target, seq: ++seq, returnToDraft: Boolean(options?.returnToDraft) }
      emit()
      return current
    },
    consume(handledSeq) {
      if (current?.seq !== handledSeq) return
      current = null
      emit()
    },
    clear() {
      if (current === null) return
      current = null
      emit()
    },
  }
}
