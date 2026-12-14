import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { CredentialKey, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { createDesktopSecretVault, SECRET_BRIDGE_CHANNEL, SECRET_BRIDGE_VERSION } from '../native/secret-vault-desktop.ts'
import { EmailConfigStore, emailSecretCredentialKey } from '../src/host/email/config.ts'
import { loadEmailDeployment } from '../src/host/email/deployment.ts'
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

describe('EmailConfigStore, deployment defaults & account switch cleanup', () => {
  it('merges enterprise deployment defaults, persists encrypted credentials without plaintext leak, and clears on account switch', async () => {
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
      TPCOWORK_EMAIL_POP3_PORT: '995',
      TPCOWORK_EMAIL_POP3_SECURITY: 'ssl',
      TPCOWORK_EMAIL_SMTP_HOST: 'smtp.corp.local',
      TPCOWORK_EMAIL_SMTP_PORT: '465',
      TPCOWORK_EMAIL_SMTP_SECURITY: 'ssl',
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

    // Unconfigured snapshot exposes enterprise defaults cleanly
    const initial = await store.getSnapshot()
    expect(initial.configured).toBe(false)
    expect(initial.hasDefaults).toBe(true)
    expect(initial.pop3).toEqual({ host: 'pop3.corp.local', port: 995, security: 'ssl' })
    expect(initial.smtp).toEqual({ host: 'smtp.corp.local', port: 465, security: 'ssl' })
    expect(initial.allowSelfSigned).toBe(true)
    expect(initial.emailDomainHint).toBe('corp.local')

    // Save config with secret password
    const secretPass = 'TopSecretMailboxPass!2026'
    const saved = await store.save({
      email: 'alice@corp.local',
      password: secretPass,
      pop3: { host: 'pop3.corp.local', port: 995, security: 'ssl' },
      smtp: { host: 'smtp.corp.local', port: 465, security: 'ssl' },
      allowSelfSigned: true,
    })
    expect(saved.configured).toBe(true)
    expect(saved.passwordConfigured).toBe(true)
    expect(saved.encryptionBackend).toBe('aes-256-gcm')
    expect(JSON.stringify(saved)).not.toContain(secretPass)

    // Verify disk file has 0o600 and zero plaintext password
    const diskText = await readFile(join(profileDir, 'email-config.json'), 'utf8')
    expect(diskText).not.toContain(secretPass)
    expect(diskText).toContain('"ownerUserId": "emp-1001"')
    if (process.platform !== 'win32') {
      expect((await stat(join(profileDir, 'email-config.json'))).mode & 0o777).toBe(0o600)
    }

    // Verify credential store holds ciphertext, never plaintext
    const credRecord = creds.records.get(`${emailSecretCredentialKey.namespace}:${emailSecretCredentialKey.id}`)
    expect(credRecord?.kind).toBe('grant')
    expect(JSON.stringify(credRecord)).not.toContain(secretPass)

    // Re-saving without password preserves secret; changing email re-encrypts under new AAD
    await store.save({
      email: 'alice.renamed@corp.local',
      pop3: { host: 'pop3.corp.local', port: 995, security: 'ssl' },
      smtp: { host: 'smtp.corp.local', port: 465, security: 'ssl' },
      allowSelfSigned: false,
    })
    const active = await store.resolveActive()
    expect(active.email).toBe('alice.renamed@corp.local')
    expect(active.password).toBe(secretPass)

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
    expect(await store.missingReasons()).toHaveLength(1)
  })
})
