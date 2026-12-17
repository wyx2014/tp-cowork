import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compressImapSequenceSet,
  formatImapSearchDate,
  formatImapUidl,
  ImapClient,
  parseImapUidl,
  testImapConnection,
  withImapSession,
} from '../src/host/email/imap.ts'
import { htmlToReadableText, parseEmailHeaders, parseEmailMessage } from '../src/host/email/mime.ts'
import { Pop3Client, Pop3Error, testPop3Connection, withPop3Session } from '../src/host/email/pop3.ts'
import { buildMimeMessage, sendSmtpMessage, testSmtpConnection } from '../src/host/email/smtp.ts'
import {
  MAX_DOWNLOAD_ATTACHMENT_BYTES,
  MAX_SEND_ATTACHMENT_BYTES,
  MAX_SEND_ATTACHMENT_COUNT,
  prepareWorkspaceAttachments,
  readVerifiedAttachments,
  saveWorkspaceAttachment,
} from '../src/host/email/workspace-files.ts'
import {
  getEphemeralSelfSignedCert,
  startMockImapServer,
  startMockPop3Server,
  startMockSmtpServer,
  type MockPop3Message,
} from './mock-mail-servers.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined)
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Build a GBK-encoded byte sequence for `你好，世界！` (C4 E3 BA C3 A3 AC CA C0 BD E7 A3 A1). */
const GBK_HELLO_WORLD = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7, 0xa3, 0xa1])

function sampleMessages(): MockPop3Message[] {
  // 1. UTF-8 RFC2047 subject + nested multipart/alternative (HTML + plain) + RFC2231 Chinese attachment
  const utf8Subject = `=?UTF-8?B?${Buffer.from('季度财务复盘与下周安排', 'utf8').toString('base64')}?=`
  const attNameUtf8 = encodeURIComponent('财务汇总表.csv')
  const attBody = Buffer.from('项目,金额\n研发,1200\n', 'utf8').toString('base64')
  const msg1 = [
    'From: =?UTF-8?B?' + Buffer.from('李明', 'utf8').toString('base64') + '?= <liming@company.local>',
    'To: zhangsan@company.local',
    'Cc: wangwu@company.local',
    `Subject: ${utf8Subject}`,
    'Date: Mon, 06 Apr 2026 09:30:00 +0800',
    'Message-ID: <msg-001@company.local>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="outer-b"',
    '',
    '--outer-b',
    'Content-Type: multipart/alternative; boundary="inner-b"',
    '',
    '--inner-b',
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(
      '<html><head><style>body{color:red}</style><script>alert(1)</script></head>'
      + '<body><p>各位好，</p><p>请查阅 <a href="https://intranet.company.local/q1">Q1 汇总</a>。</p></body></html>',
      'utf8',
    ).toString('base64'),
    '--inner-b--',
    '--outer-b',
    `Content-Type: text/csv; name*=UTF-8''${attNameUtf8}`,
    `Content-Disposition: attachment; filename*=UTF-8''${attNameUtf8}`,
    'Content-Transfer-Encoding: base64',
    '',
    attBody,
    '--outer-b--',
  ].join('\r\n')

  // 2. GBK Base64 Chinese email + dot-stuffed line
  const msg2 = [
    'From: hr@company.local',
    'To: zhangsan@company.local',
    `Subject: =?GBK?B?${GBK_HELLO_WORLD.toString('base64')}?=`,
    'Date: Tue, 07 Apr 2026 14:15:00 +0800',
    'Message-ID: <msg-002@company.local>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="gbk"',
    'Content-Transfer-Encoding: base64',
    '',
    GBK_HELLO_WORLD.toString('base64'),
  ].join('\r\n')

  // 3. Unlabeled 8-bit raw GB18030 body (legacy intranet mailer)
  const msg3Header = Buffer.from([
    'From: legacy@company.local',
    'To: zhangsan@company.local',
    'Subject: Legacy GBK',
    'Date: Wed, 08 Apr 2026 16:00:00 +0800',
    'Message-ID: <msg-003@company.local>',
    'Content-Type: text/plain',
    '',
    '',
  ].join('\r\n'), 'latin1')
  const msg3 = Buffer.concat([msg3Header, GBK_HELLO_WORLD])

  return [
    { uidl: 'uidl-001', raw: msg1 },
    { uidl: 'uidl-002', raw: msg2 },
    { uidl: 'uidl-003', raw: msg3 },
  ]
}

