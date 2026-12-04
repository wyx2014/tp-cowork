import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { CollectBundleOptions, CollectedDiagnosticsBundle, DiagnosticLogInput, DiagnosticsManifest } from '../../tpcowork-diagnostics/src/contract.ts'
import { createZip } from '../../tpcowork-diagnostics/src/zip.ts'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'
import { hubFixture, secret } from './tpcoworkhub-fixture.ts'

const TINY_PNG_DATA_URL = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString('base64')
const ISSUE_ID = '9f1f66e7-8fd6-4a5d-b3d4-a566e8dc3043'

function dummyManifest(profile: 'full' | 'compact'): DiagnosticsManifest {
  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    windowHours: 24,
    profile,
    redactionVersion: 2,
    hasSession: true,
    sessionId: 'sess_diag_1',
    counts: { totalLines: 1, error: 1, warn: 0, info: 0, debug: 0, crashes: 0 },
    modules: ['skillhub'],
    processes: ['host'],
    topErrors: [],
    files: [{ path: 'logs/host.jsonl', bytes: 64, lines: 1, truncated: false }],
    omitted: [],
  }
}

async function makeTempBundle(profile: 'full' | 'compact', payload = 'log-line'): Promise<{ bundle: CollectedDiagnosticsBundle; disposed: () => boolean }> {
  const dir = await mkdtemp(join(tmpdir(), 'tpcowork-bundle-test-'))
  const zipPath = join(dir, `bundle-${profile}.zip`)
  const zip = await createZip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(dummyManifest(profile))) }, { name: 'logs/host.jsonl', data: Buffer.from(payload) }])
  await writeFile(zipPath, zip)
  let wasDisposed = false
  return {
    bundle: {
      zipPath,
      sizeBytes: zip.byteLength,
      sha256: '0'.repeat(64),
      manifest: dummyManifest(profile),
      dispose: async () => {
        wasDisposed = true
        await rm(dir, { recursive: true, force: true })
      },
    },
    disposed: () => wasDisposed,
  }
}

describe('Feedback multipart diagnostics upload, fallback and structured Hub logs', () => {
  it('streams binary ZIP + decoded screenshots to /attachments/upload and disposes temp bundle', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    const collectCalls: CollectBundleOptions[] = []
    const created = await makeTempBundle('full')
    onTestFinished(async () => { await created.bundle.dispose() })
    ctx.provide('diagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets: (text: string) => text,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async (options: CollectBundleOptions = {}) => {
        collectCalls.push(options)
        return created.bundle
      },
    })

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
        maxCompressedBytes: 50 * 1024 * 1024,
        sessionId: 'sess_diag_1',
        includeSession: true,
        includeCrashes: true,
        profile: 'full',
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

  it('auto-downgrades to compact 8 MiB profile once on HTTP 413 and attaches logError', async () => {
    const { ctx, state, service } = await hubFixture()
    const profiles: Array<string | undefined> = []
    const bundles: Array<{ bundle: CollectedDiagnosticsBundle; disposed: () => boolean }> = []
    ctx.provide('diagnostics' as never, {
      log: () => {},
      maskSecrets: (text: string) => text,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async (options: CollectBundleOptions = {}) => {
        profiles.push(options.profile)
        const next = await makeTempBundle(options.profile ?? 'full', options.profile === 'compact' ? 'compact' : 'full-data')
        bundles.push(next)
        return next.bundle
      },
    })
    onTestFinished(async () => { await Promise.all(bundles.map(item => item.bundle.dispose())) })

    let attempt = 0
    let secondLogError = ''
    state.override = async (req, res, bytes) => {
      if (req.url !== `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments/upload`) return false
      attempt++
      if (attempt === 1) {
        res.statusCode = 413
        res.end('Payload Too Large')
        return true
      }
      const form = await new Request('http://fixture', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type']! },
        body: new Uint8Array(bytes),
      }).formData()
      secondLogError = String(form.get('logError') ?? '')
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 200, data: { id: ISSUE_ID, logStatus: 'uploaded' } }))
      return true
    }

    await service.acceptBrowserSession({ token: secret })
    const receipt = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'attachFeedbackIssue',
      args: { request: { id: ISSUE_ID, images: [], includeLogs: true, includeSession: false } },
    })

    expect(receipt).toBe(ISSUE_ID)
    expect(attempt).toBe(2)
    expect(profiles).toEqual(['full', 'compact'])
    expect(secondLogError).toContain('413')
    expect(bundles.every(item => item.disposed())).toBe(true)
  })

  it('falls back to legacy PUT /attachments on HTTP 404 or 405', async () => {
    const { ctx, state, service } = await hubFixture()
    const created = await makeTempBundle('full')
    onTestFinished(async () => { await created.bundle.dispose() })
    ctx.provide('diagnostics' as never, {
      log: () => {},
      maskSecrets: (text: string) => text,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => created.bundle,
    })

    let putBody: { images?: string[]; logArchive?: string } | undefined
    state.override = async (req, res, bytes) => {
      if (req.url === `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments/upload`) {
        res.statusCode = 404
        res.end('Not Found')
        return true
      }
      if (req.method === 'PUT' && req.url === `/tpcoworkapi/feedback/issues/${ISSUE_ID}/attachments`) {
        putBody = JSON.parse(bytes.toString('utf8')) as { images?: string[]; logArchive?: string }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ code: 200, data: ISSUE_ID }))
        return true
      }
      return false
    }

    await service.acceptBrowserSession({ token: secret })
    const receipt = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'attachFeedbackIssue',
      args: { request: { id: ISSUE_ID, images: [TINY_PNG_DATA_URL], includeLogs: true } },
    })

    expect(receipt).toBe(ISSUE_ID)
    expect(putBody?.images).toEqual([TINY_PNG_DATA_URL])
    expect(putBody?.logArchive?.startsWith('UEsDB')).toBe(true)
    expect(created.disposed()).toBe(true)
  })

  it('still uploads screenshots and logStatus=failed with masked logError when local bundle collection fails', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    ctx.provide('diagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets: (text: string) => text,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: vi.fn(async () => {
        throw new Error('Disk read failed with apiKey="sk-secret1234567890123456"')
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
    expect(logs.some(entry => entry.module === 'feedback' && entry.event === 'feedback.bundle.collect_failed')).toBe(true)
  })

  it('classifies HTTP failure log tags by route instead of labeling non-download routes as [hub-download]', async () => {
    const { ctx, state, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    ctx.provide('diagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets: (text: string) => text,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => (await makeTempBundle('full')).bundle,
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
  })
})
