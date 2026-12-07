/**
 * 桌宠 DSH 原生 Agent 运行器（宿主半侧）：通过可选服务 `agents` 软接入 DSH AgentLoop，
 * 让桌宠对话完整复用原生技能目录（`<available_skills>`）、办公电话本地直拨（`call-command.ts`）、
 * 原生工具（`call` / `extract_image` / `skill` / 文件与命令工具）、MCP 任务租约与流式输出。
 *
 * 独立模式或未挂载 `agents` 时自动报告不可用，由调用方优雅降级回裸 `ctx.llm.stream()`。
 * 必须始终成立：
 * 1. 会话 ID 固定以 {@link PET_SESSION_PREFIX} 开头，供主界面隐藏、归档排除与工作状态/通知屏蔽；
 * 2. 审批策略固定 `approval/policy = 'never'` 并拦截 `approval/request` 与 `user-questions/request`，
 *    绝不在无审批弹窗的桌面透明窗里静默卡死；
 * 3. 用户消息原文保持纯净（不拼 `\n\n[动作]`），确保 `call-command.ts` 单行直拨正则 100% 命中；
 *    动作/配图指令与冷启动历史摘要改走 scoped `systemPrompt.context`。
 * @module dsh-pet/src/host/pet-agent
 */

import { randomUUID } from 'node:crypto';
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { actionInstruction, extractChatAction } from './chat-action.ts';
import { imageInstruction, type ChatGenerateResult, type ChatMemoryMessage } from './chat.ts';
import { sanitizeStreamingChatText } from './chat-stream-filter.ts';
import type { PetImageRef } from './image-attachment.ts';
import { noTextReason } from './llm-call.ts';
import { resolveFastReasoningEffort } from './llm-reasoning.ts';
import type { FileLogger } from './log-file.ts';
import { extractChatImage, type MemeEntry } from './memes.ts';
import { modelCandidates, modelLabel, type ModelRef } from './model-selection.ts';
import { PET_SESSION_PREFIX } from './pet-session-id.ts';
import { toolDetailFromEvent } from './tool-detail.ts';

/** Agent 单轮对话超时（ms）：含技能/工具多步执行，较裸调适当放宽。 */
const AGENT_TURN_TIMEOUT_MS = 120_000;

/** 首次挂载就绪 MCP 时的有界连接超时（ms）：超时不阻塞或打断桌宠对话。 */
const MCP_ATTACH_TIMEOUT_MS = 3_000;

/** 对话进行中的状态通知（流式正文增量 + 工具/技能执行状态）。 */
export interface PetChatStreamCallbacks {
  /** 可见正文增量推进时触发（已做未闭合动作/配图标记防闪烁过滤）。 */
  readonly onDelta?: (delta: string, visibleText: string) => void;
  /** 思考或工具/技能执行状态变化时触发。 */
  readonly onStatus?: (status: {
    readonly phase: 'thinking' | 'tool';
    readonly toolName?: string;
    readonly text?: string;
  }) => void;
}

/** 一次桌宠 Agent 对话的输入。 */
export interface PetAgentRunInput {
  readonly petId: string;
  readonly system: string;
  readonly history: readonly ChatMemoryMessage[];
  readonly userText: string;
  readonly pool: readonly MemeEntry[];
  readonly actions: readonly string[];
  readonly preferred?: ModelRef;
  readonly image?: PetImageRef;
  readonly callbacks?: PetChatStreamCallbacks;
  readonly signal?: AbortSignal;
}

/** 桌宠 Agent 运行器的外部依赖（全部经 optionalService 软取，不进 Cordis inject）。 */
export interface PetAgentRunnerDeps {
  readonly ctx: {
    readonly agentDefaultModel: { currentSelection(): { provider: string; model: string } };
    readonly llm?: unknown;
  };
  readonly optionalService: (name: string) => unknown;
  readonly userRoot: string;
  readonly log: Pick<FileLogger, 'info' | 'warn' | 'error'>;
}

/** DSH `Agent` 最小结构契约。 */
interface AgentLike {
  readonly id: string;
  readonly ctx: AgentCtxLike;
  readonly session: SessionLike;
  followup(message: unknown): void;
  cancel(cause: { readonly kind: 'user' | 'disposed' }): void;
  whenIdle(): Promise<void>;
}

