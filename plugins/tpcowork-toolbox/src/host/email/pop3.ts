/**
 * Strictly read-only POP3 client over Node built-in `net`/`tls` (RFC 1939 + RFC 2595 STLS).
 *
 * Security invariants:
 * - Physically implements ONLY read-only commands: CAPA, STLS, USER, PASS, STAT, LIST, UIDL,
 *   TOP, RETR, QUIT. Never issues DELE or RSET.
 * - Enforces connect/command/overall timeouts and `AbortSignal`, destroying sockets on abort.
 * - Enforces hard byte caps on multiline responses to prevent OOM on oversized messages.
 * - Scrubs password plaintext and its Base64 form from every thrown error message.
 */
import net from 'node:net'
import tls from 'node:tls'
import type { EmailServerEndpoint } from '../../contracts/email.ts'
import { maskSecrets } from '../../../../tpcowork-diagnostics/src/mask-secrets.ts'

export const POP3_CONNECT_TIMEOUT_MS = 15_000
export const POP3_COMMAND_TIMEOUT_MS = 15_000
export const POP3_IDLE_TIMEOUT_MS = 20_000
export const POP3_RETR_MAX_MS = 120_000
export const POP3_MAX_HEADER_BYTES = 64 * 1024
export const POP3_MAX_MESSAGE_BYTES = 25 * 1024 * 1024
export const POP3_MAX_LIST_BYTES = 8 * 1024 * 1024

export interface Pop3ConnectionConfig {
  endpoint: EmailServerEndpoint
  username: string
  password: string
  allowSelfSigned: boolean
  connectTimeoutMs?: number
  commandTimeoutMs?: number
  idleTimeoutMs?: number
  maxRetrMs?: number
}

export interface Pop3MessageEntry {
  seq: number
  uidl?: string
  size: number
}

export class Pop3Error extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'Pop3Error'
  }
}

export function scrubEmailSecret(raw: string, password: string): string {
  let text = raw
  if (password && password.length > 0) {
    text = text.replaceAll(password, '[REDACTED]')
    const b64 = Buffer.from(password, 'utf8').toString('base64')
    if (b64.length >= 4) text = text.replaceAll(b64, '[REDACTED]')
  }
  return maskSecrets(text)
}

function classifyNetworkError(error: unknown, endpoint: EmailServerEndpoint, password: string): Pop3Error {
  if (error instanceof Pop3Error) return error
  const err = error as NodeJS.ErrnoException & { code?: string; message?: string }
  const code = typeof err?.code === 'string' ? err.code : ''
  const detail = scrubEmailSecret(err?.message ?? String(error), password)
  if (code === 'ABORT_ERR' || /abort/iu.test(detail)) {
    return new Pop3Error('email/aborted', '邮箱操作已取消。')
  }
  if (code === 'ETIMEDOUT' || /timed out|timeout/iu.test(detail)) {
    return new Pop3Error('email/timeout', `连接 POP3 服务器 ${endpoint.host}:${endpoint.port} 超时，请检查服务器地址、端口及网络连通性。`)
  }
  if (/DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID/u.test(code)
    || /self[- ]signed|certificate|unable to verify/iu.test(detail)) {
    return new Pop3Error('email/tls-cert-error', `POP3 服务器 TLS 证书校验失败（${endpoint.host}:${endpoint.port}），请检查公司网络与邮件服务器证书状态。`)
  }
  if (code === 'ECONNREFUSED') {
    return new Pop3Error('email/connection-refused', `POP3 服务器拒绝连接（${endpoint.host}:${endpoint.port}），请确认端口与加密方式设置正确。`)
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new Pop3Error('email/host-not-found', `无法解析 POP3 服务器地址：${endpoint.host}。`)
  }
  if (/wrong version number|SSL routines|tls/iu.test(detail)) {
    return new Pop3Error('email/tls-handshake-failed', `POP3 TLS 握手失败（${endpoint.host}:${endpoint.port}），请核对加密方式（SSL/TLS、STARTTLS、无加密）与端口是否匹配。`)
  }
  return new Pop3Error('email/pop3-error', `POP3 通信失败（${endpoint.host}:${endpoint.port}）：${detail}`)
}

