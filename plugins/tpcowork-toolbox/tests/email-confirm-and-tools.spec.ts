import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { CredentialKey, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as Diagnostics from '../../tpcowork-diagnostics/src/host.ts'
import { EmailSendConfirmQueue } from '../src/host/email/confirm-queue.ts'
import { EmailConfigStore } from '../src/host/email/config.ts'
import {
  applyEmailTools,
  parseDateFilter,
  runEmailDownloadAttachment,
  runEmailList,
  runEmailRead,
  runEmailSend,
} from '../src/host/email/tools.ts'
import { EmailSecretVault } from '../src/host/email/vault.ts'
import { startMockImapServer, startMockPop3Server, startMockSmtpServer } from './mock-mail-servers.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined)
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function fakeCredentials() {
  const records = new Map<string, CredentialRecord>()
  const keyOf = (key: CredentialKey) => `${key.namespace}:${key.id}`
  return {
    service: {
      async readRecord(key: CredentialKey) { return records.get(keyOf(key)) },
      async modifyRecord(key: CredentialKey, updater: (prev?: CredentialRecord) => Promise<CredentialRecord | undefined>) {
        const next = await updater(records.get(keyOf(key)))
        if (next === undefined) records.delete(keyOf(key))
        else records.set(keyOf(key), next)
        return next
      },
      async deleteRecord(key: CredentialKey) { records.delete(keyOf(key)) },
    },
  }
}

function makeAgent(options: {
  id?: string
  origin?: string
  parentSession?: string
  events?: Array<{ type: string; data?: Record<string, unknown> }>
} = {}): Agent {
  const id = options.id ?? 'sess-main-1'
  return {
    id,
    session: {
      id,
      header: {
        id,
        origin: options.origin ?? 'user',
        ...(options.parentSession !== undefined ? { parentSession: options.parentSession } : {}),
      },
      snapshotEvents: () => options.events ?? [],
    },
  } as unknown as Agent
}

async function consumeOneWatchSnapshot(
  queue: EmailSendConfirmQueue,
  signal: AbortSignal,
  onSnapshot: (ids: string[]) => void,
) {
  for await (const frame of queue.watch(signal)) {
    onSnapshot(frame.requests.map(r => r.id))
  }
}

describe('EmailSendConfirmQueue hard confirmation semantics', () => {
  const baseDraft = {
    sessionId: 'sess-main-1',
    from: 'alice@corp.local',
    to: ['bob@corp.local'],
    cc: [],
    bcc: [],
    subject: '周报同步',
    bodyPreview: '本周已完成联调。',
    bodyLength: 8,
    bodyTruncated: false,
    isReply: false,
    attachments: [],
    totalAttachmentBytes: 0,
  }

  it('handles approve, cancel, duplicate-resolve idempotency, AbortSignal, 120s timeout, and 3s no-client fail-closed', async () => {
    vi.useFakeTimers()
    const queue = new EmailSendConfirmQueue({ timeoutMs: 120_000, noClientGraceMs: 3_000 })

    // 1. No active client watcher -> fails closed in 3s
    const noClientPromise = queue.request(baseDraft)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await noClientPromise).toEqual({ approved: false, reason: 'no_client' })

    // Attach active watcher
    const watchAbort = new AbortController()
    const seenSnapshots: string[][] = []
    const watchTask = consumeOneWatchSnapshot(queue, watchAbort.signal, ids => seenSnapshots.push(ids))
    await vi.advanceTimersByTimeAsync(0)
    expect(queue.watcherCount()).toBe(1)

    // 2. Explicit approve + idempotent duplicate resolve
    const approvePromise = queue.request(baseDraft)
    await vi.advanceTimersByTimeAsync(0)
    const approveId = queue.snapshot()[0]!.id
    expect(queue.resolve(approveId, true)).toBe(true)
    expect(queue.resolve(approveId, false)).toBe(false) // second call is ignored!
    expect(await approvePromise).toEqual({ approved: true })

    // 3. Explicit cancel
    const cancelPromise = queue.request(baseDraft)
    await vi.advanceTimersByTimeAsync(0)
    const cancelId = queue.snapshot()[0]!.id
    expect(queue.resolve(cancelId, false)).toBe(true)
    expect(await cancelPromise).toEqual({ approved: false, reason: 'user_cancelled' })

    // 4. 120s timeout auto-cancels
    const timeoutPromise = queue.request(baseDraft)
    await vi.advanceTimersByTimeAsync(119_999)
    expect(queue.snapshot()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await timeoutPromise).toEqual({ approved: false, reason: 'timeout' })

    // 5. AbortSignal cancels immediately
    const reqAbort = new AbortController()
    const abortPromise = queue.request(baseDraft, reqAbort.signal)
    reqAbort.abort()
    expect(await abortPromise).toEqual({ approved: false, reason: 'aborted' })

    // 6. Watcher disconnects mid-wait -> arms 3s fail-closed timer
    const disconnectPromise = queue.request(baseDraft)
    watchAbort.abort()
    await watchTask
    expect(queue.watcherCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await disconnectPromise).toEqual({ approved: false, reason: 'no_client' })

    queue.dispose()
  })
})

