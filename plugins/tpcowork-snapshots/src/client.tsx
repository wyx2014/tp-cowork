/**
 * Client half of `@tpcowork/dsh-snapshots`: injects a WorkBuddy-style `↩` icon button
 * into `conversation.chat.assistant-actions` for turns that modified files, with a native
 * confirmation Modal listing the affected files.
 */
import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { Button, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult, TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import {
  listSnapshotsResultSchema,
  restoreSnapshotResultSchema,
  sessionDirResultSchema,
  snapshotsRemote,
  type RestoreSnapshotResult,
  type SessionDirResult,
  type SnapshotFileInfo,
  type SnapshotTurnSummary,
} from './remote.ts'

const { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = React
const namespace = 'tpcowork.snapshots'

const en = {
  rollback: 'Revert to before this turn',
  modalTitle: 'Revert conversation and artifacts',
  modalDesc: 'Reverting will restore the following artifacts and clear messages from this turn onward:',
  modalDescMulti: 'Reverting will also undo {extra} following turn(s) and restore the following artifacts:',
  modalTitleNoFiles: 'No artifact changes — messages only',
  modalDescNoFiles: 'This turn has no artifact versions. Reverting keeps current files unchanged and only rewinds the conversation.',
  tagRestore: 'Restore',
  tagRemove: 'Delete new',
  confirm: 'Revert',
  cancel: 'Cancel',
  close: 'Close',
  restoring: 'Reverting…',
  reverted: 'Reverted',
  failed: 'Revert failed, please try again.',
} as const

const zh: Record<keyof typeof en, string> = {
  rollback: '回退到此轮之前',
  modalTitle: '回退会话与产物版本',
  modalDesc: '回退会话后将恢复以下产物版本，并清理本轮及之后的对话内容：',
  modalDescMulti: '回退会话后将同时回退后续 {extra} 轮对话，并恢复以下产物版本：',
  modalTitleNoFiles: '当前对话无产物版本，回退将仅回退对话内容',
  modalDescNoFiles: '当前对话无产物版本，回退会话后产物版本不变，仅回退消息内容',
  tagRestore: '恢复旧版',
  tagRemove: '删除新建',
  confirm: '回退',
  cancel: '取消',
  close: '关闭',
  restoring: '回退中…',
  reverted: '已回退',
  failed: '回退失败，请重试。',
}

type SnapshotKey = keyof typeof en
type Translate = (key: SnapshotKey) => string

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'tpcowork.snapshots': SnapshotKey }
}
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertClientRemote {
    tpcoworkSnapshots: {
      list(input: { sessionId: string }): Promise<RemoteResult<SnapshotTurnSummary[]>>
      restore(input: { sessionId: string; turn: number }): Promise<RemoteResult<RestoreSnapshotResult>>
      sessionDir(input: { sessionId: string }): Promise<RemoteResult<SessionDirResult>>
    }
  }
}
export type SnapshotsClientRemote = TypertClientRemote['tpcoworkSnapshots']

export const name = 'tpcowork-snapshots-client'
export const inject = ['remote']

const css = `
.tps-action {
  display: inline-flex; align-items: center; justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px; border: none; border-radius: var(--dsw-radius-sm, 6px);
  background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer;
}
.tps-action svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
}
.tps-action:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
.tps-action:disabled { cursor: default; opacity: 0.4; }
.tps-done { padding-left: 2px; font-size: 12px; color: #059669; white-space: nowrap; }
.tps-modal-list { display: grid; gap: 8px; max-height: 240px; overflow-y: auto; margin: 4px 0 0; padding: 0; list-style: none; }
.tps-modal-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); font-size: 13px; }
.tps-modal-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.tps-modal-tag { flex: none; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 500; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color: var(--dsw-alias-brand-primary); }
.tps-modal-tag[data-kind="absent"] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 12%, transparent); color: var(--dsw-alias-state-error-primary, #d93025); }
.tps-modal-error { margin: 10px 0 0; font-size: 12px; color: var(--dsw-alias-state-error-primary, #d93025); }
.tps-modal-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
`

interface SessionSnapshotStore {
  getSnapshot(): ReadonlyMap<number, SnapshotTurnSummary>
  subscribe(listener: () => void): () => void
  ensureTurn(turn: number): void
  refresh(): void
  restore(turn: number): Promise<RestoreSnapshotResult>
}

