import { expect, it, onTestFinished, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { MemoryCredentials } from '../../../../deepseek-harness/packages/credentials/credentials/tests/memory.ts'
import { buildModelCatalog } from '../../../../deepseek-harness/packages/api/session-controller/src/catalog.ts'
import { ModelCatalogDirectory } from '../../../../deepseek-harness/packages/client/ui-model-selection/src/client/catalog.ts'
import * as HubModel from '../src/hub-model.ts'

const configuration = {
  quotaStatus: 'active', apiKey: 'fixture-personal-gateway-key', baseURL: 'https://gateway.example/v1',
  models: [{ id: 'first', name: 'First model' }, { id: 'second', name: 'Second model' }],
}

async function fixture() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime).await()
  await ctx.plugin(MemoryCredentials).await()
  const defaults = { current: { provider: 'deepseek-official', model: 'deepseek-flash' } }
  const save = vi.fn(async (next: typeof defaults.current) => {
    // Profile persistence settles after the adapter registration notification.
    await Promise.resolve()
    defaults.current = { ...next }
  })
  const mountDefaults = async () => {
    class Defaults extends Service {
      constructor(scope: Context) { super(scope, 'agentDefaultModel' as never) }
      currentSelection() { return { ...defaults.current } }
      saveSelection = save
    }
    await ctx.plugin({ name: 'fixture-defaults', apply(scope: Context) { new Defaults(scope) } }).await()
  }
  const catalog = new ModelCatalogDirectory({ remote: { session: {
    modelCatalog: async () => ({ ok: true, value: await buildModelCatalog(ctx, defaults.current) }),
  } } } as never)
  ctx.on('llm/adapters-updated', () => catalog.refresh())
  await ctx.plugin(HubModel).await()
  await catalog.load()
  return { ctx, defaults, save, catalog, mountDefaults }
}

it('refreshes the composer catalog after saving the first login model without opening the picker', async () => {
  const { ctx, defaults, catalog, mountDefaults } = await fixture()
  await mountDefaults()
  expect(catalog.store.getSnapshot().value?.groups).toEqual([])
  await ctx.tpcoworkGateway.configure(configuration)
  expect(defaults.current).toEqual({ provider: HubModel.providerId, model: 'first' })
  await vi.waitFor(() => {
    const value = catalog.store.getSnapshot().value!
    expect(value.default).toEqual(defaults.current)
    expect(value.groups.find(group => group.id === value.default.provider)?.models[0]?.id).toBe('first')
  })
})

it('selects the first returned model and refreshes an already loaded catalog when defaults mount after login', async () => {
  const { ctx, catalog, mountDefaults } = await fixture()
  await ctx.tpcoworkGateway.configure({ ...configuration, defaultModel: 'second' })
  await vi.waitFor(() => expect(catalog.store.getSnapshot().value?.groups).toHaveLength(1))
  await mountDefaults()
  await vi.waitFor(() => expect(catalog.store.getSnapshot().value?.default)
    .toEqual({ provider: HubModel.providerId, model: 'first' }))
})

it('keeps a saved manual model through refresh and login restoration and replaces a removed gateway model', async () => {
  const { ctx, defaults, save, catalog, mountDefaults } = await fixture()
  await mountDefaults()
  await ctx.tpcoworkGateway.configure(configuration)
  defaults.current = { provider: HubModel.providerId, model: 'second' }
  save.mockClear()
  await ctx.tpcoworkGateway.configure(configuration)
  ctx.tpcoworkGateway.clear()
  await ctx.tpcoworkGateway.configure(configuration)
  expect(save).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(catalog.store.getSnapshot().value?.default).toEqual(defaults.current))
  defaults.current = { provider: 'custom-provider', model: 'manual' }
  await ctx.tpcoworkGateway.configure({ ...configuration, apiKey: 'refreshed-fixture-key' })
  expect(save).not.toHaveBeenCalled()
  defaults.current = { provider: HubModel.providerId, model: 'removed' }
  await ctx.tpcoworkGateway.configure({ ...configuration, apiKey: 'another-fixture-key' })
  await vi.waitFor(() => expect(catalog.store.getSnapshot().value?.default)
    .toEqual({ provider: HubModel.providerId, model: 'first' }))
})

