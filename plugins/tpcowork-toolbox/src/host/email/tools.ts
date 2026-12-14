/**
 * Native Host tools for built-in POP3 (strictly read-only) and SMTP (client hard-confirmed) email.
 *
 * Exposed tools:
 * - `tp_email_list`
 * - `tp_email_read`
 * - `tp_email_download_attachment`
 * - `tp_email_send`
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { emitDiagnosticLog } from '../../../../tpcowork-diagnostics/src/logger.ts'
import type { EmailSendConfirmationDraft, EmailSendConfirmQueue } from './confirm-queue.ts'
import { EmailConfigError, isValidEmailAddress, type EmailConfigStore, type ResolvedActiveEmailConfig } from './config.ts'
import { MAX_READ_TEXT_CHARS, parseEmailHeaders, parseEmailMessage } from './mime.ts'
import { Pop3Error, scrubEmailSecret, withPop3Session, type Pop3Client } from './pop3.ts'
import { sendSmtpMessage, SmtpError } from './smtp.ts'
import {
  prepareWorkspaceAttachments,
  readVerifiedAttachments,
  saveWorkspaceAttachment,
  WorkspaceFileError,
  type PreparedWorkspaceAttachment,
} from './workspace-files.ts'

export const EMAIL_TOOL_NAMES = [
  'tp_email_list',
  'tp_email_read',
  'tp_email_download_attachment',
  'tp_email_send',
] as const

const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 50
const MAX_FILTER_SCAN = 100
const MAX_RECIPIENTS = 50
const MAX_SUBJECT_CHARS = 500
const MAX_BODY_CHARS = 200_000
const MAX_PREVIEW_BODY_CHARS = 8_000
const AUTOMATION_OWNERSHIP_RECORD = 'plugin:tpcowork-automation/run'
const SMTP_SEND_TIMEOUT_MS = 90_000

export interface EmailToolExec {
  agent?: Agent | undefined
  signal: AbortSignal
  cwd?: string | undefined
}

export interface EmailListArgs {
  limit?: number | undefined
  from?: string | undefined
  subject?: string | undefined
  since?: string | undefined
  until?: string | undefined
}

export interface EmailReadArgs {
  uidl?: string | undefined
  seq?: number | undefined
}

export interface EmailDownloadAttachmentArgs {
  uidl?: string | undefined
  seq?: number | undefined
  attachmentIndex?: number | undefined
  filename?: string | undefined
  outputPath?: string | undefined
}

export interface EmailSendArgs {
  to: string[]
  cc?: string[] | undefined
  bcc?: string[] | undefined
  subject: string
  body: string
  replyToUidl?: string | undefined
  attachments?: string[] | undefined
}

function pop3ConfigOf(active: ResolvedActiveEmailConfig) {
  return {
    endpoint: active.pop3,
    username: active.username,
    password: active.password,
    allowSelfSigned: active.allowSelfSigned,
  }
}

function smtpConfigOf(active: ResolvedActiveEmailConfig) {
  return {
    endpoint: active.smtp,
    username: active.username,
    password: active.password,
    allowSelfSigned: active.allowSelfSigned,
  }
}

function parseDateFilter(raw: string | undefined, endOfDay: boolean, field: string): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const trimmed = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`)
    if (Number.isFinite(ms)) return ms
  }
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) {
    throw new Error(`时间筛选参数 ${field} 格式无效，请使用 ISO 日期（如 2026-04-01）。`)
  }
  return ms
}

async function resolveMessageSeq(
  client: Pop3Client,
  uidl: string | undefined,
  seq: number | undefined,
  signal: AbortSignal,
): Promise<{ seq: number; uidl?: string; size?: number }> {
  const cleanUidl = uidl?.trim()
  if (cleanUidl) {
    const { entries } = await client.listMessages(signal)
    const found = entries.find(item => item.uidl === cleanUidl)
    if (!found) {
      throw new Error(`未找到 UIDL 为「${cleanUidl}」的邮件，请先调用 tp_email_list 刷新邮件列表。`)
    }
    return found
  }
  if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 1) {
    return { seq }
  }
  throw new Error('请提供邮件的 uidl 或有效的 seq 序号。')
}

async function resolveSessionCwd(ctx: Context, exec: EmailToolExec): Promise<string> {
  if (exec.cwd) return exec.cwd
  const working = ctx.get('workingDirectory')
  if (exec.agent && working) {
    return working.ensure(exec.agent, exec.signal)
  }
  throw new Error('当前会话未绑定工作区目录，无法读写附件文件。')
}

function hasAutomationMarker(agent: Agent): boolean {
  try {
    const events = agent.session?.snapshotEvents?.()
    if (!Array.isArray(events)) return false
    for (const event of events) {
      const record = pluginRecordOf(event)
      if (record?.type === AUTOMATION_OWNERSHIP_RECORD) return true
      if (
        event
        && typeof event === 'object'
        && (event as { type?: unknown }).type === 'plugin/record'
        && ((event as { data?: { type?: unknown } }).data?.type === AUTOMATION_OWNERSHIP_RECORD)
      ) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

/**
 * Enforce that outgoing email can ONLY be initiated by a top-level interactive chat session.
 * Expert subagents, generic subagents, scheduled automation runs, and desktop pet sessions are hard-blocked.
 */
