import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import LocalFs from '@deepseek-ai/dsh-fs-local'
import LlmService, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { appendPluginRecord, SessionId } from '@deepseek-ai/dsh-session'
import type {
  ModelCatalog,
  PromptContentPart,
  SessionPromptRequest,
  SessionRequestId,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { createScope } from '@deepseek-ai/dsh-scope'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import * as host from '../src/host.ts'
import { descriptionSchema } from '../src/remote.ts'
import { extractImage, type NativeOptions } from '../src/host/skills/native.ts'
import * as deployment from '../src/host/skills/image-extract-deployment.ts'
import { imageFallbackFileName, prepareImageFallback, type ImageFallbackRemote } from '../src/client/image-fallback.ts'
import { registerToolboxUi } from '../src/ui/index.tsx'
import * as teamsHost from '../src/host/teams/index.ts'
import { selectionRecord } from '../../tpcowork-experts/src/schema.ts'
import { catalog } from './ui-fixture.ts'

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')
const SESSION_ID = SessionId('s-image-fallback')
const REQUEST_ID = 'req-image-1' as SessionRequestId
const ok = <T>(value: T): RemoteResult<T> => ({ ok: true, value })

const TEXT_ONLY_CATALOG: ModelCatalog = {
  default: { provider: 'tpcowork-newapi', model: 'deepseek_v4_flash' },
  routableProviders: ['tpcowork-newapi'],
  groups: [{
    id: 'tpcowork-newapi',
    name: 'SkillHub Gateway',
    models: [
      { id: 'deepseek_v4_flash', name: 'DeepSeek V4 Flash', inputModalities: ['text'] },
      { id: 'qwen-vl-max', name: 'Qwen VL Max', inputModalities: ['text', 'image'] },
      { id: 'legacy-unknown', name: 'Legacy Model' },
    ],
  }],
  failures: [],
}

function makeRequest(content: readonly PromptContentPart[]): SessionPromptRequest {
  return {
    requestId: REQUEST_ID,
    sessionId: SESSION_ID,
    mode: 'queue',
    content,
  }
}

function makeDescription(imageExtractReady?: boolean) {
  return {
    contractVersion: 1 as const,
    initialization: { state: 'ready' as const, issues: [] },
    modules: { skills: true, mcp: true, teams: true, installer: true, tpcoworkhub: true },
    defaultMcpIds: [],
    ...(imageExtractReady === undefined ? {} : { imageExtractReady }),
  }
}

function makeModelDirectories(provider: string, model: string) {
  const snapshot = {
    current: { provider, model },
    groups: TEXT_ONLY_CATALOG.groups,
    status: 'ready' as const,
  }
  const load = vi.fn(async () => snapshot)
  return {
    load,
    directoryFor: vi.fn(() => ({
      store: { getSnapshot: () => snapshot },
      load,
    })),
  }
}

describe('imageFallbackFileName', () => {
  it('assigns matching extensions for nameless, extensionless, path-prefixed, and oversized names', () => {
    expect(imageFallbackFileName(undefined, 'image/png', 1)).toBe('image-1.png')
    expect(imageFallbackFileName('', 'image/jpeg', 2)).toBe('image-2.jpg')
    expect(imageFallbackFileName('   ', 'image/webp', 3)).toBe('image-3.webp')
    expect(imageFallbackFileName('..', 'image/gif', 4)).toBe('image-4.gif')
    expect(imageFallbackFileName('.png', 'image/png', 1)).toBe('image-1.png')
    expect(imageFallbackFileName('screenshot', 'image/png', 1)).toBe('screenshot.png')
    expect(imageFallbackFileName('C:\\Users\\alice\\clipboard', 'image/jpeg', 1)).toBe('clipboard.jpg')
    expect(imageFallbackFileName('/tmp/diagram', 'image/webp', 1)).toBe('diagram.webp')
    expect(imageFallbackFileName('photo.PNG', 'image/png', 1)).toBe('photo.PNG')
    expect(imageFallbackFileName('scan.jpeg', 'image/jpeg', 1)).toBe('scan.jpeg')
    expect(imageFallbackFileName('chart.2026', 'image/png', 1)).toBe('chart.2026.png')
    expect(imageFallbackFileName('clip.png', 'image/jpeg', 1)).toBe('clip.png.jpg')

    const longName = `${'图'.repeat(100)}.png`
    const bounded = imageFallbackFileName(longName, 'image/png', 1)
    expect(bounded.endsWith('.png')).toBe(true)
    expect(new TextEncoder().encode(bounded).byteLength).toBeLessThanOrEqual(255)
  })
})

describe('Host toolbox.describe() imageExtractReady', () => {
  it('omits imageExtractReady without toolboxSkills and reflects live tool, disable-policy, and credential state when mounted', async () => {
    const loadSpy = vi.spyOn(deployment, 'loadImageExtractDeployment').mockResolvedValue({
      apiUrl: 'https://vision.test/v1/chat/completions',
      model: 'qwen-vl',
    })
    onTestFinished(() => loadSpy.mockRestore())

    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(RemoteAccess)
    await ctx.plugin(TypertGatewayService)

    const plugin = await ctx.plugin(host, {
      skills: {
        visionKeyRef: 'VISION_TEST_KEY',
        disabledNames: ['other-skill'],
      },
    } as never)

    const withoutSkills = descriptionSchema.parse(await ctx.toolbox.describe())
    expect(withoutSkills.modules.skills).toBe(false)
    expect(withoutSkills.imageExtractReady).toBeUndefined()

    ctx.provide('toolboxSkills', {} as never)
    let hasTool = true
    ctx.provide('tools', {
      get: (name: string) => (hasTool && name === 'extract_image' ? {} : undefined),
    } as never)
    let hasCredential = true
    ctx.provide('credentials', {
      resolve: async (ref: string) => (hasCredential && ref === 'VISION_TEST_KEY' ? { value: 'secret-key', source: 'test' } : undefined),
    } as never)

    expect(descriptionSchema.parse(await ctx.toolbox.describe()).imageExtractReady).toBe(true)

    hasCredential = false
    expect((await ctx.toolbox.describe()).imageExtractReady).toBe(false)

    hasCredential = true
    await plugin.dispose()
    const disabledPlugin = await ctx.plugin(host, {
      skills: {
        visionKeyRef: 'VISION_TEST_KEY',
        disabledNames: ['image-extract'],
      },
    } as never)
    expect((await ctx.toolbox.describe()).imageExtractReady).toBe(false)

    await disabledPlugin.dispose()
    await ctx.plugin(host, {
      skills: {
        visionKeyRef: 'VISION_TEST_KEY',
        disabledNames: ['other-skill'],
      },
    } as never)
    hasTool = false
    expect((await ctx.toolbox.describe()).imageExtractReady).toBe(false)

    hasTool = true
    expect((await ctx.toolbox.describe()).imageExtractReady).toBe(true)
  })
})

describe('prepareImageFallback', () => {
  const messages = { cancelled: 'cancelled', uploadFailed: 'upload failed' }

  it('converts images via ctx.fileUpload Blob upload for text-only models when imageExtractReady is true', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const fileUpload = {
      upload: vi.fn(async (_sessionId, _data, _name) => ok({ receiptId: 'rcpt-1' as never })),
    }
    ctx.provide('fileUpload' as never, fileUpload as never)
    ctx.provide('modelDirectories' as never, makeModelDirectories('tpcowork-newapi', 'deepseek_v4_flash') as never)

    const remote: ImageFallbackRemote = {
      toolbox: { describe: vi.fn(async () => ok(makeDescription(true))) },
      session: { modelCatalog: vi.fn(async () => ok(TEXT_ONLY_CATALOG)) },
    }
    const request = makeRequest([
      { type: 'text', text: '帮我看下这张截图' },
      { type: 'image', mediaType: 'image/png', data: PNG_BASE64 },
    ])

    const result = await prepareImageFallback({ ctx, remote, request, messages })
    expect(result.ok).toBe(true)
    if (!result.ok) throw result.error
    expect(result.value.converted).toBe(true)
    expect(result.value.request.content).toEqual([
      { type: 'text', text: '帮我看下这张截图' },
      { type: 'file', receiptId: 'rcpt-1' },
    ])
    // Original request content stays unmutated.
    expect(request.content[1]?.type).toBe('image')
    expect(fileUpload.upload).toHaveBeenCalledTimes(1)
    const [uploadedSession, uploadedBlob, uploadedName] = fileUpload.upload.mock.calls[0]!
    expect(uploadedSession).toBe(SESSION_ID)
    expect(uploadedBlob).toBeInstanceOf(Blob)
    expect((uploadedBlob as Blob).type).toBe('image/png')
    expect(Buffer.from(await (uploadedBlob as Blob).arrayBuffer()).toString('base64')).toBe(PNG_BASE64)
    expect(uploadedName).toBe('image-1.png')
  })

  it('passes images through untouched for vision models without calling describe or uploading', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const upload = vi.fn()
    ctx.provide('fileUpload' as never, { upload } as never)
    ctx.provide('modelDirectories' as never, makeModelDirectories('tpcowork-newapi', 'qwen-vl-max') as never)

    const describeFn = vi.fn(async () => ok(makeDescription(true)))
    const request = makeRequest([{ type: 'image', mediaType: 'image/png', data: PNG_BASE64 }])
    const result = await prepareImageFallback({
      ctx,
      remote: { toolbox: { describe: describeFn }, session: {} },
      request,
      messages,
    })

    expect(result).toEqual({ ok: true, value: { request, converted: false } })
    expect(describeFn).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
  })

  it('passes images through untouched when imageExtractReady is false or model modalities are unspecified', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const upload = vi.fn()
    ctx.provide('fileUpload' as never, { upload } as never)
    ctx.provide('modelDirectories' as never, makeModelDirectories('tpcowork-newapi', 'deepseek_v4_flash') as never)

    const request = makeRequest([{ type: 'image', mediaType: 'image/png', data: PNG_BASE64 }])
    const unready = await prepareImageFallback({
      ctx,
      remote: { toolbox: { describe: vi.fn(async () => ok(makeDescription(false))) }, session: {} },
      request,
      messages,
    })
    expect(unready).toEqual({ ok: true, value: { request, converted: false } })
    expect(upload).not.toHaveBeenCalled()

    const ctxUnknown = new Context()
    onTestFinished(() => ctxUnknown.fiber.dispose())
    ctxUnknown.provide('modelDirectories' as never, makeModelDirectories('tpcowork-newapi', 'legacy-unknown') as never)
    const unknown = await prepareImageFallback({
      ctx: ctxUnknown,
      remote: { toolbox: { describe: vi.fn(async () => ok(makeDescription(true))) }, session: {} },
      request,
      messages,
    })
    expect(unknown).toEqual({ ok: true, value: { request, converted: false } })
  })

  it('preserves part ordering for mixed text, existing files, and multiple images using remote.fileUploads fallback', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('sessions' as never, {
      binding: () => ({
        session: {
          projections: {
            faceOf: () => ({ getSnapshot: () => ({ lastUsed: null, next: { provider: 'tpcowork-newapi', model: 'deepseek_v4_flash' } }) }),
          },
        },
      }),
    } as never)

    const uploadCalls: Array<{ name?: string; data: string }> = []
    let counter = 0
    const remote: ImageFallbackRemote = {
      toolbox: { describe: vi.fn(async () => ok(makeDescription(true))) },
      session: { modelCatalog: vi.fn(async () => ok(TEXT_ONLY_CATALOG)) },
      fileUploads: {
        upload: vi.fn(async (_sessionId, req) => {
          uploadCalls.push(req)
          return ok({ receiptId: `rcpt-img-${++counter}` as never })
        }),
      },
    }

    const request = makeRequest([
      { type: 'text', text: '第一段说明' },
      { type: 'file', receiptId: 'existing-file' as never },
      { type: 'image', mediaType: 'image/png', data: PNG_BASE64 },
      { type: 'text', text: '第二段说明' },
      { type: 'image', mediaType: 'image/jpeg', data: JPEG_BASE64, name: 'clip' },
    ])

    const result = await prepareImageFallback({ ctx, remote, request, messages })
    expect(result.ok).toBe(true)
    if (!result.ok) throw result.error
    expect(result.value.converted).toBe(true)
    expect(result.value.request.content).toEqual([
      { type: 'text', text: '第一段说明' },
      { type: 'file', receiptId: 'existing-file' },
      { type: 'file', receiptId: 'rcpt-img-1' },
      { type: 'text', text: '第二段说明' },
      { type: 'file', receiptId: 'rcpt-img-2' },
    ])
    expect(uploadCalls).toEqual([
      { name: 'image-1.png', data: PNG_BASE64 },
      { name: 'clip.jpg', data: JPEG_BASE64 },
    ])
  })

  it('aborts submission without dropping images when upload returns an error or throws', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('modelDirectories' as never, makeModelDirectories('tpcowork-newapi', 'deepseek_v4_flash') as never)

    const remoteError = new RemoteError('gateway/internal' as never, 'disk full', {} as never)
    const remoteRejects: ImageFallbackRemote = {
      toolbox: { describe: vi.fn(async () => ok(makeDescription(true))) },
      session: {},
      fileUploads: {
        upload: vi.fn()
          .mockResolvedValueOnce(ok({ receiptId: 'rcpt-1' as never }))
          .mockResolvedValueOnce({ ok: false, error: remoteError }),
      },
    }
    const multiImage = makeRequest([
      { type: 'image', mediaType: 'image/png', data: PNG_BASE64 },
      { type: 'image', mediaType: 'image/jpeg', data: JPEG_BASE64 },
    ])
    const failedResult = await prepareImageFallback({ ctx, remote: remoteRejects, request: multiImage, messages })
    expect(failedResult.ok).toBe(false)
    if (failedResult.ok) throw new Error('expected failure')
    expect(failedResult.error).toBe(remoteError)

    const remoteThrows: ImageFallbackRemote = {
      toolbox: { describe: vi.fn(async () => ok(makeDescription(true))) },
      session: {},
      fileUploads: { upload: vi.fn(async () => { throw new Error('network reset') }) },
    }
    const thrownResult = await prepareImageFallback({ ctx, remote: remoteThrows, request: multiImage, messages })
    expect(thrownResult.ok).toBe(false)
    if (thrownResult.ok) throw new Error('expected failure')
    expect(thrownResult.error.code).toBe('toolbox/admission-failed')
    expect(thrownResult.error.message).toBe('upload failed')
  })

  it('does not guess the global default when session modelSelection projection is unloaded, and uses default only when loaded with next: null', async () => {
    const request = makeRequest([{ type: 'image', mediaType: 'image/png', data: PNG_BASE64 }])
    const upload = vi.fn(async () => ok({ receiptId: 'rcpt-default' as never }))
    const describeFn = vi.fn(async () => ok(makeDescription(true)))

    // Unloaded projection (getSnapshot() === undefined): must NOT fall back to text-only global default.
    const ctxUnloaded = new Context()
    onTestFinished(() => ctxUnloaded.fiber.dispose())
    ctxUnloaded.provide('sessions' as never, {
      binding: () => ({
        session: { projections: { faceOf: () => ({ getSnapshot: () => undefined }) } },
      }),
    } as never)
    const unloadedResult = await prepareImageFallback({
      ctx: ctxUnloaded,
      remote: {
        toolbox: { describe: describeFn },
        session: { modelCatalog: vi.fn(async () => ok(TEXT_ONLY_CATALOG)) },
        fileUploads: { upload },
      },
      request,
      messages,
    })
    expect(unloadedResult).toEqual({ ok: true, value: { request, converted: false } })
    expect(describeFn).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()

    // Loaded projection with next: null -> genuinely uses text-only global default and converts.
    const ctxDefault = new Context()
    onTestFinished(() => ctxDefault.fiber.dispose())
    ctxDefault.provide('sessions' as never, {
      binding: () => ({
        session: { projections: { faceOf: () => ({ getSnapshot: () => ({ lastUsed: null, next: null }) }) } },
      }),
    } as never)
    const defaultResult = await prepareImageFallback({
      ctx: ctxDefault,
      remote: {
        toolbox: { describe: describeFn },
        session: { modelCatalog: vi.fn(async () => ok(TEXT_ONLY_CATALOG)) },
        fileUploads: { upload },
      },
      request,
      messages,
    })
    expect(defaultResult.ok).toBe(true)
    if (!defaultResult.ok) throw defaultResult.error
    expect(defaultResult.value.converted).toBe(true)
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('skips conversion while a model switch is in flight and revalidates after upload if switched to a vision model', async () => {
    const request = makeRequest([{ type: 'image', mediaType: 'image/png', data: PNG_BASE64 }])
    const snapshot: {
      current: { provider: string; model: string } | null
      pending: { provider: string; model: string } | null
      groups: typeof TEXT_ONLY_CATALOG.groups
      status: string
    } = {
      current: { provider: 'tpcowork-newapi', model: 'deepseek_v4_flash' },
      pending: { provider: 'tpcowork-newapi', model: 'qwen-vl-max' },
      groups: TEXT_ONLY_CATALOG.groups,
      status: 'selecting',
    }
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('modelDirectories' as never, {
      directoryFor: () => ({
        store: { getSnapshot: () => snapshot },
        load: async () => snapshot,
      }),
    } as never)
    const upload = vi.fn(async () => {
      // Simulate user switching to a vision model while the image upload is in flight.
      snapshot.current = { provider: 'tpcowork-newapi', model: 'qwen-vl-max' }
      return ok({ receiptId: 'rcpt-mid-switch' as never })
    })
    const remote: ImageFallbackRemote = {
      toolbox: { describe: vi.fn(async () => ok(makeDescription(true))) },
      session: {},
      fileUploads: { upload },
    }

    // In-flight selection before upload: preserves native image without uploading.
    const selectingRes = await prepareImageFallback({ ctx, remote, request, messages })
    expect(selectingRes).toEqual({ ok: true, value: { request, converted: false } })
    expect(upload).not.toHaveBeenCalled()

    // Settled text-only before upload, then switched to vision mid-upload: revalidation preserves native image.
    snapshot.pending = null
    snapshot.status = 'ready'
    const switchedRes = await prepareImageFallback({ ctx, remote, request, messages })
    expect(upload).toHaveBeenCalledTimes(1)
    expect(switchedRes).toEqual({ ok: true, value: { request, converted: false } })
  })
})

