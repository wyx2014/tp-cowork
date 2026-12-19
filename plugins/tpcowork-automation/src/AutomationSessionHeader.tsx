/** WorkBuddy-style session header controls shown only on scheduled task run conversations. */
import * as React from 'react'
import type { AutomationServiceApi, AutomationTaskId, ScheduledTask, ScheduledTaskRun } from './types.ts'
import type { AutomationCatalog } from './ui-state.ts'
import type { UiKey } from './ui-locales.ts'
import { AutomationIcon } from './AutomationIcon.tsx'

export interface HistoryDrawerState {
  open: boolean
  taskId?: AutomationTaskId | undefined
  activeRunId?: string | undefined
}

export interface HistoryDrawerStore {
  getSnapshot(): HistoryDrawerState
  subscribe(listener: () => void): () => void
  toggle(taskId: AutomationTaskId, activeRunId?: string): void
  open(taskId: AutomationTaskId, activeRunId?: string): void
  close(): void
}

export function createHistoryDrawerStore(): HistoryDrawerStore {
  let state: HistoryDrawerState = { open: false }
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of listeners) listener() }
  return {
    getSnapshot: () => state,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    toggle: (taskId, activeRunId) => {
      if (state.open && state.taskId === taskId) state = { open: false }
      else state = { open: true, taskId, activeRunId }
      emit()
    },
    open: (taskId, activeRunId) => {
      state = { open: true, taskId, activeRunId }
      emit()
    },
    close: () => {
      if (!state.open) return
      state = { open: false }
      emit()
    },
  }
}

export function findTaskRunBySession(
  tasks: readonly ScheduledTask[] | undefined,
  sessionId: string | undefined,
): { task: ScheduledTask; run?: ScheduledTaskRun | undefined } | undefined {
  if (!tasks || !sessionId) return undefined
  for (const task of tasks) {
    const run = task.runs.find(item => item.conversationId === sessionId || item.sessionId === sessionId)
    if (run) return { task, run }
  }
  const origins = tasks.filter(task => task.originSessionId === sessionId)
  if (origins.length === 0) return undefined
  const latest = origins.sort((a, b) => b.updatedAt - a.updatedAt)[0]!
  return { task: latest, run: latest.runs[0] }
}

interface HeaderProps {
  sessionId?: string | undefined
  catalog: AutomationCatalog
  automation: AutomationServiceApi
  drawer: HistoryDrawerStore
  openTask(taskId: AutomationTaskId): void
  t(key: UiKey, params?: Record<string, string | number>): string
}

export function AutomationSessionHeader({ sessionId, catalog, automation, drawer, openTask, t }: HeaderProps): React.ReactElement | null {
  const snapshot = React.useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot)
  const drawerState = React.useSyncExternalStore(drawer.subscribe, drawer.getSnapshot, drawer.getSnapshot)
  const [toggling, setToggling] = React.useState(false)
  const match = findTaskRunBySession(snapshot.catalog?.tasks, sessionId)
  React.useEffect(() => {
    if (!drawerState.open) return
    if (!match || match.task.id !== drawerState.taskId) drawer.close()
  }, [sessionId, match?.task.id, drawerState.open, drawerState.taskId, drawer])
  if (!match) return null
  const { task, run } = match
  const active = task.status === 'active'
  const canToggle = task.status === 'active' || task.status === 'paused'
  const historyOpen = drawerState.open && drawerState.taskId === task.id

  const toggleStatus = async () => {
    if (toggling || !canToggle) return
    setToggling(true)
    try {
      await catalog.mutate(() => active ? automation.pause({ id: task.id }) : automation.resume({ id: task.id }))
    } finally {
      setToggling(false)
    }
  }

  return (
    <div className="tp-auto-session-controls" data-testid="automation-session-header-controls">
      <button
        type="button"
        className="tp-auto-session-btn"
        title={t('toastEditTask')}
        aria-label={t('toastEditTask')}
        onClick={() => openTask(task.id)}
      >
        <AutomationIcon name="edit" size={14} />
      </button>
      {canToggle && (
        <button
          type="button"
          role="switch"
          aria-checked={active}
          aria-label={active ? t('pause') : t('resume')}
          title={active ? t('pause') : t('resume')}
          className="tp-auto-session-toggle"
          data-active={active}
          disabled={toggling || snapshot.pending}
          onClick={() => void toggleStatus()}
        >
          <span />
        </button>
      )}
      <button
        type="button"
        className="tp-auto-session-btn"
        data-active={historyOpen}
        aria-pressed={historyOpen}
        title={t('runs')}
        aria-label={t('runs')}
        onClick={() => drawer.toggle(task.id, run?.id)}
      >
        <AutomationIcon name="clock" size={15} />
      </button>
    </div>
  )
}
