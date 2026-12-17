/**
 * Strictly read-only IMAP4rev1 client over Node built-in `net`/`tls` (RFC 3501 + RFC 2595 STARTTLS).
 *
 * Security & protocol invariants:
 * - Physically implements ONLY read-only commands: CAPABILITY, STARTTLS, LOGIN, EXAMINE INBOX,
 *   UID SEARCH, UID FETCH / FETCH (exclusively `BODY.PEEK[...]`), LOGOUT.
 * - Never issues SELECT, STORE, EXPUNGE, DELETE, APPEND, COPY, MOVE, or non-PEEK BODY fetches,
 *   guaranteeing zero server-side state mutation (no `\Seen` flag changes, no pop-once draining).
 * - Parses IMAP `{N}\r\n<exact-N-bytes>` literals strictly at the raw Buffer byte level so binary,
 *   UTF-8, GBK/GB18030, and multi-line Base64 attachments never corrupt protocol framing.
 * - Uses inactivity-reset read timeouts capped by an overall command deadline so large messages
 *   (up to 25 MiB) do not time out prematurely while stalled connections still fail cleanly.
 * - Scrubs password plaintext and its Base64 form from every thrown error message.
 */
import net from 'node:net'
import tls from 'node:tls'
import type { EmailServerEndpoint } from '../../contracts/email.ts'
import { scrubEmailSecret } from './pop3.ts'

export const IMAP_CONNECT_TIMEOUT_MS = 15_000
export const IMAP_IDLE_TIMEOUT_MS = 20_000
export const IMAP_COMMAND_MAX_MS = 120_000
export const IMAP_LOGOUT_TIMEOUT_MS = 3_000
export const IMAP_MAX_LINE_BYTES = 1024 * 1024
export const IMAP_MAX_HEADER_BYTES = 256 * 1024
export const IMAP_MAX_MESSAGE_BYTES = 25 * 1024 * 1024
export const IMAP_MAX_RESPONSE_BYTES = 32 * 1024 * 1024

const IMAP_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const IMAP_HEADER_FIELDS = 'FROM TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES MIME-VERSION CONTENT-TYPE CONTENT-DISPOSITION'

export interface ImapConnectionConfig {
  endpoint: EmailServerEndpoint
  username: string
  password: string
  allowSelfSigned: boolean
  connectTimeoutMs?: number
  idleTimeoutMs?: number
  maxCommandMs?: number
}

export interface ImapMailboxInfo {
  exists: number
  uidValidity: string
  uidNext?: number
}

export interface ImapFetchedHeader {
  seq: number
  uid: number
  size: number
  internalDateMs?: number
  rawHeaders: Buffer
}

export interface ImapFetchedMessage {
  seq: number
  uid: number
  size: number
  raw: Buffer
}

export class ImapError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ImapError'
  }
}

export function formatImapUidl(uidValidity: string, uid: number): string {
  return `imap:${uidValidity || '0'}:${uid}`
}

export function parseImapUidl(raw: string, currentUidValidity: string): { uid: number } {
  const trimmed = raw.trim()
  const scoped = /^imap:(\d+):(\d+)$/iu.exec(trimmed)
  if (scoped) {
    const validity = scoped[1]!
    const uid = Number(scoped[2])
    if (!Number.isSafeInteger(uid) || uid < 1) {
      throw new ImapError('email/invalid-uid', `无效的 IMAP 邮件标识「${trimmed}」。`)
    }
    if (currentUidValidity && currentUidValidity !== '0' && validity !== '0' && validity !== currentUidValidity) {
      throw new ImapError(
        'email/uidvalidity-changed',
        `收件箱 UIDVALIDITY 已变化（原 ${validity}，当前 ${currentUidValidity}），邮件标识已失效，请重新调用 tp_email_list 获取最新邮件列表。`,
      )
    }
    return { uid }
  }
  if (/^\d+$/u.test(trimmed)) {
    const uid = Number(trimmed)
    if (Number.isSafeInteger(uid) && uid >= 1) return { uid }
  }
  throw new ImapError(
    'email/invalid-uid',
    `无效的 IMAP 邮件标识「${trimmed}」，请传入 tp_email_list 返回的 uidl（格式 imap:<uidValidity>:<uid>）或纯数字 UID。`,
  )
}

