/**
 * Stage-scoped MCP mounting, oversized Juyuan MCP tool allowlist pruning,
 * and gentle per-stage step convergence budgets for structured research runs.
 */
import type { TeamDefinition } from './teams.ts'

/**
 * Curated 25 high-frequency equity-research tools verified against live `juyuan-ds-mcp` (605 tools).
 * Pruning oversized Juyuan schemas keeps A/HK/US fundamentals, quotes, valuation, consensus,
 * ownership/dividends, governance/risk, and announcements while cutting ~96% schema bloat.
 */
export const JUYUAN_CORE_TOOLS: ReadonlySet<string> = new Set([
  // 公司基础与行情（A/港/美）
  'CompanyBasicInfo',
  'AShareLiveQuote',
  'HKStockDailyQuotes',
  'USStockDailyQuotes',
  // 核心财务报表与经营构成（A/港/美）
  'FinancialStatement',
  'FinancialAnalysis',
  'MainOperIncData',
  'OperationalData',
  'CashandCashEquivalents',
  'HKFinancialStatement',
  'HKFinancialAnalysis',
  'USFinancialStatement',
  'USFinancialAnalysis',
  // 估值、一致预期、行业与股本分红
  'StockValueAnalysis',
  'ConsensusExpectation',
  'IndustryValuation',
  'IndustryConstituentStocks',
  'StockShareStructure',
  'BonusStock',
  // 治理、风险与公告
  'Top10ShareHolders',
  'AuditOpinion',
  'StockPledge',
  'RelatedTransaction',
  'StockSuitArbitration',
  'AShareAnnouncement',
])

/** Only apply the Juyuan allowlist when a Juyuan server exposes more than this many tools. */
export const JUYUAN_FILTER_THRESHOLD = 40

const MCP_TOOL_RE = /^mcp__([^_]+(?:[-_][^_]+)*)__(.+)$/
const JUYUAN_SERVER_RE = /^juyuan(?:$|[-_])/i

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
 * - For oversized Juyuan MCP servers (> threshold tools), keeps only `JUYUAN_CORE_TOOLS`
 *   (falling back to keeping all tools if zero allowlisted names match, to protect custom proxies).
 * - Leaves all non-Juyuan MCPs (e.g. compact `ifind-ds-*`, `caihui*`, custom MCPs) and built-ins intact.
 */
export function filterTeamTools<T extends { name: string }>(
  tools: readonly T[],
  options: { allowMcp: boolean; juyuanFilterThreshold?: number },
): { kept: T[]; deniedNames: Set<string> } {
  const threshold = options.juyuanFilterThreshold ?? JUYUAN_FILTER_THRESHOLD
  if (!options.allowMcp) {
    const kept: T[] = []
    const deniedNames = new Set<string>()
    for (const tool of tools) {
      if (tool.name.startsWith('mcp__')) deniedNames.add(tool.name)
      else kept.push(tool)
    }
    return { kept, deniedNames }
  }

  // Count tools per Juyuan server and check whether allowlisted tools exist on each server.
  const juyuanCounts = new Map<string, { total: number; allowMatches: number }>()
  for (const tool of tools) {
    const match = MCP_TOOL_RE.exec(tool.name)
    if (!match) continue
    const [, server, rawName] = match
    if (!JUYUAN_SERVER_RE.test(server!)) continue
    const stats = juyuanCounts.get(server!) ?? { total: 0, allowMatches: 0 }
    stats.total++
    if (JUYUAN_CORE_TOOLS.has(rawName!)) stats.allowMatches++
    juyuanCounts.set(server!, stats)
  }

  const prunedServers = new Set<string>()
  for (const [server, stats] of juyuanCounts) {
    if (stats.total > threshold && stats.allowMatches > 0) prunedServers.add(server)
  }

  if (!prunedServers.size) return { kept: [...tools], deniedNames: new Set() }

  const kept: T[] = []
  const deniedNames = new Set<string>()
  for (const tool of tools) {
    const match = MCP_TOOL_RE.exec(tool.name)
    if (match && prunedServers.has(match[1]!) && !JUYUAN_CORE_TOOLS.has(match[2]!)) {
      deniedNames.add(tool.name)
      continue
    }
    kept.push(tool)
  }
  return { kept, deniedNames }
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
