/** Workbench folds experts records; it neither executes nor settles a team. */
import type { Context } from '@deepseek-ai/cordis'
import { pluginRecordOf, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import { emitDiagnosticLog } from '../../tpcowork-diagnostics/src/logger.ts'
import type {} from '../../tpcowork-experts/src/host.ts'
import { runRecord, runSchema, snapshotSchema, type RunState } from '../../tpcowork-experts/src/schema.ts'
import { taskStatus } from '../../tpcowork-toolbox/src/task-context.ts'
import type {} from './view.ts'
export function registerExpertsProjection(ctx: Context): void {
  ctx.sessionProjections.register<'tpcoworkExperts', RunState | null>({
    key: 'tpcoworkExperts', stateVersion: 1, stateSchema: runSchema.nullable(), init: () => null,
    apply: (state, event) => {
      const record = pluginRecordOf(event)
      if (record?.type !== runRecord) return state
      try {
        return runSchema.parse(record.data)
      } catch (error) {
        emitDiagnosticLog(ctx, {
          level: 'error',
          module: 'workbench',
          event: 'workbench.experts_projection.apply_failed',
          msg: 'Failed to parse experts run record in session projection.',
          data: { recordType: record.type, seq: event.seq },
          error,
        })
        throw error
      }
    },
    wire: { viewSchema: snapshotSchema.nullable(), view: state => {
      if (!state) return null
      try {
        const run = structuredClone(state)
        if (!ctx.experts.active.has(run.runId) && !ctx.agents.get(SessionId(run.context.sessionId))
          && ['running', 'awaiting_delivery', 'awaiting_plan'].includes(taskStatus(run.settlement))) {
          run.settlement.execution = 'interrupted'; run.code = 'process_interrupted'
        }
        return { run, status: taskStatus(run.settlement) }
      } catch (error) {
        emitDiagnosticLog(ctx, {
          level: 'error',
          module: 'workbench',
          event: 'workbench.experts_projection.view_failed',
          msg: 'Failed to project experts run view.',
          sessionId: state.context?.sessionId,
          data: { runId: state.runId },
          error,
        })
        throw error
      }
    } },
  })
}
