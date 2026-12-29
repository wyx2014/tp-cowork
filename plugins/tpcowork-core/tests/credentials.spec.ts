import { chmod, lstat, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '../../../../deepseek-harness/vendor/cordis/src/index.ts'
import { applyEntryPatches, entryListSchema, type PatchOptions } from '../../../../deepseek-harness/vendor/include/src/index.ts'
import { boot } from '../../../../deepseek-harness/packages/boot/app-boot/src/index.ts'
import { evaluatePluginCompatibility } from '../../../../deepseek-harness/packages/boot/app-boot/src/plugin-compatibility.ts'
import LocalCredentialProvider from '../../../../deepseek-harness/packages/credentials/credentials-local/src/index.ts'
import { credentialKey, credentialRef } from '../../../../deepseek-harness/packages/credentials/credentials/src/index.ts'
import { withFileLock } from '../../../../deepseek-harness/packages/util/atomic-write/src/index.ts'
import * as CoreCredentials from '../credentials.js'
import { quarantineCorruptCredentials } from '../credentials.js'

const requireHarness = createRequire(new URL('../../../../deepseek-harness/package.json', import.meta.url))
const { load } = requireHarness('js-yaml')

const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  await Promise.all(directories.splice(0).map(async (dir) => {
    await chmod(dir, 0o700).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tpcowork-credentials-'))
  directories.push(dir)
  return dir
}

function captureWarnings(ctx: Context): string[] {
  const warnings: string[] = []
  ctx.logger.warn = ((format: string, ...args: unknown[]) => {
    let i = 0
    warnings.push(String(format).replace(/%[ds]/gu, () => String(args[i++] ?? '')))
  }) as never
  return warnings
}

it('quarantines a 676-byte all-NUL .credentials.yaml, saves 0600 backup, and activates usable credentials', async () => {
  const dir = await makeTempDir()
  const path = join(dir, '.credentials.yaml')
  const zeroPayload = Buffer.alloc(676, 0)
  await writeFile(path, zeroPayload, { mode: 0o600 })

  const ctx = new Context()
  contexts.push(ctx)
  const warnings = captureWarnings(ctx)

  await ctx.plugin(CoreCredentials, { path, watch: false })

  const backupPath = `${path}.corrupt.bak`
  expect(await readFile(backupPath)).toEqual(zeroPayload)
  if (process.platform !== 'win32') expect((await stat(backupPath)).mode & 0o777).toBe(0o600)
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain('676 bytes')
  expect(warnings[0]).toContain('TypeError: must be a mapping')
  expect(warnings[0]).toContain(backupPath)

  const key = credentialKey('client-connection', 'browser-session')
  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: { version: 1, secret: 'recovered' } }))
  expect(await ctx.credentials.readRecord(key)).toEqual({ kind: 'grant', payload: { version: 1, secret: 'recovered' } })
  expect(await readFile(path, 'utf8')).toContain('version: 1')
})

it.each([
  ['truncated prefix before colon', Buffer.from('version'), 'TypeError: must be a mapping'],
  ['invalid truncated YAML', Buffer.from('version: 1\nrecords'), 'Error: MISSING_CHAR'],
  ['DLP binary header', Buffer.from([0x44, 0x4c, 0x50, 0x00, 0xff, 0xfe, 0x89, 0x50]), 'TypeError: must be a mapping'],
  ['unsupported version value (secret-free log)', Buffer.from('version: sk-never-log-this-secret\n'), 'Error: unsupported version'],
])('quarantines %s preserving raw bytes without logging document content', async (_label, payload, expectedSummary) => {
  const dir = await makeTempDir()
  const path = join(dir, '.credentials.yaml')
  await writeFile(path, payload, { mode: 0o600 })

  const ctx = new Context()
  contexts.push(ctx)
  const warnings = captureWarnings(ctx)

  await ctx.plugin(CoreCredentials, { path, watch: false })

  const backupPath = `${path}.corrupt.bak`
  expect(await readFile(backupPath)).toEqual(payload)
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(`${payload.byteLength} bytes`)
  expect(warnings[0]).toContain(expectedSummary)
  expect(warnings[0]).not.toContain('sk-never-log-this-secret')
  expect(ctx.get('credentials')).toBeDefined()
})

