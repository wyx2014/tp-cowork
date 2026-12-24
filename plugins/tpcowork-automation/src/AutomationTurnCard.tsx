/** Inline WorkBuddy-style card shown below the assistant reply that created a scheduled task. */
import * as React from 'react'
import type { AutomationServiceApi, AutomationTaskId } from './types.ts'
import type { AutomationCatalog } from './ui-state.ts'
import type { UiKey } from './ui-locales.ts'
import { AutomationIcon } from './AutomationIcon.tsx'
import { scheduleDescription } from './schedule-format.ts'

interface TurnCardProps {
  sessionId: string
  turn: number
  catalog: AutomationCatalog
  automation: AutomationServiceApi
  openTask(taskId: AutomationTaskId): void
  locale: string
  t(key: UiKey, params?: Record<string, string | number>): string
}

export function AutomationTurnCard({ sessionId, turn, catalog, automation, openTask, locale, t }: TurnCardProps): React.ReactElement | null {
  const snapshot = React.useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot)
  const [runningId, setRunningId] = React.useState<AutomationTaskId | null>(null)
  const matched = React.useMemo(
    () => (snapshot.catalog?.tasks ?? [])
      .filter(task => task.originSessionId === sessionId && task.originTurn === turn)
      .sort((a, b) => a.createdAt - b.createdAt),
    [snapshot.catalog, sessionId, turn],
  )
  if (matched.length === 0) return null

  return (
    <div className="tp-auto-turn-cards">
      {matched.map(task => {
        const busy = runningId === task.id || task.runs.some(run => run.status === 'running')
        return (
          <div key={task.id} className="tp-auto-turn-card" data-testid={`automation-turn-card-${task.id}`}>
            <span className="tp-auto-turn-card-icon" aria-hidden="true">
              <AutomationIcon name="clock" size={16} />
            </span>
            <div className="tp-auto-turn-card-body">
              <div className="tp-auto-turn-card-title">{task.name}</div>
              <div className="tp-auto-turn-card-sub">{scheduleDescription(task.schedule, t, locale)}</div>
            </div>
            <div className="tp-auto-turn-card-actions">
              <button type="button" className="tp-auto-turn-card-open" onClick={() => openTask(task.id)}>
                {t('turnCardOpen')}
              </button>
              <button
                type="button"
                className="tp-auto-turn-card-run"
                disabled={busy || snapshot.pending}
                onClick={() => {
                  setRunningId(task.id)
                  void catalog.mutate(() => automation.runNow({ id: task.id })).finally(() => setRunningId(null))
                }}
              >
                {t(busy ? 'running' : 'run')}
              </button>
            </div>
          </div>
        )
      })}
    </div>
  )
}

