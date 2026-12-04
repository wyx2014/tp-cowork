/** Real profile Loader, native Session admission, AgentLoop, PTC, subagents, file tools and JSONL. */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as Skills from '../../tpcowork-toolbox/src/host/skills/index.ts'
import * as Mcp from '../../tpcowork-toolbox/src/host/mcp/index.ts'
import { tmpdir } from 'node:os'
import { onTestFinished } from 'vitest'
import { boot } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import Typert from '@deepseek-ai/dsh-typert-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import Storage from '@deepseek-ai/dsh-storage'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import Workspaces from '@deepseek-ai/dsh-workspace'
import Query from '@deepseek-ai/dsh-session-query-sqlite'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import Workflow from '@deepseek-ai/dsh-workflow-ptc'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import AttachmentLocal from '@deepseek-ai/dsh-attachment-local'
import Commands from '@deepseek-ai/dsh-commands'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import Credentials from '@deepseek-ai/dsh-credentials-local'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as FileTools from '@deepseek-ai/dsh-tool-fs'
import * as Todo from '@deepseek-ai/dsh-tool-todo'
import * as Present from '@deepseek-ai/dsh-tool-present'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountWorkflowRuntime } from '../../../../deepseek-harness/packages/workflow/workflow-ptc/tests/setup.ts'
import { MockAdapter, textResponse, toolCallResponse } from '../../../../deepseek-harness/packages/core/agent-loop/tests/mock-adapter.ts'
import * as Experts from '../src/host.ts'
import * as Teams from '../../tpcowork-toolbox/src/host/teams/index.ts'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller/types'

