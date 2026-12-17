/**
 * In-process Mock POP3 & SMTP servers for end-to-end email protocol tests.
 * Supports SSL/TLS, STARTTLS upgrade, plaintext, ephemeral self-signed TLS certificates,
 * AUTH PLAIN & AUTH LOGIN, and full command auditing (including asserting zero POP3 DELE).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import type { EmailSecurity } from '../src/contracts/email.ts'

export interface SelfSignedCertPair {
  key: Buffer
  cert: Buffer
}

let cachedCert: SelfSignedCertPair | undefined

/** Generate an ephemeral self-signed localhost/127.0.0.1 X.509 cert in memory (never committed to repo). */
export function getEphemeralSelfSignedCert(): SelfSignedCertPair {
  if (cachedCert) return cachedCert
  const dir = mkdtempSync(join(tmpdir(), 'tp-email-cert-'))
  try {
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048',
        '-keyout', keyPath, '-out', certPath,
        '-days', '1', '-nodes',
        '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      ],
      { stdio: 'pipe' },
    )
    cachedCert = {
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
    }
    return cachedCert
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function dotStuffMultiline(raw: Buffer): Buffer {
  const text = raw.toString('latin1')
  const normalized = text.replace(/\r?\n/gu, '\r\n')
  const stuffed = normalized.replace(/(^|\r\n)\./gu, '$1..')
  const ending = stuffed.endsWith('\r\n') ? '.\r\n' : '\r\n.\r\n'
  return Buffer.from(stuffed + ending, 'latin1')
}

export interface MockPop3Message {
  uidl: string
  raw: Buffer | string
}

export interface MockPop3ServerOptions {
  security: EmailSecurity
  username: string
  password: string
  messages: MockPop3Message[]
  supportUidl?: boolean
  supportTop?: boolean
  /** Require STAT (or LIST) before RETR, reproducing eYou MUA `-ERR STAT first eYou MUA`. */
  requireStatBeforeRetr?: boolean
  /** Custom -ERR message returned on PASS (e.g. `[IN-USE] Maildrop already locked`). */
  rejectPassMessage?: string
  /** Optional chunked slow RETR delivery for inactivity timeout testing. */
  retrChunkBytes?: number
  retrChunkDelayMs?: number
  cert?: SelfSignedCertPair
}

export interface MockPop3ServerHandle {
  port: number
  commands: string[]
  close(): Promise<void>
}

export async function startMockPop3Server(options: MockPop3ServerOptions): Promise<MockPop3ServerHandle> {
  const cert = options.security === 'none' ? undefined : (options.cert ?? getEphemeralSelfSignedCert())
  const commands: string[] = []
  const sockets = new Set<net.Socket>()

  const handleSocket = (initialSocket: net.Socket, alreadyTls: boolean) => {
    let socket: net.Socket = initialSocket
    let tlsActive = alreadyTls
    let authed = false
    let statOrListSeen = false
    let pendingUser = ''
    let buffer = ''
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))

    const write = (data: string | Buffer) => {
      if (!socket.destroyed) socket.write(data)
    }

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let idx: number
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const space = line.indexOf(' ')
        const cmd = (space >= 0 ? line.slice(0, space) : line).toUpperCase()
        const arg = space >= 0 ? line.slice(space + 1) : ''
        commands.push(cmd === 'PASS' ? 'PASS [MASKED]' : line)

        if (cmd === 'CAPA') {
          const caps = ['USER', 'UIDL', 'TOP']
          if (!tlsActive && options.security === 'starttls') caps.push('STLS')
          write(`+OK Capability list follows\r\n${caps.join('\r\n')}\r\n.\r\n`)
          continue
        }
        if (cmd === 'STLS') {
          if (tlsActive || options.security !== 'starttls' || !cert) {
            write('-ERR STLS not available\r\n')
            continue
          }
          write('+OK Begin TLS negotiation\r\n')
          socket.off('data', onData)
          const tlsSocket = new tls.TLSSocket(socket, { isServer: true, key: cert.key, cert: cert.cert })
          socket = tlsSocket
          tlsActive = true
          sockets.add(tlsSocket)
          tlsSocket.on('close', () => sockets.delete(tlsSocket))
          tlsSocket.on('data', onData)
          tlsSocket.on('error', () => undefined)
          break
        }
        if (cmd === 'USER') {
          pendingUser = arg
          write('+OK User accepted\r\n')
          continue
        }
        if (cmd === 'PASS') {
          if (options.rejectPassMessage) {
            write(`-ERR ${options.rejectPassMessage}\r\n`)
          } else if (pendingUser === options.username && arg === options.password) {
            authed = true
            write('+OK Logged in\r\n')
          } else {
            write('-ERR Authentication failed\r\n')
          }
          continue
        }
        if (cmd === 'QUIT') {
          write('+OK Bye\r\n')
          socket.end()
          return
        }
        if (!authed) {
          write('-ERR Authenticate first\r\n')
          continue
        }
        if (cmd === 'STAT') {
          statOrListSeen = true
          const totalBytes = options.messages.reduce(
            (sum, m) => sum + (Buffer.isBuffer(m.raw) ? m.raw.byteLength : Buffer.byteLength(m.raw)),
            0,
          )
          write(`+OK ${options.messages.length} ${totalBytes}\r\n`)
          continue
        }
        if (cmd === 'LIST') {
          statOrListSeen = true
          const lines = options.messages.map((m, i) => {
            const len = Buffer.isBuffer(m.raw) ? m.raw.byteLength : Buffer.byteLength(m.raw)
            return `${i + 1} ${len}`
          })
          write(`+OK ${options.messages.length} messages\r\n${lines.join('\r\n')}${lines.length ? '\r\n' : ''}.\r\n`)
          continue
        }
        if (cmd === 'UIDL') {
          if (options.supportUidl === false) {
            write('-ERR UIDL unsupported\r\n')
            continue
          }
          const lines = options.messages.map((m, i) => `${i + 1} ${m.uidl}`)
          write(`+OK\r\n${lines.join('\r\n')}${lines.length ? '\r\n' : ''}.\r\n`)
          continue
        }
        if (cmd === 'TOP') {
          if (options.supportTop === false) {
            write('-ERR TOP unsupported\r\n')
            continue
          }
          const [seqStr] = arg.split(/\s+/u)
          const idxNum = Number(seqStr) - 1
          const msg = options.messages[idxNum]
          if (!msg) {
            write('-ERR No such message\r\n')
            continue
          }
          const rawBuf = Buffer.isBuffer(msg.raw) ? msg.raw : Buffer.from(msg.raw, 'utf8')
          const sep = rawBuf.indexOf('\r\n\r\n')
          const headersOnly = sep >= 0 ? rawBuf.subarray(0, sep + 4) : rawBuf
          write('+OK headers follow\r\n')
          write(dotStuffMultiline(headersOnly))
          continue
        }
        if (cmd === 'RETR') {
          if (options.requireStatBeforeRetr && !statOrListSeen) {
            write('-ERR STAT first eYou MUA\r\n')
            continue
          }
          const idxNum = Number(arg.trim()) - 1
          const msg = options.messages[idxNum]
          if (!msg) {
            write('-ERR No such message\r\n')
            continue
          }
          const rawBuf = Buffer.isBuffer(msg.raw) ? msg.raw : Buffer.from(msg.raw, 'utf8')
          const stuffed = dotStuffMultiline(rawBuf)
          write(`+OK ${rawBuf.byteLength} octets\r\n`)
          if (options.retrChunkBytes && options.retrChunkDelayMs) {
            const step = options.retrChunkBytes
            const delay = options.retrChunkDelayMs
            let offset = 0
            const pump = () => {
              if (socket.destroyed || offset >= stuffed.byteLength) return
              const next = stuffed.subarray(offset, Math.min(offset + step, stuffed.byteLength))
              offset += next.byteLength
              write(next)
              if (offset < stuffed.byteLength) setTimeout(pump, delay)
            }
            setTimeout(pump, delay)
          } else {
            write(stuffed)
          }
          continue
        }
        write(`-ERR Unknown or forbidden command ${cmd}\r\n`)
      }
    }

    socket.on('data', onData)
    socket.on('error', () => undefined)
    write('+OK Mock POP3 server ready\r\n')
  }

  const server = options.security === 'ssl'
    ? tls.createServer({ key: cert!.key, cert: cert!.cert }, sock => handleSocket(sock, true))
    : net.createServer(sock => handleSocket(sock, false))

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as net.AddressInfo
  return {
    port: address.port,
    commands,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

export interface CapturedSmtpMessage {
  mailFrom: string
  rcptTo: string[]
  raw: string
}

export interface MockSmtpServerOptions {
  security: EmailSecurity
  username: string
  password: string
  authMechanisms?: Array<'PLAIN' | 'LOGIN'>
  cert?: SelfSignedCertPair
}

export interface MockSmtpServerHandle {
  port: number
  commands: string[]
  sent: CapturedSmtpMessage[]
  close(): Promise<void>
}

export async function startMockSmtpServer(options: MockSmtpServerOptions): Promise<MockSmtpServerHandle> {
  const cert = options.security === 'none' ? undefined : (options.cert ?? getEphemeralSelfSignedCert())
  const mechanisms = options.authMechanisms ?? ['PLAIN', 'LOGIN']
  const commands: string[] = []
  const sent: CapturedSmtpMessage[] = []
  const sockets = new Set<net.Socket>()

  const handleSocket = (initialSocket: net.Socket, alreadyTls: boolean) => {
    let socket: net.Socket = initialSocket
    let tlsActive = alreadyTls
    let authed = false
    let state: 'command' | 'auth_login_user' | 'auth_login_pass' | 'data' = 'command'
    let loginUser = ''
    let mailFrom = ''
    let rcptTo: string[] = []
    let dataLines: string[] = []
    let buffer = ''
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))

    const write = (text: string) => {
      if (!socket.destroyed) socket.write(text)
    }

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let idx: number
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)

        if (state === 'data') {
          if (line === '.') {
            sent.push({
              mailFrom,
              rcptTo: [...rcptTo],
              raw: dataLines.join('\r\n'),
            })
            dataLines = []
            mailFrom = ''
            rcptTo = []
            state = 'command'
            write('250 2.0.0 Message accepted for delivery\r\n')
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line)
          }
          continue
        }

        if (state === 'auth_login_user') {
          loginUser = Buffer.from(line.trim(), 'base64').toString('utf8')
          state = 'auth_login_pass'
          write('334 UGFzc3dvcmQ6\r\n')
          continue
        }
        if (state === 'auth_login_pass') {
          const pass = Buffer.from(line.trim(), 'base64').toString('utf8')
          state = 'command'
          if (loginUser === options.username && pass === options.password) {
            authed = true
            write('235 2.7.0 Authentication successful\r\n')
          } else {
            write('535 5.7.8 Authentication credentials invalid\r\n')
          }
          continue
        }

        const upper = line.toUpperCase()
        commands.push(upper.startsWith('AUTH PLAIN ') ? 'AUTH PLAIN [MASKED]' : line)

        if (upper.startsWith('EHLO ') || upper === 'EHLO') {
          const caps = ['250-mock.smtp.local', '250-SIZE 35882577', '250-8BITMIME']
          if (!tlsActive && options.security === 'starttls') caps.push('250-STARTTLS')
          caps.push(`250 AUTH ${mechanisms.join(' ')}`)
          write(`${caps.join('\r\n')}\r\n`)
          continue
        }
        if (upper === 'STARTTLS') {
          if (tlsActive || options.security !== 'starttls' || !cert) {
            write('454 TLS not available\r\n')
            continue
          }
          write('220 2.0.0 Ready to start TLS\r\n')
          socket.off('data', onData)
          const tlsSocket = new tls.TLSSocket(socket, { isServer: true, key: cert.key, cert: cert.cert })
          socket = tlsSocket
          tlsActive = true
          sockets.add(tlsSocket)
          tlsSocket.on('close', () => sockets.delete(tlsSocket))
          tlsSocket.on('data', onData)
          tlsSocket.on('error', () => undefined)
          break
        }
        if (upper.startsWith('AUTH PLAIN ')) {
          const b64 = line.slice('AUTH PLAIN '.length).trim()
          const decoded = Buffer.from(b64, 'base64').toString('utf8')
          const parts = decoded.split('\0')
          if (parts[1] === options.username && parts[2] === options.password) {
            authed = true
            write('235 2.7.0 Authentication successful\r\n')
          } else {
            write('535 5.7.8 Authentication credentials invalid\r\n')
          }
          continue
        }
        if (upper === 'AUTH LOGIN') {
          state = 'auth_login_user'
          write('334 VXNlcm5hbWU6\r\n')
          continue
        }
        if (upper === 'QUIT') {
          write('221 2.0.0 Bye\r\n')
          socket.end()
          return
        }
        if (!authed) {
          write('530 5.7.0 Authentication required\r\n')
          continue
        }
        if (upper.startsWith('MAIL FROM:')) {
          const match = /<([^>]+)>/u.exec(line)
          mailFrom = match?.[1] ?? line.slice('MAIL FROM:'.length).trim()
          rcptTo = []
          write('250 2.1.0 OK\r\n')
          continue
        }
        if (upper.startsWith('RCPT TO:')) {
          const match = /<([^>]+)>/u.exec(line)
          rcptTo.push(match?.[1] ?? line.slice('RCPT TO:'.length).trim())
          write('250 2.1.5 OK\r\n')
          continue
        }
        if (upper === 'DATA') {
          state = 'data'
          dataLines = []
          write('354 Start mail input; end with <CRLF>.<CRLF>\r\n')
          continue
        }
        write('500 Unrecognized command\r\n')
      }
    }

    socket.on('data', onData)
    socket.on('error', () => undefined)
    write('220 mock.smtp.local ESMTP ready\r\n')
  }

  const server = options.security === 'ssl'
    ? tls.createServer({ key: cert!.key, cert: cert!.cert }, sock => handleSocket(sock, true))
    : net.createServer(sock => handleSocket(sock, false))

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as net.AddressInfo
  return {
    port: address.port,
    commands,
    sent,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

export interface MockImapMessage {
  uid: number
  raw: Buffer | string
  /** Optional IMAP INTERNALDATE string, e.g. `16-Dec-2026 14:15:41 +0800`. */
  internalDate?: string
}

export interface MockImapServerOptions {
  security: EmailSecurity
  username: string
  password: string
  messages: MockImapMessage[]
  uidValidity?: string
  rejectUidSearch?: boolean
  /** Put UID after literal payload in FETCH responses to test item-order independence. */
  uidAfterBody?: boolean
  /** Optional chunked slow literal delivery for inactivity-reset timeout testing. */
  fetchChunkBytes?: number
  fetchChunkDelayMs?: number
  cert?: SelfSignedCertPair
}

export interface MockImapServerHandle {
  port: number
  commands: string[]
  setUidValidity(next: string): void
  close(): Promise<void>
}

const IMAP_MONTH_INDEX: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
}

