/** Bundled workflow definitions; prompts, scripts and roles are loaded from shipped team resources. */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { TeamItem } from '../../tpcowork-toolbox/src/contracts/teams.ts'

const mcpId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const mcpRole = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
const role = z.object({
  id: z.string().regex(/^[a-z-]+$/),
  name: z.string(),
  phase: z.string(),
  goal: z.string(),
  prompt: z.string().min(1).optional(),
  outputFile: z.string().min(1).optional(),
}).strict()

const stageRef = z.object({
  prompt: z.string().min(1),
  label: z.string().min(1).optional(),
}).strict()

const reviewConfig = z.object({
  prompt: z.string().min(1),
  label: z.string().min(1).optional(),
  maxRevisions: z.number().int().min(0).max(2).optional(),
  revisionPrompt: z.string().min(1).optional(),
  revisionLabel: z.string().min(1).optional(),
}).strict()

const reportNaming = z.object({
  template: z.string().min(1),
  fallbackPrefix: z.string().min(1),
}).strict()

const definition = z.object({
  schema_version: z.literal(1),
  id: z.string(),
  name: z.string(),
  version: z.string(),
  workflowId: z.string(),
  mode: z.enum(['legacy', 'structured-research']).default('legacy'),
  concurrency: z.number().int().min(1).max(4),
  phases: z.array(z.string()),
  members: z.array(role),
  optionalMcpIds: z.array(mcpId).default([]),
  optionalMcpRoles: z.array(mcpRole).default([]),
  promptsDir: z.string().min(1).optional(),
  preflight: stageRef.optional(),
  synthesis: stageRef.optional(),
  review: reviewConfig.optional(),
  htmlRenderer: z.enum(['llm', 'deterministic-investment']).default('llm'),
  reportNaming: reportNaming.optional(),
}).strict()

export interface TeamPromptBundle {
  common: string
  preflight?: string
  members: Record<string, string>
  synthesis?: string
  review?: string
  revision?: string
}

export type TeamDefinition = z.infer<typeof definition> & {
  adapter: string
  prompts?: TeamPromptBundle
  scriptsDir: string
}

export interface TeamRuntimeFacts {
  currentDate: string
  compactDate: string
  timeZone: string
  selectedMcp: Array<{ id: string; label: string }>
  capabilities: {
    webSearch: boolean
    webFetch: boolean
    browser: boolean
    shell: boolean
  }
  scriptsDir: string
}

export const bundledTeamIds = ['asset-research-team'] as const
export const defaultResources = fileURLToPath(new URL('../resources/expert-teams/', import.meta.url))

/** Resolve shipped helper scripts outside Electron ASAR so subprocess Python can execute them. */
export function resolveScriptsDir(resourcesRoot = defaultResources): string {
  return resolve(resourcesRoot, '../scripts').replace(/([\\/])app\.asar([\\/])/u, '$1app.asar.unpacked$2')
}

export function memberOutputFile(member: { id: string; outputFile?: string | undefined }): string {
  return member.outputFile ?? `${member.id}.md`
}

const PLACEHOLDER_STEMS = new Set(['公司名称或股票代码', '公司名', '标的', '未确认', 'unknown', 'n/a', 'na', 'none', 'null'])

