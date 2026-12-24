/** Global in-app popup card for due scheduled reminders and finished task runs. */
import * as React from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AutomationRunRequest, AutomationServiceApi, AutomationTaskId } from './types.ts'
import { notificationSoundEnabled, type RunNotice } from './run-monitor.ts'
import type { AutomationCatalog } from './ui-state.ts'
import type { UiKey } from './ui-locales.ts'
import { AutomationIcon } from './AutomationIcon.tsx'
import { taskToggleState } from './AutomationSessionHeader.tsx'

const MAX_VISIBLE = 3
const SNOOZE_MINUTES = [5, 15, 30, 60] as const
const PREFS_KEY = 'tpcowork-automation-toast-prefs'
export type AutoDismissSeconds = 0 | 15 | 30 | 60
export interface ToastPreferences { popupEnabled: boolean; soundEnabled: boolean; autoDismissSeconds: AutoDismissSeconds }
const DEFAULT_PREFS: ToastPreferences = { popupEnabled: true, soundEnabled: true, autoDismissSeconds: 15 }

export function loadToastPreferences(): ToastPreferences {
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(PREFS_KEY) || 'null') as Partial<ToastPreferences> | null
    if (!parsed) return DEFAULT_PREFS
    const s = parsed.autoDismissSeconds
    return {
      popupEnabled: parsed.popupEnabled !== false,
      soundEnabled: parsed.soundEnabled !== false,
      autoDismissSeconds: s === 0 || s === 15 || s === 30 || s === 60 ? s : DEFAULT_PREFS.autoDismissSeconds,
    }
  } catch { return DEFAULT_PREFS }
}

let lastChimeAt = 0
function playChime(): void {
  if (Date.now() - lastChimeAt < 300) return
  lastChimeAt = Date.now()
  try {
    const AudioCtx = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
      ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
    const now = ctx.currentTime
    for (const [freq, offset] of [[659.25, 0], [880, 0.11]] as const) {
      const osc = ctx.createOscillator(), gain = ctx.createGain()
      osc.type = 'sine'; osc.frequency.setValueAtTime(freq, now + offset)
      gain.gain.setValueAtTime(0.0001, now + offset)
      gain.gain.exponentialRampToValueAtTime(0.06, now + offset + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.22)
      osc.connect(gain); gain.connect(ctx.destination); osc.start(now + offset); osc.stop(now + offset + 0.24)
    }
    setTimeout(() => { void ctx.close().catch(() => undefined) }, 450)
  } catch { /* ignore */ }
}

/** Compute local 09:00 on the next calendar day. */
export function nextTomorrowNineIso(now = Date.now()): string {
  const target = new Date(now); target.setDate(target.getDate() + 1); target.setHours(9, 0, 0, 0)
  return target.toISOString()
}

export function parseCustomSnoozeMinutes(raw: string): number | null {
  const value = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN
  return Number.isInteger(value) && value >= 1 && value <= 1440 ? value : null
}

export interface ReminderToastStore {
  getSnapshot(): readonly RunNotice[]
  getPrefs(): ToastPreferences
  subscribe(listener: () => void): () => void
  push(notice: RunNotice): void
  dismiss(runId: string): void
  setPrefs(next: ToastPreferences): void
  prune(tasks: readonly { id: string; runs: readonly { id: string; viewedAt?: number | undefined }[] }[]): void
  clear(): void
}

