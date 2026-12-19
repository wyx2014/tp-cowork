/** Sidebar membership comes from durable run ownership, independently of retained task history. */
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceSessionGroup } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from './session-projection-types.ts'
import type { UiText } from './ui-locales.ts'
import type { AutomationCatalog } from './ui-state.ts'
import type { ScheduledTask } from './types.ts'

/**
 * Collapse multiple run sessions belonging to the same task into one sidebar entry (the latest retained run).
 * Sessions not matched in the current catalog (e.g. cold legacy runs or while loading) remain visible.
 */
export function collapseSessionsByTask<T extends string>(
  ownedIds: readonly T[],
  tasks: readonly ScheduledTask[] | undefined,
): T[] {
  if (!tasks || tasks.length === 0 || ownedIds.length === 0) return [...ownedIds]
  const latestByTask = new Map<string, { sessionId: string; startedAt: number }>()
  const sessionToTask = new Map<string, { taskId: string; startedAt: number }>()
  for (const task of tasks) {
    for (const run of task.runs) {
      const sid = run.conversationId ?? run.sessionId
      if (!sid) continue
      sessionToTask.set(sid, { taskId: task.id, startedAt: run.startedAt })
    }
  }
  for (const id of ownedIds) {
    const info = sessionToTask.get(id)
    if (!info) continue
    const prev = latestByTask.get(info.taskId)
    if (!prev || info.startedAt > prev.startedAt) {
      latestByTask.set(info.taskId, { sessionId: id, startedAt: info.startedAt })
    }
  }
  return ownedIds.filter(id => {
    const info = sessionToTask.get(id)
    if (!info) return true
    return latestByTask.get(info.taskId)?.sessionId === id
  })
}

/** Register the virtual group and hydrate missing ownership projections without opening Agents. */
export function registerAutomationSessionGroup(ctx: Context, t: UiText, catalog?: AutomationCatalog): void {
  const listeners = new Set<() => void>()
  const attempted = new Set<string>()
  const refreshedFor = new Set<string>()
  let disposed = false
  let reading = false
  let snapshot: WorkspaceSessionGroup = { key: 'tpcowork:scheduled-sessions', label: t('scheduledSessions'), icon: 'clock', sessionIds: [] }
  const hydrate = async () => {
    if (reading) return
    reading = true
    try {
      while (!disposed) {
        const list = ctx.sessions.list.getSnapshot()
        // This producer's id namespace only selects read candidates; the saved marker decides membership.
        const id = list.ids.find(id => id.startsWith('automation-') && list.projectionsBySession[id]?.values.tpcoworkAutomation === undefined && !attempted.has(id))
        if (id === undefined) break
        attempted.add(id)
        try { await ctx.sessions.refreshProjections(id) }
        catch (error) { if (!disposed) ctx.logger.warn('自动化会话分组读取失败。', error) }
      }
    } finally { reading = false }
  }
  const update = () => {
    const list = ctx.sessions.list.getSnapshot()
    const tasks = catalog?.getSnapshot().catalog?.tasks
    const catalogSessions = new Set<string>()
    if (tasks) {
      for (const task of tasks) {
        for (const run of task.runs) {
          const sid = run.conversationAvailable ? (run.conversationId ?? run.sessionId) : undefined
          if (sid) catalogSessions.add(sid)
        }
      }
    }
    const rawOwned = list.ids.filter(id =>
      list.projectionsBySession[id]?.values.tpcoworkAutomation === true || catalogSessions.has(id),
    )
    let needsRefresh = false
    for (const sid of catalogSessions) {
      if (list.byId[sid as keyof typeof list.byId] === undefined && !refreshedFor.has(sid)) {
        refreshedFor.add(sid)
        needsRefresh = true
      }
    }
    if (needsRefresh) {
      void ctx.sessions.refresh().catch(error => { if (!disposed) ctx.logger.warn('自动化会话目录刷新失败。', error) })
    }
    const owned = collapseSessionsByTask(rawOwned, tasks)
    const label = t('scheduledSessions')
    if (snapshot.label !== label || owned.length !== snapshot.sessionIds.length || owned.some((id, index) => id !== snapshot.sessionIds[index])) {
      snapshot = { ...snapshot, label, sessionIds: owned }
      for (const listener of listeners) listener()
    }
    void hydrate()
  }
  ctx.effect(() => {
    const unlist = ctx.sessions.list.subscribe(update)
    const unlocale = ctx.locale.subscribe(update)
    const uncatalog = catalog?.subscribe(update) ?? (() => {})
    update()
    // Reconcile entries left by older clients that missed cold-Session deletion notifications.
    void ctx.sessions.refresh().catch(error => { if (!disposed) ctx.logger.warn('自动化会话目录刷新失败。', error) })
    return () => { disposed = true; unlist(); unlocale(); uncatalog(); listeners.clear() }
  })
  ctx.on('connection/reset', () => { attempted.clear(); refreshedFor.clear(); update() })
  ctx.effect(() => ctx.uiWorkspace.registerSessionGroup({
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }))
}
