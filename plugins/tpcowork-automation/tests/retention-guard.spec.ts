import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../../deepseek-harness/packages/storage/storage-domain/tests/helpers/memory-backend.ts'
import { AutomationService, folderKey, type LegacyDefaultWorkspaceCandidate } from '../src/host.ts'
import type { ScheduleTaskDraft } from '../src/types.ts'

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})

type Guard = (workspace: LegacyDefaultWorkspaceCandidate) => boolean | Promise<boolean>

function createFakeRegistry(
  withGuard = true,
  workspaces: readonly { readonly id: string; readonly path: string }[] = [],
) {
  const guards = new Set<Guard>()
  const disposeSpy = vi.fn()
  const registerSpy = vi.fn((guard: Guard) => {
    guards.add(guard)
    return () => {
      disposeSpy()
      guards.delete(guard)
    }
  })
  const registry = withGuard
    ? { list: () => workspaces, registerLegacyDefaultRetentionGuard: registerSpy }
    : { list: () => workspaces }
  return { registry, guards, registerSpy, disposeSpy }
}

async function createContext(registry?: Record<string, unknown>) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(TypertRegistry)
  const backend = new MemoryStorageBackend(new MemoryMediaPool())
  ctx.effect(() => ctx.storage.backend.register('fixture', backend))
  const facility = new DomainFacility(ctx, { backend: 'fixture' })
  ctx.provide('storageDomain', facility)
  if (registry !== undefined) ctx.provide('workspaceRegistry' as never, registry as never)
  ctx.effect(() => async () => { await facility.closeAll(); await backend.close() })
  return ctx
}

const manualDraft = (overrides: Partial<ScheduleTaskDraft> = {}): ScheduleTaskDraft => ({
  name: '定期汇总',
  prompt: '生成汇总',
  schedule: { frequency: 'manual' },
  ...overrides,
})

describe('legacy default workspace retention guard', () => {
  it('retains a legacy workspace when matched by projectId or normalized workspacePath, and releases on dispose', async () => {
    const fake = createFakeRegistry()
    const ctx = await createContext(fake.registry)
    const fiber = await ctx.plugin(AutomationService)

    expect(fake.registerSpy).toHaveBeenCalledTimes(1)
    expect(fake.guards.size).toBe(1)
    const [guard] = [...fake.guards]

    // No tasks yet -> safe to replace.
    expect(guard!({ id: 'ws-legacy', path: '/Users/alice/Documents/deepseek-harness/default-workspace' })).toBe(false)

    // Unbound task with blank workspacePath must not match any candidate path.
    await ctx.automation.create(manualDraft({ workspacePath: '   ' }))
    expect(guard!({ id: 'ws-legacy', path: '/Users/alice/Documents/deepseek-harness/default-workspace' })).toBe(false)

    // Match by projectId even when workspacePath differs or is empty.
    const byProject = (await ctx.automation.create(manualDraft({ projectId: WorkspaceId('ws-legacy') }))).tasks[0]!
    expect(guard!({ id: 'ws-legacy', path: '/Users/alice/Documents/other-path' })).toBe(true)
    expect(guard!({ id: 'ws-other', path: '/Users/alice/Documents/other-path' })).toBe(false)

    // Deleting the bound task clears retention.
    await ctx.automation.delete({ id: byProject.id })
    expect(guard!({ id: 'ws-legacy', path: '/Users/alice/Documents/other-path' })).toBe(false)

    // Match by normalized workspacePath (trailing slashes and relative segments).
    await ctx.automation.create(manualDraft({ workspacePath: '/Users/alice/Documents/deepseek-harness/sub/../default-workspace/' }))
    expect(guard!({ id: 'ws-unmatched', path: '/Users/alice/Documents/deepseek-harness/default-workspace' })).toBe(true)
    expect(guard!({ id: 'ws-unmatched', path: '/Users/alice/Documents/tpcowork/default-workspace' })).toBe(false)

    // Disposing AutomationService unregisters the guard and reports false after store close.
    await fiber.dispose()
    expect(fake.disposeSpy).toHaveBeenCalledTimes(1)
    expect(fake.guards.size).toBe(0)
    expect(guard!({ id: 'ws-unmatched', path: '/Users/alice/Documents/deepseek-harness/default-workspace' })).toBe(false)
  })

  it('normalizes Windows drive letters, slashes, and case identically in folderKey and hasTaskForWorkspace', async () => {
    expect(folderKey('C:/Users/Alice/Documents/deepseek-harness/default-workspace/', 'win32'))
      .toBe(folderKey('c:\\users\\alice\\documents\\deepseek-harness\\default-workspace', 'win32'))

    const ctx = await createContext()
    await ctx.plugin(AutomationService)
    await ctx.automation.create(manualDraft({ workspacePath: 'C:/Users/Alice/Documents/deepseek-harness/default-workspace/' }))
    expect(ctx.automation.hasTaskForWorkspace(
      { id: 'ws-win', path: 'c:\\users\\alice\\documents\\deepseek-harness\\default-workspace' },
      'win32',
    )).toBe(true)
    expect(ctx.automation.hasTaskForWorkspace(
      { id: 'ws-win', path: 'c:\\users\\alice\\documents\\tpcowork\\default-workspace' },
      'win32',
    )).toBe(false)
  })

  it('registers automatically when workspaceRegistry starts after AutomationService and tolerates registries without the hook', async () => {
    const ctx = await createContext()
    await ctx.plugin(AutomationService)
    await ctx.automation.create(manualDraft({ projectId: WorkspaceId('ws-late') }))

    const fake = createFakeRegistry()
    ctx.provide('workspaceRegistry' as never, fake.registry as never)
    await vi.waitFor(() => expect(fake.registerSpy).toHaveBeenCalledTimes(1))
    const [guard] = [...fake.guards]
    expect(guard!({ id: 'ws-late', path: '/tmp/late' })).toBe(true)

    // A registry without registerLegacyDefaultRetentionGuard mounts cleanly without throwing.
    const legacyCtx = await createContext(createFakeRegistry(false).registry)
    await expect(legacyCtx.plugin(AutomationService)).resolves.toBeDefined()
  })

  it('resolves workspace id from workspaceRegistry.list() when the guard receives a WorkspaceRecord without id', async () => {
    const legacyPath = '/Users/alice/Documents/deepseek-harness/default-workspace'
    const fake = createFakeRegistry(true, [{ id: 'ws-record-only', path: legacyPath }])
    const ctx = await createContext(fake.registry)
    await ctx.plugin(AutomationService)

    // Task binds only projectId with an empty workspacePath, matching real WorkspaceRecord guard calls.
    await ctx.automation.create(manualDraft({ projectId: WorkspaceId('ws-record-only'), workspacePath: '' }))
    const [guard] = [...fake.guards]
    expect(guard!({ path: legacyPath })).toBe(true)
    expect(guard!({ path: '/Users/alice/Documents/tpcowork/default-workspace' })).toBe(false)
  })
})