export function assertInteractiveRootSession(ctx: Context, agent: Agent | undefined): Agent {
  if (!agent) {
    throw new Error('仅支持在交互式主对话会话中发送邮件，当前上下文禁止发送。')
  }
  const header = agent.session?.header
  if (header?.origin === 'subagent' || header?.parentSession !== undefined) {
    throw new Error('子任务与专家团队子代理禁止直接发送邮件，请向用户汇报邮件草稿并由主对话发起发送。')
  }
  if (String(agent.id).startsWith('dsh-pet-')) {
    throw new Error('桌宠会话禁止直接发送邮件，请在主对话窗口发起发送。')
  }
  if (hasAutomationMarker(agent)) {
    throw new Error('自动化定时任务禁止自动发送邮件，避免无人值守误发。')
  }
  const agents = ctx.get('agents')
  if (agents && typeof agents.roots === 'function') {
    const roots = agents.roots()
    if (!roots.some(root => root === agent || root.id === agent.id)) {
      throw new Error('非主对话会话禁止直接发送邮件，请回到主对话窗口发起发送。')
    }
  }
  return agent
}

function normalizeRecipients(list: readonly string[] | undefined, fieldLabel: string): string[] {
  if (!list || list.length === 0) return []
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    if (typeof raw !== 'string') {
      throw new Error(`${fieldLabel}中包含无效项，必须为邮箱地址字符串。`)
    }
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (!isValidEmailAddress(trimmed)) {
      throw new Error(`${fieldLabel}中存在无效的邮箱地址：${trimmed.slice(0, 120)}`)
    }
    const key = trimmed.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      cleaned.push(trimmed)
    }
  }
  return cleaned
}

function formatReplySubject(originalSubject: string, requestedSubject: string): string {
  const target = requestedSubject.trim() || originalSubject.trim() || '(无主题)'
  if (/^(?:re|回复)\s*[:：]/iu.test(target)) return target
  return `Re: ${target}`
}

function safeToolError(error: unknown, password: string): Error {
  if (error instanceof EmailConfigError || error instanceof Pop3Error || error instanceof SmtpError || error instanceof WorkspaceFileError) {
    return new Error(scrubEmailSecret(error.message, password))
  }
  const msg = error instanceof Error ? error.message : String(error)
  return new Error(scrubEmailSecret(msg || '邮箱操作失败。', password))
}

function cancelMessageFor(reason: 'user_cancelled' | 'timeout' | 'aborted' | 'no_client'): string {
  if (reason === 'user_cancelled') return '用户已取消发送该邮件，未执行任何发信操作。'
  if (reason === 'timeout') return '发送确认已超时（120 秒），系统已自动取消本次发信。'
  if (reason === 'no_client') return '未检测到可用的客户端确认窗口，出于防误发保护已自动中止发信。'
  return '本次发信请求已中止，未发送邮件。'
}