describe('registerToolboxUi client-session/prompt-admission integration', () => {
  function setupUiHarness(options: { imageExtractReady: boolean; modelId: string; uploadOk?: boolean }) {
    const current = catalog()
    const desc = makeDescription(options.imageExtractReady)
    const sessionPrompt = vi.fn(async () => ok({ accepted: true as const }))
    const toolboxSubmit = vi.fn(async ({ message, selection }) => ok({
      accepted: true as const,
      context: {
        schemaVersion: 1 as const,
        taskId: `message:${message.requestId}`,
        sessionId: message.sessionId,
        submittedAt: 1,
        catalogRevision: selection.expectedRevision,
        team: selection.team,
        skills: selection.skillIds.map((id: string) => ({ id, version: '1', fingerprint: 'fp' })),
        mcp: [],
      },
    }))
    const upload = vi.fn(async () => options.uploadOk === false
      ? { ok: false as const, error: new RemoteError('gateway/internal' as never, 'upload failed', {} as never) }
      : ok({ receiptId: 'rcpt-ui-1' as never }))

    const listeners: Array<(payload: { request: SessionPromptRequest; signal?: AbortSignal }, next: () => Promise<RemoteResult<{ accepted: true }>>) => Promise<RemoteResult<{ accepted: true }>>> = []
    const registeredCommands: Array<{ name: string; ui: { kind: string; options: Function; onSelect: Function } }> = []

    const remote = {
      toolbox: { describe: vi.fn(async () => ok(desc)), retryInitialization: vi.fn(async () => ok(desc)) },
      toolboxChanges: { watch: vi.fn(() => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) })) },
      toolboxSkills: { inventory: vi.fn(async () => ok(current.skills)) },
      toolboxMcp: { inventory: vi.fn(async () => ok(current.mcp)) },
      toolboxTeams: { inventory: vi.fn(async () => ok(current.teams)) },
      toolboxTasks: {
        selection: vi.fn(async () => ok(current)),
        context: vi.fn(async () => ok(null)),
        submit: toolboxSubmit,
      },
      toolboxInstaller: {},
      toolboxTpcoworkHub: {},
      toolboxEmail: {
        watchSendConfirmations: vi.fn(() => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) })),
      },
      session: { prompt: sessionPrompt, modelCatalog: vi.fn(async () => ok(TEXT_ONLY_CATALOG)) },
      fileUploads: { upload },
    }

    const services = new Map<string, unknown>([
      ['modelDirectories', makeModelDirectories('tpcowork-newapi', options.modelId)],
      ['fileUpload', { upload }],
      ['remote.toolboxEmail', undefined],
      ['remote.toolboxSkills', undefined],
    ])
    const ctx = {
      remote,
      locale: { register: () => () => {}, bind: () => (key: string) => key },
      slots: { inject: () => {}, register: () => () => {}, entries: () => [] },
      layout: { selectPanel: () => {} },
      sessions: { binding: () => undefined, subagentAddress: () => undefined },
      uiWorkspace: { pickDirectory: async () => undefined, startSession: () => {} },
      commandUi: {
        register: (entry: { name: string; ui: { kind: string; options: Function; onSelect: Function } }) => {
          registeredCommands.push(entry)
          return () => {}
        },
        popupFor: () => ({ state: createSnapshotStore({ open: false }) }),
      },
      conversation: { input: { for: () => ({ focus: () => {} }) } },
      inputTriggers: { registerSource: () => () => {}, registerPresenter: () => () => {} },
      effect: (fn: () => unknown) => {
        try { fn() } catch { /* ignore non-DOM test side effects */ }
        return () => {}
      },
      inject: () => {},
      provide: () => {},
      get: (key: string) => services.get(key),
      on: (event: string, fn: never) => {
        if (event === 'client-session/prompt-admission') listeners.push(fn)
        return () => {}
      },
    }

    const prevDocument = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      createElement: () => ({ dataset: {}, textContent: '', remove: () => {} }),
      head: { append: () => {} },
    }
    try {
      registerToolboxUi(ctx as never)
    } finally {
      if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document
      else (globalThis as { document?: unknown }).document = prevDocument
    }

    return {
      admission: listeners[0]!,
      registeredCommands,
      sessionPrompt,
      toolboxSubmit,
      upload,
      current,
      remote,
    }
  }

  it('routes converted images through remote.session.prompt on ordinary send and next() when not converted', async () => {
    const ready = setupUiHarness({ imageExtractReady: true, modelId: 'deepseek_v4_flash' })
    const nextReady = vi.fn(async () => ok({ accepted: true as const }))
    const request = makeRequest([{ type: 'image', mediaType: 'image/png', data: PNG_BASE64 }])

    const res = await ready.admission({ request }, nextReady)
    expect(res).toEqual(ok({ accepted: true }))
    expect(ready.upload).toHaveBeenCalledTimes(1)
    expect(nextReady).not.toHaveBeenCalled()
    expect(ready.sessionPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ content: [{ type: 'file', receiptId: 'rcpt-ui-1' }] }),
      undefined,
    )

    const vision = setupUiHarness({ imageExtractReady: true, modelId: 'qwen-vl-max' })
    const nextVision = vi.fn(async () => ok({ accepted: true as const }))
    await vision.admission({ request }, nextVision)
    expect(vision.upload).not.toHaveBeenCalled()
    expect(vision.sessionPrompt).not.toHaveBeenCalled()
    expect(nextVision).toHaveBeenCalledTimes(1)
  })

  it('converts images before toolboxTasks.submit when a skill is selected and fails fast on stale selection', async () => {
    const harness = setupUiHarness({ imageExtractReady: true, modelId: 'deepseek_v4_flash' })
    const skillCmd = harness.registeredCommands.find(entry => entry.name === 'task-skills')!
    const options = await skillCmd.ui.options({ sessionId: SESSION_ID }, new AbortController().signal)
    const docxOption = options.find((row: { id: string }) => row.id.includes('bundled:office-docx'))!
    expect(docxOption).toBeDefined()
    await skillCmd.ui.onSelect(docxOption, { sessionId: SESSION_ID })

    const next = vi.fn(async () => ok({ accepted: true as const }))
    const request = makeRequest([
      { type: 'text', text: '整理图中的表格' },
      { type: 'image', mediaType: 'image/png', data: PNG_BASE64 },
    ])
    const res = await harness.admission({ request }, next)
    expect(res).toEqual(ok({ accepted: true }))
    expect(next).not.toHaveBeenCalled()
    expect(harness.sessionPrompt).not.toHaveBeenCalled()
    expect(harness.upload).toHaveBeenCalledTimes(1)
    expect(harness.toolboxSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({
          content: [
            { type: 'text', text: '整理图中的表格' },
            { type: 'file', receiptId: 'rcpt-ui-1' },
          ],
        }),
        selection: expect.objectContaining({ skillIds: ['bundled:office-docx'] }),
      }),
      expect.any(AbortSignal),
    )

    // Upload failure aborts toolboxTasks.submit without dropping images.
    const failing = setupUiHarness({ imageExtractReady: true, modelId: 'deepseek_v4_flash', uploadOk: false })
    const failingSkillCmd = failing.registeredCommands.find(entry => entry.name === 'task-skills')!
    const failingOptions = await failingSkillCmd.ui.options({ sessionId: SESSION_ID }, new AbortController().signal)
    await failingSkillCmd.ui.onSelect(
      failingOptions.find((row: { id: string }) => row.id.includes('bundled:office-docx'))!,
      { sessionId: SESSION_ID },
    )
    const failedRes = await failing.admission({ request }, next)
    expect(failedRes.ok).toBe(false)
    expect(failing.toolboxSubmit).not.toHaveBeenCalled()

    // Invalid/stale capability selection fails fast BEFORE uploading any image.
    const stale = setupUiHarness({ imageExtractReady: true, modelId: 'deepseek_v4_flash' })
    const staleSkillCmd = stale.registeredCommands.find(entry => entry.name === 'task-skills')!
    const staleOptions = await staleSkillCmd.ui.options({ sessionId: SESSION_ID }, new AbortController().signal)
    await staleSkillCmd.ui.onSelect(
      staleOptions.find((row: { id: string }) => row.id.includes('bundled:office-docx'))!,
      { sessionId: SESSION_ID },
    )
    const disabledCatalog = structuredClone(stale.current)
    disabledCatalog.revision += 1
    disabledCatalog.skills.items[0]!.enabled = false
    stale.remote.toolboxTasks.selection.mockResolvedValueOnce(ok(disabledCatalog))
    await staleSkillCmd.ui.options({ sessionId: SESSION_ID }, new AbortController().signal)
    const staleRes = await stale.admission({ request }, next)
    expect(staleRes.ok).toBe(false)
    if (staleRes.ok) throw new Error('expected stale/invalid selection failure')
    expect(staleRes.error.code).toBe('toolbox/selection-unavailable')
    expect(stale.upload).not.toHaveBeenCalled()
    expect(stale.toolboxSubmit).not.toHaveBeenCalled()
  })
})