function parseImapDateDayUtc(raw: string): number | undefined {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/u.exec(raw.trim())
  if (!m) return undefined
  const month = IMAP_MONTH_INDEX[m[2]!.toLowerCase()]
  if (month === undefined) return undefined
  return Date.UTC(Number(m[3]), month, Number(m[1]))
}

function messageDayUtc(msg: MockImapMessage): number {
  const source = msg.internalDate
    ?? /^Date:\s*(.+)$/imu.exec(Buffer.isBuffer(msg.raw) ? msg.raw.toString('latin1') : msg.raw)?.[1]?.trim()
  const ms = source ? Date.parse(source) : Date.now()
  const d = new Date(Number.isFinite(ms) ? ms : Date.now())
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

function parseSequenceSet(spec: string, maxVal: number): Set<number> {
  const out = new Set<number>()
  for (const part of spec.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    if (trimmed.includes(':')) {
      const [aRaw, bRaw] = trimmed.split(':')
      const a = aRaw === '*' ? maxVal : Number(aRaw)
      const b = bRaw === '*' ? maxVal : Number(bRaw)
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue
      const lo = Math.min(a, b)
      const hi = Math.max(a, b)
      for (let v = lo; v <= hi; v++) out.add(v)
    } else {
      const n = trimmed === '*' ? maxVal : Number(trimmed)
      if (Number.isFinite(n)) out.add(n)
    }
  }
  return out
}

function parseImapLoginArgs(rest: string, literals: Buffer[]): [string, string] | undefined {
  const tokens: string[] = []
  let i = 0
  while (i < rest.length) {
    while (i < rest.length && rest[i] === ' ') i++
    if (i >= rest.length) break
    if (rest.startsWith('\0LIT:', i)) {
      const end = rest.indexOf('\0', i + 1)
      const idx = Number(rest.slice(i + 5, end))
      tokens.push((literals[idx] ?? Buffer.alloc(0)).toString('utf8'))
      i = end + 1
      continue
    }
    if (rest[i] === '"') {
      i++
      let val = ''
      while (i < rest.length && rest[i] !== '"') {
        if (rest[i] === '\\' && i + 1 < rest.length) {
          val += rest[i + 1]
          i += 2
        } else {
          val += rest[i]
          i++
        }
      }
      if (rest[i] === '"') i++
      tokens.push(val)
      continue
    }
    const start = i
    while (i < rest.length && rest[i] !== ' ') i++
    tokens.push(rest.slice(start, i))
  }
  return tokens.length >= 2 ? [tokens[0]!, tokens[1]!] : undefined
}

export async function startMockImapServer(options: MockImapServerOptions): Promise<MockImapServerHandle> {
  const cert = options.security === 'none' ? undefined : (options.cert ?? getEphemeralSelfSignedCert())
  const commands: string[] = []
  const sockets = new Set<net.Socket>()
  let uidValidity = options.uidValidity ?? '1734321000'

  const handleSocket = (initialSocket: net.Socket, alreadyTls: boolean) => {
    let socket: net.Socket = initialSocket
    let tlsActive = alreadyTls
    let authed = false
    let examined = false
    let buf = Buffer.alloc(0)
    let pendingLiteralRemaining = 0
    let pendingLiteralChunks: Buffer[] = []
    let lineParts: string[] = []
    let lineLiterals: Buffer[] = []
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))

    const write = (data: string | Buffer) => {
      if (!socket.destroyed) socket.write(data)
    }

    const writeWithOptionalChunking = (payload: Buffer, done: () => void) => {
      if (!options.fetchChunkBytes || !options.fetchChunkDelayMs) {
        write(payload)
        done()
        return
      }
      const step = options.fetchChunkBytes
      const delay = options.fetchChunkDelayMs
      let offset = 0
      const pump = () => {
        if (socket.destroyed) return
        if (offset >= payload.byteLength) {
          done()
          return
        }
        const next = payload.subarray(offset, Math.min(offset + step, payload.byteLength))
        offset += next.byteLength
        write(next)
        if (offset < payload.byteLength) setTimeout(pump, delay)
        else done()
      }
      setTimeout(pump, delay)
    }

    const dispatchCommand = (fullLine: string, literals: Buffer[]) => {
      const sp1 = fullLine.indexOf(' ')
      if (sp1 < 0) return
      const tag = fullLine.slice(0, sp1)
      const body = fullLine.slice(sp1 + 1).trim()
      const sp2 = body.indexOf(' ')
      const cmd = (sp2 >= 0 ? body.slice(0, sp2) : body).toUpperCase()
      const rest = sp2 >= 0 ? body.slice(sp2 + 1) : ''

      commands.push(cmd === 'LOGIN' ? 'LOGIN [MASKED]' : body)

      if (cmd === 'CAPABILITY') {
        const caps = ['IMAP4rev1', 'AUTH=PLAIN']
        if (!tlsActive && options.security === 'starttls') caps.push('STARTTLS')
        write(`* CAPABILITY ${caps.join(' ')}\r\n${tag} OK CAPABILITY completed\r\n`)
        return
      }
      if (cmd === 'STARTTLS') {
        if (tlsActive || options.security !== 'starttls' || !cert) {
          write(`${tag} BAD STARTTLS not available\r\n`)
          return
        }
        write(`${tag} OK Begin TLS negotiation\r\n`)
        socket.off('data', onData)
        const tlsSocket = new tls.TLSSocket(socket, { isServer: true, key: cert.key, cert: cert.cert })
        socket = tlsSocket
        tlsActive = true
        sockets.add(tlsSocket)
        tlsSocket.on('close', () => sockets.delete(tlsSocket))
        tlsSocket.on('data', onData)
        tlsSocket.on('error', () => undefined)
        return
      }
      if (cmd === 'LOGIN') {
        const pair = parseImapLoginArgs(rest, literals)
        if (pair && pair[0] === options.username && pair[1] === options.password) {
          authed = true
          write(`${tag} OK LOGIN completed\r\n`)
        } else {
          write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`)
        }
        return
      }
      if (cmd === 'LOGOUT') {
        write(`* BYE Mock IMAP server logging out\r\n${tag} OK LOGOUT completed\r\n`)
        socket.end()
        return
      }
      if (!authed) {
        write(`${tag} NO Authenticate first\r\n`)
        return
      }
      if (cmd === 'EXAMINE') {
        examined = true
        const nextUid = options.messages.reduce((m, item) => Math.max(m, item.uid), 0) + 1
        write(
          `* ${options.messages.length} EXISTS\r\n`
          + `* OK [UIDVALIDITY ${uidValidity}] UIDs valid\r\n`
          + `* OK [UIDNEXT ${nextUid}] Predicted next UID\r\n`
          + `${tag} OK [READ-ONLY] EXAMINE completed\r\n`,
        )
        return
      }
      if (!examined) {
        write(`${tag} NO EXAMINE mailbox first\r\n`)
        return
      }
      if (cmd === 'UID') {
        const subSp = rest.indexOf(' ')
        const subCmd = (subSp >= 0 ? rest.slice(0, subSp) : rest).toUpperCase()
        const subRest = subSp >= 0 ? rest.slice(subSp + 1).trim() : ''
        if (subCmd === 'SEARCH') {
          if (options.rejectUidSearch) {
            write(`${tag} NO SEARCH unsupported\r\n`)
            return
          }
          const sinceMatch = /\bSINCE\s+(\S+)/iu.exec(subRest)
          const beforeMatch = /\bBEFORE\s+(\S+)/iu.exec(subRest)
          const sinceDay = sinceMatch ? parseImapDateDayUtc(sinceMatch[1]!) : undefined
          const beforeDay = beforeMatch ? parseImapDateDayUtc(beforeMatch[1]!) : undefined
          const matched = options.messages
            .filter(msg => {
              const day = messageDayUtc(msg)
              if (sinceDay !== undefined && day < sinceDay) return false
              if (beforeDay !== undefined && day >= beforeDay) return false
              return true
            })
            .map(m => m.uid)
          write(`* SEARCH${matched.length ? ` ${matched.join(' ')}` : ''}\r\n${tag} OK UID SEARCH completed\r\n`)
          return
        }
        if (subCmd === 'FETCH') {
          const spSet = subRest.indexOf(' ')
          const setSpec = spSet >= 0 ? subRest.slice(0, spSet) : subRest
          const itemSpec = spSet >= 0 ? subRest.slice(spSet + 1) : ''
          const maxUid = options.messages.reduce((m, item) => Math.max(m, item.uid), 0)
          const wanted = parseSequenceSet(setSpec, maxUid)
          const targets = options.messages
            .map((msg, i) => ({ msg, seq: i + 1 }))
            .filter(({ msg }) => wanted.has(msg.uid))
          sendFetchItems(tag, targets, itemSpec, 'UID FETCH')
          return
        }
      }
      if (cmd === 'FETCH') {
        const spSet = rest.indexOf(' ')
        const setSpec = spSet >= 0 ? rest.slice(0, spSet) : rest
        const itemSpec = spSet >= 0 ? rest.slice(spSet + 1) : ''
        const wanted = parseSequenceSet(setSpec, options.messages.length)
        const targets = options.messages
          .map((msg, i) => ({ msg, seq: i + 1 }))
          .filter(({ seq }) => wanted.has(seq))
        sendFetchItems(tag, targets, itemSpec, 'FETCH')
        return
      }
      write(`${tag} BAD Unsupported or forbidden command ${cmd}\r\n`)
    }

    const sendFetchItems = (
      tag: string,
      targets: Array<{ msg: MockImapMessage; seq: number }>,
      itemSpec: string,
      label: string,
    ) => {
      const wantsHeaderOnly = /BODY\.PEEK\[HEADER/iu.test(itemSpec)
      const wantsFullBody = /BODY\.PEEK\[\]/iu.test(itemSpec)
      const frames: Buffer[] = []
      for (const { msg, seq } of targets) {
        const rawBuf = Buffer.isBuffer(msg.raw) ? msg.raw : Buffer.from(msg.raw, 'utf8')
        const sep = rawBuf.indexOf('\r\n\r\n')
        const payload = wantsHeaderOnly
          ? (sep >= 0 ? rawBuf.subarray(0, sep + 4) : rawBuf)
          : (wantsFullBody ? rawBuf : Buffer.alloc(0))
        const bodyTag = wantsHeaderOnly ? 'BODY[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES MIME-VERSION CONTENT-TYPE CONTENT-DISPOSITION)]' : 'BODY[]'
        const internalDatePart = msg.internalDate ? ` INTERNALDATE "${msg.internalDate}"` : ''
        if (options.uidAfterBody) {
          frames.push(Buffer.concat([
            Buffer.from(`* ${seq} FETCH (${bodyTag} {${payload.byteLength}}\r\n`, 'latin1'),
            payload,
            Buffer.from(` UID ${msg.uid} RFC822.SIZE ${rawBuf.byteLength}${internalDatePart})\r\n`, 'latin1'),
          ]))
        } else {
          frames.push(Buffer.concat([
            Buffer.from(`* ${seq} FETCH (UID ${msg.uid} RFC822.SIZE ${rawBuf.byteLength}${internalDatePart} ${bodyTag} {${payload.byteLength}}\r\n`, 'latin1'),
            payload,
            Buffer.from(')\r\n', 'latin1'),
          ]))
        }
      }
      frames.push(Buffer.from(`${tag} OK ${label} completed\r\n`, 'latin1'))
      writeWithOptionalChunking(Buffer.concat(frames), () => undefined)
    }

    const onData = (chunk: Buffer) => {
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk])
      while (buf.byteLength > 0) {
        if (pendingLiteralRemaining > 0) {
          const take = Math.min(pendingLiteralRemaining, buf.byteLength)
          pendingLiteralChunks.push(buf.subarray(0, take))
          buf = buf.subarray(take)
          pendingLiteralRemaining -= take
          if (pendingLiteralRemaining === 0) {
            const litBuf = Buffer.concat(pendingLiteralChunks)
            pendingLiteralChunks = []
            const idx = lineLiterals.length
            lineLiterals.push(litBuf)
            lineParts.push(`\0LIT:${idx}\0`)
          }
          continue
        }
        const nl = buf.indexOf(0x0a)
        if (nl < 0) break
        const rawLine = buf.subarray(0, nl + 1)
        buf = buf.subarray(nl + 1)
        const end = rawLine.byteLength >= 2 && rawLine[rawLine.byteLength - 2] === 0x0d
          ? rawLine.byteLength - 2
          : rawLine.byteLength - 1
        const lineStr = rawLine.subarray(0, end).toString('latin1')
        const litMatch = /\{(\d+)\+?\}$/u.exec(lineStr)
        if (litMatch) {
          lineParts.push(lineStr.slice(0, litMatch.index))
          pendingLiteralRemaining = Number(litMatch[1])
          write('+ Ready for literal data\r\n')
          continue
        }
        lineParts.push(lineStr)
        const complete = lineParts.join('')
        const literals = lineLiterals
        lineParts = []
        lineLiterals = []
        dispatchCommand(complete, literals)
      }
    }

    socket.on('data', onData)
    socket.on('error', () => undefined)
    write('* OK Mock IMAP4rev1 server ready\r\n')
  }

  const server = options.security === 'ssl'
    ? tls.createServer({ key: cert!.key, cert: cert!.cert }, sock => handleSocket(sock, true))
    : net.createServer(sock => handleSocket(sock, false))

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as net.AddressInfo
  return {
    port: address.port,
    commands,
    setUidValidity(next: string) { uidValidity = next },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