function normalizeClientPathKey(path: string): string {
  return /^[a-zA-Z]:[\\/]/.test(path) ? path.replace(/\//g, '\\').toLowerCase() : path
}

function aggregateTurnsFrom(
  turns: ReadonlyMap<number, SnapshotTurnSummary>,
  targetTurn: number,
): { files: SnapshotFileInfo[]; turnCount: number } {
  const ordered = [...turns.values()]
    .filter(item => item.turn >= targetTurn)
    .sort((a, b) => a.turn - b.turn)
  const effective = new Map<string, SnapshotFileInfo>()
  for (const summary of ordered) {
    for (const file of summary.files) {
      const key = normalizeClientPathKey(file.path)
      if (!effective.has(key)) effective.set(key, file)
    }
  }
  return { files: [...effective.values()], turnCount: ordered.length }
}

function createSessionSnapshotStore(sessionId: string, remote: SnapshotsClientRemote): SessionSnapshotStore {
  let turns = new Map<number, SnapshotTurnSummary>()
  let fetchedMaxTurn = -1
  let inflight: Promise<void> | null = null
  let refreshPending = false
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of listeners) listener() }

  const refresh = () => {
    if (inflight) {
      refreshPending = true
      return
    }
    inflight = remote.list({ sessionId }).then(res => {
      if (!res.ok) return
      const parsed = listSnapshotsResultSchema.parse(res.value)
      turns = new Map(parsed.map(item => [item.turn, item]))
      emit()
    }).catch(() => undefined).finally(() => {
      inflight = null
      if (refreshPending) {
        refreshPending = false
        refresh()
      }
    })
  }

  return {
    getSnapshot: () => turns,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    ensureTurn: turn => {
      if (turn > fetchedMaxTurn) {
        fetchedMaxTurn = turn
        refresh()
      }
    },
    refresh,
    restore: async turn => {
      const res = await remote.restore({ sessionId, turn })
      if (!res.ok) throw res.error
      const parsed = restoreSnapshotResultSchema.parse(res.value)
      const next = new Map<number, SnapshotTurnSummary>()
      for (const [key, value] of turns.entries()) {
        if (key < turn) next.set(key, value)
      }
      turns = next
      fetchedMaxTurn = Math.min(fetchedMaxTurn, turn - 1)
      emit()
      refresh()
      return parsed
    },
  }
}

interface ActionProps {
  messageId: MessageId
  t: Translate
  store: SessionSnapshotStore
  onRewound: (result: RestoreSnapshotResult) => void
}

function RevertIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
    </svg>
  )
}