/** Sanitize a company/target name into a safe cross-platform filename stem (no traversal or illegal chars). */
export function sanitizeFileStem(raw: unknown, fallback = '个股'): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\.\.+/g, ' ')
    .replace(/[#*`[\]【】()（）]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-_]+|[.\-_]+$/g, '')
  const clipped = Array.from(cleaned).slice(0, 28).join('').replace(/^[.\-_]+|[.\-_]+$/g, '')
  if (!clipped || PLACEHOLDER_STEMS.has(clipped.toLowerCase())) return fallback
  return clipped
}

export function buildReportBaseName(template: string, companyStem: string, compactDate: string): string {
  return template.replace(/\{company\}/g, companyStem).replace(/\{date\}/g, compactDate)
}

/** Structured output schema for the silent preflight grading stage (strict DSH JSON Schema subset). */
export const PREFLIGHT_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'companyName', 'ticker', 'market', 'currency', 'fiscalYearNote',
    'infoRichness', 'infoRichnessReason', 'strategyDirective', 'dataSourcePlan', 'filePrefix',
  ],
  properties: {
    companyName: { type: 'string', description: '规范标的简称，例如 贵州茅台、阿里巴巴' },
    ticker: { type: 'string', description: '股票代码，例如 600519.SH、9988.HK / BABA，无法确认填 未确认' },
    market: { type: 'string', enum: ['A股', '港股', '美股', '台股', '多市场', '未上市', '未确认'] },
    currency: { type: 'string', description: '主要报告与交易币种，例如 CNY、HKD / CNY、USD' },
    fiscalYearNote: { type: 'string', description: '统一财年定义与期间口径说明' },
    infoRichness: { type: 'string', enum: ['A', 'B', 'C'] },
    infoRichnessReason: { type: 'string', description: '信息丰富度评级理由' },
    strategyDirective: { type: 'string', description: '透传给四位并行专家的具体研究策略指令' },
    dataSourcePlan: { type: 'string', description: '基于当前 MCP 与联网能力的取数路线与降级说明' },
    filePrefix: { type: 'string', description: '简洁安全的文件名前缀（中英文/数字/连字符，最多24字）' },
  },
}

/** Structured output schema for synthesis so PTC can deterministically gate review on disk persistence. */
export const SYNTHESIS_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['reportWritten', 'reportMdPath', 'summary'],
  properties: {
    reportWritten: { type: 'boolean', description: '是否已通过 write 工具将完整 8 章节单一真源 Markdown 报告成功写入目标路径（未写盘禁止填 true）' },
    reportMdPath: { type: 'string', description: '已写入的目标单一真源 Markdown 相对路径' },
    summary: { type: 'string', description: '简明综合结论摘要（含一句话结论、综合评分与关键数据缺口，2-5 句）' },
  },
}

/** Structured output schema for the independent audit & 15% sampling review gate. */
export const REVIEW_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'blockingIssues', 'auditExecuted', 'auditSummary'],
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
    summary: { type: 'string', description: '审阅核心结论（2-4句）' },
    blockingIssues: {
      type: 'array',
      items: { type: 'string' },
      description: 'FAIL 时必须修正的具体阻塞项清单；PASS 时为空数组',
    },
    auditExecuted: { type: 'boolean', description: '是否执行了 report_audit.py 抽检脚本' },
    auditSummary: { type: 'string', description: '抽检总数、通过、警告、不通过及核验来源摘要' },
  },
}

/** team.yaml uses JSON (a YAML 1.2 subset), avoiding a second YAML parser in the runtime. */
export async function loadTeams(root = defaultResources): Promise<TeamDefinition[]> {
  const scriptsDir = resolveScriptsDir(root)
  return Promise.all(bundledTeamIds.map(async id => {
    const teamDir = resolve(root, id)
    const parsed = definition.parse(JSON.parse(await readFile(resolve(teamDir, 'team.yaml'), 'utf8')))
    if (parsed.id !== id || parsed.members.some(member => !parsed.phases.includes(member.phase))) throw new Error('experts/invalid-team')
    const adapter = await readFile(resolve(teamDir, 'adapter.md'), 'utf8')
    let prompts: TeamPromptBundle | undefined
    if (parsed.promptsDir) {
      const promptRoot = resolve(teamDir, parsed.promptsDir)
      const loadPrompt = (file: string) => readFile(resolve(promptRoot, file), 'utf8')
      const common = await loadPrompt('common.md')
      const members: Record<string, string> = {}
      for (const member of parsed.members) {
        if (member.prompt) members[member.id] = await loadPrompt(member.prompt)
      }
      prompts = {
        common,
        ...(parsed.preflight ? { preflight: await loadPrompt(parsed.preflight.prompt) } : {}),
        members,
        ...(parsed.synthesis ? { synthesis: await loadPrompt(parsed.synthesis.prompt) } : {}),
        ...(parsed.review ? { review: await loadPrompt(parsed.review.prompt) } : {}),
        ...(parsed.review?.revisionPrompt ? { revision: await loadPrompt(parsed.review.revisionPrompt) } : {}),
      }
    }
    return { ...parsed, adapter, ...(prompts ? { prompts } : {}), scriptsDir }
  }))
}

