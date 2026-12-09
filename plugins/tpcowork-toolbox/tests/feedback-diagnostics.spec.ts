import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { MAX_DIAGNOSTIC_BUNDLE_BYTES } from '../../tpcowork-diagnostics/src/archive.ts'
import type { CollectBundleOptions, CollectedDiagnosticsBundle, DiagnosticLogInput, DiagnosticsManifest } from '../../tpcowork-diagnostics/src/contract.ts'
import { maskSecrets } from '../../tpcowork-diagnostics/src/mask-secrets.ts'
import { createZip } from '../../tpcowork-diagnostics/src/zip.ts'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'
import { hubFixture, secret } from './tpcoworkhub-fixture.ts'
import { sessionKey } from '../src/host/tpcoworkhub/index.ts'

const TINY_PNG_DATA_URL = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString('base64')
const ISSUE_ID = '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043'

function dummyManifest(): DiagnosticsManifest {
  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    windowHours: 24,
    maxBytes: MAX_DIAGNOSTIC_BUNDLE_BYTES,
    redactionVersion: 2,
    hasSession: true,
    sessionId: 'sess_diag_1',
    truncated: false,
    omittedLines: 0,
    omittedTimeRange: null,
    counts: { totalLines: 1, error: 1, warn: 0, info: 0, debug: 0, crashes: 0 },
    modules: ['skillhub'],
    processes: ['host'],
    environment: { platform: process.platform, arch: process.arch, osRelease: 'test', fallbackActive: false, proxyConfigured: false },
    topErrors: [],
    files: [{ path: 'logs/host.jsonl', bytes: 64, lines: 1, truncated: false }],
    omitted: [],
  }
}

async function makeTempBundle(payload = 'log-line', overrideSizeBytes?: number): Promise<{ bundle: CollectedDiagnosticsBundle; disposed: () => boolean }> {
  const dir = await mkdtemp(join(tmpdir(), 'tpcowork-bundle-test-'))
  const zipPath = join(dir, 'bundle.zip')
  const zip = await createZip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(dummyManifest())) }, { name: 'logs/host.jsonl', data: Buffer.from(payload) }])
  await writeFile(zipPath, zip)
  let wasDisposed = false
  return {
    bundle: {
      zipPath,
      sizeBytes: overrideSizeBytes ?? zip.byteLength,
      sha256: '0'.repeat(64),
      manifest: dummyManifest(),
      dispose: async () => {
        wasDisposed = true
        await rm(dir, { recursive: true, force: true })
      },
    },
    disposed: () => wasDisposed,
  }
}

