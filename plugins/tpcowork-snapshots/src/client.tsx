/**
 * Client half of `@tpcowork/dsh-snapshots`: renders a compact rollback button under
 * every completed turn that modified files via `conversation.chat.turnTail`.
 */
import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TurnLocation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult, TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import {
  listSnapshotsResultSchema,
  restoreSnapshotResultSchema,
  snapshotsRemote,
  type RestoreSnapshotResult,
  type SnapshotTurnSummary,
} from './remote.ts'

const { useEffect, useState, useSyncExternalStore } = React
const namespace = 'tpcowork.snapshots'

const en = {
  rollback: 'Revert to before this turn',
  confirmPrompt: 'Restore files modified in this turn?',
  confirm: 'Confirm revert',
  cancel: 'Cancel',
  restoring: 'Reverting…',
  reverted: 'Reverted ({detail})',
  restoredCount: 'restored {count}',
  removedCount: 'removed {count}',
  failed: 'Revert failed, please try again.',
  filesSummary: '{first} (+{more})',
  tooltipRestore: 'Restore: {path}',
  tooltipRemove: 'Remove newly created: {path}',
} as const

const zh: Record<keyof typeof en, string> = {
  rollback: '回退到此轮之前',
  confirmPrompt: '确认恢复本轮修改的文件？',
  confirm: '确认回退',
  cancel: '取消',
  restoring: '回退中…',
  reverted: '已回退（{detail}）',
  restoredCount: '恢复 {count} 个',
  removedCount: '移除 {count} 个',
  failed: '回退失败，请重试。',
  filesSummary: '{first} 等 {total} 个文件',
  tooltipRestore: '恢复：{path}',
  tooltipRemove: '删除本轮新建：{path}',
}

type SnapshotKey = keyof typeof en
type Translate = (key: SnapshotKey, params?: Record<string, string | number>) => string

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'tpcowork.snapshots': SnapshotKey }
}
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertClientRemote {
    tpcoworkSnapshots: {
      list(input: { sessionId: string }): Promise<RemoteResult<SnapshotTurnSummary[]>>
      restore(input: { sessionId: string; turn: number }): Promise<RemoteResult<RestoreSnapshotResult>>
    }
  }
}
export type SnapshotsClientRemote = TypertClientRemote['tpcoworkSnapshots']

export const name = 'tpcowork-snapshots-client'
export const inject = ['remote']

const css = `
.tps-tail { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 8px; margin: 6px 0 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.tps-btn { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease; }
.tps-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.tps-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.tps-btn-danger { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 45%, transparent); color: var(--dsw-alias-state-error-primary, #d93025); }
.tps-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 10%, transparent); }
.tps-files { color: var(--dsw-alias-label-tertiary); max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tps-ok { color: #059669; }
.tps-err { color: var(--dsw-alias-state-error-primary, #d93025); }
`

interface SessionSnapshotStore {
  getSnapshot(): ReadonlyMap<number, SnapshotTurnSummary>
  subscribe(listener: () => void): () => void
  ensureTurn(turn: number): void
  restore(turn: number): Promise<RestoreSnapshotResult>
}

function createSessionSnapshotStore(sessionId: string, remote: SnapshotsClientRemote): SessionSnapshotStore {
  let turns = new Map<number, SnapshotTurnSummary>()
  let fetchedMaxTurn = -1
  let inflight: Promise<void> | null = null
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of listeners) listener() }

  const refresh = () => {
    if (inflight) return
    inflight = remote.list({ sessionId }).then(res => {
      if (!res.ok) return
      const parsed = listSnapshotsResultSchema.parse(res.value)
      turns = new Map(parsed.map(item => [item.turn, item]))
      emit()
    }).catch(() => undefined).finally(() => { inflight = null })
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
    restore: async turn => {
      const res = await remote.restore({ sessionId, turn })
      if (!res.ok) throw res.error
      return restoreSnapshotResultSchema.parse(res.value)
    },
  }
}

interface TurnTailProps {
  turn: TurnLocation
  t: Translate
  store: SessionSnapshotStore
}

function RevertIcon() {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
    </svg>
  )
}

function SnapshotTurnTail({ turn, t, store }: TurnTailProps): React.ReactElement | null {
  const turns = useSyncExternalStore(
    listener => store.subscribe(listener),
    () => store.getSnapshot(),
    () => store.getSnapshot(),
  )
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    store.ensureTurn(turn.turn)
  }, [store, turn.turn])

  const summary = turns.get(turn.turn)
  if (!summary || summary.files.length === 0) return null

  const first = summary.files[0]!
  const fileLabel = summary.files.length === 1
    ? first.name
    : t('filesSummary', { first: first.name, more: summary.files.length - 1, total: summary.files.length })
  const tooltip = summary.files
    .map(file => t(file.kind === 'absent' ? 'tooltipRemove' : 'tooltipRestore', { path: file.path }))
    .join('\n')

  const handleConfirm = async () => {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      const result = await store.restore(turn.turn)
      const parts: string[] = []
      if (result.restored.length > 0) parts.push(t('restoredCount', { count: result.restored.length }))
      if (result.removed.length > 0) parts.push(t('removedCount', { count: result.removed.length }))
      setConfirming(false)
      setNotice({ ok: true, text: t('reverted', { detail: parts.join(' / ') || '0' }) })
    } catch {
      setNotice({ ok: false, text: t('failed') })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="tps-tail" data-testid={`snapshot-turn-tail-${turn.turn}`}>
      {!confirming ? (
        <button
          type="button"
          className="tps-btn"
          title={tooltip}
          disabled={busy}
          onClick={() => { setNotice(null); setConfirming(true) }}
        >
          <RevertIcon />
          <span>{t('rollback')}</span>
        </button>
      ) : (
        <>
          <span>{t('confirmPrompt')}</span>
          <button type="button" className="tps-btn tps-btn-danger" disabled={busy} onClick={() => { void handleConfirm() }}>
            {t(busy ? 'restoring' : 'confirm')}
          </button>
          <button type="button" className="tps-btn" disabled={busy} onClick={() => setConfirming(false)}>
            {t('cancel')}
          </button>
        </>
      )}
      <span className="tps-files" title={tooltip}>{fileLabel}</span>
      {notice && <span className={notice.ok ? 'tps-ok' : 'tps-err'} role={notice.ok ? 'status' : 'alert'}>{notice.text}</span>}
    </div>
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
    uiCtx.effect(() => () => { stores.clear() })
    uiCtx.effect(() => uiCtx.slots.inject('conversation.chat.turnTail', () => uiCtx.slots.register({
      name: 'conversation.chat.turnTail',
      id: 'tpcowork-snapshots.rollback',
      order: 50,
      locale: namespace,
      inject: (sessionId: SessionId) => ({ store: storeFor(sessionId), t }),
    }, SnapshotTurnTail as (props: TurnTailProps) => React.ReactElement | null)))
  })
}
