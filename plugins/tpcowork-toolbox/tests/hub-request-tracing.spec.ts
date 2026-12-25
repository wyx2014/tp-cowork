import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as DiagnosticsHost from '../../tpcowork-diagnostics/src/host.ts'
import type { DiagnosticLogInput, DiagnosticsManifest } from '../../tpcowork-diagnostics/src/contract.ts'
import { maskSecrets } from '../../tpcowork-diagnostics/src/mask-secrets.ts'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'
import { hubFixture, secret } from './tpcoworkhub-fixture.ts'
import { TpcoworkHubError } from '../src/host/tpcoworkhub/errors.ts'
import { executeAuthenticatedRequest, prepareAuthenticatedRequest } from '../src/host/tpcoworkhub/auth-injector.ts'
import { RELAY_KEY_HEADER, startRelay } from '../src/host/tpcoworkhub/relay.ts'
import {
  extractServerErrorSummary,
  MAX_ERROR_BODY_BYTES,
  MAX_SERVER_MSG_CHARS,
  readBoundedErrorSummary,
  resolveClientRequestId,
  resolveResponseRequestId,
} from '../src/host/tpcoworkhub/request-trace.ts'

const REQ_ID_RE = /^[A-Za-z0-9._-]{8,64}$/

/** Minimal ZIP reader for verifying generated v2 diagnostics bundles in-memory. */
function readZipEntries(zipBuffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>()
  let offset = 0
  while (offset + 30 <= zipBuffer.length && zipBuffer.readUInt32LE(offset) === 0x04034b50) {
    const method = zipBuffer.readUInt16LE(offset + 8)
    const compressedSize = zipBuffer.readUInt32LE(offset + 18)
    const nameLen = zipBuffer.readUInt16LE(offset + 26)
    const extraLen = zipBuffer.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = zipBuffer.subarray(nameStart, nameStart + nameLen).toString('utf8')
    const dataStart = nameStart + nameLen + extraLen
    const raw = zipBuffer.subarray(dataStart, dataStart + compressedSize)
    entries.set(name, method === 8 ? inflateRawSync(raw) : raw)
    offset = dataStart + compressedSize
  }
  return entries
}

describe('SkillHub request-trace helpers', () => {
  it('generates valid SkillHub UUID request IDs, reuses safe caller IDs, and prefers X-Request-Id over X-Trace-Id', () => {
    const generated = resolveClientRequestId()
    expect(generated).toMatch(REQ_ID_RE)
    expect(resolveClientRequestId('custom-req-0001')).toBe('custom-req-0001')
    expect(resolveClientRequestId('   ')).toMatch(REQ_ID_RE)
    expect(resolveClientRequestId('short')).toMatch(REQ_ID_RE)
    expect(resolveClientRequestId('bad/char id')).toMatch(REQ_ID_RE)

    const withReqId = resolveResponseRequestId(
      { headers: new Headers({ 'x-request-id': 'srv-req-1234', 'x-trace-id': 'srv-trace-9999' }) },
      generated,
    )
    expect(withReqId).toEqual({
      effectiveReqId: 'srv-req-1234',
      serverReqId: 'srv-req-1234',
      headerTraceId: 'srv-trace-9999',
    })

    const withTraceOnly = resolveResponseRequestId(
      { headers: new Headers({ 'x-trace-id': 'srv-trace-only-1' }) },
      generated,
    )
    expect(withTraceOnly).toEqual({
      effectiveReqId: 'srv-trace-only-1',
      serverReqId: 'srv-trace-only-1',
      headerTraceId: 'srv-trace-only-1',
    })

    const withoutHeader = resolveResponseRequestId({ headers: new Headers() }, generated)
    expect(withoutHeader).toEqual({ effectiveReqId: generated })
  })

  it('extracts only allowlisted JSON fields, scrubs secrets, truncates to <=160 chars, and bounds reads to 4 KiB', async () => {
    const summary = extractServerErrorSummary(
      {
        code: 'UPSTREAM_502',
        error: 'Bad Gateway',
        message: `Upstream failed with Bearer ${secret} sk-supersecret1234567890 ${'z'.repeat(240)}`,
        traceId: 'trace-allow-1',
        requestId: 'req-body-1',
        secretField: 'MUST_NEVER_BE_EXTRACTED',
        stack: 'Error: raw stack should be ignored',
      },
      [secret],
    )
    expect(summary.serverCode).toBe('UPSTREAM_502')
    expect(summary.serverTraceId).toBe('trace-allow-1')
    expect(summary.serverBodyRequestId).toBe('req-body-1')
    expect(summary.serverMsg).toBeDefined()
    expect(Array.from(summary.serverMsg!).length).toBeLessThanOrEqual(MAX_SERVER_MSG_CHARS)
    expect(summary.serverMsg).not.toContain(secret)
    expect(summary.serverMsg).not.toContain('sk-supersecret1234567890')
    expect(JSON.stringify(summary)).not.toContain('MUST_NEVER_BE_EXTRACTED')
    expect(JSON.stringify(summary)).not.toContain('raw stack')

    // Non-JSON HTML error page is ignored cleanly.
    const htmlResp = new Response('<html><body>502 Bad Gateway secret_token=abc</body></html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    })
    expect(await readBoundedErrorSummary(htmlResp)).toEqual({})

    // Oversized stream (> 4 KiB) stops reading after 4 KiB and cancels the rest of the stream.
    let pulledChunks = 0
    let cancelled = false
    const chunk = Buffer.alloc(2048, 0x61)
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks++
        if (pulledChunks > 100) {
          controller.close()
          return
        }
        controller.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      },
    })
    const oversizedResp = new Response(hugeStream, { status: 500, headers: { 'content-type': 'application/json' } })
    expect(await readBoundedErrorSummary(oversizedResp, [], MAX_ERROR_BODY_BYTES)).toEqual({})
    expect(cancelled).toBe(true)
    expect(pulledChunks).toBeLessThanOrEqual(3)
  })
})

