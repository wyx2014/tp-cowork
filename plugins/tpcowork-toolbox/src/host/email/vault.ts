/**
 * Adaptive two-tier encrypted secret storage for Host-side email credentials.
 *
 * Tier 1 (preferred): Electron `safeStorage` via the existing `tpcowork-browser` Host↔Main IPC
 * bridge (macOS Keychain, Windows DPAPI, Linux libsecret/kwallet — excluding `basic_text`).
 * Tier 2 (fallback): Per-machine random 256-bit key at `$DSH_HOME/.tpcowork-email.key` (`0o600`,
 * symlink-rejected) + HKDF-SHA256 + AES-256-GCM with AAD binding.
 *
 * Envelopes carry an explicit `scheme` tag so existing secrets keep decrypting cleanly even if
 * OS keyring availability changes across restarts.
 */
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  SECRET_BRIDGE_CHANNEL,
  SECRET_BRIDGE_VERSION,
  SECRET_OP_DECRYPT,
  SECRET_OP_ENCRYPT,
  SECRET_OP_STATUS,
} from '../../../native/secret-vault-desktop.ts'

export const EMAIL_LOCAL_KEY_FILENAME = '.tpcowork-email.key'
const HKDF_SALT = Buffer.from('tpcowork-email-vault-salt-v1', 'utf8')
const HKDF_INFO = Buffer.from('tpcowork-email-secret-v1', 'utf8')
const IPC_STATUS_TIMEOUT_MS = 1_000
const IPC_TIMEOUT_MS = 3_000
const IPC_NEGATIVE_CACHE_MS = 60_000

export const encryptedSecretEnvelopeSchema = z.discriminatedUnion('scheme', [
  z.object({
    v: z.literal(1),
    scheme: z.literal('safeStorage'),
    ciphertext: z.string().min(1).max(32768),
  }).strict(),
  z.object({
    v: z.literal(1),
    scheme: z.literal('aes-256-gcm'),
    iv: z.string().min(1).max(128),
    tag: z.string().min(1).max(128),
    ciphertext: z.string().min(1).max(32768),
  }).strict(),
])

export type EncryptedSecretEnvelope = z.infer<typeof encryptedSecretEnvelopeSchema>

export class EmailVaultError extends Error {
  constructor(readonly code: 'email/secret-unreadable' | 'email/vault-key-invalid' | 'email/encrypt-failed', message: string) {
    super(message)
    this.name = 'EmailVaultError'
  }
}

export interface SecretIpcCarrier {
  readonly connected?: boolean
  send?(message: unknown, callback?: (error: Error | null) => void): boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  off(event: 'message', listener: (message: unknown) => void): unknown
}

export interface SafeStorageClient {
  status(): Promise<{ available: boolean; backend: string }>
  encrypt(plaintext: string): Promise<{ ciphertext: string; backend: string }>
  decrypt(ciphertext: string): Promise<{ plaintext: string }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Build a lightweight Host→Main IPC client over Node's process IPC channel. */
export function createProcessSafeStorageClient(
  carrier: SecretIpcCarrier = process as unknown as SecretIpcCarrier,
  timeoutMs = IPC_TIMEOUT_MS,
): SafeStorageClient {
  const call = (op: string, payload?: Record<string, unknown>, callTimeoutMs = timeoutMs): Promise<Record<string, unknown>> => {
    if (!carrier.connected || typeof carrier.send !== 'function') {
      return Promise.reject(new Error('desktop_ipc_unavailable'))
    }
    const id = `secret-${randomUUID()}`
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        carrier.off('message', onMessage)
      }
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        cleanup()
        fn()
      }
      const onMessage = (message: unknown) => {
        if (!isRecord(message)) return
        if (message.type !== SECRET_BRIDGE_CHANNEL || message.version !== SECRET_BRIDGE_VERSION) return
        if (message.kind !== 'result' || message.id !== id) return
        if (isRecord(message.error)) {
          const code = typeof message.error.code === 'string' ? message.error.code : 'bridge_error'
          finish(() => reject(new Error(code)))
          return
        }
        finish(() => resolve(isRecord(message.value) ? message.value : {}))
      }
      const timer = setTimeout(() => {
        finish(() => reject(new Error('secret_ipc_timeout')))
      }, callTimeoutMs)
      timer.unref?.()
      const send = carrier.send
      if (typeof send !== 'function') {
        finish(() => reject(new Error('secret_ipc_unavailable')))
        return
      }
      carrier.on('message', onMessage)
      try {
        send.call(carrier, {
          type: SECRET_BRIDGE_CHANNEL,
          version: SECRET_BRIDGE_VERSION,
          kind: 'request',
          id,
          op,
          ...(payload ? { payload } : {}),
        }, error => {
          if (error) finish(() => reject(error))
        })
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error('secret_ipc_send_failed')))
      }
    })
  }

  return {
    async status() {
      const value = await call(SECRET_OP_STATUS, undefined, Math.min(timeoutMs, IPC_STATUS_TIMEOUT_MS))
      return {
        available: value.available === true,
        backend: typeof value.backend === 'string' ? value.backend : 'unavailable',
      }
    },
    async encrypt(plaintext) {
      const value = await call(SECRET_OP_ENCRYPT, { plaintext })
      if (typeof value.ciphertext !== 'string' || !value.ciphertext) {
        throw new Error('safe_storage_encrypt_invalid')
      }
      return {
        ciphertext: value.ciphertext,
        backend: typeof value.backend === 'string' ? value.backend : 'os',
      }
    },
    async decrypt(ciphertext) {
      const value = await call(SECRET_OP_DECRYPT, { ciphertext })
      if (typeof value.plaintext !== 'string') {
        throw new Error('safe_storage_decrypt_invalid')
      }
      return { plaintext: value.plaintext }
    },
  }
}