export function createReminderToastStore(initialPrefs?: ToastPreferences): ReminderToastStore {
  let items: RunNotice[] = []
  let prefs: ToastPreferences = initialPrefs ?? loadToastPreferences()
  const listeners = new Set<() => void>()
  const emit = () => { for (const l of listeners) l() }
  return {
    getSnapshot: () => items,
    getPrefs: () => prefs,
    subscribe: l => { listeners.add(l); return () => { listeners.delete(l) } },
    push: notice => {
      if (!prefs.popupEnabled || items.some(i => i.runId === notice.runId)) return
      items = [notice, ...items].slice(0, MAX_VISIBLE)
      if (prefs.soundEnabled && notificationSoundEnabled()) playChime()
      emit()
    },
    dismiss: runId => {
      const next = items.filter(i => i.runId !== runId)
      if (next.length !== items.length) { items = next; emit() }
    },
    setPrefs: next => {
      prefs = next
      try { globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(next)) } catch { /* ignore */ }
      if (!next.popupEnabled) items = []
      emit()
    },
    prune: tasks => {
      if (items.length === 0) return
      const next = items.filter(item => {
        const run = tasks.find(t => t.id === item.taskId)?.runs.find(r => r.id === item.runId)
        return Boolean(run && run.viewedAt === undefined)
      })
      if (next.length !== items.length) { items = next; emit() }
    },
    clear: () => { if (items.length > 0) { items = []; emit() } },
  }
}

interface ToastProps {
  store: ReminderToastStore; catalog: AutomationCatalog; automation: AutomationServiceApi
  openRun(target: AutomationRunRequest): void; openTask(taskId: AutomationTaskId): void
  openConversation(sessionId: SessionId, title: string): void
  t(key: UiKey, params?: Record<string, string | number>): string
}