export async function runEmailList(
  ctx: Context,
  configStore: EmailConfigStore,
  args: EmailListArgs,
  exec: EmailToolExec,
): Promise<{
  totalCount: number
  scannedCount: number
  uidlSupported: boolean
  messages: Array<{
    uidl?: string
    seq: number
    from: string
    to: string[]
    date?: string
    subject: string
    size: number
    hasAttachments: boolean
  }>
}> {
  let activePassword = ''
  const startedAt = Date.now()
  try {
    const limitRaw = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : DEFAULT_LIST_LIMIT
    const limit = Math.min(Math.max(limitRaw, 1), MAX_LIST_LIMIT)
    const fromNeedle = args.from?.trim().toLowerCase() || ''
    const subjectNeedle = args.subject?.trim().toLowerCase() || ''
    const sinceMs = parseDateFilter(args.since, false, 'since')
    const untilMs = parseDateFilter(args.until, true, 'until')
    const hasFilters = Boolean(fromNeedle || subjectNeedle || sinceMs !== undefined || untilMs !== undefined)

    const active = await configStore.resolveActive()
    activePassword = active.password

    const result = await withPop3Session(pop3ConfigOf(active), exec.signal, async client => {
      const { entries, uidlSupported } = await client.listMessages(exec.signal)
      const newestFirst = [...entries].reverse()
      const scanCap = hasFilters ? Math.min(newestFirst.length, MAX_FILTER_SCAN) : Math.min(newestFirst.length, limit)
      const messages: Array<{
        uidl?: string
        seq: number
        from: string
        to: string[]
        date?: string
        subject: string
        size: number
        hasAttachments: boolean
      }> = []
      let scannedCount = 0

      for (let i = 0; i < scanCap && messages.length < limit; i++) {
        exec.signal.throwIfAborted()
        const entry = newestFirst[i]!
        scannedCount++
        const rawHeaders = await client.topHeaders(entry.seq, exec.signal)
        const parsed = await parseEmailHeaders(rawHeaders)
        if (fromNeedle && !parsed.from.toLowerCase().includes(fromNeedle)) continue
        if (subjectNeedle && !parsed.subject.toLowerCase().includes(subjectNeedle)) continue
        if (sinceMs !== undefined && (parsed.timestampMs === undefined || parsed.timestampMs < sinceMs)) continue
        if (untilMs !== undefined && (parsed.timestampMs === undefined || parsed.timestampMs > untilMs)) continue

        messages.push({
          ...(entry.uidl ? { uidl: entry.uidl } : {}),
          seq: entry.seq,
          from: parsed.from,
          to: parsed.to,
          ...(parsed.date ? { date: parsed.date } : {}),
          subject: parsed.subject,
          size: entry.size,
          hasAttachments: parsed.hasAttachments,
        })
      }

      return { totalCount: entries.length, scannedCount, uidlSupported, messages }
    })

    emitDiagnosticLog(ctx, {
      level: 'info',
      module: 'tpcowork-toolbox.email',
      event: 'email.list',
      msg: 'Listed POP3 mailbox messages',
      durationMs: Date.now() - startedAt,
      ...(exec.agent ? { sessionId: String(exec.agent.id) } : {}),
      data: { totalCount: result.totalCount, scannedCount: result.scannedCount, returnedCount: result.messages.length },
    }, [activePassword])
    return result
  } catch (error) {
    const safe = safeToolError(error, activePassword)
    emitDiagnosticLog(ctx, {
      level: 'warn',
      module: 'tpcowork-toolbox.email',
      event: 'email.list.failed',
      msg: 'Failed to list POP3 mailbox messages',
      durationMs: Date.now() - startedAt,
      ...(exec.agent ? { sessionId: String(exec.agent.id) } : {}),
      error: safe,
    }, [activePassword])
    throw safe
  }
}

