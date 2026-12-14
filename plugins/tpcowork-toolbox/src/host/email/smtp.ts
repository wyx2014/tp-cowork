/**
 * Standard SMTP client + RFC 5322/MIME composer over Node built-in `net`/`tls`.
 *
 * Security invariants:
 * - Strictly rejects CRLF/NUL in all header fields and envelope addresses (prevents SMTP injection).
 * - Never writes `Bcc` recipients into MIME headers (envelope `RCPT TO` only).
 * - Never logs or echoes plaintext password or Base64 auth payloads in error messages.
 * - `sendSmtpMessage` is intended to be called ONLY after Host `EmailSendConfirmQueue` approval.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import type { EmailServerEndpoint } from '../../contracts/email.ts'
import { scrubEmailSecret } from './pop3.ts'

export const SMTP_CONNECT_TIMEOUT_MS = 15_000
export const SMTP_COMMAND_TIMEOUT_MS = 20_000

export interface SmtpConnectionConfig {
  endpoint: EmailServerEndpoint
  username: string
  password: string
  allowSelfSigned: boolean
  connectTimeoutMs?: number
  commandTimeoutMs?: number
}

export interface SmtpAttachmentInput {
  filename: string
  contentType: string
  content: Buffer
}

export interface SmtpMessageInput {
  from: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  textBody: string
  inReplyTo?: string
  references?: string[]
  attachments?: SmtpAttachmentInput[]
}

export class SmtpError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'SmtpError'
  }
}

const CONTROL_CHARS_RE = /[\r\n\0]/u

function assertSafeHeaderValue(field: string, value: string): void {
  if (CONTROL_CHARS_RE.test(value)) {
    throw new SmtpError('email/header-injection', `邮件字段 ${field} 包含非法的换行或控制字符。`)
  }
}

function encodeRfc2047(text: string): string {
  if (/^[\x20-\x7e]*$/u.test(text)) return text
  // Split UTF-8 chunks safely so every encoded-word stays <= 75 chars (RFC 2047).
  const words: string[] = []
  let chunk = ''
  let chunkBytes = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (chunkBytes + chBytes > 42 && chunk.length > 0) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
      chunk = ch
      chunkBytes = chBytes
    } else {
      chunk += ch
      chunkBytes += chBytes
    }
  }
  if (chunk.length > 0) {
    words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
  }
  return words.join('\r\n ')
}

function encodeRfc2231(value: string): string {
  const bytes = Buffer.from(value, 'utf8')
  let out = ''
  for (const byte of bytes) {
    if (
      (byte >= 0x30 && byte <= 0x39) // 0-9
      || (byte >= 0x41 && byte <= 0x5a) // A-Z
      || (byte >= 0x61 && byte <= 0x7a) // a-z
      || byte === 0x2d || byte === 0x2e || byte === 0x5f // - . _
    ) {
      out += String.fromCharCode(byte)
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    }
  }
  return `UTF-8''${out}`
}

function wrapBase64(data: Buffer): string {
  const raw = data.toString('base64')
  const lines: string[] = []
  for (let i = 0; i < raw.length; i += 76) {
    lines.push(raw.slice(i, i + 76))
  }
  return lines.join('\r\n')
}

function sanitizeQuotedName(filename: string): string {
  return filename.replace(/["\\\r\n\0]/gu, '_')
}

function formatMessageId(from: string): string {
  const domain = from.split('@')[1]?.trim().replace(/[^a-zA-Z0-9.-]/gu, '') || 'tpcowork.local'
  return `<${randomUUID()}@${domain}>`
}

function normalizeMessageIdToken(id: string): string {
  const trimmed = id.trim()
  assertSafeHeaderValue('Message-ID', trimmed)
  if (!trimmed) return ''
  return trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed : `<${trimmed.replace(/[<>]/gu, '')}>`
}

/** Compose a valid RFC 5322 + MIME message (UTF-8, Base64, optional multipart/mixed attachments). */
export function buildMimeMessage(input: SmtpMessageInput): { messageId: string; raw: Buffer } {
  assertSafeHeaderValue('From', input.from)
  assertSafeHeaderValue('Subject', input.subject)
  for (const addr of [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]) {
    assertSafeHeaderValue('收件人地址', addr)
  }
  const messageId = formatMessageId(input.from)
  const headers: string[] = [
    `From: <${input.from}>`,
    `To: ${input.to.map(addr => `<${addr}>`).join(', ')}`,
  ]
  if (input.cc && input.cc.length > 0) {
    headers.push(`Cc: ${input.cc.map(addr => `<${addr}>`).join(', ')}`)
  }
  // Bcc is deliberately excluded from MIME headers (envelope RCPT TO only).
  headers.push(`Subject: ${encodeRfc2047(input.subject)}`)
  headers.push(`Date: ${new Date().toUTCString()}`)
  headers.push(`Message-ID: ${messageId}`)
  if (input.inReplyTo?.trim()) {
    const token = normalizeMessageIdToken(input.inReplyTo)
    if (token) headers.push(`In-Reply-To: ${token}`)
  }
  if (input.references && input.references.length > 0) {
    const tokens = [...new Set(input.references.map(normalizeMessageIdToken).filter(Boolean))]
    if (tokens.length > 0) headers.push(`References: ${tokens.join(' ')}`)
  }
  headers.push('MIME-Version: 1.0')

  const normalizedBody = input.textBody.replace(/\r?\n/gu, '\r\n')
  const attachments = input.attachments ?? []
  if (attachments.length === 0) {
    headers.push('Content-Type: text/plain; charset="utf-8"')
    headers.push('Content-Transfer-Encoding: base64')
    const full = `${headers.join('\r\n')}\r\n\r\n${wrapBase64(Buffer.from(normalizedBody, 'utf8'))}\r\n`
    return { messageId, raw: Buffer.from(full, 'utf8') }
  }

  const boundary = `----=_TPCowork_${randomBytes(12).toString('hex')}`
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`)

  const parts: string[] = [
    `${headers.join('\r\n')}\r\n\r\n`,
    `--${boundary}\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(Buffer.from(normalizedBody, 'utf8'))}\r\n`,
  ]
  for (const attachment of attachments) {
    assertSafeHeaderValue('附件文件名', attachment.filename)
    assertSafeHeaderValue('附件类型', attachment.contentType)
    const encodedName = encodeRfc2047(sanitizeQuotedName(attachment.filename))
    const encodedStar = encodeRfc2231(attachment.filename)
    parts.push(
      `--${boundary}\r\n`
      + `Content-Type: ${attachment.contentType}; name="${encodedName}"\r\n`
      + `Content-Disposition: attachment; filename="${encodedName}"; filename*=${encodedStar}\r\n`
      + `Content-Transfer-Encoding: base64\r\n\r\n`
      + `${wrapBase64(attachment.content)}\r\n`,
    )
  }
  parts.push(`--${boundary}--\r\n`)
  return { messageId, raw: Buffer.from(parts.join(''), 'utf8') }
}

/** Dot-stuff SMTP DATA payload per RFC 5321 section 4.5.2. */
export function dotStuffSmtpData(raw: Buffer): Buffer {
  const normalized = raw.toString('binary').replace(/\r?\n/gu, '\r\n')
  const stuffed = normalized.replace(/(^|\r\n)\./gu, '$1..')
  const tail = stuffed.endsWith('\r\n') ? '' : '\r\n'
  return Buffer.from(`${stuffed}${tail}.\r\n`, 'binary')
}

function classifySmtpError(error: unknown, endpoint: EmailServerEndpoint, password: string): SmtpError {
  if (error instanceof SmtpError) return error
  const err = error as NodeJS.ErrnoException & { code?: string; message?: string }
  const code = typeof err?.code === 'string' ? err.code : ''
  const detail = scrubEmailSecret(err?.message ?? String(error), password)
  if (code === 'ABORT_ERR' || /abort/iu.test(detail)) {
    return new SmtpError('email/aborted', '发信操作已取消。')
  }
  if (code === 'ETIMEDOUT' || /timed out|timeout/iu.test(detail)) {
    return new SmtpError('email/timeout', `连接 SMTP 服务器 ${endpoint.host}:${endpoint.port} 超时，请检查服务器地址、端口及网络连通性。`)
  }
  if (/DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID/u.test(code)
    || /self[- ]signed|certificate|unable to verify/iu.test(detail)) {
    return new SmtpError('email/tls-cert-error', `SMTP 服务器 TLS 证书校验失败（${endpoint.host}:${endpoint.port}）。如为公司内网自签名证书，请在「设置 → 办公邮箱」开启“允许内网自签名证书”。`)
  }
  if (code === 'ECONNREFUSED') {
    return new SmtpError('email/connection-refused', `SMTP 服务器拒绝连接（${endpoint.host}:${endpoint.port}），请确认端口与加密方式设置正确。`)
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new SmtpError('email/host-not-found', `无法解析 SMTP 服务器地址：${endpoint.host}。`)
  }
  if (/wrong version number|SSL routines|tls/iu.test(detail)) {
    return new SmtpError('email/tls-handshake-failed', `SMTP TLS 握手失败（${endpoint.host}:${endpoint.port}），请核对加密方式（SSL/TLS、STARTTLS、无加密）与端口是否匹配。`)
  }
  return new SmtpError('email/smtp-error', `SMTP 通信失败（${endpoint.host}:${endpoint.port}）：${detail}`)
}

function createTlsOptions(endpoint: EmailServerEndpoint, allowSelfSigned: boolean): tls.ConnectionOptions {
  const isIp = net.isIP(endpoint.host) !== 0
  return {
    host: endpoint.host,
    port: endpoint.port,
    ...(isIp ? {} : { servername: endpoint.host }),
    rejectUnauthorized: !allowSelfSigned,
  }
}

class SmtpLineReader {
  private buffer = ''
  private closedError: Error | undefined
  private waiter: (() => void) | undefined

  constructor(private socket: net.Socket | tls.TLSSocket) {
    this.attach(socket)
  }

  private readonly onData = (chunk: Buffer) => {
    this.buffer += chunk.toString('utf8')
    this.wake()
  }

  private readonly onError = (error: Error) => {
    this.closedError ??= error
    this.wake()
  }

  private readonly onClose = () => {
    this.closedError ??= new Error('SMTP connection closed unexpectedly')
    this.wake()
  }

  private attach(socket: net.Socket | tls.TLSSocket): void {
    socket.on('data', this.onData)
    socket.on('error', this.onError)
    socket.on('close', this.onClose)
  }

  detach(): void {
    this.socket.off('data', this.onData)
    this.socket.off('error', this.onError)
    this.socket.off('close', this.onClose)
  }

  replaceSocket(next: net.Socket | tls.TLSSocket): void {
    this.detach()
    this.socket = next
    this.buffer = ''
    this.closedError = undefined
    this.attach(next)
  }

  private wake(): void {
    const fn = this.waiter
    this.waiter = undefined
    fn?.()
  }

  private async readLine(deadlineMs: number, signal?: AbortSignal): Promise<string> {
    while (true) {
      const idx = this.buffer.indexOf('\n')
      if (idx >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/u, '')
        this.buffer = this.buffer.slice(idx + 1)
        return line
      }
      if (this.buffer.length > 64 * 1024) {
        throw new SmtpError('email/protocol-error', 'SMTP 响应行过长。')
      }
      if (signal?.aborted) throw new SmtpError('email/aborted', '发信操作已取消。')
      if (this.closedError) throw this.closedError
      const remaining = deadlineMs - Date.now()
      if (remaining <= 0) throw new SmtpError('email/timeout', 'SMTP 响应超时。')
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const done = (fn: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (this.waiter === onData) this.waiter = undefined
          fn()
        }
        const onData = () => done(resolve)
        const onAbort = () => done(() => reject(new SmtpError('email/aborted', '发信操作已取消。')))
        const timer = setTimeout(() => {
          done(() => reject(new SmtpError('email/timeout', 'SMTP 响应超时。')))
        }, remaining)
        this.waiter = onData
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
  }

  async readReply(deadlineMs: number, signal?: AbortSignal): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = []
    let code = 0
    while (true) {
      const line = await this.readLine(deadlineMs, signal)
      const match = /^(\d{3})([ -])(.*)$/u.exec(line)
      if (!match) {
        throw new SmtpError('email/protocol-error', 'SMTP 服务器返回了无法识别的响应。')
      }
      code = Number(match[1])
      lines.push(match[3] ?? '')
      if (match[2] === ' ') {
        return { code, lines }
      }
    }
  }
}

class SmtpSession {
  private socket: net.Socket | tls.TLSSocket | undefined
  private reader: SmtpLineReader | undefined
  private readonly connectTimeoutMs: number
  private readonly commandTimeoutMs: number
  private capabilities: string[] = []

  constructor(private readonly config: SmtpConnectionConfig) {
    this.connectTimeoutMs = config.connectTimeoutMs ?? SMTP_CONNECT_TIMEOUT_MS
    this.commandTimeoutMs = config.commandTimeoutMs ?? SMTP_COMMAND_TIMEOUT_MS
  }

  private deadline(ms = this.commandTimeoutMs): number {
    return Date.now() + ms
  }

  private async openSocket(signal?: AbortSignal): Promise<net.Socket | tls.TLSSocket> {
    const { endpoint, allowSelfSigned } = this.config
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new SmtpError('email/aborted', '发信操作已取消。'))
        return
      }
      let settled = false
      const socket = endpoint.security === 'ssl'
        ? tls.connect(createTlsOptions(endpoint, allowSelfSigned))
        : net.connect({ host: endpoint.host, port: endpoint.port })
      const event = endpoint.security === 'ssl' ? 'secureConnect' : 'connect'

      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        socket.off(event, onConnect)
        socket.off('error', onError)
      }
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        cleanup()
        fn()
      }
      const onConnect = () => finish(() => resolve(socket))
      const onError = (error: Error) => {
        socket.destroy()
        finish(() => reject(error))
      }
      const onAbort = () => {
        socket.destroy()
        finish(() => reject(new SmtpError('email/aborted', '发信操作已取消。')))
      }
      const timer = setTimeout(() => {
        socket.destroy()
        finish(() => reject(new SmtpError('email/timeout', `连接 SMTP 服务器 ${endpoint.host}:${endpoint.port} 超时。`)))
      }, this.connectTimeoutMs)
      socket.once(event, onConnect)
      socket.once('error', onError)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async upgradeStartTls(signal?: AbortSignal): Promise<void> {
    const current = this.socket
    if (!current || current instanceof tls.TLSSocket) return
    this.reader?.detach()
    const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
      let settled = false
      const tlsSocket = tls.connect({
        ...createTlsOptions(this.config.endpoint, this.config.allowSelfSigned),
        socket: current,
      })
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        tlsSocket.off('secureConnect', onSecure)
        tlsSocket.off('error', onError)
      }
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        cleanup()
        fn()
      }
      const onSecure = () => finish(() => resolve(tlsSocket))
      const onError = (error: Error) => {
        tlsSocket.destroy()
        finish(() => reject(error))
      }
      const onAbort = () => {
        tlsSocket.destroy()
        finish(() => reject(new SmtpError('email/aborted', '发信操作已取消。')))
      }
      const timer = setTimeout(() => {
        tlsSocket.destroy()
        finish(() => reject(new SmtpError('email/timeout', 'SMTP STARTTLS 握手超时。')))
      }, this.connectTimeoutMs)
      tlsSocket.once('secureConnect', onSecure)
      tlsSocket.once('error', onError)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    this.socket = upgraded
    this.reader?.replaceSocket(upgraded)
  }

  private async writeRaw(data: Buffer | string): Promise<void> {
    const socket = this.socket
    if (!socket || socket.destroyed) {
      throw new SmtpError('email/disconnected', 'SMTP 连接已断开。')
    }
    await new Promise<void>((resolve, reject) => {
      socket.write(data, error => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  private async command(line: string, expectedCodes: number[], signal?: AbortSignal): Promise<{ code: number; lines: string[] }> {
    if (!this.reader) throw new SmtpError('email/disconnected', 'SMTP 尚未连接。')
    await this.writeRaw(`${line}\r\n`)
    const reply = await this.reader.readReply(this.deadline(), signal)
    if (!expectedCodes.includes(reply.code)) {
      const safe = scrubEmailSecret(reply.lines.join(' '), this.config.password)
      throw new SmtpError('email/smtp-rejected', `SMTP 服务器返回 ${reply.code}${safe ? `：${safe}` : ''}`)
    }
    return reply
  }

  private async ehlo(signal?: AbortSignal): Promise<void> {
    const reply = await this.command('EHLO tpcowork.local', [250], signal)
    this.capabilities = reply.lines.map(line => line.toUpperCase())
  }

  private authMethods(): Set<string> {
    const methods = new Set<string>()
    for (const line of this.capabilities) {
      const match = /^AUTH(?:\s+|=)(.+)$/u.exec(line)
      if (!match) continue
      for (const token of match[1]!.split(/\s+/u)) {
        if (token) methods.add(token.toUpperCase())
      }
    }
    return methods
  }

  private async authenticate(signal?: AbortSignal): Promise<void> {
    const methods = this.authMethods()
    const preferLogin = !methods.has('PLAIN') && methods.has('LOGIN')

    const tryPlain = async () => {
      const token = Buffer.from(`\0${this.config.username}\0${this.config.password}`, 'utf8').toString('base64')
      await this.command(`AUTH PLAIN ${token}`, [235], signal)
    }

    const tryLogin = async () => {
      await this.command('AUTH LOGIN', [334], signal)
      await this.command(Buffer.from(this.config.username, 'utf8').toString('base64'), [334], signal)
      await this.command(Buffer.from(this.config.password, 'utf8').toString('base64'), [235], signal)
    }

    try {
      if (preferLogin) {
        await tryLogin()
      } else {
        try {
          await tryPlain()
        } catch (plainErr) {
          if (methods.has('LOGIN')) {
            await tryLogin()
          } else {
            throw plainErr
          }
        }
      }
    } catch (error) {
      if (error instanceof SmtpError && error.code === 'email/smtp-rejected') {
        throw new SmtpError('email/auth-failed', 'SMTP 邮箱认证失败，请检查邮箱地址、登录账号和密码/授权码。')
      }
      throw error
    }
  }

  async connectAndAuthenticate(signal?: AbortSignal): Promise<void> {
    assertSafeHeaderValue('邮箱登录账号', this.config.username)
    assertSafeHeaderValue('邮箱密码', this.config.password)
    try {
      const socket = await this.openSocket(signal)
      this.socket = socket
      this.reader = new SmtpLineReader(socket)
      const greeting = await this.reader.readReply(this.deadline(), signal)
      if (greeting.code !== 220) {
        throw new SmtpError('email/protocol-error', `SMTP 服务器未返回就绪响应（${greeting.code}）。`)
      }
      await this.ehlo(signal)
      if (this.config.endpoint.security === 'starttls') {
        if (!this.capabilities.some(line => line === 'STARTTLS' || line.startsWith('STARTTLS '))) {
          throw new SmtpError('email/starttls-unsupported', 'SMTP 服务器不支持 STARTTLS，请尝试切换为 SSL/TLS 或无加密。')
        }
        await this.command('STARTTLS', [220], signal)
        await this.upgradeStartTls(signal)
        await this.ehlo(signal)
      }
      await this.authenticate(signal)
    } catch (error) {
      this.destroy()
      throw classifySmtpError(error, this.config.endpoint, this.config.password)
    }
  }

  async transmit(input: SmtpMessageInput, signal?: AbortSignal): Promise<{ messageId: string; acceptedRecipients: string[] }> {
    try {
      const { messageId, raw } = buildMimeMessage(input)
      const recipients = [...new Set([...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])])]
      if (recipients.length === 0) {
        throw new SmtpError('email/no-recipients', '至少需要填写一个收件人邮箱地址。')
      }
      await this.command(`MAIL FROM:<${input.from}>`, [250], signal)
      for (const recipient of recipients) {
        await this.command(`RCPT TO:<${recipient}>`, [250, 251], signal)
      }
      await this.command('DATA', [354], signal)
      await this.writeRaw(dotStuffSmtpData(raw))
      const reply = await this.reader!.readReply(this.deadline(Math.max(this.commandTimeoutMs, 60_000)), signal)
      if (reply.code !== 250) {
        const safe = scrubEmailSecret(reply.lines.join(' '), this.config.password)
        throw new SmtpError('email/smtp-rejected', `邮件发送被 SMTP 服务器拒绝（${reply.code}）${safe ? `：${safe}` : ''}`)
      }
      return { messageId, acceptedRecipients: recipients }
    } catch (error) {
      throw classifySmtpError(error, this.config.endpoint, this.config.password)
    }
  }

  async quit(): Promise<void> {
    try {
      if (this.socket && !this.socket.destroyed && this.reader) {
        await this.command('QUIT', [221, 250]).catch(() => undefined)
      }
    } finally {
      this.destroy()
    }
  }

  destroy(): void {
    this.reader?.detach()
    this.reader = undefined
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy()
    }
    this.socket = undefined
  }
}

async function withSmtpSession<T>(
  config: SmtpConnectionConfig,
  signal: AbortSignal | undefined,
  work: (session: SmtpSession) => Promise<T>,
): Promise<T> {
  const session = new SmtpSession(config)
  const onAbort = () => session.destroy()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await session.connectAndAuthenticate(signal)
    return await work(session)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await session.quit().catch(() => session.destroy())
  }
}

/** Verify SMTP reachability, TLS/STARTTLS, and authentication without sending any mail. */
export async function testSmtpConnection(config: SmtpConnectionConfig, signal?: AbortSignal): Promise<void> {
  await withSmtpSession(config, signal, async () => undefined)
}

/**
 * Send one verified email message over SMTP.
 * Host internal helper — MUST only be invoked after `EmailSendConfirmQueue` returns `approved`.
 */
export async function sendSmtpMessage(
  config: SmtpConnectionConfig,
  message: SmtpMessageInput,
  signal?: AbortSignal,
): Promise<{ messageId: string; acceptedRecipients: string[] }> {
  return withSmtpSession(config, signal, session => session.transmit(message, signal))
}