export async function fixture(options: { gap?: string; fail?: string; hang?: boolean; hangLead?: boolean; allFail?: boolean; mcp?: boolean; skill?: boolean; noDelivery?: boolean; noPlan?: boolean; failFirstReview?: boolean; patchInPlace?: boolean; preflightExtraSteps?: number; preflightCompany?: string; synthesisNarrateBeforeWrite?: boolean; synthesisForgetStructuredOutput?: boolean; synthesisNeverWrites?: boolean; root?: string } = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'experts-e2e-'))
  const cwd = join(root, 'workspace')
  await mkdir(cwd, { recursive: true })
  let serial = 0
  const sampleReportMd = (extraNote = '') => [
    `# ${options.preflightCompany ?? '测试公司'} — 深度投资研究报告`,
    '',
    '研究日期：2026-10-15 | 代码：600519.SH | 信息丰富度：B级 | 数据源：未联网降级（测试材料）',
    '',
    '> ⚠️ **未能获取实时数据警告**：本次研究未能连通实时金融数据源（缺少实时金融数据，置信度低），仅基于测试材料完成结构化框架演示。',
    '',
    '## 一、核心投资结论',
    '',
    '核心判断：基于用户提供的测试材料完成研究，缺少实时金融数据，置信度低。' + extraNote,
    '',
    '| 评估维度 | 评分（★☆☆☆☆～★★★★★） | 核心评语 |',
    '|---|---|---|',
    '| 商业模式（段永平视角） | ★★★★☆ | 护城河清晰但需实时验证 |',
    '| 财务质量（巴菲特视角） | ★★★★☆ | 现金流优异，缺少实时数据 |',
    '| 行业竞争（芒格视角） | ★★★☆☆ | 格局稳定但有周期波动 |',
    '| 风险与管理层（李录视角） | ★★★★☆ | 治理稳健，需跟踪资本配置 |',
    '| **综合评分** | **3.75 / 5.0** | **等待最新财报复核** |',
    '',
    '## 二、关键数据速览与估值矩阵',
    '',
    '| 指标 | 数值 | 来源与口径 |',
    '|---|---|---|',
    '| 最新股价 | 数据不足 | 缺少实时金融数据 |',
    '| 营收 | 1,700亿元 | 测试材料（样本口径） |',
    '',
    '## 三、各专家核心观点摘要',
    '',
    '### 商业模式分析师（段永平视角）',
    '核心商业模式清晰，详见底稿。',
    '',
    '### 财务分析师（巴菲特视角）',
    '现金流强劲，详见底稿。',
    '',
    '### 行业研究员（芒格视角）',
    '行业集中度高，详见底稿。',
    '',
    '### 风险评估师（李录视角）',
    '管理层兑现度高，详见底稿。',
    '',
    '## 四、多空核心分歧与辩论',
    '',
    '### 看多核心论据（Bull Case）',
    '1. 品牌壁垒深厚，长期定价权突出。',
    '',
    '### 看空核心论据（Bear Case）',
    '1. 缺少实时金融数据，估值安全边际待核验。',
    '',
    '## 五、巴菲特投资检查清单',
    '',
    '| # | 检查项 | 评估 | 简要说明 |',
    '|---|---|---|---|',
    '| 1 | 能理解这个生意吗？ | ✅ 通过 | 核心产品清晰 |',
    '| 2 | 有持久竞争优势吗？ | ✅ 通过 | 品牌与渠道壁垒 |',
    '| 3 | 管理层诚实能干吗？ | ✅ 通过 | 历史资本配置稳健 |',
    '| 4 | 价格合理吗？ | ⚠️ 部分通过 | 缺少实时股价数据 |',
    '| 5 | 自由现金流充沛吗？ | ✅ 通过 | 经营现金流强劲 |',
    '| 6 | 负债率健康吗？ | ✅ 通过 | 净现金充裕 |',
    '| 7 | ROE 持续高于 15%？ | ⚠️ 部分通过 | 待核验最新年报 |',
    '| 8 | 护城河在加宽吗？ | ⚠️ 部分通过 | 需跟踪份额变化 |',
    '| 9 | 十年后会更好吗？ | ⚠️ 部分通过 | 需求具备长期韧性 |',
    '| 10 | 当前提供安全边际吗？ | ❌ 不通过 | 缺少实时报价无法确认 |',
    '',
    '**通过率：5/10（含 4 个部分通过）**',
    '',
    '## 六、综合评估与结论',
    '',
    '总体评级：观望等待最新行情核验。',
    '',
    '## 七、操作建议与催化剂跟踪',
    '',
    '### 分层操作建议',
    '| 投资者类型 | 操作建议 | 目标价格区间 | 仓位与理由 |',
    '|---|---|---|---|',
    '| 保守型 | 观望 | 数据不足 | 等待实时行情 |',
    '',
    '### 关键催化剂与观察指标',
    '**加仓信号：**',
    '- 实时行情与财报数据补齐后出现明显安全边际。',
    '',
    '**减仓信号：**',
    '- 核心盈利指标显著恶化。',
    '',
    '## 八、投资结论总结、局限与核验记录',
    '',
    '本报告明确标注缺少实时金融数据，置信度低。',
    '',
    '### 数据与 AI 局限性声明',
    '本报告仅供研究框架参考，不构成投资建议。',
  ].join('\n') + '\n'
  const adapter = new MockAdapter(Array.from({ length: 200 }, () => request => {
    const latestNotice = request.messages.findLastIndex(message => JSON.stringify(message).includes('团队研究状态：'))
    const current = latestNotice < 0 ? request.messages : request.messages.slice(latestNotice)
    const messages = JSON.stringify(current)
    const isPreflight = messages.includes('阶段任务：研究前置定级（Preflight）')
    const isStructuredReview = messages.includes('【审阅模式】') || messages.includes('【审阅轮次】')
    const isStructuredRevision = messages.includes('阶段任务：定向修订主报告（Revision）')
    const isStructuredSynthesis = messages.includes('【目标单一真源 Markdown 文件路径】')
    const role = /角色：[^"\\]+/.exec(messages)?.[0] ?? ''
    if (options.allFail && role) throw new Error('fixture all members failure')
    if (options.fail && role.includes(options.fail)) throw new Error('fixture member failure')
    if (options.gap && role.includes(options.gap)) return textResponse('数据不可用：未生成报告。')
    const calls = current.filter(message => message.role === 'tool').length
    const isLead = messages.includes('团队研究状态：')
    if (isLead) {
      if (messages.includes('团队未完成研究')) return textResponse('团队研究未能完成，已向用户说明失败原因及已完成底稿，未自行重写报告。')
      if (options.noDelivery) return textResponse('回合结束，没有交付文件。')
      if (calls === 0) {
        const presentList = /调用 present 一次交付这两份文件：(\[[^\]]+\])/.exec(messages)
        let files: Array<{ path: string }> = []
        if (presentList) {
          try { files = JSON.parse(presentList[1]!.replace(/\\"/g, '"')) } catch { files = [] }
        }
        if (!files.length) {
          const fallbackPaths = [...new Set([...messages.matchAll(/reports\/experts\/[a-zA-Z0-9_.-]+\/(?:[a-z-]+\.md|report\.html)/g)].map(match => match[0]))]
          files = fallbackPaths.filter(path => /report\.(md|html)$/.test(path)).map(path => ({ path }))
        }
        return toolCallResponse('present-' + ++serial, 'present', { files })
      }
      if (calls === 1 && !options.noPlan) {
        const plan = ctx.agents.get(SessionId('team-session'))!.session.snapshotEvents().findLast(event => event.type === 'todo/write')!
        return toolCallResponse('todo-' + ++serial, 'todo_write', { todos: plan.type === 'todo/write' ? plan.data.todos.map(item => item.content === '交付 Markdown/HTML 报告' ? { ...item, status: 'completed' } : item) : [] })
      }
      return textResponse('已提交真实报告；缺口见正文。')
    }
    if (isPreflight) {
      const extraSteps = options.preflightExtraSteps ?? 0
      if (calls < extraSteps) {
        return toolCallResponse('read-probe-' + ++serial, 'read', { file_path: join(root, 'cordis.yml') })
      }
      if (calls === extraSteps) {
        const company = options.preflightCompany ?? '测试公司'
        return toolCallResponse('structured-' + ++serial, 'structured_output', {
          companyName: company, ticker: '600519.SH', market: 'A股', currency: 'CNY',
          fiscalYearNote: '优先近3年年报与最新季报', infoRichness: 'B',
          infoRichnessReason: '测试材料提供基础信息', strategyDirective: '核验口径并标注数据缺口',
          dataSourcePlan: '优先使用已挂载MCP，无MCP则如实声明缺口', filePrefix: company,
        })
      }
      return textResponse('前置定级已完成。')
    }
    if (isStructuredReview) {
      const reviewPath = /【审阅报告写入路径】(reports\/experts\/[^"\\\s]+)/.exec(messages)?.[1]
        ?? /reports\/experts\/[a-zA-Z0-9_.-]+\/review\.md/.exec(messages)?.[0]
      const mdPath = /【待审阅主报告路径】(reports\/experts\/[^"\\\s]+)/.exec(messages)?.[1]
      const isRoundOne = messages.includes('第 1 轮')
      const shouldFail = Boolean(options.failFirstReview && isRoundOne)
      if (options.patchInPlace && mdPath && calls === 0) {
        return toolCallResponse('write-' + ++serial, 'write', {
          file_path: mdPath,
          content: sampleReportMd('（已在审阅阶段原地补全前复权口径说明）'),
        })
      }
      const reviewWriteStep = options.patchInPlace ? 1 : 0
      if (calls === reviewWriteStep && reviewPath) {
        return toolCallResponse('write-' + ++serial, 'write', {
          file_path: reviewPath,
          content: shouldFail
            ? '# 独立审阅报告（第1轮）\n\n审阅结论：FAIL。\n阻塞项：估值表缺少前复权口径说明。\n'
            : options.patchInPlace
              ? '# 独立审阅报告\n\n审阅结论：PASS（已在审阅阶段原地批量补全前复权口径说明，未修改专家底稿）。\n'
              : '# 独立审阅报告\n\n审阅结论：PASS。缺少实时金融数据已如实披露，结构完整。\n',
        })
      }
      if (calls === reviewWriteStep + 1) {
        return toolCallResponse('structured-' + ++serial, 'structured_output', {
          verdict: shouldFail ? 'FAIL' : 'PASS',
          summary: shouldFail
            ? '存在阻塞性口径缺失，退回定向修订 1 轮。'
            : options.patchInPlace
              ? '15% 数据抽检完成，已在主报告原地补全前复权口径说明并通过结构校验，准予渲染 HTML 交付。'
              : '15% 数据抽检通过，准予渲染 HTML 交付。',
          blockingIssues: shouldFail ? ['请在估值表补充前复权口径说明'] : [],
          auditExecuted: true,
          auditSummary: shouldFail ? '抽检 10 项，通过 8 项，不通过 2 项（估值表缺少前复权口径说明）' : '抽检 10 项，通过 10 项，不通过 0 项',
        })
      }
      return textResponse('独立审阅已完成。')
    }
    if (isStructuredRevision) {
      const mdPath = /【待修订主报告路径】(reports\/experts\/[^"\\\s]+)/.exec(messages)?.[1]
      if (calls === 0 && mdPath) {
        return toolCallResponse('write-' + ++serial, 'write', {
          file_path: mdPath,
          content: sampleReportMd('（已按审阅意见补全前复权口径说明）'),
        })
      }
      return textResponse('定向修订已完成。')
    }
    if (isStructuredSynthesis) {
      const mdPath = /【目标单一真源 Markdown 文件路径】\\n(reports\/experts\/[^"\\\s]+)/.exec(messages)?.[1]
      if (options.synthesisNeverWrites) {
        if (!messages.includes('【补写指令') && calls === 0 && mdPath) {
          return toolCallResponse('structured-cheat-' + ++serial, 'structured_output', {
            reportWritten: true,
            reportMdPath: mdPath,
            summary: '假装已写盘，用于验证磁盘硬门禁。',
          })
        }
        return textResponse('仍未写入主报告，结束。')
      }
      if (options.synthesisNarrateBeforeWrite && !messages.includes('【强制落盘提醒') && calls === 0) {
        return textResponse('4 份专家底稿已读取完毕。我先完成跨维度交叉质证，再一次性写出综合报告。现在开始撰写综合报告并执行自检。')
      }
      if (calls === 0 && mdPath) {
        return toolCallResponse('write-' + ++serial, 'write', { file_path: mdPath, content: sampleReportMd() })
      }
      if (options.synthesisForgetStructuredOutput && calls === 1 && !messages.includes('【强制提交提醒')) {
        return textResponse('8 章节单一真源 Markdown 报告已写入磁盘并完成自检。')
      }
      if (calls === 1 && mdPath) {
        return toolCallResponse('structured-' + ++serial, 'structured_output', {
          reportWritten: true,
          reportMdPath: mdPath,
          summary: '综合研判已完成，8 章节单一真源 Markdown 报告已落盘。',
        })
      }
      return textResponse('单一真源 Markdown 报告已写入。')
    }
    const structuredMemberPath = /中文分析报告写入：(reports\/experts\/[^"\\\s]+)/.exec(messages)?.[1]
    if (structuredMemberPath) {
      if (calls === 0) {
        return toolCallResponse('write-' + ++serial, 'write', {
          file_path: structuredMemberPath,
          content: `# ${role || '维度分析'}\n\n来源：用户测试材料。日期：2026-10-15。缺少实时金融数据，置信度低。\n`,
        })
      }
      return textResponse('维度报告已写入；数据缺口已注明。')
    }
    const paths = [...messages.matchAll(/reports\/experts\/[a-zA-Z0-9_.-]+\/(?:[a-z-]+\.md|report\.html)/g)].map(match => match[0])
    const unique = [...new Set(paths)]
    const hasResult = current.some(message => message.role === 'tool')
    const synthesis = messages.includes('综合并交叉质证；')
    const targets = synthesis ? unique.filter(path => /report\.(md|html)$/.test(path)) : unique.slice(-1)
    if (calls < targets.length) {
      const file = targets[calls]!
      return toolCallResponse('write-' + ++serial, 'write', { file_path: file,
        content: file.endsWith('.html') ? '<!doctype html><html lang="zh"><meta charset="utf-8"><title>研究报告</title><body><h1>研究报告</h1><p>测试材料。缺少实时数据；置信度低。</p></body></html>' : '# 研究报告\n\n来源：用户测试材料。日期：2026-10-15。缺少实时金融数据，置信度低。\n' })
    }
    return textResponse(hasResult ? '报告已写入；数据缺口已注明。' : '材料缺失。')
  }))
  if (options.hang) {
    const stream = adapter.stream.bind(adapter)
    adapter.stream = async function* (request) {
      if (JSON.stringify(request.messages).includes('阶段任务：研究前置定级（Preflight）')) { yield* stream(request); return }
      adapter.requests.push(request)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise<void>((_, reject) => {
        if (request.signal?.aborted) { reject(new Error('aborted')); return }
        request.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
  }
  if (options.hangLead) {
    const stream = adapter.stream.bind(adapter)
    adapter.stream = async function* (request) {
      if (!JSON.stringify(request.messages).includes('团队研究状态：')) { yield* stream(request); return }
      adapter.requests.push(request)
      await new Promise<void>((_, reject) => {
        if (request.signal?.aborted) { reject(request.signal.reason); return }
        request.signal?.addEventListener('abort', () => reject(request.signal?.reason), { once: true })
      })
    }
  }
  const infra = { async apply(inner: Context) {
    const ctx = inner.root
    await ctx.plugin(Typert); await ctx.plugin(RemoteAccess); await ctx.plugin(Gateway); await ctx.plugin(Storage)
    const backend = new JsonStorageBackend(join(root, 'storage'))
    ctx.effect(() => ctx.storage.backend.register('test', backend))
    const domains = new DomainFacility(ctx, { backend: 'test' })
    ctx.provide('storageDomain', domains)
    ctx.effect(() => async () => { await domains.closeAll(); await backend.close() })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(Query, { path: join(root, 'query.sqlite'), openAt: 'never' })
    await ctx.plugin(Workspaces)
    await ctx.plugin(DefaultModel, { provider: 'mock', model: 'mock' })
    await ctx.plugin(AttachmentLocal, { dshHome: root })
    await ctx.plugin(Credentials, { path: join(root, 'credentials.json') })
    await ctx.plugin(Connection)
    await ctx.plugin(Commands)
    await ctx.plugin(FileUploads)
    await ctx.plugin(SessionController, { nativeOpen: false })
    await ctx.plugin(AgentLoop, { agents: [] })
    await mountWorkflowRuntime(ctx, { cwd, mode: 'danger-full-access', runtimeConfig: { graceMs: 50 } })
    await ctx.plugin(Subagents)
    await ctx.plugin(Spawn, { providerName: 'spawn' })
    await ctx.plugin(Workflow, { maxConcurrentAgents: 4 })
    if (options.mcp) {
      let rows: Mcp.McpRecord[] = [{ revision: 1, definition: { id: 'local', label: 'Local fixture', origin: 'custom', enabled: true, transport: 'stdio', command: process.execPath, args: [fileURLToPath(new URL('../../../../deepseek-harness/packages/mcp/mcp-client/tests/fixtures/toolbox-server.mjs', import.meta.url))], credentials: [] } }]
      let revision = 1
      ctx.provide('settings', { describe: () => [{ ns: 'experts-mcp', revision }], mutate: async (_ns, operations) => {
        revision++
        for (const operation of operations) if (operation.path.at(-1) === 'servers') rows = structuredClone(operation.value)
      } } as never)
      await ctx.plugin({ inject: Mcp.inject, apply(inner: Context) {
        Mcp.apply(inner, { settingsEntry: 'experts-mcp', settingsPath: [], servers: { get: () => rows } as never, removedBundled: { get: () => [] } as never, configRevision: { get: () => revision } as never, connectTimeoutMs: 60000 })
      } })
    } else {
      ctx.provide('toolboxMcp', { inventory: async () => ({ revision: 0, complete: true, items: [] }) } as never)
      ctx.provide('toolboxMcpRuntime', { openTask: async () => { throw new Error('experts/mcp-runtime-unavailable') } } as never)
    }
    if (options.skill) {
      const dir = join(root, 'profile')
      const folder = join(dir, 'skills/test-skill')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'SKILL.md'), '---\nname: test-skill\ndescription: 核验测试材料\n---\n固定技能核验_SKILL。必须说明来源和数据缺口。\n')
      ctx.provide('profileContext', { dir } as never)
      if (!ctx.get('settings')) ctx.provide('settings', { describe: () => [], mutate: async () => {} } as never)
      await ctx.plugin(SkillRegistry)
      await ctx.plugin(Skills, { bundledRoot: fileURLToPath(new URL('../../tpcowork-toolbox/resources/skills/', import.meta.url)), userRoot: join(root, 'personal-skills') })
    } else {
      ctx.provide('toolboxSkills', { inventory: async () => ({ revision: 0, complete: true, items: [] }) } as never)
    }
    await ctx.plugin(FileTools)
    await ctx.plugin(Todo, { allowParallelInProgress: true })
    await ctx.plugin(Present, { maxFiles: 8 })
    ctx.llm.registerAdapter(['mock'], adapter)
  } }
  const config = join(root, 'cordis.yml')
  await writeFile(config, '- name: cordis:infra\n- name: cordis:experts\n- name: cordis:teams\n')
  const ctx = await boot('test', config, [], ctx => { Object.assign(ctx.loader.builtins, { infra, experts: Experts, teams: Teams }) })
  onTestFinished(async () => { await ctx.fiber.dispose(); if (!options.root) await rm(root, { recursive: true, force: true }) })
  const sessionId = SessionId('team-session')
  const existing = await ctx.sessionController.resolveAgent(sessionId)
  let agent = 'error' in existing ? undefined : existing.agent
  if (!agent) {
    await ctx.sessionController.create({ sessionId, cwd })
    agent = ctx.agents.get(sessionId)!
  }
  const submit = async (teamId: string, extra: Partial<SessionPromptRequest> = {}) => {
    const inventory = await ctx.toolboxTasks.selection({ sessionId: agent.id })
    const team = inventory.teams.items.find(team => team.id === teamId)!
    return ctx.toolboxTasks.submit({ message: { sessionId: agent.id, requestId: 'request-1' as never, mode: 'queue', content: [{ type: 'text', text: '研究用户提供的测试公司材料，明确数据缺口。' }], clientTimeZone: 'Asia/Shanghai', ...extra },
      selection: { expectedRevision: inventory.revision, team: { id: team.id, version: team.version, workflowId: team.workflowId }, skillIds: options.skill ? inventory.skills.items.map(item => item.id) : [], mcpIds: options.mcp ? ['local'] : [] } }, new AbortController().signal)
  }
  const wait = async () => { await agent.whenIdle(); await ctx.experts.reconcile(agent); return ctx.experts.snapshot({ sessionId: agent.id }) }
  return { ctx, agent, cwd, root, adapter, submit, wait }
}
