/** Team execution lives here; Session records are its only durable state. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-tool-present/types'
import type {} from '@deepseek-ai/dsh-tool-todo'
import type {} from '@deepseek-ai/dsh-tool-workflow/types'
import type {} from '@deepseek-ai/dsh-subagent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, pluginRecordOf, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkflowRun } from '@deepseek-ai/dsh-workflow'
import type {} from '@deepseek-ai/dsh-workflow'
import type { ExpertsApi, TaskContext, TeamRunEvent } from '../../tpcowork-toolbox/src/contracts/index.ts'
import type { TaskMcpLease } from '../../tpcowork-toolbox/src/host/mcp/index.ts'
import { taskStatus } from '../../tpcowork-toolbox/src/task-context.ts'
import { contextRecord, selectionRecord, admissionSchema, runRecord, runSchema, type RunState } from './schema.ts'
import {
  loadTeams, memberOutputFile, PREFLIGHT_SCHEMA, REVIEW_SCHEMA, SYNTHESIS_SCHEMA,
  type TeamDefinition, type TeamRuntimeFacts, workflowScript,
} from './teams.ts'
import { hostContribution } from './remote.ts'
import { registerExpertsProjection } from '../../tpcowork-workbench/experts/projection.ts'
import {
  beginTeamPlan, deliveryTask, memberId, memberName, nameTeamSession,
  phaseName, restoreTeamPresentation, todoLabelForMember, updateTeamTask,
} from './native-presentation.ts'
import { emitDiagnosticLog } from '../../tpcowork-diagnostics/src/logger.ts'
import { renderInvestmentReportHtml } from './report-html.ts'
import { filterTeamTools, shouldMountChildMcp, stepBudgetNotice } from './tool-policy.ts'

const execFileAsync = promisify(execFile)

interface StructureCheckResult {
  passed: boolean
  errors: string[]
  warnings: string[]
  stats: Record<string, unknown>
}

async function runDeterministicStructureCheck(
  ctx: Context,
  scriptsDir: string,
  reportPath: string,
  signal: AbortSignal,
  meta: { sessionId: string; runId: string },
): Promise<StructureCheckResult | undefined> {
  const scriptPath = join(scriptsDir, 'report_audit.py')
  const candidates = [process.env.DSH_TPCOWORK_PYTHON, 'python3', 'python'].filter((v): v is string => Boolean(v && v.trim()))
  const startedAt = Date.now()
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, [scriptPath, 'check-structure', '--report', reportPath, '--output-json'], {
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        signal,
      })
      const parsed = JSON.parse(stdout) as StructureCheckResult
      if (typeof parsed.passed === 'boolean' && Array.isArray(parsed.errors)) return parsed
      emitDiagnosticLog(ctx, {
        level: 'warn', module: 'experts', event: 'experts.structure_check.invalid_output',
        msg: 'Deterministic structure check returned unexpected JSON payload.',
        sessionId: meta.sessionId, durationMs: Date.now() - startedAt,
        data: { runId: meta.runId, bin, reportPath },
      })
    } catch (error) {
      const err = error as { code?: unknown; stdout?: string; stderr?: string; name?: string }
      if (signal.aborted || err.name === 'AbortError') throw error
      if (err.code === 1 && typeof err.stdout === 'string' && err.stdout.trim()) {
        try {
          const parsed = JSON.parse(err.stdout) as StructureCheckResult
          if (typeof parsed.passed === 'boolean' && Array.isArray(parsed.errors)) {
            emitDiagnosticLog(ctx, {
              level: 'warn', module: 'experts', event: 'experts.structure_check.failed',
              msg: 'Deterministic structure check reported report structure or arithmetic issues.',
              sessionId: meta.sessionId, durationMs: Date.now() - startedAt,
              data: {
                runId: meta.runId, bin, reportPath, exitCode: 1,
                errorCount: parsed.errors.length, warningCount: parsed.warnings?.length ?? 0,
                errors: parsed.errors.slice(0, 10),
                ...(err.stderr ? { stderrSummary: err.stderr.trim().slice(0, 400) } : {}),
              },
            })
            return parsed
          }
        } catch (parseError) {
          emitDiagnosticLog(ctx, {
            level: 'warn', module: 'experts', event: 'experts.structure_check.parse_failed',
            msg: 'Deterministic structure check exited with code 1 and malformed JSON stdout.',
            sessionId: meta.sessionId, durationMs: Date.now() - startedAt,
            data: { runId: meta.runId, bin, reportPath, exitCode: 1, ...(err.stderr ? { stderrSummary: err.stderr.trim().slice(0, 400) } : {}) },
            error: parseError,
          })
        }
      }
      if (err.code === 'ENOENT') continue
      emitDiagnosticLog(ctx, {
        level: 'warn', module: 'experts', event: 'experts.structure_check.error',
        msg: 'Deterministic structure check process failed.',
        sessionId: meta.sessionId, durationMs: Date.now() - startedAt,
        data: {
          runId: meta.runId, bin, reportPath,
          ...(err.code !== undefined ? { exitCode: err.code } : {}),
          ...(err.stderr ? { stderrSummary: err.stderr.trim().slice(0, 400) } : {}),
        },
        error,
      })
      return undefined
    }
  }
  emitDiagnosticLog(ctx, {
    level: 'warn', module: 'experts', event: 'experts.structure_check.no_python',
    msg: 'Deterministic structure check skipped because no Python executable was found.',
    sessionId: meta.sessionId, durationMs: Date.now() - startedAt,
    data: { runId: meta.runId, reportPath, candidates },
  })
  return undefined
}

function formatStructureCheckMarkdown(check: StructureCheckResult): string {
  const lines = [
    '',
    '---',
    '',
    '## Host 确定性结构与算术校验（`report_audit.py check-structure`）',
    '',
    `- **结论**：${check.passed ? '✅ PASS（全部硬性结构与算术检查通过）' : `⚠️ 发现 ${check.errors.length} 项结构/算术关注项`}`,
  ]
  for (const err of check.errors) lines.push(`- ❌ ${err}`)
  for (const warn of check.warnings) lines.push(`- ⚠️ ${warn}`)
  lines.push('')
  return lines.join('\n')
}

declare module '@deepseek-ai/cordis' { interface Context { experts: ExpertsRuntime } }
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'tpcowork-experts': { kind: 'tpcowork-experts'; runId: string } }
}
export const name = 'tpcowork-experts'
export const inject = ['typert', 'agents', 'sessions', 'sessionController', 'sessionProjections', 'workflowEngine', 'subagents', 'fs', 'workingDirectory', 'tools']

export function readRun(events: readonly SessionEvent[], runId?: string): RunState | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const record = pluginRecordOf(events[index]!)
    if (record?.type !== runRecord) continue
    const state = runSchema.parse(record.data)
    if (!runId || state.runId === runId) return state
  }
  return undefined
}
export function readContext(events: readonly SessionEvent[]): TaskContext | null {
  const records = events.map(pluginRecordOf).filter(record => record?.type === contextRecord)
  if (records.length > 1) throw new Error('experts/duplicate-context')
  const legacy = records.length ? admissionSchema.parse(records[0]!.data).context : null
  if (legacy?.team) return legacy
  for (let index = events.length - 1; index >= 0; index--) {
    const record = pluginRecordOf(events[index]!)
    if (record?.type !== selectionRecord) continue
    const { context } = admissionSchema.parse(record.data)
    if (context.team) return context
  }
  return legacy
}

/** Read the latest admitted capability snapshot, or the exact native request's snapshot. */
export function readSelection(events: readonly SessionEvent[], requestId?: string): TaskContext | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const record = pluginRecordOf(events[index]!)
    if (record?.type !== selectionRecord && record?.type !== contextRecord) continue
    const admission = admissionSchema.parse(record.data)
    if (requestId === undefined || admission.requestId === requestId) return admission.context
  }
  return null
}

