import { describe, expect, it, vi } from 'vitest'
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { skillsFixture } from './skills-fixture.ts'
import { ToolboxSkills } from '../src/host/skills/index.ts'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'
describe('skills profile lifecycle through real Loader and Gateway', () => {
  it('shows missing runtime dependencies and configuration without running external actions', async () => {
    const { ctx, installer } = await skillsFixture({ python: '/not-installed/toolbox-python' })
    for (const name of ['call', 'skill-creator']) expect((await installer.install({ requestId: name, source: { kind: 'bundled', resourceId: name }, scope: { kind: 'user' }, conflict: 'reject' })).state).toBe('installed')
    const catalog = await ctx.toolboxSkills.inventory({})
    expect(catalog.items.find(item => item.name === 'call')?.readiness).toMatchObject({ state: 'blocked', reasons: expect.arrayContaining([expect.objectContaining({ code: 'needs-configuration' })]) })
    expect(catalog.items.find(item => item.name === 'skill-creator')?.readiness).toMatchObject({ state: 'blocked', reasons: expect.arrayContaining([expect.objectContaining({ code: 'python-unavailable' })]) })
  })

  it('installs, disables in /name and loader, survives restart, re-enables and protects bundled skills from removal', async () => {
    const { ctx, installer, start, dir } = await skillsFixture()
    const installed = await installer.install({ requestId: 'brainstorming', source: { kind: 'bundled', resourceId: 'brainstorming' }, scope: { kind: 'user' }, conflict: 'reject' })
    expect(installed.state).toBe('installed')
    const list = () => ctx.typertGateway.invoke({ peer: ownerPeer(ctx),  namespace: 'toolboxSkills', method: 'inventory', args: { request: {} } })
    const catalog = await ctx.toolboxSkills.inventory({})
    expect(catalog.items[0]).toMatchObject({ id: installed.skillId, installed: true, enabled: true, origin: 'bundled', readiness: { state: 'ready' } })
    expect(await list()).toMatchObject({ revision: catalog.revision, complete: true, items: [{ id: installed.skillId, enabled: true }] })
    const notices: unknown[] = []
    const stop = ctx.on('toolbox/changed', notice => { notices.push(notice) })
    await ctx.parallel('settings/document-updated', 'toolbox-skills')
    expect(notices).toEqual([])
    stop()
    await expect(ctx.toolboxSkills.setEnabled({ id: installed.skillId!, enabled: false, expectedRevision: 0 })).rejects.toMatchObject({ code: 'toolbox/stale-selection' })
    const disabled = await ctx.toolboxSkills.setEnabled({ id: installed.skillId!, enabled: false, expectedRevision: catalog.revision })
    expect(disabled.items[0]?.enabled).toBe(false)
    expect(await ctx.skills.list()).toEqual([])
    expect(await ctx.skills.get('brainstorming')).toBeUndefined()
    const restarted = await start()
    expect(await restarted.skills.get('brainstorming')).toBeUndefined()
    const restored = await restarted.toolboxSkills.inventory({})
    const enabled = await restarted.toolboxSkills.setEnabled({ id: installed.skillId!, enabled: true, expectedRevision: restored.revision })
    expect((await restarted.skills.get('brainstorming'))?.content).toContain('方案')
    expect((await restarted.toolboxSkills.checkReadiness({ id: installed.skillId! })).readiness.state).toBe('ready')
    await expect(restarted.toolboxSkills.remove({ id: installed.skillId!, expectedRevision: enabled.revision })).rejects.toMatchObject({ code: 'skills/bundled-protected' })
    expect((await restarted.skills.get('brainstorming'))?.content).toContain('方案')
    expect((await readdir(join(dir, 'skills'))).length).toBe(1)
    expect(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')).not.toContain('removedBundled')
    await restarted.fiber.dispose()
    expect(restarted.get('toolboxSkills')).toBeUndefined()
    expect(restarted.get('toolboxInstaller')).toBeUndefined()
  })
  it('invalidates user skill discovery immediately after removal without a policy change and logs uninstall-ok/uninstall-failed', async () => {
    const { ctx, installer } = await skillsFixture()
    const logs: Array<{ type: string; text: string }> = []
    const disposeExporter = ctx.logger.exporter({
      colors: false,
      formatters: {},
      maxLength: 4096,
      levels: { default: 2 },
      export(message) {
        logs.push({ type: message.type, text: String(message.args?.[0] ?? '') })
      },
    })
    try {
      const prepared = await installer.prepareSkill({ content: '---\nname: removal-check\ndescription: User removal fixture\n---\nCheck removal.\n' })
      const installed = await installer.install({ requestId: 'user-removal', source: { kind: 'local', importId: prepared.importId }, scope: { kind: 'user' }, conflict: 'reject' })
      const catalog = await ctx.toolboxSkills.inventory({})
      expect(catalog.items.map(item => item.name)).toEqual(['removal-check'])
      await ctx.toolboxSkills.remove({ id: installed.skillId!, expectedRevision: catalog.revision })
      expect((await ctx.toolboxSkills.inventory({})).items).toEqual([])
      expect(await ctx.skills.list()).toEqual([])
      const okLog = logs.find(entry => entry.type === 'info' && entry.text.includes('[skill-installer] uninstall-ok'))
      expect(okLog?.text).toMatch(/\[skill-installer\] uninstall-ok op=[0-9a-f]+ skill=removal-check origin=user files=1 durationMs=\d+/u)

      const bundled = await installer.install({ requestId: 'bundled-protect', source: { kind: 'bundled', resourceId: 'brainstorming' }, scope: { kind: 'user' }, conflict: 'reject' })
      const updatedCatalog = await ctx.toolboxSkills.inventory({})
      await expect(ctx.toolboxSkills.remove({ id: bundled.skillId!, expectedRevision: updatedCatalog.revision })).rejects.toMatchObject({ code: 'skills/bundled-protected' })
      const failLog = logs.find(entry => entry.type === 'error' && entry.text.includes('[skill-installer] uninstall-failed'))
      expect(failLog?.text).toMatch(/\[skill-installer\] uninstall-failed op=[0-9a-f]+ skill=brainstorming origin=bundled errCode=skills\/bundled-protected durationMs=\d+/u)
    } finally {
      disposeExporter()
    }
  })

  it('installs the current bundled skills without retired names', async () => {
    const { ctx, installer, bundledRoot } = await skillsFixture()
    const names = await readdir(bundledRoot)
    expect(names.length).toBe(25)
    expect(names).toContain('email')
    for (const name of ['office-documents', 'xlsx', 'portfolio-analysis', 'corporate-ppt', 'docx', 'pdf', 'writing-plans', 'write-article', 'weekly-report', 'long-goal', 'memory', 'my', 'weather', 'cron', 'create-skill']) expect(names).not.toContain(name)
    for (const name of names) {
      const result = await installer.install({ requestId: name, source: { kind: 'bundled', resourceId: name }, scope: { kind: 'user' }, conflict: 'reject' })
      expect(result.error, name).toBeUndefined()
      expect(result, name).toMatchObject({ state: 'installed' })
      expect((await ctx.skills.get(name))?.resourceBase?.kind, name).toBe('directory')
    }
    expect((await ctx.skills.list()).map(item => item.name).sort()).toEqual(names.sort())
    expect(await ctx.skills.get('create-skill')).toBeUndefined()
    expect(await ctx.skills.get('skill-creator')).toMatchObject({ name: 'skill-creator', resourceBase: { kind: 'directory' } })
    expect(ctx.get('toolboxSkills')).toBeInstanceOf(ToolboxSkills)
  })

  it('emits toolbox/changed after applyNativeTools mounts asynchronously', async () => {
    const { ctx } = await skillsFixture()
    const notices: Array<{ domain: string; revision: number }> = []
    ctx.on('toolbox/changed', event => { notices.push(event) })
    const before = (await ctx.toolboxSkills.inventory({})).revision
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin({
      apply(inner) {
        inner.provide('credentials', {
          describe: async () => ({ configured: true, writable: false }),
          resolve: async () => ({ value: 'existing-key', source: 'test' }),
          set: async () => {},
          unset: async () => {},
        } as never)
      },
    })
    await vi.waitFor(() => expect(notices.some(event => event.domain === 'skills' && event.revision > before)).toBe(true))
  })

  it('deduplicates invalid SKILL.md YAML frontmatter warnings per (filePath, mtimeMs) and resets on modify or repair', async () => {
    const { ctx, home, userRoot } = await skillsFixture()
    const badDir = join(userRoot, 'a-stock-analysis-1-0-0')
    const badFile = join(badDir, 'SKILL.md')
    const brokenContent = '---\nname: a-stock-analysis\ndescription: A股研究: 含未加引号冒号\n---\nBody\n'
    const fixedContent = '---\nname: a-stock-analysis\ndescription: "A股研究: 已加引号"\n---\nBody\n'
    await mkdir(badDir, { recursive: true })
    await writeFile(badFile, brokenContent)
    const t1 = new Date('2026-12-05T10:00:00.000Z')
    await utimes(badFile, t1, t1)

    const yamlWarnings: string[] = []
    const disposeExporter = ctx.logger.exporter({
      colors: false,
      formatters: {},
      maxLength: 4096,
      levels: { default: 2 },
      export(message) {
        if (message.type === 'warn') {
          const text = String(message.args?.[0] ?? '')
          if (text.includes('invalid YAML frontmatter')) yamlWarnings.push(text)
        }
      },
    })
    try {
      // Trigger multiple independent scans with different cwds while mtimeMs stays unchanged.
      await ctx.skills.inventory({ cwd: join(home, 'scan-1') })
      await ctx.skills.inventory({ cwd: join(home, 'scan-2') })
      await ctx.skills.inventory({ cwd: join(home, 'scan-3') })
      expect(yamlWarnings).toHaveLength(1)

      // Update mtimeMs of the broken file -> warns once more, then stays quiet on subsequent scans.
      const t2 = new Date('2026-12-05T10:05:00.000Z')
      await utimes(badFile, t2, t2)
      expect((await stat(badFile)).mtimeMs).not.toBe(t1.getTime())
      await ctx.skills.inventory({ cwd: join(home, 'scan-4') })
      await ctx.skills.inventory({ cwd: join(home, 'scan-5') })
      expect(yamlWarnings).toHaveLength(2)

      // Repair file -> clears cached entry; breaking it again even at an old mtimeMs emits a fresh warning.
      await writeFile(badFile, fixedContent)
      const repaired = await ctx.skills.inventory({ cwd: join(home, 'scan-6') })
      expect(repaired.entries.some(entry => entry.skill.name === 'a-stock-analysis')).toBe(true)
      expect(yamlWarnings).toHaveLength(2)

      await writeFile(badFile, brokenContent)
      await utimes(badFile, t2, t2)
      await ctx.skills.inventory({ cwd: join(home, 'scan-7') })
      expect(yamlWarnings).toHaveLength(3)

      // Deleting the broken file also clears the cache.
      await rm(badFile)
      await ctx.skills.inventory({ cwd: join(home, 'scan-8') })
      await writeFile(badFile, brokenContent)
      await utimes(badFile, t2, t2)
      await ctx.skills.inventory({ cwd: join(home, 'scan-9') })
      expect(yamlWarnings).toHaveLength(4)
    } finally {
      disposeExporter()
    }
  })

  it('hides internal dsh-office subskills from toolbox inventory while keeping Host model invocation intact', async () => {
    const { ctx, home, userRoot } = await skillsFixture({ separateUserRoot: true })
    const officeNames = ['office', 'office-docx', 'office-pptx', 'office-xlsx', 'office-render', 'office-recalculate', 'office-export-pdf'] as const
    const officeRoot = join(home, 'office-skills')
    const candidates = await Promise.all(officeNames.map(async name => {
      const dir = join(officeRoot, name)
      const skillPath = join(dir, 'SKILL.md')
      await mkdir(dir, { recursive: true })
      await writeFile(skillPath, `---\nname: ${name}\ndescription: ${name} description\n---\nInstructions for ${name}.\n`)
      return {
        name,
        description: `${name} description`,
        invocation: { modelInvocable: true, userInvocable: true },
        provider: 'dsh-office',
        source: 'bundled' as const,
        rank: 600,
        resourceBase: { kind: 'directory' as const, path: dir },
        locator: skillPath,
      }
    }))
    ctx.skills.registerProvider(() => ({
      name: 'dsh-office',
      list: async () => candidates,
      get: async candidate => ({ ...candidate, content: `Instructions for ${candidate.name}.` }),
    }))
    ctx.provide('sessionQuery', {
      observeSession: async () => ({
        header: { cwd: home },
        projections: { values: { workingDirectory: home } },
        [Symbol.dispose]() {},
      }),
    } as never)

    const globalCatalog = await ctx.toolboxSkills.inventory({})
    expect(globalCatalog.items.map(item => item.name).sort()).toEqual(['office-docx', 'office-pptx', 'office-xlsx'])

    const sessionCatalog = await ctx.toolboxSkills.inventory({ sessionId: 'session-1' })
    expect(sessionCatalog.items.map(item => item.name).sort()).toEqual(['office-docx', 'office-pptx', 'office-xlsx'])

    // Host skill registry keeps all 7 dsh-office skills registered and model-invocable for background AI use.
    const hostList = await ctx.skills.list({ cwd: home })
    expect(hostList.map(item => item.name).sort()).toEqual([...officeNames].sort())
    for (const internal of ['office', 'office-render', 'office-recalculate', 'office-export-pdf']) {
      const summary = hostList.find(item => item.name === internal)
      expect(summary?.invocation.modelInvocable).toBe(true)
      expect((await ctx.skills.get(internal, { cwd: home }))?.content).toContain(`Instructions for ${internal}.`)
    }

    // A user-dropped personal skill named `office` (provider: toolbox-profile) is not hidden.
    const customDir = join(userRoot, 'office')
    await mkdir(customDir, { recursive: true })
    await writeFile(join(customDir, 'SKILL.md'), '---\nname: office\ndescription: Custom office helper\n---\nCustom body.\n')
    await vi.waitFor(async () => {
      const names = (await ctx.toolboxSkills.inventory({})).items.map(item => item.name).sort()
      expect(names).toEqual(['office', 'office-docx', 'office-pptx', 'office-xlsx'])
    }, { timeout: 5000 })
  })
})
