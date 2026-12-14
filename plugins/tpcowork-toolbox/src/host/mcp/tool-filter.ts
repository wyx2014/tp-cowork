/**
 * Shared zero-dependency MCP tool constants and oversized Juyuan MCP pruning helper used by both
 * ordinary task MCP leases (`ToolboxMcp.openTask`) and expert-team stages.
 */

/** Canonical model-facing tool name for on-demand MCP server connection. */
export const USE_MCP_TOOL_NAME = 'use_mcp'

/**
 * Curated 32 high-frequency tools verified verbatim against live `juyuan-ds-mcp` (605 tools).
 * Covers A/HK/US company profiles, live & daily stock/index quotes, financial statements and
 * ratios, valuation & consensus, industry & constituents, share structure & dividends,
 * governance/risk, announcements, stock news, and macro/industry EDB while cutting ~95% bloat.
 */
export const JUYUAN_CORE_TOOLS: ReadonlySet<string> = new Set([
  // 公司基础（A/港/美）
  'CompanyBasicInfo',
  'HKCompanyBasicInfo',
  'USCompanyBasicInfo',
  // 行情与大盘指数（A/港/美 + 境内外指数）
  'AShareLiveQuote',
  'StockDailyQuote',
  'HKStockDailyQuotes',
  'USStockDailyQuotes',
  'IndexLiveQuote',
  'IndexDailyQuote',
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
  // 治理、风险、公告、舆情与宏观
  'Top10ShareHolders',
  'AuditOpinion',
  'StockPledge',
  'RelatedTransaction',
  'StockSuitArbitration',
  'AShareAnnouncement',
  'StockNewslist',
  'MacroIndustryEDB',
])

/** Only apply the Juyuan allowlist when a Juyuan server exposes more than this many tools. */
export const JUYUAN_FILTER_THRESHOLD = 40

const MCP_TOOL_RE = /^mcp__([^_]+(?:[-_][^_]+)*)__(.+)$/
const JUYUAN_SERVER_RE = /^juyuan(?:$|[-_])/i

/**
 * Filter assembled tool schemas to prune oversized Juyuan MCP servers (> threshold tools).
 * - Keeps only `JUYUAN_CORE_TOOLS` for oversized Juyuan servers (falling back to keeping all
 *   tools if zero allowlisted names match, protecting custom proxies and small test servers).
 * - Leaves all non-Juyuan MCPs (e.g. `ifind-ds-*`, `caihui*`, custom MCPs) and built-ins intact.
 */
export function filterOversizedMcpTools<T extends { name: string }>(
  tools: readonly T[],
  options: { juyuanFilterThreshold?: number } = {},
): { kept: T[]; deniedNames: Set<string> } {
  const threshold = options.juyuanFilterThreshold ?? JUYUAN_FILTER_THRESHOLD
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
