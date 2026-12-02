import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { chmod, mkdir, readdir, readFile, writeFile, symlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { skillsFixture } from './skills-fixture.ts'
import { fingerprint, readTree, sha256, validateFiles } from '../src/host/installer/files.ts'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'
const { zipSync } = createRequire(resolve(import.meta.dirname, '../../../../deepseek-harness/package.json'))('fflate') as {
  zipSync(files: Record<string, Uint8Array>): Uint8Array
}
const text = (body: string) => `---\nname: sample\ndescription: A sample\n---\n${body}\n`
async function draft(home: string, body = 'first') {
  const path = join(home, 'draft')
  await mkdir(join(path, 'assets'), { recursive: true })
  await writeFile(join(path, 'SKILL.md'), text(body))
  await writeFile(join(path, 'assets/data.txt'), 'complete resource')
  return path
}
describe('unified installer', () => {
  it('creates manually authored skills through the real Gateway and native discovery, preserving conflicts', async () => {
    const { ctx, installer, dir } = await skillsFixture()
    const prepared = await ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxInstaller', method: 'prepareSkill', args: { request: { content: text('Manually authored instructions.') } } }) as { importId: string }
    const request = { requestId: 'manual', source: { kind: 'local' as const, importId: prepared.importId }, scope: { kind: 'user' as const }, conflict: 'reject' as const }
    expect((await installer.install(request)).state).toBe('installed')
    expect((await ctx.skills.get('sample'))?.content).toBe('Manually authored instructions.')
    expect((await installer.install(request)).state).toBe('installed')
    const conflict = await installer.prepareSkill({ content: text('Replacement instructions.') })
    expect((await installer.install({ ...request, requestId: 'manual-conflict', source: { kind: 'local', importId: conflict.importId } })).error?.code).toBe('skills/name-conflict')
    expect(await readFile(join(dir, 'skills/sample/SKILL.md'), 'utf8')).toContain('Manually authored instructions.')
    await expect(installer.prepareSkill({ content: text('Missing [script](scripts/missing.py)') })).rejects.toMatchObject({ code: 'skills/missing-resource' })
  })
  it('releases completed imports and expires old previews without permanently exhausting import slots', async () => {
    const { installer } = await skillsFixture()
    const first = await installer.prepareSkill({ content: text('Preview') })
    let latest = first
    for (let index = 0; index < 40; index++) latest = await installer.prepareSkill({ content: text('Preview ' + index) })
    const request = { requestId: 'old-preview', source: { kind: 'local' as const, importId: first.importId }, scope: { kind: 'user' as const }, conflict: 'reject' as const }
    expect((await installer.install(request)).error?.code).toBe('skills/import-expired')
    expect((await installer.install({ ...request, requestId: 'latest-preview', source: { kind: 'local', importId: latest.importId } })).state).toBe('installed')
    expect((await installer.install({ ...request, requestId: 'consumed-preview', source: { kind: 'local', importId: latest.importId } })).error?.code).toBe('skills/import-expired')
    const expiring = await installer.prepareSkill({ content: text('Expires') })
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60 * 1000)
    try { expect((await installer.install({ ...request, requestId: 'expired-preview', source: { kind: 'local', importId: expiring.importId } })).error?.code).toBe('skills/import-expired') }
    finally { clock.mockRestore() }
  })
  it('imports full resources, updates an owned tree, rejects user edits, and preserves foreign names', async () => {
    const { ctx, installer, home, dir } = await skillsFixture()
    const path = await draft(home)
    const first = await installer.prepareLocalImport({ path })
    const request = { requestId: 'first', source: { kind: 'local' as const, importId: first.importId }, scope: { kind: 'user' as const }, conflict: 'reject' as const }
    const result = await installer.install(request)
    expect(result.state).toBe('installed')
    expect(await installer.install(request)).toEqual(result)
    expect(await readFile(join(dir, 'skills/sample/assets/data.txt'), 'utf8')).toBe('complete resource')
    expect((await ctx.skills.get('sample'))?.content).toBe('first')
    await writeFile(join(path, 'SKILL.md'), text('updated'))
    const update = await installer.prepareLocalImport({ path })
    expect((await installer.install({ ...request, requestId: 'reject-update', source: { kind: 'local', importId: update.importId } })).state).toBe('failed')
    expect((await installer.install({ ...request, requestId: 'update', source: { kind: 'local', importId: update.importId }, conflict: 'replace-owned' })).state).toBe('installed')
    expect((await ctx.skills.get('sample'))?.content).toBe('updated')
    await writeFile(join(dir, 'skills/sample/assets/data.txt'), 'user edit')
    expect((await installer.install({ ...request, requestId: 'preserve-edit', source: { kind: 'local', importId: update.importId }, conflict: 'replace-owned' })).state).toBe('failed')
    expect(await readFile(join(dir, 'skills/sample/assets/data.txt'), 'utf8')).toBe('user edit')
    const catalog = await ctx.toolboxSkills.inventory({})
    await ctx.toolboxSkills.remove({ id: result.skillId!, expectedRevision: catalog.revision })
    await expect(readFile(join(dir, 'skills/sample/assets/data.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('rejects traversal, duplicate names, invalid hashes, symlinks and missing resources', async () => {
    const { installer, home, dir } = await skillsFixture()
    const path = await draft(home)
    await symlink('/etc/hosts', join(path, 'assets/link'))
    await expect(installer.prepareLocalImport({ path })).rejects.toMatchObject({ code: 'skills/symlink' })
    const bytes = Buffer.from(text('safe'))
    const file = { path: 'SKILL.md', bytes, sha256: sha256(bytes) }
    for (const bad of ['../evil','/absolute','a\\b','a//b','.toolbox-install.json','C:/escape']) expect(() => validateFiles([file, { ...file, path: bad }], 99999, 100)).toThrow()
    expect(() => validateFiles([file, { ...file, path: 'skill.md' }], 99999, 100)).toThrowError(expect.objectContaining({ code: 'skills/resource-conflict' }))
    expect(() => validateFiles([{ ...file, sha256: 'bad' }], 99999, 100)).toThrowError(expect.objectContaining({ code: 'skills/resource-hash' }))
    expect(() => validateFiles([file], 1, 100)).toThrowError(expect.objectContaining({ code: 'skills/resource-size' }))
    const meta = Buffer.from(JSON.stringify({ requiredFiles: ['missing.bin'] }))
    expect(() => validateFiles([file, { path: 'toolbox.json', bytes: meta, sha256: sha256(meta) }], 99999, 100)).toThrowError(expect.objectContaining({ code: 'skills/missing-resource' }))
    await mkdir(join(dir, 'skills/sample'), { recursive: true })
    await writeFile(join(dir, 'skills/sample/SKILL.md'), text('foreign'))
    const source = join(home, 'clean'); await mkdir(source); await writeFile(join(source, 'SKILL.md'), bytes)
    const prepared = await installer.prepareLocalImport({ path: source })
    expect((await installer.install({ requestId: 'foreign', source: { kind: 'local', importId: prepared.importId }, scope: { kind: 'user' }, conflict: 'replace-owned' })).error?.code).toBe('skills/not-owned')
    expect(await readFile(join(dir, 'skills/sample/SKILL.md'), 'utf8')).toContain('foreign')
  })
  it('shares TpcoworkHub validation, rejects fingerprint mismatches, and cancels before commit', async () => {
    const { installer, home, dir } = await skillsFixture()
    const path = await draft(home)
    const files = await readTree(path, 99999, 100)
    const release = installer.registerSource('tpcoworkhub', async () => files)
    const source = { kind: 'tpcoworkhub' as const, skillId: 'public-1', versionId: 'v1', fingerprint: fingerprint(files) }
    const request = { requestId: 'hub', source, scope: { kind: 'user' as const }, conflict: 'reject' as const }
    expect((await installer.install({ ...request, requestId: 'bad-hub', source: { ...source, fingerprint: '0'.repeat(64) } })).error?.code).toBe('skills/package-hash')
    const pending = installer.install({ ...request, requestId: 'cancel' }); await installer.cancel({ operationId: 'cancel' })
    expect((await pending).state).toBe('cancelled')
    expect((await installer.install(request)).state).toBe('installed')
    expect(JSON.parse(await readFile(join(dir, 'skills/sample/.toolbox-install.json'), 'utf8')).source).toBe('tpcoworkhub:public-1')
    release()
    expect((await installer.install({ ...request, requestId: 'no-hub' })).error?.code).toBe('skills/source-unavailable')
  })
  it('rejects a same-name skill owned by another DSH provider', async () => {
    const { ctx, installer, home } = await skillsFixture()
    ctx.skills.register({ name: 'sample', description: 'User runtime', source: 'runtime', content: 'Keep this definition' })
    const path = await draft(home)
    const source = await installer.prepareLocalImport({ path })
    const result = await installer.install({ requestId: 'provider-conflict', source: { kind: 'local', importId: source.importId }, scope: { kind: 'user' }, conflict: 'replace-owned' })
    expect(result).toMatchObject({ state: 'failed', error: { code: 'skills/name-conflict' } })
    expect((await ctx.skills.get('sample'))?.content).toBe('Keep this definition')
  })
  it('refuses installation when another provider cannot complete discovery', async () => {
    const { ctx, installer, home, dir } = await skillsFixture()
    ctx.skills.registerProvider(() => ({ name: 'offline', list: async () => ({ candidates: [], complete: false }), get: async () => undefined }))
    const path = await draft(home)
    const source = await installer.prepareLocalImport({ path })
    const result = await installer.install({ requestId: 'incomplete', source: { kind: 'local', importId: source.importId }, scope: { kind: 'user' }, conflict: 'reject' })
    expect(result).toMatchObject({ state: 'failed', error: { code: 'skills/incomplete-inventory' } })
    await expect(readFile(join(dir, 'skills/sample/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('separates source-mismatch, not-owned, user-modified and name-conflict and supports explicit replace-user across all 6 legacy/conflict cases', async () => {
    const { ctx, installer, userRoot } = await skillsFixture({ separateUserRoot: true })
    const makeSkill = (name: string, body: string) => {
      const bytes = Buffer.from(`---\nname: ${name}\ndescription: Test skill\n---\n${body}\n`)
      return [{ path: 'SKILL.md', bytes, sha256: sha256(bytes) }]
    }
    const filesA = makeSkill('self-improvement', 'Version from wangyb')
    const filesBv1 = makeSkill('self-improvement', 'Version 1.0.0 from admin')
    const filesBv2 = makeSkill('self-improvement', 'Version 1.0.2 from admin')
    const packages = new Map<string, { files: ReturnType<typeof makeSkill>; hubEndpoint: string; slug: string }>([
      ['skill-a:v1', { files: filesA, hubEndpoint: 'http://localhost:8080', slug: 'self-improving-agent' }],
      ['skill-b:v1', { files: filesBv1, hubEndpoint: 'http://localhost:8080', slug: 'self-improvement' }],
      ['skill-b:v2', { files: filesBv2, hubEndpoint: 'http://localhost:8080', slug: 'self-improvement' }],
    ])
    installer.registerSource('tpcoworkhub', async source => {
      if (source.kind !== 'tpcoworkhub') throw new Error('unexpected')
      return packages.get(`${source.skillId}:${source.versionId}`)!
    })

    // Case 1: Different Hub skillId with same SKILL.md name (Issue #3)
    const installA = await installer.install({
      requestId: 'case1-a',
      source: { kind: 'tpcoworkhub', skillId: 'skill-a', versionId: 'v1', fingerprint: fingerprint(filesA) },
      scope: { kind: 'user' },
      conflict: 'reject',
    })
    expect(installA.state).toBe('installed')
    expect(JSON.parse(await readFile(join(userRoot, 'self-improvement/.toolbox-install.json'), 'utf8'))).toMatchObject({
      source: 'tpcoworkhub:skill-a',
      hubEndpoint: 'http://localhost:8080',
      slug: 'self-improving-agent',
    })
    const mismatch = await installer.install({
      requestId: 'case1-b-owned',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v2', fingerprint: fingerprint(filesBv2) },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })
    expect(mismatch).toMatchObject({ state: 'failed', error: { code: 'skills/source-mismatch' } })
    const switched = await installer.install({
      requestId: 'case1-b-user',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v2', fingerprint: fingerprint(filesBv2) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })
    expect(switched.state).toBe('installed')
    expect(await readFile(join(userRoot, 'self-improvement/SKILL.md'), 'utf8')).toContain('Version 1.0.2 from admin')
    expect(JSON.parse(await readFile(join(userRoot, 'self-improvement/.toolbox-install.json'), 'utf8'))).toMatchObject({
      source: 'tpcoworkhub:skill-b',
      version: 'v2',
      hubEndpoint: 'http://localhost:8080',
      slug: 'self-improvement',
    })

    // Case 2: Same skillId update succeeds with replace-owned, even with Windows/macOS OS metadata files present
    await writeFile(join(userRoot, 'self-improvement/Thumbs.db'), 'win-thumb')
    await writeFile(join(userRoot, 'self-improvement/desktop.ini'), '[.ShellClassInfo]')
    await writeFile(join(userRoot, 'self-improvement/.DS_Store'), 'mac-ds')
    const downgradeToV1 = await installer.install({
      requestId: 'case2-same-id',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v1', fingerprint: fingerprint(filesBv1) },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })
    expect(downgradeToV1.state).toBe('installed')
    expect(await readFile(join(userRoot, 'self-improvement/SKILL.md'), 'utf8')).toContain('Version 1.0.0 from admin')

    // Case 3: Local modification rejected by replace-owned (user-modified), restored by explicit replace-user even for same fingerprint
    await writeFile(join(userRoot, 'self-improvement/SKILL.md'), '---\nname: self-improvement\ndescription: Test\n---\nmanual edit\n')
    const blockedEdit = await installer.install({
      requestId: 'case3-blocked',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v2', fingerprint: fingerprint(filesBv2) },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })
    expect(blockedEdit).toMatchObject({ state: 'failed', error: { code: 'skills/user-modified' } })
    const restoredSameVersion = await installer.install({
      requestId: 'case3-restore',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v1', fingerprint: fingerprint(filesBv1) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })
    expect(restoredSameVersion.state).toBe('installed')
    expect(await readFile(join(userRoot, 'self-improvement/SKILL.md'), 'utf8')).toContain('Version 1.0.0 from admin')

    // Case 4: Legacy unmanaged folder without .toolbox-install.json
    const inv4 = await ctx.toolboxSkills.inventory({})
    await ctx.toolboxSkills.remove({ id: inv4.items[0]!.id, expectedRevision: inv4.revision })
    await mkdir(join(userRoot, 'self-improvement'), { recursive: true })
    await writeFile(join(userRoot, 'self-improvement/SKILL.md'), '---\nname: self-improvement\ndescription: Legacy\n---\nold gui\n')
    expect((await installer.install({
      requestId: 'case4-owned',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v2', fingerprint: fingerprint(filesBv2) },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })).error?.code).toBe('skills/not-owned')
    expect((await installer.install({
      requestId: 'case4-user',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v2', fingerprint: fingerprint(filesBv2) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).state).toBe('installed')
    expect(await readFile(join(userRoot, 'self-improvement/SKILL.md'), 'utf8')).toContain('Version 1.0.2 from admin')

    // Case 5: Locally imported/manual skill replaced by Hub skill
    const inv5 = await ctx.toolboxSkills.inventory({})
    await ctx.toolboxSkills.remove({ id: inv5.items[0]!.id, expectedRevision: inv5.revision })
    const manual = await installer.prepareSkill({ content: '---\nname: self-improvement\ndescription: Local\n---\nlocal draft\n' })
    expect((await installer.install({ requestId: 'case5-local', source: { kind: 'local', importId: manual.importId }, scope: { kind: 'user' }, conflict: 'reject' })).state).toBe('installed')
    expect((await installer.install({
      requestId: 'case5-owned',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v2', fingerprint: fingerprint(filesBv2) },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })).error?.code).toBe('skills/source-mismatch')
    expect((await installer.install({
      requestId: 'case5-user',
      source: { kind: 'tpcoworkhub', skillId: 'skill-b', versionId: 'v2', fingerprint: fingerprint(filesBv2) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).state).toBe('installed')

    // Case 6: Legacy folder name != SKILL.md name (e.g. a-stock-analysis-1-0-0)
    const filesStock = makeSkill('a-stock-analysis', 'Store stock analysis')
    packages.set('stock:v1', { files: filesStock, hubEndpoint: 'http://localhost:8080', slug: 'a-stock-analysis-1-0-0' })
    await mkdir(join(userRoot, 'a-stock-analysis-1-0-0'), { recursive: true })
    await writeFile(join(userRoot, 'a-stock-analysis-1-0-0/SKILL.md'), '---\nname: a-stock-analysis\ndescription: Legacy\n---\nold folder\n')
    expect((await installer.install({
      requestId: 'case6-owned',
      source: { kind: 'tpcoworkhub', skillId: 'stock', versionId: 'v1', fingerprint: fingerprint(filesStock) },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })).error?.code).toBe('skills/name-conflict')
    expect((await installer.install({
      requestId: 'case6-user',
      source: { kind: 'tpcoworkhub', skillId: 'stock', versionId: 'v1', fingerprint: fingerprint(filesStock) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).state).toBe('installed')
    await expect(readFile(join(userRoot, 'a-stock-analysis-1-0-0/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(userRoot, 'a-stock-analysis/SKILL.md'), 'utf8')).toContain('Store stock analysis')
  })
  it('enforces replace-user security boundaries (symlinks, bundled, project, runtime, multi-conflict) and rolls back failed renames', async () => {
    const { ctx, installer, userRoot, home, dir } = await skillsFixture({ separateUserRoot: true })
    const makeSkill = (name: string, body: string) => {
      const bytes = Buffer.from(`---\nname: ${name}\ndescription: Test\n---\n${body}\n`)
      return [{ path: 'SKILL.md', bytes, sha256: sha256(bytes) }]
    }
    const filesMap = new Map<string, ReturnType<typeof makeSkill>>()
    installer.registerSource('tpcoworkhub', async source => filesMap.get(source.kind === 'tpcoworkhub' ? source.skillId : '')!)

    // 1. Symlink at target in userRoot must be rejected and external target untouched
    await mkdir(userRoot, { recursive: true })
    const outside = join(home, 'outside-skill')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'SKILL.md'), '---\nname: linked-one\ndescription: Outside\n---\nkeep external\n')
    await symlink(outside, join(userRoot, 'linked-one'))
    const linkedFiles = makeSkill('linked-one', 'replacement')
    filesMap.set('linked', linkedFiles)
    expect((await installer.install({
      requestId: 'sec-symlink',
      source: { kind: 'tpcoworkhub', skillId: 'linked', versionId: 'v1', fingerprint: fingerprint(linkedFiles) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).error?.code).toBe('skills/not-owned')
    expect(await readFile(join(outside, 'SKILL.md'), 'utf8')).toContain('keep external')

    // 2. Symlink at mismatched folder name in userRoot must also be rejected
    const outsideLegacy = join(home, 'outside-legacy')
    await mkdir(outsideLegacy, { recursive: true })
    await writeFile(join(outsideLegacy, 'SKILL.md'), '---\nname: linked-legacy\ndescription: Outside\n---\nkeep legacy external\n')
    await symlink(outsideLegacy, join(userRoot, 'linked-legacy-1-0'))
    const linkedLegacyFiles = makeSkill('linked-legacy', 'replacement')
    filesMap.set('linked-legacy', linkedLegacyFiles)
    expect((await installer.install({
      requestId: 'sec-symlink-legacy',
      source: { kind: 'tpcoworkhub', skillId: 'linked-legacy', versionId: 'v1', fingerprint: fingerprint(linkedLegacyFiles) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).error?.code).toBe('skills/not-owned')
    expect(await readFile(join(outsideLegacy, 'SKILL.md'), 'utf8')).toContain('keep legacy external')

    // 3. Bundled skill must never be overwritten by replace-user (nor may bundled use replace-user)
    expect((await installer.install({ requestId: 'sec-bundled-install', source: { kind: 'bundled', resourceId: 'brainstorming' }, scope: { kind: 'user' }, conflict: 'reject' })).state).toBe('installed')
    expect((await installer.install({ requestId: 'sec-bundled-replace-user', source: { kind: 'bundled', resourceId: 'brainstorming' }, scope: { kind: 'user' }, conflict: 'replace-user' })).error?.code).toBe('skills/name-conflict')
    const fakeBrainstorm = makeSkill('brainstorming', 'store attempt')
    filesMap.set('brainstorm', fakeBrainstorm)
    expect((await installer.install({
      requestId: 'sec-over-bundled',
      source: { kind: 'tpcoworkhub', skillId: 'brainstorm', versionId: 'v1', fingerprint: fingerprint(fakeBrainstorm) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).error?.code).toBe('skills/name-conflict')
    expect(await readFile(join(dir, 'skills/brainstorming/SKILL.md'), 'utf8')).not.toContain('store attempt')

    // 4. Project skill and runtime skill must never be overwritten by replace-user
    const projectDir = join(home, 'project-skill')
    await mkdir(projectDir, { recursive: true })
    await writeFile(join(projectDir, 'SKILL.md'), '---\nname: proj-skill\ndescription: Project\n---\nkeep project\n')
    ctx.skills.registerProvider(() => ({
      name: 'project-mock',
      list: async () => [{
        name: 'proj-skill', description: 'Project', invocation: { modelInvocable: true, userInvocable: true },
        provider: 'project-mock', source: 'project-dsh', rank: 100, locator: {},
        resourceBase: { kind: 'directory', path: projectDir }, path: join(projectDir, 'SKILL.md'),
      }],
      get: async () => undefined,
    }))
    const projFiles = makeSkill('proj-skill', 'store project')
    filesMap.set('proj', projFiles)
    expect((await installer.install({
      requestId: 'sec-over-project',
      source: { kind: 'tpcoworkhub', skillId: 'proj', versionId: 'v1', fingerprint: fingerprint(projFiles) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).error?.code).toBe('skills/name-conflict')
    expect(await readFile(join(projectDir, 'SKILL.md'), 'utf8')).toContain('keep project')

    ctx.skills.register({ name: 'runtime-skill', description: 'Runtime', source: 'runtime', content: 'Keep runtime' })
    const runtimeFiles = makeSkill('runtime-skill', 'store runtime')
    filesMap.set('runtime', runtimeFiles)
    expect((await installer.install({
      requestId: 'sec-over-runtime',
      source: { kind: 'tpcoworkhub', skillId: 'runtime', versionId: 'v1', fingerprint: fingerprint(runtimeFiles) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).error?.code).toBe('skills/name-conflict')

    // 5. Multiple conflicting directories in userRoot must be refused cleanly
    await mkdir(join(userRoot, 'dup-a'), { recursive: true })
    await mkdir(join(userRoot, 'dup-b'), { recursive: true })
    await writeFile(join(userRoot, 'dup-a/SKILL.md'), '---\nname: dup-skill\ndescription: A\n---\nkeep a\n')
    await writeFile(join(userRoot, 'dup-b/SKILL.md'), '---\nname: dup-skill\ndescription: B\n---\nkeep b\n')
    const dupFiles = makeSkill('dup-skill', 'store dup')
    filesMap.set('dup', dupFiles)
    expect((await installer.install({
      requestId: 'sec-multi-conflict',
      source: { kind: 'tpcoworkhub', skillId: 'dup', versionId: 'v1', fingerprint: fingerprint(dupFiles) },
      scope: { kind: 'user' },
      conflict: 'replace-user',
    })).error?.code).toBe('skills/name-conflict')
    expect(await readFile(join(userRoot, 'dup-a/SKILL.md'), 'utf8')).toContain('keep a')
    expect(await readFile(join(userRoot, 'dup-b/SKILL.md'), 'utf8')).toContain('keep b')

    // 6. Rollback restores original directory (both direct target and legacy mismatched folder) if commit rename fails
    await mkdir(join(userRoot, 'rollback-legacy-1-0'), { recursive: true })
    await writeFile(join(userRoot, 'rollback-legacy-1-0/SKILL.md'), '---\nname: rollback-skill\ndescription: Orig\n---\noriginal legacy\n')
    const rollbackFiles = makeSkill('rollback-skill', 'new version')
    filesMap.set('rollback', rollbackFiles)
    await mkdir(join(userRoot, 'rollback-direct'), { recursive: true })
    await writeFile(join(userRoot, 'rollback-direct/SKILL.md'), '---\nname: rollback-direct\ndescription: Orig\n---\noriginal direct\n')
    const rollbackDirectFiles = makeSkill('rollback-direct', 'new direct')
    filesMap.set('rollback-direct', rollbackDirectFiles)
    const origMove = (installer as unknown as { move: (from: string, to: string) => Promise<void> }).move.bind(installer)
    for (const [id, skillKey, origPath, origBody, targetPath] of [
      ['sec-rollback-legacy', 'rollback', 'rollback-legacy-1-0/SKILL.md', 'original legacy', 'rollback-skill/SKILL.md'],
      ['sec-rollback-direct', 'rollback-direct', 'rollback-direct/SKILL.md', 'original direct', 'rollback-direct/SKILL.md'],
    ] as const) {
      let calls = 0
      const spy = vi.spyOn(installer as unknown as { move: (from: string, to: string) => Promise<void> }, 'move')
        .mockImplementation(async (from, to) => {
          calls++
          if (calls === 2) throw Object.assign(new Error('disk fault'), { code: 'EIO' })
          return origMove(from, to)
        })
      try {
        const pkg = filesMap.get(skillKey)!
        const failed = await installer.install({
          requestId: id,
          source: { kind: 'tpcoworkhub', skillId: skillKey, versionId: 'v1', fingerprint: fingerprint(pkg) },
          scope: { kind: 'user' },
          conflict: 'replace-user',
        })
        expect(failed).toMatchObject({ state: 'failed', error: { code: 'skills/filesystem-EIO' } })
        expect(await readFile(join(userRoot, origPath), 'utf8')).toContain(origBody)
        if (origPath !== targetPath) {
          await expect(readFile(join(userRoot, targetPath))).rejects.toMatchObject({ code: 'ENOENT' })
        }
      } finally { spy.mockRestore() }
    }
  })

  it('classifies modified checksummed installs as user-modified, allows replace-user, propagates OS errors, and still rejects corrupt incoming sources', async () => {
    const { installer, userRoot, home } = await skillsFixture({ separateUserRoot: true })
    const entryV1 = text('checked v1')
    const validMeta = JSON.stringify({ requiredFiles: ['SKILL.md'], checksums: { 'SKILL.md': sha256(entryV1) } })

    // 1. Incoming sources (local folder, ZIP archive, and bundled tree) still strictly enforce toolbox.json checksums.
    const corruptLocal = join(home, 'corrupt-local')
    await mkdir(corruptLocal, { recursive: true })
    await writeFile(join(corruptLocal, 'SKILL.md'), text('tampered content'))
    await writeFile(join(corruptLocal, 'toolbox.json'), validMeta)
    await expect(installer.prepareLocalImport({ path: corruptLocal })).rejects.toMatchObject({ code: 'skills/resource-hash' })

    const corruptZip = zipSync({ 'SKILL.md': Buffer.from(text('tampered zip')), 'toolbox.json': Buffer.from(validMeta) })
    await expect(installer.prepareArchive({ contentBase64: Buffer.from(corruptZip).toString('base64') })).rejects.toMatchObject({ code: 'skills/resource-hash' })

    const bundledTampered = await skillsFixture({ separateUserRoot: true })
    const tamperedBundled = join(bundledTampered.home, 'bad-bundled')
    await mkdir(join(tamperedBundled, 'sample'), { recursive: true })
    await writeFile(join(tamperedBundled, 'sample/SKILL.md'), text('tampered bundled'))
    await writeFile(join(tamperedBundled, 'sample/toolbox.json'), validMeta)
    ;(bundledTampered.installer.options as { bundledRoot: string }).bundledRoot = tamperedBundled
    expect((await bundledTampered.installer.install({
      requestId: 'tampered-bundled',
      source: { kind: 'bundled', resourceId: 'sample' },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    }))).toMatchObject({ state: 'failed', error: { code: 'skills/resource-hash' } })

    // 2. Installed skill with toolbox.json checksums modified on disk -> owned() & replace-owned return skills/user-modified, while replace-user succeeds.
    const cleanSource = join(home, 'clean-checked')
    await mkdir(cleanSource, { recursive: true })
    await writeFile(join(cleanSource, 'SKILL.md'), entryV1)
    await writeFile(join(cleanSource, 'toolbox.json'), validMeta)
    const preparedV1 = await installer.prepareLocalImport({ path: cleanSource })
    expect((await installer.install({ requestId: 'checked-v1', source: { kind: 'local', importId: preparedV1.importId }, scope: { kind: 'user' }, conflict: 'reject' })).state).toBe('installed')

    const installedTarget = join(userRoot, 'sample')
    await writeFile(join(installedTarget, 'SKILL.md'), entryV1.replace(/\n/g, '\r\n'))
    await expect(installer.owned(installedTarget)).rejects.toMatchObject({ code: 'skills/user-modified' })

    const preparedV2 = await installer.prepareSkill({ content: text('checked v2') })
    expect((await installer.install({ requestId: 'checked-v2-owned', source: { kind: 'local', importId: preparedV2.importId }, scope: { kind: 'user' }, conflict: 'replace-owned' })))
      .toMatchObject({ state: 'failed', error: { code: 'skills/user-modified' } })
    expect((await installer.install({ requestId: 'checked-v2-user', source: { kind: 'local', importId: preparedV2.importId }, scope: { kind: 'user' }, conflict: 'replace-user' })).state).toBe('installed')
    expect(await readFile(join(installedTarget, 'SKILL.md'), 'utf8')).toContain('checked v2')

    // 3. Structural change inside installed directory (e.g. user adds a symlink) conservatively maps to skills/user-modified.
    const external = join(home, 'outside.txt')
    await writeFile(external, 'external')
    await symlink(external, join(installedTarget, 'user-link.txt'))
    await expect(installer.owned(installedTarget)).rejects.toMatchObject({ code: 'skills/user-modified' })

    // 4. Real OS permission errors inside installed directory propagate unchanged (never masked as user-modified).
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const preparedV3 = await installer.prepareSkill({ content: text('checked v3') })
      expect((await installer.install({ requestId: 'checked-v3-user', source: { kind: 'local', importId: preparedV3.importId }, scope: { kind: 'user' }, conflict: 'replace-user' })).state).toBe('installed')
      const skillFile = join(installedTarget, 'SKILL.md')
      await chmod(skillFile, 0o000)
      try {
        await expect(installer.owned(installedTarget)).rejects.toMatchObject({ code: 'EACCES' })
      } finally {
        await chmod(skillFile, 0o600)
      }
    }
  })

  it('validates all bundled resources/skills/*/toolbox.json manifests and checksums match disk', async () => {
    const bundledRoot = resolve(import.meta.dirname, '../resources/skills')
    const entries = (await readdir(bundledRoot, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    expect(entries.length).toBeGreaterThan(0)
    let manifestsChecked = 0
    for (const id of entries) {
      const folder = join(bundledRoot, id)
      const files = await readTree(folder, 16 * 1024 * 1024, 512)
      const byPath = new Map(files.map(file => [file.path, file]))
      expect(byPath.has('SKILL.md'), `${id} must contain SKILL.md`).toBe(true)
      const manifest = byPath.get('toolbox.json')
      if (!manifest) continue
      manifestsChecked += 1
      const meta = JSON.parse(Buffer.from(manifest.bytes).toString('utf8')) as { checksums?: Record<string, string> }
      for (const [rel, expected] of Object.entries(meta.checksums ?? {})) {
        const bytes = await readFile(join(folder, rel))
        expect(sha256(bytes), `${id}/${rel} checksum must match toolbox.json`).toBe(expected)
      }
    }
    expect(manifestsChecked).toBe(entries.length)
  })

  it('ignores relative links inside Markdown code blocks and inline code, keeps outside links strict, and rejects malformed percent-encoding', () => {
    const file = (path: string, content: string) => {
      const bytes = Buffer.from(content, 'utf8')
      return { path, bytes, sha256: sha256(bytes) }
    }

    // Fenced backtick/tilde blocks, nested fences, blockquote fences, and inline code spans should not require files.
    const codeExamples = [
      'Example usage:',
      '```markdown',
      'See [demo](scripts/example.py) and [asset](assets/sample.bin).',
      '```',
      '',
      '~~~md',
      'Also [guide](references/nonexistent.md).',
      '~~~',
      '',
      '````markdown',
      '```',
      '[nested](scripts/nested.py)',
      '```',
      '````',
      '',
      '> ```python',
      '> # [quoted](scripts/quoted.py)',
      '> ```',
      '',
      'Inline `[demo](scripts/inline.py)` and double ``use `ticks` [demo](assets/inline.bin)`` and ```[triple](references/inline.md)```.',
    ].join('\n')
    expect(() => validateFiles([file('SKILL.md', text(codeExamples))], 99999, 100)).not.toThrow()

    // Real links outside code blocks/spans still strictly require the referenced file.
    const realMissingAfterFence = [
      '```markdown',
      '[demo](scripts/example.py)',
      '```',
      'Run [real](scripts/missing.py) next.',
    ].join('\n')
    expect(() => validateFiles([file('SKILL.md', text(realMissingAfterFence))], 99999, 100))
      .toThrowError(expect.objectContaining({ code: 'skills/missing-resource' }))

    // Unmatched or backslash-escaped backticks must not hide a real missing link.
    expect(() => validateFiles([file('SKILL.md', text('Unmatched ` tick before [run](scripts/missing.py).'))], 99999, 100))
      .toThrowError(expect.objectContaining({ code: 'skills/missing-resource' }))
    expect(() => validateFiles([file('SKILL.md', text('Escaped \\`[run](scripts/missing.py)\\` still counts.'))], 99999, 100))
      .toThrowError(expect.objectContaining({ code: 'skills/missing-resource' }))

    // Valid real link passes when the referenced resource is present.
    expect(() => validateFiles([
      file('SKILL.md', text('```md\n[demo](scripts/example.py)\n```\nRun [real](scripts/real.py).')),
      file('scripts/real.py', 'print("ok")\n'),
    ], 99999, 100)).not.toThrow()

    // Malformed percent-encoding safely throws skills/unsafe-resource-path instead of uncaught URIError.
    expect(() => validateFiles([file('SKILL.md', text('Broken [bad](scripts/%E0%A4%A.py).'))], 99999, 100))
      .toThrowError(expect.objectContaining({ code: 'skills/unsafe-resource-path' }))
    expect(() => validateFiles([file('SKILL.md', text('Broken [pct](references/100%.md).'))], 99999, 100))
      .toThrowError(expect.objectContaining({ code: 'skills/unsafe-resource-path' }))
  })
})