describe('end-to-end text-only image fallback to extract_image', () => {
  it('stages a pasted PNG via FileUploads, projects a readable .png path through LlmService, and extracts it via extractImage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'toolbox-image-fallback-e2e-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(LocalFs, { cwd: root })
    await ctx.plugin(LocalAttachmentStore, { dshHome: root })
    await ctx.plugin(LlmService)

    let uploadHandler: ((request: Request) => Promise<Response>) | undefined
    ctx.provide('connection', {
      fetch: {
        register: (route: { readonly fetch: (request: Request) => Promise<Response> }) => {
          uploadHandler = route.fetch
          return () => {}
        },
      },
    } as never)

    const session = ctx.sessions.create(SESSION_ID, { meta: { cwd: root } })
    const agent = {
      id: session.id,
      session,
      status: 'idle',
      ctx: undefined,
    } as unknown as Agent
    ;(agent as { ctx: Context }).ctx = createScope(ctx, agent).ctx
    await ctx.agents.register(agent)

    const uploads = new FileUploads(ctx)
    uploads.registerAgentResolver(async () => agent)
    expect(uploadHandler).toBeDefined()

    // Stage pasted PNG through the real HTTP binary file-upload route (same path as ctx.fileUpload.upload(Blob)).
    ctx.provide('fileUpload' as never, {
      upload: async (sessionId: SessionId, data: Blob, name?: string) => {
        const query = new URLSearchParams({ sessionId })
        if (name) query.set('name', name)
        const response = await uploadHandler!(new Request(`http://127.0.0.1/api/session/uploadFileBinary?${query.toString()}`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: await data.arrayBuffer(),
        }))
        return JSON.parse(await response.text())
      },
    } as never)
    ctx.provide('modelDirectories' as never, makeModelDirectories('tpcowork-newapi', 'deepseek_v4_flash') as never)

    const prepared = await prepareImageFallback({
      ctx,
      remote: { toolbox: { describe: async () => ok(makeDescription(true)) }, session: {} },
      request: makeRequest([
        { type: 'text', text: '提取图片内容' },
        { type: 'image', mediaType: 'image/png', data: PNG_BASE64 },
      ]),
      messages: { cancelled: 'cancelled', uploadFailed: 'upload failed' },
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw prepared.error
    expect(prepared.value.converted).toBe(true)

    const filePart = prepared.value.request.content[1]!
    expect(filePart.type).toBe('file')
    if (filePart.type !== 'file') throw new Error('expected file part')
    const attachmentRef = uploads.resolve(agent, filePart.receiptId as never)
    expect(attachmentRef).toMatchObject({ name: 'image-1.png' })

    // Project the admitted FileBlock through real LlmService (projectFilesToText) for a text-only DeepSeek model.
    let seenMessages: readonly RequestMessage[] = []
    class CaptureAdapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: 'DeepSeek V4 Flash', inputModalities: ['text'] as const }
      }
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        seenMessages = options.messages
        yield { type: 'finish', reason: 'stop' }
      }
    }
    ctx.llm.registerAdapter(['tpcowork-newapi'], new CaptureAdapter())

    const userMessage = createUserMessage({
      content: [
        { type: 'text', text: '提取图片内容' },
        { type: 'file', attachment: attachmentRef! },
      ],
      source: { kind: 'user', rpcId: REQUEST_ID },
    })
    for await (const _chunk of ctx.llm.stream({
      provider: 'tpcowork-newapi',
      model: 'deepseek_v4_flash',
      messages: [userMessage],
    })) { /* drain */ }

    const projectedText = seenMessages
      .flatMap(msg => msg.role === 'user' ? msg.content : [])
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n')
    const match = /saved at "([^"]+\.png)"/u.exec(projectedText)
    expect(match?.[1]).toBeDefined()
    const savedPath = match![1]!
    expect(await realpath(savedPath)).toContain(await realpath(root))

    // Verify extractImage reads that exact projected path through LocalFs and posts valid PNG data URL to vision endpoint.
    ctx.provide('credentials', {
      resolve: async () => ({ value: 'vision-test-secret', source: 'test' }),
    } as never)
    const loadSpy = vi.spyOn(deployment, 'loadImageExtractDeployment').mockResolvedValue({
      apiUrl: 'https://vision.test/v1/chat/completions',
      model: 'qwen-vl',
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ choices: [{ message: { content: '识别出的截图文字' } }] }),
    )
    onTestFinished(() => { loadSpy.mockRestore(); fetchSpy.mockRestore() })

    const nativeConfig: NativeOptions = {
      requestTimeoutMs: 5000,
      imageMaxBytes: 1024 * 1024,
      visionMaxTokens: 256,
      callUsernameRef: 'PHONE_USER',
      callPasswordRef: 'PHONE_PASS',
      visionKeyRef: 'DSH_IMAGE_EXTRACT_API_KEY',
    }
    const extracted = await extractImage(ctx, { image_path: savedPath }, new AbortController().signal, nativeConfig, root)
    expect(extracted).toBe('识别出的截图文字')
    const body = JSON.parse(String(fetchSpy.mock.calls[0]![1]?.body))
    expect(body.model).toBe('qwen-vl')
    expect(body.messages[0].content[1].image_url.url).toBe(`data:image/png;base64,${PNG_BASE64}`)
  })

  it('projects uploaded image file handles into readable paths for expert team prompts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'toolbox-team-image-e2e-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalFs, { cwd: root })
    await ctx.plugin(LocalAttachmentStore, { dshHome: root })
    await ctx.plugin(LlmService)

    const savedRef = await ctx.attachments.saveFile({
      data: Buffer.from(PNG_BASE64, 'base64'),
      name: 'image-1.png',
    })

    const session = ctx.sessions.create(SessionId('s-team-image'), { meta: { cwd: root } })
    const teamDef = {
      id: 'asset-research-team',
      name: '资产投研团队',
      version: '1.0.0',
      workflowId: 'asset-research-v1',
      requiredSkillIds: [],
      optionalMcpIds: [],
      optionalMcpRoles: [],
      members: [{ id: 'lead', name: '主分析师' }],
    }
    let capturedTask = ''
    const executeSpy = vi.fn(async (_agent: Agent, _context: unknown, task: string) => {
      capturedTask = task
      return {
        runId: 'run-team-1',
        directory: root,
        artifacts: [],
        researchDone: false,
        settlement: { status: 'completed', delivery: 'none' },
      }
    })
    ctx.provide('experts' as never, {
      teams: [teamDef],
      execute: executeSpy,
      reconcile: async () => {},
      revoke: () => {},
      snapshot: async () => ({ run: null, status: null }),
    } as never)
    ctx.provide('sessionController' as never, {
      inspect: async () => ({ events: session.snapshotEvents() }),
      promptWithAdmission: async () => ({ accepted: true }),
      resolveAgent: async () => ({ agent }),
    } as never)
    ctx.provide('workingDirectory' as never, { get: () => root } as never)
    ctx.provide('systemPrompt' as never, { assemble: async () => ({}) } as never)
    ctx.provide('toolboxSkills' as never, {
      inventory: async () => ({ revision: 1, complete: true, items: [] }),
    } as never)
    ctx.provide('toolboxMcp' as never, {
      inventory: async () => ({ revision: 1, complete: true, items: [] }),
    } as never)
    ctx.provide('toolboxMcpRuntime' as never, {} as never)
    ctx.provide('workflowEngine' as never, {} as never)
    ctx.provide('subagents' as never, { getProvider: () => ({}) } as never)

    await ctx.plugin(teamsHost)

    const agent = {
      id: session.id,
      session,
      status: 'idle',
      ctx: undefined,
    } as unknown as Agent
    const agentScope = createScope(ctx, agent).ctx
    agentScope.provide('tools' as never, {
      get: (name: string) => (['write', 'present', 'todo_write'].includes(name) ? {} : undefined),
    } as never)
    ;(agent as { ctx: Context }).ctx = agentScope
    await ctx.agents.register(agent)

    // Record pinned team selection matching the incoming user message rpcId.
    const teamContext = {
      schemaVersion: 1 as const,
      taskId: session.id,
      sessionId: session.id,
      submittedAt: 1,
      catalogRevision: 1,
      team: { id: teamDef.id, version: teamDef.version, workflowId: teamDef.workflowId },
      skills: [],
      mcp: [],
    }
    appendPluginRecord(session, selectionRecord, { version: 1, requestId: REQUEST_ID, context: teamContext })

    const userMsg = createUserMessage({
      content: [
        { type: 'text', text: '分析这张财报截图' },
        { type: 'file', attachment: savedRef },
      ],
      source: { kind: 'user', rpcId: REQUEST_ID },
    })
    await ctx.waterfall(
      'agent/pre-step' as never,
      { agent, messages: [userMsg], signal: new AbortController().signal, step: 1 } as never,
      async () => ({ kind: 'enter', messages: [userMsg] }),
    )

    expect(executeSpy).toHaveBeenCalledTimes(1)
    expect(capturedTask).toContain('[File "image-1.png"')
    const match = /saved at "([^"]+\.png)"/u.exec(capturedTask)
    expect(match?.[1]).toBeDefined()
    expect(await realpath(match![1]!)).toContain(await realpath(root))

    // Verify extractImage can read the exact path passed to the expert team.
    ctx.provide('credentials', {
      resolve: async () => ({ value: 'vision-test-secret', source: 'test' }),
    } as never)
    const loadSpy = vi.spyOn(deployment, 'loadImageExtractDeployment').mockResolvedValue({
      apiUrl: 'https://vision.test/v1/chat/completions',
      model: 'qwen-vl',
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ choices: [{ message: { content: '团队识别出的财报数据' } }] }),
    )
    onTestFinished(() => { loadSpy.mockRestore(); fetchSpy.mockRestore() })

    const nativeConfig: NativeOptions = {
      requestTimeoutMs: 5000,
      imageMaxBytes: 1024 * 1024,
      visionMaxTokens: 256,
      callUsernameRef: 'PHONE_USER',
      callPasswordRef: 'PHONE_PASS',
      visionKeyRef: 'DSH_IMAGE_EXTRACT_API_KEY',
    }
    expect(await extractImage(ctx, { image_path: match![1]! }, new AbortController().signal, nativeConfig, root))
      .toBe('团队识别出的财报数据')
  })
})