interface SessionLike {
  readonly id: string;
  append(type: string, data: unknown): unknown;
}

interface AgentCtxLike {
  on(event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }): () => void;
  readonly systemPrompt?: {
    section?(spec: {
      readonly name: string;
      readonly order: number;
      readonly text: string | ((context: unknown) => string);
      readonly interpolate?: boolean;
    }): () => void;
    context?(spec: {
      readonly name: string;
      readonly order: number;
      readonly text: string | ((context: unknown) => string);
      readonly interpolate?: boolean;
      readonly required?: boolean;
    }): () => void;
  };
}

interface AgentHandleLike {
  readonly agent: AgentLike;
  dispose(): Promise<void>;
}

interface AgentRegistryLike {
  create(options: {
    readonly sessionId: string;
    readonly meta?: { readonly cwd?: string; readonly agentPreset?: string };
    readonly agentOptions?: {
      readonly provider?: string;
      readonly model?: string;
      readonly reasoningEffort?: unknown;
    };
    readonly signal?: AbortSignal;
    readonly setup?: (agentCtx: AgentCtxLike, agent: AgentLike) => Promise<void> | void;
  }): Promise<AgentHandleLike>;
}

interface AgentPresetsLike {
  resolve(id?: string): Promise<{ readonly id: string }>;
  mount(agentCtx: AgentCtxLike, id: string): Promise<void>;
}

interface WorkingDirectoryLike {
  readonly defaultDirectory?: string;
  ensure?(agent: AgentLike, signal?: AbortSignal): Promise<string>;
}

interface SessionPersistenceLike {
  stat?(sessionId: string): Promise<{ readonly revision?: unknown } | undefined>;
  delete?(sessionId: string, options?: { readonly expectedRevision?: unknown }): Promise<boolean>;
}

interface ToolboxMcpInventoryItem {
  readonly id: string;
  readonly enabled: boolean;
  readonly managed?: boolean;
  readonly configRevision: number;
  readonly readiness?: { readonly state?: string };
}

interface ToolboxMcpLike {
  inventory(): Promise<{ readonly items: readonly ToolboxMcpInventoryItem[] }>;
}

interface TaskMcpLeaseLike {
  readonly signal: AbortSignal;
  close(): Promise<void>;
}

interface ToolboxMcpRuntimeLike {
  openTask(
    context: {
      readonly sessionId: string;
      readonly taskId: string;
      readonly submittedAt: number;
      readonly skills: readonly unknown[];
      readonly mcp: readonly { readonly id: string; readonly configRevision: number; readonly managed?: true }[];
      readonly team: null;
    },
    agentCtx: AgentCtxLike,
    signal: AbortSignal,
  ): Promise<TaskMcpLeaseLike>;
}

interface SelectionState {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: unknown;
}

interface ActiveTurnState {
  turn: number | null;
  stepRawText: string;
  lastVisible: string;
  lastAssistantText: string;
  emittedAnyDelta: boolean;
  stripAction: boolean;
  stripImage: boolean;
  endReason?: { readonly kind?: string; readonly error?: { readonly message?: string } };
  agentError?: unknown;
  callbacks?: PetChatStreamCallbacks;
}

interface PetAgentEntry {
  readonly sessionId: string;
  readonly handle: AgentHandleLike;
  readonly mutable: {
    personaText: string;
    turnDirective: string;
    selection: SelectionState | undefined;
    assembledSelection: SelectionState | undefined;
  };
  activeTurn: ActiveTurnState | null;
  mcpLease: { readonly lease: TaskMcpLeaseLike; readonly abort: AbortController } | null;
  mcpSignature: string;
  mcpCounter: number;
  turnsCompleted: number;
}

/** 从 assistant/message 事件里提取全部文本块并拼接。 */
function extractAssistantEventText(event: unknown): string {
  const content = (event as { data?: { message?: { content?: unknown } } } | null)?.data?.message?.content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') out += text;
    }
  }
  return out;
}