export function AutomationReminderToast({ store, catalog, automation, openRun, openTask, openConversation, t }: ToastProps): React.ReactElement | null {
  const notices = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const prefs = React.useSyncExternalStore(store.subscribe, store.getPrefs, store.getPrefs)
  const catalogSnap = React.useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot)
  const [busyId, setBusyId] = React.useState<string | null>(null)
  const [errorById, setErrorById] = React.useState<Record<string, string>>({})
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [menuOpenId, setMenuOpenId] = React.useState<string | null>(null)
  const [customOpenId, setCustomOpenId] = React.useState<string | null>(null)
  const [customMinutes, setCustomMinutes] = React.useState('10')
  const [hoveredId, setHoveredId] = React.useState<string | null>(null)
  const [remainingById, setRemainingById] = React.useState<Record<string, number>>({})
  const rootRef = React.useRef<HTMLDivElement>(null)
  const tickRef = React.useRef({ notices, sec: prefs.autoDismissSeconds, hoveredId, customOpenId, settingsOpen })
  tickRef.current = { notices, sec: prefs.autoDismissSeconds, hoveredId, customOpenId, settingsOpen }

  React.useEffect(() => {
    if (notices.length === 0) { setSettingsOpen(false); setMenuOpenId(null); setCustomOpenId(null); setHoveredId(null) }
  }, [notices.length])

  React.useEffect(() => {
    if (!settingsOpen && !menuOpenId) return
    const close = (e: Event) => {
      if (e.type === 'pointerdown' && rootRef.current?.contains(e.target as Node)) return
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return
      setSettingsOpen(false); setMenuOpenId(null)
    }
    window.addEventListener('pointerdown', close); window.addEventListener('keydown', close)
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', close) }
  }, [settingsOpen, menuOpenId])

  React.useEffect(() => {
    if (prefs.autoDismissSeconds <= 0) { setRemainingById({}); return }
    setRemainingById(prev => Object.fromEntries(notices.map(n => [n.runId, prev[n.runId] && prev[n.runId]! <= prefs.autoDismissSeconds ? prev[n.runId]! : prefs.autoDismissSeconds])))
  }, [notices, prefs.autoDismissSeconds])

  React.useEffect(() => {
    if (prefs.autoDismissSeconds <= 0 || notices.length === 0) return
    const timer = setInterval(() => {
      const s = tickRef.current
      if (s.sec <= 0 || s.notices.length === 0) return
      setRemainingById(prev => {
        const next = { ...prev }, expired: string[] = []
        let changed = false
        for (const n of s.notices) {
          if (s.hoveredId === n.runId || s.customOpenId === n.runId || s.settingsOpen) continue
          const left = (next[n.runId] ?? s.sec) - 1; changed = true
          if (left <= 0) { delete next[n.runId]; expired.push(n.runId) } else next[n.runId] = left
        }
        if (expired.length > 0) queueMicrotask(() => { for (const id of expired) store.dismiss(id) })
        return changed ? next : prev
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [prefs.autoDismissSeconds, notices.length > 0, store])

  if (notices.length === 0) return null

  const mutateOrThrow = async (op: () => ReturnType<AutomationServiceApi['list']>) => { if (!await catalog.mutate(op)) throw new Error('failed') }
  const runAction = async (id: string, fn: () => Promise<void>) => {
    if (busyId === id) return
    setBusyId(id); setErrorById(p => { const n = { ...p }; delete n[id]; return n })
    try { await fn() } catch { setErrorById(p => ({ ...p, [id]: t('toastActionFailed') })) }
    finally { setBusyId(c => c === id ? null : c) }
  }
  const snoozeTo = (n: RunNotice, at: string) => runAction(n.runId, async () => {
    await mutateOrThrow(() => automation.create({ name: n.taskName, prompt: n.prompt || n.taskName, executionMode: 'reminder', schedule: { frequency: 'once', at } }))
    await mutateOrThrow(() => automation.markRunViewed({ taskId: n.taskId, runId: n.runId }))
    setCustomOpenId(null); store.dismiss(n.runId)
  })
  const settingsBtn = (size: number) => (
    <button type="button" className="tp-auto-toast-icon-btn" aria-label={t('toastSettings')} aria-expanded={settingsOpen} title={t('toastSettings')}
      onClick={() => { setMenuOpenId(null); setSettingsOpen(v => !v) }}><AutomationIcon name="settings" size={size} /></button>
  )

  return (
    <div ref={rootRef} className="tp-auto-toast-stack" role="region" aria-label={t('toastRegion')} data-testid="automation-reminder-toast-stack">
      {(notices.length > 1 || settingsOpen) && (
        <div className="tp-auto-toast-toolbar">
          {notices.length > 1 && <>
            <span className="tp-auto-toast-toolbar-count">{t('toastBatchCount', { count: notices.length })}</span>
            <button type="button" className="tp-auto-toast-link" onClick={() => store.clear()}>{t('toastDismissAll')}</button>
            <button type="button" className="tp-auto-toast-link" disabled={busyId === '__all__'} onClick={() => void runAction('__all__', async () => {
              for (const n of [...notices]) { await mutateOrThrow(() => automation.markRunViewed({ taskId: n.taskId, runId: n.runId })); store.dismiss(n.runId) }
            })}>{t('toastReadAll')}</button>
          </>}
          {settingsBtn(14)}
        </div>
      )}
      {settingsOpen && (
        <section className="tp-auto-toast-settings" aria-label={t('toastSettings')}>
          <label className="tp-auto-toast-setting-row"><span>{t('toastSettingPopup')}</span><input type="checkbox" checked={prefs.popupEnabled} onChange={e => store.setPrefs({ ...prefs, popupEnabled: e.target.checked })} /></label>
          <label className="tp-auto-toast-setting-row"><span>{t('toastSettingSound')}</span><input type="checkbox" checked={prefs.soundEnabled} onChange={e => store.setPrefs({ ...prefs, soundEnabled: e.target.checked })} /></label>
          <label className="tp-auto-toast-setting-row">
            <span>{t('toastSettingAutoDismiss')}</span>
            <select value={String(prefs.autoDismissSeconds)} onChange={e => { const v = Number(e.target.value); store.setPrefs({ ...prefs, autoDismissSeconds: v === 15 || v === 30 || v === 60 ? v : 0 }) }}>
              <option value="0">{t('toastAutoDismissNever')}</option>
              {[15, 30, 60].map(s => <option key={s} value={String(s)}>{t('toastAutoDismissSeconds', { seconds: s })}</option>)}
            </select>
          </label>
        </section>
      )}
      {notices.map((n, index) => {
        const isReminder = n.executionMode === 'reminder', isError = n.status === 'error'
        const status = catalogSnap.catalog?.tasks.find(x => x.id === n.taskId)?.status ?? (n.frequency === 'once' ? 'completed' : n.taskActive ? 'active' : 'paused')
        const toggle = taskToggleState(status, n.frequency)
        const busy = busyId === n.runId || busyId === '__all__'
        const summary = isError && n.error ? n.error : (n.prompt && n.prompt.trim() !== n.taskName.trim() ? n.prompt : '')
        const paused = hoveredId === n.runId || customOpenId === n.runId || settingsOpen
        const remaining = prefs.autoDismissSeconds > 0 ? (remainingById[n.runId] ?? prefs.autoDismissSeconds) : 0
        const progress = prefs.autoDismissSeconds > 0 ? Math.max(0, Math.min(100, (remaining / prefs.autoDismissSeconds) * 100)) : 0
        return (
          <section key={n.runId} className="tp-auto-toast" data-status={isError ? 'error' : isReminder ? 'reminder' : 'completed'} data-testid={`automation-reminder-toast-${n.runId}`}
            role={isError ? 'alert' : 'status'} onMouseEnter={() => setHoveredId(n.runId)} onMouseLeave={() => setHoveredId(c => c === n.runId ? null : c)}>
            <header className="tp-auto-toast-header">
              <span className="tp-auto-toast-badge">
                <i className="tp-auto-toast-dot" aria-hidden="true" />
                <span>{t(isError ? 'notificationError' : isReminder ? 'toastReminderTitle' : 'notificationCompleted')}</span>
                {prefs.autoDismissSeconds > 0 && <span className="tp-auto-toast-countdown" data-paused={paused} title={paused ? t('toastCountdownPaused') : undefined}>{paused ? t('toastCountdownPausedSeconds', { seconds: remaining }) : `${remaining}s`}</span>}
              </span>
              <span className="tp-auto-toast-header-actions">
                {toggle.visible && <button type="button" role="switch" aria-checked={toggle.active} aria-label={t(toggle.labelKey)} title={toggle.disabled ? undefined : t(toggle.labelKey)}
                  className="tp-auto-session-toggle tp-auto-toast-toggle" data-active={toggle.active} data-expired={toggle.disabled || undefined} data-tooltip={toggle.disabled ? t(toggle.labelKey) : undefined}
                  aria-disabled={toggle.disabled || undefined} data-testid={`automation-reminder-toggle-${n.runId}`} disabled={!toggle.disabled && (busy || catalogSnap.pending)}
                  onClick={() => { if (!toggle.disabled) void runAction(n.runId, () => mutateOrThrow(() => toggle.active ? automation.pause({ id: n.taskId }) : automation.resume({ id: n.taskId }))) }}><span /></button>}
                <div className="tp-auto-toast-menu-wrap">
                  <button type="button" className="tp-auto-toast-icon-btn" aria-label={t('taskActions')} aria-expanded={menuOpenId === n.runId} title={t('taskActions')}
                    onClick={() => setMenuOpenId(c => c === n.runId ? null : n.runId)}><AutomationIcon name="more" size={14} /></button>
                  {menuOpenId === n.runId && (
                    <div className="tp-auto-toast-menu" role="menu">
                      <button type="button" role="menuitem" onClick={() => { setMenuOpenId(null); store.dismiss(n.runId); openTask(n.taskId) }}>{t('toastEditTask')}</button>
                      {!isReminder && <button type="button" role="menuitem" disabled={busy} onClick={() => { setMenuOpenId(null); void runAction(n.runId, async () => { await mutateOrThrow(() => automation.runNow({ id: n.taskId })); await mutateOrThrow(() => automation.markRunViewed({ taskId: n.taskId, runId: n.runId })); store.dismiss(n.runId) }) }}>{t('toastRerun')}</button>}
                    </div>
                  )}
                </div>
                {index === 0 && notices.length === 1 && settingsBtn(13)}
                <button type="button" className="tp-auto-toast-close" aria-label={t('close')} onClick={() => store.dismiss(n.runId)}>×</button>
              </span>
            </header>
            <button type="button" className="tp-auto-toast-title" title={t('toastEditTask')} onClick={() => { store.dismiss(n.runId); openTask(n.taskId) }}>{n.taskName}</button>
            {summary && <p className="tp-auto-toast-body">{summary}</p>}
            {errorById[n.runId] && <p className="tp-auto-toast-error" role="alert">{errorById[n.runId]}</p>}
            {customOpenId === n.runId && (
              <div className="tp-auto-toast-custom-snooze">
                <input type="number" min={1} max={1440} step={1} value={customMinutes} aria-label={t('toastSnoozeCustom')}
                  onChange={e => { setCustomMinutes(e.target.value); setErrorById(p => { const c = { ...p }; delete c[n.runId]; return c }) }}
                  onKeyDown={e => { if (e.key === 'Enter') { const m = parseCustomSnoozeMinutes(customMinutes); if (m === null) setErrorById(p => ({ ...p, [n.runId]: t('toastSnoozeInvalid') })); else void snoozeTo(n, new Date(Date.now() + m * 60_000).toISOString()) } }} />
                <span>{t('toastMinutesUnit')}</span>
                <button type="button" className="tp-auto-toast-btn tp-auto-toast-primary" disabled={busy} onClick={() => { const m = parseCustomSnoozeMinutes(customMinutes); if (m === null) setErrorById(p => ({ ...p, [n.runId]: t('toastSnoozeInvalid') })); else void snoozeTo(n, new Date(Date.now() + m * 60_000).toISOString()) }}>{t('done')}</button>
                <button type="button" className="tp-auto-toast-btn" onClick={() => setCustomOpenId(null)}>{t('cancel')}</button>
              </div>
            )}
            <footer className="tp-auto-toast-actions">
              <label className="tp-auto-toast-snooze">
                <span>{t('toastSnooze')}</span><AutomationIcon name="down" size={12} />
                <select aria-label={t('toastSnooze')} defaultValue="" disabled={busy} data-testid={`automation-reminder-snooze-${n.runId}`} onChange={e => {
                  const v = e.target.value; e.target.value = ''
                  if (v === 'tomorrow9') void snoozeTo(n, nextTomorrowNineIso())
                  else if (v === 'custom') setCustomOpenId(n.runId)
                  else if (Number(v) > 0) void snoozeTo(n, new Date(Date.now() + Number(v) * 60_000).toISOString())
                }}>
                  <option value="" disabled>{t('toastSnoozePick')}</option>
                  {SNOOZE_MINUTES.map(m => <option key={m} value={String(m)}>{t('toastSnoozeMinutes', { minutes: m })}</option>)}
                  <option value="tomorrow9">{t('toastSnoozeTomorrow9')}</option>
                  <option value="custom">{t('toastSnoozeCustom')}</option>
                </select>
              </label>
              <button type="button" className="tp-auto-toast-btn tp-auto-toast-ghost" disabled={busy} onClick={() => void runAction(n.runId, async () => { await mutateOrThrow(() => automation.markRunViewed({ taskId: n.taskId, runId: n.runId })); store.dismiss(n.runId) })}>{t('toastDismiss')}</button>
              {n.hasConversation && n.conversationId
                ? <button type="button" className="tp-auto-toast-btn tp-auto-toast-primary" disabled={busy} onClick={() => { store.dismiss(n.runId); void catalog.mutate(() => automation.markRunViewed({ taskId: n.taskId, runId: n.runId })); openConversation(n.conversationId!, n.taskName) }}>{t('toastOpenSession')}</button>
                : <button type="button" className="tp-auto-toast-btn tp-auto-toast-primary" disabled={busy} onClick={() => { store.dismiss(n.runId); openRun({ taskId: n.taskId, runId: n.runId }) }}>{t('toastViewHistory')}</button>}
            </footer>
            {prefs.autoDismissSeconds > 0 && <div className="tp-auto-toast-progress" aria-hidden="true"><span style={{ width: `${progress}%` }} data-paused={paused} /></div>}
          </section>
        )
      })}
    </div>
  )
}
