/**
 * Host-side non-secret email settings persistence (`email-config.json`, `0o600`), encrypted password
 * storage (`GrantRecord` in `ctx.credentials`), enterprise defaults merging, and automatic account
 * switch cleanup (`ownerUserId` binding).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type {
  EmailConfigSnapshot,
  EmailEncryptionBackend,
  EmailIncomingProtocol,
  EmailIncomingServerEndpoint,
  EmailServerEndpoint,
  SaveEmailConfigRequest,
  TestEmailConnectionRequest,
} from '../../contracts/email.ts'
import {
  BUILTIN_EMAIL_ALLOW_SELF_SIGNED,
  BUILTIN_EMAIL_IMAP_DEFAULT,
  BUILTIN_EMAIL_INCOMING_DEFAULT,
  BUILTIN_EMAIL_POP3_DEFAULT,
  BUILTIN_EMAIL_SMTP_DEFAULT,
  readBundledEmailDeployment,
  type EmailDeploymentDefaults,
} from './deployment.ts'
import {
  EmailSecretVault,
  EmailVaultError,
  encryptedSecretEnvelopeSchema,
  type EncryptedSecretEnvelope,
} from './vault.ts'

export const EMAIL_CONFIG_FILENAME = 'email-config.json'
export const emailSecretCredentialKey = credentialKey('tpcowork-toolbox', 'email-secret')
const hubSessionCredentialKey = credentialKey('toolbox-tpcoworkhub', 'session')

const EMAIL_ADDRESS_RE = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]+$/u
const HOST_RE = /^[a-zA-Z0-9._:\-[\]]+$/u
const CONTROL_CHAR_RE = /[\r\n\0]/u

const protocolSchema = z.enum(['imap', 'pop3'])
const securitySchema = z.enum(['ssl', 'starttls', 'none'])

/**
 * Persisted email-config.json schema.
 * Legacy server/username/self-signed fields (including legacy POP3-only `pop3` blocks without
 * `protocol`) remain accepted on read so upgraded profiles are never bricked by stale settings,
 * while runtime resolution always converges to built-in/override corporate server defaults
 * (read-only IMAP by default, or explicit POP3 override), `username === email`, and `allowSelfSigned === false`.
 */
const savedEmailConfigSchema = z.object({
  version: z.literal(1),
  ownerUserId: z.string().min(1).max(256).optional(),
  email: z.string().trim().min(3).max(320),
  username: z.string().max(320).optional(),
  incoming: z.unknown().optional(),
  pop3: z.unknown().optional(),
  smtp: z.unknown().optional(),
  allowSelfSigned: z.boolean().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
}).strict()

export interface SavedEmailConfig {
  version: 1
  ownerUserId?: string
  email: string
  username: string
  incoming: EmailIncomingServerEndpoint
  smtp: EmailServerEndpoint
  allowSelfSigned: false
  updatedAt: number
}

interface StoredEmailRecord {
  version: 1
  ownerUserId?: string
  email: string
  updatedAt: number
}

export interface ResolvedActiveEmailConfig {
  email: string
  username: string
  password: string
  incoming: EmailIncomingServerEndpoint
  smtp: EmailServerEndpoint
  allowSelfSigned: boolean
  encryptionBackend: EmailEncryptionBackend
}

export class EmailConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'EmailConfigError'
  }
}

export function isValidEmailAddress(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length >= 3 && trimmed.length <= 320 && !CONTROL_CHAR_RE.test(trimmed) && EMAIL_ADDRESS_RE.test(trimmed)
}

export function isValidServerHost(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length >= 1 && trimmed.length <= 255 && !CONTROL_CHAR_RE.test(trimmed) && HOST_RE.test(trimmed)
}

export function validateEmailInput(
  input: Pick<SaveEmailConfigRequest, 'email'>,
): { email: string } {
  const email = input.email.trim()
  if (!isValidEmailAddress(email)) {
    throw new EmailConfigError('email/invalid-address', '请填写有效的邮箱地址。')
  }
  return { email }
}

