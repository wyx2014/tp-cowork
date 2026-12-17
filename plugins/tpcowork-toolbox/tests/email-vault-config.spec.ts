import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { CredentialKey, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { createDesktopSecretVault, SECRET_BRIDGE_CHANNEL, SECRET_BRIDGE_VERSION } from '../native/secret-vault-desktop.ts'
import { EmailConfigStore, emailSecretCredentialKey } from '../src/host/email/config.ts'
import {
  BUILTIN_EMAIL_ALLOW_SELF_SIGNED,
  BUILTIN_EMAIL_INCOMING_DEFAULT,
  BUILTIN_EMAIL_POP3_DEFAULT,
  BUILTIN_EMAIL_SMTP_DEFAULT,
  defaultPortFor,
  loadEmailDeployment,
  resolveEmailDeployment,
} from '../src/host/email/deployment.ts'
import { saveEmailConfigRequestSchema, testEmailConnectionRequestSchema } from '../src/host/email/remote.ts'
import { EmailSecretVault, type SafeStorageClient } from '../src/host/email/vault.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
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
    records,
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

function createFakeSafeStorageIpc(options: { available: boolean; backend?: string; prefix?: string; platform?: NodeJS.Platform }): SafeStorageClient {
  const prefix = options.prefix ?? 'ENC::'
  const desktop = createDesktopSecretVault({
    isEncryptionAvailable: () => options.available,
    getSelectedStorageBackend: () => options.backend ?? 'keychain',
    encryptString: (text: string) => Buffer.from(`${prefix}${text}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const str = buf.toString('utf8')
      if (!str.startsWith(prefix)) throw new Error('corrupt')
      return str.slice(prefix.length)
    },
  }, options.platform ?? process.platform)
  const send = (op: string, payload?: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) => {
    desktop.handleHost(
      { type: SECRET_BRIDGE_CHANNEL, version: SECRET_BRIDGE_VERSION, kind: 'request', id: 'req-1', op, ...(payload ? { payload } : {}) },
      msg => {
        const record = msg as { error?: { code?: string }; value?: Record<string, unknown> }
        if (record.error) reject(new Error(record.error.code ?? 'error'))
        else resolve(record.value ?? {})
      },
    )
  })
  return {
    async status() {
      const val = await send('secret:status')
      return { available: val.available === true, backend: String(val.backend ?? 'unavailable') }
    },
    async encrypt(plaintext: string) {
      const val = await send('secret:encrypt', { plaintext })
      return { ciphertext: String(val.ciphertext), backend: String(val.backend ?? 'os') }
    },
    async decrypt(ciphertext: string) {
      const val = await send('secret:decrypt', { ciphertext })
      return { plaintext: String(val.plaintext) }
    },
  }
}

describe('EmailSecretVault & Desktop safeStorage bridge', () => {
  it('uses Electron safeStorage when strong OS backend is available', async () => {
    const home = await tempDir('tp-email-vault-')
    const ipc = createFakeSafeStorageIpc({ available: true, backend: 'keychain' })
    const vault = new EmailSecretVault(home, ipc)

    expect(await vault.detectBackend()).toBe('safeStorage')
    const envelope = await vault.encrypt('MyCorpPassword#42', 'aad-alice')
    expect(envelope.scheme).toBe('safeStorage')
    expect(envelope.ciphertext).not.toContain('MyCorpPassword#42')
    expect(await vault.decrypt(envelope, 'aad-alice')).toBe('MyCorpPassword#42')
  })

  it('rejects Linux basic_text safeStorage and automatically degrades to 0o600 local key + AES-256-GCM', async () => {
    const home = await tempDir('tp-email-vault-linux-')
    const basicTextIpc = createFakeSafeStorageIpc({ available: true, backend: 'basic_text' })
    const vault = new EmailSecretVault(home, basicTextIpc)

    expect(await vault.detectBackend()).toBe('aes-256-gcm')
    const envelope = await vault.encrypt('LinuxCorpPass!99', 'aad-bob')
    expect(envelope.scheme).toBe('aes-256-gcm')
    expect(envelope.ciphertext).not.toContain('LinuxCorpPass!99')
    expect(await vault.decrypt(envelope, 'aad-bob')).toBe('LinuxCorpPass!99')

    if (process.platform !== 'win32') {
      const keyStat = await stat(join(home, '.tpcowork-email.key'))
      expect(keyStat.mode & 0o777).toBe(0o600)
    }

    // Wrong AAD MUST fail GCM authentication
    await expect(vault.decrypt(envelope, 'aad-eve')).rejects.toThrow(/解密/)
    // Tampered ciphertext MUST fail GCM authentication
    const tampered = { ...envelope, ciphertext: Buffer.from('tampered-bytes').toString('base64') }
    await expect(vault.decrypt(tampered, 'aad-bob')).rejects.toThrow(/解密/)
  })

  it('rejects symlinked local master key file', async () => {
    const home = await tempDir('tp-email-vault-sym-')
    const fakeKey = join(home, 'elsewhere.key')
    await writeFile(fakeKey, Buffer.alloc(32, 7))
    await symlink(fakeKey, join(home, '.tpcowork-email.key'))
    const vault = new EmailSecretVault(home, null)
    await expect(vault.encrypt('secret', 'aad')).rejects.toThrow(/符号链接/)
  })
})

describe('EmailConfigStore, built-in corporate defaults, legacy convergence & account switch cleanup', () => {
  it('defaults to built-in corporate read-only IMAP:143 (none) & SMTP:25 (none), respects explicit POP3/IMAP overrides, and rejects UI-supplied server parameters', async () => {
    const root = await tempDir('tp-email-builtin-')
    const builtIn = await loadEmailDeployment(new URL(`file://${root}/`), {})
    expect(builtIn.incoming).toEqual(BUILTIN_EMAIL_INCOMING_DEFAULT)
    expect(builtIn.incoming).toEqual({ protocol: 'imap', host: 'imap.intra.cntaiping.com', port: 143, security: 'none' })
    expect(builtIn.smtp).toEqual(BUILTIN_EMAIL_SMTP_DEFAULT)
    expect(builtIn.smtp).toEqual({ host: 'smtp.intra.cntaiping.com', port: 25, security: 'none' })
    expect(builtIn.allowSelfSigned).toBe(BUILTIN_EMAIL_ALLOW_SELF_SIGNED)
    expect(builtIn.allowSelfSigned).toBe(false)
    expect(defaultPortFor('imap', 'none')).toBe(143)
    expect(defaultPortFor('imap', 'starttls')).toBe(143)
    expect(defaultPortFor('imap', 'ssl')).toBe(993)

    // Explicit POP3 override via email-defaults.local.json or env MUST be respected
    const pop3FromFile = resolveEmailDeployment({ pop3: { host: 'pop3.override.local', port: 110, security: 'none' } }, {})
    expect(pop3FromFile.incoming).toEqual({ protocol: 'pop3', host: 'pop3.override.local', port: 110, security: 'none' })
    const pop3FromEnvProtocol = resolveEmailDeployment({}, { TPCOWORK_EMAIL_PROTOCOL: 'pop3' })
    expect(pop3FromEnvProtocol.incoming).toEqual({ protocol: 'pop3', ...BUILTIN_EMAIL_POP3_DEFAULT })
    const pop3FromEnvHost = resolveEmailDeployment({}, {
      TPCOWORK_EMAIL_POP3_HOST: 'pop3.env.local',
      TPCOWORK_EMAIL_POP3_SECURITY: 'ssl',
    })
    expect(pop3FromEnvHost.incoming).toEqual({ protocol: 'pop3', host: 'pop3.env.local', port: 995, security: 'ssl' })

    // Explicit IMAP override via env auto-adjusts default port when security changes
    const imapTlsEnv = resolveEmailDeployment({}, {
      TPCOWORK_EMAIL_IMAP_HOST: 'imap.tls.local',
      TPCOWORK_EMAIL_IMAP_SECURITY: 'ssl',
    })
    expect(imapTlsEnv.incoming).toEqual({ protocol: 'imap', host: 'imap.tls.local', port: 993, security: 'ssl' })

    // Strict Typert wire schemas reject stray server/username/self-signed fields from Client UI.
    expect(saveEmailConfigRequestSchema.safeParse({ email: 'a@cntaiping.com', password: 'pw' }).success).toBe(true)
    expect(testEmailConnectionRequestSchema.safeParse({ email: 'a@cntaiping.com' }).success).toBe(true)
    expect(saveEmailConfigRequestSchema.safeParse({
      email: 'a@cntaiping.com',
      username: 'other',
    }).success).toBe(false)
    expect(saveEmailConfigRequestSchema.safeParse({
      email: 'a@cntaiping.com',
      incoming: { protocol: 'imap', host: 'evil.test', port: 993, security: 'ssl' },
    }).success).toBe(false)
    expect(saveEmailConfigRequestSchema.safeParse({
      email: 'a@cntaiping.com',
      pop3: { host: 'evil.test', port: 995, security: 'ssl' },
    }).success).toBe(false)
    expect(testEmailConnectionRequestSchema.safeParse({
      email: 'a@cntaiping.com',
      allowSelfSigned: true,
    }).success).toBe(false)
  })

  it('automatically upgrades legacy POP3-only email-config.json (without protocol) to built-in corporate IMAP:143 (none)', async () => {
    const root = await tempDir('tp-email-legacy-upgrade-')
    const profileDir = join(root, 'profile')
    const homeDir = join(root, 'home')
    const creds = fakeCredentials()
    const ctx = new Context()
    ctx.provide('credentials' as never, creds.service as never)
    cleanups.push(() => ctx.fiber.dispose())

    const vault = new EmailSecretVault(homeDir, createFakeSafeStorageIpc({ available: false }))
    const store = new EmailConfigStore(ctx, {
      profileDir,
      homeDir,
      vault,
      defaults: () => resolveEmailDeployment({}, {}),
      readOwnerUserId: async () => 'emp-legacy',
    })

    // First save to populate encrypted secret envelope, then overwrite email-config.json with legacy POP3-only payload
    await store.save({ email: 'legacy@cntaiping.com', password: 'LegacyPass#2026' })
    const diskPath = join(profileDir, 'email-config.json')
    await writeFile(diskPath, JSON.stringify({
      version: 1,
      ownerUserId: 'emp-legacy',
      email: 'legacy@cntaiping.com',
      username: 'legacy@cntaiping.com',
      pop3: { host: 'pop3.intra.cntaiping.com', port: 110, security: 'none' },
      smtp: { host: 'smtp.intra.cntaiping.com', port: 25, security: 'none' },
      allowSelfSigned: false,
      updatedAt: 1_700_000_000_000,
    }, null, 2) + '\n')

    const snap = await store.getSnapshot()
    expect(snap.configured).toBe(true)
    expect(snap.incoming).toEqual({ protocol: 'imap', host: 'imap.intra.cntaiping.com', port: 143, security: 'none' })
    expect(snap.smtp).toEqual({ host: 'smtp.intra.cntaiping.com', port: 25, security: 'none' })

    const active = await store.resolveActive()
    expect(active.password).toBe('LegacyPass#2026')
    expect(active.incoming).toEqual({ protocol: 'imap', host: 'imap.intra.cntaiping.com', port: 143, security: 'none' })
  })

  it('merges deployment overrides, persists encrypted credentials without plaintext leak, converges legacy files, and clears on account switch', async () => {
    const root = await tempDir('tp-email-cfg-')
    const profileDir = join(root, 'profile')
    const homeDir = join(root, 'home')
    const creds = fakeCredentials()
    const ctx = new Context()
    ctx.provide('credentials' as never, creds.service as never)
    cleanups.push(() => ctx.fiber.dispose())

    let currentHubUser: string | undefined = 'emp-1001'
    const defaults = await loadEmailDeployment(new URL(`file://${root}/`), {
      TPCOWORK_EMAIL_POP3_HOST: 'pop3.corp.local',
      TPCOWORK_EMAIL_POP3_PORT: '1110',
      TPCOWORK_EMAIL_POP3_SECURITY: 'none',
      TPCOWORK_EMAIL_SMTP_HOST: 'smtp.corp.local',
      TPCOWORK_EMAIL_SMTP_PORT: '2525',
      TPCOWORK_EMAIL_SMTP_SECURITY: 'none',
      TPCOWORK_EMAIL_ALLOW_SELF_SIGNED: 'true',
      TPCOWORK_EMAIL_DOMAIN_HINT: 'corp.local',
    })

    const vault = new EmailSecretVault(homeDir, createFakeSafeStorageIpc({ available: false }))
    const store = new EmailConfigStore(ctx, {
      profileDir,
      homeDir,
      vault,
      defaults: () => defaults,
      readOwnerUserId: async () => currentHubUser,
    })

    // Unconfigured snapshot exposes resolved defaults with allowSelfSigned forced false
    const initial = await store.getSnapshot()
    expect(initial.configured).toBe(false)
    expect(initial.hasDefaults).toBe(true)
    expect(initial.incoming).toEqual({ protocol: 'pop3', host: 'pop3.corp.local', port: 1110, security: 'none' })
    expect(initial.smtp).toEqual({ host: 'smtp.corp.local', port: 2525, security: 'none' })
    expect(initial.allowSelfSigned).toBe(false)
    expect(initial.emailDomainHint).toBe('corp.local')

    // Save config with only email + password
    const secretPass = 'TopSecretMailboxPass!2026'
    const saved = await store.save({
      email: 'alice@corp.local',
      password: secretPass,
    })
    expect(saved.configured).toBe(true)
    expect(saved.passwordConfigured).toBe(true)
    expect(saved.encryptionBackend).toBe('aes-256-gcm')
    expect(saved.username).toBe('alice@corp.local')
    expect(saved.allowSelfSigned).toBe(false)
    expect(JSON.stringify(saved)).not.toContain(secretPass)

    // Verify disk file has 0o600 and zero plaintext password
    const diskPath = join(profileDir, 'email-config.json')
    const diskText = await readFile(diskPath, 'utf8')
    expect(diskText).not.toContain(secretPass)
    expect(diskText).toContain('"ownerUserId": "emp-1001"')
    if (process.platform !== 'win32') {
      expect((await stat(diskPath)).mode & 0o777).toBe(0o600)
    }

    // Verify credential store holds ciphertext, never plaintext
    const credRecord = creds.records.get(`${emailSecretCredentialKey.namespace}:${emailSecretCredentialKey.id}`)
    expect(credRecord?.kind).toBe('grant')
    expect(JSON.stringify(credRecord)).not.toContain(secretPass)

    // Simulate upgraded legacy email-config.json with stale custom host/port/TLS/username/allowSelfSigned=true
    await writeFile(diskPath, JSON.stringify({
      version: 1,
      ownerUserId: 'emp-1001',
      email: 'alice@corp.local',
      username: 'stale-custom-login',
      pop3: { host: 'legacy-broken.invalid', port: 995, security: 'ssl' },
      smtp: { host: 'legacy-broken.invalid', port: 465, security: 'ssl' },
      allowSelfSigned: true,
      updatedAt: 1_700_000_000_000,
    }, null, 2) + '\n')

    // Snapshot, active resolution, and connection test MUST converge to built-in/override servers & email username!
    const legacySnapshot = await store.getSnapshot()
    expect(legacySnapshot.configured).toBe(true)
    expect(legacySnapshot.username).toBe('alice@corp.local')
    expect(legacySnapshot.incoming).toEqual({ protocol: 'pop3', host: 'pop3.corp.local', port: 1110, security: 'none' })
    expect(legacySnapshot.smtp).toEqual({ host: 'smtp.corp.local', port: 2525, security: 'none' })
    expect(legacySnapshot.allowSelfSigned).toBe(false)

    const legacyActive = await store.resolveActive()
    expect(legacyActive.username).toBe('alice@corp.local')
    expect(legacyActive.password).toBe(secretPass)
    expect(legacyActive.incoming).toEqual({ protocol: 'pop3', host: 'pop3.corp.local', port: 1110, security: 'none' })
    expect(legacyActive.smtp).toEqual({ host: 'smtp.corp.local', port: 2525, security: 'none' })
    expect(legacyActive.allowSelfSigned).toBe(false)

    const legacyTestCandidate = await store.resolveForTest({ email: 'alice@corp.local' })
    expect(legacyTestCandidate.username).toBe('alice@corp.local')
    expect(legacyTestCandidate.password).toBe(secretPass)
    expect(legacyTestCandidate.incoming).toEqual({ protocol: 'pop3', host: 'pop3.corp.local', port: 1110, security: 'none' })
    expect(legacyTestCandidate.smtp).toEqual({ host: 'smtp.corp.local', port: 2525, security: 'none' })
    expect(legacyTestCandidate.allowSelfSigned).toBe(false)

    // Re-saving without password preserves secret, re-encrypts under new AAD, and rewrites converged disk config
    await store.save({ email: 'alice.renamed@corp.local' })
    const active = await store.resolveActive()
    expect(active.email).toBe('alice.renamed@corp.local')
    expect(active.username).toBe('alice.renamed@corp.local')
    expect(active.password).toBe(secretPass)
    const convergedDisk = JSON.parse(await readFile(diskPath, 'utf8')) as Record<string, unknown>
    expect(convergedDisk.username).toBe('alice.renamed@corp.local')
    expect(convergedDisk.allowSelfSigned).toBe(false)
    expect(convergedDisk.incoming).toEqual({ protocol: 'pop3', host: 'pop3.corp.local', port: 1110, security: 'none' })
    expect(convergedDisk.smtp).toEqual({ host: 'smtp.corp.local', port: 2525, security: 'none' })

    // Same employee logs out (undefined) and logs back in -> config RETAINED!
    currentHubUser = undefined
    expect((await store.getSnapshot()).configured).toBe(true)
    currentHubUser = 'emp-1001'
    const relogin = await store.getSnapshot()
    expect(relogin.configured).toBe(true)
    expect(relogin.accountClearedNotice).toBeUndefined()

    // Different employee logs in -> config and encrypted credentials AUTOMATICALLY WIPED!
    currentHubUser = 'emp-2002'
    const switched = await store.getSnapshot()
    expect(switched.configured).toBe(false)
    expect(switched.passwordConfigured).toBe(false)
    expect(switched.email).toBe('')
    expect(switched.accountClearedNotice).toBe(true)
    expect(creds.records.size).toBe(0)
    const reasons = await store.missingReasons()
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toContain('技能 → 办公邮箱 → 设置邮箱')
    expect(reasons[0]).not.toContain('设置 → 办公邮箱')
  })
})
