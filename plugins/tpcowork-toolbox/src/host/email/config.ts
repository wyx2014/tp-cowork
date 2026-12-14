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
  EmailSecurity,
  EmailServerEndpoint,
  SaveEmailConfigRequest,
  TestEmailConnectionRequest,
} from '../../contracts/email.ts'
import { defaultPortFor, readBundledEmailDeployment, type EmailDeploymentDefaults } from './deployment.ts'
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

const securitySchema = z.enum(['ssl', 'starttls', 'none'])
const endpointSchema = z.object({
  host: z.string().trim().min(1).max(255).regex(HOST_RE),
  port: z.number().int().min(1).max(65535),
  security: securitySchema,
}).strict()

const savedEmailConfigSchema = z.object({
  version: z.literal(1),
  ownerUserId: z.string().min(1).max(256).optional(),
  email: z.string().trim().min(3).max(320),
  username: z.string().max(320).default(''),
  pop3: endpointSchema,
  smtp: endpointSchema,
  allowSelfSigned: z.boolean().default(false),
  updatedAt: z.number().int().nonnegative(),
}).strict()

export type SavedEmailConfig = z.infer<typeof savedEmailConfigSchema>

export interface ResolvedActiveEmailConfig {
  email: string
  username: string
  password: string
  pop3: EmailServerEndpoint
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
  input: Pick<SaveEmailConfigRequest, 'email' | 'username' | 'pop3' | 'smtp' | 'allowSelfSigned'>,
): {
  email: string
  username: string
  pop3: EmailServerEndpoint
  smtp: EmailServerEndpoint
  allowSelfSigned: boolean
} {
  const email = input.email.trim()
  if (!isValidEmailAddress(email)) {
    throw new EmailConfigError('email/invalid-address', '请填写有效的邮箱地址。')
  }
  const username = (input.username ?? '').trim()
  if (username.length > 320 || CONTROL_CHAR_RE.test(username)) {
    throw new EmailConfigError('email/invalid-username', '登录账号格式无效。')
  }
  const validateEndpoint = (label: string, ep: EmailServerEndpoint): EmailServerEndpoint => {
    const host = ep.host.trim()
    if (!isValidServerHost(host)) {
      throw new EmailConfigError('email/invalid-host', `请填写有效的 ${label} 服务器地址。`)
    }
    if (!Number.isInteger(ep.port) || ep.port < 1 || ep.port > 65535) {
      throw new EmailConfigError('email/invalid-port', `${label} 端口须为 1–65535 的整数。`)
    }
    const sec = securitySchema.safeParse(ep.security)
    if (!sec.success) {
      throw new EmailConfigError('email/invalid-security', `${label} 加密方式无效。`)
    }
    return { host, port: ep.port, security: sec.data }
  }
  return {
    email,
    username,
    pop3: validateEndpoint('POP3', input.pop3),
    smtp: validateEndpoint('SMTP', input.smtp),
    allowSelfSigned: Boolean(input.allowSelfSigned),
  }
}