function validateResolvedEndpoint(
  label: string,
  endpoint: EmailServerEndpoint | undefined,
  fallback: Readonly<EmailServerEndpoint>,
): EmailServerEndpoint {
  if (!endpoint) return { ...fallback }
  const host = endpoint.host.trim()
  if (!isValidServerHost(host)) {
    throw new EmailConfigError('email/invalid-host', `内置或覆盖的 ${label} 服务器地址无效。`)
  }
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
    throw new EmailConfigError('email/invalid-port', `${label} 端口须为 1–65535 的整数。`)
  }
  const sec = securitySchema.safeParse(endpoint.security)
  if (!sec.success) {
    throw new EmailConfigError('email/invalid-security', `${label} 加密方式无效。`)
  }
  return { host, port: endpoint.port, security: sec.data }
}

/**
 * Read the signed-in SkillHub user's stable account id directly from local credentials
 * without triggering any network round-trip.
 */
export async function readSignedInHubUserId(ctx: Context): Promise<string | undefined> {
  const credentials = ctx.get('credentials')
  if (!credentials) return undefined
  try {
    const record = await credentials.readRecord(hubSessionCredentialKey)
    if (record?.kind !== 'grant' || !record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
      return undefined
    }
    const payload = record.payload as Record<string, unknown>
    if (payload.expired === true) return undefined
    const user = payload.user
    if (!user || typeof user !== 'object' || Array.isArray(user)) return undefined
    const id = (user as Record<string, unknown>).id
    const username = (user as Record<string, unknown>).username
    if (typeof id === 'string' && id.trim()) return id.trim()
    if (typeof username === 'string' && username.trim()) return username.trim()
    return undefined
  } catch {
    return undefined
  }
}

export interface EmailConfigStoreOptions {
  profileDir: string
  homeDir: string
  vault?: EmailSecretVault
  defaults?: () => EmailDeploymentDefaults
  readOwnerUserId?: () => Promise<string | undefined>
}

export class EmailConfigStore {
  private readonly configPath: string
  private readonly vault: EmailSecretVault
  private readonly defaults: () => EmailDeploymentDefaults
  private readonly readOwnerUserId: () => Promise<string | undefined>
  private accountClearedNotice = false
  private writeTail: Promise<void> = Promise.resolve()

  constructor(private readonly ctx: Context, options: EmailConfigStoreOptions) {
    this.configPath = join(options.profileDir, EMAIL_CONFIG_FILENAME)
    this.vault = options.vault ?? new EmailSecretVault(options.homeDir)
    this.defaults = options.defaults ?? (() => readBundledEmailDeployment())
    this.readOwnerUserId = options.readOwnerUserId ?? (() => readSignedInHubUserId(ctx))
  }

  private aad(email: string): string {
    return `${this.configPath}\0${email.trim().toLowerCase()}`
  }