function resolveDateInTimeZone(timeZone: string): { currentDate: string; compactDate: string; timeZone: string } {
  let zone = timeZone
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
    const year = parts.find(part => part.type === 'year')?.value
    const month = parts.find(part => part.type === 'month')?.value
    const day = parts.find(part => part.type === 'day')?.value
    if (year && month && day) return { currentDate: `${year}-${month}-${day}`, compactDate: `${year}${month}${day}`, timeZone: zone }
  } catch {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  }
  const now = new Date()
  const year = String(now.getFullYear())
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return { currentDate: `${year}-${month}-${day}`, compactDate: `${year}${month}${day}`, timeZone: zone }
}

function sessionTimeZone(parent: Agent): string {
  const events = parent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'user/message' && event.data.source.kind === 'user' && 'clientTimeZone' in event.data.source && typeof event.data.source.clientTimeZone === 'string' && event.data.source.clientTimeZone.trim()) {
      return event.data.source.clientTimeZone
    }
    if (event.type === 'agent/inbox/spliced' && event.data.inserted) {
      for (const message of [...event.data.inserted].reverse()) {
        if (message.source.kind === 'user' && 'clientTimeZone' in message.source && typeof message.source.clientTimeZone === 'string' && message.source.clientTimeZone.trim()) {
          return message.source.clientTimeZone
        }
      }
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
}

/** Accept only a single-level relative Markdown file directly inside the run directory. */
function safeRunMarkdownPath(directory: string, candidate: unknown): string {
  if (typeof candidate !== 'string') return `${directory}/report.md`
  const prefix = `${directory}/`
  if (!candidate.startsWith(prefix)) return `${directory}/report.md`
  const filename = candidate.slice(prefix.length)
  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || !filename.endsWith('.md')) {
    return `${directory}/report.md`
  }
  return candidate
}

class ResearchFailure extends Error {
  constructor(readonly code: string) { super('experts/' + code) }
}
interface LiveRun {
  parent: Agent
  selection?: ModelSelection
  state: RunState
  abort: AbortController
  workflow?: WorkflowRun
  done: Promise<void>
  startedAt: number
  phaseStartedAt?: number | undefined
  currentPhase?: string | undefined
  children: Map<string, { memberId: string; seq: number; startedAt: number; lastEventId?: string }>
}

const MAX_OUTPUT_NUDGES = 2

/** Extract the stage's declared target Markdown path from the initial step-1 child prompt. */
function extractExpectedOutputRelPath(phase: string | undefined, messages: readonly UserMessage[]): string | undefined {
  const text = messages
    .flatMap(msg => msg.content.filter(part => part.type === 'text').map(part => part.text))
    .join('\n')
  if (phase === 'synthesis') {
    return /【目标单一真源 Markdown 文件路径】\s*\n(reports\/experts\/[^\s\n\r]+)/.exec(text)?.[1]
  }
  if (phase === 'review') {
    return /【审阅报告写入路径】(reports\/experts\/[^\s\n\r]+)/.exec(text)?.[1]
  }
  if (phase === 'analysis') {
    return /中文分析报告写入：(reports\/experts\/[^\s\n\r]+)/.exec(text)?.[1]
  }
  return undefined
}

/** Synchronous non-empty file check used inside tools.guard() before permitting structured_output. */
function hasNonEmptyFileSync(absPath: string): boolean {
  try {
    const info = statSync(absPath)
    if (!info.isFile() || info.size === 0) return false
    return readFileSync(absPath, 'utf8').trim().length > 0
  } catch {
    return false
  }
}

interface ChildMeta {
  live: LiveRun
  team: TeamDefinition
  phase: string | undefined
  deniedTools: Set<string>
  expectedOutputRelPath: string | undefined
  expectedOutputAbsPath: string | undefined
  requiresStructuredOutput: boolean
  structuredOutputRecorded: boolean
  outputNudgeCount: number
}