export class EmailSecretVault {
  private readonly keyPath: string
  private readonly ipc: SafeStorageClient
  private keyInitPromise: Promise<Buffer> | undefined
  private ipcUnavailableUntil = 0

  constructor(homeDir: string, ipc: SafeStorageClient = createProcessSafeStorageClient()) {
    this.keyPath = join(homeDir, EMAIL_LOCAL_KEY_FILENAME)
    this.ipc = ipc
  }

  private async probeIpcAvailable(): Promise<boolean> {
    if (Date.now() < this.ipcUnavailableUntil) return false
    try {
      const status = await this.ipc.status()
      if (status.available) return true
    } catch {
      /* Main-process bridge absent or timed out; fall back to local AES-256-GCM key. */
    }
    this.ipcUnavailableUntil = Date.now() + IPC_NEGATIVE_CACHE_MS
    return false
  }

  async detectBackend(): Promise<'safeStorage' | 'aes-256-gcm'> {
    return (await this.probeIpcAvailable()) ? 'safeStorage' : 'aes-256-gcm'
  }

  /** Encrypt plaintext using OS safeStorage when available, otherwise local AES-256-GCM. */
  async encrypt(plaintext: string, aad: string): Promise<EncryptedSecretEnvelope> {
    if (!plaintext) {
      throw new EmailVaultError('email/encrypt-failed', '邮箱密码不能为空。')
    }
    if (await this.probeIpcAvailable()) {
      try {
        const encrypted = await this.ipc.encrypt(plaintext)
        return { v: 1, scheme: 'safeStorage', ciphertext: encrypted.ciphertext }
      } catch {
        this.ipcUnavailableUntil = Date.now() + IPC_NEGATIVE_CACHE_MS
      }
    }
    return this.encryptLocal(plaintext, aad)
  }

  /** Decrypt an encrypted secret envelope according to its recorded scheme. */
  async decrypt(envelope: EncryptedSecretEnvelope, aad: string): Promise<string> {
    if (envelope.scheme === 'safeStorage') {
      try {
        const result = await this.ipc.decrypt(envelope.ciphertext)
        if (!result.plaintext) throw new Error('empty')
        return result.plaintext
      } catch {
        throw new EmailVaultError(
          'email/secret-unreadable',
          '本机系统密钥环无法解密已保存的邮箱密码，请在「技能 → 办公邮箱 → 设置邮箱」中重新输入密码并保存。',
        )
      }
    }
    return this.decryptLocal(envelope, aad)
  }

  private async encryptLocal(plaintext: string, aad: string): Promise<EncryptedSecretEnvelope> {
    const derived = await this.deriveAesKey()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', derived, iv)
    cipher.setAAD(Buffer.from(aad, 'utf8'))
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      v: 1,
      scheme: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
  }

  private async decryptLocal(
    envelope: Extract<EncryptedSecretEnvelope, { scheme: 'aes-256-gcm' }>,
    aad: string,
  ): Promise<string> {
    try {
      const derived = await this.deriveAesKey()
      const iv = Buffer.from(envelope.iv, 'base64')
      const tag = Buffer.from(envelope.tag, 'base64')
      const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
      if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
        throw new Error('malformed_envelope')
      }
      const decipher = createDecipheriv('aes-256-gcm', derived, iv)
      decipher.setAAD(Buffer.from(aad, 'utf8'))
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    } catch (error) {
      if (error instanceof EmailVaultError) throw error
      throw new EmailVaultError(
        'email/secret-unreadable',
        '本机加密凭据无法解密，请在「技能 → 办公邮箱 → 设置邮箱」中重新输入密码并保存。',
      )
    }
  }

  private async deriveAesKey(): Promise<Buffer> {
    const master = await this.loadOrCreateMasterKey()
    return Buffer.from(hkdfSync('sha256', master, HKDF_SALT, HKDF_INFO, 32))
  }

  private async loadOrCreateMasterKey(): Promise<Buffer> {
    if (!this.keyInitPromise) {
      this.keyInitPromise = this.ensureMasterKeyFile().finally(() => {
        this.keyInitPromise = undefined
      })
    }
    return this.keyInitPromise
  }

  private async ensureMasterKeyFile(): Promise<Buffer> {
    const dir = dirname(this.keyPath)
    await mkdir(dir, { recursive: true, mode: 0o700 })

    const readExisting = async (): Promise<Buffer | undefined> => {
      try {
        const info = await lstat(this.keyPath)
        if (info.isSymbolicLink() || !info.isFile()) {
          throw new EmailVaultError('email/vault-key-invalid', '邮箱加密密钥文件无效（拒绝符号链接或非常规文件）。')
        }
        if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
          await chmod(this.keyPath, 0o600)
        }
        const raw = (await readFile(this.keyPath, 'utf8')).trim()
        const key = Buffer.from(raw, 'base64')
        if (key.length !== 32) {
          throw new EmailVaultError('email/vault-key-invalid', '邮箱加密密钥文件已损坏。')
        }
        return key
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    }

    const existing = await readExisting()
    if (existing) return existing

    const fresh = randomBytes(32)
    try {
      await writeFile(this.keyPath, fresh.toString('base64') + '\n', { flag: 'wx', mode: 0o600 })
      if (process.platform !== 'win32') await chmod(this.keyPath, 0o600)
      return fresh
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const raced = await readExisting()
        if (raced) return raced
      }
      throw new EmailVaultError('email/vault-key-invalid', '无法初始化本机邮箱加密密钥文件。')
    }
  }
}