export async function runEmailRead(
  ctx: Context,
  configStore: EmailConfigStore,
  args: EmailReadArgs,
  exec: EmailToolExec,
): Promise<{
  uidl?: string
  seq: number
  from: string
  to: string[]
  cc: string[]
  date?: string
  subject: string
  messageId?: string
  inReplyTo?: string
  textBody: string
  bodyTruncated: boolean
  attachments: Array<{ index: number; filename: string; contentType: string; size: number; inline: boolean }>
}> {
  let activePassword = ''
  const startedAt = Date.now()
  try {
    const active = await configStore.resolveActive()
    activePassword = active.password

    const result = await withPop3Session(pop3ConfigOf(active), exec.signal, async client => {
      const target = await resolveMessageSeq(client, args.uidl, args.seq, exec.signal)
      const raw = await client.retr(target.seq, exec.signal)
      const parsed = await parseEmailMessage(raw, MAX_READ_TEXT_CHARS)
      return {
        ...(target.uidl ? { uidl: target.uidl } : {}),
        seq: target.seq,
        from: parsed.from,
        to: parsed.to,
        cc: parsed.cc,
        ...(parsed.date ? { date: parsed.date } : {}),
        subject: parsed.subject,
        ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
        ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
        textBody: parsed.textBody,
        bodyTruncated: parsed.bodyTruncated,
        attachments: parsed.attachments,
      }
    })

    emitDiagnosticLog(ctx, {
      level: 'info',
      module: 'tpcowork-toolbox.email',
      event: 'email.read',
      msg: 'Read POP3 email message',
      durationMs: Date.now() - startedAt,
      ...(exec.agent ? { sessionId: String(exec.agent.id) } : {}),
      data: { seq: result.seq, attachmentCount: result.attachments.length, bodyTruncated: result.bodyTruncated },
    }, [activePassword])
    return result
  } catch (error) {
    const safe = safeToolError(error, activePassword)
    emitDiagnosticLog(ctx, {
      level: 'warn',
      module: 'tpcowork-toolbox.email',
      event: 'email.read.failed',
      msg: 'Failed to read POP3 email message',
      durationMs: Date.now() - startedAt,
      ...(exec.agent ? { sessionId: String(exec.agent.id) } : {}),
      error: safe,
    }, [activePassword])
    throw safe
  }
}

export async function runEmailDownloadAttachment(
  ctx: Context,
  configStore: EmailConfigStore,
  args: EmailDownloadAttachmentArgs,
  exec: EmailToolExec,
): Promise<{
  filename: string
  contentType: string
  size: number
  savedPath: string
}> {
  let activePassword = ''
  const startedAt = Date.now()
  try {
    const cwd = await resolveSessionCwd(ctx, exec)
    const active = await configStore.resolveActive()
    activePassword = active.password

    const attachment = await withPop3Session(pop3ConfigOf(active), exec.signal, async client => {
      const target = await resolveMessageSeq(client, args.uidl, args.seq, exec.signal)
      const raw = await client.retr(target.seq, exec.signal)
      const parsed = await parseEmailMessage(raw, 1024)
      if (parsed.rawAttachments.length === 0) {
        throw new Error('该邮件不包含任何附件。')
      }
      if (typeof args.attachmentIndex === 'number' && Number.isInteger(args.attachmentIndex)) {
        const byIndex = parsed.rawAttachments[args.attachmentIndex]
        if (!byIndex) {
          throw new Error(`附件索引 ${args.attachmentIndex} 超出范围（该邮件共有 ${parsed.rawAttachments.length} 个附件）。`)
        }
        return byIndex
      }
      const wantedName = args.filename?.trim()
      if (wantedName) {
        const lower = wantedName.toLowerCase()
        const byName = parsed.rawAttachments.find(item => item.filename.toLowerCase() === lower)
        if (!byName) {
          throw new Error(`未在该邮件中找到名为「${wantedName}」的附件。`)
        }
        return byName
      }
      if (parsed.rawAttachments.length === 1) {
        return parsed.rawAttachments[0]!
      }
      throw new Error('该邮件包含多个附件，请指定 attachmentIndex（从 0 开始）或 filename。')
    })

    const saved = await saveWorkspaceAttachment(cwd, args.outputPath, attachment.filename, attachment.content)
    emitDiagnosticLog(ctx, {
      level: 'info',
      module: 'tpcowork-toolbox.email',
      event: 'email.download_attachment',
      msg: 'Saved POP3 email attachment to workspace',
      durationMs: Date.now() - startedAt,
      ...(exec.agent ? { sessionId: String(exec.agent.id) } : {}),
      data: { size: saved.size, contentType: attachment.contentType },
    }, [activePassword])
    return {
      filename: attachment.filename,
      contentType: attachment.contentType,
      size: saved.size,
      savedPath: saved.relativePath,
    }
  } catch (error) {
    const safe = safeToolError(error, activePassword)
    emitDiagnosticLog(ctx, {
      level: 'warn',
      module: 'tpcowork-toolbox.email',
      event: 'email.download_attachment.failed',
      msg: 'Failed to download POP3 email attachment',
      durationMs: Date.now() - startedAt,
      ...(exec.agent ? { sessionId: String(exec.agent.id) } : {}),
      error: safe,
    }, [activePassword])
    throw safe
  }
}