describe('Feedback single-tier 10 MiB diagnostics upload and structured Hub logs', () => {
  it('streams binary ZIP (10 MiB cap, no profile) + screenshots to /attachments/upload and disposes temp bundle', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    const collectCalls: CollectBundleOptions[] = []
    const created = await makeTempBundle()
    onTestFinished(async () => { await created.bundle.dispose() })
    const registerEnvironmentContributor = vi.fn(() => () => {})
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor,
      registerLogSource: () => () => {},
      collectBundle: async (options: CollectBundleOptions = {}) => {
        collectCalls.push(options)
        return created.bundle
      },
    })
    await vi.waitFor(() => expect(registerEnvironmentContributor).toHaveBeenCalledWith('tpcoworkHub', expect.any(Function)))

    let parsedUpload: {
      includeLogs: string | null
      includeSession: string | null
      logStatus: string | null
      logArchiveSize: number
      logArchiveMagic: string
      imageCount: number
      imageMagic: number[]
    } | undefined

    state.override = async (req, res, bytes) => {
      if (req.url !== `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments/upload`) return false
      const form = await new Request('http://fixture', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type']! },
        body: new Uint8Array(bytes),
      }).formData()
      const archive = form.get('logArchive') as File
      const archiveBuf = Buffer.from(await archive.arrayBuffer())
      const images = form.getAll('images') as File[]
      const imageBuf = Buffer.from(await images[0]!.arrayBuffer())
      parsedUpload = {
        includeLogs: form.get('includeLogs') as string | null,
        includeSession: form.get('includeSession') as string | null,
        logStatus: form.get('logStatus') as string | null,
        logArchiveSize: archiveBuf.byteLength,
        logArchiveMagic: archiveBuf.subarray(0, 2).toString('utf8'),
        imageCount: images.length,
        imageMagic: [...imageBuf.subarray(0, 4)],
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 200, data: { id: ISSUE_ID, logStatus: 'uploaded', logSizeBytes: archiveBuf.byteLength, imageCount: 1, hasSessionLog: true } }))
      return true
    }

    await service.acceptBrowserSession({ token: secret })
    const receipt = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'attachFeedbackIssue',
      args: {
        request: {
          id: ISSUE_ID,
          images: [TINY_PNG_DATA_URL],
          includeLogs: true,
          includeSession: true,
          sessionId: 'sess_diag_1',
        },
      },
    })

    expect(receipt).toBe(ISSUE_ID)
    expect(collectCalls).toEqual([
      {
        windowHours: 24,
        maxCompressedBytes: MAX_DIAGNOSTIC_BUNDLE_BYTES,
        sessionId: 'sess_diag_1',
        includeSession: true,
        includeCrashes: true,
      },
    ])
    expect(parsedUpload).toEqual({
      includeLogs: 'true',
      includeSession: 'true',
      logStatus: 'uploaded',
      logArchiveSize: created.bundle.sizeBytes,
      logArchiveMagic: 'PK',
      imageCount: 1,
      imageMagic: [0x89, 0x50, 0x4e, 0x47],
    })
    expect(created.disposed()).toBe(true)
    await expect(stat(created.bundle.zipPath)).rejects.toThrow()
    expect(logs.some(entry => entry.module === 'feedback' && entry.event === 'feedback.attachments.uploaded')).toBe(true)
  })

  it('fails explicitly on HTTP 413 without compact retry, logs real error message/stack, and disposes temp bundle', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    const created = await makeTempBundle()
    onTestFinished(async () => { await created.bundle.dispose() })
    const collectBundle = vi.fn(async () => created.bundle)
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle,
    })

    let attempts = 0
    state.override = async (req, res) => {
      if (req.url !== `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments/upload`) return false
      attempts++
      res.statusCode = 413
      res.end('Payload Too Large')
      return true
    }

    await service.acceptBrowserSession({ token: secret })
    await expect(ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'attachFeedbackIssue',
      args: { request: { id: ISSUE_ID, images: [], includeLogs: true, includeSession: false } },
    })).rejects.toThrow()

    expect(attempts).toBe(1)
    expect(collectBundle).toHaveBeenCalledTimes(1)
    expect(created.disposed()).toBe(true)
    const failed = logs.find(entry => entry.event === 'feedback.attachments.failed')
    expect(failed?.level).toBe('error')
    expect(failed?.data?.httpStatus).toBe(413)
    const loggedError = failed?.error as { code?: string; message?: string; stack?: string } | undefined
    expect(loggedError?.code).toBe('tpcoworkhub/payload-too-large')
    expect(loggedError?.message).toBeTruthy()
    expect(loggedError?.message).not.toBe('[object Object]')
    expect(loggedError?.stack).toBeTruthy()
  })

  it('fails explicitly on HTTP 404 with tpcoworkhub/unsupported without falling back to legacy PUT /attachments', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    const created = await makeTempBundle()
    onTestFinished(async () => { await created.bundle.dispose() })
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => created.bundle,
    })

    let legacyPutCalled = false
    state.override = async (req, res) => {
      if (req.url === `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments/upload`) {
        res.statusCode = 404
        res.end('Not Found')
        return true
      }
      if (req.method === 'PUT' && req.url === `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments`) {
        legacyPutCalled = true
        res.statusCode = 200
        res.end(JSON.stringify({ code: 200, data: ISSUE_ID }))
        return true
      }
      return false
    }

    await service.acceptBrowserSession({ token: secret })
    await expect(ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'attachFeedbackIssue',
      args: { request: { id: ISSUE_ID, images: [TINY_PNG_DATA_URL], includeLogs: true } },
    })).rejects.toMatchObject({ code: 'tpcoworkhub/unsupported' })

    expect(legacyPutCalled).toBe(false)
    expect(created.disposed()).toBe(true)
    const httpFail = logs.find(entry => entry.event === 'feedback.http.failed')
    expect(httpFail?.data).toMatchObject({ httpStatus: 404, errCode: 'tpcoworkhub/unsupported' })
    const attachFail = logs.find(entry => entry.event === 'feedback.attachments.failed')
    expect(attachFail?.data).toMatchObject({ httpStatus: 404, errCode: 'tpcoworkhub/unsupported' })
  })

  it('rejects a collected bundle exceeding 10 MiB before uploading and logs feedback.bundle.too_large', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    const oversized = await makeTempBundle('oversized', MAX_DIAGNOSTIC_BUNDLE_BYTES + 1)
    onTestFinished(async () => { await oversized.bundle.dispose() })
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => oversized.bundle,
    })

    let uploadCalled = false
    state.override = async (req, res) => {
      if (req.url?.includes('/attachments')) {
        uploadCalled = true
        res.statusCode = 200
        res.end('{}')
        return true
      }
      return false
    }

    await service.acceptBrowserSession({ token: secret })
    await expect(ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'attachFeedbackIssue',
      args: { request: { id: ISSUE_ID, images: [], includeLogs: true } },
    })).rejects.toThrow()

    expect(uploadCalled).toBe(false)
    expect(oversized.disposed()).toBe(true)
    const errLog = logs.find(entry => entry.event === 'feedback.bundle.too_large')
    expect(errLog?.level).toBe('error')
    expect((errLog?.error as { message?: string } | undefined)?.message).not.toBe('[object Object]')
  })

  it('uploads screenshots with logStatus=failed and logs intact error.message + error.stack when local collection fails', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: vi.fn(async () => {
        throw new Error('Disk read failed with OPENAI_API_KEY=sk-secret1234567890123456')
      }),
    })

    let receivedForm: { logStatus: string | null; logError: string | null; hasArchive: boolean; imageCount: number } | undefined
    state.override = async (req, res, bytes) => {
      if (req.url !== `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments/upload`) return false
      const form = await new Request('http://fixture', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type']! },
        body: new Uint8Array(bytes),
      }).formData()
      receivedForm = {
        logStatus: form.get('logStatus') as string | null,
        logError: form.get('logError') as string | null,
        hasArchive: form.get('logArchive') !== null,
        imageCount: form.getAll('images').length,
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 200, data: { id: ISSUE_ID, logStatus: 'failed' } }))
      return true
    }

    await service.acceptBrowserSession({ token: secret })
    const receipt = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'attachFeedbackIssue',
      args: { request: { id: ISSUE_ID, images: [TINY_PNG_DATA_URL], includeLogs: true } },
    })

    expect(receipt).toBe(ISSUE_ID)
    expect(receivedForm?.logStatus).toBe('failed')
    expect(receivedForm?.hasArchive).toBe(false)
    expect(receivedForm?.imageCount).toBe(1)
    expect(receivedForm?.logError).toContain('Disk read failed')
    expect(receivedForm?.logError).not.toContain('sk-secret1234567890123456')

    const collectFail = logs.find(entry => entry.module === 'feedback' && entry.event === 'feedback.bundle.collect_failed')
    expect(collectFail).toBeDefined()
    const loggedError = collectFail?.error as { name?: string; message?: string; stack?: string } | undefined
    expect(loggedError?.name).toBe('Error')
    expect(loggedError?.message).toContain('Disk read failed')
    expect(loggedError?.message).not.toBe('[object Object]')
    expect(loggedError?.message).not.toContain('sk-secret1234567890123456')
    expect(loggedError?.stack).toContain('Disk read failed')
  })

  it('classifies HTTP failure log tags by route instead of labeling non-download routes as [hub-download]', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => (await makeTempBundle()).bundle,
    })

    state.override = (req, res) => {
      if (req.url === '/tpcoworkapi/feedback/issues') {
        res.statusCode = 502
        res.end('Bad Gateway')
        return true
      }
      return false
    }

    await service.acceptBrowserSession({ token: secret })
    await expect(ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'submitFeedback',
      args: { request: { type: 'issue', requestId: '30c3d4c1-127f-4403-b2a2-d34885f81ef6', content: 'boom', images: [] } },
    })).rejects.toThrow()

    const httpFailure = logs.find(entry => entry.event === 'feedback.http.failed')
    expect(httpFailure).toBeDefined()
    expect(httpFailure?.module).toBe('feedback')
    expect(httpFailure?.msg).toContain('[feedback] http-failed')
    expect(httpFailure?.msg).not.toContain('[hub-download]')
    expect(httpFailure?.data?.httpStatus).toBe(502)

    const submitFail = logs.find(entry => entry.event === 'feedback.submit_failed')
    const submitErr = submitFail?.error as { code?: string; message?: string; stack?: string } | undefined
    expect(submitErr?.code).toBe('tpcoworkhub/server-error')
    expect(submitErr?.message).toBeTruthy()
    expect(submitErr?.message).not.toBe('[object Object]')
    expect(submitErr?.stack).toBeTruthy()
  })

  it('distinguishes HTTP 404, 413, 502 from true fetch network failures on attachment upload', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => (await makeTempBundle()).bundle,
    })
    await service.acceptBrowserSession({ token: secret })

    const invokeAttach = () => ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'attachFeedbackIssue',
      args: { request: { id: ISSUE_ID, images: [], includeLogs: true } },
    })

    for (const [status, expectedCode] of [
      [404, 'tpcoworkhub/unsupported'],
      [413, 'tpcoworkhub/payload-too-large'],
      [502, 'tpcoworkhub/server-error'],
    ] as const) {
      state.override = (req, res) => {
        if (req.url !== `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments/upload`) return false
        res.statusCode = status
        res.end(`HTTP ${status}`)
        return true
      }
      await expect(invokeAttach()).rejects.toMatchObject({ code: expectedCode })
    }

    // True transport-layer fetch error maps to tpcoworkhub/network.
    state.override = undefined
    const realFetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/attachments/upload')) {
        return Promise.reject(new TypeError('fetch failed'))
      }
      return realFetch(input, init)
    })
    try {
      await expect(invokeAttach()).rejects.toMatchObject({ code: 'tpcoworkhub/network' })
    } finally {
      fetchSpy.mockRestore()
    }
    const networkFail = logs.filter(entry => entry.event === 'feedback.attachments.failed').at(-1)
    expect(networkFail?.data?.errCode).toBe('tpcoworkhub/network')
    expect(networkFail?.data?.httpStatus).toBeUndefined()
  })

  it('deduplicates concurrent startup auth.session.expired logs for the same expired session', async () => {
    const { ctx, endpoint, service, state } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => (await makeTempBundle()).bundle,
    })

    // Seed a stored session grant whose server-side token is already expired (HTTP 401) and race concurrent startup reads.
    state.expired = true
    await ctx.credentials.modifyRecord(sessionKey, async () => ({
      kind: 'grant' as const,
      payload: { endpoint, token: secret },
    }))

    const results = await Promise.all([
      service.account(),
      service.account(),
      service.account(),
      service.list({}).catch(error => error),
    ])
    expect(results[0]).toMatchObject({ configured: false, state: 'expired' })
    expect(results[1]).toMatchObject({ configured: false, state: 'expired' })
    expect(results[2]).toMatchObject({ configured: false, state: 'expired' })
    expect(results[3]).toMatchObject({ code: 'tpcoworkhub/session-expired' })

    const expiredLogs = logs.filter(entry => entry.event === 'auth.session.expired')
    expect(expiredLogs).toHaveLength(1)
    expect(expiredLogs[0]?.data?.reason).toBe('upstream-401')
  })
})