it('atomically replaces an existing world-readable backup with a fresh 0600 file', async () => {
  const dir = await makeTempDir()
  const path = join(dir, '.credentials.yaml')
  const backupPath = `${path}.corrupt.bak`
  await writeFile(backupPath, 'stale-backup', { mode: 0o644 })
  if (process.platform !== 'win32') await chmod(backupPath, 0o644)
  const payload = Buffer.from('version: 1\nrecords')
  await writeFile(path, payload, { mode: 0o600 })

  const ctx = new Context()
  contexts.push(ctx)
  captureWarnings(ctx)

  expect(await quarantineCorruptCredentials(ctx, { path, watch: false })).toBe(true)
  expect(await readFile(backupPath)).toEqual(payload)
  if (process.platform !== 'win32') expect((await stat(backupPath)).mode & 0o777).toBe(0o600)
})

it('leaves a valid v1 credentials document untouched with zero writes or locks', async () => {
  const dir = await makeTempDir()
  const path = join(dir, '.credentials.yaml')
  const valid = 'version: 1\nrefs:\n  TEST_TOKEN: intact-secret\n'
  await writeFile(path, valid, { mode: 0o600 })

  const unlinkSpy = vi.fn(unlink)
  const writeSpy = vi.fn(writeFile)
  const lockSpy = vi.fn(withFileLock)
  const ctx = new Context()
  contexts.push(ctx)
  const warnings = captureWarnings(ctx)

  const quarantined = await quarantineCorruptCredentials(
    ctx,
    { path, watch: false },
    { unlink: unlinkSpy, writeFile: writeSpy, withFileLock: lockSpy },
  )
  expect(quarantined).toBe(false)
  expect(unlinkSpy).not.toHaveBeenCalled()
  expect(writeSpy).not.toHaveBeenCalled()
  expect(lockSpy).not.toHaveBeenCalled()
  expect(warnings).toEqual([])
  await expect(lstat(`${path}.corrupt.bak`)).rejects.toMatchObject({ code: 'ENOENT' })

  await ctx.plugin(CoreCredentials, { path, watch: false })
  expect(await ctx.credentials.resolve(credentialRef('TEST_TOKEN'))).toEqual({ value: 'intact-secret', source: 'file' })
  expect(await readFile(path, 'utf8')).toBe(valid)
})

it('leaves a migratable pre-release flat layout untouched for upstream migration', async () => {
  const dir = await makeTempDir()
  const path = join(dir, '.credentials.yaml')
  await writeFile(path, 'DEEPSEEK_API_KEY: sk-flat-migrated\n', { mode: 0o600 })

  const ctx = new Context()
  contexts.push(ctx)
  const warnings = captureWarnings(ctx)

  await ctx.plugin(CoreCredentials, { path, watch: false })

  expect(warnings).toEqual([])
  await expect(lstat(`${path}.corrupt.bak`)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await ctx.credentials.resolve(credentialRef('DEEPSEEK_API_KEY'))).toEqual({
    value: 'sk-flat-migrated',
    source: 'file',
  })
  expect(await readFile(path, 'utf8')).toContain('version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-flat-migrated\n')
})