export async function runEmailSend(
  ctx: Context,
  configStore: EmailConfigStore,
  confirmQueue: EmailSendConfirmQueue,
  args: EmailSendArgs,
  exec: EmailToolExec,
): Promise<
  | { status: 'sent'; messageId: string; acceptedRecipients: string[]; sentAt: string }
  | { status: 'cancelled'; reason: 'user_cancelled' | 'timeout' | 'aborted' | 'no_client'; message: string }
> {
  let activePassword = ''
  const startedAt = Date.now()
  try {
    const agent = assertInteractiveRootSession(ctx, exec.agent)
    const to = normalizeRecipients(args.to, '收件人')
    const cc = normalizeRecipients(args.cc, '抄送人')
    const bcc = normalizeRecipients(args.bcc, '密送人')
    if (to.length === 0) {
      throw new Error('请至少指定一个有效的收件人邮箱地址。')
    }
    if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) {
      throw new Error(`单封邮件收件人总数（含抄送/密送）不能超过 ${MAX_RECIPIENTS} 人。`)
    }
    if (typeof args.subject !== 'string' || /[\r\n\0]/u.test(args.subject)) {
      throw new Error('邮件主题不能为空且不能包含换行控制字符。')
    }
    if (args.subject.length > MAX_SUBJECT_CHARS) {
      throw new Error(`邮件主题长度不能超过 ${MAX_SUBJECT_CHARS} 个字符。`)
    }
    if (typeof args.body !== 'string' || args.body.includes('\0')) {
      throw new Error('邮件正文格式无效。')
    }
    if (args.body.length > MAX_BODY_CHARS) {
      throw new Error(`邮件正文长度不能超过 ${MAX_BODY_CHARS} 个字符。`)
    }

    const active = await configStore.resolveActive()
    activePassword = active.password

    let cwd: string | undefined
    let preparedAttachments: PreparedWorkspaceAttachment[] = []
    if (args.attachments && args.attachments.length > 0) {
      cwd = await resolveSessionCwd(ctx, exec)
      preparedAttachments = await prepareWorkspaceAttachments(cwd, args.attachments)
    }

    let finalSubject = args.subject.trim()
    let inReplyTo: string | undefined
    let references: string[] = []
    let isReply = false
    let inReplyToSubject: string | undefined

    const replyUidl = args.replyToUidl?.trim()
    if (replyUidl) {
      const original = await withPop3Session(pop3ConfigOf(active), exec.signal, async client => {
        const target = await resolveMessageSeq(client, replyUidl, undefined, exec.signal)
        const rawHeaders = await client.topHeaders(target.seq, exec.signal)
        return parseEmailHeaders(rawHeaders)
      })
      isReply = true
      inReplyToSubject = original.subject || undefined
      finalSubject = formatReplySubject(original.subject, finalSubject)
      if (original.messageId) {
        inReplyTo = original.messageId
        references = [...new Set([...original.references, original.messageId])]
      } else {
        references = [...original.references]
      }
    }

    if (!finalSubject) {
      throw new Error('请填写邮件主题。')
    }

    const bodyTruncated = args.body.length > MAX_PREVIEW_BODY_CHARS
    const bodyPreview = bodyTruncated ? args.body.slice(0, MAX_PREVIEW_BODY_CHARS) : args.body
    const totalAttachmentBytes = preparedAttachments.reduce((sum, item) => sum + item.size, 0)

    const draft: EmailSendConfirmationDraft = {
      sessionId: String(agent.id),
      from: active.email,
      to,
      cc,
      bcc,
      subject: finalSubject,
      bodyPreview,
      bodyLength: args.body.length,
      bodyTruncated,
      isReply,
      ...(inReplyToSubject ? { inReplyToSubject } : {}),
      attachments: preparedAttachments.map(({ realPath: _realPath, sha256: _sha256, ...preview }) => preview),
      totalAttachmentBytes,
    }

    // Physical hard confirmation gate: SMTP transmission is unreachable until the user explicitly approves.
    const outcome = await confirmQueue.request(draft, exec.signal)
    if (!outcome.approved) {
      emitDiagnosticLog(ctx, {
        level: 'info',
        module: 'tpcowork-toolbox.email',
        event: 'email.send.cancelled',
        msg: 'Outgoing email cancelled before SMTP dispatch',
        durationMs: Date.now() - startedAt,
        sessionId: String(agent.id),
        data: { reason: outcome.reason, toCount: to.length, ccCount: cc.length, bccCount: bcc.length, attachmentCount: preparedAttachments.length },
      }, [activePassword])
      return {
        status: 'cancelled',
        reason: outcome.reason,
        message: cancelMessageFor(outcome.reason),
      }
    }

    // Anti-TOCTOU verification: re-verify every attachment's realpath and SHA-256 after approval.
    const verifiedAttachments = preparedAttachments.length > 0 && cwd
      ? await readVerifiedAttachments(cwd, preparedAttachments)
      : []

    const sendSignal = AbortSignal.any([exec.signal, AbortSignal.timeout(SMTP_SEND_TIMEOUT_MS)])
    const sent = await sendSmtpMessage(
      smtpConfigOf(active),
      {
        from: active.email,
        to,
        cc,
        bcc,
        subject: finalSubject,
        textBody: args.body,
        ...(inReplyTo ? { inReplyTo } : {}),
        ...(references.length > 0 ? { references } : {}),
        ...(verifiedAttachments.length > 0 ? { attachments: verifiedAttachments } : {}),
      },
      sendSignal,
    )

    const sentAt = new Date().toISOString()
    emitDiagnosticLog(ctx, {
      level: 'info',
      module: 'tpcowork-toolbox.email',
      event: 'email.send.sent',
      msg: 'Outgoing email sent via SMTP after explicit user confirmation',
      durationMs: Date.now() - startedAt,
      sessionId: String(agent.id),
      data: {
        toCount: to.length,
        ccCount: cc.length,
        bccCount: bcc.length,
        attachmentCount: verifiedAttachments.length,
        isReply,
      },
    }, [activePassword])

    return {
      status: 'sent',
      messageId: sent.messageId,
      acceptedRecipients: sent.acceptedRecipients,
      sentAt,
    }
  } catch (error) {
    const safe = safeToolError(error, activePassword)
    emitDiagnosticLog(ctx, {
      level: 'warn',
      module: 'tpcowork-toolbox.email',
      event: 'email.send.failed',
      msg: 'Outgoing email failed',
      durationMs: Date.now() - startedAt,
      ...(exec.agent ? { sessionId: String(exec.agent.id) } : {}),
      error: safe,
    }, [activePassword])
    throw safe
  }
}

