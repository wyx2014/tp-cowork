/**
 * Stage-scoped MCP mounting, oversized Juyuan MCP tool allowlist pruning,
 * and gentle per-stage step convergence budgets for structured research runs.
 */
import type { TeamDefinition } from './teams.ts'
import {
  JUYUAN_CORE_TOOLS,
  JUYUAN_FILTER_THRESHOLD,
  filterOversizedMcpTools,
} from '../../tpcowork-toolbox/src/host/mcp/tool-filter.ts'
import { USE_MCP_TOOL_NAME } from '../../tpcowork-toolbox/src/host/mcp/catalog-tool.ts'

export { JUYUAN_CORE_TOOLS, JUYUAN_FILTER_THRESHOLD, USE_MCP_TOOL_NAME, filterOversizedMcpTools }

/**
 * Whether a child subagent in the given workflow phase needs financial MCPs mounted.
 * Structured research mounts financial MCPs only on preflight, parallel analysis, and review;
 * synthesis (pure cross-check of 4 drafts) and revision skip MCP connections completely.
 */
export function shouldMountChildMcp(mode: TeamDefinition['mode'], phase: string | undefined): boolean {
  if (mode !== 'structured-research') return true
  return phase !== 'synthesis' && phase !== 'revision'
}

/**
 * Filter assembled tool schemas for a structured-research child agent.
 * - Drops all `mcp__*` tools when `allowMcp` is false.
 * - Delegates oversized Juyuan MCP pruning (> threshold tools) to shared `filterOversizedMcpTools`.
 * - Leaves all non-Juyuan MCPs (e.g. compact `ifind-ds-*`, `caihui*`, custom MCPs) and built-ins intact.
 */
export function filterTeamTools<T extends { name: string }>(
  tools: readonly T[],
  options: { allowMcp: boolean; juyuanFilterThreshold?: number },
): { kept: T[]; deniedNames: Set<string> } {
  if (!options.allowMcp) {
    const kept: T[] = []
    const deniedNames = new Set<string>()
    for (const tool of tools) {
      if (tool.name.startsWith('mcp__') || tool.name === USE_MCP_TOOL_NAME) deniedNames.add(tool.name)
      else kept.push(tool)
    }
    return { kept, deniedNames }
  }

  return filterOversizedMcpTools(tools, {
    ...(options.juyuanFilterThreshold !== undefined ? { juyuanFilterThreshold: options.juyuanFilterThreshold } : {}),
  })
}

export interface StageStepBudget {
  warn: number
  limit: number
}

/** Gentle step guardrails per structured-research stage to prevent runaway serial loops. */
export const STAGE_STEP_BUDGETS: Readonly<Record<string, StageStepBudget>> = {
  preflight: { warn: 4, limit: 5 },
  analysis: { warn: 12, limit: 14 },
  synthesis: { warn: 5, limit: 6 },
  review: { warn: 8, limit: 10 },
  revision: { warn: 6, limit: 8 },
}

/**
 * Return a gentle convergence reminder when a structured-research child approaches or reaches
 * its stage step budget; returns undefined while comfortably within budget.
 */
export function stepBudgetNotice(phase: string | undefined, step: number): string | undefined {
  if (!phase) return undefined
  const budget = STAGE_STEP_BUDGETS[phase]
  if (!budget || step < budget.warn) return undefined
  if (step >= budget.limit) {
    return phase === 'preflight'
      ? `【步数护栏收尾指令】前置定级已达到建议上限（第 ${step}/${budget.limit} 步），请立即停止查询并在本步调用 structured_output 返回定级结果。`
      : phase === 'synthesis'
        ? `【步数护栏收尾指令】综合研究已达到建议上限（第 ${step}/${budget.limit} 步），请立即确保已调用 write 将完整 8 章节 Markdown 主报告落盘至目标路径，随后在本步直接调用 structured_output 提交结果（严禁未写盘就仅输出纯文字结束）。`
        : phase === 'review'
          ? `【步数护栏收尾指令】审阅与原地修订已达到建议上限（第 ${step}/${budget.limit} 步），请立即停止继续查数或逐行微调，完成必要的单次批量补丁（若有）、写入精炼 review.md 并在本步调用 structured_output 返回判决。`
          : `【步数护栏收尾指令】当前阶段已达到建议上限（第 ${step}/${budget.limit} 步），请立即停止新增检索或重复验证，在本步直接完成目标 Markdown 文件落盘并返回简明摘要。`
  }
  return `【步数护栏提醒】当前阶段已执行至第 ${step}/${budget.limit} 步，请收敛工具调用，避免单步零碎 grep/edit，尽快批量完成落盘与收尾。`
}