describe('POP3 / SMTP protocol & MIME handling', () => {
  it.each(['ssl', 'starttls', 'none'] as const)('connects via POP3 & SMTP with security=%s and never issues DELE', async security => {
    const cert = security === 'none' ? undefined : getEphemeralSelfSignedCert()
    const password = 'SecretMailPass!2026'
    const pop3 = await startMockPop3Server({
      security,
      username: 'zhangsan@company.local',
      password,
      messages: sampleMessages(),
      ...(cert ? { cert } : {}),
    })
    cleanups.push(() => pop3.close())

    const smtp = await startMockSmtpServer({
      security,
      username: 'zhangsan@company.local',
      password,
      authMechanisms: security === 'starttls' ? ['LOGIN'] : ['PLAIN', 'LOGIN'],
      ...(cert ? { cert } : {}),
    })
    cleanups.push(() => smtp.close())

    // Self-signed cert MUST fail when allowSelfSigned=false for TLS modes
    if (security !== 'none') {
      await expect(testPop3Connection({
        endpoint: { host: '127.0.0.1', port: pop3.port, security },
        username: 'zhangsan@company.local',
        password,
        allowSelfSigned: false,
      })).rejects.toThrow(/证书/)
      await expect(testSmtpConnection({
        endpoint: { host: '127.0.0.1', port: smtp.port, security },
        username: 'zhangsan@company.local',
        password,
        allowSelfSigned: false,
      })).rejects.toThrow(/证书/)
    }

    const stat = await testPop3Connection({
      endpoint: { host: '127.0.0.1', port: pop3.port, security },
      username: 'zhangsan@company.local',
      password,
      allowSelfSigned: true,
    })
    expect(stat.messageCount).toBe(3)

    await withPop3Session(
      {
        endpoint: { host: '127.0.0.1', port: pop3.port, security },
        username: 'zhangsan@company.local',
        password,
        allowSelfSigned: true,
      },
      undefined,
      async client => {
        const listed = await client.listMessages()
        expect(listed.uidlSupported).toBe(true)
        expect(listed.entries.map(e => e.uidl)).toEqual(['uidl-001', 'uidl-002', 'uidl-003'])

        const h1 = await parseEmailHeaders(await client.topHeaders(1))
        expect(h1.subject).toBe('季度财务复盘与下周安排')
        expect(h1.from).toContain('李明')
        expect(h1.hasAttachments).toBe(true)

        const full1 = await parseEmailMessage(await client.retr(1))
        expect(full1.textBody).toContain('各位好')
        expect(full1.textBody).toContain('Q1 汇总 (https://intranet.company.local/q1)')
        expect(full1.textBody).not.toContain('alert(1)')
        expect(full1.attachments).toHaveLength(1)
        expect(full1.attachments[0]?.filename).toBe('财务汇总表.csv')
        expect(full1.rawAttachments[0]?.content.toString('utf8')).toContain('研发,1200')

        const full2 = await parseEmailMessage(await client.retr(2))
        expect(full2.subject).toBe('你好，世界！')
        expect(full2.textBody).toBe('你好，世界！')

        const full3 = await parseEmailMessage(await client.retr(3))
        expect(full3.textBody).toBe('你好，世界！')
      },
    )

    // Physically assert POP3 never sends DELE or RSET and has no delete methods
    expect(pop3.commands.filter(c => /^(?:DELE|RSET)\b/iu.test(c))).toEqual([])
    expect('dele' in Pop3Client.prototype).toBe(false)
    expect('delete' in Pop3Client.prototype).toBe(false)

    // SMTP test + send with To/Cc/Bcc/Reply/Attachments
    await testSmtpConnection({
      endpoint: { host: '127.0.0.1', port: smtp.port, security },
      username: 'zhangsan@company.local',
      password,
      allowSelfSigned: true,
    })

    const sent = await sendSmtpMessage(
      {
        endpoint: { host: '127.0.0.1', port: smtp.port, security },
        username: 'zhangsan@company.local',
        password,
        allowSelfSigned: true,
      },
      {
        from: 'zhangsan@company.local',
        to: ['alice@company.local'],
        cc: ['bob@company.local'],
        bcc: ['secret-audit@company.local'],
        subject: 'Re: 季度财务复盘与下周安排',
        textBody: '收到，下周三对齐。\n.Leading dot line test',
        inReplyTo: '<msg-001@company.local>',
        references: ['<msg-000@company.local>', '<msg-001@company.local>'],
        attachments: [{
          filename: '会议纪要.txt',
          contentType: 'text/plain; charset=utf-8',
          content: Buffer.from('纪要正文', 'utf8'),
        }],
      },
    )

    expect(sent.acceptedRecipients).toEqual(['alice@company.local', 'bob@company.local', 'secret-audit@company.local'])
    expect(smtp.sent).toHaveLength(1)
    const captured = smtp.sent[0]!
    expect(captured.rcptTo).toEqual(['alice@company.local', 'bob@company.local', 'secret-audit@company.local'])
    // Bcc MUST NOT leak into MIME headers
    expect(captured.raw).not.toContain('secret-audit@company.local')
    expect(captured.raw).not.toMatch(/^Bcc:/imu)
    expect(captured.raw).toContain('In-Reply-To: <msg-001@company.local>')
    expect(captured.raw).toContain('References: <msg-000@company.local> <msg-001@company.local>')

    // Parse back what our SMTP builder emitted using postal-mime
    const roundTrip = await parseEmailMessage(Buffer.from(captured.raw, 'utf8'))
    expect(roundTrip.subject).toBe('Re: 季度财务复盘与下周安排')
    expect(roundTrip.textBody).toContain('.Leading dot line test')
    expect(roundTrip.attachments[0]?.filename).toBe('会议纪要.txt')
    expect(roundTrip.rawAttachments[0]?.content.toString('utf8')).toBe('纪要正文')
  })

  it('scrubs password plaintext and base64 from auth failures and blocks SMTP CRLF injection', async () => {
    const secretPass = 'UltraSecretSMTP#98765'
    const pop3 = await startMockPop3Server({
      security: 'none',
      username: 'u@company.local',
      password: 'different-password',
      messages: [],
    })
    cleanups.push(() => pop3.close())
    const smtp = await startMockSmtpServer({
      security: 'none',
      username: 'u@company.local',
      password: 'different-password',
    })
    cleanups.push(() => smtp.close())

    let pop3Err = ''
    try {
      await testPop3Connection({
        endpoint: { host: '127.0.0.1', port: pop3.port, security: 'none' },
        username: 'u@company.local',
        password: secretPass,
        allowSelfSigned: false,
      })
    } catch (error) {
      pop3Err = (error as Error).message
    }
    expect(pop3Err).toContain('认证失败')
    expect(pop3Err).not.toContain(secretPass)
    expect(pop3Err).not.toContain(Buffer.from(secretPass).toString('base64'))

    let smtpErr = ''
    try {
      await testSmtpConnection({
        endpoint: { host: '127.0.0.1', port: smtp.port, security: 'none' },
        username: 'u@company.local',
        password: secretPass,
        allowSelfSigned: false,
      })
    } catch (error) {
      smtpErr = (error as Error).message
    }
    expect(smtpErr).toContain('认证失败')
    expect(smtpErr).not.toContain(secretPass)
    expect(smtpErr).not.toContain(Buffer.from(secretPass).toString('base64'))

    // CRLF header injection MUST be rejected
    expect(() => buildMimeMessage({
      from: 'a@company.local',
      to: ['b@company.local\r\nBcc: evil@attacker.test'],
      subject: 'Hello',
      textBody: 'World',
    })).toThrow(/非法/)
    expect(() => buildMimeMessage({
      from: 'a@company.local',
      to: ['b@company.local'],
      subject: 'Normal\r\nX-Injected: yes',
      textBody: 'World',
    })).toThrow(/非法/)
  })

  it('converts complex HTML to clean readable text', () => {
    const out = htmlToReadableText('<div><h1>标题</h1><script>evil()</script><p>第一行<br/>第二行 &amp; &nbsp; 第三行</p><ul><li>项1</li><li>项2</li></ul></div>')
    expect(out).toContain('标题')
    expect(out).toContain('第一行')
    expect(out).toContain('第二行 &')
    expect(out).toContain('- 项1')
    expect(out).not.toContain('evil()')
  })

  it.each(['ssl', 'starttls', 'none'] as const)('connects via strictly read-only IMAP with security=%s, handles exact-byte literals and never mutates state', async security => {
    const cert = security === 'none' ? undefined : getEphemeralSelfSignedCert()
    const password = 'P@ss"with\\quote 空格密码!2026'
    const baseMsgs = sampleMessages()
    // Inject a spoofed tagged OK line inside a message body to prove literal byte framing never breaks.
    const spoofBody = [
      'From: spoof@company.local',
      'To: zhangsan@company.local',
      'Subject: =?UTF-8?B?' + Buffer.from('含协议伪造行的中文邮件', 'utf8').toString('base64') + '?=',
      'Date: Thu, 09 Apr 2026 11:00:00 +0800',
      'Message-ID: <msg-004@company.local>',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      '第一行正文',
      'A0004 OK fake tagged line inside body',
      'UID 999999 RFC822.SIZE 1',
      '最后一行正文',
    ].join('\r\n')

    const imap = await startMockImapServer({
      security,
      username: 'zhangsan@company.local',
      password,
      uidValidity: '1734321999',
      uidAfterBody: security === 'starttls',
      messages: [
        { uid: 101, raw: baseMsgs[0]!.raw, internalDate: '06-Apr-2026 09:30:00 +0800' },
        { uid: 102, raw: baseMsgs[1]!.raw, internalDate: '07-Apr-2026 14:15:00 +0800' },
        { uid: 103, raw: baseMsgs[2]!.raw, internalDate: '08-Apr-2026 16:00:00 +0800' },
        { uid: 104, raw: spoofBody, internalDate: '09-Apr-2026 11:00:00 +0800' },
      ],
      ...(cert ? { cert } : {}),
    })
    cleanups.push(() => imap.close())

    if (security !== 'none') {
      await expect(testImapConnection({
        endpoint: { host: '127.0.0.1', port: imap.port, security },
        username: 'zhangsan@company.local',
        password,
        allowSelfSigned: false,
      })).rejects.toThrow(/证书/)
    }

    const tested = await testImapConnection({
      endpoint: { host: '127.0.0.1', port: imap.port, security },
      username: 'zhangsan@company.local',
      password,
      allowSelfSigned: security !== 'none',
    })
    expect(tested.messageCount).toBe(4)

    await withImapSession(
      {
        endpoint: { host: '127.0.0.1', port: imap.port, security },
        username: 'zhangsan@company.local',
        password,
        allowSelfSigned: security !== 'none',
      },
      undefined,
      async (client, mailbox) => {
        expect(mailbox.exists).toBe(4)
        expect(mailbox.uidValidity).toBe('1734321999')

        const searched = await client.uidSearch({
          sinceDate: formatImapSearchDate(Date.UTC(2026, 3, 7)),
          beforeDate: formatImapSearchDate(Date.UTC(2026, 3, 10)),
        })
        expect(searched).toEqual([102, 103, 104])

        const headers = await client.fetchHeadersByUids([101, 102, 103, 104])
        expect(headers.map(h => h.uid)).toEqual([101, 102, 103, 104])
        const parsedH1 = await parseEmailHeaders(headers[0]!.rawHeaders)
        expect(parsedH1.subject).toBe('季度财务复盘与下周安排')
        expect(parsedH1.hasAttachments).toBe(true)

        const full1 = await client.fetchMessageByUid(101)
        expect(full1?.uid).toBe(101)
        const parsed1 = await parseEmailMessage(full1!.raw)
        expect(parsed1.attachments[0]?.filename).toBe('财务汇总表.csv')

        const full3 = await client.fetchMessageByUid(103)
        expect((await parseEmailMessage(full3!.raw)).textBody).toBe('你好，世界！')

        const full4 = await client.fetchMessageByUid(104)
        expect(full4?.uid).toBe(104)
        const parsed4 = await parseEmailMessage(full4!.raw)
        expect(parsed4.subject).toBe('含协议伪造行的中文邮件')
        expect(parsed4.textBody).toContain('A0004 OK fake tagged line inside body')
        expect(parsed4.textBody).toContain('最后一行正文')
      },
    )

    // Plaintext security='none' MUST NEVER issue STARTTLS (corporate intranet IMAP:143 path)
    if (security === 'none') {
      expect(imap.commands.filter(c => /^STARTTLS$/iu.test(c))).toEqual([])
    } else if (security === 'starttls') {
      expect(imap.commands.some(c => /^STARTTLS$/iu.test(c))).toBe(true)
    }
    // Physical read-only assertion: ZERO SELECT, STORE, EXPUNGE, DELETE, APPEND, COPY, MOVE or non-PEEK BODY[
    expect(imap.commands.filter(c => /^(?:SELECT|STORE|EXPUNGE|DELETE|APPEND|COPY|MOVE|CLOSE)\b/iu.test(c))).toEqual([])
    expect(imap.commands.filter(c => /\bBODY\[(?!.*PEEK)/iu.test(c) && !/BODY\.PEEK\[/iu.test(c))).toEqual([])
    expect(imap.commands.some(c => /^EXAMINE\s+INBOX$/iu.test(c))).toBe(true)
    expect('select' in ImapClient.prototype).toBe(false)
    expect('store' in ImapClient.prototype).toBe(false)
    expect('expunge' in ImapClient.prototype).toBe(false)
    expect('delete' in ImapClient.prototype).toBe(false)
  })

  it('validates IMAP UID helpers, sequence-set compression, password scrubbing, and inactivity-reset streaming timeouts', async () => {
    expect(formatImapUidl('1734321000', 42)).toBe('imap:1734321000:42')
    expect(parseImapUidl('imap:1734321000:42', '1734321000')).toEqual({ uid: 42 })
    expect(parseImapUidl('42', '1734321000')).toEqual({ uid: 42 })
    expect(() => parseImapUidl('imap:111:42', '222')).toThrow(/UIDVALIDITY 已变化/)
    expect(() => parseImapUidl('invalid-uidl', '1734321000')).toThrow(/无效的 IMAP 邮件标识/)
    expect(compressImapSequenceSet([10, 12, 11, 5, 11, 13, 20])).toBe('5,10:13,20')

    const secretPass = 'ImapSecretPass#887766'
    const bigBody = 'A'.repeat(2400)
    const imap = await startMockImapServer({
      security: 'none',
      username: 'u@company.local',
      password: 'other-password',
      messages: [],
    })
    cleanups.push(() => imap.close())

    let authErr = ''
    try {
      await testImapConnection({
        endpoint: { host: '127.0.0.1', port: imap.port, security: 'none' },
        username: 'u@company.local',
        password: secretPass,
        allowSelfSigned: false,
      })
    } catch (error) {
      authErr = (error as Error).message
    }
    expect(authErr).toContain('认证失败')
    expect(authErr).not.toContain(secretPass)
    expect(authErr).not.toContain(Buffer.from(secretPass).toString('base64'))

    // Slow chunked delivery: total transfer (~240ms) exceeds idleTimeoutMs (120ms),
    // but each chunk arrives every 25ms -> inactivity timer resets cleanly and succeeds!
    const slowImap = await startMockImapServer({
      security: 'none',
      username: 'u@company.local',
      password: 'ok',
      messages: [{
        uid: 7,
        raw: `From: a@b.com\r\nTo: u@company.local\r\nSubject: Slow\r\n\r\n${bigBody}`,
      }],
      fetchChunkBytes: 256,
      fetchChunkDelayMs: 25,
    })
    cleanups.push(() => slowImap.close())
    const fetched = await withImapSession(
      {
        endpoint: { host: '127.0.0.1', port: slowImap.port, security: 'none' },
        username: 'u@company.local',
        password: 'ok',
        allowSelfSigned: false,
        idleTimeoutMs: 120,
        maxCommandMs: 5_000,
      },
      undefined,
      client => client.fetchMessageByUid(7),
    )
    expect(fetched?.raw.toString('utf8')).toContain(bigBody)
  })

  it('fixes eYou POP3 regressions: sends STAT on login, never falls back from TOP to RETR, classifies IN-USE lock separately, and resets RETR idle timer', async () => {
    const rawMsg = 'From: hytz@corp.local\r\nTo: wangyb@corp.local\r\nSubject: Meeting\r\nDate: Wed, 16 Dec 2026 13:29:00 +0800\r\n\r\n' + 'X'.repeat(2400)

    // 1. eYou requires STAT before RETR + rejects TOP -> RETR(1) works without STAT first error,
    //    while topHeaders(1) fails explicitly with IMAP guidance and NEVER issues RETR!
    const eyouPop3 = await startMockPop3Server({
      security: 'none',
      username: 'wangyb@corp.local',
      password: 'ok',
      messages: [{ uidl: 'eyou-1', raw: rawMsg }],
      requireStatBeforeRetr: true,
      supportTop: false,
    })
    cleanups.push(() => eyouPop3.close())

    const retried = await withPop3Session(
      {
        endpoint: { host: '127.0.0.1', port: eyouPop3.port, security: 'none' },
        username: 'wangyb@corp.local',
        password: 'ok',
        allowSelfSigned: false,
      },
      undefined,
      client => client.retr(1),
    )
    expect(retried.toString('utf8')).toContain('Meeting')
    expect(eyouPop3.commands.slice(0, 4)).toEqual(['USER wangyb@corp.local', 'PASS [MASKED]', 'STAT', 'RETR 1'])

    const cmdCountBeforeTop = eyouPop3.commands.length
    await expect(withPop3Session(
      {
        endpoint: { host: '127.0.0.1', port: eyouPop3.port, security: 'none' },
        username: 'wangyb@corp.local',
        password: 'ok',
        allowSelfSigned: false,
      },
      undefined,
      client => client.topHeaders(1),
    )).rejects.toThrow(/不支持 TOP[\s\S]*IMAP/)
    const cmdsDuringTop = eyouPop3.commands.slice(cmdCountBeforeTop)
    expect(cmdsDuringTop.filter(c => c.startsWith('RETR'))).toEqual([])

    // 2. Exclusive lock error `-ERR [IN-USE]` on PASS MUST NOT be misclassified as password auth failure!
    const lockedPop3 = await startMockPop3Server({
      security: 'none',
      username: 'wangyb@corp.local',
      password: 'ok',
      messages: [],
      rejectPassMessage: '[IN-USE] Maildrop already locked',
    })
    cleanups.push(() => lockedPop3.close())
    let lockErr: unknown
    try {
      await testPop3Connection({
        endpoint: { host: '127.0.0.1', port: lockedPop3.port, security: 'none' },
        username: 'wangyb@corp.local',
        password: 'ok',
        allowSelfSigned: false,
      })
    } catch (error) {
      lockErr = error
    }
    expect(lockErr).toBeInstanceOf(Pop3Error)
    expect((lockErr as Pop3Error).code).toBe('email/mailbox-locked')
    expect((lockErr as Pop3Error).message).toContain('占用锁定')
    expect((lockErr as Pop3Error).message).not.toContain('认证失败')

    // 3. Slow chunked POP3 RETR succeeds when total duration > idleTimeoutMs as long as chunks keep flowing
    const slowPop3 = await startMockPop3Server({
      security: 'none',
      username: 'wangyb@corp.local',
      password: 'ok',
      messages: [{ uidl: 'slow-1', raw: rawMsg }],
      retrChunkBytes: 256,
      retrChunkDelayMs: 25,
    })
    cleanups.push(() => slowPop3.close())
    const slowData = await withPop3Session(
      {
        endpoint: { host: '127.0.0.1', port: slowPop3.port, security: 'none' },
        username: 'wangyb@corp.local',
        password: 'ok',
        allowSelfSigned: false,
        idleTimeoutMs: 120,
        maxRetrMs: 5_000,
      },
      undefined,
      client => client.retr(1),
    )
    expect(slowData.toString('utf8')).toContain('X'.repeat(2400))
  })
})

describe('workspace attachment boundary & TOCTOU verification', () => {
  it('enforces workspace confinement, symlink escape rejection, size/count caps, and TOCTOU SHA-256 check', async () => {
    const workspace = await tempDir('tp-email-ws-')
    const outside = await tempDir('tp-email-outside-')
    const insideFile = join(workspace, 'report.txt')
    const outsideFile = join(outside, 'secret.txt')
    await writeFile(insideFile, 'original-content', 'utf8')
    await writeFile(outsideFile, 'outside-secret', 'utf8')
    await symlink(outsideFile, join(workspace, 'escape-link.txt'))

    await expect(prepareWorkspaceAttachments(workspace, ['/etc/passwd'])).rejects.toThrow(/相对路径/)
    await expect(prepareWorkspaceAttachments(workspace, ['../secret.txt'])).rejects.toThrow(/超出当前工作区/)
    await expect(prepareWorkspaceAttachments(workspace, ['escape-link.txt'])).rejects.toThrow(/指向工作区外部/)

    // Too many attachments (>10)
    const many = Array.from({ length: MAX_SEND_ATTACHMENT_COUNT + 1 }, (_, i) => `f${i}.txt`)
    await expect(prepareWorkspaceAttachments(workspace, many)).rejects.toThrow(/最多添加 10 个附件/)

    // Single attachment > 15 MiB
    const huge = join(workspace, 'huge.bin')
    await writeFile(huge, Buffer.alloc(MAX_SEND_ATTACHMENT_BYTES + 1, 0x41))
    await expect(prepareWorkspaceAttachments(workspace, ['huge.bin'])).rejects.toThrow(/15 MB 上限/)

    // Valid prepare + TOCTOU tamper detection
    const prepared = await prepareWorkspaceAttachments(workspace, ['report.txt'])
    expect(prepared).toHaveLength(1)
    expect(prepared[0]?.path).toBe('report.txt')
    const okLoaded = await readVerifiedAttachments(workspace, prepared)
    expect(okLoaded[0]?.content.toString('utf8')).toBe('original-content')

    // Tamper file between confirmation and transmit -> MUST block!
    await writeFile(insideFile, 'tampered-content', 'utf8')
    await expect(readVerifiedAttachments(workspace, prepared)).rejects.toThrow(/修改|不一致/)

    // Download boundaries: reject > 20 MiB, reject traversal, reject overwrite, auto-suffix default dir
    await expect(saveWorkspaceAttachment(workspace, undefined, 'big.bin', Buffer.alloc(MAX_DOWNLOAD_ATTACHMENT_BYTES + 1))).rejects.toThrow(/20 MB/)
    await expect(saveWorkspaceAttachment(workspace, '../evil.txt', 'a.txt', Buffer.from('hi'))).rejects.toThrow(/超出当前工作区/)
    await expect(saveWorkspaceAttachment(workspace, 'report.txt', 'report.txt', Buffer.from('hi'))).rejects.toThrow(/已存在/)

    // Symlinked parent directory escape on download
    await mkdir(join(outside, 'drop'), { recursive: true })
    await symlink(join(outside, 'drop'), join(workspace, 'linked-dir'))
    await expect(saveWorkspaceAttachment(workspace, 'linked-dir/a.txt', 'a.txt', Buffer.from('hi'))).rejects.toThrow(/符号链接|工作区外/)

    const saved1 = await saveWorkspaceAttachment(workspace, undefined, '../../发票.pdf', Buffer.from('pdf-1'))
    const saved2 = await saveWorkspaceAttachment(workspace, undefined, '../../发票.pdf', Buffer.from('pdf-2'))
    expect(saved1.relativePath).toBe('email-attachments/发票.pdf')
    expect(saved2.relativePath).toBe('email-attachments/发票-1.pdf')
    expect(await readFile(saved1.absolutePath, 'utf8')).toBe('pdf-1')
    expect(await readFile(saved2.absolutePath, 'utf8')).toBe('pdf-2')
  })
})