it('passes absent files, read permission/IO errors, and read-only directories through untouched', async () => {
  const dir = await makeTempDir()
  const missing = join(dir, 'absent.yaml')
  const ctx = new Context()
  contexts.push(ctx)
  const warnings = captureWarnings(ctx)

  expect(await quarantineCorruptCredentials(ctx, { path: missing, watch: false })).toBe(false)
  await ctx.plugin(CoreCredentials, { path: missing, watch: false })
  expect(warnings).toEqual([])
  await expect(lstat(`${missing}.corrupt.bak`)).rejects.toMatchObject({ code: 'ENOENT' })

  const existing = join(dir, 'unreadable.yaml')
  await writeFile(existing, Buffer.alloc(676, 0), { mode: 0o600 })
  for (const code of ['EACCES', 'EBUSY', 'EPERM']) {
    const unlinkSpy = vi.fn(unlink)
    const writeSpy = vi.fn(writeFile)
    const denied = await quarantineCorruptCredentials(ctx, { path: existing, watch: false }, {
      readFile: async () => { throw Object.assign(new Error(code), { code }) },
      unlink: unlinkSpy,
      writeFile: writeSpy,
    })
    expect(denied).toBe(false)
    expect(unlinkSpy).not.toHaveBeenCalled()
    expect(writeSpy).not.toHaveBeenCalled()
  }
  expect(await readFile(existing)).toEqual(Buffer.alloc(676, 0))
  await expect(lstat(`${existing}.corrupt.bak`)).rejects.toMatchObject({ code: 'ENOENT' })

  if (process.platform !== 'win32') {
    const loose = join(dir, 'loose.yaml')
    await writeFile(loose, Buffer.alloc(64, 0), { mode: 0o644 })
    await chmod(loose, 0o644)
    expect(await quarantineCorruptCredentials(ctx, { path: loose, watch: false })).toBe(false)
    expect(await readFile(loose)).toEqual(Buffer.alloc(64, 0))
    await expect(lstat(`${loose}.corrupt.bak`)).rejects.toMatchObject({ code: 'ENOENT' })

    // Read-only parent directory must preserve the original file rather than truncating it.
    const readonlyDir = await makeTempDir()
    const readonlyCred = join(readonlyDir, '.credentials.yaml')
    const recoverable = Buffer.from('version: 1\nrefs:\n  KEY: keep-me\nrecords')
    await writeFile(readonlyCred, recoverable, { mode: 0o600 })
    await chmod(readonlyDir, 0o500)
    try {
      expect(await quarantineCorruptCredentials(ctx, { path: readonlyCred, watch: false })).toBe(false)
      expect(await readFile(readonlyCred)).toEqual(recoverable)
    } finally {
      await chmod(readonlyDir, 0o700)
    }
  }
})