function assertSingleLineParam(label: string, value: string): void {
  if (/[\r\n\0]/u.test(value)) {
    throw new Pop3Error('email/invalid-param', `${label} 包含非法控制字符。`)
  }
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

class SocketBufferReader {
  private chunks: Buffer[] = []
  private totalBuffered = 0
  private closedError: Error | undefined
  private waiter: (() => void) | undefined

  constructor(private socket: net.Socket | tls.TLSSocket) {
    this.attach(socket)
  }

  private readonly onData = (chunk: Buffer) => {
    this.chunks.push(chunk)
    this.totalBuffered += chunk.length
    this.wake()
  }

  private readonly onError = (error: Error) => {
    this.closedError ??= error
    this.wake()
  }

  private readonly onClose = () => {
    this.closedError ??= new Error('POP3 connection closed unexpectedly')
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
    this.chunks = []
    this.totalBuffered = 0
    this.closedError = undefined
    this.attach(next)
  }

  private wake(): void {
    const fn = this.waiter
    this.waiter = undefined
    fn?.()
  }

  private flatten(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0)
    if (this.chunks.length === 1) return this.chunks[0]!
    const merged = Buffer.concat(this.chunks, this.totalBuffered)
    this.chunks = [merged]
    return merged
  }

  private consume(length: number): Buffer {
    const buf = this.flatten()
    const head = buf.subarray(0, length)
    const rest = buf.subarray(length)
    this.chunks = rest.length > 0 ? [rest] : []
    this.totalBuffered = rest.length
    return head
  }

  private async waitMore(idleTimeoutMs: number, overallDeadlineMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Pop3Error('email/aborted', '邮箱操作已取消。')
    if (this.closedError) throw this.closedError
    const remainingOverall = overallDeadlineMs - Date.now()
    if (remainingOverall <= 0) throw new Pop3Error('email/timeout', 'POP3 响应超时。')
    const waitMs = Math.min(idleTimeoutMs, remainingOverall)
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
      const onAbort = () => done(() => reject(new Pop3Error('email/aborted', '邮箱操作已取消。')))
      const timer = setTimeout(() => {
        done(() => reject(new Pop3Error('email/timeout', 'POP3 响应超时。')))
      }, waitMs)
      this.waiter = onData
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  async readLine(idleTimeoutMs: number, overallDeadlineMs: number, maxLineBytes: number, signal?: AbortSignal): Promise<Buffer> {
    while (true) {
      const buf = this.flatten()
      const idx = buf.indexOf(0x0a) // '\n'
      if (idx >= 0) {
        if (idx + 1 > maxLineBytes) {
          throw new Pop3Error('email/protocol-error', 'POP3 响应行过长。')
        }
        const raw = this.consume(idx + 1)
        const end = raw.length >= 2 && raw[raw.length - 2] === 0x0d ? raw.length - 2 : raw.length - 1
        return raw.subarray(0, end)
      }
      if (buf.length > maxLineBytes) {
        throw new Pop3Error('email/protocol-error', 'POP3 响应行过长。')
      }
      await this.waitMore(idleTimeoutMs, overallDeadlineMs, signal)
    }
  }

  /** Read POP3 dot-terminated multiline payload with dot-unstuffing, strict byte cap, and inactivity-reset timeout. */
  async readMultiline(idleTimeoutMs: number, overallDeadlineMs: number, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    const out: Buffer[] = []
    let total = 0
    const crlf = Buffer.from('\r\n')
    while (true) {
      const line = await this.readLine(idleTimeoutMs, overallDeadlineMs, Math.min(maxBytes + 2, 1024 * 1024), signal)
      if (line.length === 1 && line[0] === 0x2e) {
        return Buffer.concat(out, total)
      }
      const unstuffed = line.length >= 2 && line[0] === 0x2e && line[1] === 0x2e
        ? line.subarray(1)
        : line
      const nextSize = total + unstuffed.length + 2
      if (nextSize > maxBytes) {
        throw new Pop3Error(
          'email/message-too-large',
          `邮件内容超出大小限制（上限 ${Math.round(maxBytes / (1024 * 1024))} MB），请使用常规邮箱客户端查看。`,
        )
      }
      out.push(unstuffed, crlf)
      total = nextSize
    }
  }
}

export class Pop3Client {
  private socket: net.Socket | tls.TLSSocket | undefined
  private reader: SocketBufferReader | undefined
  private readonly connectTimeoutMs: number
  private readonly commandTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly maxRetrMs: number

  constructor(private readonly config: Pop3ConnectionConfig) {
    this.connectTimeoutMs = config.connectTimeoutMs ?? POP3_CONNECT_TIMEOUT_MS
    this.commandTimeoutMs = config.commandTimeoutMs ?? POP3_COMMAND_TIMEOUT_MS
    this.idleTimeoutMs = config.idleTimeoutMs ?? POP3_IDLE_TIMEOUT_MS
    this.maxRetrMs = config.maxRetrMs ?? POP3_RETR_MAX_MS
  }

  private deadline(ms = this.commandTimeoutMs): number {
    return Date.now() + ms
  }

  private async openSocket(signal?: AbortSignal): Promise<net.Socket | tls.TLSSocket> {
    const { endpoint, allowSelfSigned } = this.config
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Pop3Error('email/aborted', '邮箱操作已取消。'))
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
        finish(() => reject(new Pop3Error('email/aborted', '邮箱操作已取消。')))
      }
      const timer = setTimeout(() => {
        socket.destroy()
        finish(() => reject(new Pop3Error('email/timeout', `连接 POP3 服务器 ${endpoint.host}:${endpoint.port} 超时。`)))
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
        finish(() => reject(new Pop3Error('email/aborted', '邮箱操作已取消。')))
      }
      const timer = setTimeout(() => {
        tlsSocket.destroy()
        finish(() => reject(new Pop3Error('email/timeout', 'POP3 STARTTLS 握手超时。')))
      }, this.connectTimeoutMs)
      tlsSocket.once('secureConnect', onSecure)
      tlsSocket.once('error', onError)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    this.socket = upgraded
    this.reader?.replaceSocket(upgraded)
  }

  private async writeCommand(line: string): Promise<void> {
    const socket = this.socket
    if (!socket || socket.destroyed) {
      throw new Pop3Error('email/disconnected', 'POP3 连接已断开。')
    }
    await new Promise<void>((resolve, reject) => {
      socket.write(`${line}\r\n`, 'utf8', error => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  private async commandSingle(line: string, signal?: AbortSignal): Promise<string> {
    if (!this.reader) throw new Pop3Error('email/disconnected', 'POP3 尚未连接。')
    await this.writeCommand(line)
    const statusLine = (await this.reader.readLine(this.commandTimeoutMs, this.deadline(), 4096, signal)).toString('utf8')
    if (!statusLine.startsWith('+OK')) {
      const safe = scrubEmailSecret(statusLine.replace(/^-ERR\s*/iu, '').trim(), this.config.password)
      throw new Pop3Error('email/pop3-rejected', safe || 'POP3 服务器拒绝了请求。')
    }
    return statusLine.slice(3).trim()
  }

  private async commandMultiline(
    line: string,
    maxBytes: number,
    signal?: AbortSignal,
    opts?: { idleTimeoutMs?: number; maxMs?: number },
  ): Promise<Buffer> {
    if (!this.reader) throw new Pop3Error('email/disconnected', 'POP3 尚未连接。')
    await this.writeCommand(line)
    const idleTimeoutMs = opts?.idleTimeoutMs ?? this.idleTimeoutMs
    const overallDeadline = this.deadline(opts?.maxMs ?? this.maxRetrMs)
    const statusLine = (await this.reader.readLine(idleTimeoutMs, overallDeadline, 4096, signal)).toString('utf8')
    if (!statusLine.startsWith('+OK')) {
      const safe = scrubEmailSecret(statusLine.replace(/^-ERR\s*/iu, '').trim(), this.config.password)
      throw new Pop3Error('email/pop3-rejected', safe || 'POP3 服务器拒绝了请求。')
    }
    return this.reader.readMultiline(idleTimeoutMs, overallDeadline, maxBytes, signal)
  }

  /** Connect, optionally upgrade with STLS, authenticate via USER/PASS, and initialize state with STAT. */
  async connectAndLogin(signal?: AbortSignal): Promise<void> {
    assertSingleLineParam('邮箱登录账号', this.config.username)
    assertSingleLineParam('邮箱密码', this.config.password)
    try {
      const socket = await this.openSocket(signal)
      this.socket = socket
      this.reader = new SocketBufferReader(socket)
      const greeting = (await this.reader.readLine(this.commandTimeoutMs, this.deadline(), 4096, signal)).toString('utf8')
      if (!greeting.startsWith('+OK')) {
        throw new Pop3Error('email/protocol-error', 'POP3 服务器未返回有效的欢迎响应。')
      }
      if (this.config.endpoint.security === 'starttls') {
        try {
          await this.commandSingle('STLS', signal)
        } catch {
          throw new Pop3Error('email/starttls-unsupported', 'POP3 服务器不支持 STARTTLS，请尝试切换为 SSL/TLS 或无加密。')
        }
        await this.upgradeStartTls(signal)
      }
      try {
        await this.commandSingle(`USER ${this.config.username}`, signal)
        await this.commandSingle(`PASS ${this.config.password}`, signal)
      } catch (error) {
        if (error instanceof Pop3Error && error.code === 'email/pop3-rejected') {
          if (/\[in-use\]|maildrop.*lock|already\s+locked|mailbox.*locked|busy|too many|try again/iu.test(error.message)) {
            throw new Pop3Error('email/mailbox-locked', `POP3 邮箱当前被其他连接占用锁定，请稍后重试（${error.message}）。`)
          }
          throw new Pop3Error('email/auth-failed', 'POP3 邮箱认证失败，请检查邮箱地址、登录账号和密码/授权码。')
        }
        throw error
      }
      // Strict POP3 servers (such as eYou MUA) require STAT before RETR/TOP in TRANSACTION state.
      await this.commandSingle('STAT', signal)
    } catch (error) {
      this.destroy()
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Read mailbox message count and total octets (`STAT`). */
  async stat(signal?: AbortSignal): Promise<{ count: number; octets: number }> {
    try {
      const reply = await this.commandSingle('STAT', signal)
      const match = /^(\d+)\s+(\d+)/u.exec(reply)
      if (!match) return { count: 0, octets: 0 }
      return { count: Number(match[1]), octets: Number(match[2]) }
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Return all mailbox entries via `LIST` + optional `UIDL` (gracefully tolerating servers without UIDL). */
  async listMessages(signal?: AbortSignal): Promise<{ entries: Pop3MessageEntry[]; uidlSupported: boolean }> {
    try {
      const listRaw = (await this.commandMultiline('LIST', POP3_MAX_LIST_BYTES, signal)).toString('utf8')
      const sizes = new Map<number, number>()
      for (const line of listRaw.split(/\r?\n/u)) {
        const match = /^\s*(\d+)\s+(\d+)/u.exec(line)
        if (match) sizes.set(Number(match[1]), Number(match[2]))
      }
      let uidlSupported = true
      const uidls = new Map<number, string>()
      try {
        const uidlRaw = (await this.commandMultiline('UIDL', POP3_MAX_LIST_BYTES, signal)).toString('utf8')
        for (const line of uidlRaw.split(/\r?\n/u)) {
          const match = /^\s*(\d+)\s+(\S+)/u.exec(line)
          if (match) uidls.set(Number(match[1]), match[2]!)
        }
      } catch (error) {
        if (error instanceof Pop3Error && error.code === 'email/pop3-rejected') {
          uidlSupported = false
        } else {
          throw error
        }
      }
      const entries: Pop3MessageEntry[] = [...sizes.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([seq, size]) => {
          const uidl = uidls.get(seq)
          return { seq, size, ...(uidl ? { uidl } : {}) }
        })
      return { entries, uidlSupported }
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /**
   * Fetch headers only for one message (`TOP seq 0`).
   * Never falls back to full-message `RETR`: pop-once servers (e.g. eYou) hide/drain
   * RETR-fetched messages from subsequent POP3 sessions even without `DELE`.
   */
  async topHeaders(seq: number, signal?: AbortSignal): Promise<Buffer> {
    if (!Number.isInteger(seq) || seq < 1) throw new Pop3Error('email/invalid-seq', '无效的邮件序号。')
    try {
      return await this.commandMultiline(`TOP ${seq} 0`, POP3_MAX_HEADER_BYTES, signal, {
        idleTimeoutMs: this.commandTimeoutMs,
        maxMs: this.commandTimeoutMs,
      })
    } catch (error) {
      if (error instanceof Pop3Error && error.code === 'email/pop3-rejected') {
        throw new Pop3Error(
          'email/pop3-top-unsupported',
          `当前 POP3 服务器不支持 TOP 仅拉取邮件头（${error.message}）。为避免自动回退全量 RETR 触发服务端“收取即出队”导致邮件从 POP3 视图消失，已中止列表扫描；建议改用只读 IMAP 收信配置。`,
        )
      }
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Fetch one complete raw RFC 5322 message (`RETR seq`) under a strict byte ceiling and inactivity timeout. */
  async retr(seq: number, signal?: AbortSignal, maxBytes = POP3_MAX_MESSAGE_BYTES): Promise<Buffer> {
    if (!Number.isInteger(seq) || seq < 1) throw new Pop3Error('email/invalid-seq', '无效的邮件序号。')
    try {
      return await this.commandMultiline(`RETR ${seq}`, maxBytes, signal, {
        idleTimeoutMs: this.idleTimeoutMs,
        maxMs: this.maxRetrMs,
      })
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Gracefully send QUIT and close socket. */
  async quit(): Promise<void> {
    try {
      if (this.socket && !this.socket.destroyed && this.reader) {
        await this.commandSingle('QUIT').catch(() => undefined)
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

/** Run one read-only POP3 session and guarantee socket cleanup. */
export async function withPop3Session<T>(
  config: Pop3ConnectionConfig,
  signal: AbortSignal | undefined,
  work: (client: Pop3Client) => Promise<T>,
): Promise<T> {
  const client = new Pop3Client(config)
  const onAbort = () => client.destroy()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await client.connectAndLogin(signal)
    return await work(client)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await client.quit().catch(() => client.destroy())
  }
}

/** Read-only POP3 connectivity test (`USER` + `PASS` + `STAT` + `QUIT`). */
export async function testPop3Connection(
  config: Pop3ConnectionConfig,
  signal?: AbortSignal,
): Promise<{ messageCount: number }> {
  return withPop3Session(config, signal, async client => {
    const info = await client.stat(signal)
    return { messageCount: info.count }
  })
}