function defaultEndpoint(protocol: 'pop3' | 'smtp', deployment?: EmailServerEndpoint): EmailServerEndpoint {
  if (deployment) return { ...deployment }
  const security: EmailSecurity = 'ssl'
  return { host: '', port: defaultPortFor(protocol, security), security }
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

  private async readSavedFile(): Promise<SavedEmailConfig | undefined> {
    try {
      const info = await lstat(this.configPath)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new EmailConfigError('email/config-invalid', '邮箱配置文件无效（拒绝符号链接或非常规文件）。')
      }
      const raw = await readFile(this.configPath, 'utf8')
      const parsed = savedEmailConfigSchema.safeParse(JSON.parse(raw))
      if (!parsed.success) {
        throw new EmailConfigError('email/config-corrupt', '已保存的办公邮箱配置格式损坏，请在「设置 → 办公邮箱」中重新保存。')
      }
      return parsed.data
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
      let saved: SavedEmailConfig | undefined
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

  /** Return public non-secret configuration state for the Settings UI. */
  async getSnapshot(): Promise<EmailConfigSnapshot> {
    await this.reconcileAccountOwnership()
    const deployment = this.defaults()
    const hasDefaults = Boolean(deployment.pop3?.host || deployment.smtp?.host)
    let saved: SavedEmailConfig | undefined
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
      username: saved?.username ?? '',
      pop3: saved?.pop3 ?? defaultEndpoint('pop3', deployment.pop3),
      smtp: saved?.smtp ?? defaultEndpoint('smtp', deployment.smtp),
      allowSelfSigned: saved?.allowSelfSigned ?? deployment.allowSelfSigned ?? false,
      ...(deployment.emailDomainHint ? { emailDomainHint: deployment.emailDomainHint } : {}),
      hasDefaults,
      ...(clearedNotice ? { accountClearedNotice: true } : {}),
    }
  }

  /** Validate, encrypt password if supplied (or preserve existing), and persist settings. */
  async save(request: SaveEmailConfigRequest): Promise<EmailConfigSnapshot> {
    await this.reconcileAccountOwnership()
    const normalized = validateEmailInput(request)
    return this.serialize(async () => {
      let existing: SavedEmailConfig | undefined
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
        throw new EmailConfigError('email/password-required', '请填写邮箱密码或授权码。')
      }

      const ownerUserId = await this.readOwnerUserId()
      const saved: SavedEmailConfig = {
        version: 1,
        ...(ownerUserId ? { ownerUserId } : {}),
        email: normalized.email,
        username: normalized.username,
        pop3: normalized.pop3,
        smtp: normalized.smtp,
        allowSelfSigned: normalized.allowSelfSigned,
        updatedAt: Date.now(),
      }
      await this.writeSecretEnvelope(nextEnvelope)
      await this.writeSavedFile(saved)
      this.accountClearedNotice = false
      return this.getSnapshotWithoutReconcile(saved, nextEnvelope)
    })
  }

  /** Delete saved local email configuration and encrypted credentials. */
  async clear(): Promise<EmailConfigSnapshot> {
    return this.serialize(async () => {
      await rm(this.configPath, { force: true }).catch(() => undefined)
      await this.deleteSecretEnvelope()
      this.accountClearedNotice = false
      return this.getSnapshotWithoutReconcile(undefined, undefined)
    })
  }

  private getSnapshotWithoutReconcile(
    saved: SavedEmailConfig | undefined,
    envelope: EncryptedSecretEnvelope | undefined,
  ): EmailConfigSnapshot {
    const deployment = this.defaults()
    const hasDefaults = Boolean(deployment.pop3?.host || deployment.smtp?.host)
    return {
      configured: Boolean(saved && envelope),
      passwordConfigured: Boolean(envelope),
      encryptionBackend: envelope ? envelope.scheme : 'none',
      email: saved?.email ?? '',
      username: saved?.username ?? '',
      pop3: saved?.pop3 ?? defaultEndpoint('pop3', deployment.pop3),
      smtp: saved?.smtp ?? defaultEndpoint('smtp', deployment.smtp),
      allowSelfSigned: saved?.allowSelfSigned ?? deployment.allowSelfSigned ?? false,
      ...(deployment.emailDomainHint ? { emailDomainHint: deployment.emailDomainHint } : {}),
      hasDefaults,
    }
  }

  /** Fast non-network readiness check used by `readiness.ts` / `nativeMissing()`. */
  async missingReasons(): Promise<string[]> {
    await this.reconcileAccountOwnership()
    let saved: SavedEmailConfig | undefined
    try {
      saved = await this.readSavedFile()
    } catch {
      return ['已保存的办公邮箱配置无法读取，请打开「设置 → 办公邮箱」重新保存。']
    }
    const envelope = await this.readSecretEnvelope()
    if (!saved || !envelope) {
      return ['请先在「设置 → 办公邮箱」中填写邮箱账号、密码与服务器信息。']
    }
    return []
  }

  /** Resolve full runtime credentials in Host memory for POP3/SMTP execution. */
  async resolveActive(): Promise<ResolvedActiveEmailConfig> {
    const cleared = await this.reconcileAccountOwnership()
    if (cleared) {
      throw new EmailConfigError('email/not-configured', '检测到已切换登录账号，原办公邮箱配置已自动清空，请在「设置 → 办公邮箱」重新配置。')
    }
    const saved = await this.readSavedFile()
    const envelope = await this.readSecretEnvelope()
    if (!saved || !envelope) {
      throw new EmailConfigError('email/not-configured', '尚未配置办公邮箱，请前往「设置 → 办公邮箱」填写邮箱账号、密码和服务器信息。')
    }
    const password = await this.vault.decrypt(envelope, this.aad(saved.email))
    return {
      email: saved.email,
      username: saved.username || saved.email,
      password,
      pop3: saved.pop3,
      smtp: saved.smtp,
      allowSelfSigned: saved.allowSelfSigned,
      encryptionBackend: envelope.scheme,
    }
  }

  /** Resolve a connection-test candidate, reusing the saved encrypted password when omitted. */
  async resolveForTest(request: TestEmailConnectionRequest): Promise<ResolvedActiveEmailConfig> {
    await this.reconcileAccountOwnership()
    const normalized = validateEmailInput(request)
    const suppliedPassword = request.password ?? ''
    if (suppliedPassword.length > 4096 || CONTROL_CHAR_RE.test(suppliedPassword)) {
      throw new EmailConfigError('email/invalid-password', '邮箱密码格式无效或长度超限。')
    }
    if (suppliedPassword.length > 0) {
      return {
        email: normalized.email,
        username: normalized.username || normalized.email,
        password: suppliedPassword,
        pop3: normalized.pop3,
        smtp: normalized.smtp,
        allowSelfSigned: normalized.allowSelfSigned,
        encryptionBackend: await this.vault.detectBackend(),
      }
    }
    const saved = await this.readSavedFile()
    const envelope = await this.readSecretEnvelope()
    if (!saved || !envelope) {
      throw new EmailConfigError('email/password-required', '请输入邮箱密码或授权码后再测试连接。')
    }
    try {
      const password = await this.vault.decrypt(envelope, this.aad(saved.email))
      return {
        email: normalized.email,
        username: normalized.username || normalized.email,
        password,
        pop3: normalized.pop3,
        smtp: normalized.smtp,
        allowSelfSigned: normalized.allowSelfSigned,
        encryptionBackend: envelope.scheme,
      }
    } catch (error) {
      if (error instanceof EmailVaultError) throw error
      throw new EmailConfigError('email/secret-unreadable', '无法解密已保存的邮箱密码，请重新输入密码后再测试。')
    }
  }
}
