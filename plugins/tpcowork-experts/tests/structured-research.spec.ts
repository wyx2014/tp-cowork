import { execFile } from 'node:child_process'
import { access, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import { buildReportBaseName, loadTeams, sanitizeFileStem } from '../src/teams.ts'
import { filterTeamTools, JUYUAN_CORE_TOOLS, shouldMountChildMcp, stepBudgetNotice } from '../src/tool-policy.ts'
import { fixture } from './fixture.ts'

const execFileAsync = promisify(execFile)

describe('structured investment research team v3', () => {
  it('loads modular prompts, scripts directory, and keeps supply-chain team on legacy mode', async () => {
    const teams = await loadTeams()
    const stock = teams.find(team => team.id === 'asset-research-team')!
    const supply = teams.find(team => team.id === 'supply-chain-bottleneck-team')!

    expect(stock).toBeDefined()
    expect(stock.version).toBe('3.0.0')
    expect(stock.mode).toBe('structured-research')
    expect(stock.htmlRenderer).toBe('deterministic-investment')
    expect(stock.optionalMcpIds).toEqual([
      'juyuan-ds-mcp',
      'juyuan_api',
      'juyuan',
      'caihui_mcp',
      'caihui',
      'ifind-ds-stock-mcp',
      'ifind-ds-global-stock-mcp',
      'ifind-ds-mcp',
      'ifind-ds-news-mcp',
    ])
    expect(stock.prompts.common).toContain('browser_tabs')
    expect(stock.prompts.common).toContain('WEB_BLOCKED_URL')
    expect(stock.prompts.common).toContain('mcp__ifind-ds-mcp__get_security_indicators')
    expect(stock.prompts.common).toContain('归属于 `ifind-ds-mcp`，不属于 `ifind-ds-stock-mcp`')
    expect(stock.prompts.common).toContain('get_stock_financials')
    expect(stock.prompts.common).toContain('global_stock_financial')
    expect(stock.prompts.common).toContain('search_notice')
    const allPrompts = [
      stock.prompts.common,
      stock.prompts.preflight ?? '',
      stock.prompts.synthesis ?? '',
      stock.prompts.review ?? '',
      ...Object.values(stock.prompts.members),
    ]
    for (const body of allPrompts) {
      expect(body).not.toContain('mcp__ifind-ds-stock-mcp__get_security_indicators')
      expect(body).not.toContain('mcp__ifind-ds-stock-mcp__get_security_sections')
      expect(body).not.toContain('mcp__ifind-ds-stock-mcp__fetch_edb')
      expect(body).not.toContain('mcp__ifind-ds-mcp__get_stock_financials')
    }
    expect(stock.prompts.preflight).toContain('WEB_MISSING_CREDENTIAL')
    expect(stock.prompts.preflight).toContain('WEB_BLOCKED_URL')
    expect(stock.prompts.common.length).toBeGreaterThan(200)
    expect(stock.prompts.preflight?.length).toBeGreaterThan(100)
    expect(stock.prompts.synthesis?.length).toBeGreaterThan(200)
    expect(stock.prompts.review?.length).toBeGreaterThan(200)
    expect(stock.review?.maxRevisions).toBe(0)
    expect(stock.prompts.revision).toBeUndefined()
    expect(stock.prompts.review).toContain('Review & Patch-in-Place')
    expect(stock.prompts.review).toContain('严禁修改 4 份专家中间底稿')
    expect(stock.prompts.synthesis).toContain('check-structure')
    expect(stock.prompts.members['financial-analyst']).toContain('/tmp/*.py')
    expect(Object.keys(stock.prompts.members).sort()).toEqual([
      'business-analyst',
      'financial-analyst',
      'industry-researcher',
      'risk-assessor',
    ])
    for (const body of Object.values(stock.prompts.members)) {
      expect(body.length).toBeGreaterThan(200)
    }

    await expect(access(join(stock.scriptsDir, 'financial_rigor.py'))).resolves.toBeUndefined()
    await expect(access(join(stock.scriptsDir, 'report_audit.py'))).resolves.toBeUndefined()

    expect(supply).toBeDefined()
    expect(supply.mode).toBe('legacy')
    expect(supply.htmlRenderer).toBe('llm')
  })

  it('sanitizes dynamic company stems against path traversal and placeholder strings', () => {
    expect(sanitizeFileStem('贵州茅台', '个股')).toBe('贵州茅台')
    expect(sanitizeFileStem('../evil/../../etc', '个股')).toBe('evil-etc')
    expect(sanitizeFileStem('..\\..\\secret', '个股')).toBe('secret')
    expect(sanitizeFileStem('未确认', '个股')).toBe('个股')
    expect(sanitizeFileStem('   / \\ : * ? " < > |  ', '个股')).toBe('个股')

    expect(buildReportBaseName('{company}-投资研究报告-{date}', sanitizeFileStem('腾讯控股', '个股'), '20261015'))
      .toBe('腾讯控股-投资研究报告-20261015')
    expect(buildReportBaseName('{company}-投资研究报告-{date}', sanitizeFileStem('../..', '个股'), '20261015'))
      .toBe('个股-投资研究报告-20261015')
  })

  it('executes single-pass review-and-patch-in-place, runs Host check-structure gate, and deterministically renders HTML without revision/rereview', async () => {
    const h = await fixture({ patchInPlace: true, preflightCompany: '贵州茅台' })
    await h.submit('asset-research-team')
    const settled = await h.wait()

    expect(settled.status, JSON.stringify(settled.run)).toBe('completed')
    const run = settled.run!
    const finishedRoles = run.events
      .filter(event => event.type === 'member_finished')
      .map(event => event.memberId)

    // Expect single-pass: preflight + 4 members + synthesis + review (NO revision, NO rereview)
    expect(finishedRoles).toContain('lead-preflight')
    expect(finishedRoles).toContain('lead-synthesis')
    expect(finishedRoles).toContain('lead-review')
    expect(finishedRoles).not.toContain('lead-revision')
    expect(finishedRoles).not.toContain('lead-rereview')

    const mdArtifact = run.artifacts.find(item => item.kind === 'markdown')!
    const htmlArtifact = run.artifacts.find(item => item.kind === 'html')!
    expect(mdArtifact.path).toMatch(/贵州茅台-投资研究报告-\d{8}\.md$/)
    expect(htmlArtifact.path).toMatch(/贵州茅台-投资研究报告-\d{8}\.html$/)
    expect(mdArtifact.sessionEventId).toBeTruthy()
    expect(htmlArtifact.sessionEventId).toBeTruthy()

    const mdContent = await readFile(mdArtifact.path, 'utf8')
    const htmlContent = await readFile(htmlArtifact.path, 'utf8')
    const reviewContent = await readFile(join(h.cwd, run.directory, 'review.md'), 'utf8')
    expect(mdContent).toContain('已在审阅阶段原地补全前复权口径说明')
    expect(htmlContent).toContain('已在审阅阶段原地补全前复权口径说明')
    expect(htmlContent).toContain('已通过 15% 数据抽检与结构算术校验准出')
    expect(reviewContent).toContain('Host 确定性结构与算术校验')
    expect(reviewContent).toContain('✅ PASS')
    expect(htmlContent).not.toMatch(/<script[\s>]/i)
    expect(htmlContent).not.toMatch(/<link[\s>]/i)
    expect(htmlContent).not.toMatch(/\b(?:xlink:)?href\s*=/i)

    const finalPlan = h.agent.session.snapshotEvents().findLast(event => event.type === 'todo/write')!
    expect(finalPlan.type).toBe('todo/write')
    if (finalPlan.type === 'todo/write') {
      expect(finalPlan.data.todos).toContainEqual({ content: '研究前置定级', status: 'completed' })
      expect(finalPlan.data.todos.some(item => item.content === '定向修订报告')).toBe(false)
      expect(finalPlan.data.todos).toContainEqual({ content: '独立审阅报告', status: 'completed' })
      expect(finalPlan.data.todos).toContainEqual({ content: '交付 Markdown/HTML 报告', status: 'completed' })
    }
  })

  it('prunes oversized 605-tool juyuan-ds-mcp down to 32 shared core tools while keeping compact iFinD and custom MCPs intact', () => {
    expect(JUYUAN_CORE_TOOLS.size).toBe(32)
    for (const expectedTool of [
      'CompanyBasicInfo', 'HKCompanyBasicInfo', 'USCompanyBasicInfo',
      'AShareLiveQuote', 'StockDailyQuote', 'IndexLiveQuote', 'IndexDailyQuote',
      'FinancialStatement', 'StockValueAnalysis', 'BonusStock',
      'AShareAnnouncement', 'StockNewslist', 'MacroIndustryEDB',
    ]) {
      expect(JUYUAN_CORE_TOOLS.has(expectedTool)).toBe(true)
    }
    const builtins = Array.from({ length: 47 }, (_, i) => ({ name: `builtin_${i}` }))
    const ifind = Array.from({ length: 32 }, (_, i) => ({ name: `mcp__ifind-ds-stock-mcp__tool_${i}` }))
    const juyuanCore = [...JUYUAN_CORE_TOOLS].map(name => ({ name: `mcp__juyuan-ds-mcp__${name}` }))
    const juyuanExtra = Array.from({ length: 573 }, (_, i) => ({ name: `mcp__juyuan-ds-mcp__BondNoiseTool_${i}` }))
    const all684 = [...builtins, ...ifind, ...juyuanCore, ...juyuanExtra]
    expect(all684).toHaveLength(684)

    const forResearch = filterTeamTools(all684, { allowMcp: true })
    expect(forResearch.kept).toHaveLength(47 + 32 + 32)
    expect(forResearch.deniedNames.size).toBe(573)
    expect(forResearch.kept.some(t => t.name === 'mcp__juyuan-ds-mcp__FinancialStatement')).toBe(true)
    expect(forResearch.kept.some(t => t.name === 'mcp__juyuan-ds-mcp__MacroIndustryEDB')).toBe(true)
    expect(forResearch.kept.some(t => t.name === 'mcp__juyuan-ds-mcp__BondNoiseTool_0')).toBe(false)
    expect(forResearch.kept.filter(t => t.name.startsWith('mcp__ifind-ds-stock-mcp__'))).toHaveLength(32)

    const forSynthesis = filterTeamTools([...all684, { name: 'use_mcp' }], { allowMcp: false })
    expect(forSynthesis.kept).toHaveLength(47)
    expect(forSynthesis.kept.some(t => t.name.startsWith('mcp__') || t.name === 'use_mcp')).toBe(false)
    expect(forSynthesis.deniedNames.has('use_mcp')).toBe(true)

    const researchWithLoader = filterTeamTools([...builtins, { name: 'use_mcp' }], { allowMcp: true })
    expect(researchWithLoader.kept.some(t => t.name === 'use_mcp')).toBe(true)

    // Small custom/mock Juyuan servers (<=40 tools) are never pruned
    const smallMock = [...builtins, { name: 'mcp__juyuan_api__ping' }, { name: 'mcp__juyuan_api__quote' }]
    expect(filterTeamTools(smallMock, { allowMcp: true }).kept).toHaveLength(49)

    expect(shouldMountChildMcp('structured-research', 'preflight')).toBe(true)
    expect(shouldMountChildMcp('structured-research', 'analysis')).toBe(true)
    expect(shouldMountChildMcp('structured-research', 'review')).toBe(true)
    expect(shouldMountChildMcp('structured-research', 'synthesis')).toBe(false)
    expect(shouldMountChildMcp('structured-research', 'revision')).toBe(false)
    expect(shouldMountChildMcp('legacy', 'synthesis')).toBe(true)

    expect(stepBudgetNotice('preflight', 3)).toBeUndefined()
    expect(stepBudgetNotice('preflight', 4)).toContain('步数护栏提醒')
    expect(stepBudgetNotice('preflight', 5)).toContain('步数护栏收尾指令')
    expect(stepBudgetNotice('analysis', 11)).toBeUndefined()
    expect(stepBudgetNotice('analysis', 14)).toContain('步数护栏收尾指令')
    expect(stepBudgetNotice('synthesis', 6)).toContain('步数护栏收尾指令')
    expect(stepBudgetNotice('review', 10)).toContain('步数护栏收尾指令')
  })

  it('injects stage step-budget convergence notices into child pre-step messages near budget limit', async () => {
    const h = await fixture({ preflightExtraSteps: 4, preflightCompany: '宁德时代' })
    await h.submit('asset-research-team')
    const settled = await h.wait()
    expect(settled.status).toBe('completed')
    const preflightReqs = h.adapter.requests.filter(req => JSON.stringify(req.messages).includes('阶段任务：研究前置定级（Preflight）'))
    expect(preflightReqs.length).toBeGreaterThanOrEqual(5)
    expect(preflightReqs.some(req => JSON.stringify(req.messages).includes('【步数护栏提醒】'))).toBe(true)
    expect(preflightReqs.some(req => JSON.stringify(req.messages).includes('【步数护栏收尾指令】'))).toBe(true)
  })

  it('recovers in-place via agent/turn-stopping when synthesis emits narration text without writing the report', async () => {
    const h = await fixture({ synthesisNarrateBeforeWrite: true, preflightCompany: '贵州茅台' })
    await h.submit('asset-research-team')
    const settled = await h.wait()

    expect(settled.status, JSON.stringify(settled.run)).toBe('completed')
    const run = settled.run!
    const finishedRoles = run.events
      .filter(event => event.type === 'member_finished')
      .map(event => event.memberId)

    // Recovered within the exact same synthesis child turn — no second synthesis retry needed
    expect(finishedRoles.filter(role => role === 'lead-synthesis')).toHaveLength(1)
    expect(finishedRoles).toContain('lead-review')
    expect(run.artifacts.some(item => item.kind === 'markdown')).toBe(true)
    expect(run.artifacts.some(item => item.kind === 'html')).toBe(true)

    const synthesisReqs = h.adapter.requests.filter(req => JSON.stringify(req.messages).includes('【目标单一真源 Markdown 文件路径】'))
    expect(synthesisReqs.some(req => JSON.stringify(req.messages).includes('【强制落盘提醒（第 1/2 次）】'))).toBe(true)
  })

  it('recovers in-place via agent/turn-stopping when synthesis writes the report but forgets structured_output', async () => {
    const h = await fixture({ synthesisForgetStructuredOutput: true, preflightCompany: '五粮液' })
    await h.submit('asset-research-team')
    const settled = await h.wait()

    expect(settled.status, JSON.stringify(settled.run)).toBe('completed')
    const run = settled.run!
    const finishedRoles = run.events
      .filter(event => event.type === 'member_finished')
      .map(event => event.memberId)

    expect(finishedRoles.filter(role => role === 'lead-synthesis')).toHaveLength(1)
    expect(finishedRoles).toContain('lead-review')

    const synthesisReqs = h.adapter.requests.filter(req => JSON.stringify(req.messages).includes('【目标单一真源 Markdown 文件路径】'))
    expect(synthesisReqs.some(req => JSON.stringify(req.messages).includes('【强制提交提醒（第 1/2 次）】'))).toBe(true)
  })

  it('blocks premature structured_output without disk report, skips review completely, fails fast with report_missing, and forbids Lead manual redo', async () => {
    const h = await fixture({ synthesisNeverWrites: true, preflightCompany: '贵州茅台' })
    await h.submit('asset-research-team')
    const settled = await h.wait()

    expect(settled.status).toBe('failed')
    const run = settled.run!
    expect(run.code).toBe('report_missing')
    expect(run.researchDone).toBe(false)

    const finishedRoles = run.events
      .filter(event => event.type === 'member_finished')
      .map(event => event.memberId)
    // Synthesis attempted once + 1 fallback retry; review MUST NEVER be started without a persisted report
    expect(finishedRoles.filter(role => role === 'lead-synthesis')).toHaveLength(2)
    expect(finishedRoles).not.toContain('lead-review')
    expect(finishedRoles).not.toContain('lead-rereview')

    // Verify tools.guard rejected the premature structured_output call before any file was written
    const synthesisReqs = h.adapter.requests.filter(req => JSON.stringify(req.messages).includes('【目标单一真源 Markdown 文件路径】'))
    expect(synthesisReqs.some(req => JSON.stringify(req.messages).includes('尚未写入磁盘或内容为空，必须先调用 write 写入完整报告后再调用 structured_output'))).toBe(true)
    expect(synthesisReqs.some(req => JSON.stringify(req.messages).includes('【补写指令（硬性要求）】'))).toBe(true)

    // Verify native todo plan did NOT falsely mark 综合研究结论 as completed
    const finalPlan = h.agent.session.snapshotEvents().findLast(event => event.type === 'todo/write')!
    expect(finalPlan.type).toBe('todo/write')
    if (finalPlan.type === 'todo/write') {
      expect(finalPlan.data.todos).toContainEqual({ content: '综合研究结论', status: 'pending' })
      expect(finalPlan.data.todos).toContainEqual({ content: '独立审阅报告', status: 'pending' })
      expect(finalPlan.data.todos.every(item => item.status !== 'in_progress')).toBe(true)
    }

    // Verify Lead received exact failure code, directory, and explicit prohibition against manual redo
    const leadReq = h.adapter.requests.find(req => JSON.stringify(req.messages).includes('团队研究状态：'))
    expect(leadReq).toBeDefined()
    const leadText = JSON.stringify(leadReq!.messages)
    expect(leadText).toContain('失败原因代码：report_missing')
    expect(leadText).toContain(run.directory)
    expect(leadText).toContain('严禁主代理绕过专家团队流程')
  })

  it('runs bundled zero-dependency financial_rigor.py and report_audit.py scripts cleanly with python3', async () => {
    const teams = await loadTeams()
    const stock = teams.find(team => team.id === 'asset-research-team')!
    const rigor = join(stock.scriptsDir, 'financial_rigor.py')
    const audit = join(stock.scriptsDir, 'report_audit.py')

    const mcap = await execFileAsync('python3', [rigor, 'verify-market-cap', '--price', '1520', '--shares', '12.562', '--reported', '19094.24', '--currency', '元'])
    expect(mcap.stdout).toContain('验证通过')

    const val = await execFileAsync('python3', [rigor, 'verify-valuation', '--price', '1520', '--eps', '68.64', '--bvps', '190.5', '--dividend', '53.5'])
    expect(val.stdout).toContain('PE')

    const scenario = await execFileAsync('python3', [rigor, 'three-scenario', '--price', '1520', '--eps', '68.64', '--shares', '12.562', '--growth', '12', '8', '4', '--pe', '28', '22', '16', '--years', '3', '--currency', '元'])
    expect(scenario.stdout).toContain('乐观')

    const dir = await mkdtemp(join(tmpdir(), 'experts-audit-script-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const reportFile = join(dir, 'sample.md')
    await writeFile(reportFile, [
      '# 样本公司投资研究报告',
      '',
      '## 1. 一句话结论',
      '> 优质消费龙头，现金流强劲。',
      '',
      '## 2. 四维评分总表',
      '| 维度 | 框架 | 评分 | 核心判断 |',
      '|---|---|---|---|',
      '| 商业模式 | 段永平 | ★★★★☆ | 护城河深厚 |',
      '| 财务估值 | 巴菲特 | ★★★★☆ | 现金流优异 |',
      '| 行业竞争 | 芒格 | ★★★☆☆ | 格局稳固 |',
      '| 风险治理 | 李录 | ★★★★★ | 治理规范 |',
      '',
      '**综合评分：4.00 / 5**',
      '',
      '## 3. 核心数据速览',
      '| 指标 | 数值 |',
      '|---|---|',
      '| 营业总收入 | 1,741.44亿元 |',
      '| 归母净利润 | 862.28亿元 |',
      '| 毛利率 | 91.93% |',
      '| ROE | 36.02% |',
      '| PE(TTM) | 22.18x |',
      '| 动力电池全球市占率 | [估计]20-25% |',
      '',
      '## 4. 各维度分析摘要',
      '### 详版专题底稿索引',
      '| 专家 | 文件路径 | 状态 |',
      '|---|---|---|',
      '| 商业分析师 · 段永平视角 | `01-商业模式分析-段永平视角.md` | ✅ 已完成 |',
      '',
      '## 5. 投资论点（Bull vs Bear）',
      '### 看多逻辑',
      '1. 品牌壁垒深厚。',
      '### 看空逻辑',
      '1. 宏观周期波动。',
      '',
      '## 6. 巴菲特买入前 Checklist',
      '| # | 检查项 | 通过? | 说明 |',
      '|---|---|---|---|',
      '| 1 | 理解生意 | ✅ | 清晰 |',
      '| 2 | 护城河 | ✅ | 品牌强 |',
      '| 3 | 管理层 | ✅ | 稳健 |',
      '| 4 | 价格合理 | ⚠️ | 偏贵 |',
      '| 5 | 自由现金流 | ✅ | 充沛 |',
      '| 6 | 资产负债表 | ✅ | 净现金 |',
      '| 7 | ROE>15% | ✅ | 36% |',
      '| 8 | 护城河趋势 | ⚠️ | 稳定 |',
      '| 9 | 十年后 | ✅ | 稳固 |',
      '| 10 | 安全边际 | ❌ | 不足 |',
      '',
      '**通过率：7/10（含 2 个部分通过）**',
      '- 通过项：1（理解生意）、2（护城河）',
      '- 未通过项：10（安全边际）',
      '- 未通过/数据不足项：4（估值）',
      '',
      '## 7. 最终投资建议',
      '### 分层操作建议',
      '| 投资者类型 | 操作建议 | 参考价格区间 | 核心前提与风控边界 |',
      '|---|---|---|---|',
      '| **稳健型** | 观望 | 1200-1300元 | 较当前下跌18%后介入 |',
      '',
      '## 8. 总结与研究局限性',
      '### 数据缺口',
      '| 缺口项 | 影响 |',
      '|---|---|',
      '| 2025年末总资产精确值 | 资产负债率计算存在6.88%误差 |',
      '',
    ].join('\n'), 'utf8')

    const extracted = await execFileAsync('python3', [audit, 'extract', '--report', reportFile, '--ratio', '1.0', '--seed', '42'])
    expect(extracted.stdout).toContain('总提取数据点：5')
    const jsonStart = extracted.stdout.indexOf('[\n')
    expect(jsonStart).toBeGreaterThan(-1)
    const parsedExtract = JSON.parse(extracted.stdout.slice(jsonStart)) as Array<{ label: string }>
    expect(parsedExtract).toHaveLength(5)
    expect(parsedExtract.map(item => item.label)).toContain('营业总收入 · 数值')
    expect(parsedExtract.map(item => item.label)).not.toContain('动力电池全球市占率 · 数值')
    expect(parsedExtract.map(item => item.label)).not.toContain('商业分析师 · 段永平视角 · 文件路径')
    expect(parsedExtract.map(item => item.label)).not.toContain('稳健型 · 参考价格区间')
    expect(parsedExtract.map(item => item.label)).not.toContain('2025年末总资产精确值 · 影响')
    expect(parsedExtract.map(item => item.label)).not.toContain('通过项')
    expect(parsedExtract.map(item => item.label)).not.toContain('未通过项')
    expect(parsedExtract.map(item => item.label)).not.toContain('未通过/数据不足项')

    const okStructure = await execFileAsync('python3', [audit, 'check-structure', '--report', reportFile, '--output-json'])
    const okParsed = JSON.parse(okStructure.stdout) as { passed: boolean; errors: string[]; stats: { checklist_pass: number; checklist_partial: number } }
    expect(okParsed.passed).toBe(true)
    expect(okParsed.errors).toEqual([])
    expect(okParsed.stats.checklist_pass).toBe(7)
    expect(okParsed.stats.checklist_partial).toBe(2)

    // Verify check-structure catches Checklist count mismatch, star-mean error, and subjective words
    const brokenFile = join(dir, 'broken.md')
    await writeFile(brokenFile, (await readFile(reportFile, 'utf8'))
      .replace('**综合评分：4.00 / 5**', '**综合评分：4.80 / 5**')
      .replace('**通过率：7/10（含 2 个部分通过）**', '**通过率：4/10（含 4 个部分通过）**')
      .replace('优质消费龙头', '我认为这是显然优质的龙头'), 'utf8')
    let brokenStdout = ''
    let brokenExit = 0
    try {
      await execFileAsync('python3', [audit, 'check-structure', '--report', brokenFile, '--output-json'])
    } catch (error) {
      const err = error as { code?: number; stdout?: string }
      brokenExit = err.code ?? 0
      brokenStdout = err.stdout ?? ''
    }
    expect(brokenExit).toBe(1)
    const brokenParsed = JSON.parse(brokenStdout) as { passed: boolean; errors: string[]; warnings: string[] }
    expect(brokenParsed.passed).toBe(false)
    expect(brokenParsed.errors.some(e => e.includes('四维综合评分算术不一致'))).toBe(true)
    expect(brokenParsed.errors.some(e => e.includes('Checklist 通过数不一致'))).toBe(true)
    expect(brokenParsed.errors.some(e => e.includes('Checklist 部分通过数不一致'))).toBe(true)
    expect(brokenParsed.warnings.some(w => w.includes('我认为'))).toBe(true)

    const passJson = JSON.stringify([
      { id: 1, label: '营业总收入', reported_value: 1741.44, fetched_value: 1741.44, unit: '亿元', fetched_source: '年报' },
      { id: 2, label: '2025年自由现金流FCF', reported_value: -976.72, fetched_value: -708.53, unit: '亿元', fetched_source: '同花顺FCFF', definition_diff: true, definition_note: '简化OCF-CapEx vs FCFF' },
    ])
    const passVerdict = await execFileAsync('python3', [audit, 'verdict', '--results', passJson, '--report', 'sample.md', '--output-json'])
    expect(passVerdict.stdout).toContain('PASS')
    expect(passVerdict.stdout).toContain('"warn_count": 1')

    const failJson = JSON.stringify([
      { id: 1, label: '营业总收入', reported_value: 1741.44, fetched_value: 1500.0, fetched_source: '年报', fetched_value2: 1498.0, fetched_source2: '东方财富', unit: '亿元', line_number: 5, raw_text: '| 营业总收入 | 1,741.44亿元 |' },
    ])
    let failExit = 0
    try {
      await execFileAsync('python3', [audit, 'verdict', '--results', failJson, '--report', 'sample.md', '--output-json'])
    } catch (error) {
      failExit = (error as { code?: number }).code ?? 0
    }
    expect(failExit).toBe(1)
  })
})