/** 把冷启动前持久化的最近几轮 memory.json 历史折成紧凑只读摘要，避免重启后失忆。 */
function formatPriorHistory(history: readonly ChatMemoryMessage[]): string {
  if (history.length === 0) return '';
  const lines = ['[近期对话回顾（仅供参考，延续上下文语气与记忆）]'];
  for (const m of history) {
    const role = m.role === 'user' ? '用户' : '桌宠';
    const extras: string[] = [];
    if (m.role === 'assistant' && typeof m.action === 'string' && m.action !== '') {
      extras.push(`[动作:${m.action}]`);
    }
    if (m.role === 'assistant' && typeof m.meme === 'string' && m.meme !== '') {
      extras.push(`[图:${m.meme}]`);
    }
    const body = extras.length > 0 ? `${m.content} ${extras.join(' ')}` : m.content;
    lines.push(`${role}: ${body}`);
  }
  return lines.join('\n');
}

/** 构造工具调用的人类可读进度文案。 */
function formatToolStatusText(event: unknown): { toolName: string; text: string } {
  const data = (event as { data?: { name?: unknown; arguments?: unknown } } | null)?.data;
  const toolName = String(data?.name ?? '');
  if (toolName === 'call') return { toolName, text: '正在拨打办公电话…' };
  if (toolName === 'skill') return { toolName, text: '正在加载技能…' };
  if (toolName === 'extract_image') return { toolName, text: '正在识别图片内容…' };
  const detail = toolDetailFromEvent(event as { data?: { name?: unknown; arguments?: unknown } });
  if (detail) return { toolName, text: `正在${detail}…` };
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    return { toolName, text: `正在调用 MCP：${parts[1] ?? toolName}…` };
  }
  return { toolName, text: toolName ? `正在调用工具：${toolName}…` : '正在处理工具调用…' };
}

/** 提取失败原因文案。 */
function errorMessageOf(error: unknown): string {
  if (typeof error === 'string' && error !== '') return error;
  if (error instanceof Error && error.message !== '') return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string' && msg !== '') return msg;
  }
  return '桌宠对话生成失败';
}

/**
 * 创建桌宠 DSH Agent 管理器：按 `petId` 复用会话，支持清空重置、插件卸载清理与优雅降级。
 */