/** Format an epoch timestamp as pure-ASCII RFC 3501 IMAP date (`DD-Mon-YYYY`, UTC). */
export function formatImapSearchDate(ms: number): string {
  const date = new Date(ms)
  const day = String(date.getUTCDate()).padStart(2, '0')
  const month = IMAP_MONTHS[date.getUTCMonth()]!
  const year = date.getUTCFullYear()
  return `${day}-${month}-${year}`
}

/** Compress positive integer UIDs/sequence numbers into RFC 3501 sequence-set ranges (`10:15,20`). */
export function compressImapSequenceSet(values: readonly number[]): string {
  const unique = [...new Set(values.filter(v => Number.isSafeInteger(v) && v >= 1))].sort((a, b) => a - b)
  if (unique.length === 0) return ''
  const ranges: string[] = []
  let start = unique[0]!
  let prev = start
  for (let i = 1; i < unique.length; i++) {
    const cur = unique[i]!
    if (cur === prev + 1) {
      prev = cur
      continue
    }
    ranges.push(start === prev ? `${start}` : `${start}:${prev}`)
    start = cur
    prev = cur
  }
  ranges.push(start === prev ? `${start}` : `${start}:${prev}`)
  return ranges.join(',')
}

function assertSingleLineParam(label: string, value: string): void {
  if (/[\r\n\0]/u.test(value)) {
    throw new ImapError('email/invalid-param', `${label} 包含非法控制字符。`)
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

function classifyNetworkError(error: unknown, endpoint: EmailServerEndpoint, password: string): ImapError {
  if (error instanceof ImapError) return error
  const err = error as NodeJS.ErrnoException & { code?: string; message?: string }
  const code = typeof err?.code === 'string' ? err.code : ''
  const detail = scrubEmailSecret(err?.message ?? String(error), password)
  if (code === 'ABORT_ERR' || /abort/iu.test(detail)) {
    return new ImapError('email/aborted', '邮箱操作已取消。')
  }
  if (code === 'ETIMEDOUT' || /timed out|timeout/iu.test(detail)) {
    return new ImapError('email/timeout', `连接 IMAP 服务器 ${endpoint.host}:${endpoint.port} 超时，请检查服务器地址、端口及网络连通性。`)
  }
  if (/DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID/u.test(code)
    || /self[- ]signed|certificate|unable to verify/iu.test(detail)) {
    return new ImapError('email/tls-cert-error', `IMAP 服务器 TLS 证书校验失败（${endpoint.host}:${endpoint.port}），请检查公司网络与邮件服务器证书状态。`)
  }
  if (code === 'ECONNREFUSED') {
    return new ImapError('email/connection-refused', `IMAP 服务器拒绝连接（${endpoint.host}:${endpoint.port}），请确认端口与加密方式设置正确。`)
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new ImapError('email/host-not-found', `无法解析 IMAP 服务器地址：${endpoint.host}。`)
  }
  if (/wrong version number|SSL routines|tls/iu.test(detail)) {
    return new ImapError('email/tls-handshake-failed', `IMAP TLS 握手失败（${endpoint.host}:${endpoint.port}），请核对加密方式（SSL/TLS、STARTTLS、无加密）与端口是否匹配。`)
  }
  return new ImapError('email/imap-error', `IMAP 通信失败（${endpoint.host}:${endpoint.port}）：${detail}`)
}

interface ImapResponseFrame {
  /** Protocol text with each raw literal replaced by `\0LIT:<index>\0`. */
  text: string
  /** Raw byte payloads in appearance order, never decoded as UTF-8 during framing. */
  literals: Buffer[]
}

/**
 * Byte-oriented socket reader supporting exact-byte IMAP `{N}` literals and
 * inactivity-reset read timeouts capped by an overall command deadline.
 */
class ImapSocketReader {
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
    this.closedError ??= new Error('IMAP connection closed unexpectedly')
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
    if (signal?.aborted) throw new ImapError('email/aborted', '邮箱操作已取消。')
    if (this.closedError) throw this.closedError
    const remainingOverall = overallDeadlineMs - Date.now()
    if (remainingOverall <= 0) throw new ImapError('email/timeout', 'IMAP 响应超时。')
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
      const onAbort = () => done(() => reject(new ImapError('email/aborted', '邮箱操作已取消。')))
      const timer = setTimeout(() => {
        done(() => reject(new ImapError('email/timeout', 'IMAP 响应超时。')))
      }, waitMs)
      this.waiter = onData
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  async readLine(
    idleTimeoutMs: number,
    overallDeadlineMs: number,
    maxLineBytes: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    while (true) {
      const buf = this.flatten()
      const idx = buf.indexOf(0x0a) // '\n'
      if (idx >= 0) {
        if (idx + 1 > maxLineBytes) {
          throw new ImapError('email/protocol-error', 'IMAP 响应行过长。')
        }
        const raw = this.consume(idx + 1)
        const end = raw.length >= 2 && raw[raw.length - 2] === 0x0d ? raw.length - 2 : raw.length - 1
        return raw.subarray(0, end)
      }
      if (buf.length > maxLineBytes) {
        throw new ImapError('email/protocol-error', 'IMAP 响应行过长。')
      }
      await this.waitMore(idleTimeoutMs, overallDeadlineMs, signal)
    }
  }

  async readExactBytes(
    length: number,
    idleTimeoutMs: number,
    overallDeadlineMs: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if (length === 0) return Buffer.alloc(0)
    while (this.totalBuffered < length) {
      await this.waitMore(idleTimeoutMs, overallDeadlineMs, signal)
    }
    return Buffer.from(this.consume(length))
  }

  /**
   * Read one logical IMAP response frame, stitching `{<N>}\r\n<exact N bytes>` literals
   * directly from the raw byte stream without splitting or re-encoding literal contents.
   */
  async readFrame(
    idleTimeoutMs: number,
    overallDeadlineMs: number,
    maxLiteralBytes: number,
    maxFrameBytes: number,
    signal?: AbortSignal,
  ): Promise<ImapResponseFrame> {
    const parts: string[] = []
    const literals: Buffer[] = []
    let frameBytes = 0

    while (true) {
      const lineBuf = await this.readLine(idleTimeoutMs, overallDeadlineMs, IMAP_MAX_LINE_BYTES, signal)
      frameBytes += lineBuf.byteLength + 2
      if (frameBytes > maxFrameBytes) {
        throw new ImapError(
          'email/message-too-large',
          `邮件内容超出大小限制（上限 ${Math.round(maxLiteralBytes / (1024 * 1024))} MB），请使用常规邮箱客户端查看。`,
        )
      }
      const line = lineBuf.toString('latin1')
      const litMatch = /\{(\d+)\+?\}$/u.exec(line)
      if (!litMatch) {
        parts.push(line)
        return { text: parts.join(''), literals }
      }
      const litLen = Number(litMatch[1])
      if (!Number.isSafeInteger(litLen) || litLen < 0) {
        throw new ImapError('email/protocol-error', 'IMAP 响应包含非法的字节长度标记。')
      }
      if (litLen > maxLiteralBytes || frameBytes + litLen > maxFrameBytes) {
        throw new ImapError(
          'email/message-too-large',
          `邮件内容超出大小限制（上限 ${Math.round(maxLiteralBytes / (1024 * 1024))} MB），请使用常规邮箱客户端查看。`,
        )
      }
      const prefix = line.slice(0, litMatch.index)
      const data = await this.readExactBytes(litLen, idleTimeoutMs, overallDeadlineMs, signal)
      const idx = literals.length
      literals.push(data)
      frameBytes += litLen
      parts.push(prefix, `\0LIT:${idx}\0`)
    }
  }
}

type EncodedImapArg = { kind: 'quoted'; raw: string } | { kind: 'literal'; bytes: Buffer }

function encodeImapArg(value: string): EncodedImapArg {
  if (/^[\x20-\x7e]*$/u.test(value)) {
    const escaped = value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')
    return { kind: 'quoted', raw: `"${escaped}"` }
  }
  return { kind: 'literal', bytes: Buffer.from(value, 'utf8') }
}

function unescapeImapQuoted(raw: string): string {
  return raw.replace(/\\(["\\])/gu, '$1')
}

interface ParsedFetchFrame {
  seq: number
  uid?: number
  size?: number
  internalDateMs?: number
  body?: Buffer
}

function parseFetchFrame(frame: ImapResponseFrame): ParsedFetchFrame | undefined {
  const head = /^\*\s+(\d+)\s+FETCH\s+\(/iu.exec(frame.text)
  if (!head) return undefined
  const seq = Number(head[1])
  if (!Number.isSafeInteger(seq) || seq < 1) return undefined

  const uidMatch = /\bUID\s+(\d+)\b/iu.exec(frame.text)
  const sizeMatch = /\bRFC822\.SIZE\s+(\d+)\b/iu.exec(frame.text)
  const internalDateMatch = /\bINTERNALDATE\s+"([^"]+)"/iu.exec(frame.text)
  const bodyMatch = /\bBODY\[[^\]]*\](?:<\d+>)?\s+(?:\0LIT:(\d+)\0|"((?:\\.|[^"\\])*)"|NIL)/iu.exec(frame.text)

  let body: Buffer | undefined
  if (bodyMatch) {
    if (bodyMatch[1] !== undefined) {
      body = frame.literals[Number(bodyMatch[1])] ?? Buffer.alloc(0)
    } else if (bodyMatch[2] !== undefined) {
      body = Buffer.from(unescapeImapQuoted(bodyMatch[2]), 'latin1')
    } else {
      body = Buffer.alloc(0)
    }
  }

  let internalDateMs: number | undefined
  if (internalDateMatch?.[1]) {
    const parsed = Date.parse(internalDateMatch[1])
    if (Number.isFinite(parsed)) internalDateMs = parsed
  }

  return {
    seq,
    ...(uidMatch ? { uid: Number(uidMatch[1]) } : {}),
    ...(sizeMatch ? { size: Number(sizeMatch[1]) } : {}),
    ...(internalDateMs !== undefined ? { internalDateMs } : {}),
    ...(body !== undefined ? { body } : {}),
  }
}

export class ImapClient {
  private socket: net.Socket | tls.TLSSocket | undefined
  private reader: ImapSocketReader | undefined
  private tagCounter = 0
  private readonly connectTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly maxCommandMs: number

  constructor(private readonly config: ImapConnectionConfig) {
    this.connectTimeoutMs = config.connectTimeoutMs ?? IMAP_CONNECT_TIMEOUT_MS
    this.idleTimeoutMs = config.idleTimeoutMs ?? IMAP_IDLE_TIMEOUT_MS
    this.maxCommandMs = config.maxCommandMs ?? IMAP_COMMAND_MAX_MS
  }

  private nextTag(): string {
    return `A${String(++this.tagCounter).padStart(4, '0')}`
  }

  private overallDeadline(ms = this.maxCommandMs): number {
    return Date.now() + ms
  }

  private async openSocket(signal?: AbortSignal): Promise<net.Socket | tls.TLSSocket> {
    const { endpoint, allowSelfSigned } = this.config
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ImapError('email/aborted', '邮箱操作已取消。'))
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
        finish(() => reject(new ImapError('email/aborted', '邮箱操作已取消。')))
      }
      const timer = setTimeout(() => {
        socket.destroy()
        finish(() => reject(new ImapError('email/timeout', `连接 IMAP 服务器 ${endpoint.host}:${endpoint.port} 超时。`)))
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
        finish(() => reject(new ImapError('email/aborted', '邮箱操作已取消。')))
      }
      const timer = setTimeout(() => {
        tlsSocket.destroy()
        finish(() => reject(new ImapError('email/timeout', 'IMAP STARTTLS 握手超时。')))
      }, this.connectTimeoutMs)
      tlsSocket.once('secureConnect', onSecure)
      tlsSocket.once('error', onError)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    this.socket = upgraded
    this.reader?.replaceSocket(upgraded)
  }

  private async writeRaw(data: string | Buffer): Promise<void> {
    const socket = this.socket
    if (!socket || socket.destroyed) {
      throw new ImapError('email/disconnected', 'IMAP 连接已断开。')
    }
    await new Promise<void>((resolve, reject) => {
      socket.write(data, error => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  private async readUntilTagged(
    tag: string,
    opts: {
      maxLiteralBytes: number
      maxResponseBytes: number
      idleTimeoutMs?: number
      maxCommandMs?: number
      signal?: AbortSignal
    },
  ): Promise<{ untagged: ImapResponseFrame[]; status: 'OK' | 'NO' | 'BAD'; statusText: string }> {
    const reader = this.reader
    if (!reader) throw new ImapError('email/disconnected', 'IMAP 尚未连接。')
    const idleTimeoutMs = opts.idleTimeoutMs ?? this.idleTimeoutMs
    const deadline = this.overallDeadline(opts.maxCommandMs ?? this.maxCommandMs)
    const untagged: ImapResponseFrame[] = []
    let totalBytes = 0

    while (true) {
      const remainingBudget = Math.max(0, opts.maxResponseBytes - totalBytes)
      const frame = await reader.readFrame(idleTimeoutMs, deadline, opts.maxLiteralBytes, remainingBudget, opts.signal)
      totalBytes += frame.text.length + frame.literals.reduce((s, b) => s + b.byteLength, 0)
      if (totalBytes > opts.maxResponseBytes) {
        throw new ImapError(
          'email/message-too-large',
          `邮件内容超出大小限制（上限 ${Math.round(opts.maxLiteralBytes / (1024 * 1024))} MB），请使用常规邮箱客户端查看。`,
        )
      }
      if (frame.text.startsWith(`${tag} `)) {
        const rest = frame.text.slice(tag.length + 1)
        const match = /^(OK|NO|BAD)(?:\s+(.*))?$/iu.exec(rest)
        if (!match) {
          throw new ImapError('email/protocol-error', 'IMAP 服务器返回了无效的状态响应。')
        }
        return {
          untagged,
          status: match[1]!.toUpperCase() as 'OK' | 'NO' | 'BAD',
          statusText: (match[2] ?? '').trim(),
        }
      }
      if (frame.text.startsWith('* ')) {
        untagged.push(frame)
      }
    }
  }

  private async command(
    commandText: string,
    opts: {
      maxLiteralBytes?: number
      maxResponseBytes?: number
      idleTimeoutMs?: number
      maxCommandMs?: number
      signal?: AbortSignal
    } = {},
  ): Promise<{ untagged: ImapResponseFrame[]; statusText: string }> {
    const tag = this.nextTag()
    await this.writeRaw(`${tag} ${commandText}\r\n`)
    const res = await this.readUntilTagged(tag, {
      maxLiteralBytes: opts.maxLiteralBytes ?? IMAP_MAX_HEADER_BYTES,
      maxResponseBytes: opts.maxResponseBytes ?? IMAP_MAX_RESPONSE_BYTES,
      ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
      ...(opts.maxCommandMs !== undefined ? { maxCommandMs: opts.maxCommandMs } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    })
    if (res.status !== 'OK') {
      const safe = scrubEmailSecret(res.statusText, this.config.password)
      throw new ImapError('email/imap-rejected', safe || 'IMAP 服务器拒绝了请求。')
    }
    return { untagged: res.untagged, statusText: res.statusText }
  }

  /**
   * Issue `LOGIN <user> <pass>` supporting both RFC 3501 quoted strings and synchronizing
   * `{N}` literals (for non-ASCII usernames/passwords).
   */
  private async sendLogin(signal?: AbortSignal): Promise<void> {
    const reader = this.reader
    if (!reader) throw new ImapError('email/disconnected', 'IMAP 尚未连接。')
    const tag = this.nextTag()
    const userArg = encodeImapArg(this.config.username)
    const passArg = encodeImapArg(this.config.password)
    const deadline = this.overallDeadline(this.idleTimeoutMs * 2)

    const waitContinuationOrTagged = async (): Promise<{ status: 'OK' | 'NO' | 'BAD'; statusText: string } | undefined> => {
      while (true) {
        const frame = await reader.readFrame(this.idleTimeoutMs, deadline, 64 * 1024, 256 * 1024, signal)
        if (frame.text.startsWith('+')) return undefined
        if (frame.text.startsWith(`${tag} `)) {
          const rest = frame.text.slice(tag.length + 1)
          const match = /^(OK|NO|BAD)(?:\s+(.*))?$/iu.exec(rest)
          return {
            status: (match?.[1]?.toUpperCase() as 'OK' | 'NO' | 'BAD') ?? 'BAD',
            statusText: (match?.[2] ?? rest).trim(),
          }
        }
      }
    }

    const args: EncodedImapArg[] = [userArg, passArg]
    let pendingPrefix = `${tag} LOGIN`
    for (const arg of args) {
      if (arg.kind === 'quoted') {
        pendingPrefix += ` ${arg.raw}`
        continue
      }
      await this.writeRaw(`${pendingPrefix} {${arg.bytes.byteLength}}\r\n`)
      const early = await waitContinuationOrTagged()
      if (early) {
        const safe = scrubEmailSecret(early.statusText, this.config.password)
        throw new ImapError('email/imap-rejected', safe || 'IMAP 登录被拒绝。')
      }
      await this.writeRaw(arg.bytes)
      pendingPrefix = ''
    }
    await this.writeRaw(`${pendingPrefix}\r\n`)

    const res = await this.readUntilTagged(tag, {
      maxLiteralBytes: 64 * 1024,
      maxResponseBytes: 256 * 1024,
      idleTimeoutMs: this.idleTimeoutMs,
      maxCommandMs: this.idleTimeoutMs * 2,
      ...(signal ? { signal } : {}),
    })
    if (res.status !== 'OK') {
      const safe = scrubEmailSecret(res.statusText, this.config.password)
      throw new ImapError('email/imap-rejected', safe || 'IMAP 登录失败。')
    }
  }

  /** Connect, optionally upgrade with STARTTLS, inspect CAPABILITY, and LOGIN. */
  async connectAndLogin(signal?: AbortSignal): Promise<void> {
    assertSingleLineParam('邮箱登录账号', this.config.username)
    assertSingleLineParam('邮箱密码', this.config.password)
    try {
      const socket = await this.openSocket(signal)
      this.socket = socket
      this.reader = new ImapSocketReader(socket)
      const greeting = await this.reader.readFrame(
        this.idleTimeoutMs,
        this.overallDeadline(this.connectTimeoutMs),
        64 * 1024,
        256 * 1024,
        signal,
      )
      if (!/^\*\s+(?:OK|PREAUTH)\b/iu.test(greeting.text)) {
        throw new ImapError('email/protocol-error', 'IMAP 服务器未返回有效的欢迎响应。')
      }
      if (this.config.endpoint.security === 'starttls') {
        try {
          await this.command('STARTTLS', { ...(signal ? { signal } : {}) })
        } catch {
          throw new ImapError('email/starttls-unsupported', 'IMAP 服务器不支持 STARTTLS，请尝试切换为 SSL/TLS 或无加密。')
        }
        await this.upgradeStartTls(signal)
      }
      if (!/^\*\s+PREAUTH\b/iu.test(greeting.text)) {
        // Query capabilities safely (best-effort; never fatal if server ignores/limits pre-auth CAPABILITY).
        await this.command('CAPABILITY', { ...(signal ? { signal } : {}) }).catch(() => undefined)
        try {
          await this.sendLogin(signal)
        } catch (error) {
          if (error instanceof ImapError && error.code === 'email/imap-rejected') {
            if (/too many|busy|locked|in-use|unavailable|try again/iu.test(error.message)) {
              throw new ImapError('email/mailbox-busy', `IMAP 邮箱暂时繁忙或连接数受限，请稍后重试（${error.message}）。`)
            }
            throw new ImapError('email/auth-failed', 'IMAP 邮箱认证失败，请检查邮箱地址与密码（部分企业邮箱需在网页端开启 IMAP 服务）。')
          }
          throw error
        }
      }
    } catch (error) {
      this.destroy()
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Strictly read-only mailbox open (`EXAMINE INBOX`). Never issues `SELECT`. */
  async examineInbox(signal?: AbortSignal): Promise<ImapMailboxInfo> {
    try {
      const { untagged } = await this.command('EXAMINE INBOX', { ...(signal ? { signal } : {}) })
      let exists = 0
      let uidValidity = '0'
      let uidNext: number | undefined
      for (const frame of untagged) {
        const existsMatch = /^\*\s+(\d+)\s+EXISTS\b/iu.exec(frame.text)
        if (existsMatch) {
          exists = Number(existsMatch[1])
          continue
        }
        const validityMatch = /^\*\s+OK\s+\[UIDVALIDITY\s+(\d+)\]/iu.exec(frame.text)
        if (validityMatch) {
          uidValidity = validityMatch[1]!
          continue
        }
        const nextMatch = /^\*\s+OK\s+\[UIDNEXT\s+(\d+)\]/iu.exec(frame.text)
        if (nextMatch) {
          uidNext = Number(nextMatch[1])
        }
      }
      return { exists, uidValidity, ...(uidNext !== undefined ? { uidNext } : {}) }
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Run pure-ASCII `UID SEARCH` (`ALL` or `SINCE`/`BEFORE` date bounds) and return sorted ascending UIDs. */
  async uidSearch(options: { sinceDate?: string; beforeDate?: string } = {}, signal?: AbortSignal): Promise<number[]> {
    const terms: string[] = []
    if (options.sinceDate) terms.push(`SINCE ${options.sinceDate}`)
    if (options.beforeDate) terms.push(`BEFORE ${options.beforeDate}`)
    const criteria = terms.length > 0 ? terms.join(' ') : 'ALL'
    try {
      const { untagged } = await this.command(`UID SEARCH ${criteria}`, { ...(signal ? { signal } : {}) })
      const uids: number[] = []
      for (const frame of untagged) {
        const match = /^\*\s+SEARCH(?:\s+(.*))?$/iu.exec(frame.text)
        if (!match?.[1]) continue
        for (const token of match[1].trim().split(/\s+/u)) {
          if (/^\d+$/u.test(token)) {
            const num = Number(token)
            if (Number.isSafeInteger(num) && num >= 1) uids.push(num)
          }
        }
      }
      return [...new Set(uids)].sort((a, b) => a - b)
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Batch-fetch headers with `UID FETCH ... BODY.PEEK[HEADER.FIELDS (...)]` (strictly read-only). */
  async fetchHeadersByUids(uids: readonly number[], signal?: AbortSignal): Promise<ImapFetchedHeader[]> {
    const set = compressImapSequenceSet(uids)
    if (!set) return []
    try {
      const { untagged } = await this.command(
        `UID FETCH ${set} (UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (${IMAP_HEADER_FIELDS})])`,
        {
          maxLiteralBytes: IMAP_MAX_HEADER_BYTES,
          maxResponseBytes: IMAP_MAX_RESPONSE_BYTES,
          ...(signal ? { signal } : {}),
        },
      )
      return this.collectFetchedHeaders(untagged)
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Batch-fetch headers by 1-based sequence range (`FETCH start:end ... BODY.PEEK[HEADER.FIELDS (...)]`). */
  async fetchHeadersBySeqRange(startSeq: number, endSeq: number, signal?: AbortSignal): Promise<ImapFetchedHeader[]> {
    if (!Number.isInteger(startSeq) || !Number.isInteger(endSeq) || startSeq < 1 || endSeq < startSeq) {
      return []
    }
    try {
      const { untagged } = await this.command(
        `FETCH ${startSeq}:${endSeq} (UID RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS (${IMAP_HEADER_FIELDS})])`,
        {
          maxLiteralBytes: IMAP_MAX_HEADER_BYTES,
          maxResponseBytes: IMAP_MAX_RESPONSE_BYTES,
          ...(signal ? { signal } : {}),
        },
      )
      return this.collectFetchedHeaders(untagged)
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  private collectFetchedHeaders(untagged: ImapResponseFrame[]): ImapFetchedHeader[] {
    const out: ImapFetchedHeader[] = []
    for (const frame of untagged) {
      const parsed = parseFetchFrame(frame)
      if (!parsed || parsed.uid === undefined) continue
      out.push({
        seq: parsed.seq,
        uid: parsed.uid,
        size: parsed.size ?? parsed.body?.byteLength ?? 0,
        ...(parsed.internalDateMs !== undefined ? { internalDateMs: parsed.internalDateMs } : {}),
        rawHeaders: parsed.body ?? Buffer.alloc(0),
      })
    }
    return out
  }

  /** Fetch one full raw RFC 5322 message by UID via `UID FETCH <uid> (UID RFC822.SIZE BODY.PEEK[])`. */
  async fetchMessageByUid(
    uid: number,
    signal?: AbortSignal,
    maxBytes = IMAP_MAX_MESSAGE_BYTES,
  ): Promise<ImapFetchedMessage | undefined> {
    if (!Number.isSafeInteger(uid) || uid < 1) {
      throw new ImapError('email/invalid-uid', '无效的邮件 UID。')
    }
    try {
      const { untagged } = await this.command(`UID FETCH ${uid} (UID RFC822.SIZE BODY.PEEK[])`, {
        maxLiteralBytes: maxBytes,
        maxResponseBytes: maxBytes + 1024 * 1024,
        ...(signal ? { signal } : {}),
      })
      for (const frame of untagged) {
        const parsed = parseFetchFrame(frame)
        if (!parsed || parsed.body === undefined) continue
        if (parsed.uid !== undefined && parsed.uid !== uid) continue
        return {
          seq: parsed.seq,
          uid: parsed.uid ?? uid,
          size: parsed.size ?? parsed.body.byteLength,
          raw: parsed.body,
        }
      }
      return undefined
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Fetch one full raw RFC 5322 message by 1-based sequence number via `FETCH <seq> (UID RFC822.SIZE BODY.PEEK[])`. */
  async fetchMessageBySeq(
    seq: number,
    signal?: AbortSignal,
    maxBytes = IMAP_MAX_MESSAGE_BYTES,
  ): Promise<ImapFetchedMessage | undefined> {
    if (!Number.isSafeInteger(seq) || seq < 1) {
      throw new ImapError('email/invalid-seq', '无效的邮件序号。')
    }
    try {
      const { untagged } = await this.command(`FETCH ${seq} (UID RFC822.SIZE BODY.PEEK[])`, {
        maxLiteralBytes: maxBytes,
        maxResponseBytes: maxBytes + 1024 * 1024,
        ...(signal ? { signal } : {}),
      })
      for (const frame of untagged) {
        const parsed = parseFetchFrame(frame)
        if (!parsed || parsed.body === undefined) continue
        if (parsed.seq !== seq) continue
        return {
          seq: parsed.seq,
          uid: parsed.uid ?? 0,
          size: parsed.size ?? parsed.body.byteLength,
          raw: parsed.body,
        }
      }
      return undefined
    } catch (error) {
      throw classifyNetworkError(error, this.config.endpoint, this.config.password)
    }
  }

  /** Gracefully send LOGOUT and close socket. */
  async logout(): Promise<void> {
    try {
      if (this.socket && !this.socket.destroyed && this.reader) {
        await this.command('LOGOUT', {
          idleTimeoutMs: IMAP_LOGOUT_TIMEOUT_MS,
          maxCommandMs: IMAP_LOGOUT_TIMEOUT_MS,
        }).catch(() => undefined)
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

/** Run one read-only IMAP session (`LOGIN` + `EXAMINE INBOX` + `LOGOUT`) and guarantee socket cleanup. */
export async function withImapSession<T>(
  config: ImapConnectionConfig,
  signal: AbortSignal | undefined,
  work: (client: ImapClient, mailbox: ImapMailboxInfo) => Promise<T>,
): Promise<T> {
  const client = new ImapClient(config)
  const onAbort = () => client.destroy()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await client.connectAndLogin(signal)
    const mailbox = await client.examineInbox(signal)
    return await work(client, mailbox)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await client.logout().catch(() => client.destroy())
  }
}

/** Read-only IMAP connectivity test (`LOGIN` + `EXAMINE INBOX` + `LOGOUT`). */
export async function testImapConnection(
  config: ImapConnectionConfig,
  signal?: AbortSignal,
): Promise<{ messageCount: number }> {
  return withImapSession(config, signal, async (_client, mailbox) => ({
    messageCount: mailbox.exists,
  }))
}
