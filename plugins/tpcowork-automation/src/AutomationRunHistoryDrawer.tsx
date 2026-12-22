/** WorkBuddy-style right-side Run History drawer for scheduled task sessions. */
import * as React from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AutomationRunRequest, AutomationServiceApi } from './types.ts'
import type { AutomationCatalog } from './ui-state.ts'
import type { HistoryDrawerStore } from './AutomationSessionHeader.tsx'
import type { UiKey } from './ui-locales.ts'
import { isUnread } from './run-history.ts'

interface DrawerProps {
  drawer: HistoryDrawerStore
  catalog: AutomationCatalog
  automation: AutomationServiceApi
  locale: string
  openRun(target: AutomationRunRequest): void
  openConversation(sessionId: SessionId, title: string): void
  t(key: UiKey, params?: Record<string, string | number>): string
}

function formatRunDate(at: number, locale: string, t: DrawerProps['t']): string {
  const date = new Date(at)
  const now = new Date()
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((dayStart(now) - dayStart(date)) / 86_400_000)
  const prefix = diffDays === 0 ? t('today') : diffDays === 1 ? t('yesterday') : diffDays === -1 ? t('drawerTomorrow') : ''
  const formatted = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
  return prefix ? `${prefix} ${formatted}` : formatted
}

export function AutomationRunHistoryDrawer({ drawer, catalog, automation, locale, openRun, openConversation, t }: DrawerProps): React.ReactElement | null {
  const state = React.useSyncExternalStore(drawer.subscribe, drawer.getSnapshot, drawer.getSnapshot)
  const snapshot = React.useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot)
  if (!state.open || !state.taskId) return null
  const task = snapshot.catalog?.tasks.find(item => item.id === state.taskId)
  if (!task) return null
  const runs = [...task.runs].sort((a, b) => b.startedAt - a.startedAt)
  const nextLabel = task.status === 'paused'
    ? t('paused')
    : task.nextRunAt !== undefined
      ? t('drawerNextRun', { time: formatRunDate(task.nextRunAt, locale, t) })
      : t('drawerNoNextRun')

  return (
    <aside className="tp-auto-drawer" aria-label={t('runs')} data-testid="automation-history-drawer">
      <header className="tp-auto-drawer-header">
        <h2 title={task.name}>{t('runs')}</h2>
        <button type="button" className="tp-auto-toast-close" aria-label={t('close')} onClick={() => drawer.close()}>×</button>
      </header>
      <div className="tp-auto-drawer-list">
        {runs.length === 0 ? (
          <p className="tp-auto-drawer-empty">{t('emptyRuns')}</p>
        ) : (
          runs.map(run => {
            const unread = isUnread(run)
            const current = run.id === state.activeRunId
            const statusKey: UiKey = run.status === 'running'
              ? 'running'
              : run.status === 'error'
                ? 'runError'
                : run.skippedReason
                  ? 'runSkipped'
                  : 'runSuccess'
            const summary = run.status === 'error'
              ? (run.error || t('runFailure'))
              : run.skippedReason
                ? run.skippedReason
                : task.prompt
            return (
              <button
                key={run.id}
                type="button"
                className="tp-auto-drawer-card"
                data-status={run.status}
                data-current={current}
                onClick={() => {
                  const sid = run.conversationId ?? run.sessionId
                  if (run.resultType === 'conversation' && run.conversationAvailable && sid) {
                    if (unread) void catalog.mutate(() => automation.markRunViewed({ taskId: task.id, runId: run.id }))
                    drawer.open(task.id, run.id)
                    openConversation(sid, task.name)
                  } else {
                    drawer.close()
                    openRun({ taskId: task.id, runId: run.id })
                  }
                }}
              >
                <div className="tp-auto-drawer-card-head">
                  <span className="tp-auto-drawer-card-time">{formatRunDate(run.startedAt, locale, t)}</span>
                  <span className="tp-auto-drawer-card-meta">
                    {(run.status === 'error' || run.status === 'running' || Boolean(run.skippedReason)) && (
                      <span className="tp-auto-drawer-card-status" data-status={run.status}>{t(statusKey)}</span>
                    )}
                    {unread && <span className="tp-auto-card-unread-dot" aria-label={t('unread')} />}
                  </span>
                </div>
                {summary && <p className="tp-auto-drawer-card-body">{summary}</p>}
              </button>
            )
          })
        )}
      </div>
      <footer className="tp-auto-drawer-footer">{nextLabel}</footer>
    </aside>
  )
}