export class ExpertsRuntime extends TypertRemoteService implements ExpertsApi {
  readonly active = new Map<string, LiveRun>()
  private readonly observers = new Set<(event: TeamRunEvent) => void>()
  private readonly childLeases = new Map<Agent, TaskMcpLease>()
  private readonly childRuns = new Map<string, LiveRun>()
  private readonly childMeta = new Map<string, ChildMeta>()
  private closed = false
  constructor(ctx: Context, readonly teams: TeamDefinition[]) {
    super(ctx, 'experts')
    ctx.on('workflow/phase', (info, phase) => {
      const live = this.byWorkflow(info.id)
      if (!live) return
      const now = Date.now()
      const previous = live.state.events.findLast(event => event.type === 'phase_started')?.phaseId
      if (previous) {
        const start = live.state.events.findLastIndex(event => event.type === 'phase_started')
        const failed = live.state.events.slice(start).some(event => event.type === 'member_finished' && event.status !== 'succeeded')
        const phaseStatus = failed ? 'partial' : 'succeeded'
        this.event(live, { type: 'phase_finished', phaseId: previous, status: phaseStatus })
        emitDiagnosticLog(this.ctx, {
          level: failed ? 'warn' : 'info', module: 'experts', event: 'experts.phase.finished',
          msg: `Expert team phase '${previous}' finished with status '${phaseStatus}'.`,
          sessionId: live.parent.id,
          ...(live.phaseStartedAt !== undefined ? { durationMs: now - live.phaseStartedAt } : {}),
          data: { runId: live.state.runId, teamId: live.state.context.team?.id, phaseId: previous, status: phaseStatus },
        })
      }
      live.currentPhase = phase
      live.phaseStartedAt = now
      this.event(live, { type: 'phase_started', phaseId: phase })
      emitDiagnosticLog(this.ctx, {
        level: 'info', module: 'experts', event: 'experts.phase.started',
        msg: `Expert team phase '${phase}' started.`,
        sessionId: live.parent.id,
        data: { runId: live.state.runId, teamId: live.state.context.team?.id, phaseId: phase },
      })
    })
    ctx.on('workflow/agent-start', (info, member) => {
      const live = this.byWorkflow(info.id)
      if (!live) return
      const team = this.teamOf(live)
      const id = memberId(team, member.label)
      live.children.set(member.childId, { memberId: id, seq: member.seq, startedAt: Date.now() })
      this.childRuns.set(member.childId, live)
      live.parent.session.append('tool-workflow/agent-start', { runId: info.id, seq: member.seq,
        label: memberName(team, id), childId: member.childId, ...(member.phase ? { phase: phaseName(member.phase) } : {}) })
      updateTeamTask(live.parent.session, todoLabelForMember(team, id), 'in_progress')
      this.event(live, { type: 'member_started', memberId: id, ...(member.phase ? { phaseId: member.phase } : {}), sessionEventId: `${member.childId}:0` })
      emitDiagnosticLog(this.ctx, {
        level: 'info', module: 'experts', event: 'experts.member.started',
        msg: `Dispatched expert subagent '${id}'.`,
        sessionId: live.parent.id,
        data: { runId: live.state.runId, teamId: team.id, memberId: id, childId: member.childId, ...(member.phase ? { phaseId: member.phase } : {}) },
      })
    })
    ctx.on('workflow/agent-end', (info, member) => {
      const live = this.byWorkflow(info.id)
      if (!live) return
      const team = this.teamOf(live)
      const id = memberId(team, member.label)
      const child = live.children.get(member.childId)
      const durationMs = child ? Date.now() - child.startedAt : undefined
      live.parent.session.append('tool-workflow/agent-end', { runId: info.id, seq: member.seq, outcome: member.outcome })
      updateTeamTask(live.parent.session, todoLabelForMember(team, id), member.outcome === 'completed' ? 'completed' : 'pending')
      const memberStatus = member.outcome === 'completed' ? 'succeeded' : member.outcome === 'cancelled' ? 'cancelled' : 'failed'
      this.event(live, { type: 'member_finished', memberId: id,
        status: memberStatus,
        sessionEventId: child?.lastEventId ?? `${member.childId}:0` })
      emitDiagnosticLog(this.ctx, {
        level: memberStatus === 'succeeded' ? 'info' : 'warn', module: 'experts', event: 'experts.member.finished',
        msg: `Expert subagent '${id}' finished with outcome '${member.outcome}'.`,
        sessionId: live.parent.id,
        ...(durationMs !== undefined ? { durationMs } : {}),
        data: { runId: live.state.runId, teamId: team.id, memberId: id, childId: member.childId, outcome: member.outcome, status: memberStatus },
      })
    })
    ctx.on('tools/result', (exec, result) => {
      if (!exec.agent) return
      const meta = this.childMeta.get(exec.agent.id)
      if (meta && exec.name === 'structured_output' && !result.isError) {
        meta.structuredOutputRecorded = true
      }
      const live = this.childRuns.get(exec.agent.id)
      const member = live?.children.get(exec.agent.id)
      // Every Session's tool results arrive here; only team members' logs are worth scanning.
      if (!live || !member) return
      const call = exec.agent.session.snapshotEvents().findLast(event => event.type === 'tool/call' && event.data.callId === exec.callId)
      if (call) this.event(live, { type: 'member_progress', memberId: member.memberId, sessionEventId: `${exec.agent.id}:${call.seq}` })
    })
    // Awaited publication hook: configure child model, tool restrictions, and stage-scoped MCPs.
    ctx.on('agent/created', async ({ agent }) => {
      const parentId = agent.session.header.parentSession
      const live = parentId ? [...this.active.values()].find(run => run.parent.id === parentId) : undefined
      if (!live || agent.session.header.origin !== 'subagent') { this.recover(agent); return }
      const team = this.teamOf(live)
      const phase = live.currentPhase
      const meta: ChildMeta = {
        live,
        team,
        phase,
        deniedTools: new Set(),
        expectedOutputRelPath: undefined,
        expectedOutputAbsPath: undefined,
        requiresStructuredOutput: false,
        structuredOutputRecorded: false,
        outputNudgeCount: 0,
      }
      this.childMeta.set(agent.id, meta)
      // The parent step's model is captured before the workflow starts.
      if (live.selection) agent.ctx.effect(() => installModelSelection(agent.ctx, { current: live.selection, assembled: undefined }))
      // Child subagent todos are invisible in parent UI; deny todo_write on all team children.
      if (agent.ctx.tools.get('todo_write', agent)) {
        agent.ctx.effect(() => agent.ctx.tools.restrict({ deny: ['todo_write'] }))
      }
      // Guard filtered-out MCP tools and block structured_output until the stage's required file is on disk.
      if (team.mode === 'structured-research') {
        agent.ctx.effect(() => agent.ctx.tools.guard(exec => {
          if (meta.deniedTools.has(exec.name)) {
            return `Tool "${exec.name}" is filtered out for this research stage; use the active tools listed in this session.`
          }
          if (exec.name === 'structured_output' && meta.expectedOutputRelPath && meta.expectedOutputAbsPath) {
            if (!hasNonEmptyFileSync(meta.expectedOutputAbsPath)) {
              return `目标文件「${meta.expectedOutputRelPath}」尚未写入磁盘或内容为空，必须先调用 write 写入完整报告后再调用 structured_output。`
            }
          }
          return undefined
        }))
      }
      if (!live.state.context.mcp.length || !shouldMountChildMcp(team.mode, phase)) return
      const runtime = ctx.get('toolboxMcpRuntime')
      if (!runtime) throw new Error('experts/mcp-runtime-unavailable')
      const lease = await runtime.openTask({ ...live.state.context, sessionId: agent.id }, agent.ctx, live.abort.signal)
      this.childLeases.set(agent, lease)
      lease.signal.addEventListener('abort', () => {
        if (this.childLeases.get(agent) !== lease || live.abort.signal.aborted || agent.status === 'idle') return
        this.revoke(live.parent)
        agent.cancel({ kind: 'hook', reason: 'experts/mcp_revoked' })
      }, { once: true })
    })
    ctx.on('system-prompt/assemble', async (_assembly, request, next) => {
      const result = await next()
      const agent = request.agent
      if (!agent) return result
      const meta = this.childMeta.get(agent.id)
      if (!meta || meta.team.mode !== 'structured-research') return result
      const allowMcp = shouldMountChildMcp(meta.team.mode, meta.phase)
      const { kept, deniedNames } = filterTeamTools(result.tools, { allowMcp })
      meta.deniedTools = deniedNames
      if (kept.length === result.tools.length) return result
      return { ...result, tools: kept }
    })
    ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
      const lease = this.childLeases.get(agent)
      if (lease?.signal.aborted) {
        const live = [...this.active.values()].find(run => run.parent.id === agent.session.header.parentSession)
        if (live) this.revoke(live.parent)
        throw new ResearchFailure('mcp_revoked')
      }
      const decision = await next()
      const meta = this.childMeta.get(agent.id)
      if (decision.kind === 'enter' && meta?.team.mode === 'structured-research') {
        if (step === 1) {
          meta.requiresStructuredOutput = agent.ctx.tools.get('structured_output', agent) !== undefined
          if (meta.expectedOutputRelPath === undefined) {
            const rel = extractExpectedOutputRelPath(meta.phase, decision.messages)
            if (rel) {
              meta.expectedOutputRelPath = rel
              const fs = agent.ctx.get('fs')
              if (fs) {
                try {
                  const target = await fs.resolve(rel, { cwd: this.ctx.workingDirectory.get(agent.session), signal })
                  meta.expectedOutputAbsPath = fs.processPath(target)
                } catch { /* fallback to async fs check in agent/turn-stopping */ }
              }
            }
          }
        }
        const notice = stepBudgetNotice(meta.phase, step)
        if (notice) {
          return {
            ...decision,
            messages: [
              ...decision.messages,
              createUserMessage({ content: [{ type: 'text', text: notice }], source: { kind: 'tpcowork-experts', runId: meta.live.state.runId } }),
            ],
          }
        }
      }
      return decision
    })
    // In-turn recovery guard: if a structured-research child emits plain narration text (stop with 0 tool calls)
    // before writing its required Markdown artifact or submitting structured_output, steer it on the same warm turn.
    ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
      if (signal.aborted) return
      const meta = this.childMeta.get(agent.id)
      if (!meta || meta.team.mode !== 'structured-research') return
      if (meta.outputNudgeCount >= MAX_OUTPUT_NUDGES) return
      const lastMessage = agent.session.snapshotEvents().findLast(event =>
        event.type === 'assistant/message' && event.data.turn === turn)
      if (lastMessage?.type !== 'assistant/message') return
      const finish = lastMessage.data.stream?.at(-1)
      // Token limits, tool-directed stops (e.g. structured_output), and aborts must not trigger extra work.
      if (finish?.type !== 'chunk' || finish.chunk.type !== 'finish'
        || finish.chunk.reason.kind !== 'stop') return
      const expectedRel = meta.expectedOutputRelPath
      let fileMissing = false
      if (expectedRel) {
        try {
          fileMissing = !(await this.file(agent, expectedRel, signal))
        } catch {
          if (signal.aborted) return
          fileMissing = true
        }
        if (signal.aborted) return
      }
      const schemaMissing = meta.requiresStructuredOutput && !meta.structuredOutputRecorded
      if (!fileMissing && !schemaMissing) return
      meta.outputNudgeCount++
      const text = fileMissing
        ? (meta.phase === 'synthesis'
          ? `【强制落盘提醒（第 ${meta.outputNudgeCount}/${MAX_OUTPUT_NUDGES} 次）】目标单一真源主报告「${expectedRel}」尚未写入磁盘！严禁仅输出过程说明或纯文字（无工具调用会立刻终止本阶段并导致整次研究失败）。请立即在本步直接调用 write 工具将完整的 8 章节 Markdown 报告写入「${expectedRel}」；写盘完成后再调用 structured_output（reportWritten: true）结束本阶段。`
          : meta.phase === 'review'
            ? `【强制落盘提醒（第 ${meta.outputNudgeCount}/${MAX_OUTPUT_NUDGES} 次）】审阅报告「${expectedRel}」尚未写入磁盘！请立即在本步调用 write 工具写入精炼的独立审阅报告「${expectedRel}」，随后调用 structured_output 提交审阅结论。`
            : `【强制落盘提醒（第 ${meta.outputNudgeCount}/${MAX_OUTPUT_NUDGES} 次）】本角色目标分析报告「${expectedRel}」尚未写入磁盘！请不要仅输出过程文字，立即在本步调用 write 工具将完整中文分析报告写入「${expectedRel}」，写盘后再返回简明摘要。`)
        : `【强制提交提醒（第 ${meta.outputNudgeCount}/${MAX_OUTPUT_NUDGES} 次）】本阶段必须调用 structured_output 工具提交结构化结果后才能结束（仅输出纯文本会被判定为阶段失败）。${expectedRel ? `目标文件「${expectedRel}」已落盘，` : ''}请立即在本步直接调用 structured_output 工具完成收尾。`
      agent.steer(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'tpcowork-experts', runId: meta.live.state.runId },
      }))
    })
    ctx.on('agent/disposed', async ({ agent }) => {
      const live = this.childRuns.get(agent.id)
      const member = live?.children.get(agent.id)
      if (member) {
        const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
        if (end) member.lastEventId = `${agent.id}:${end.seq}`
      }
      this.childMeta.delete(agent.id)
      const lease = this.childLeases.get(agent)
      this.childLeases.delete(agent)
      await lease?.close()
      const owned = [...this.active.values()].find(run => run.parent === agent)
      if (owned) { owned.abort.abort(); await owned.done }
    })
  }
  private byWorkflow(id: string): LiveRun | undefined { return [...this.active.values()].find(run => run.workflow?.id === id) }
  private teamOf(live: LiveRun): TeamDefinition { return this.teams.find(team => team.id === live.state.context.team?.id)! }
  private save(live: LiveRun): void { appendPluginRecord(live.parent.session, runRecord, live.state) }
  private event(live: LiveRun, value: Omit<TeamRunEvent, 'runId' | 'taskId' | 'sequence' | 'at'>): void {
    const event = { taskId: live.state.context.taskId, runId: live.state.runId, sequence: live.state.events.length + 1, at: Date.now(), ...value }
    live.state.events.push(event)
    // Each record holds the whole run, so per-tool progress waits for the next save (at the latest
    // the member's own member_finished); live watchers still receive it at once.
    if (value.type !== 'member_progress') this.save(live)
    for (const observer of this.observers) observer(event)
  }
  private recover(agent: Agent): void {
    const state = readRun(agent.session.snapshotEvents())
    const team = state && this.teams.find(team => team.id === state.context.team?.id)
    if (state && team) restoreTeamPresentation(agent.session, team, state)
    if (!state || this.active.has(state.runId) || !['running', 'awaiting_delivery', 'awaiting_plan'].includes(taskStatus(state.settlement))) return
    state.settlement.execution = 'interrupted'
    state.code = 'process_interrupted'
    this.clearActivePlan(agent, state)
    const live: LiveRun = { parent: agent, state, abort: new AbortController(), done: Promise.resolve(), startedAt: Date.now(), children: new Map() }
    this.event(live, { type: 'settled', status: 'interrupted' })
  }
  private async collectRuntimeFacts(parent: Agent, context: TaskContext, team: TeamDefinition): Promise<TeamRuntimeFacts> {
    const { currentDate, compactDate, timeZone } = resolveDateInTimeZone(sessionTimeZone(parent))
    const mcpLabels = new Map<string, string>()
    try {
      const inventory = await this.ctx.get('toolboxMcp')?.inventory()
      for (const item of inventory?.items ?? []) mcpLabels.set(item.id, item.label)
    } catch { /* Optional management catalog may not be mounted in minimal tests. */ }
    const selectedMcp = context.mcp.map(item => ({ id: item.id, label: mcpLabels.get(item.id) ?? item.id }))
    const hasTool = (toolName: string) => parent.ctx.tools.get(toolName, parent) !== undefined
    return {
      currentDate,
      compactDate,
      timeZone,
      selectedMcp,
      capabilities: {
        webSearch: hasTool('web_search'),
        webFetch: hasTool('web_fetch'),
        browser: hasTool('browser_navigate'),
        shell: hasTool('bash') || hasTool('pwsh'),
      },
      scriptsDir: team.scriptsDir,
    }
  }
  /** Host-owned pre-step operation; its promise includes workflow and child cleanup. */
  async execute(parent: Agent, context: TaskContext, prompt: string, signal: AbortSignal): Promise<RunState> {
    if (this.closed || !context.team || context.sessionId !== parent.id || JSON.stringify(readContext(parent.session.snapshotEvents())) !== JSON.stringify(context)) throw new Error('experts/context-mismatch')
    if ([...this.active.values()].some(run => run.parent === parent)) throw new Error('experts/already-running')
    const team = this.teams.find(team => team.id === context.team?.id && team.version === context.team.version && team.workflowId === context.team.workflowId)
    if (!team) throw new Error('experts/team-unavailable')
    const runId = `${Buffer.from(parent.id).toString('base64url')}.${randomUUID()}`
    const state: RunState = { version: 1, runId, context: structuredClone(context), startSeq: parent.session.snapshotEvents().length,
      directory: `reports/experts/${runId}`, researchDone: false, settlement: { execution: 'running', delivery: 'pending', plan: 'open' }, events: [], artifacts: [] }
    const selection = this.ctx.sessionController.modelSelectionForStep(parent)
    const live: LiveRun = { parent, state, selection, abort: new AbortController(), done: Promise.resolve(), startedAt: Date.now(), children: new Map() }
    this.active.set(runId, live)
    nameTeamSession(parent.session, team, '')
    beginTeamPlan(parent.session, team)
    this.event(live, { type: 'started', status: 'running' })
    emitDiagnosticLog(this.ctx, {
      level: 'info', module: 'experts', event: 'experts.run.started',
      msg: `Expert team '${team.id}' run started.`,
      sessionId: parent.id,
      data: { runId, taskId: context.taskId, teamId: team.id, teamVersion: team.version, mode: team.mode, mcpCount: context.mcp.length, skillCount: context.skills.length },
    })
    const cancel = () => live.abort.abort()
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    live.done = this.drive(live, team, prompt).finally(async () => {
      signal.removeEventListener('abort', cancel)
      this.active.delete(runId)
      for (const id of live.children.keys()) { this.childRuns.delete(id); this.childMeta.delete(id) }
      await this.ctx.sessions.flush(parent.session)
    })
    await live.done
    return structuredClone(state)
  }
  private async drive(live: LiveRun, team: TeamDefinition, prompt: string): Promise<void> {
    const { state, parent } = live
    try {
      live.abort.signal.throwIfAborted()
      const runtime = await this.collectRuntimeFacts(parent, state.context, team)
      const isStructured = team.mode === 'structured-research'
      const maxRevisions = isStructured ? (team.review?.maxRevisions ?? 0) : 0
      const maxTotalAgents = (isStructured && team.preflight ? 1 : 0) + team.members.length + (isStructured ? 3 : 2) + (maxRevisions * 2)
      const phaseList = [...(isStructured && team.preflight ? ['preflight'] : []), ...team.phases, 'synthesis', 'review']
      const workflow = this.ctx.workflowEngine.start({ parent, signal: live.abort.signal,
        subagentProvider: 'spawn', maxTotalAgents,
        meta: { name: team.name, description: team.name, phases: phaseList.map(title => ({ title })) },
        script: workflowScript(team),
        args: {
          ...team,
          prompt,
          directory: state.directory,
          policy: team.adapter,
          runtime,
          ...(isStructured ? { schemas: { preflight: PREFLIGHT_SCHEMA, synthesis: SYNTHESIS_SCHEMA, review: REVIEW_SCHEMA } } : {}),
        } })
      live.workflow = workflow
      parent.session.append('tool-workflow/run-start', { runId: workflow.id, name: team.name })
      state.workflowId = workflow.id
      this.save(live)
      const result = await workflow.result
      await workflow.dispose()
      live.abort.signal.throwIfAborted()
      if (result.stopReason !== 'completed') throw new ResearchFailure('workflow_failed')
      const finished = state.events.filter(event => event.type === 'member_finished')
      const succeeded = new Set(finished.filter(event => event.status === 'succeeded').map(event => event.memberId))
      for (const member of team.members) {
        if (!succeeded.has(member.id)) continue
        const preferred = `${state.directory}/${memberOutputFile(member)}`
        const fallback = `${state.directory}/${member.id}.md`
        const file = await this.file(parent, preferred, live.abort.signal)
          ?? (preferred !== fallback ? await this.file(parent, fallback, live.abort.signal) : undefined)
        if (!file) {
          updateTeamTask(parent.session, member.name, 'pending')
          const child = [...live.children.values()].find(child => child.memberId === member.id)
          if (child) parent.session.append('tool-workflow/agent-end', { runId: workflow.id, seq: child.seq, outcome: 'failed' })
          this.event(live, { type: 'member_finished', memberId: member.id, status: 'failed' })
          continue
        }
        const artifact = { id: `${state.runId}/${member.id}`, path: file, kind: 'member' as const }
        state.artifacts.push(artifact)
        this.event(live, { type: 'artifact', memberId: member.id, artifactId: artifact.id })
      }
      if (!state.artifacts.length) throw new ResearchFailure('no_verified_research')

      const outcome = result.value && typeof result.value === 'object' ? result.value as Record<string, unknown> : undefined
      const mdRelPath = isStructured ? safeRunMarkdownPath(state.directory, outcome?.reportMdPath) : `${state.directory}/report.md`
      const htmlRelPath = isStructured ? mdRelPath.replace(/\.md$/i, '.html') : `${state.directory}/report.html`

      const mdVerified = await this.readVerifiedFile(parent, mdRelPath, live.abort.signal)
      if (!mdVerified || !succeeded.has('lead-synthesis')) {
        updateTeamTask(parent.session, todoLabelForMember(team, 'lead-synthesis'), 'pending')
        throw new ResearchFailure('report_missing')
      }

      const reviewSucceeded = succeeded.has('lead-review') || succeeded.has('lead-rereview')
      if (!reviewSucceeded || !await this.file(parent, `${state.directory}/review.md`, live.abort.signal)) {
        throw new ResearchFailure('no_verified_research')
      }

      if (team.htmlRenderer === 'deterministic-investment') {
        const reviewObj = outcome?.review && typeof outcome.review === 'object' ? outcome.review as Record<string, unknown> : undefined
        const verdict = typeof reviewObj?.verdict === 'string' ? reviewObj.verdict : undefined
        const structureCheck = await runDeterministicStructureCheck(this.ctx, team.scriptsDir, mdVerified.path, live.abort.signal, { sessionId: parent.id, runId: state.runId })
        if (structureCheck) {
          const reviewRelPath = `${state.directory}/review.md`
          const existingReview = await this.readVerifiedFile(parent, reviewRelPath, live.abort.signal)
          if (existingReview && !existingReview.text.includes('Host 确定性结构与算术校验')) {
            await this.writeFile(parent, reviewRelPath, existingReview.text.trimEnd() + '\n' + formatStructureCheckMarkdown(structureCheck), live.abort.signal)
          }
        }
        const auditStatus = verdict === 'PASS' && (!structureCheck || structureCheck.passed)
          ? '已通过 15% 数据抽检与结构算术校验准出'
          : (verdict === 'FAIL' || (structureCheck && !structureCheck.passed))
            ? '已完成审阅与结构校验（存在关注项，详见 review.md）'
            : undefined
        const html = renderInvestmentReportHtml(mdVerified.text, {
          currentDate: runtime.currentDate,
          ...(auditStatus ? { auditStatus } : {}),
          onDiagnostic: diag => {
            emitDiagnosticLog(this.ctx, {
              level: diag.level, module: 'experts', event: diag.event, msg: diag.msg,
              sessionId: parent.id,
              data: { runId: state.runId, teamId: team.id, htmlRelPath, ...(diag.data ?? {}) },
              ...(diag.error !== undefined ? { error: diag.error } : {}),
            })
          },
        })
        await this.writeFile(parent, htmlRelPath, html, live.abort.signal)
      }

      const htmlPath = await this.file(parent, htmlRelPath, live.abort.signal)
      if (!htmlPath) throw new ResearchFailure('report_missing')
      state.artifacts.push({ id: `${state.runId}/markdown`, path: mdVerified.path, kind: 'markdown' })
      state.artifacts.push({ id: `${state.runId}/html`, path: htmlPath, kind: 'html' })

      const phase = state.events.findLast(event => event.type === 'phase_started')?.phaseId
      if (phase) this.event(live, { type: 'phase_finished', phaseId: phase, status: 'succeeded' })
      state.researchDone = true
      updateTeamTask(parent.session, deliveryTask, 'in_progress')
      state.settlement.execution = state.artifacts.filter(item => item.kind === 'member').length === team.members.length ? 'succeeded' : 'partial'
      this.save(live)
      emitDiagnosticLog(this.ctx, {
        level: state.settlement.execution === 'succeeded' ? 'info' : 'warn',
        module: 'experts', event: 'experts.run.completed',
        msg: `Expert team '${team.id}' finished with execution '${state.settlement.execution}'.`,
        sessionId: parent.id, durationMs: Date.now() - live.startedAt,
        data: { runId: state.runId, taskId: state.context.taskId, teamId: team.id, execution: state.settlement.execution, artifactCount: state.artifacts.length },
      })
    } catch (error) {
      state.settlement.execution = live.abort.signal.aborted && state.code !== 'mcp_revoked' ? 'cancelled' : 'failed'
      state.code ??= state.settlement.execution === 'cancelled' ? 'cancelled' : error instanceof ResearchFailure ? error.code : 'execution_failed'
      this.event(live, { type: 'settled', status: state.settlement.execution })
      emitDiagnosticLog(this.ctx, {
        level: state.settlement.execution === 'cancelled' ? 'warn' : 'error',
        module: 'experts', event: 'experts.run.failed',
        msg: `Expert team '${team.id}' run ${state.settlement.execution}: ${state.code}.`,
        sessionId: parent.id, durationMs: Date.now() - live.startedAt,
        data: { runId: state.runId, taskId: state.context.taskId, teamId: team.id, code: state.code, execution: state.settlement.execution, ...(live.currentPhase ? { currentPhase: live.currentPhase } : {}) },
        error,
      })
    } finally {
      try { await live.workflow?.dispose() }
      catch (disposeError) {
        state.settlement.execution = 'failed'; state.code = 'cleanup_failed'; this.save(live)
        emitDiagnosticLog(this.ctx, {
          level: 'error', module: 'experts', event: 'experts.workflow.dispose_failed',
          msg: `Expert team '${team.id}' workflow cleanup failed.`,
          sessionId: parent.id, durationMs: Date.now() - live.startedAt,
          data: { runId: state.runId, teamId: team.id },
          error: disposeError,
        })
      }
      if (live.workflow) parent.session.append('tool-workflow/run-end', { runId: live.workflow.id,
        stopReason: state.settlement.execution === 'cancelled' ? 'cancelled' : state.settlement.execution === 'failed' ? 'error' : state.researchDone ? 'completed' : 'error' })
      if (['failed', 'cancelled'].includes(state.settlement.execution)) this.clearActivePlan(parent, state)
    }
  }
  private async readVerifiedFile(agent: Agent, path: string, signal: AbortSignal): Promise<{ path: string; text: string } | undefined> {
    const fs = agent.ctx.get('fs')!
    const cwd = this.ctx.workingDirectory.get(agent.session)
    const target = await fs.resolve(path, { cwd, signal })
    const info = await fs.stat(target, signal)
    if (info?.type !== 'file') return
    const text = await fs.readText(target, signal)
    if (!text.trim() || (path.endsWith('.html') && !/<html[\s>]/i.test(text))) return
    return { path: fs.processPath(target), text }
  }
  private async file(agent: Agent, path: string, signal: AbortSignal): Promise<string | undefined> {
    return (await this.readVerifiedFile(agent, path, signal))?.path
  }
  private async writeFile(agent: Agent, path: string, content: string, signal: AbortSignal): Promise<void> {
    const fs = agent.ctx.get('fs')!
    const cwd = this.ctx.workingDirectory.get(agent.session)
    const target = await fs.resolve(path, { cwd, signal })
    await fs.writeText(target, content, undefined, signal)
  }
  private clearActivePlan(parent: Agent, state: RunState): void {
    const plan = parent.session.snapshotEvents().findLast(event => event.seq >= state.startSeq && event.type === 'todo/write')
    if (plan?.type !== 'todo/write' || !plan.data.todos.some(item => item.status === 'in_progress')) return
    parent.session.append('todo/write', { todos: plan.data.todos.map(item => item.status === 'in_progress' ? { ...item, status: 'pending' } : item) })
  }
  /** Called after a Lead turn is quiescent: successful present + a later todo_write are required. */
  async reconcile(parent: Agent): Promise<void> {
    const state = readRun(parent.session.snapshotEvents())
    if (!state || this.active.has(state.runId)) return
    if (['failed', 'cancelled', 'interrupted'].includes(state.settlement.execution)) {
      this.clearActivePlan(parent, state)
      await this.ctx.sessions.flush(parent.session)
      return
    }
    if (state.events.some(event => event.type === 'settled')) return
    const end = parent.session.snapshotEvents().findLast(event => event.seq >= state.startSeq && event.type === 'turn/end')
    if (end?.type === 'turn/end' && ['aborted', 'error'].includes(end.data.reason.kind)) {
      const reason = end.data.reason
      const revoked = reason.kind === 'aborted' && reason.reason.kind === 'hook' && reason.reason.reason === 'experts/mcp_revoked'
      state.settlement.execution = reason.kind === 'aborted' && !revoked ? 'cancelled' : 'failed'
      state.code = revoked ? 'mcp_revoked' : state.settlement.execution === 'cancelled' ? 'cancelled' : 'lead_failed'
      this.clearActivePlan(parent, state)
      this.event({ parent, state, abort: new AbortController(), done: Promise.resolve(), startedAt: Date.now(), children: new Map() }, { type: 'settled', status: state.settlement.execution })
      emitDiagnosticLog(this.ctx, {
        level: state.settlement.execution === 'cancelled' ? 'warn' : 'error',
        module: 'experts', event: 'experts.reconcile.lead_terminated',
        msg: `Expert team lead turn ended abnormally: ${state.code}.`,
        sessionId: parent.id, data: { runId: state.runId, teamId: state.context.team?.id, code: state.code },
      })
      await this.ctx.sessions.flush(parent.session)
      return
    }
    if (!state.researchDone) return
    const events = parent.session.snapshotEvents().filter(event => event.seq >= state.startSeq)
    const files = new Set<string>()
    let lastDelivery = -1
    const references = new Map<string, string>()
    for (const event of events) {
      if (event.type !== 'deliverables/presented') continue
      for (const file of event.data.files) { files.add(file.path); references.set(file.path, `${parent.id}:${event.seq}`) }
      lastDelivery = event.seq
    }
    const final = state.artifacts.filter(item => item.kind !== 'member')
    const delivered = final.length === 2 && final.every(item => files.has(item.path) && references.has(item.path))
    const todos = events.findLast(event => event.type === 'todo/write' && event.seq > lastDelivery)
    const reconciled = todos?.type === 'todo/write' && todos.data.todos.some(item => item.content === '交付 Markdown/HTML 报告' && item.status === 'completed') && todos.data.todos.every(item => item.status !== 'in_progress')
      && (state.settlement.execution === 'partial' || todos.data.todos.every(item => item.status === 'completed'))
    const live: LiveRun = { parent, state, abort: new AbortController(), done: Promise.resolve(), startedAt: Date.now(), children: new Map() }
    if (delivered && state.settlement.delivery !== 'delivered') {
      for (const item of final) {
        if (!await this.file(parent, item.path, new AbortController().signal)) {
          state.settlement.delivery = 'failed'; state.code = 'delivery_missing'
          emitDiagnosticLog(this.ctx, {
            level: 'warn', module: 'experts', event: 'experts.reconcile.delivery_missing',
            msg: `Presented expert deliverable '${item.path}' is missing or empty.`,
            sessionId: parent.id, data: { runId: state.runId, teamId: state.context.team?.id, path: item.path },
          })
          break
        }
        item.sessionEventId = references.get(item.path)!
        this.event(live, { type: 'artifact', artifactId: item.id, sessionEventId: item.sessionEventId })
      }
      if (state.settlement.delivery !== 'failed') state.settlement.delivery = 'delivered'
    }
    state.settlement.plan = reconciled ? 'reconciled' : 'open'
    const status = taskStatus(state.settlement)
    if (['completed', 'partial', 'failed'].includes(status) && !state.events.some(event => event.type === 'settled')) {
      this.event(live, { type: 'settled', status: status === 'completed' ? 'succeeded' : status === 'partial' ? 'partial' : 'failed' })
    } else this.save(live)
    await this.ctx.sessions.flush(parent.session)
  }
  async start(request: { context: TaskContext; prompt: string }): Promise<{ runId: string }> {
    const found = await this.ctx.sessionController.resolveAgent(SessionId(request.context.sessionId))
    if ('error' in found) throw found.error
    const state = await this.execute(found.agent, request.context, request.prompt, new AbortController().signal)
    return { runId: state.runId }
  }
  async cancel(request: { runId: string }): Promise<void> {
    const live = this.active.get(request.runId)
    if (live) {
      live.abort.abort()
      live.parent.cancel({ kind: 'user' })
      await live.done
      await live.parent.whenIdle()
      await this.ctx.get('toolboxTeamCleanup')?.(live.parent)
      await this.reconcile(live.parent)
      return
    }
    const sessionId = Buffer.from(request.runId.split('.')[0]!, 'base64url').toString()
    const parent = this.ctx.agents.get(SessionId(sessionId))
    if (!parent) return
    const state = readRun(parent.session.snapshotEvents())
    if (!state || state.runId !== request.runId || !['awaiting_delivery', 'awaiting_plan'].includes(taskStatus(state.settlement))) return
    state.settlement.execution = 'cancelled'; state.code = 'cancelled'
    this.event({ parent, state, abort: new AbortController(), done: Promise.resolve(), startedAt: Date.now(), children: new Map() }, { type: 'settled', status: 'cancelled' })
    parent.cancel({ kind: 'user' })
    await parent.whenIdle()
    await this.ctx.get('toolboxTeamCleanup')?.(parent)
    await this.reconcile(parent)
  }
  /** Stop the exact parent's run after its pinned MCP capability was withdrawn. */
  revoke(parent: Agent): void {
    const live = [...this.active.values()].find(run => run.parent === parent)
    if (live) { live.state.code = 'mcp_revoked'; live.abort.abort() }
    parent.cancel({ kind: 'hook', reason: 'experts/mcp_revoked' })
  }
  async rerun(request: { sessionId: string }, signal: AbortSignal): Promise<void> {
    const rerun = this.ctx.get('toolboxTeamRerun')
    if (!rerun) throw new Error('experts/admission-unavailable')
    await rerun(request, signal)
  }
  async snapshot(request: { sessionId: string }) {
    const source = await this.ctx.sessionController.inspect(SessionId(request.sessionId))
    const state = readRun(source.events)
    if (state && !this.active.has(state.runId) && !this.ctx.agents.get(SessionId(request.sessionId)) && ['running', 'awaiting_delivery', 'awaiting_plan'].includes(taskStatus(state.settlement))) {
      state.settlement.execution = 'interrupted'; state.code = 'process_interrupted'
    }
    return { run: state ?? null, status: state ? taskStatus(state.settlement) : null }
  }
  async *watch(request: { runId: string; afterSequence?: number }, signal: AbortSignal): AsyncIterable<TeamRunEvent> {
    let wake = () => {}
    const queue: TeamRunEvent[] = []
    const receive = (event: TeamRunEvent) => { if (event.runId === request.runId) { queue.push(event); wake() } }
    const cancel = () => wake()
    this.observers.add(receive); signal.addEventListener('abort', cancel)
    let sequence = request.afterSequence ?? 0
    try {
      const encoded = request.runId.split('.')[0]!
      const sessionId = SessionId(Buffer.from(encoded, 'base64url').toString())
      const source = await this.ctx.sessionController.inspect(sessionId)
      const run = readRun(source.events, request.runId)
      if (!run) throw new Error('experts/run-not-found')
      if (!this.active.has(run.runId) && !this.ctx.agents.get(sessionId) && ['running', 'awaiting_delivery', 'awaiting_plan'].includes(taskStatus(run.settlement))) {
        run.settlement.execution = 'interrupted'; run.code = 'process_interrupted'
      }
      queue.unshift(...run.events)
      if (run.settlement.execution === 'interrupted' && !run.events.some(event => event.type === 'settled')) {
        queue.push({ taskId: run.context.taskId, runId: run.runId, sequence: run.events.length + 1, at: Date.now(), type: 'settled', status: 'interrupted' })
      }
      while (!signal.aborted) {
        const waiting = new Promise<void>(resolve => { wake = resolve })
        while (queue.length) {
          const event = queue.shift()!
          if (event.sequence <= sequence) { if (event.type === 'settled') return; continue }
          sequence = event.sequence
          yield event
          if (event.type === 'settled') return
        }
        await waiting
      }
    } finally { this.observers.delete(receive); signal.removeEventListener('abort', cancel) }
  }
  async dispose(): Promise<void> {
    this.closed = true
    for (const live of this.active.values()) live.abort.abort()
    await Promise.all([...this.active.values()].map(live => live.done))
    for (const lease of this.childLeases.values()) await lease.close()
    this.childLeases.clear()
  }
}
export async function apply(ctx: Context, config: { resources?: string } = {}): Promise<void> {
  ctx.typert.register(hostContribution)
  const runtime = new ExpertsRuntime(ctx, await loadTeams(config.resources))
  registerExpertsProjection(ctx)
  ctx.effect(() => () => runtime.dispose())
}
