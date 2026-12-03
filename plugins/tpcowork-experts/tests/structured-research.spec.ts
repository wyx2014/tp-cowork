import { execFile } from 'node:child_process'
import { access, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import { buildReportBaseName, loadTeams, sanitizeFileStem } from '../src/teams.ts'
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
    expect(stock.prompts.preflight).toContain('WEB_MISSING_CREDENTIAL')
    expect(stock.prompts.preflight).toContain('WEB_BLOCKED_URL')
    expect(stock.prompts.common.length).toBeGreaterThan(200)
    expect(stock.prompts.preflight?.length).toBeGreaterThan(100)
    expect(stock.prompts.synthesis?.length).toBeGreaterThan(200)
    expect(stock.prompts.review?.length).toBeGreaterThan(200)
    expect(stock.prompts.revision?.length).toBeGreaterThan(100)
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

  it('executes max-1 review-reject revision loop, uses dynamic filenames, and deterministically renders HTML on Host', async () => {
    const h = await fixture({ failFirstReview: true, preflightCompany: '贵州茅台' })
    await h.submit('asset-research-team')
    const settled = await h.wait()

    expect(settled.status, JSON.stringify(settled.run)).toBe('completed')
    const run = settled.run!
    const finishedRoles = run.events
      .filter(event => event.type === 'member_finished')
      .map(event => event.memberId)

    // Expect: preflight + 4 members + synthesis + review(FAIL) + revision + rereview(PASS)
    expect(finishedRoles).toContain('lead-preflight')
    expect(finishedRoles).toContain('lead-synthesis')
    expect(finishedRoles).toContain('lead-review')
    expect(finishedRoles).toContain('lead-revision')
    expect(finishedRoles).toContain('lead-rereview')
    expect(finishedRoles.filter(id => id === 'lead-revision')).toHaveLength(1)

    const mdArtifact = run.artifacts.find(item => item.kind === 'markdown')!
    const htmlArtifact = run.artifacts.find(item => item.kind === 'html')!
    expect(mdArtifact.path).toMatch(/贵州茅台-投资研究报告-\d{8}\.md$/)
    expect(htmlArtifact.path).toMatch(/贵州茅台-投资研究报告-\d{8}\.html$/)
    expect(mdArtifact.sessionEventId).toBeTruthy()
    expect(htmlArtifact.sessionEventId).toBeTruthy()

    const mdContent = await readFile(mdArtifact.path, 'utf8')
    const htmlContent = await readFile(htmlArtifact.path, 'utf8')
    expect(mdContent).toContain('已按审阅意见补全前复权口径说明')
    expect(htmlContent).toContain('已按审阅意见补全前复权口径说明')
    expect(htmlContent).toContain('已通过 15% 数据抽检准出')
    expect(htmlContent).not.toMatch(/<script[\s>]/i)
    expect(htmlContent).not.toMatch(/<link[\s>]/i)
    expect(htmlContent).not.toMatch(/\b(?:xlink:)?href\s*=/i)

    const finalPlan = h.agent.session.snapshotEvents().findLast(event => event.type === 'todo/write')!
    expect(finalPlan.type).toBe('todo/write')
    if (finalPlan.type === 'todo/write') {
      expect(finalPlan.data.todos).toContainEqual({ content: '研究前置定级', status: 'completed' })
      expect(finalPlan.data.todos).toContainEqual({ content: '定向修订报告', status: 'completed' })
      expect(finalPlan.data.todos).toContainEqual({ content: '独立审阅报告', status: 'completed' })
      expect(finalPlan.data.todos).toContainEqual({ content: '交付 Markdown/HTML 报告', status: 'completed' })
    }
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
    await writeFile(reportFile, '# 样本报告\n\n| 指标 | 数值 |\n|---|---|\n| 营业总收入 | 1,741.44亿元 |\n| 归母净利润 | 862.28亿元 |\n| 毛利率 | 91.93% |\n| ROE | 36.02% |\n| PE(TTM) | 22.18x |\n\n- 通过项：1（理解生意）、2（护城河）\n- 未通过项：4（安全边际）\n- 未通过/数据不足项：5（估值）\n', 'utf8')

    const extracted = await execFileAsync('python3', [audit, 'extract', '--report', reportFile, '--ratio', '1.0', '--seed', '42'])
    expect(extracted.stdout).toContain('总提取数据点：5')
    const jsonStart = extracted.stdout.indexOf('[\n')
    expect(jsonStart).toBeGreaterThan(-1)
    const parsedExtract = JSON.parse(extracted.stdout.slice(jsonStart)) as Array<{ label: string }>
    expect(parsedExtract).toHaveLength(5)
    expect(parsedExtract.map(item => item.label)).toContain('营业总收入 · 数值')
    expect(parsedExtract.map(item => item.label)).not.toContain('通过项')
    expect(parsedExtract.map(item => item.label)).not.toContain('未通过项')
    expect(parsedExtract.map(item => item.label)).not.toContain('未通过/数据不足项')

    const passJson = JSON.stringify([
      { id: 1, label: '营业总收入', reported_value: 1741.44, fetched_value: 1741.44, unit: '亿元', fetched_source: '年报' },
      { id: 2, label: '归母净利润', reported_value: 862.28, fetched_value: 862.28, unit: '亿元', fetched_source: '年报' },
    ])
    const passVerdict = await execFileAsync('python3', [audit, 'verdict', '--results', passJson, '--report', 'sample.md', '--output-json'])
    expect(passVerdict.stdout).toContain('PASS')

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
