/**
 * 桌宠内置 Agent 会话标识约定：固定前缀 `dsh-pet-`，供会话隔离、工作状态屏蔽与通知过滤共用。
 *
 * 单独收成无依赖纯模块，避免 pet-agent / session-watch / notify-events 之间形成循环依赖。
 * @module dsh-pet/src/host/pet-session-id
 */

/** 桌宠专用 DSH Agent 会话 ID 前缀（与 tpcowork-ui / tpcowork-archives 保持一致）。 */
export const PET_SESSION_PREFIX = 'dsh-pet-';

/** 判断一个会话 ID 是否属于桌宠内部 Agent 会话。 */
export function isPetSessionId(sessionId: unknown): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith(PET_SESSION_PREFIX);
}
