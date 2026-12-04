import { createUserMessage } from '@deepseek-ai/dsh-llm';

export const name = 'tpcowork-workbench';
export const inject = ['sessionProjections', 'tools'];

function logWorkbench(ctx, { level, event, msg, sessionId, turnId, data, error }) {
  const diagnostics = typeof ctx.get === 'function' ? ctx.get('diagnostics') : undefined;
  const errInfo = error instanceof Error
    ? { name: error.name, message: error.message, ...(error.code !== undefined ? { code: String(error.code) } : {}), ...(error.stack ? { stack: error.stack.slice(0, 2000) } : {}) }
    : error !== undefined ? { message: String(error) } : undefined;
  if (typeof diagnostics?.log === 'function') {
    try {
      diagnostics.log({
        level, process: 'host', module: 'workbench', event, msg,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(turnId !== undefined ? { turnId: String(turnId) } : {}),
        ...(data !== undefined ? { data } : {}),
        ...(errInfo !== undefined ? { error: errInfo } : {}),
      });
      return;
    } catch { /* fallback to ctx.logger */ }
  }
  try {
    const logger = typeof ctx.logger === 'function' ? ctx.logger('workbench') : ctx.logger;
    const suffix = [
      ...(sessionId !== undefined ? [`sessionId=${sessionId}`] : []),
      ...(turnId !== undefined ? [`turnId=${String(turnId)}`] : []),
      ...(data ? [`data=${JSON.stringify(data)}`] : []),
      ...(errInfo ? [`error=${errInfo.name ?? 'Error'}: ${errInfo.message}`] : []),
    ].join(' ');
    logger?.[level]?.(`[workbench] ${event} ${msg}${suffix ? ` ${suffix}` : ''}`);
  } catch { /* diagnostic logging must never break reminder flow */ }
}

const instructions = '请核对本轮任务清单，并调用 todo_write 写回完整清单：'
  + '已经实际完成的步骤标记 completed；已经成功交付的文件，其对应的交付步骤也应标记 completed。'
  + '未完成或等待用户的步骤保留 pending，并在回复中说明原因。'
  + '不要仅因准备结束回复就把未完成的工作标为 completed，也不要为了更新状态而重复生成或交付文件。';

function reminder(text) {
  return createUserMessage({
    content: [{ type: 'text', text: `${text}\n${instructions}` }],
    source: { kind: 'tpcowork-task-completion', form: 'notice', summary: '核对任务完成状态' },
  });
}

/** Remind the owning agent to reconcile its plan; only todo_write changes task status. */
export function apply(ctx) {
  const remindedTurns = new WeakMap();
  function todosFor(agent) {
    if (!ctx.tools.get('todo_write', { agent: agent.id })) return null;
    return ctx.sessionProjections.stateOf(agent.session, 'todos');
  }

  ctx.on('tools/result', (exec, result) => {
    if (exec.name !== 'present' || !exec.agent || exec.signal.aborted
      || result.isError) return;
    try {
      const todos = todosFor(exec.agent);
      if (!todos?.some(todo => todo.status !== 'completed')) return;
      const pendingCount = todos.filter(todo => todo.status !== 'completed').length;
      exec.agent.inject(reminder('文件交付已成功。发送最终回复前，请同步实际任务进度。'));
      logWorkbench(ctx, {
        level: 'info', event: 'workbench.reminder.present_injected',
        msg: 'Injected task completion reminder after file delivery.',
        sessionId: exec.agent.id, data: { pendingCount, totalTodos: todos.length },
      });
    } catch (error) {
      logWorkbench(ctx, {
        level: 'warn', event: 'workbench.reminder.failed',
        msg: 'Failed to inject post-present task completion reminder.',
        sessionId: exec.agent.id, data: { trigger: 'tools/result' }, error,
      });
    }
  });

  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (signal.aborted || remindedTurns.get(agent) === turn) return;
    try {
      const todos = todosFor(agent);
      if (!todos?.some(todo => todo.status === 'in_progress')) return;
      const lastMessage = agent.session.snapshotEvents().findLast(event =>
        event.type === 'assistant/message' && event.data.turn === turn);
      const finish = lastMessage?.data.stream?.at(-1);
      // Token limits and tool-directed stops must not be turned into more model work.
      if (finish?.type !== 'chunk' || finish.chunk.type !== 'finish'
        || finish.chunk.reason.kind !== 'stop') return;
      remindedTurns.set(agent, turn);
      const inProgressCount = todos.filter(todo => todo.status === 'in_progress').length;
      agent.steer(reminder('本轮即将结束，但任务清单仍有进行中的步骤。请先核对并更新状态，再结束回复。'));
      logWorkbench(ctx, {
        level: 'info', event: 'workbench.reminder.turn_stopping_steered',
        msg: 'Steered agent to reconcile in-progress todos before stopping turn.',
        sessionId: agent.id, turnId: turn, data: { inProgressCount, totalTodos: todos.length },
      });
    } catch (error) {
      logWorkbench(ctx, {
        level: 'warn', event: 'workbench.reminder.failed',
        msg: 'Failed to evaluate or steer turn-stopping task completion reminder.',
        sessionId: agent.id, turnId: turn, data: { trigger: 'agent/turn-stopping' }, error,
      });
    }
  });
}