describe('ToolboxTpcoworkHub request ID tracing and diagnostics bundle correlation', () => {
  it('auto-sends X-Request-Id, prefers server X-Request-Id, records bounded redacted error summaries on 500/502/401, and never leaks to TpcoworkHubError', async () => {
    const { ctx, state, received, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => { throw new Error('unused') },
    })

    await service.acceptBrowserSession({ token: secret })
    const authHeaderReq = received.find(row => row.path === '/tpcoworkapi/convex/query')
    expect(authHeaderReq?.headers['x-request-id']).toMatch(REQ_ID_RE)
    expect(authHeaderReq?.headers['x-cowork-device-id']).toBe(service.diagnosticSnapshot().deviceId)

    // 1. HTTP 500 with server X-Request-Id, allowlisted error fields, secret, and non-allowlisted body field
    const apiKeySecret = 'sk-hub-internal-key-9876543210'
    state.override = (req, res) => {
      if (req.url === '/tpcoworkapi/feedback/issues') {
        res.writeHead(500, {
          'Content-Type': 'application/json',
          'X-Request-Id': 'srv-feedback-500-aaa',
          'X-Trace-Id': 'trace-feedback-500-aaa',
        })
        res.end(JSON.stringify({
          code: 'NEWAPI_GW_ERR',
          message: `Gateway crashed token=${secret} key=${apiKeySecret} ${'x'.repeat(220)}`,
          rawInternalDump: 'RAW_SENSITIVE_DUMP_500',
        }))
        return true
      }
      return false
    }

    const err500 = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'submitFeedback',
      args: { request: { type: 'issue', requestId: '30c3d4c1-127f-4403-b2a2-d34885f81ef6', content: 'err500', images: [] } },
    }).catch(e => e)

    expect(err500).toMatchObject({ code: 'tpcoworkhub/server-error' })
    const serialized500 = JSON.stringify({ message: err500?.message, details: err500?.details, cause: err500?.cause })
    expect(serialized500).not.toContain('NEWAPI_GW_ERR')
    expect(serialized500).not.toContain('RAW_SENSITIVE_DUMP_500')
    expect(serialized500).not.toContain(secret)
    expect(serialized500).not.toContain(apiKeySecret)

    const log500 = logs.find(entry => entry.event === 'feedback.http.failed' && entry.data?.httpStatus === 500)
    expect(log500).toBeDefined()
    expect(log500?.requestId).toBe('srv-feedback-500-aaa')
    expect(log500?.traceId).toBe('trace-feedback-500-aaa')
    expect(log500?.msg).toContain('method=POST')
    expect(log500?.msg).toContain('requestId=srv-feedback-500-aaa')
    expect(log500?.msg).toContain('serverCode=NEWAPI_GW_ERR')
    expect(log500?.msg).not.toContain(secret)
    expect(log500?.msg).not.toContain(apiKeySecret)
    expect(log500?.msg).not.toContain('RAW_SENSITIVE_DUMP_500')
    expect(log500?.data).toMatchObject({
      method: 'POST',
      route: '/tpcoworkapi/feedback/issues',
      httpStatus: 500,
      requestId: 'srv-feedback-500-aaa',
      traceId: 'trace-feedback-500-aaa',
      serverCode: 'NEWAPI_GW_ERR',
    })
    expect(typeof log500?.data?.clientRequestId).toBe('string')
    expect(Array.from(String(log500?.data?.serverMsg ?? '')).length).toBeLessThanOrEqual(MAX_SERVER_MSG_CHARS)

    // 2. HTTP 502 without server X-Request-Id -> falls back to client X-Request-Id
    let clientSent502ReqId: string | undefined
    state.override = (req, res) => {
      if (req.url === '/tpcoworkapi/feedback/issues') {
        clientSent502ReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Bad Gateway', message: 'Upstream proxy unreachable' }))
        return true
      }
      return false
    }

    const err502 = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'submitFeedback',
      args: { request: { type: 'issue', requestId: '41c3d4c1-127f-4403-b2a2-d34885f81ef7', content: 'err502', images: [] } },
    }).catch(e => e)
    expect(err502).toMatchObject({ code: 'tpcoworkhub/server-error' })
    expect(clientSent502ReqId).toMatch(REQ_ID_RE)
    const log502 = logs.find(entry => entry.event === 'feedback.http.failed' && entry.data?.httpStatus === 502)
    expect(log502?.requestId).toBe(clientSent502ReqId)
    expect(log502?.msg).toContain(`requestId=${clientSent502ReqId!}`)
    expect(log502?.data).toMatchObject({
      httpStatus: 502,
      requestId: clientSent502ReqId,
      serverCode: 'Bad Gateway',
      serverMsg: 'Upstream proxy unreachable',
    })

    // 3. HTTP 401 with server X-Request-Id + token echo -> redacted in log, clean TpcoworkHubError
    state.override = (req, res) => {
      if (req.url === '/tpcoworkapi/skills/store-1') {
        res.writeHead(401, { 'Content-Type': 'application/json', 'X-Request-Id': 'srv-401-revoked' })
        res.end(JSON.stringify({ code: 'TOKEN_REVOKED', message: `Session expired for Bearer ${secret}` }))
        return true
      }
      return false
    }

    const err401 = await service.detail({ id: 'store-1' }).catch(e => e)
    expect(err401).toBeInstanceOf(TpcoworkHubError)
    expect(err401).toMatchObject({ code: 'tpcoworkhub/session-expired' })
    expect(JSON.stringify({ message: err401?.message, details: err401?.details })).not.toContain('TOKEN_REVOKED')
    expect(JSON.stringify({ message: err401?.message, details: err401?.details })).not.toContain(secret)

    const log401 = logs.find(entry => entry.event === 'skillhub.http.failed' && entry.data?.httpStatus === 401)
    expect(log401?.requestId).toBe('srv-401-revoked')
    expect(log401?.msg).toContain('requestId=srv-401-revoked')
    expect(log401?.msg).toContain('serverCode=TOKEN_REVOKED')
    expect(log401?.msg).not.toContain(secret)
    expect(log401?.data).toMatchObject({
      httpStatus: 401,
      requestId: 'srv-401-revoked',
      serverCode: 'TOKEN_REVOKED',
    })
  })

  it('aggregates repeated 500s with distinct X-Request-Id values into one manifest.json topErrors bucket retaining the latest requestId, and includes deviceId in environment.json', async () => {
    const { ctx, state, received, service, home } = await hubFixture()
    const logDir = join(home, 'logs', 'host')
    await ctx.plugin(DiagnosticsHost, { logLevel: 'info', directory: logDir })

    await service.acceptBrowserSession({ token: secret })

    const serverReqIds = ['srv-cc-500-001', 'srv-cc-500-002', 'srv-cc-500-003']
    let attempt = 0
    state.override = (req, res) => {
      if (req.url === '/tpcoworkapi/feedback/issues') {
        const reqId = serverReqIds[attempt] ?? 'srv-cc-500-extra'
        attempt++
        res.writeHead(500, {
          'Content-Type': 'application/json',
          'X-Request-Id': reqId,
        })
        res.end(JSON.stringify({ code: 'NEWAPI_ERR', message: 'Upstream gateway returned 500' }))
        return true
      }
      return false
    }

    for (let i = 0; i < 3; i++) {
      await expect(ctx.typertGateway.invoke({
        peer: ownerPeer(ctx),
        namespace: 'toolboxTpcoworkHub',
        method: 'submitFeedback',
        args: {
          request: {
            type: 'issue',
            requestId: `30c3d4c1-127f-4403-b2a2-d34885f81e0${String(i)}`,
            content: `failure #${String(i)}`,
            images: [],
          },
        },
      })).rejects.toMatchObject({ code: 'tpcoworkhub/server-error' })
    }

    const diag = ctx.get('tpcoworkDiagnostics' as never) as { collectBundle(opts?: { windowHours?: number }): Promise<{ zipPath: string; dispose(): Promise<void> }> }
    const bundle = await diag.collectBundle({ windowHours: 24 })
    onTestFinished(async () => { await bundle.dispose() })

    const entries = readZipEntries(await readFile(bundle.zipPath))
    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as DiagnosticsManifest
    const envJson = JSON.parse(entries.get('environment.json')!.toString('utf8')) as {
      tpcowork?: Record<string, unknown>
      tpcoworkHub?: Record<string, unknown>
    }
    const hostLogText = entries.get('logs/host.jsonl')!.toString('utf8')

    // All 3 500s with 3 different X-Request-Ids collapse into ONE topErrors bucket with count=3 and the latest requestId!
    const httpBuckets = manifest.topErrors.filter(item => item.event === 'feedback.http.failed')
    expect(httpBuckets).toHaveLength(1)
    expect(httpBuckets[0]?.count).toBe(3)
    expect(httpBuckets[0]?.requestId).toBe('srv-cc-500-003')
    expect(httpBuckets[0]?.msg).toContain('requestId=srv-cc-500-003')

    // All 3 individual requestIds are preserved in logs/host.jsonl
    for (const id of serverReqIds) {
      expect(hostLogText).toContain(`"requestId":"${id}"`)
      expect(hostLogText).toContain(`requestId=${id}`)
    }

    // environment.json exposes deviceId matching the X-Cowork-Device-Id sent on HTTP requests
    const sentDeviceId = received.find(row => row.path === '/tpcoworkapi/feedback/issues')?.headers['x-cowork-device-id']
    expect(typeof sentDeviceId).toBe('string')
    expect(envJson.tpcowork?.deviceId).toBe(sentDeviceId)
    expect(envJson.tpcoworkHub?.deviceId).toBe(sentDeviceId)
  })

  it('forwards updater requestId and durationMs into top-level diagnostic logs and traces downloadZip fallback', async () => {
    const { ctx, state, received, service } = await hubFixture()
    const logs: DiagnosticLogInput[] = []
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: DiagnosticLogInput) => { logs.push(entry) },
      maskSecrets,
      redactValue: (val: unknown) => val,
      registerEnvironmentContributor: () => () => {},
      registerLogSource: () => () => {},
      collectBundle: async () => { throw new Error('unused') },
    })

    await service.acceptBrowserSession({ token: secret })

    state.override = (req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'X-Request-Id': 'srv-updater-bridge-500' })
        res.end(JSON.stringify({ code: 'UPD_500', message: 'Release check error' }))
        return true
      }
      if (req.url?.startsWith('/tpcoworkapi/convex/skill-version-download')) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'X-Request-Id': 'srv-zip-fallback-500' })
        res.end(JSON.stringify({ code: 'ZIP_ERR', message: 'Archive build failed' }))
        return true
      }
      return false
    }

    await service.checkForUpdates({ manual: true })
    const updLog = logs.find(entry => entry.module === 'update' && entry.event === 'update.check.http_failed')
    expect(updLog?.requestId).toBe('srv-updater-bridge-500')
    expect(typeof updLog?.durationMs).toBe('number')
    expect(updLog?.msg).toContain('requestId=srv-updater-bridge-500')

    const installResult = await service.install({
      requestId: 'zip-trace-1',
      source: { kind: 'tpcoworkhub', skillId: 'store-1' },
      scope: { kind: 'user' },
      conflict: 'reject',
    })
    expect(installResult.state).toBe('installed')
    const zipReq = received.find(row => row.path.startsWith('/tpcoworkapi/convex/skill-version-download'))
    expect(zipReq?.headers['x-request-id']).toMatch(REQ_ID_RE)
  })
})