describe('Email native tools, session guards, TOCTOU, and zero-leak diagnostics', () => {
  it('runs list/read/download/send end-to-end, blocks non-interactive callers & TOCTOU tampering, and leaks zero password bytes to logs or diagnostic ZIP', async () => {
    const root = await tempDir('tp-email-e2e-')
    const homeDir = join(root, 'home')
    const profileDir = join(root, 'profile')
    const workspace = join(root, 'workspace')
    const logDir = join(homeDir, 'logs', 'host')
    const secretPass = 'VeryUniqueSecretPass!XYZ987654'
    const secretPassB64 = Buffer.from(secretPass, 'utf8').toString('base64')

    await writeFile(join(root, '.placeholder'), 'x')
    await import('node:fs/promises').then(fs => fs.mkdir(workspace, { recursive: true }))
    await writeFile(join(workspace, 'summary.txt'), '项目阶段总结', 'utf8')

    const msgRaw = [
      'From: boss@corp.local',
      'To: employee@corp.local',
      `Subject: =?UTF-8?B?${Buffer.from('Q1 评审会议纪要', 'utf8').toString('base64')}?=`,
      'Date: Thu, 09 Apr 2026 10:00:00 +0800',
      'Message-ID: <q1-review@corp.local>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="mix"',
      '',
      '--mix',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      '请查收附件并回复确认。',
      '--mix',
      `Content-Type: text/plain; name*=UTF-8''${encodeURIComponent('会议清单.txt')}`,
      `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent('会议清单.txt')}`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('1. 完成邮箱技能\n2. 通过验收\n', 'utf8').toString('base64'),
      '--mix--',
    ].join('\r\n')

    const pop3 = await startMockPop3Server({
      security: 'none',
      username: 'employee@corp.local',
      password: secretPass,
      messages: [{ uidl: 'uidl-q1', raw: msgRaw }],
    })
    cleanups.push(() => pop3.close())

    const smtp = await startMockSmtpServer({
      security: 'none',
      username: 'employee@corp.local',
      password: secretPass,
    })
    cleanups.push(() => smtp.close())

    vi.stubEnv('DSH_HOME', homeDir)
    const ctx = new Context()
    cleanups.push(async () => { vi.unstubAllEnvs(); await ctx.fiber.dispose() })
    await ctx.plugin(Diagnostics, { logLevel: 'info', directory: logDir }).await()

    const creds = fakeCredentials()
    ctx.provide('credentials' as never, creds.service as never)
    const rootAgent = makeAgent({ id: 'sess-root-1' })
    ctx.provide('agents' as never, { roots: () => [rootAgent] } as never)

    const store = new EmailConfigStore(ctx, {
      profileDir,
      homeDir,
      vault: new EmailSecretVault(homeDir, null),
      defaults: () => ({
        pop3: { host: '127.0.0.1', port: pop3.port, security: 'none' },
        smtp: { host: '127.0.0.1', port: smtp.port, security: 'none' },
        allowSelfSigned: false,
      }),
      readOwnerUserId: async () => 'emp-1',
    })
    await store.save({
      email: 'employee@corp.local',
      password: secretPass,
    })

    const queue = new EmailSendConfirmQueue({ timeoutMs: 30_000, noClientGraceMs: 3_000 })
    cleanups.push(async () => queue.dispose())
    const watchAbort = new AbortController()
    cleanups.push(async () => watchAbort.abort())
    const watchIter = queue.watch(watchAbort.signal)[Symbol.asyncIterator]()
    await watchIter.next() // initial empty snapshot

    const exec = { agent: rootAgent, signal: new AbortController().signal, cwd: workspace }

    // 1. List & filter
    const listed = await runEmailList(ctx, store, { limit: 20, subject: '评审' }, exec)
    expect(listed.totalCount).toBe(1)
    expect(listed.messages).toHaveLength(1)
    expect(listed.messages[0]?.uidl).toBe('uidl-q1')
    expect(listed.messages[0]?.hasAttachments).toBe(true)
    expect(pop3.commands.filter(c => c.startsWith('DELE'))).toEqual([])

    // 2. Read
    const read = await runEmailRead(ctx, store, { uidl: 'uidl-q1' }, exec)
    expect(read.subject).toBe('Q1 评审会议纪要')
    expect(read.textBody).toContain('请查收附件')
    expect(read.attachments[0]?.filename).toBe('会议清单.txt')
    expect('content' in read.attachments[0]!).toBe(false)

    // 3. Download attachment
    const dl = await runEmailDownloadAttachment(ctx, store, { uidl: 'uidl-q1', attachmentIndex: 0 }, exec)
    expect(dl.savedPath).toBe('email-attachments/会议清单.txt')
    expect(await readFile(join(workspace, dl.savedPath), 'utf8')).toContain('通过验收')

    // 4. Hard session guards MUST reject non-interactive callers before touching confirmation queue
    await expect(runEmailSend(ctx, store, queue, {
      to: ['boss@corp.local'], subject: 'Hi', body: 'Body',
    }, { agent: undefined, signal: exec.signal, cwd: workspace })).rejects.toThrow(/交互式主对话/)

    await expect(runEmailSend(ctx, store, queue, {
      to: ['boss@corp.local'], subject: 'Hi', body: 'Body',
    }, { agent: makeAgent({ id: 'sub-1', origin: 'subagent', parentSession: 'sess-root-1' }), signal: exec.signal, cwd: workspace }))
      .rejects.toThrow(/子任务|子代理/)

    await expect(runEmailSend(ctx, store, queue, {
      to: ['boss@corp.local'], subject: 'Hi', body: 'Body',
    }, { agent: makeAgent({ id: 'dsh-pet-42' }), signal: exec.signal, cwd: workspace }))
      .rejects.toThrow(/桌宠/)

    await expect(runEmailSend(ctx, store, queue, {
      to: ['boss@corp.local'], subject: 'Hi', body: 'Body',
    }, {
      agent: makeAgent({
        id: 'sess-auto-1',
        events: [{ type: 'plugin/record', data: { type: 'plugin:tpcowork-automation/run', version: 1 } }],
      }),
      signal: exec.signal,
      cwd: workspace,
    })).rejects.toThrow(/自动化定时任务/)

    expect(queue.snapshot()).toHaveLength(0)

    // 5. User cancels send confirmation -> returns cancelled & ZERO SMTP messages sent
    const cancelTask = runEmailSend(ctx, store, queue, {
      to: ['boss@corp.local'], subject: '不发了', body: '测试取消',
    }, exec)
    const snap1 = await watchIter.next()
    const cancelId = snap1.value!.requests[0]!.id
    queue.resolve(cancelId, false)
    const cancelResult = await cancelTask
    expect(cancelResult).toMatchObject({ status: 'cancelled', reason: 'user_cancelled' })
    expect(smtp.sent).toHaveLength(0)
    await watchIter.next() // cleared snapshot

    // 6. TOCTOU tampering between modal open and Approve -> MUST abort before SMTP
    const toctouTask = runEmailSend(ctx, store, queue, {
      to: ['boss@corp.local'], subject: '带附件', body: '见附件', attachments: ['summary.txt'],
    }, exec)
    const snap2 = await watchIter.next()
    const toctouId = snap2.value!.requests[0]!.id
    await writeFile(join(workspace, 'summary.txt'), '被恶意篡改的内容', 'utf8')
    queue.resolve(toctouId, true)
    await expect(toctouTask).rejects.toThrow(/修改|不一致/)
    expect(smtp.sent).toHaveLength(0)
    await watchIter.next()

    // 7. Approved reply with attachment + Cc + Bcc -> succeeds cleanly
    const approveTask = runEmailSend(ctx, store, queue, {
      to: ['boss@corp.local'],
      cc: ['team@corp.local'],
      bcc: ['audit@corp.local'],
      subject: 'Q1 评审会议纪要',
      body: '已确认，附件为最新总结。',
      replyToUidl: 'uidl-q1',
      attachments: ['summary.txt'],
    }, exec)
    const snap3 = await watchIter.next()
    const req3 = snap3.value!.requests[0]!
    expect(req3.isReply).toBe(true)
    expect(req3.subject).toBe('Re: Q1 评审会议纪要')
    expect(req3.attachments[0]?.filename).toBe('summary.txt')
    queue.resolve(req3.id, true)
    const sendResult = await approveTask
    expect(sendResult.status).toBe('sent')
    expect(smtp.sent).toHaveLength(1)
    expect(smtp.sent[0]?.rcptTo).toEqual(['boss@corp.local', 'team@corp.local', 'audit@corp.local'])
    expect(smtp.sent[0]?.raw).not.toContain('audit@corp.local')
    expect(smtp.sent[0]?.raw).toContain('In-Reply-To: <q1-review@corp.local>')

    // 8. Zero password leak assertion across tool results, Host logs, AND exported diagnostic ZIP!
    const allToolOutput = JSON.stringify({ listed, read, dl, cancelResult, sendResult })
    expect(allToolOutput).not.toContain(secretPass)
    expect(allToolOutput).not.toContain(secretPassB64)

    const diag = ctx.get('tpcoworkDiagnostics' as never) as {
      collectBundle(opts?: { windowHours?: number }): Promise<{ zipPath: string; manifest: unknown; dispose(): Promise<void> }>
    }
    const bundle = await diag.collectBundle({ windowHours: 24 })
    try {
      const zipBytes = await readFile(bundle.zipPath)
      const { inflateRawSync } = await import('node:zlib')
      // Parse standard PKZIP local headers / central directory to inspect every decompressed file.
      const entries: Array<{ name: string; text: string }> = []
      let eocd = -1
      for (let i = zipBytes.length - 22; i >= Math.max(0, zipBytes.length - 65_557); i--) {
        if (zipBytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
      }
      expect(eocd).toBeGreaterThanOrEqual(0)
      const count = zipBytes.readUInt16LE(eocd + 10)
      let pos = zipBytes.readUInt32LE(eocd + 16)
      for (let idx = 0; idx < count; idx++) {
        expect(zipBytes.readUInt32LE(pos)).toBe(0x02014b50)
        const method = zipBytes.readUInt16LE(pos + 10)
        const compSize = zipBytes.readUInt32LE(pos + 20)
        const nameLen = zipBytes.readUInt16LE(pos + 28)
        const extraLen = zipBytes.readUInt16LE(pos + 30)
        const commentLen = zipBytes.readUInt16LE(pos + 32)
        const localOffset = zipBytes.readUInt32LE(pos + 42)
        const name = zipBytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
        pos += 46 + nameLen + extraLen + commentLen
        const localNameLen = zipBytes.readUInt16LE(localOffset + 26)
        const localExtraLen = zipBytes.readUInt16LE(localOffset + 28)
        const dataStart = localOffset + 30 + localNameLen + localExtraLen
        const compressed = zipBytes.subarray(dataStart, dataStart + compSize)
        const raw = method === 8 ? inflateRawSync(compressed) : compressed
        entries.push({ name, text: raw.toString('utf8') })
      }
      expect(entries.length).toBeGreaterThan(0)
      expect(entries.some(e => e.text.includes('email.send.sent'))).toBe(true)
      for (const entry of entries) {
        expect(entry.text).not.toContain(secretPass)
        expect(entry.text).not.toContain(secretPassB64)
      }
      expect(JSON.stringify(bundle.manifest)).not.toContain(secretPass)
      expect(JSON.stringify(bundle.manifest)).not.toContain(secretPassB64)
    } finally {
      await bundle.dispose()
    }

    const { readdir } = await import('node:fs/promises')
    for (const file of await readdir(logDir)) {
      const content = await readFile(join(logDir, file), 'utf8')
      expect(content).not.toContain(secretPass)
      expect(content).not.toContain(secretPassB64)
    }
  })

  it('runs read-only IMAP end-to-end (plaintext security=none) idempotently across list/read/download/reply, handles local-timezone date filtering and UIDVALIDITY changes', async () => {
    const root = await tempDir('tp-email-imap-e2e-')
    const homeDir = join(root, 'home')
    const profileDir = join(root, 'profile')
    const workspace = join(root, 'workspace')
    await import('node:fs/promises').then(fs => fs.mkdir(workspace, { recursive: true }))

    // Construct a local-timezone 01:30 AM email on 2026-12-16 (which falls on 2026-12-15 in UTC for UTC+8!)
    const earlyLocalDate = new Date(2026, 11, 16, 1, 30, 0)
    const noonLocalDate = new Date(2026, 11, 16, 13, 29, 0)
    const oldLocalDate = new Date(2026, 10, 1, 10, 0, 0)

    const earlyMsg = [
      'From: oa@corp.local',
      'To: employee@corp.local',
      `Subject: =?UTF-8?B?${Buffer.from('凌晨待办提醒', 'utf8').toString('base64')}?=`,
      `Date: ${earlyLocalDate.toUTCString()}`,
      'Message-ID: <early@corp.local>',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      '凌晨 01:30 发送的今日待办。',
    ].join('\r\n')

    const meetingMsg = [
      'From: hytz@corp.local',
      'To: employee@corp.local',
      `Subject: =?UTF-8?B?${Buffer.from('一体化运维项目启动会', 'utf8').toString('base64')}?=`,
      `Date: ${noonLocalDate.toUTCString()}`,
      'Message-ID: <meeting@corp.local>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="m1"',
      '',
      '--m1',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      '会议时间：15:00，地点：4101 会议室。',
      '--m1',
      `Content-Type: text/plain; name*=UTF-8''${encodeURIComponent('议程.txt')}`,
      `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent('议程.txt')}`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('1. 项目启动\n2. 里程碑确认\n', 'utf8').toString('base64'),
      '--m1--',
    ].join('\r\n')

    const oldMsg = [
      'From: archive@corp.local',
      'To: employee@corp.local',
      'Subject: Old November Mail',
      `Date: ${oldLocalDate.toUTCString()}`,
      'Message-ID: <old@corp.local>',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      '历史邮件',
    ].join('\r\n')

    const imap = await startMockImapServer({
      security: 'none',
      username: 'employee@corp.local',
      password: 'ImapPass#2026',
      uidValidity: '1797400001',
      messages: [
        { uid: 1001, raw: oldMsg, internalDate: '01-Nov-2026 10:00:00 +0800' },
        { uid: 2001, raw: earlyMsg, internalDate: '16-Dec-2026 01:30:00 +0800' },
        { uid: 2002, raw: meetingMsg, internalDate: '16-Dec-2026 13:29:00 +0800' },
      ],
    })
    cleanups.push(() => imap.close())

    const smtp = await startMockSmtpServer({
      security: 'none',
      username: 'employee@corp.local',
      password: 'ImapPass#2026',
    })
    cleanups.push(() => smtp.close())

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('credentials' as never, fakeCredentials().service as never)
    const rootAgent = makeAgent({ id: 'sess-imap-1' })
    ctx.provide('agents' as never, { roots: () => [rootAgent] } as never)

    const store = new EmailConfigStore(ctx, {
      profileDir,
      homeDir,
      vault: new EmailSecretVault(homeDir, null),
      defaults: () => ({
        incoming: { protocol: 'imap', host: '127.0.0.1', port: imap.port, security: 'none' },
        smtp: { host: '127.0.0.1', port: smtp.port, security: 'none' },
        allowSelfSigned: false,
      }),
      readOwnerUserId: async () => 'emp-1',
    })
    await store.save({
      email: 'employee@corp.local',
      password: 'ImapPass#2026',
    })

    const queue = new EmailSendConfirmQueue({ timeoutMs: 30_000, noClientGraceMs: 3_000 })
    cleanups.push(async () => queue.dispose())
    const watchAbort = new AbortController()
    cleanups.push(async () => watchAbort.abort())
    const watchIter = queue.watch(watchAbort.signal)[Symbol.asyncIterator]()
    await watchIter.next()

    const exec = { agent: rootAgent, signal: new AbortController().signal, cwd: workspace }

    // 1. Date filter matches BOTH local 01:30 AM and 13:29 PM emails on 2026-12-16, excluding Nov mail
    const list1 = await runEmailList(ctx, store, { since: '2026-12-16', until: '2026-12-16', limit: 20 }, exec)
    expect(list1.totalCount).toBe(3)
    expect(list1.messages.map(m => m.uidl)).toEqual(['imap:1797400001:2002', 'imap:1797400001:2001'])
    expect(imap.commands.some(c => /^UID SEARCH SINCE \d{2}-[A-Za-z]{3}-\d{4} BEFORE \d{2}-[A-Za-z]{3}-\d{4}$/u.test(c))).toBe(true)

    // 2. Repeated list + read + read + download + reply are 100% idempotent (totalCount never shrinks!)
    const list2 = await runEmailList(ctx, store, { since: '2026-12-16', until: '2026-12-16', limit: 20 }, exec)
    expect(list2.totalCount).toBe(3)
    expect(list2.messages.map(m => m.uidl)).toEqual(['imap:1797400001:2002', 'imap:1797400001:2001'])

    const read1 = await runEmailRead(ctx, store, { uidl: 'imap:1797400001:2002' }, exec)
    expect(read1.subject).toBe('一体化运维项目启动会')
    expect(read1.textBody).toContain('4101 会议室')
    // Plain numeric UID compatibility
    const read2 = await runEmailRead(ctx, store, { uidl: '2002' }, exec)
    expect(read2.subject).toBe('一体化运维项目启动会')
    // Seq fallback under IMAP
    const readBySeq = await runEmailRead(ctx, store, { seq: 3 }, exec)
    expect(readBySeq.uidl).toBe('imap:1797400001:2002')

    const dl = await runEmailDownloadAttachment(ctx, store, { uidl: 'imap:1797400001:2002', attachmentIndex: 0 }, exec)
    expect(dl.savedPath).toBe('email-attachments/议程.txt')
    expect(await readFile(join(workspace, dl.savedPath), 'utf8')).toContain('里程碑确认')

    const replyTask = runEmailSend(ctx, store, queue, {
      to: ['hytz@corp.local'],
      subject: '一体化运维项目启动会',
      body: '收到，准时参会。',
      replyToUidl: 'imap:1797400001:2002',
    }, exec)
    const snap = await watchIter.next()
    const req = snap.value!.requests[0]!
    expect(req.isReply).toBe(true)
    expect(req.subject).toBe('Re: 一体化运维项目启动会')
    queue.resolve(req.id, true)
    const sent = await replyTask
    expect(sent.status).toBe('sent')
    expect(smtp.sent[0]?.raw).toContain('In-Reply-To: <meeting@corp.local>')

    // 3. UIDVALIDITY change produces clear invalidation error
    imap.setUidValidity('1797999999')
    await expect(runEmailRead(ctx, store, { uidl: 'imap:1797400001:2002' }, exec))
      .rejects.toThrow(/UIDVALIDITY 已变化/)

    // 4. Strictly read-only plaintext IMAP audit across the entire workflow (zero STARTTLS, zero mutations)
    expect(imap.commands.filter(c => /^STARTTLS$/iu.test(c))).toEqual([])
    expect(imap.commands.filter(c => /^(?:SELECT|STORE|EXPUNGE|DELETE|APPEND|COPY|MOVE)\b/iu.test(c))).toEqual([])
  })

  it('enforces eYou POP3 fixes in tools: seq read/download without STAT first error, since early-stop, no TOP->RETR drain, local date filter, and isConcurrencySafe=false', async () => {
    const root = await tempDir('tp-email-pop3-reg-')
    const homeDir = join(root, 'home')
    const profileDir = join(root, 'profile')
    const workspace = join(root, 'workspace')
    await import('node:fs/promises').then(fs => fs.mkdir(workspace, { recursive: true }))

    // Unit-check parseDateFilter local timezone & explicit offset preservation
    const localStart = parseDateFilter('2026-12-16', false, 'since')!
    const localEnd = parseDateFilter('2026-12-16', true, 'until')!
    expect(localStart).toBe(new Date(2026, 11, 16, 0, 0, 0, 0).getTime())
    expect(localEnd).toBe(new Date(2026, 11, 16, 23, 59, 59, 999).getTime())
    expect(parseDateFilter('2026-12-16T00:00:00Z', false, 'since')).toBe(Date.parse('2026-12-16T00:00:00Z'))
    expect(() => parseDateFilter('2026-02-31', false, 'since')).toThrow(/日期无效/)

    const oldDate = new Date(2026, 10, 1, 10, 0, 0).toUTCString()
    const earlyToday = new Date(2026, 11, 16, 1, 30, 0).toUTCString()
    const noonToday = new Date(2026, 11, 16, 12, 0, 0).toUTCString()
    const pop3Messages = Array.from({ length: 118 }, (_, i) => ({
      uidl: `old-${i + 1}`,
      raw: `From: old@corp.local\r\nTo: u@corp.local\r\nSubject: Old ${i + 1}\r\nDate: ${oldDate}\r\n\r\nold`,
    }))
    pop3Messages.push({
      uidl: 'today-early',
      raw: `From: oa@corp.local\r\nTo: u@corp.local\r\nSubject: Early\r\nDate: ${earlyToday}\r\n\r\nearly`,
    })
    pop3Messages.push({
      uidl: 'today-noon',
      raw: [
        'From: hytz@corp.local',
        'To: u@corp.local',
        'Subject: Noon',
        `Date: ${noonToday}`,
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b"',
        '',
        '--b',
        'Content-Type: text/plain; charset="utf-8"',
        '',
        'noon body',
        '--b',
        'Content-Type: text/plain; name="note.txt"',
        'Content-Disposition: attachment; filename="note.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('attachment-ok', 'utf8').toString('base64'),
        '--b--',
      ].join('\r\n'),
    })

    const pop3 = await startMockPop3Server({
      security: 'none',
      username: 'u@corp.local',
      password: 'ok',
      messages: pop3Messages,
      requireStatBeforeRetr: true,
    })
    cleanups.push(() => pop3.close())

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('credentials' as never, fakeCredentials().service as never)

    let activePop3Port = pop3.port
    const store = new EmailConfigStore(ctx, {
      profileDir,
      homeDir,
      vault: new EmailSecretVault(homeDir, null),
      defaults: () => ({
        incoming: { protocol: 'pop3', host: '127.0.0.1', port: activePop3Port, security: 'none' },
        smtp: { host: '127.0.0.1', port: activePop3Port, security: 'none' },
        allowSelfSigned: false,
      }),
      readOwnerUserId: async () => 'emp-1',
    })
    await store.save({
      email: 'u@corp.local',
      password: 'ok',
    })

    // 1. All 4 tools MUST declare isConcurrencySafe === false
    const registered = new Map<string, { isConcurrencySafe?: (args: unknown) => boolean }>()
    ctx.provide('tools' as never, {
      get: (name: string) => registered.get(name),
      register: (tool: { name: string; isConcurrencySafe?: (args: unknown) => boolean }) => { registered.set(tool.name, tool) },
    } as never)
    applyEmailTools(ctx, store, new EmailSendConfirmQueue())
    expect(registered.get('tp_email_list')?.isConcurrencySafe?.({})).toBe(false)
    expect(registered.get('tp_email_read')?.isConcurrencySafe?.({ uidl: 'today-noon' })).toBe(false)
    expect(registered.get('tp_email_download_attachment')?.isConcurrencySafe?.({ uidl: 'today-noon' })).toBe(false)
    expect(registered.get('tp_email_send')?.isConcurrencySafe?.({ to: ['a@b.com'], subject: 's', body: 'b' })).toBe(false)

    const exec = { signal: new AbortController().signal, cwd: workspace }

    // 2. Local-timezone filter catches 01:30 AM local mail AND early-stops after 5 consecutive old emails (7 scanned instead of 100!)
    const listed = await runEmailList(ctx, store, { since: '2026-12-16', until: '2026-12-16', limit: 50 }, exec)
    expect(listed.messages.map(m => m.uidl)).toEqual(['today-noon', 'today-early'])
    expect(listed.scannedCount).toBe(7)

    // 3. seq-only read & attachment download work against eYou requireStatBeforeRetr without `-ERR STAT first eYou MUA`
    const readSeq = await runEmailRead(ctx, store, { seq: 120 }, exec)
    expect(readSeq.subject).toBe('Noon')
    expect(readSeq.textBody).toBe('noon body')
    const dlSeq = await runEmailDownloadAttachment(ctx, store, { seq: 120, attachmentIndex: 0 }, exec)
    expect(dlSeq.savedPath).toBe('email-attachments/note.txt')

    // 4. Missing UIDL under POP3 guides user to IMAP instead of looping tp_email_list
    await expect(runEmailRead(ctx, store, { uidl: 'vanished-uidl' }, exec))
      .rejects.toThrow(/请勿反复调用 tp_email_list[\s\S]*IMAP/)

    // 5. Server rejecting TOP fails cleanly without falling back to RETR
    const noTopPop3 = await startMockPop3Server({
      security: 'none',
      username: 'u@corp.local',
      password: 'ok',
      messages: [{ uidl: 'm1', raw: pop3Messages[119]!.raw }],
      supportTop: false,
    })
    cleanups.push(() => noTopPop3.close())
    activePop3Port = noTopPop3.port
    await expect(runEmailList(ctx, store, { limit: 10 }, exec)).rejects.toThrow(/不支持 TOP[\s\S]*IMAP/)
    expect(noTopPop3.commands.filter(c => c.startsWith('RETR'))).toEqual([])
  })
})
