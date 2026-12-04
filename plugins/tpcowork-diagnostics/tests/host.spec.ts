import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { DiagnosticLogInput, DiagnosticsService } from '../src/contract.ts'
import * as Diagnostics from '../src/host.ts'
import { tapStderr } from '../src/host.ts'
import { emitDiagnosticLog, serializeDiagnosticError } from '../src/logger.ts'
import { maskSecrets, redactStructuredValue, truncateText, truncateUtf8Safe } from '../src/mask-secrets.ts'
import { redactSessionJsonl } from '../src/archive.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step() })
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), 'tpcowork-diagnostics-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}
const today = () => { const d = new Date(); return `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

it('writes Host fallback logs with secrets masked and never steals the host diagnostics service name', async () => {
  const directory = await temporary()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()

  // Must NOT call ctx.provide('diagnostics') when host service is absent (avoids startup race with DSH).
  expect(ctx.get('diagnostics' as never)).toBeUndefined()

  const logger = ctx.logger('toolbox')
  logger.info('request Authorization: Bearer abc.def.ghi')
  logger.info('configured api_key=sk-1234567890abcdefXYZ for the model')
  logger.warn('hub refused code=502 sessionId=sess_abc123 sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  logger.debug('below the threshold')

  const files = (await readdir(directory)).sort()
  expect(files).toEqual([`dsh-${today()}.error.log`, `dsh-${today()}.log`])
  const all = await readFile(join(directory, `dsh-${today()}.log`), 'utf8')
  expect(all).toMatch(/^--- TP Cowork Host pid \d+ /u)
  expect(all).toContain('[I] [toolbox] request Authorization: Bearer [REDACTED]')
  expect(all).toContain('[I] [toolbox] configured api_key=[REDACTED] for the model')
  expect(all).toContain('code=502 sessionId=sess_abc123 sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  expect(all).not.toContain('abc.def.ghi')
  expect(all).not.toContain('sk-1234567890')
  expect(all).not.toContain('below the threshold')
})

it('coexists when DSH ctx.diagnostics registers AFTER tpcowork-diagnostics, stopping fallback and attaching contributors', async () => {
  const directory = await temporary()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()

  const contributors = new Map<string, () => Record<string, unknown> | Promise<Record<string, unknown>>>()
  const logSources = new Map<string, unknown>()
  const hostDiag: DiagnosticsService = {
    log: vi.fn(),
    maskSecrets,
    registerEnvironmentContributor: vi.fn((id, fn) => { contributors.set(id, fn); return () => { contributors.delete(id) } }),
    registerLogSource: vi.fn((id, src) => { logSources.set(id, src); return () => { logSources.delete(id) } }),
    collectBundle: vi.fn(),
  }
  ctx.provide('toolboxTpcoworkHub' as never, { diagnosticSnapshot: () => ({ hubEnv: 'test', hubOrigin: 'http://hub.local', loggedIn: true }) })

  // Late registration must NOT throw "service diagnostics has been registered".
  expect(() => ctx.provide('diagnostics' as never, hostDiag)).not.toThrow()
  await vi.waitFor(() => {
    expect(hostDiag.registerEnvironmentContributor).toHaveBeenCalledWith('tpcowork', expect.any(Function))
    expect(hostDiag.registerLogSource).toHaveBeenCalledWith('dsh-pet', expect.objectContaining({ archiveDir: 'logs', process: 'host', maxFiles: 1 }))
  })

  // Fallback exporter was torn down once Host diagnostics mounted.
  const before = await readFile(join(directory, `dsh-${today()}.log`), 'utf8')
  ctx.logger('probe').info('after-host-diagnostics-mounted')
  const after = await readFile(join(directory, `dsh-${today()}.log`), 'utf8')
  expect(after).toBe(before)

  const snapshot = await contributors.get('tpcowork')!()
  expect(snapshot).toMatchObject({ hubEnv: 'test', hubOrigin: 'http://hub.local', loggedIn: true })
})

it('reuses host-provided ctx.diagnostics without creating local fallback log files', async () => {
  const directory = await temporary()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  const hostDiag: DiagnosticsService = {
    log: vi.fn(),
    maskSecrets,
    registerEnvironmentContributor: vi.fn(() => () => {}),
    registerLogSource: vi.fn(() => () => {}),
    collectBundle: vi.fn(),
  }
  ctx.provide('diagnostics' as never, hostDiag)
  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()
  expect(await readdir(directory)).toEqual([])
  expect(hostDiag.registerEnvironmentContributor).toHaveBeenCalledWith('tpcowork', expect.any(Function))
  expect(hostDiag.registerLogSource).toHaveBeenCalledWith('dsh-pet', expect.any(Object))
})

it('also writes the start-up records Cordis buffered before the plugin loaded, once each', async () => {
  const directory = await temporary()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.logger('loader').info('apply plugin llm-pi-ai')
  ctx.logger('loader').error('plugin x failed: password=hunter2')
  ctx.logger('loader').warn('not buffered by Cordis')
  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()
  ctx.logger('session').info('live record')
  const all = await readFile(join(directory, `dsh-${today()}.log`), 'utf8')
  const lines = all.trim().split('\n')
  expect(lines.slice(1).map(line => line.replace(/^\S+ \S+ /u, ''))).toEqual([
    '[I] [loader] apply plugin llm-pi-ai',
    '[E] [loader] plugin x failed: password=[REDACTED]',
    '[I] [session] live record',
  ])
})

it('copies stderr lines with per-window rate limiting and restores stderr on dispose', () => {
  const written: string[] = []
  const recorded: string[] = []
  const stream = { write(chunk: unknown) { written.push(String(chunk)); return true } } as unknown as NodeJS.WriteStream
  const original = stream.write
  let clock = 1000
  const restore = tapStderr(stream, line => recorded.push(line), { windowMs: 10_000, maxLines: 2, now: () => clock })
  stream.write('line-1\nline-2\nline-3\nline-4\n')
  expect(written).toEqual(['line-1\nline-2\nline-3\nline-4\n'])
  expect(recorded).toEqual(['line-1', 'line-2'])
  // Advance past 10s window: omitted count must be reported before the next line.
  clock += 10_000
  stream.write('line-5\n')
  expect(recorded).toEqual(['line-1', 'line-2', 'omitted 2 stderr lines', 'line-5'])
  stream.write('unterminated')
  restore()
  expect(recorded).toEqual(['line-1', 'line-2', 'omitted 2 stderr lines', 'line-5', 'unterminated'])
  expect(stream.write).toBe(original)
})

it('preserves error.message and error.stack for raw Errors and pre-serialized objects, and delegates masking to host diagnostics', () => {
  const cause = new Error('ECONNREFUSED 127.0.0.1:8080')
  const err = Object.assign(new Error('Upload failed with OPENAI_API_KEY=sk-secret1234567890123456'), { code: 'ECONNREFUSED', cause })
  const serialized = serializeDiagnosticError(err)
  expect(serialized?.name).toBe('Error')
  expect(serialized?.code).toBe('ECONNREFUSED')
  expect(serialized?.message).toContain('Upload failed')
  expect(serialized?.message).not.toContain('sk-secret1234567890123456')
  expect(serialized?.stack).toBeTruthy()

  // Passing an already-serialized error object must NOT collapse into "[object Object]".
  const reserialized = serializeDiagnosticError(serialized)
  expect(reserialized?.name).toBe('Error')
  expect(reserialized?.message).toBe(serialized?.message)
  expect(reserialized?.message).not.toBe('[object Object]')
  expect(reserialized?.stack).toBe(serialized?.stack)

  // emitDiagnosticLog delegates to ctx.get('diagnostics').maskSecrets and preserves error fields.
  const captured: DiagnosticLogInput[] = []
  const customMask = vi.fn((text: string) => text.replace('CUSTOM_SECRET', '[HOST_MASKED]'))
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.provide('diagnostics' as never, {
    log: (entry: DiagnosticLogInput) => { captured.push(entry) },
    maskSecrets: customMask,
  })
  emitDiagnosticLog(ctx, {
    level: 'error',
    module: 'feedback',
    event: 'feedback.test',
    msg: 'failed CUSTOM_SECRET',
    error: new Error('boom CUSTOM_SECRET'),
  })
  expect(customMask).toHaveBeenCalled()
  expect(captured).toHaveLength(1)
  expect(captured[0]?.msg).toBe('failed [HOST_MASKED]')
  const loggedErr = captured[0]?.error as { message?: string; stack?: string } | undefined
  expect(loggedErr?.message).toBe('boom [HOST_MASKED]')
  expect(loggedErr?.stack).toContain('Error: boom [HOST_MASKED]')
})

it('enforces v2 slim redaction rules: masks env-prefixed keys, provider tokens, SkillHub 2-part tokens, any-scheme URLs, and structured JSONL', () => {
  // Prefixed environment / CLI secret keys:
  expect(maskSecrets('DSH_TPCOWORK_API_KEY=relay-key-9876543210')).toBe('DSH_TPCOWORK_API_KEY=[REDACTED]')
  expect(maskSecrets('OPENAI_API_KEY=abcdef1234567890')).toBe('OPENAI_API_KEY=[REDACTED]')
  expect(maskSecrets('NEWAPI_MANAGEMENT_TOKEN: pat_secret_123456')).toBe('NEWAPI_MANAGEMENT_TOKEN: [REDACTED]')
  expect(maskSecrets('GITHUB_TOKEN=ghp_123456789012345678901234')).toBe('GITHUB_TOKEN=[REDACTED]')
  expect(maskSecrets('aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCY')).toBe('aws_secret_access_key = [REDACTED]')
  expect(maskSecrets('echo "password=hunter2"')).toBe('echo "password=[REDACTED]"')
  expect(maskSecrets('mysql --password="hunter2"')).toBe('mysql --password="[REDACTED]"')

  // Provider token prefixes & 2-segment SkillHub token:
  expect(maskSecrets('token ghp_123456789012345678901234')).toBe('token [REDACTED]')
  expect(maskSecrets('key AKIAIOSFODNN7EXAMPLE')).toBe('key [REDACTED]')
  expect(maskSecrets('slack xoxb-1234567890-abcdef123456')).toBe('slack [REDACTED]')
  expect(maskSecrets('google AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe')).toBe('google [REDACTED]')
  expect(maskSecrets('skillhub eyJ1c2VySWQiOiJ1MSIsInJvbGUiOiJhZG1pbiJ9.AbCdEfGhIjKlMnOpQrStUvWxYz012345')).toBe('skillhub [REDACTED]')
  expect(maskSecrets('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456789')).toBe('jwt [REDACTED]')
  expect(maskSecrets('key sk-proj1234567890abcdef')).toBe('key [REDACTED]')

  // Any-protocol URL userinfo & sensitive query parameters:
  expect(maskSecrets('postgres://user:pa55@db.internal:5432/app')).toBe('postgres://[REDACTED]@db.internal:5432/app')
  expect(maskSecrets('redis://:mysecret@cache:6379/0')).toBe('redis://[REDACTED]@cache:6379/0')
  expect(maskSecrets('GET http://user:pass@10.17.12.229:20255/desktop/authorize?state=abc&token=secret-value&api_key=k1'))
    .toBe('GET http://[REDACTED]@10.17.12.229:20255/desktop/authorize?state=abc&token=[REDACTED]&api_key=[REDACTED]')

  // Headers & PEM:
  expect(maskSecrets('Cookie: session=abc; other=1')).toBe('Cookie: [REDACTED]')
  expect(maskSecrets('Set-Cookie: sid=xyz; HttpOnly')).toBe('Set-Cookie: [REDACTED]')
  expect(maskSecrets('Proxy-Authorization: Basic dXNlcjpwYXNz')).toBe('Proxy-Authorization: Basic [REDACTED]')
  expect(maskSecrets('x-api-key: my-secret-api-key')).toBe('x-api-key: [REDACTED]')
  expect(maskSecrets('x-tpcowork-key: 3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c')).toBe('x-tpcowork-key: [REDACTED]')
  expect(maskSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456789')).toBe('Authorization: Bearer [REDACTED]')
  expect(maskSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----')).toBe('[REDACTED]')

  // Structured redaction preserves valid JSON on nested secrets and escaped quotes:
  const rawSession = [
    JSON.stringify({ type: 'tool/result', data: { output: '{"apiKey":"plain-secret-value","password":"hunter2"}' } }),
    JSON.stringify({ type: 'tool/result', data: { output: 'curl -H "Authorization: Bearer abcdefghijk" "https://x.com/a?token=sec123"' } }),
  ].join('\n')
  const redactedLines = redactSessionJsonl(rawSession).trim().split('\n')
  expect(redactedLines).toHaveLength(2)
  const parsed0 = JSON.parse(redactedLines[0]!) as { data: { output: string } }
  expect(parsed0.data.output).not.toContain('plain-secret-value')
  expect(parsed0.data.output).not.toContain('hunter2')
  const parsed1 = JSON.parse(redactedLines[1]!) as { data: { output: string } }
  expect(parsed1.data.output).not.toContain('abcdefghijk')
  expect(parsed1.data.output).not.toContain('sec123')
  expect(redactStructuredValue({ tokenCount: 5, keyConfigured: true, apiKey: 'secret-val' })).toEqual({
    tokenCount: 5,
    keyConfigured: true,
    apiKey: '[REDACTED]',
  })

  // Diagnostic fields MUST NOT be falsely redacted:
  const preserved = 'code=500 code: ENOENT "code": "TRANSPORT" errCode=tpcoworkhub/network osCode=ECONNRESET status=502 httpStatus=503 session=s1 sessionId=sess_123 session_id=sess_456 turnId=turn_7 requestId=req_8 traceId=0123456789abcdef0123456789abcdef runId=run_9 taskId=task_10 deviceId=dev_11 sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  expect(maskSecrets(preserved)).toBe(preserved)

  // UTF-16 / UTF-8 safe truncation never splits emoji surrogate pairs or CJK characters:
  const emoji = '中文🚀测试🚀完成'
  const truncatedChars = truncateText(emoji, 6)
  expect(truncatedChars.includes('\uFFFD')).toBe(false)
  expect(Buffer.from(truncatedChars, 'utf8').toString('utf8')).toBe(truncatedChars)
  const truncatedBytes = truncateUtf8Safe('你好世界🚀诊断日志内容过长需要安全截断', 24)
  expect(truncatedBytes.endsWith('...[truncated]')).toBe(true)
  expect(Buffer.byteLength(truncatedBytes, 'utf8')).toBeLessThanOrEqual(24)
  expect(Buffer.from(truncatedBytes, 'utf8').toString('utf8')).toBe(truncatedBytes)
})