export function createPetAgentRunner(deps: PetAgentRunnerDeps) {
  const { ctx, optionalService, userRoot, log } = deps;
  const entries = new Map<string, PetAgentEntry>();

  const getAgents = (): AgentRegistryLike | undefined => {
    const svc = optionalService('agents') as AgentRegistryLike | undefined;
    return svc && typeof svc.create === 'function' ? svc : undefined;
  };

  /** 当前宿主是否具备创建 DSH Agent 的能力。 */
  const isAvailable = (): boolean => getAgents() !== undefined;

  /** 尽力删除已卸载的桌宠持久化会话文件，避免 `dsh-pet-*` 在磁盘长期堆积。 */
  const purgePersistedSession = async (sessionId: string): Promise<void> => {
    const persistence = optionalService('sessionPersistence') as SessionPersistenceLike | undefined;
    if (!persistence || typeof persistence.delete !== 'function') return;
    try {
      const snapshot = typeof persistence.stat === 'function' ? await persistence.stat(sessionId) : undefined;
      await persistence.delete(sessionId, snapshot === undefined ? undefined : { expectedRevision: snapshot.revision });
    } catch {
      /* 最佳努力清理：会话可能尚未落盘或无持久化服务 */
    }
  };

  /** 释放单只宠物的 Agent 与 MCP 租约，并清理落盘会话。 */
  const resetPet = async (petId: string): Promise<void> => {
    const entry = entries.get(petId);
    if (entry === undefined) return;
    entries.delete(petId);
    try {
      entry.handle.agent.cancel({ kind: 'disposed' });
    } catch {
      /* 忽略已停止的 agent */
    }
    if (entry.mcpLease !== null) {
      const lease = entry.mcpLease;
      entry.mcpLease = null;
      lease.abort.abort();
      await lease.lease.close().catch(() => {});
    }
    try {
      await entry.handle.dispose();
    } catch (error) {
      log.warn(`[dsh-pet] 释放桌宠 Agent 失败 pet=${petId}：${errorMessageOf(error)}`);
    }
    await purgePersistedSession(entry.sessionId);
  };

  /** 卸载插件时释放全部桌宠 Agent。 */
  const disposeAll = async (): Promise<void> => {
    const ids = [...entries.keys()];
    await Promise.allSettled(ids.map((id) => resetPet(id)));
  };

  /** 绑定每只宠物当前可用的已启用且就绪的 MCP 服务（有界超时，失败绝不阻断对话）。 */
  const syncMcpLease = async (entry: PetAgentEntry, turnSignal?: AbortSignal): Promise<void> => {
    const toolboxMcp = optionalService('toolboxMcp') as ToolboxMcpLike | undefined;
    const runtime = optionalService('toolboxMcpRuntime') as ToolboxMcpRuntimeLike | undefined;
    if (
      !toolboxMcp ||
      !runtime ||
      typeof toolboxMcp.inventory !== 'function' ||
      typeof runtime.openTask !== 'function'
    ) {
      return;
    }
    let readyItems: ToolboxMcpInventoryItem[];
    try {
      const inv = await toolboxMcp.inventory();
      readyItems = (inv?.items ?? []).filter((item) => item.enabled && item.readiness?.state === 'ready');
    } catch {
      return;
    }
    const signature = JSON.stringify(readyItems.map((i) => [i.id, i.configRevision, i.managed === true]));
    const leaseAlive = entry.mcpLease !== null && !entry.mcpLease.lease.signal.aborted;
    if (signature === entry.mcpSignature && (readyItems.length === 0 || leaseAlive)) return;

    if (entry.mcpLease !== null) {
      const old = entry.mcpLease;
      entry.mcpLease = null;
      old.abort.abort();
      await old.lease.close().catch(() => {});
    }
    entry.mcpSignature = signature;
    if (readyItems.length === 0) return;

    const leaseAbort = new AbortController();
    const onTurnAbort = (): void => leaseAbort.abort();
    turnSignal?.addEventListener('abort', onTurnAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      leaseAbort.abort();
    }, MCP_ATTACH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const lease = await runtime.openTask(
        {
          sessionId: entry.sessionId,
          taskId: `pet:${entry.sessionId}:${++entry.mcpCounter}`,
          submittedAt: Date.now(),
          skills: [],
          mcp: readyItems.map((item) => ({
            id: item.id,
            configRevision: item.configRevision,
            ...(item.managed ? { managed: true as const } : {}),
          })),
          team: null,
        },
        entry.handle.agent.ctx,
        leaseAbort.signal,
      );
      clearTimeout(timer);
      turnSignal?.removeEventListener('abort', onTurnAbort);
      entry.mcpLease = { lease, abort: leaseAbort };
    } catch (error) {
      clearTimeout(timer);
      turnSignal?.removeEventListener('abort', onTurnAbort);
      // 下次仍允许重试（仅当不是用户主动取消时清空签名太激进会每次再等 3s，保留签名直到配置变化）。
      log.warn(`[dsh-pet] 桌宠 MCP 挂载降级跳过${timedOut ? '（连接超时）' : ''}：${errorMessageOf(error)}`);
    }
  };

  /** 为某只宠物按需创建或复用 DSH Agent。 */
  const ensureEntry = async (
    petId: string,
    initialSelection: SelectionState,
    initialSystem: string,
    signal?: AbortSignal,
  ): Promise<PetAgentEntry | null> => {
    const existing = entries.get(petId);
    if (existing !== undefined) return existing;

    const agents = getAgents();
    if (agents === undefined) return null;

    const workingDirectory = optionalService('workingDirectory') as WorkingDirectoryLike | undefined;
    const profileContext = optionalService('profileContext') as { readonly cwd?: string } | undefined;
    const cwd = workingDirectory?.defaultDirectory ?? profileContext?.cwd ?? userRoot;
    const presets = optionalService('agentPresets') as AgentPresetsLike | undefined;
    const preset = presets && typeof presets.resolve === 'function' ? await presets.resolve() : undefined;
    const sessionId = `${PET_SESSION_PREFIX}${randomUUID()}`;

    const mutable: PetAgentEntry['mutable'] = {
      personaText: initialSystem,
      turnDirective: '',
      selection: initialSelection,
      assembledSelection: undefined,
    };
    const entryBox: { current?: PetAgentEntry } = {};

    let handle: AgentHandleLike;
    try {
      handle = await agents.create({
        sessionId,
        signal,
        agentOptions: initialSelection,
        meta: {
          cwd,
          ...(preset === undefined ? {} : { agentPreset: preset.id }),
        },
        setup: async (agentCtx, agent) => {
          if (presets && preset && typeof presets.mount === 'function') {
            await presets.mount(agentCtx, preset.id);
          }
          // 审批与交互防卡死：桌面透明窗无审批弹窗，固定采用确定性拒绝策略（fail-closed）
          // 并拦截交互式提问，防止在后台无限期等待用户点击。
          agent.session.append('approval/policy', { policy: 'never' });
          agentCtx.on('approval/request', () => Promise.resolve('rejected'), { prepend: true });
          agentCtx.on(
            'user-questions/request',
            () => Promise.reject(new Error('桌宠对话窗口暂不支持交互式选项弹窗，请直接用简短文字向用户说明或确认。')),
            { prepend: true },
          );

          // 动态模型路由：每次组装 prompt 时读取当前最新默认模型/桌宠模型与快速推理档位，切换模型立即生效。
          agentCtx.on(
            'system-prompt/assemble',
            async (_assembly: unknown, _context: unknown, next: unknown) => {
              const selected = mutable.selection;
              const assembled = (await (next as () => Promise<Record<string, unknown>>)()) ?? {};
              mutable.assembledSelection = selected;
              if (selected === undefined) return assembled;
              const vars = (assembled.variables ?? {}) as Record<string, unknown>;
              return {
                ...assembled,
                variables: { ...vars, provider: selected.provider, model: selected.model },
              };
            },
            { prepend: true },
          );
          agentCtx.on(
            'agent/request',
            async (_payload: unknown, next: unknown) => {
              const resolved = (await (next as () => Promise<Record<string, unknown>>)()) ?? {};
              const selected = mutable.assembledSelection;
              if (selected === undefined) return resolved;
              const copy = { ...resolved };
              delete copy.reasoningEffort;
              return {
                ...copy,
                provider: selected.provider,
                model: selected.model,
                ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
              };
            },
            { prepend: true },
          );

          // 桌宠人设与能力说明（interpolate: false 防止自定义人设含 {{...}} 导致变量插值报错）。
          agentCtx.systemPrompt?.section?.({
            name: 'dsh-pet:persona',
            order: 50,
            interpolate: false,
            text: () =>
              mutable.personaText +
              '\n\n【桌宠对话能力说明】你是 TP Cowork 桌面宠物，已完整接入当前启用的全部技能（Skills）、办公电话（call）、原生工具与 MCP 服务。' +
              '当用户让你执行具体操作（例如拨打电话、查询资料、处理文件或使用某个技能/工具）时，请优先直接调用对应技能或工具完成，再以简短自然的桌宠口吻回复结果。' +
              '若某项需要人工审批的操作在桌宠窗口中被自动拒绝，请简洁告知用户可在主窗口常规会话中继续确认执行。',
          });
          agentCtx.systemPrompt?.context?.({
            name: 'dsh-pet:turn-directive',
            order: 195,
            interpolate: false,
            required: true,
            text: () => mutable.turnDirective,
          });

          // 流式文本监听：每步按防闪烁规则推送增量。
          agentCtx.on('agent/assistant-stream', (payload: unknown) => {
            const turn = entryBox.current?.activeTurn;
            if (!turn) return;
            const frame = (payload as { frame?: Record<string, unknown> } | null)?.frame;
            if (!frame) return;
            if (frame.type === 'start') {
              turn.stepRawText = '';
              turn.lastVisible = '';
              return;
            }
            if (frame.type === 'chunk') {
              const chunk = frame.chunk as { type?: unknown; text?: unknown } | undefined;
              if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
                turn.stepRawText += chunk.text;
                const visible = sanitizeStreamingChatText(turn.stepRawText, {
                  stripAction: turn.stripAction,
                  stripImage: turn.stripImage,
                });
                if (visible !== turn.lastVisible) {
                  const delta = visible.startsWith(turn.lastVisible) ? visible.slice(turn.lastVisible.length) : visible;
                  turn.lastVisible = visible;
                  if (delta !== '') {
                    turn.emittedAnyDelta = true;
                    turn.callbacks?.onDelta?.(delta, visible);
                  }
                }
              }
            }
          });

          // 会话事件监听：捕获工具执行状态、本地直拨（call-command.ts）产出的 assistant/message 与 turn/end。
          agentCtx.on('session/event', (session: unknown, event: unknown) => {
            const turn = entryBox.current?.activeTurn;
            if (!turn) return;
            const sid =
              (session as { id?: unknown; header?: { id?: unknown } } | null)?.header?.id ??
              (session as { id?: unknown } | null)?.id;
            if (sid !== sessionId && session !== agent.session) return;
            const ev = event as {
              type?: unknown;
              data?: {
                turn?: unknown;
                reason?: { kind?: string; error?: { message?: string } };
                name?: unknown;
                arguments?: unknown;
              };
            } | null;
            if (!ev || typeof ev.type !== 'string') return;
            if (ev.type === 'turn/start' && typeof ev.data?.turn === 'number' && turn.turn === null) {
              turn.turn = ev.data.turn;
              return;
            }
            if (typeof ev.data?.turn === 'number' && turn.turn !== null && ev.data.turn !== turn.turn) return;
            if (ev.type === 'tool/call') {
              const status = formatToolStatusText(ev);
              turn.callbacks?.onStatus?.({ phase: 'tool', toolName: status.toolName, text: status.text });
              return;
            }
            if (ev.type === 'assistant/message') {
              const text = extractAssistantEventText(ev);
              if (text.trim() !== '') turn.lastAssistantText = text;
              return;
            }
            if (ev.type === 'turn/end') {
              turn.endReason = ev.data?.reason;
            }
          });

          agentCtx.on('agent/error', (payload: unknown) => {
            const turn = entryBox.current?.activeTurn;
            if (!turn) return;
            turn.agentError = (payload as { error?: unknown } | null)?.error ?? payload;
          });
        },
      });
    } catch (error) {
      // 宿主尚未注册 AgentFactory（例如极简测试壳或未加载 agent-loop）→ 返回 null 走裸调降级。
      if (error instanceof Error && /no agent factory registered/i.test(error.message)) {
        return null;
      }
      throw error;
    }

    if (workingDirectory && typeof workingDirectory.ensure === 'function') {
      await workingDirectory.ensure(handle.agent, signal);
    }

    const entry: PetAgentEntry = {
      sessionId,
      handle,
      mutable,
      activeTurn: null,
      mcpLease: null,
      mcpSignature: '',
      mcpCounter: 0,
      turnsCompleted: 0,
    };
    entryBox.current = entry;
    entries.set(petId, entry);
    return entry;
  };

  /**
   * 通过 DSH 原生 Agent 跑一轮桌宠对话。
   * 返回 `null` 表示当前环境不支持原生 Agent，由调用方优雅回退到裸 `generateChat()`。
   */
  const runTurn = async (input: PetAgentRunInput): Promise<ChatGenerateResult | null> => {
    if (!isAvailable()) return null;
    const candidates = modelCandidates(ctx, input.preferred);
    if (candidates.length === 0) {
      return { ok: false, reason: 'provider-missing', message: '当前对话未配置模型' };
    }
    if (input.signal?.aborted) {
      return { ok: false, reason: 'generate-error', message: '对话已取消' };
    }

    const wantImage = input.pool.length > 0;
    const wantAction = input.actions.length > 0;
    let lastError: ChatGenerateResult = { ok: false, reason: 'generate-error', message: noTextReason(undefined) };

    for (const [i, sel] of candidates.entries()) {
      const fastEffort = await resolveFastReasoningEffort(ctx, sel.provider, sel.model);
      const selection: SelectionState = {
        provider: sel.provider,
        model: sel.model,
        ...(fastEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(fastEffort) }),
      };

      const entry = await ensureEntry(input.petId, selection, input.system, input.signal);
      if (entry === null) return null;

      await syncMcpLease(entry, input.signal);

      entry.mutable.selection = selection;
      entry.mutable.personaText = input.system;
      const directives: string[] = [];
      if (entry.turnsCompleted === 0 && input.history.length > 0) {
        directives.push(formatPriorHistory(input.history));
      }
      if (wantImage) directives.push(imageInstruction(input.pool).trim());
      if (wantAction) directives.push(actionInstruction(input.actions).trim());
      entry.mutable.turnDirective = directives.join('\n\n');

      const turnState: ActiveTurnState = {
        turn: null,
        stepRawText: '',
        lastVisible: '',
        lastAssistantText: '',
        emittedAnyDelta: false,
        stripAction: wantAction,
        stripImage: wantImage,
        callbacks: input.callbacks,
      };
      entry.activeTurn = turnState;

      const deadline = AbortSignal.timeout(AGENT_TURN_TIMEOUT_MS);
      const combined = input.signal === undefined ? deadline : AbortSignal.any([deadline, input.signal]);
      const onAbort = (): void => {
        try {
          entry.handle.agent.cancel({ kind: 'user' });
        } catch {
          /* 忽略取消时的竞态 */
        }
      };
      combined.addEventListener('abort', onAbort, { once: true });

      try {
        const content: Record<string, unknown>[] = [{ type: 'text', text: input.userText }];
        if (input.image !== undefined) content.push({ type: 'image', attachment: input.image });
        // source 带 rpcId：与主会话用户消息同形，确保 tpcowork-toolbox 的 call-command.ts 本地直拨 100% 命中。
        const userMessage = createUserMessage({
          content: content as unknown as Parameters<typeof createUserMessage>[0]['content'],
          source: {
            kind: 'user',
            rpcId: `pet-${randomUUID()}`,
          } as unknown as Parameters<typeof createUserMessage>[0]['source'],
        });
        entry.handle.agent.followup(userMessage);
        await entry.handle.agent.whenIdle();
      } catch (error) {
        lastError = { ok: false, reason: 'generate-error', message: errorMessageOf(error) };
        if (combined.aborted || turnState.emittedAnyDelta) break;
        if (i + 1 < candidates.length) {
          log.warn(
            `dsh-pet: 桌宠 Agent 用 ${modelLabel(sel)} 生成失败（${lastError.message}），回落到 ${modelLabel(candidates[i + 1])}`,
          );
        }
        continue;
      } finally {
        combined.removeEventListener('abort', onAbort);
        if (entry.activeTurn === turnState) entry.activeTurn = null;
      }

      if (combined.aborted || turnState.endReason?.kind === 'aborted') {
        const timedOut = deadline.aborted && !input.signal?.aborted;
        return {
          ok: false,
          reason: 'generate-error',
          message: timedOut ? '桌宠回复超时，请稍后再试' : '对话已取消',
        };
      }

      if (turnState.endReason?.kind === 'error' || turnState.agentError !== undefined) {
        const message = turnState.endReason?.error?.message ?? errorMessageOf(turnState.agentError);
        lastError = { ok: false, reason: 'generate-error', message };
        if (turnState.emittedAnyDelta) return lastError;
        if (i + 1 < candidates.length) {
          log.warn(
            `dsh-pet: 桌宠 Agent 用 ${modelLabel(sel)} 生成失败（${message}），回落到 ${modelLabel(candidates[i + 1])}`,
          );
        }
        continue;
      }

      const rawText = (turnState.lastAssistantText || turnState.stepRawText).trim();
      if (!rawText) {
        lastError = { ok: false, reason: 'generate-error', message: noTextReason(undefined) };
        if (i + 1 < candidates.length) {
          log.warn(`dsh-pet: 桌宠 Agent 用 ${modelLabel(sel)} 未返回正文，回落到 ${modelLabel(candidates[i + 1])}`);
        }
        continue;
      }

      entry.turnsCompleted += 1;
      if (!wantImage && !wantAction) return { ok: true, text: rawText };
      const acted: { text: string; action?: string } = wantAction
        ? extractChatAction(rawText, input.actions)
        : { text: rawText };
      const picked: { text: string; image?: string } = wantImage
        ? extractChatImage(acted.text, [...input.pool])
        : { text: acted.text };
      return {
        ok: true,
        text: picked.text,
        ...(picked.image ? { image: picked.image } : {}),
        ...(acted.action ? { action: acted.action } : {}),
      };
    }

    return lastError;
  };

  /** 当前活跃的桌宠 Agent 会话 ID（测试与诊断用）。 */
  const sessionIdOf = (petId: string): string | undefined => entries.get(petId)?.sessionId;

  return {
    isAvailable,
    runTurn,
    resetPet,
    disposeAll,
    sessionIdOf,
  };
}

/** 桌宠 Agent 运行器接口。 */
export type PetAgentRunner = ReturnType<typeof createPetAgentRunner>;
