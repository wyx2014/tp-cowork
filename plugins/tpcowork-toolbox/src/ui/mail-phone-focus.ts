/** Lightweight client-only focus intent store for deep-linking from Skills cards into Settings → Mail & Phone. */

export type MailPhoneFocusTarget = 'email' | 'phone'

export interface MailPhoneFocusIntent {
  readonly target: MailPhoneFocusTarget
  readonly seq: number
}

export interface MailPhoneFocusStore {
  getSnapshot(): MailPhoneFocusIntent | null
  subscribe(listener: () => void): () => void
  request(target: MailPhoneFocusTarget): MailPhoneFocusIntent
  consume(seq: number): void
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
    request(target) {
      current = { target, seq: ++seq }
      emit()
      return current
    },
    consume(handledSeq) {
      if (current?.seq !== handledSeq) return
      current = null
      emit()
    },
  }
}