function SnapshotRollbackAction({ messageId, t, store, onRewound }: ActionProps): React.ReactElement | null {
  const anchorRef = useRef<HTMLSpanElement>(null)
  const [turn, setTurn] = useState<number | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reverted, setReverted] = useState(false)

  const turns = useSyncExternalStore(
    listener => store.subscribe(listener),
    () => store.getSnapshot(),
    () => store.getSnapshot(),
  )

  useLayoutEffect(() => {
    const raw = anchorRef.current?.closest('[data-turn-tail]')?.getAttribute('data-turn-tail')
    const parsed = raw !== null && raw !== undefined ? Number(raw) : NaN
    if (Number.isInteger(parsed) && parsed >= 0) setTurn(parsed)
  }, [messageId])

  useEffect(() => {
    if (turn !== null) store.ensureTurn(turn)
  }, [store, turn])

  useEffect(() => {
    if (!reverted) return
    const timer = setTimeout(() => setReverted(false), 3000)
    return () => clearTimeout(timer)
  }, [reverted])

  if (turn === null) {
    return <span ref={anchorRef} style={{ display: 'none' }} aria-hidden="true" />
  }

  const aggregated = aggregateTurnsFrom(turns, turn)
  const hasFiles = aggregated.files.length > 0
  const modalTitle = hasFiles ? t('modalTitle') : t('modalTitleNoFiles')
  const modalDesc = !hasFiles
    ? t('modalDescNoFiles')
    : aggregated.turnCount > 1
      ? t('modalDescMulti').replace('{extra}', String(aggregated.turnCount - 1))
      : t('modalDesc')

  const handleConfirm = async () => {
    if (busy || turn === null) return
    setBusy(true)
    setError(null)
    try {
      const result = await store.restore(turn)
      setModalOpen(false)
      setReverted(true)
      onRewound(result)
    } catch {
      setError(t('failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <span ref={anchorRef} style={{ display: 'none' }} aria-hidden="true" />
      <Tooltip label={t('rollback')} side="bottom">
        <button
          type="button"
          className="tps-action"
          aria-label={t('rollback')}
          data-testid={`snapshot-rollback-btn-${turn}`}
          disabled={busy}
          onClick={() => { setError(null); store.refresh(); setModalOpen(true) }}
        >
          <RevertIcon />
        </button>
      </Tooltip>
      {reverted && <span className="tps-done" role="status">{t('reverted')}</span>}
      <Modal
        open={modalOpen}
        onClose={() => { if (!busy) setModalOpen(false) }}
        title={modalTitle}
        description={modalDesc}
        closeLabel={t('close')}
        footer={(
          <div className="tps-modal-footer">
            <Button disabled={busy} onClick={() => setModalOpen(false)}>{t('cancel')}</Button>
            <Button variant="primary" disabled={busy} onClick={() => { void handleConfirm() }}>
              {t(busy ? 'restoring' : 'confirm')}
            </Button>
          </div>
        )}
      >
        {hasFiles && (
          <ul className="tps-modal-list">
            {aggregated.files.map(file => (
              <li key={file.path} className="tps-modal-item" title={file.path}>
                <span className="tps-modal-name">{file.name}</span>
                <span className="tps-modal-tag" data-kind={file.kind}>
                  {t(file.kind === 'absent' ? 'tagRemove' : 'tagRestore')}
                </span>
              </li>
            ))}
          </ul>
        )}
        {error && <p className="tps-modal-error" role="alert">{error}</p>}
      </Modal>
    </>
  )
}

export async function apply(ctx: Context): Promise<void> {
  const disposeRemote = await ctx.remote.$mount(snapshotsRemote)
  ctx.effect(() => disposeRemote)
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.plugin = '@tpcowork/dsh-snapshots'
    style.textContent = css
    document.head.appendChild(style)
    return () => style.remove()
  })

  ctx.inject(['slots', 'locale', 'remote.tpcoworkSnapshots'], uiCtx => {
    uiCtx.effect(() => uiCtx.locale.register(namespace, { en, zh }))
    const t = uiCtx.locale.bind(namespace) as Translate
    const stores = new Map<string, SessionSnapshotStore>()
    const storeFor = (sessionId: SessionId): SessionSnapshotStore => {
      let store = stores.get(sessionId)
      if (!store) {
        store = createSessionSnapshotStore(sessionId, uiCtx.remote.tpcoworkSnapshots)
        stores.set(sessionId, store)
      }
      return store
    }
    const onRewound = (result: RestoreSnapshotResult): void => {
      const uiWorkspace = uiCtx.get('uiWorkspace')
      if (uiWorkspace === undefined) return
      if (typeof result.replacementSessionId === 'string' && result.replacementSessionId.length > 0) {
        uiWorkspace.openSession(result.replacementSessionId as SessionId)
      } else if (result.replacementSessionId === null) {
        uiWorkspace.startSession(result.workspaceId as never)
      }
    }
    uiCtx.effect(() => () => { stores.clear() })
    uiCtx.effect(() => uiCtx.slots.inject('conversation.chat.assistant-actions', () => uiCtx.slots.register({
      name: 'conversation.chat.assistant-actions',
      id: 'tpcowork-snapshots.rollback',
      order: 20,
      locale: namespace,
      inject: (sessionId: SessionId) => ({ store: storeFor(sessionId), t, onRewound }),
    }, SnapshotRollbackAction as (props: ActionProps) => React.ReactElement | null)))

    // Shadow the native "Open in Explorer/App" folder buttons so they open this session's
    // dedicated timestamped subfolder directly when present, falling back to workspace root.
    const resolveSessionDir = async (sessionId: string): Promise<string | null> => {
      try {
        const res = await uiCtx.remote.tpcoworkSnapshots.sessionDir({ sessionId })
        if (!res.ok) return null
        return sessionDirResultSchema.parse(res.value).sessionDir
      } catch {
        return null
      }
    }
    interface DynamicSlotEntry {
      options: { id?: string; priority?: number; [key: string]: unknown }
      locale?: string
      store?: unknown
      inject?: (sessionId?: SessionId) => Record<string, unknown>
      component: unknown
    }
    interface DynamicSlots {
      inject(name: string, callback: () => () => void): () => void
      entries(name: string): readonly DynamicSlotEntry[]
      subscribe(name: string, listener: () => void): () => void
      register(options: Record<string, unknown>, component: unknown): () => void
    }
    const dynamicSlots = uiCtx.slots as unknown as DynamicSlots
    for (const slotName of ['conversation.session.header.utilities', 'sidebar.right.tab.files.actions'] as const) {
      uiCtx.effect(() => dynamicSlots.inject(slotName, () => {
        let current: DynamicSlotEntry | undefined
        let disposeShadow: (() => void) | undefined
        const sync = () => {
          const entries = dynamicSlots.entries(slotName)
          const entry = entries.find(item => item.options.id === 'open-in-app' && (item.options.priority ?? 0) === 0)
          if (entry === current) return
          current = entry
          disposeShadow?.()
          disposeShadow = undefined
          if (entry === undefined) return
          const origInject = entry.inject
          disposeShadow = dynamicSlots.register({
            name: slotName,
            ...entry.options,
            priority: -10,
            ...(entry.locale !== undefined ? { locale: entry.locale } : {}),
            ...(entry.store !== undefined ? { store: entry.store } : {}),
            inject: (sessionId?: SessionId) => {
              const base = origInject ? origInject(sessionId) : {}
              const baseLaunch = base.launch
              if (typeof baseLaunch !== 'function' || typeof sessionId !== 'string') return base
              return {
                ...base,
                launch: async (appId: string, fallbackPath: string) => {
                  const target = (await resolveSessionDir(sessionId)) ?? fallbackPath
                  return (baseLaunch as (a: string, p: string) => Promise<void>)(appId, target)
                },
              }
            },
          }, entry.component)
        }
        const unsub = dynamicSlots.subscribe(slotName, sync)
        try { sync() } catch (error) { unsub(); throw error }
        return () => { unsub(); disposeShadow?.() }
      }))
    }
  })
}