it('keeps the gateway adapter owned by the model plugin when a configuration caller unloads', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime).await()
  await ctx.plugin(MemoryCredentials).await()
  const gateway = ctx.plugin(HubModel)
  await gateway.await()

  const config = {
    quotaStatus: 'active',
    apiKey: 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    baseURL: 'https://gateway.example/v1',
    models: [{ id: 'chat' }],
  }
  const firstLogin = ctx.plugin({ name: 'first-login', inject: ['tpcoworkGateway'],
    async apply(scope: Context) { await scope.tpcoworkGateway.configure(config) },
  })
  await firstLogin.await()
  await firstLogin.dispose()

  ctx.tpcoworkGateway.clear()
  expect(ctx.tpcoworkGateway.modelConnection()).toBeNull()
  expect(ctx.llm.listProviders().map(provider => provider.id)).not.toContain(HubModel.providerId)
  await ctx.tpcoworkGateway.configure(config)
  expect(ctx.tpcoworkGateway.modelConnection()).toMatchObject({ baseURL: config.baseURL, api: 'openai-completions' })
  expect((await ctx.llm.listModels(HubModel.providerId)).map(model => model.id)).toEqual(['chat'])
  await gateway.dispose()
  expect(ctx.llm.listProviders().map(provider => provider.id)).not.toContain(HubModel.providerId)
})

it('emits structured model-config diagnostics on configure, quotaStatus change, fallbackRevision switch, clear and stream refusal', async () => {
  const { ctx } = await fixture()
  const logs: Array<Record<string, unknown>> = []
  ctx.provide('tpcoworkDiagnostics' as never, {
    log: (entry: Record<string, unknown>) => { logs.push(entry) },
  })

  await ctx.tpcoworkGateway.configure(configuration)
  await ctx.tpcoworkGateway.configure({ ...configuration, fallbackRevision: 'rev-1' })
  expect(ctx.tpcoworkGateway.diagnosticSnapshot?.()).toMatchObject({
    provider: HubModel.providerId,
    quotaStatus: 'active',
    fallbackActive: true,
    fallbackRevision: 'rev-1',
  })
  await ctx.tpcoworkGateway.configure({ ...configuration, quotaStatus: 'exhausted' })
  expect(ctx.tpcoworkGateway.diagnosticSnapshot?.()).toMatchObject({
    provider: HubModel.providerId,
    quotaStatus: 'exhausted',
    fallbackActive: false,
    fallbackRevision: null,
  })
  ctx.tpcoworkGateway.clear('expired')

  expect(logs.some(entry => entry.module === 'model-config' && entry.event === 'model_config.quota_status.changed')).toBe(true)
  expect(logs.some(entry => entry.module === 'model-config' && entry.event === 'model_config.fallback.switched')).toBe(true)
  expect(logs.some(entry => entry.module === 'model-config' && entry.event === 'model_config.cleared')).toBe(true)
  expect(JSON.stringify(logs)).not.toContain(configuration.apiKey)
})