  private async serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writeTail.catch(() => undefined).then(work)
    this.writeTail = run.then(() => undefined, () => undefined)
    return run
  }

  private resolveServerParams(): {
    incoming: EmailIncomingServerEndpoint
    smtp: EmailServerEndpoint
    allowSelfSigned: false
    emailDomainHint?: string
  } {
    const deployment = this.defaults()
    let incoming: EmailIncomingServerEndpoint
    if (deployment.incoming) {
      const parsedProtocol = protocolSchema.safeParse(deployment.incoming.protocol)
      if (!parsedProtocol.success) {
        throw new EmailConfigError('email/invalid-protocol', '内置或覆盖的收信协议无效。')
      }
      const protocol = parsedProtocol.data
      const fallback = protocol === 'imap' ? BUILTIN_EMAIL_IMAP_DEFAULT : BUILTIN_EMAIL_POP3_DEFAULT
      incoming = {
        protocol,
        ...validateResolvedEndpoint(protocol.toUpperCase(), deployment.incoming, fallback),
      }
    } else if (deployment.imap) {
      incoming = {
        protocol: 'imap',
        ...validateResolvedEndpoint('IMAP', deployment.imap, BUILTIN_EMAIL_IMAP_DEFAULT),
      }
    } else if (deployment.pop3) {
      incoming = {
        protocol: 'pop3',
        ...validateResolvedEndpoint('POP3', deployment.pop3, BUILTIN_EMAIL_POP3_DEFAULT),
      }
    } else {
      incoming = { ...BUILTIN_EMAIL_INCOMING_DEFAULT }
    }
    return {
      incoming,
      smtp: validateResolvedEndpoint('SMTP', deployment.smtp, BUILTIN_EMAIL_SMTP_DEFAULT),
      allowSelfSigned: BUILTIN_EMAIL_ALLOW_SELF_SIGNED,
      ...(deployment.emailDomainHint ? { emailDomainHint: deployment.emailDomainHint } : {}),
    }
  }

  /** Return the active incoming protocol configured by Host defaults/overrides (`imap` by default). */
  getIncomingProtocol(): EmailIncomingProtocol {
    try {
      return this.resolveServerParams().incoming.protocol
    } catch {
      return BUILTIN_EMAIL_INCOMING_DEFAULT.protocol
    }
  }

  private async readSavedFile(): Promise<StoredEmailRecord | undefined> {
    try {
      const info = await lstat(this.configPath)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new EmailConfigError('email/config-invalid', '邮箱配置文件无效（拒绝符号链接或非常规文件）。')
      }
      const raw = await readFile(this.configPath, 'utf8')
      const parsed = savedEmailConfigSchema.safeParse(JSON.parse(raw))
      if (!parsed.success || !isValidEmailAddress(parsed.data.email)) {
        throw new EmailConfigError('email/config-corrupt', '已保存的办公邮箱配置格式损坏，请在「技能 → 办公邮箱 → 设置邮箱」中重新保存。')
      }
      return {
        version: 1,
        ...(parsed.data.ownerUserId ? { ownerUserId: parsed.data.ownerUserId } : {}),
        email: parsed.data.email,
        updatedAt: parsed.data.updatedAt ?? 0,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      if (error instanceof EmailConfigError) throw error
      throw new EmailConfigError('email/config-unreadable', '无法读取本地邮箱配置。')
    }
  }

  private async writeSavedFile(config: SavedEmailConfig): Promise<void> {
    const dir = dirname(this.configPath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      const existing = await lstat(this.configPath)
      if (existing.isSymbolicLink()) {
        throw new EmailConfigError('email/config-invalid', '拒绝覆盖符号链接的邮箱配置文件。')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const tempPath = join(dir, `.${EMAIL_CONFIG_FILENAME}-${randomUUID()}.tmp`)
    try {
      await writeFile(tempPath, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      if (process.platform !== 'win32') await chmod(tempPath, 0o600)
      await rename(tempPath, this.configPath)
      if (process.platform !== 'win32') await chmod(this.configPath, 0o600)
    } finally {
      await rm(tempPath, { force: true }).catch(() => undefined)
    }
  }

  private async readSecretEnvelope(): Promise<EncryptedSecretEnvelope | undefined> {
    const credentials = this.ctx.get('credentials')
    if (!credentials) return undefined
    try {
      const record = await credentials.readRecord(emailSecretCredentialKey)
      if (record?.kind !== 'grant') return undefined
      const parsed = encryptedSecretEnvelopeSchema.safeParse(record.payload)
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }

  private async writeSecretEnvelope(envelope: EncryptedSecretEnvelope): Promise<void> {
    const credentials = this.ctx.get('credentials')
    if (!credentials) {
      throw new EmailConfigError('email/credentials-unavailable', '凭证服务暂不可用，请稍后重试。')
    }
    await credentials.modifyRecord(emailSecretCredentialKey, async () => ({
      kind: 'grant',
      payload: envelope,
    }))
  }

  private async deleteSecretEnvelope(): Promise<void> {
    const credentials = this.ctx.get('credentials')
    if (!credentials) return
    await credentials.deleteRecord(emailSecretCredentialKey).catch(() => undefined)
  }

  /**
   * Enforce account ownership: same user logging back in keeps their local email config,
   * while switching to a different TP Cowork employee account immediately wipes old email
   * config and encrypted credentials to prevent cross-account data exposure on shared devices.
   */
  async reconcileAccountOwnership(): Promise<boolean> {
    return this.serialize(async () => {
      const currentUserId = await this.readOwnerUserId()
      if (!currentUserId) return false
      let saved: StoredEmailRecord | undefined
      try {
        saved = await this.readSavedFile()
      } catch {
        return false
      }
      if (!saved?.ownerUserId || saved.ownerUserId === currentUserId) return false
      await rm(this.configPath, { force: true }).catch(() => undefined)
      await this.deleteSecretEnvelope()
      this.accountClearedNotice = true
      return true
    })
  }

  /** Return public non-secret configuration state for the Email skill setup UI. */
  async getSnapshot(): Promise<EmailConfigSnapshot> {
    await this.reconcileAccountOwnership()
    const server = this.resolveServerParams()
    let saved: StoredEmailRecord | undefined
    try {
      saved = await this.readSavedFile()
    } catch {
      saved = undefined
    }
    const envelope = await this.readSecretEnvelope()
    const passwordConfigured = Boolean(envelope)
    const configured = Boolean(saved && passwordConfigured)
    const encryptionBackend: EmailEncryptionBackend = envelope
      ? envelope.scheme
      : 'none'
    const clearedNotice = this.accountClearedNotice
    return {
      configured,
      passwordConfigured,
      encryptionBackend,
      email: saved?.email ?? '',
      username: saved?.email ?? '',
      incoming: server.incoming,
      smtp: server.smtp,
      allowSelfSigned: false,
      ...(server.emailDomainHint ? { emailDomainHint: server.emailDomainHint } : {}),
      hasDefaults: true,
      ...(clearedNotice ? { accountClearedNotice: true } : {}),
    }
  }

  /** Validate, encrypt password if supplied (or preserve existing), and persist converged settings. */
  async save(request: SaveEmailConfigRequest): Promise<EmailConfigSnapshot> {
    await this.reconcileAccountOwnership()
    const normalized = validateEmailInput(request)
    const server = this.resolveServerParams()
    return this.serialize(async () => {
      let existing: StoredEmailRecord | undefined
      try {
        existing = await this.readSavedFile()
      } catch {
        existing = undefined
      }
      const existingEnvelope = await this.readSecretEnvelope()
      const suppliedPassword = request.password ?? ''
      if (suppliedPassword.length > 4096 || CONTROL_CHAR_RE.test(suppliedPassword)) {
        throw new EmailConfigError('email/invalid-password', '邮箱密码格式无效或长度超限。')
      }

      let nextEnvelope: EncryptedSecretEnvelope
      if (suppliedPassword.length > 0) {
        nextEnvelope = await this.vault.encrypt(suppliedPassword, this.aad(normalized.email))
      } else if (existing && existingEnvelope) {
        // Re-encrypt under new AAD if email address changed, otherwise keep existing ciphertext untouched.
        if (existing.email.trim().toLowerCase() !== normalized.email.trim().toLowerCase()) {
          const plaintext = await this.vault.decrypt(existingEnvelope, this.aad(existing.email))
          nextEnvelope = await this.vault.encrypt(plaintext, this.aad(normalized.email))
        } else {
          nextEnvelope = existingEnvelope
        }
      } else {
        throw new EmailConfigError('email/password-required', '请填写邮箱密码。')
      }

      const ownerUserId = await this.readOwnerUserId()
      const saved: SavedEmailConfig = {
        version: 1,
        ...(ownerUserId ? { ownerUserId } : {}),
        email: normalized.email,
        username: normalized.email,
        incoming: server.incoming,
        smtp: server.smtp,
        allowSelfSigned: false,
        updatedAt: Date.now(),
      }
      await this.writeSecretEnvelope(nextEnvelope)
      await this.writeSavedFile(saved)
      this.accountClearedNotice = false
      return this.getSnapshotWithoutReconcile(saved, nextEnvelope, server)
    })
  }

  /** Delete saved local email configuration and encrypted credentials. */
  async clear(): Promise<EmailConfigSnapshot> {
    return this.serialize(async () => {
      await rm(this.configPath, { force: true }).catch(() => undefined)
      await this.deleteSecretEnvelope()
      this.accountClearedNotice = false
      return this.getSnapshotWithoutReconcile(undefined, undefined, this.resolveServerParams())
    })
  }

  private getSnapshotWithoutReconcile(
    saved: StoredEmailRecord | undefined,
    envelope: EncryptedSecretEnvelope | undefined,
    server: ReturnType<EmailConfigStore['resolveServerParams']>,
  ): EmailConfigSnapshot {
    return {
      configured: Boolean(saved && envelope),
      passwordConfigured: Boolean(envelope),
      encryptionBackend: envelope ? envelope.scheme : 'none',
      email: saved?.email ?? '',
      username: saved?.email ?? '',
      incoming: server.incoming,
      smtp: server.smtp,
      allowSelfSigned: false,
      ...(server.emailDomainHint ? { emailDomainHint: server.emailDomainHint } : {}),
      hasDefaults: true,
    }
  }

  /** Fast non-network readiness check used by `readiness.ts` / `nativeMissing()`. */
  async missingReasons(): Promise<string[]> {
    await this.reconcileAccountOwnership()
    let saved: StoredEmailRecord | undefined
    try {
      saved = await this.readSavedFile()
    } catch {
      return ['已保存的办公邮箱配置无法读取，请在「技能 → 办公邮箱 → 设置邮箱」中重新保存。']
    }
    const envelope = await this.readSecretEnvelope()
    if (!saved || !envelope) {
      return ['请先在「技能 → 办公邮箱 → 设置邮箱」中填写邮箱地址与密码。']
    }
    return []
  }

  /** Resolve full runtime credentials in Host memory for IMAP/POP3 and SMTP execution. */
  async resolveActive(): Promise<ResolvedActiveEmailConfig> {
    const cleared = await this.reconcileAccountOwnership()
    if (cleared) {
      throw new EmailConfigError('email/not-configured', '检测到已切换登录账号，原办公邮箱配置已自动清空，请在「技能 → 办公邮箱 → 设置邮箱」重新配置。')
    }
    const saved = await this.readSavedFile()
    const envelope = await this.readSecretEnvelope()
    if (!saved || !envelope) {
      throw new EmailConfigError('email/not-configured', '尚未配置办公邮箱，请前往「技能 → 办公邮箱 → 设置邮箱」填写邮箱地址与密码。')
    }
    const server = this.resolveServerParams()
    const password = await this.vault.decrypt(envelope, this.aad(saved.email))
    return {
      email: saved.email,
      username: saved.email,
      password,
      incoming: server.incoming,
      smtp: server.smtp,
      allowSelfSigned: false,
      encryptionBackend: envelope.scheme,
    }
  }

  /** Resolve a connection-test candidate, reusing the saved encrypted password when omitted. */
  async resolveForTest(request: TestEmailConnectionRequest): Promise<ResolvedActiveEmailConfig> {
    await this.reconcileAccountOwnership()
    const normalized = validateEmailInput(request)
    const server = this.resolveServerParams()
    const suppliedPassword = request.password ?? ''
    if (suppliedPassword.length > 4096 || CONTROL_CHAR_RE.test(suppliedPassword)) {
      throw new EmailConfigError('email/invalid-password', '邮箱密码格式无效或长度超限。')
    }
    if (suppliedPassword.length > 0) {
      return {
        email: normalized.email,
        username: normalized.email,
        password: suppliedPassword,
        incoming: server.incoming,
        smtp: server.smtp,
        allowSelfSigned: false,
        encryptionBackend: await this.vault.detectBackend(),
      }
    }
    const saved = await this.readSavedFile()
    const envelope = await this.readSecretEnvelope()
    if (!saved || !envelope) {
      throw new EmailConfigError('email/password-required', '请输入邮箱密码后再测试连接。')
    }
    try {
      const password = await this.vault.decrypt(envelope, this.aad(saved.email))
      return {
        email: normalized.email,
        username: normalized.email,
        password,
        incoming: server.incoming,
        smtp: server.smtp,
        allowSelfSigned: false,
        encryptionBackend: envelope.scheme,
      }
    } catch (error) {
      if (error instanceof EmailVaultError) throw error
      throw new EmailConfigError('email/secret-unreadable', '无法解密已保存的邮箱密码，请重新输入密码后再测试。')
    }
  }
}
