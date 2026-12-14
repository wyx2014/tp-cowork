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
          if (pendingUser === options.username && arg === options.password) {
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
          const totalBytes = options.messages.reduce(
            (sum, m) => sum + (Buffer.isBuffer(m.raw) ? m.raw.byteLength : Buffer.byteLength(m.raw)),
            0,
          )
          write(`+OK ${options.messages.length} ${totalBytes}\r\n`)
          continue
        }
        if (cmd === 'LIST') {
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
          const idxNum = Number(arg.trim()) - 1
          const msg = options.messages[idxNum]
          if (!msg) {
            write('-ERR No such message\r\n')
            continue
          }
          const rawBuf = Buffer.isBuffer(msg.raw) ? msg.raw : Buffer.from(msg.raw, 'utf8')
          write(`+OK ${rawBuf.byteLength} octets\r\n`)
          write(dotStuffMultiline(rawBuf))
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
