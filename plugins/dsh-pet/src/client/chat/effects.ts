/**
 * 面板的副作用：首次装配、贴底滚动、输入框自动长高、跟着桌宠的说话刷新。
 *
 * 四件事都绑 DOM / 外部数据源与生命周期，与状态归约分开放；数据由 ./state 传入，这里不持状态。
 * @module dsh-pet/src/client/chat/effects
 */
import { getStateSnapshot, subscribeStateSnapshot } from '../state-service.ts';
import { fetchChatConfig, fetchOrphans } from './api.ts';
import { INPUT_MAX_HEIGHT } from './metrics.ts';
import type { ChatPanelRuntime } from './runtime.ts';
import type { PanelData } from './types.ts';

/** 副作用需要的状态与句柄。 */
export interface ChatEffectsInput {
  readonly data: PanelData;
  readonly patch: (next: Partial<PanelData>) => void;
  readonly fail: (error: unknown) => void;
  readonly reload: (petId: string) => Promise<void>;
  readonly listRef: { current: HTMLDivElement | null };
  readonly draftRef: { current: HTMLTextAreaElement | null };
  /** 已贴到底的那条消息 `ts`：只有它变化时才自动滚底。 */
  readonly newestTs: { current: number };
  /** 本面板刚经 SSE 原地落盘的一句回复：用于在 5s 内跳过同一拍 `say` 触发的冗余 `GET /chat?rounds=200`。 */
  readonly lastCommitted: { current: { petId: string; text: string; at: number } | null };
}

/** 同一句回复触发的 `/state` 去重窗口（ms）。 */
const SELF_COMMIT_DEDUP_MS = 5_000;

/**
 * 造副作用 hook。
 *
 * @param rt - 注入的 react 能力。
 * @returns 接收状态与句柄的 hook；没有返回值。
 */
export function createChatEffects(rt: ChatPanelRuntime): (input: ChatEffectsInput) => void {
  const { useEffect, useRef } = rt;

  return function useChatEffects(input: ChatEffectsInput): void {
    const { data, fail, listRef, draftRef, newestTs, lastCommitted, patch, reload } = input;
    const busyRef = useRef(false);
    busyRef.current = data.busy;

    // 首次装配：宠物列表 + 孤儿提示 + 第一只宠物的历史。只跑一次，所以依赖留空。
    useEffect(() => {
      void (async () => {
        try {
          // 孤儿历史与配置一起拉：配置里还带着每个条目的记忆轮数（记忆边界线要用）
          const [config, orphans] = await Promise.all([fetchChatConfig(), fetchOrphans().catch(() => [])]);
          const first = config.pets[0]?.id ?? '';
          patch({
            pets: config.pets,
            roundsByEntry: config.roundsByEntry,
            personas: config.personaByPet,
            petId: first,
            orphans,
          });
          await reload(first);
        } catch (error) {
          fail(error);
        } finally {
          patch({ loading: false });
        }
      })();
      // reload/fail/patch 每次渲染都会重建，放进依赖会让这个效应反复重跑。
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在挂载时执行一次，见上
    }, []);

    // 只有「有更新的一条」时才贴底：向前加载更早的轮不该把视线拽走
    useEffect(() => {
      const el = listRef.current;
      if (el === null) return;
      const newest = data.messages[data.messages.length - 1]?.ts ?? 0;
      if (newest === newestTs.current) return;
      newestTs.current = newest;
      el.scrollTop = el.scrollHeight;
      // 只看消息列表本身，其余句柄是稳定引用
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 依赖见上一行
    }, [data.messages]);

    // 流式生成过程中持续贴底，让首字、工具状态与增量文本始终在视野内
    useEffect(() => {
      const el = listRef.current;
      if (el === null || data.streaming === null) return;
      el.scrollTop = el.scrollHeight;
      // eslint-disable-next-line react-hooks/exhaustive-deps -- listRef 是稳定引用
    }, [data.streaming?.ts, data.streaming?.replyText, data.streaming?.statusText]);

    // 输入框随内容长高：先归零再加回 scrollHeight，否则删字时高度不会缩回去
    useEffect(() => {
      const el = draftRef.current;
      if (el === null) return;
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, INPUT_MAX_HEIGHT) + 'px';
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 句柄是稳定引用
    }, [data.draft]);

    // 桌宠在自己那边说完话也会写 pets.<id>.say：跟着这一拍刷新历史，
    // 否则面板开着时看不到新对话。流式中间帧、本面板发流中或刚原地落盘的同一句跳过，避免多余 GET /chat?rounds=200。
    useEffect(() => {
      const petId = data.petId;
      if (petId === '') return;
      let last = getStateSnapshot()?.pets[petId]?.say?.counter ?? 0;
      return subscribeStateSnapshot((snapshot) => {
        const leaf = snapshot.pets[petId]?.say;
        const counter = leaf?.counter ?? 0;
        if (counter === last) return;
        last = counter;
        const payload = leaf?.data as { streaming?: unknown; text?: unknown } | null | undefined;
        if (payload?.streaming === true || busyRef.current) return;
        const committed = lastCommitted.current;
        if (
          committed !== null &&
          committed.petId === petId &&
          payload?.text === committed.text &&
          Date.now() - committed.at <= SELF_COMMIT_DEDUP_MS
        ) {
          lastCommitted.current = null;
          return;
        }
        void reload(petId);
      });
      // 只在切换宠物时重订阅；reload 每次渲染重建，不该进依赖
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 依赖见上一行
    }, [data.petId]);
  };
}