export function teamItem(team: TeamDefinition, ready: boolean): TeamItem {
  return {
    id: team.id, version: team.version, workflowId: team.workflowId, name: team.name, enabled: true,
    members: team.members.map(({ id, name, phase, goal }) => ({ id, name, phase, goal })),
    requiredSkillIds: [], optionalMcpIds: team.optionalMcpIds, optionalMcpRoles: team.optionalMcpRoles,
    readiness: {
      state: ready ? 'ready' : 'blocked',
      reasons: ready ? [] : [{ code: 'runtime_unavailable', message: '请启用 TP Cowork workflow、spawn subagent 和文件交付能力。' }],
    },
  }
}

function legacyWorkflowScript(team: TeamDefinition): string {
  return `const results = [];
for (const group of args.phases) {
  phase(group);
  const roles = args.members.filter(member => member.phase === group);
  for (let i = 0; i < roles.length; i += ${team.concurrency}) {
    const batch = roles.slice(i, i + ${team.concurrency});
    const values = await parallel(batch.map(member => () => agent(
      args.policy + '\\n用户任务：' + args.prompt + '\\n角色：' + member.name + '\\n目标：' + member.goal
      + '\\n已完成阶段材料：' + JSON.stringify(results)
      + '\\n将有来源、日期、缺口及置信度的角色报告写入 ' + args.directory + '/' + member.id + '.md，最后返回研究摘要。',
      {label: member.name, phase: group})));
    batch.forEach((member, index) => results.push({id: member.id, result: values[index]}));
  }
}
phase('synthesis');
const synthesis = await agent(args.policy + '\\n用户任务：' + args.prompt + '\\n角色结果：' + JSON.stringify(results)
  + '\\n综合并交叉质证；把缺失角色、来源冲突、缺口及置信度写入报告。写入 ' + args.directory + '/report.md 和 ' + args.directory + '/report.html。返回摘要及路径。', {label: '综合研究结论'});
phase('review');
const review = await agent(args.policy + '\\n审阅用户任务：' + args.prompt + '\\n综合结果：' + JSON.stringify(synthesis)
  + '\\n角色结果：' + JSON.stringify(results) + '\\n读取并审计 ' + args.directory + '/report.md 和 report.html，修正无来源数据、冲突及过度结论。确认两份完整可读文件。把审阅意见写入 ' + args.directory + '/review.md。返回审阅摘要。', {label: '独立审阅报告'});
return {results, synthesis, review};`
}

