import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { DiagnosticsService } from '../src/contract.ts'
import * as Diagnostics from '../src/host.ts'
import { tapStderr } from '../src/host.ts'
import { maskSecrets, truncateText, truncateUtf8Safe } from '../src/mask-secrets.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step() })
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), 'tpcowork-diagnostics-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}
const today = () => { const d = new Date(); return `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

it('writes Host log records and fallback diagnostics JSONL with secrets masked when host diagnostics is absent', async () => {
  const directory = await temporary()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()
  const logger = ctx.logger('toolbox')
  logger.info('request Authorization: Bearer abc.def.ghi')
  logger.info('configured api_key=sk-1234567890abcdefXYZ for the model')
  logger.warn('hub refused code=502 sessionId=sess_abc123 sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  logger.debug('below the threshold')

  const diag = ctx.get('diagnostics' as never) as DiagnosticsService | undefined
  expect(diag).toBeDefined()
  diag!.log({ level: 'error', module: 'mcp', event: 'mcp.connect.failed', msg: 'failed with apiKey=sk-1234567890abcdef1234', sessionId: 'sess_abc123' })

  const files = (await readdir(directory)).sort()
  expect(files).toEqual([`dsh-${today()}.error.log`, `dsh-${today()}.log`, `host-${today()}.jsonl`])
  const all = await readFile(join(directory, `dsh-${today()}.log`), 'utf8')
  expect(all).toMatch(/^--- TP Cowork Host pid \d+ /u)
  expect(all).toContain('[I] [toolbox] request Authorization: Bearer ****')
  expect(all).toContain('[I] [toolbox] configured api_key=**** for the model')
  expect(all).toContain('code=502 sessionId=sess_abc123 sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  expect(all).not.toContain('abc.def.ghi')
  expect(all).not.toContain('sk-1234567890')
  expect(all).not.toContain('below the threshold')

  const jsonl = await readFile(join(directory, `host-${today()}.jsonl`), 'utf8')
  const record = JSON.parse(jsonl.trim())
  expect(record).toMatchObject({ level: 'error', process: 'host', module: 'mcp', event: 'mcp.connect.failed', sessionId: 'sess_abc123' })
  expect(record.msg).not.toContain('sk-1234567890')

  const bundle = await diag!.collectBundle({ windowHours: 24 })
  try {
    const names = execFileSync('unzip', ['-Z1', bundle.zipPath], { encoding: 'utf8' }).trim().split('\n').sort()
    expect(names).toContain('manifest.json')
    expect(names).toContain('environment.json')
    expect(names).toContain('logs/host.jsonl')
  } finally {
    await bundle.dispose()
  }
})

it('reuses host-provided ctx.diagnostics without mounting a duplicate FileExporter', async () => {
  const directory = await temporary()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  const contributors = new Map<string, () => Record<string, unknown> | Promise<Record<string, unknown>>>()
  const hostDiag: DiagnosticsService = {
    log: vi.fn(),
    maskSecrets,
    registerEnvironmentContributor: vi.fn((id, fn) => { contributors.set(id, fn); return () => { contributors.delete(id) } }),
    registerLogSource: vi.fn(() => () => {}),
    collectBundle: vi.fn(),
  }
  ctx.provide('diagnostics' as never, hostDiag)
  ctx.provide('toolboxTpcoworkHub' as never, { diagnosticSnapshot: () => ({ hubEnv: 'test', hubOrigin: 'http://hub.local', loggedIn: true }) })
  await ctx.plugin(Diagnostics, { logLevel: 'info', directory }).await()

  // Because host already owns diagnostics, tpcowork-diagnostics must not create duplicate local log files.
  expect(await readdir(directory)).toEqual([])
  expect(hostDiag.registerEnvironmentContributor).toHaveBeenCalledWith('tpcowork', expect.any(Function))
  const snapshot = await contributors.get('tpcowork')!()
  expect(snapshot).toMatchObject({ hubEnv: 'test', hubOrigin: 'http://hub.local', loggedIn: true })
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
    '[E] [loader] plugin x failed: password=****',
    '[I] [session] live record',
  ])
})

it('copies whole stderr lines into the log and restores stderr on dispose', () => {
  const written: string[] = []
  const recorded: string[] = []
  const stream = { write(chunk: unknown) { written.push(String(chunk)); return true } } as unknown as NodeJS.WriteStream
  const original = stream.write
  const restore = tapStderr(stream, line => recorded.push(line))
  stream.write('plugin failed: ')
  stream.write(Buffer.from('boom\nsecond '))
  stream.write('line\n\n')
  expect(written).toEqual(['plugin failed: ', 'boom\nsecond ', 'line\n\n'])
  expect(recorded).toEqual(['plugin failed: boom', 'second line'])
  stream.write('unterminated')
  restore()
  expect(recorded).toEqual(['plugin failed: boom', 'second line', 'unterminated'])
  expect(stream.write).toBe(original)
})

it('enforces redactionVersion 2: masks all secrets while preserving codes, IDs, traceIds and SHA-256 hashes', () => {
  // Secrets MUST be redacted:
  expect(maskSecrets('GET http://user:pass@10.17.12.229:20255/desktop/authorize?state=abc&token=secret-value&api_key=k1'))
    .toBe('GET http://****:****@10.17.12.229:20255/desktop/authorize?state=abc&token=****&api_key=****')
  expect(maskSecrets('{"token":"hub-session-token","apiKey":"sk-1234567890abcdef","user":"zhangsan"}'))
    .toBe('{"token":"****","apiKey":"****","user":"zhangsan"}')
  expect(maskSecrets('Cookie: session=abc; other=1')).toBe('Cookie: ****')
  expect(maskSecrets('Set-Cookie: sid=xyz; HttpOnly')).toBe('Set-Cookie: ****')
  expect(maskSecrets('Proxy-Authorization: Basic dXNlcjpwYXNz')).toBe('Proxy-Authorization: ****')
  expect(maskSecrets('x-api-key: my-secret-api-key')).toBe('x-api-key: ****')
  expect(maskSecrets('x-tpcowork-key: 3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c')).toBe('x-tpcowork-key: ****')
  expect(maskSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456789')).toBe('Authorization: Bearer ****')
  expect(maskSecrets('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456789')).toBe('jwt eyJ****')
  expect(maskSecrets('key sk-proj1234567890abcdef')).toBe('key sk-****')
  expect(maskSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----')).toBe('****')
  expect(maskSecrets('managementToken=pat_secret_123 refreshToken="ref_secret" clientSecret=cs_999')).toBe('managementToken=**** refreshToken="****" clientSecret=****')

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