/** Register the 4 built-in POP3/SMTP email Host tools when not already owned. */
export function applyEmailTools(
  ctx: Context,
  configStore: EmailConfigStore,
  confirmQueue: EmailSendConfirmQueue,
): void {
  if (!ctx.tools.get('tp_email_list')) {
    ctx.tools.register(defineTool({
      name: 'tp_email_list',
      description: 'List recent emails from the configured corporate POP3 mailbox (strictly read-only, newest first). Supports filtering recent emails by sender, subject keyword, or ISO date range.',
      parameters: {
        limit: { type: 'integer', description: 'Maximum number of emails to return (default 20, max 50).' },
        from: { type: 'string', description: 'Optional case-insensitive substring filter on the From header.' },
        subject: { type: 'string', description: 'Optional case-insensitive substring filter on the Subject header.' },
        since: { type: 'string', description: 'Optional start date filter (ISO date such as 2026-04-01).' },
        until: { type: 'string', description: 'Optional end date filter (ISO date such as 2026-04-30).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            totalCount: { type: 'integer', required: true },
            scannedCount: { type: 'integer', required: true },
            uidlSupported: { type: 'boolean', required: true },
            messages: { type: 'json', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runEmailList(ctx, configStore, args as EmailListArgs, exec),
    }))
  }

  if (!ctx.tools.get('tp_email_read')) {
    ctx.tools.register(defineTool({
      name: 'tp_email_read',
      description: 'Read one email message from the configured POP3 mailbox by uidl (preferred) or seq (strictly read-only). Decodes Chinese GBK/GB18030/UTF-8 headers and bodies, converts HTML to readable text, and returns attachment metadata without raw binary data.',
      parameters: {
        uidl: { type: 'string', description: 'Preferred stable POP3 UIDL returned by tp_email_list.' },
        seq: { type: 'integer', description: 'Fallback 1-based POP3 sequence number when UIDL is unavailable.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            uidl: { type: 'string' },
            seq: { type: 'integer', required: true },
            from: { type: 'string', required: true },
            to: { type: 'json', required: true },
            cc: { type: 'json', required: true },
            date: { type: 'string' },
            subject: { type: 'string', required: true },
            messageId: { type: 'string' },
            inReplyTo: { type: 'string' },
            textBody: { type: 'string', required: true },
            bodyTruncated: { type: 'boolean', required: true },
            attachments: { type: 'json', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runEmailRead(ctx, configStore, args as EmailReadArgs, exec),
    }))
  }

  if (!ctx.tools.get('tp_email_download_attachment')) {
    ctx.tools.register(defineTool({
      name: 'tp_email_download_attachment',
      description: 'Download an attachment from a POP3 email into a safe workspace-relative path (max 20 MB per file; defaults to email-attachments/<filename> without overwriting existing files).',
      parameters: {
        uidl: { type: 'string', description: 'Preferred stable POP3 UIDL returned by tp_email_list.' },
        seq: { type: 'integer', description: 'Fallback 1-based POP3 sequence number.' },
        attachmentIndex: { type: 'integer', description: '0-based attachment index from tp_email_read.' },
        filename: { type: 'string', description: 'Attachment filename to match if attachmentIndex is omitted.' },
        outputPath: { type: 'string', description: 'Optional workspace-relative destination file path; must not overwrite an existing file.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            filename: { type: 'string', required: true },
            contentType: { type: 'string', required: true },
            size: { type: 'integer', required: true },
            savedPath: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      isConcurrencySafe: () => false,
      execute: (args, exec) => runEmailDownloadAttachment(ctx, configStore, args as EmailDownloadAttachmentArgs, exec),
    }))
  }

  if (!ctx.tools.get('tp_email_send')) {
    ctx.tools.register(defineTool({
      name: 'tp_email_send',
      description: 'Send an email via SMTP (supports To, Cc, Bcc, replying via replyToUidl, and workspace-relative attachments up to 15 MB each / 20 MB total / 10 files). Always triggers an unbypassable desktop client confirmation modal before transmitting; never automatically retries if the user cancels.',
      parameters: {
        to: { type: 'array', items: { type: 'string' }, required: true, description: 'Recipient email addresses (at least one required).' },
        cc: { type: 'array', items: { type: 'string' }, description: 'Optional CC email addresses.' },
        bcc: { type: 'array', items: { type: 'string' }, description: 'Optional BCC email addresses (envelope-only, never placed in headers).' },
        subject: { type: 'string', required: true, description: 'Email subject line.' },
        body: { type: 'string', required: true, description: 'Plain-text email body.' },
        replyToUidl: { type: 'string', description: 'Optional POP3 UIDL of the message being replied to (sets In-Reply-To/References and Re: prefix).' },
        attachments: { type: 'array', items: { type: 'string' }, description: 'Optional workspace-relative paths of files to attach.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', required: true },
            messageId: { type: 'string' },
            acceptedRecipients: { type: 'json' },
            sentAt: { type: 'string' },
            reason: { type: 'string' },
            message: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      isConcurrencySafe: () => false,
      execute: (args, exec) => runEmailSend(ctx, configStore, confirmQueue, args as EmailSendArgs, exec),
    }))
  }
}