describe('Skill Auth injector and relay X-Request-Id tracing', () => {
  it('auto-injects X-Request-Id on Hub targets, preserves caller X-Request-Id, and records requestId in relay logs', async () => {
    const autoHub = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/tpcoworkapi/convex/query',
      method: 'POST',
      token: 'hub-tok-1234',
      isHubTarget: true,
    })
    expect(autoHub.requestId).toMatch(REQ_ID_RE)
    expect(autoHub.headers.get('x-request-id')).toBe(autoHub.requestId)

    const callerHub = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/tpcoworkapi/convex/query',
      method: 'POST',
      headers: { 'X-Request-Id': 'caller-supplied-req-99' },
      token: 'hub-tok-1234',
      isHubTarget: true,
    })
    expect(callerHub.requestId).toBe('caller-supplied-req-99')
    expect(callerHub.headers.get('x-request-id')).toBe('caller-supplied-req-99')

    const seen: Array<{ url: string; reqId: string | string[] | undefined }> = []
    const upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      seen.push({ url: req.url ?? '', reqId: req.headers['x-request-id'] })
      res.writeHead(500, { 'content-type': 'application/json', 'x-request-id': 'srv-relay-500' })
      res.end(JSON.stringify({ error: 'boom' }))
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    onTestFinished(async () => {
      upstream.closeAllConnections()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    })
    const base = `http://127.0.0.1:${String((upstream.address() as { port: number }).port)}`

    const directExec = await executeAuthenticatedRequest({
      url: `${base}/tpcoworkapi/test`,
      method: 'GET',
      token: 'hub-tok-1234',
      isHubTarget: true,
      timeoutMs: 5000,
    })
    expect(seen[0]?.reqId).toMatch(REQ_ID_RE)
    expect(directExec.requestId).toBe('srv-relay-500')

    const relayLogs: Array<{ event: string; msg: string; data?: Record<string, unknown> }> = []
    const relay = await startRelay({
      apis: () => new Map([['hub', base]]),
      token: async () => 'hub-tok-1234',
      unauthorized: () => {},
      timeoutMs: 5000,
      maxBytes: 1024 * 1024,
      log: (_level, event, msg, data) => { relayLogs.push({ event, msg, ...(data ? { data } : {}) }) },
    })
    onTestFinished(async () => { await relay.close() })

    const res = await fetch(`${relay.url}/hub/tpcoworkapi/test`, {
      headers: { [RELAY_KEY_HEADER]: relay.key },
    })
    expect(res.status).toBe(500)
    expect(seen[1]?.reqId).toMatch(REQ_ID_RE)
    const errLog = relayLogs.find(item => item.event === 'skillhub.relay.upstream_error')
    expect(errLog?.msg).toContain('requestId=srv-relay-500')
    expect(errLog?.data?.requestId).toBe('srv-relay-500')
  })
})
