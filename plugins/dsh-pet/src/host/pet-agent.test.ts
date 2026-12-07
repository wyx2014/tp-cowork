/**
 * 桌宠 DSH 原生 Agent 运行器契约测试（Issue #24 C）：
 * 1. 无 `agents` 服务时自动返回 null 走裸调降级；
 * 2. 会话 ID 固定以 `dsh-pet-` 开头；
 * 3. `call-command.ts` 本地直拨兼容：用户消息不拼 `\n\n[动作]`、带 `source.rpcId`，本地直拨 `assistant/message` 完整回传；
 * 4. 技能/工具调用：`tool/call` 推送状态、`agent/assistant-stream` 防闪烁流式增量、结束提取 `[动作:...]`/`[图:...]`；
 * 5. 防卡死策略：`approval/policy = 'never'` + `approval/request` 确定性返回 `'rejected'` + `user-questions/request` 立即抛普通 Error；
 * 6. `resetPet` 释放 Agent 并清理持久化会话；模型切换下一轮即生效；
 * 7. 自循环屏蔽：`shouldNotifySession` 对 `dsh-pet-*` 返回 false，`registerSessionWatch` 完全忽略 `dsh-pet-*`。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createPetAgentRunner } from './pet-agent.ts';
import { shouldNotifySession } from './notify-events.ts';
import { isPetSessionId, PET_SESSION_PREFIX } from './pet-session-id.ts';
import { registerSessionWatch } from './plugin/session-watch.ts';
import { WorkStatusStore } from './work-status.ts';

interface FakeListener {
  fn: (...args: unknown[]) => unknown;
  prepend: boolean;
}

/** 轻量可观测 DSH AgentHarness 替身，还原 `agents.create`、`setup`、`agentCtx.on`、瀑布流与 `session/event`。 */
function createFakeAgentRuntime(options: {
  behavior?: (harness: {
    sessionId: string;
    message: Record<string, unknown>;
    emit: (event: string, ...args: unknown[]) => void;
    runWaterfall: (
      event: string,
      base: () => Promise<Record<string, unknown>>,
      ...args: unknown[]
    ) => Promise<Record<string, unknown>>;
    session: { id: string; header: { id: string }; append: (type: string, data: unknown) => void };
    sections: Array<{ name: string; interpolate?: boolean; text: () => string }>;
    contexts: Array<{ name: string; interpolate?: boolean; text: () => string }>;
    appendedEvents: Array<{ type: string; data: unknown }>;
  }) => Promise<void>;
}) {
  const createdSessions: string[] = [];
  const deletedPersisted: string[] = [];
  const disposedSessions: string[] = [];
  let mountedPreset: string | undefined;
  let lastCreatedOptions: Record<string, unknown> | undefined;
  let lastRunCtx: {
    emit: (event: string, ...args: unknown[]) => void;
    callFirst: (event: string, ...args: unknown[]) => unknown;
    runWaterfall: (
      event: string,
      base: () => Promise<Record<string, unknown>>,
      ...args: unknown[]
    ) => Promise<Record<string, unknown>>;
    appendedEvents: Array<{ type: string; data: unknown }>;
    sections: Array<{ name: string; interpolate?: boolean; text: () => string }>;
    contexts: Array<{ name: string; interpolate?: boolean; text: () => string }>;
  } | null = null;

  const agents = {
    async create(req: {
      sessionId?: string;
      agentOptions?: Record<string, unknown>;
      setup?: (agentCtx: Record<string, unknown>, agent: Record<string, unknown>) => Promise<void> | void;
    }) {
      const sessionId = req.sessionId ?? `${PET_SESSION_PREFIX}fake`;
      createdSessions.push(sessionId);
      lastCreatedOptions = req.agentOptions;
      const listeners = new Map<string, FakeListener[]>();
      const appendedEvents: Array<{ type: string; data: unknown }> = [];
      const sections: Array<{ name: string; interpolate?: boolean; text: () => string }> = [];
      const contexts: Array<{ name: string; interpolate?: boolean; text: () => string }> = [];

      const emit = (event: string, ...args: unknown[]): void => {
        for (const l of listeners.get(event) ?? []) {
          l.fn(...args);
        }
      };
      const callFirst = (event: string, ...args: unknown[]): unknown => {
        const first = listeners.get(event)?.[0];
        return first ? first.fn(...args) : undefined;
      };
      const runWaterfall = async (
        event: string,
        base: () => Promise<Record<string, unknown>>,
        ...args: unknown[]
      ): Promise<Record<string, unknown>> => {
        const chain = listeners.get(event) ?? [];
        const invoke = async (idx: number): Promise<Record<string, unknown>> => {
          if (idx >= chain.length) return base();
          return (await chain[idx]!.fn(...args, () => invoke(idx + 1))) as Record<string, unknown>;
        };
        return invoke(0);
      };

      const session = {
        id: sessionId,
        header: { id: sessionId },
        append(type: string, data: unknown) {
          appendedEvents.push({ type, data });
          emit('session/event', session, { type, data });
        },
      };

      const agentCtx = {
        on(event: string, fn: (...args: unknown[]) => unknown, opts?: { prepend?: boolean }) {
          const list = listeners.get(event) ?? [];
          const entry = { fn, prepend: opts?.prepend === true };
          if (entry.prepend) list.unshift(entry);
          else list.push(entry);
          listeners.set(event, list);
          return () => {
            const idx = list.indexOf(entry);
            if (idx >= 0) list.splice(idx, 1);
          };
        },
        systemPrompt: {
          section(spec: { name: string; interpolate?: boolean; text: () => string }) {
            sections.push(spec);
            return () => {};
          },
          context(spec: { name: string; interpolate?: boolean; text: () => string }) {
            contexts.push(spec);
            return () => {};
          },
        },
      };

      let idlePromise: Promise<void> = Promise.resolve();
      const agent = {
        id: sessionId,
        ctx: agentCtx,
        session,
        followup(message: Record<string, unknown>) {
          idlePromise = (async () => {
            if (options.behavior) {
              await options.behavior({
                sessionId,
                message,
                emit,
                runWaterfall,
                session,
                sections,
                contexts,
                appendedEvents,
              });
            }
          })();
        },
        whenIdle: () => idlePromise,
        cancel: () => {},
      };

      await req.setup?.(agentCtx, agent);
      lastRunCtx = { emit, callFirst, runWaterfall, appendedEvents, sections, contexts };

      return {
        agent,
        dispose: async () => {
          disposedSessions.push(sessionId);
        },
      };
    },
  };

  const agentPresets = {
    resolve: async () => ({ id: 'default-preset' }),
    mount: async (_ctx: unknown, id: string) => {
      mountedPreset = id;
    },
  };

  const sessionPersistence = {
    stat: async (id: string) => ({ revision: id ? 1 : 0 }),
    delete: async (id: string) => {
      deletedPersisted.push(id);
      return true;
    },
  };

  let defaultModel = { provider: 'hub', model: 'deepseek-chat' };
  const modelEfforts: Record<string, string[]> = {
    'hub/deepseek-chat': ['none', 'medium'],
    'hub/gpt-fast': ['off', 'high'],
  };

  const ctx = {
    agentDefaultModel: { currentSelection: () => defaultModel },
    llm: {
      resolveModelInfo: async (provider: string, model: string) => {
        const ids = modelEfforts[`${provider}/${model}`];
        return ids ? { reasoning: { efforts: ids.map((id) => ({ id })) } } : {};
      },
    },
  };
  const services: Record<string, unknown> = {
    agents,
    agentPresets,
    sessionPersistence,
    profileContext: { cwd: '/tmp' },
  };

  const runner = createPetAgentRunner({
    ctx,
    optionalService: (name) => services[name],
    userRoot: '/tmp',
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  return {
    runner,
    createdSessions,
    deletedPersisted,
    disposedSessions,
    getMountedPreset: () => mountedPreset,
    getLastCreatedOptions: () => lastCreatedOptions,
    getLastRunCtx: () => lastRunCtx,
    setDefaultModel: (provider: string, model: string) => {
      defaultModel = { provider, model };
    },
  };
}

describe('createPetAgentRunner —— 原生 DSH Agent 接入与边界保障（Issue #24 C）', () => {
  test('无 agents 服务时返回 null，调用方可优雅降级回裸 LLM', async () => {
    const runner = createPetAgentRunner({
      ctx: {
        agentDefaultModel: { currentSelection: () => ({ provider: 'hub', model: 'deepseek-chat' }) },
        llm: { listProviders: () => [] },
      },
      optionalService: () => undefined,
      userRoot: '/tmp',
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(runner.isAvailable(), false);
    const result = await runner.runTurn({
      petId: 'main',
      system: '你是桌宠',
      history: [],
      userText: '你好',
      pool: [],
      actions: [],
    });
    assert.equal(result, null);
  });

  test('call-command.ts 本地直拨兼容：用户消息保持纯净单行且带 rpcId，不拼 [动作] 尾巴，直拨回复正常返回', async () => {
    let seenMessage: Record<string, unknown> | undefined;
    let seenDirective = '';
    const rt = createFakeAgentRuntime({
      behavior: async ({ message, session, contexts }) => {
        seenMessage = message;
        seenDirective = contexts.find((c) => c.name === 'dsh-pet:turn-directive')?.text() ?? '';
        // 模拟 tpcowork-toolbox/src/host/skills/call-command.ts 的本地直拨：直接写 assistant/message，无流式 chunk
        session.append('turn/start', { turn: 1 });
        session.append('assistant/message', {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '已发起呼叫：张三（分机 8001）。' }] },
        });
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      },
    });

    const result = await rt.runner.runTurn({
      petId: 'main',
      system: '人设含 {{花括号}} 也不报错',
      history: [],
      userText: '拨打张三',
      pool: [{ name: '可爱', desc: '卖萌' }],
      actions: ['挥手'],
    });

    assert.equal(result?.ok, true);
    assert.equal(result?.ok === true ? result.text : '', '已发起呼叫：张三（分机 8001）。');
    assert.equal(rt.getMountedPreset(), 'default-preset');
    assert.ok(isPetSessionId(rt.runner.sessionIdOf('main')), '会话 ID 必须带 dsh-pet- 前缀');

    // 验证 call-command.ts 命中所需的全部条件
    const blocks = seenMessage?.content as Array<{ type: string; text?: string }>;
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]?.text, '拨打张三', '用户消息原文不得拼接 \\n\\n[动作]，保证 call-command 单行匹配');
    const source = seenMessage?.source as { kind?: string; rpcId?: string };
    assert.equal(source.kind, 'user');
    assert.ok(typeof source.rpcId === 'string' && source.rpcId.startsWith('pet-'), '必须携带 rpcId');

    // 验证动作/配图指令落在 turn-directive 且开启 interpolate: false
    assert.ok(seenDirective.includes('挥手'), '动作指令应通过 turn-directive 上下文下发');
    assert.ok(seenDirective.includes('可爱'), '配图指令应通过 turn-directive 上下文下发');
    const runCtx = rt.getLastRunCtx()!;
    assert.equal(runCtx.sections.find((s) => s.name === 'dsh-pet:persona')?.interpolate, false);
    assert.equal(runCtx.contexts.find((c) => c.name === 'dsh-pet:turn-directive')?.interpolate, false);
  });

  test('流式文本防闪烁 + tool/call 状态推送 + 终态动作与配图提取', async () => {
    const deltas: Array<{ delta: string; visible: string }> = [];
    const statuses: Array<{ phase: string; toolName?: string; text?: string }> = [];

    const rt = createFakeAgentRuntime({
      behavior: async ({ emit, session }) => {
        session.append('turn/start', { turn: 1 });
        session.append('tool/call', { turn: 1, name: 'call', arguments: { name: '张三' } });
        emit('agent/assistant-stream', { frame: { type: 'start' } });
        for (const piece of ['好的', '主人[动', '作:挥手]', '！[图:可', '爱]']) {
          emit('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'text-delta', text: piece } } });
        }
        session.append('assistant/message', {
          turn: 1,
          step: 2,
          message: { role: 'assistant', content: [{ type: 'text', text: '好的主人[动作:挥手]！[图:可爱]' }] },
        });
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      },
    });

    const result = await rt.runner.runTurn({
      petId: 'main',
      system: '你是桌宠',
      history: [],
      userText: '帮我打个电话',
      pool: [{ name: '可爱', desc: '卖萌' }],
      actions: ['挥手'],
      callbacks: {
        onDelta: (delta, visible) => deltas.push({ delta, visible }),
        onStatus: (status) => statuses.push(status),
      },
    });

    assert.equal(statuses.length, 1);
    assert.equal(statuses[0]?.phase, 'tool');
    assert.equal(statuses[0]?.toolName, 'call');
    assert.ok(deltas.length >= 2, '应逐段推送流式增量');
    for (const d of deltas) {
      assert.equal(d.visible.includes('[动作'), false, `流式过程不应泄露动作标记: ${d.visible}`);
      assert.equal(d.visible.includes('[图'), false, `流式过程不应泄露配图标记: ${d.visible}`);
    }
    assert.equal(result?.ok, true);
    if (result?.ok) {
      assert.equal(result.text, '好的主人！');
      assert.equal(result.action, '挥手');
      assert.equal(result.image, '可爱');
    }
  });

  test('审批与提问防卡死：policy=never、approval/request=rejected、user-questions 立即抛普通 Error', async () => {
    const rt = createFakeAgentRuntime({
      behavior: async ({ session }) => {
        session.append('turn/start', { turn: 1 });
        session.append('assistant/message', {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] },
        });
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      },
    });

    await rt.runner.runTurn({
      petId: 'main',
      system: '桌宠',
      history: [],
      userText: '测试',
      pool: [],
      actions: [],
    });

    const runCtx = rt.getLastRunCtx()!;
    assert.deepEqual(
      runCtx.appendedEvents.find((e) => e.type === 'approval/policy')?.data,
      { policy: 'never' },
      '必须在 setup 期固定 approval/policy = never',
    );
    const approvalResult = await (runCtx.callFirst('approval/request') as Promise<string>);
    assert.equal(approvalResult, 'rejected', 'approval/request 必须确定性返回 rejected');
    await assert.rejects(
      () => runCtx.callFirst('user-questions/request') as Promise<unknown>,
      (err: unknown) => err instanceof Error && err.name === 'Error' && !('code' in err),
      'user-questions/request 必须立刻抛普通 Error，避免触发 askTimed 120s 退避',
    );
  });

  test('动态模型切换下一轮生效 + resetPet 销毁 Agent 并删除持久化会话', async () => {
    const resolvedRequests: Array<Record<string, unknown>> = [];
    const rt = createFakeAgentRuntime({
      behavior: async ({ runWaterfall, session }) => {
        await runWaterfall('system-prompt/assemble', async () => ({ variables: {} }), {}, {});
        const req = await runWaterfall('agent/request', async () => ({ provider: 'old', model: 'old' }), {});
        resolvedRequests.push(req);
        session.append('turn/start', { turn: 1 });
        session.append('assistant/message', {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        });
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      },
    });

    await rt.runner.runTurn({
      petId: 'main',
      system: '桌宠',
      history: [],
      userText: '第一句',
      pool: [],
      actions: [],
    });
    const sid = rt.runner.sessionIdOf('main')!;
    assert.equal(resolvedRequests[0]?.model, 'deepseek-chat');
    assert.equal(resolvedRequests[0]?.reasoningEffort, 'none');

    // 切换全局默认模型：无需重建 Agent，下一轮立刻用新模型与对应快速推理档位
    rt.setDefaultModel('hub', 'gpt-fast');
    await rt.runner.runTurn({
      petId: 'main',
      system: '桌宠',
      history: [],
      userText: '第二句',
      pool: [],
      actions: [],
    });
    assert.equal(rt.createdSessions.length, 1, '同只宠物复用同一个 Agent 实例');
    assert.equal(resolvedRequests[1]?.model, 'gpt-fast');
    assert.equal(resolvedRequests[1]?.reasoningEffort, 'off');

    // 重置宠物会话：释放 Agent 并清理持久化文件
    await rt.runner.resetPet('main');
    assert.equal(rt.runner.sessionIdOf('main'), undefined);
    assert.deepEqual(rt.disposedSessions, [sid]);
    assert.deepEqual(rt.deletedPersisted, [sid]);
  });

  test('自循环屏蔽：dsh-pet-* 会话不弹通知、不污染工作状态', () => {
    assert.equal(shouldNotifySession({ header: { id: 'dsh-pet-abc' } }), false);
    assert.equal(shouldNotifySession({ id: 'dsh-pet-abc' }), false);
    assert.equal(shouldNotifySession({ header: { id: 'normal-session-1' } }), true);

    const listeners = new Map<string, (...args: unknown[]) => void>();
    const publishedStatuses: unknown[] = [];
    const pushedFrames: unknown[] = [];
    registerSessionWatch({
      ctx: {
        effect: (fn: () => void) => {
          fn();
        },
        on: (event: string, fn: (...args: unknown[]) => void) => {
          listeners.set(event, fn);
        },
      } as never,
      cancelTerminalCleanup: () => {},
      lastTodoText: new Map(),
      lastReplyText: new Map(),
      notifyActivityTimers: new Map(),
      publishWorkStatus: () => {
        publishedStatuses.push('published');
      },
      pushNotifyFrame: (frame) => {
        pushedFrames.push(frame);
      },
      scheduleCompletionNotify: () => {
        pushedFrames.push({ type: 'completion' });
      },
      scheduleTerminalCleanup: () => {},
      terminalTimers: new Map(),
      toolsInFlight: new Map(),
      turnFlags: new Map(),
      workStatus: new WorkStatusStore(),
    });

    listeners.get('session/event')?.({ header: { id: 'dsh-pet-123' } }, { type: 'turn/start', data: { turn: 1 } });
    listeners.get('session/event')?.({ header: { id: 'dsh-pet-123' } }, { type: 'turn/end', data: { turn: 1 } });
    listeners.get('agent/error')?.({ agent: { id: 'dsh-pet-123' }, error: new Error('boom') });

    assert.equal(publishedStatuses.length, 0, '桌宠自身会话不得触发工作状态切换');
    assert.equal(pushedFrames.length, 0, '桌宠自身会话不得触发完成/错误通知');
  });
});