it('skips symlinked credentials files, avoids overwriting symlinked backups, and preserves non-zero data if backup fails', async () => {
  const dir = await makeTempDir()
  const target = join(dir, 'real-target.yaml')
  const link = join(dir, '.credentials-link.yaml')
  await writeFile(target, Buffer.alloc(64, 0), { mode: 0o600 })
  await symlink(target, link)

  const ctx = new Context()
  contexts.push(ctx)
  const warnings = captureWarnings(ctx)

  expect(await quarantineCorruptCredentials(ctx, { path: link, watch: false })).toBe(false)
  expect((await lstat(link)).isSymbolicLink()).toBe(true)
  expect(await readFile(target)).toEqual(Buffer.alloc(64, 0))
  expect(warnings).toEqual([])

  // Non-zero corrupt file when backup path is a symlink: skip symlink AND preserve original bytes.
  const nonZeroCred = join(dir, 'nonzero.yaml')
  const decoy = join(dir, 'decoy.txt')
  const nonZeroPayload = Buffer.from('version: 1\nrefs:\n  API_KEY: intact\nrecords')
  await writeFile(nonZeroCred, nonZeroPayload, { mode: 0o600 })
  await writeFile(decoy, 'do-not-overwrite', { mode: 0o600 })
  await symlink(decoy, `${nonZeroCred}.corrupt.bak`)

  expect(await quarantineCorruptCredentials(ctx, { path: nonZeroCred, watch: false })).toBe(false)
  expect(await readFile(decoy, 'utf8')).toBe('do-not-overwrite')
  expect(await readFile(nonZeroCred)).toEqual(nonZeroPayload)
  expect(warnings).toEqual([])

  // All-zero corrupt file when backup path is a symlink: skip symlink, still recover since no secrets exist.
  const zeroCred = join(dir, 'zero.yaml')
  await writeFile(zeroCred, Buffer.alloc(676, 0), { mode: 0o600 })
  await symlink(decoy, `${zeroCred}.corrupt.bak`)

  expect(await quarantineCorruptCredentials(ctx, { path: zeroCred, watch: false })).toBe(true)
  expect(await readFile(decoy, 'utf8')).toBe('do-not-overwrite')
  await expect(lstat(zeroCred)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain('backup=none')
})

it('re-validates under the writer lock so a concurrent repair is never deleted', async () => {
  const dir = await makeTempDir()
  const path = join(dir, '.credentials.yaml')
  await writeFile(path, Buffer.alloc(676, 0), { mode: 0o600 })
  const valid = 'version: 1\nrefs:\n  CONCURRENT_KEY: fresh-value\n'

  const ctx = new Context()
  contexts.push(ctx)
  const warnings = captureWarnings(ctx)

  const quarantined = await quarantineCorruptCredentials(ctx, { path, watch: false }, {
    withFileLock: async (target, operation) => {
      // Simulate another process repairing the file right before we acquire the lock.
      await writeFile(target, valid, { mode: 0o600 })
      return withFileLock(target, operation)
    },
  })
  expect(quarantined).toBe(false)
  expect(await readFile(path, 'utf8')).toBe(valid)
  expect(warnings).toEqual([])
  await expect(lstat(`${path}.corrupt.bak`)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['EACCES', 'EBUSY', 'EPERM'])('falls back to emptying the file on win32 when unlink hits %s, but never truncates on POSIX', async (code) => {
  const dir = await makeTempDir()
  const winPath = join(dir, `win-${code}.yaml`)
  await writeFile(winPath, Buffer.alloc(676, 0), { mode: 0o600 })

  const ctx = new Context()
  contexts.push(ctx)
  const warnings = captureWarnings(ctx)

  const winRecovered = await quarantineCorruptCredentials(ctx, { path: winPath, watch: false }, {
    platform: 'win32',
    unlink: async () => { throw Object.assign(new Error(code), { code }) },
  })
  expect(winRecovered).toBe(true)
  expect(await readFile(winPath, 'utf8')).toBe('')
  expect(await readFile(`${winPath}.corrupt.bak`)).toEqual(Buffer.alloc(676, 0))
  expect(warnings).toHaveLength(1)

  await ctx.plugin(LocalCredentialProvider, { path: winPath, watch: false })
  await ctx.credentials.set(credentialRef('AFTER_FALLBACK'), 'ok-value')
  expect(await ctx.credentials.resolve(credentialRef('AFTER_FALLBACK'))).toEqual({ value: 'ok-value', source: 'file' })

  // On POSIX, unlink EACCES/EBUSY/EPERM must NOT truncate the original file.
  const posixPath = join(dir, `posix-${code}.yaml`)
  const original = Buffer.from('version: 1\nrecords')
  await writeFile(posixPath, original, { mode: 0o600 })
  const posixRecovered = await quarantineCorruptCredentials(ctx, { path: posixPath, watch: false }, {
    platform: 'linux',
    unlink: async () => { throw Object.assign(new Error(code), { code }) },
  })
  expect(posixRecovered).toBe(false)
  expect(await readFile(posixPath)).toEqual(original)
})

it('recovers a 676-byte all-NUL .credentials.yaml through real boot() while inheriting id: credentials config', async () => {
  const dir = await makeTempDir()
  const credPath = join(dir, 'custom-profile.credentials.yaml')
  const zeroPayload = Buffer.alloc(676, 0)
  await writeFile(credPath, zeroPayload, { mode: 0o600 })

  // Verify shipped cordis.patch.yml cleanly overrides dsh-base and package.json peers pass compatibility checks.
  const base = load(await readFile(resolve('packages/bundle/base/cordis.patch.yml'), 'utf8'), { schema: entryListSchema })
  const original = applyEntryPatches([], base, () => {})
  const coreManifest = JSON.parse(await readFile(resolve(import.meta.dirname, '../package.json'), 'utf8'))
  const corePatch = load(await readFile(resolve(import.meta.dirname, '../cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as PatchOptions[]
  const patchWarnings: string[] = []
  const composed = applyEntryPatches(original, corePatch, message => patchWarnings.push(message))
  expect(patchWarnings).toEqual([])
  expect(composed.find(row => row.id === 'credentials')?.disabled).toBe(true)
  expect(composed.find(row => row.id === 'tpcowork-credentials')?.name).toBe('@tpcowork/dsh-core/credentials')
  expect(evaluatePluginCompatibility(coreManifest)).toBeUndefined()

  // Profile configures `id: credentials` directly; wrapper has no own config and must inherit it.
  const configPath = join(dir, 'cordis.yml')
  await writeFile(configPath, [
    '- id: credentials',
    '  name: "cordis:baseCredentials"',
    '  config:',
    `    path: ${JSON.stringify(credPath)}`,
    '    watch: false',
    '- id: connection',
    '  name: "cordis:connection"',
  ].join('\n') + '\n')

  let connectionActivated = false
  const bootPatches: PatchOptions[] = [
    ...corePatch.filter(patch => patch.id === 'credentials'),
    { insert: [{ id: 'tpcowork-credentials', name: 'cordis:coreCredentials' }] },
  ]
  const ctx = await boot('dsh', configPath, bootPatches, (inner) => {
    inner.loader.builtins.baseCredentials = LocalCredentialProvider
    inner.loader.builtins.coreCredentials = CoreCredentials
    inner.loader.builtins.connection = {
      name: 'connection',
      inject: ['credentials'],
      async apply(connCtx: Context) {
        connectionActivated = true
        const key = credentialKey('client-connection', 'browser-session')
        await connCtx.credentials.modifyRecord(key, async () => ({
          kind: 'grant',
          payload: { version: 1, secret: 'boot-recovered-secret' },
        }))
      },
    }
  })
  contexts.push(ctx)

  expect(connectionActivated).toBe(true)
  expect(await readFile(`${credPath}.corrupt.bak`)).toEqual(zeroPayload)
  expect(await ctx.credentials.readRecord(credentialKey('client-connection', 'browser-session'))).toEqual({
    kind: 'grant',
    payload: { version: 1, secret: 'boot-recovered-secret' },
  })
  expect(await readFile(credPath, 'utf8')).toContain('boot-recovered-secret')
})

it('yields when a user profile explicitly re-enables upstream id: credentials', async () => {
  const dir = await makeTempDir()
  const credPath = join(dir, 'upstream.credentials.yaml')
  await writeFile(credPath, 'version: 1\nrefs:\n  UPSTREAM_KEY: active\n', { mode: 0o600 })

  const configPath = join(dir, 'cordis.yml')
  await writeFile(configPath, [
    '- id: credentials',
    '  name: "cordis:baseCredentials"',
    '  config:',
    `    path: ${JSON.stringify(credPath)}`,
    '    watch: false',
    '- id: connection',
    '  name: "cordis:connection"',
  ].join('\n') + '\n')

  const bootPatches: PatchOptions[] = [
    { id: 'credentials', disabled: true },
    { insert: [{ id: 'tpcowork-credentials', name: 'cordis:coreCredentials' }] },
    { id: 'credentials', disabled: false },
  ]
  const ctx = await boot('dsh', configPath, bootPatches, (inner) => {
    inner.loader.builtins.baseCredentials = LocalCredentialProvider
    inner.loader.builtins.coreCredentials = CoreCredentials
    inner.loader.builtins.connection = { name: 'connection', inject: ['credentials'], apply() {} }
  })
  contexts.push(ctx)

  expect(await ctx.credentials.resolve(credentialRef('UPSTREAM_KEY'))).toEqual({ value: 'active', source: 'file' })
})