function structuredResearchWorkflowScript(team: TeamDefinition): string {
  const maxRevisions = team.review?.maxRevisions ?? 0
  const preflightLabel = JSON.stringify(team.preflight?.label ?? '研究前置定级')
  const synthesisLabel = JSON.stringify(team.synthesis?.label ?? '综合研究结论')
  const reviewLabel = JSON.stringify(team.review?.label ?? '独立审阅报告')
  const revisionLabel = JSON.stringify(team.review?.revisionLabel ?? '定向修订报告')
  const template = JSON.stringify(team.reportNaming?.template ?? '{company}-投资研究报告-{date}')
  const fallbackPrefix = JSON.stringify(team.reportNaming?.fallbackPrefix ?? '个股')

  return `const rt = args.runtime;
const prompts = args.prompts || { common: args.policy, members: {} };
const fill = (text, vars) => Object.entries(vars).reduce((acc, [k, v]) => acc.split('{' + k + '}').join(String(v)), text || '');
const sanitizeStem = (raw) => {
  if (typeof raw !== 'string') return ${fallbackPrefix};
  const cleaned = raw
    .replace(/[\\\\/:*?"<>|\\u0000-\\u001f]/g, ' ')
    .replace(/\\.\\.+/g, ' ')
    .replace(/[#*\`\\[\\]【】()（）]/g, ' ')
    .replace(/\\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\\-_]+|[.\\-_]+$/g, '');
  const clipped = Array.from(cleaned).slice(0, 28).join('').replace(/^[.\\-_]+|[.\\-_]+$/g, '');
  const placeholders = ['公司名称或股票代码', '公司名', '标的', '未确认', 'unknown', 'n/a', 'na', 'none', 'null'];
  if (!clipped || placeholders.includes(clipped.toLowerCase())) return ${fallbackPrefix};
  return clipped;
};
const mcpSummary = rt.selectedMcp.length
  ? rt.selectedMcp.map(item => item.label + ' (' + item.id + ')').join('、')
  : '无（本次未选择金融数据 MCP）';
const capList = [
  'web_search: ' + (rt.capabilities.webSearch ? '工具已注册（调用失败时请降级）' : '不可用'),
  'web_fetch: ' + (rt.capabilities.webFetch ? '可用' : '不可用'),
  'browser: ' + (rt.capabilities.browser ? '可用（内置浏览器）' : '不可用'),
  'shell/python: ' + (rt.capabilities.shell ? '可用（通过 "$DSH_TPCOWORK_PYTHON" 执行内置脚本）' : '不可用'),
].join('；');
const runtimeBlock = [
  '【运行时环境与客观事实】',
  '- 当前基准日期 (currentDate)：' + rt.currentDate + '（时区：' + rt.timeZone + '）',
  '- 本次已挂载机构金融 MCP：' + mcpSummary,
  '- 当前可用工具通道：' + capList,
  '- 内置金融严谨性与抽检脚本目录 (scriptsDir)：' + rt.scriptsDir,
  '- 本次任务独立产出目录：' + args.directory,
].join('\\n');

phase('preflight');
const preflightPrompt = [
  fill(prompts.common, { currentDate: rt.currentDate, scriptsDir: rt.scriptsDir }),
  runtimeBlock,
  prompts.preflight || '',
  '【用户研究任务】\\n' + args.prompt,
].join('\\n\\n---\\n\\n');
const preflight = await agent(preflightPrompt, { label: ${preflightLabel}, phase: 'preflight', schema: args.schemas.preflight });
const safePreflight = (preflight && typeof preflight === 'object') ? preflight : {
  companyName: ${fallbackPrefix},
  ticker: '未确认',
  market: '未确认',
  currency: '未确认',
  fiscalYearNote: '优先采用近3-5年完整年度及最新季报数据，明确标注币种与期间',
  infoRichness: 'B',
  infoRichnessReason: '前置定级未能返回结构化元数据，按B级信息适中策略执行并标注置信度',
  strategyDirective: '逐项核验公开财报与可用信源，所有推算数据必须标注置信度与缺口',
  dataSourcePlan: '优先使用已挂载 MCP，无 MCP 时尝试原生搜索/抓取，失败则明确降级声明',
  filePrefix: ${fallbackPrefix},
};
const stem = sanitizeStem(safePreflight.filePrefix || safePreflight.companyName);
const reportBaseName = ${template}.split('{company}').join(stem).split('{date}').join(rt.compactDate);
const reportMdPath = args.directory + '/' + reportBaseName + '.md';
const reportHtmlPath = args.directory + '/' + reportBaseName + '.html';
const reviewPath = args.directory + '/review.md';

const preflightBlock = [
  '【前置定级结论（四位专家与综合审阅统一对齐）】',
  '- 规范标的：' + safePreflight.companyName + '（代码：' + safePreflight.ticker + ' | 市场：' + safePreflight.market + '）',
  '- 统一币种与财年口径：' + safePreflight.currency + '；' + safePreflight.fiscalYearNote,
  '- 信息丰富度评级：' + safePreflight.infoRichness + '级（' + safePreflight.infoRichnessReason + '）',
  '- 策略指令：' + safePreflight.strategyDirective,
  '- 取数路线：' + safePreflight.dataSourcePlan,
].join('\\n');

const results = [];
for (const group of args.phases) {
  phase(group);
  const roles = args.members.filter(member => member.phase === group);
  for (let i = 0; i < roles.length; i += ${team.concurrency}) {
    const batch = roles.slice(i, i + ${team.concurrency});
    const values = await parallel(batch.map(member => () => {
      const outputFile = member.outputFile || (member.id + '.md');
      const memberPath = args.directory + '/' + outputFile;
      const roleBody = fill(prompts.members[member.id] || ('目标：' + member.goal), {
        currentDate: rt.currentDate,
        scriptsDir: rt.scriptsDir,
        memberPath,
      });
      const memberPrompt = [
        fill(prompts.common, { currentDate: rt.currentDate, scriptsDir: rt.scriptsDir }),
        runtimeBlock,
        preflightBlock,
        roleBody,
        '【用户研究任务】\\n' + args.prompt,
        '【角色与产出文件约束】\\n角色：' + member.name + '\\n目标：' + member.goal
          + '\\n请将本维度完整详尽的中文分析报告写入：' + memberPath + '\\n最后返回简明研究摘要（含★评分、3-5条核心发现与关键数据缺口）。',
      ].join('\\n\\n---\\n\\n');
      return agent(memberPrompt, { label: member.name, phase: group });
    }));
    batch.forEach((member, index) => {
      const outputFile = member.outputFile || (member.id + '.md');
      results.push({
        id: member.id,
        name: member.name,
        path: args.directory + '/' + outputFile,
        succeeded: values[index] !== null,
        summary: values[index],
      });
    });
  }
}

const memberManifest = results.map((item, idx) =>
  (idx + 1) + '. ' + item.name + '（' + (item.succeeded ? '已完成' : '执行失败/缺失') + '）\\n'
  + '   - 完整底稿路径：' + item.path + '\\n'
  + '   - 摘要：' + (typeof item.summary === 'string' ? item.summary.slice(0, 1200) : '无')
).join('\\n');

phase('synthesis');
const synthesisVars = {
  currentDate: rt.currentDate,
  scriptsDir: rt.scriptsDir,
  reportMdPath,
  reportBaseName,
  companyName: safePreflight.companyName,
  ticker: safePreflight.ticker,
  market: safePreflight.market,
  infoRichness: safePreflight.infoRichness,
};
const buildSynthesisPrompt = (isRetry) => [
  fill(prompts.common, synthesisVars),
  runtimeBlock,
  preflightBlock,
  fill(prompts.synthesis || '', synthesisVars),
  ...(isRetry ? ['【补写指令（硬性要求）】上一轮综合未能将主报告落盘至 ' + reportMdPath + '。请一次性并发 read 全部 4 份专家底稿，紧接着直接调用 write 将完整 8 章节 Markdown 报告写入 ' + reportMdPath + '，落盘后再调用 structured_output（reportWritten: true）。严禁仅输出过程说明而不调 write！'] : []),
  '【用户研究任务】\\n' + args.prompt,
  '【4 位专家完整底稿清单（请一次性并发使用 read 工具读取全文后再综合）】\\n' + memberManifest,
  '【目标单一真源 Markdown 文件路径】\\n' + reportMdPath + '\\n（无需手写 HTML；审阅与确定性校验通过后，系统将基于此 Markdown 确定性渲染静态出版级 HTML。写盘完成后必须调用 structured_output 提交结果。）',
].join('\\n\\n---\\n\\n');
let synthesis = await agent(buildSynthesisPrompt(false), { label: ${synthesisLabel}, phase: 'synthesis', schema: args.schemas.synthesis });
if (!synthesis || typeof synthesis !== 'object' || !synthesis.reportWritten) {
  synthesis = await agent(buildSynthesisPrompt(true), { label: ${synthesisLabel}, phase: 'synthesis', schema: args.schemas.synthesis });
}

let review = null;
let revisionCount = 0;
let revision = null;
if (synthesis && typeof synthesis === 'object' && synthesis.reportWritten) {
  phase('review');
  const reviewVars = { ...synthesisVars, reviewPath };
  const synthesisSummaryText = typeof synthesis.summary === 'string' && synthesis.summary.trim()
    ? synthesis.summary.slice(0, 1500)
    : JSON.stringify(synthesis).slice(0, 1500);
  const buildReviewPrompt = (round) => [
    fill(prompts.common, reviewVars),
    runtimeBlock,
    preflightBlock,
    fill(prompts.review || '', reviewVars),
    '【审阅模式】' + (${maxRevisions} === 0
      ? '单阶段审阅与原地定点修正（Review-and-Patch-in-Place）：抽检并校验主报告；仅在发现实质硬错时用单次批量补丁原地修正主报告，严禁修改 4 份专家底稿；完成后写入精炼 review.md 并返回 structured_output。'
      : ('第 ' + round + ' 轮' + (round > 1 ? '（定向修订后复审，重点复核此前阻塞项是否已全部修正且未引入新错误）' : ''))),
    '【用户研究任务】\\n' + args.prompt,
    '【待审阅主报告路径】' + reportMdPath,
    '【审阅报告写入路径】' + reviewPath,
    '【4 位专家底稿索引（仅在主报告出现数据冲突或疑似失真时按需读取对应单份，严禁无条件全量重读）】\\n' + memberManifest,
    '【综合阶段返回摘要】\\n' + synthesisSummaryText,
  ].join('\\n\\n---\\n\\n');

  review = await agent(buildReviewPrompt(1), { label: ${reviewLabel}, phase: 'review', schema: args.schemas.review });

  if (review && typeof review === 'object' && review.verdict === 'FAIL' && ${maxRevisions} > 0) {
    revisionCount = 1;
    const issuesList = Array.isArray(review.blockingIssues) && review.blockingIssues.length
      ? review.blockingIssues.map((item, idx) => (idx + 1) + '. ' + item).join('\\n')
      : '请按 review.md 中的全部审阅意见逐项修正。';
    const revisionPrompt = [
      fill(prompts.common, reviewVars),
      runtimeBlock,
      preflightBlock,
      fill(prompts.revision || '', reviewVars),
      '【用户研究任务】\\n' + args.prompt,
      '【待修订主报告路径】' + reportMdPath,
      '【审阅报告路径】' + reviewPath,
      '【本次打回阻塞项清单（必须逐条在主报告内一次性批量修复，严禁修改专家底稿）】\\n' + issuesList,
    ].join('\\n\\n---\\n\\n');
    revision = await agent(revisionPrompt, { label: ${revisionLabel}, phase: 'revision' });
    review = await agent(buildReviewPrompt(2), { label: ${reviewLabel} + '（复审）', phase: 'review', schema: args.schemas.review });
  }
}

return { preflight: safePreflight, results, synthesis, revision, review, revisionCount, reportBaseName, reportMdPath, reportHtmlPath };`
}

/** Generate the PTC workflow script matching the team's declared orchestration mode. */
export function workflowScript(team: TeamDefinition): string {
  return team.mode === 'structured-research'
    ? structuredResearchWorkflowScript(team)
    : legacyWorkflowScript(team)
}
