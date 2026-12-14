import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { DiagnosticLogInput, DiagnosticLogRecord } from '../src/contract.ts'
import { CORDIS_LOGGER_LEVEL, FileExporter } from '../src/file-exporter.ts'
import * as Diagnostics from '../src/host.ts'
import { tapStderr } from '../src/host.ts'
import { emitDiagnosticLog, serializeDiagnosticError } from '../src/logger.ts'
import { maskSecrets, redactStructuredValue, truncateText, truncateUtf8Safe } from '../src/mask-secrets.ts'
import { redactSessionJsonl } from '../src/archive.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); vi.unstubAllEnvs() })
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), 'tpcowork-diagnostics-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}
const today = () => { const d = new Date(); return `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

function parseJsonl(text: string): DiagnosticLogRecord[] {
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as DiagnosticLogRecord)
}

it('provides self-contained tpcoworkDiagnostics, writes 0o600 host-*.jsonl with WARN(2) FileExporter, and never touches ctx.diagnostics', async () => {
  const home = await temporary()
  const directory = join(home, 'logs', 'host')
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()

  // Plan A: provides tpcoworkDiagnostics and never collides with ctx.diagnostics.
  expect(ctx.get('diagnostics' as never)).toBeUndefined()
  const diag = ctx.get('tpcoworkDiagnostics')
  expect(diag).toBeDefined()
  expect(typeof diag.log).toBe('function')
  expect(typeof diag.maskSecrets).toBe('function')
  expect(typeof diag.redactValue).toBe('function')
  expect(typeof diag.registerEnvironmentContributor).toBe('function')
  expect(typeof diag.registerLogSource).toBe('function')
  expect(typeof diag.collectBundle).toBe('function')

  // Verify FileExporter explicitly sets Cordis levels.default = LoggerLevel.WARN (2) for default info threshold.
  const probeExporter = new FileExporter(() => {}, 'info')
  expect(probeExporter.levels.default).toBe(CORDIS_LOGGER_LEVEL.WARN)
  expect(probeExporter.levels.default).toBe(2)

  // Captures ERROR(0), INFO(1), and WARN(2) from DSH core modules (llm, mcp, tools) and plugins, dropping DEBUG(3).
  ctx.logger('llm').warn('provider timeout with Authorization: Bearer abc.def.ghi')
  ctx.logger('mcp').error('tool connect failed api_key=sk-1234567890abcdefXYZ', new Error('ECONNREFUSED'))
  ctx.logger('tools').info('tool completed code=502 sessionId=sess_abc123 sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  ctx.logger('toolbox').debug('below the threshold')

  const files = (await readdir(directory)).sort()
  const expectedFile = `host-${today()}.jsonl`
  expect(files).toEqual([expectedFile])
  const fullPath = join(directory, expectedFile)
  if (process.platform !== 'win32') {
    expect((await stat(fullPath)).mode & 0o777).toBe(0o600)
  }

  const records = parseJsonl(await readFile(fullPath, 'utf8'))
  expect(records.some(r => r.event === 'host.started' && r.level === 'info')).toBe(true)
  const llmWarn = records.find(r => r.module === 'llm' && r.level === 'warn')
  expect(llmWarn?.msg).toContain('Authorization: Bearer [REDACTED]')
  expect(llmWarn?.msg).not.toContain('abc.def.ghi')
  const mcpErr = records.find(r => r.module === 'mcp' && r.level === 'error')
  expect(mcpErr?.msg).toContain('api_key=[REDACTED]')
  expect(mcpErr?.msg).not.toContain('sk-1234567890')
  expect(mcpErr?.error?.message).toBe('ECONNREFUSED')
  const toolInfo = records.find(r => r.module === 'tools' && r.level === 'info')
  expect(toolInfo?.msg).toContain('code=502 sessionId=sess_abc123 sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  expect(records.some(r => r.msg.includes('below the threshold'))).toBe(false)

  // redactValue masks structured secrets recursively.
  expect(diag.redactValue({ apiKey: 'secret-val', code: 500, nested: { token: 'sk-1234567890abcdef' } })).toEqual({
    apiKey: '[REDACTED]',
    code: 500,
    nested: { token: '[REDACTED]' },
  })
  // SMTP AUTH PLAIN / AUTH LOGIN base64 payloads are redacted while keeping mechanism name.
  expect(maskSecrets('SMTP failed after AUTH PLAIN AGFsaWNlAHNlY3JldA==')).toBe('SMTP failed after AUTH PLAIN [REDACTED]')
  expect(maskSecrets('SMTP failed after AUTH LOGIN dXNlcg==')).toBe('SMTP failed after AUTH LOGIN [REDACTED]')
})

it('replays Cordis startup buffer once each and subscribes directly to agent/error without throwing', async () => {
  const home = await temporary()
  const directory = join(home, 'logs', 'host')
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())

  ctx.logger('loader').info('apply plugin llm-pi-ai')
  ctx.logger('loader').error('plugin x failed: password=hunter2')
  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()
  ctx.logger('session').info('live record')

  // Emit agent/error directly on Cordis bus.
  ctx.emit('agent/error' as never, {
    agent: { id: 'sess_err_99', session: { id: 'sess_err_99' } },
    turn: 3,
    step: 1,
    error: Object.assign(new Error('Upstream failed OPENAI_API_KEY=sk-secret12345678901234'), { code: 'LLM_FAIL' }),
  } as never)

  const records = parseJsonl(await readFile(join(directory, `host-${today()}.jsonl`), 'utf8'))
  const loaderLines = records.filter(r => r.module === 'loader')
  expect(loaderLines).toHaveLength(2)
  expect(loaderLines[0]?.msg).toBe('apply plugin llm-pi-ai')
  expect(loaderLines[1]?.msg).toBe('plugin x failed: password=[REDACTED]')
  expect(records.filter(r => r.module === 'session' && r.msg === 'live record')).toHaveLength(1)

  const agentErr = records.find(r => r.module === 'agent' && r.level === 'error' && r.event === 'agent.error')
  expect(agentErr).toBeDefined()
  expect(agentErr?.sessionId).toBe('sess_err_99')
  expect(agentErr?.turnId).toBe('3')
  expect(agentErr?.data).toMatchObject({ turn: 3, step: 1 })
  expect(agentErr?.error?.code).toBe('LLM_FAIL')
  expect(agentErr?.error?.message).not.toContain('sk-secret12345678901234')
})

it('collects tpcowork environment contributor and dsh-pet log source through tpcoworkDiagnostics.collectBundle', async () => {
  const home = await temporary()
  const directory = join(home, 'logs', 'host')
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())

  ctx.provide('toolboxTpcoworkHub' as never, { diagnosticSnapshot: () => ({ hubEnv: 'test', hubOrigin: 'http://hub.local', loggedIn: true }) })
  ctx.provide('tpcoworkGateway' as never, { diagnosticSnapshot: () => ({ activeModel: 'deepseek-chat', fallbackActive: false }) })
  const petDir = join(home, 'dsh-pet')
  await import('node:fs/promises').then(fs => fs.mkdir(petDir, { recursive: true }))
  await writeFile(join(petDir, 'logs.txt'), 'pet started ok\n')

  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()
  const diag = ctx.get('tpcoworkDiagnostics')
  const disposeExtra = diag.registerEnvironmentContributor('custom', () => ({ flag: 'yes', secretToken: 'should-mask' }))
  diag.log({ level: 'warn', module: 'skillhub', event: 'hub.retry', msg: 'Retrying hub request' })

  const bundle = await diag.collectBundle({ windowHours: 24, includeSession: false })
  try {
    expect(bundle.manifest.schemaVersion).toBe(2)
    expect(bundle.manifest.environment.hubEnv).toBe('test')
    expect(bundle.manifest.environment.model).toBe('deepseek-chat')
    expect(bundle.manifest.modules).toContain('skillhub')
    expect(bundle.manifest.modules).toContain('dsh-pet')
  } finally {
    disposeExtra()
    await bundle.dispose()
  }
})

it('copies stderr lines as info with per-window rate limiting and restores stderr on dispose', () => {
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

it('preserves error.message and error.stack for raw Errors and pre-serialized objects, and routes emitDiagnosticLog to tpcoworkDiagnostics', () => {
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

  // emitDiagnosticLog delegates to ctx.get('tpcoworkDiagnostics').maskSecrets and preserves error fields.
  const captured: DiagnosticLogInput[] = []
  const customMask = vi.fn((text: string) => text.replace('CUSTOM_SECRET', '[PLUGIN_MASKED]'))
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.provide('tpcoworkDiagnostics', {
    log: (entry: DiagnosticLogInput) => { captured.push(entry) },
    maskSecrets: customMask,
    redactValue: v => v,
    registerEnvironmentContributor: () => () => {},
    registerLogSource: () => () => {},
    collectBundle: vi.fn(),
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
  expect(captured[0]?.msg).toBe('failed [PLUGIN_MASKED]')
  const loggedErr = captured[0]?.error as { message?: string; stack?: string } | undefined
  expect(loggedErr?.message).toBe('boom [PLUGIN_MASKED]')
  expect(loggedErr?.stack).toContain('Error: boom [PLUGIN_MASKED]')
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
  expect(maskSecrets('x-tpcowork-lease-key: 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d')).toBe('x-tpcowork-lease-key: [REDACTED]')
  expect(maskSecrets('relay_key=abcdef1234567890 lease_key=0123456789abcdef')).toBe('relay_key=[REDACTED] lease_key=[REDACTED]')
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