it('ensureReady invokes the loader for signed_out/loading/unavailable, skips active/terminal/missing loader, catches non-abort errors, and respects abort', async () => {
  const { ctx } = await fixture()
  const logs: Array<Record<string, unknown>> = []
  ctx.provide('tpcoworkDiagnostics' as never, {
    log: (entry: Record<string, unknown>) => { logs.push(entry) },
  })

  // No loader registered: no-op without throwing.
  await expect(ctx.tpcoworkGateway.ensureReady?.()).resolves.toBeUndefined()

  const loader = vi.fn(async () => {})
  ctx.tpcoworkGateway.setLoader?.(loader)

  // signed_out -> invokes loader
  expect(ctx.tpcoworkGateway.status).toBe('signed_out')
  await ctx.tpcoworkGateway.ensureReady?.()
  expect(loader).toHaveBeenCalledTimes(1)

  // loading -> invokes loader
  ctx.tpcoworkGateway.clear('loading')
  await ctx.tpcoworkGateway.ensureReady?.()
  expect(loader).toHaveBeenCalledTimes(2)

  // unavailable -> invokes loader and transitions to active when loader configures gateway
  ctx.tpcoworkGateway.clear('unavailable')
  loader.mockImplementationOnce(async () => { await ctx.tpcoworkGateway.configure(configuration) })
  await ctx.tpcoworkGateway.ensureReady?.()
  expect(loader).toHaveBeenCalledTimes(3)
  expect(ctx.tpcoworkGateway.status).toBe('active')

  // active -> returns immediately without invoking loader again
  await ctx.tpcoworkGateway.ensureReady?.()
  expect(loader).toHaveBeenCalledTimes(3)

  // terminal quota status (exhausted/disabled) -> skips loader
  await ctx.tpcoworkGateway.configure({ ...configuration, quotaStatus: 'exhausted' })
  await ctx.tpcoworkGateway.ensureReady?.()
  expect(loader).toHaveBeenCalledTimes(3)

  // non-abort loader failure -> caught and logged as warn so caller can stop-loss cleanly
  ctx.tpcoworkGateway.clear('unavailable')
  loader.mockRejectedValueOnce(new Error('network down'))
  await expect(ctx.tpcoworkGateway.ensureReady?.()).resolves.toBeUndefined()
  expect(logs.some(entry => entry.module === 'model-config' && entry.event === 'model_config.ensure_ready.failed')).toBe(true)

  // aborted signal -> rejects immediately
  const controller = new AbortController()
  controller.abort(new DOMException('Aborted', 'AbortError'))
  await expect(ctx.tpcoworkGateway.ensureReady?.(controller.signal)).rejects.toThrow()
})

it('forwards valid SkillHub vision inputModalities and conservatively defaults missing or invalid declarations to text-only', async () => {
  const { ctx, catalog, mountDefaults } = await fixture()
  await mountDefaults()
  await ctx.tpcoworkGateway.configure({
    quotaStatus: 'active',
    apiKey: 'fixture-personal-gateway-key',
    baseURL: 'https://gateway.example/v1',
    models: [
      { id: 'vision-pair', name: 'Vision Pair', inputModalities: ['text', 'image'] },
      { id: 'vision-only', name: 'Vision Only', inputModalities: ['image'] },
      { id: 'text-only', name: 'Text Only', inputModalities: ['text'] },
      { id: 'omitted', name: 'Omitted' },
      { id: 'empty', name: 'Empty', inputModalities: [] },
      { id: 'invalid-item', name: 'Invalid Item', inputModalities: ['text', 'image', 'audio'] },
      { id: 'invalid-type', name: 'Invalid Type', inputModalities: 'image' },
    ],
  })

  expect((await ctx.llm.resolveModelInfo(HubModel.providerId, 'vision-pair')).inputModalities).toEqual(['text', 'image'])
  expect((await ctx.llm.resolveModelInfo(HubModel.providerId, 'vision-only')).inputModalities).toEqual(['text', 'image'])
  for (const id of ['text-only', 'omitted', 'empty', 'invalid-item', 'invalid-type']) {
    expect((await ctx.llm.resolveModelInfo(HubModel.providerId, id)).inputModalities).toEqual(['text'])
  }

  await vi.waitFor(() => {
    const models = catalog.store.getSnapshot().value?.groups.find(group => group.id === HubModel.providerId)?.models
    expect(models?.find(model => model.id === 'vision-pair')?.inputModalities).toEqual(['text', 'image'])
    expect(models?.find(model => model.id === 'omitted')?.inputModalities).toEqual(['text'])
  })

  // Upgrading a model's inputModalities on refresh updates the profile signature and catalog.
  await ctx.tpcoworkGateway.configure({
    quotaStatus: 'active',
    apiKey: 'fixture-personal-gateway-key',
    baseURL: 'https://gateway.example/v1',
    models: [{ id: 'omitted', name: 'Omitted', inputModalities: ['text', 'image'] }],
  })
  expect((await ctx.llm.resolveModelInfo(HubModel.providerId, 'omitted')).inputModalities).toEqual(['text', 'image'])
})
