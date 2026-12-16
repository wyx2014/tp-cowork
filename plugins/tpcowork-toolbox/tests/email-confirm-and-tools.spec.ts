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
  runEmailDownloadAttachment,
  runEmailList,
  runEmailRead,
  runEmailSend,
} from '../src/host/email/tools.ts'
import { EmailSecretVault } from '../src/host/email/vault.ts'
import { startMockPop3Server, startMockSmtpServer } from './mock-mail-servers.ts'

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
})
