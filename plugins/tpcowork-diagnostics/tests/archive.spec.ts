import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { collectDiagnosticsBundle, createDiagnosticsArchive, createFeedbackLogArchive } from '../src/archive.ts'
import { createZip } from '../src/zip.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const step of cleanup.splice(0)) await step() })
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), 'tpcowork-diagnostics-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}
/** List and read an archive with the system's own unzip, so the writer is checked against an independent reader. */
const list = (zip: string) => execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim().split('\n').sort()
const read = (zip: string, name: string) => execFileSync('unzip', ['-p', zip, name], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })

it('bundles schemaVersion 2 manifest, environment, crashes, and redacted logs without dropping .error.log', async () => {
  const root = await temporary()
  const main = join(root, 'main')
  const host = join(root, 'host')
  await mkdir(main)
  await mkdir(host)
  const now = Date.now()
  const pad = (n: number) => String(n).padStart(2, '0')
  const d = new Date(now)
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.100`
  const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

  await writeFile(join(main, `dsh-${dateStr}.log`), `${stamp} [I] [desktop] Authorization: Bearer fixture-credential\n${stamp} [I] [desktop] Window opened code=200 sessionId=sess_abc\n`)
  await writeFile(join(main, 'crash-2026-11-03T01-02-03-004Z-host.log'), 'Crash report token=super-secret-value\n')
  // Create a >500 KiB main host log newer than .error.log to prove the old 480 KB shared-budget bug is fixed.
  const hugeInfo = Array.from({ length: 6000 }, (_, i) => `${stamp} [I] [toolbox] info line ${String(i)} ${'x'.repeat(80)}`).join('\n') + '\n'
  await writeFile(join(host, `dsh-${dateStr}.error.log`), `${stamp} [E] [mcp] critical-error-must-survive code=502 sessionId=sess_abc\n`)
  const slightlyOlder = new Date(now - 5_000)
  await utimes(join(host, `dsh-${dateStr}.error.log`), slightlyOlder, slightlyOlder)
  await writeFile(join(host, `dsh-${dateStr}.log`), hugeInfo)
  await writeFile(join(host, 'outside.txt'), 'Unrelated file\n')

  const archive = await createFeedbackLogArchive(main, host, { now })
  expect(archive).toBeTruthy()
  const zip = join(root, 'feedback.zip')
  await writeFile(zip, Buffer.from(archive!, 'base64'))
  const names = list(zip)
  expect(names).toEqual([
    'crashes/crash-2026-11-03T01-02-03-004Z-host.log',
    'environment.json',
    'logs/host.jsonl',
    'logs/main.jsonl',
    'manifest.json',
  ])
  const manifest = JSON.parse(read(zip, 'manifest.json'))
  expect(manifest.schemaVersion).toBe(2)
  expect(manifest.redactionVersion).toBe(2)
  expect(manifest.counts.crashes).toBe(1)
  expect(manifest.counts.error).toBe(1)
  expect(manifest.topErrors[0].msg).toContain('critical-error-must-survive code=502 sessionId=sess_abc')

  const mainJsonl = read(zip, 'logs/main.jsonl')
  expect(mainJsonl).toContain('Window opened code=200 sessionId=sess_abc')
  expect(mainJsonl).not.toContain('fixture-credential')
  const hostJsonl = read(zip, 'logs/host.jsonl')
  expect(hostJsonl).toContain('critical-error-must-survive code=502 sessionId=sess_abc')
  expect(read(zip, 'crashes/crash-2026-11-03T01-02-03-004Z-host.log')).not.toContain('super-secret-value')
})

it('enforces P0 > P1 > P2 tiered quotas, includes session + subagents while skipping binary media, and disposes temp files', async () => {
  const root = await temporary()
  const main = join(root, 'main')
  const host = join(root, 'host')
  const home = join(root, 'home')
  const sessionDir = join(home, 'sessions', 'proj-1', 'sess_target')
  const subDir = join(home, 'sessions', 'proj-1', 'sess_child_1')
  const mediaDir = join(sessionDir, 'attachments')
  await mkdir(main, { recursive: true })
  await mkdir(host, { recursive: true })
  await mkdir(mediaDir, { recursive: true })
  await mkdir(subDir, { recursive: true })

  const now = Date.now()
  const ts = new Date(now - 10_000).toISOString()
  // Build many random-ish info lines so compressed P2 exceeds a tiny test budget, while P0 errors and P1 session fit.
  const hostLines: string[] = [
    JSON.stringify({ ts, level: 'error', process: 'host', module: 'llm', event: 'llm.failed', msg: 'P0 error must never be dropped', sessionId: 'sess_target' }),
  ]
  for (let i = 0; i < 400; i++) {
    const noise = `${String(i * 7919)}_${String((i * 104729) % 999983)}_${Buffer.from(String(i * 1234567)).toString('base64')}`
    hostLines.push(JSON.stringify({ ts: new Date(now - (400 - i) * 1000).toISOString(), level: 'info', process: 'host', module: 'agent', msg: `info-${String(i)}-${noise}` }))
  }
  await writeFile(join(host, 'host-2026-12-04.jsonl'), hostLines.join('\n') + '\n')
  await writeFile(join(sessionDir, 'session.v4.jsonl'), [
    JSON.stringify({ id: 'sess_target', title: 'Test Session', cwd: '/work' }),
    JSON.stringify({ seq: 1, type: 'user/message', data: { text: 'hello apiKey="secret-123" code=500' } }),
  ].join('\n') + '\n')
  await writeFile(join(mediaDir, 'huge.png'), Buffer.alloc(4096, 0x89))
  await writeFile(join(subDir, 'session.v4.jsonl'), [
    JSON.stringify({ id: 'sess_child_1', origin: 'subagent', parentSession: 'sess_target' }),
    JSON.stringify({ seq: 1, type: 'assistant/message', data: { text: 'subagent reply' } }),
  ].join('\n') + '\n')

  const bundle = await collectDiagnosticsBundle({
    mainLogsDir: main,
    hostLogsDir: host,
    dshHomeDir: home,
    sessionId: 'sess_target',
    includeSession: true,
    maxCompressedBytes: 6000,
    now,
  })
  expect(bundle.sizeBytes).toBeLessThanOrEqual(6000)
  expect(existsSync(bundle.zipPath)).toBe(true)
  const names = list(bundle.zipPath)
  expect(names).toContain('manifest.json')
  expect(names).toContain('environment.json')
  expect(names).toContain('logs/host.jsonl')
  expect(names).toContain('session/session-meta.json')
  expect(names).toContain('session/session.v4.jsonl')
  expect(names).toContain('session/subagents/sess_child_1/session.v4.jsonl')
  expect(names.some(n => n.includes('huge.png'))).toBe(false)

  const hostOut = read(bundle.zipPath, 'logs/host.jsonl')
  expect(hostOut).toContain('P0 error must never be dropped')
  const sessionOut = read(bundle.zipPath, 'session/session.v4.jsonl')
  expect(sessionOut).toContain('code=500')
  expect(sessionOut).not.toContain('secret-123')
  expect(bundle.manifest.hasSession).toBe(true)
  expect(bundle.manifest.counts.error).toBe(1)
  expect(bundle.manifest.omitted.length).toBeGreaterThan(0)

  const pathBeforeDispose = bundle.zipPath
  await bundle.dispose()
  expect(existsSync(pathBeforeDispose)).toBe(false)
})

it('writes archives that standard unzip reads back intact, compressed and stored', async () => {
  const directory = await temporary()
  const text = Buffer.from('重复的日志行\n'.repeat(500))
  const random = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 97) % 251))
  const zip = join(directory, 'a.zip')
  await writeFile(zip, await createZip([{ name: 'logs/host.log', data: text }, { name: 'bin.dmp', data: random }, { name: 'empty.txt', data: Buffer.alloc(0) }]))
  execFileSync('unzip', ['-tq', zip])
  expect(list(zip)).toEqual(['bin.dmp', 'empty.txt', 'logs/host.log'])
  expect(read(zip, 'logs/host.log')).toBe(text.toString())
})

it('bundles crash reports, crash dumps and recent logs, and keeps only three local archives', async () => {
  const root = await temporary()
  const main = join(root, 'Logs'); const host = join(root, 'home/logs/host'); const dumps = join(root, 'Crashpad'); const out = join(root, 'userData/diagnostics')
  await mkdir(main, { recursive: true }); await mkdir(host, { recursive: true }); await mkdir(join(dumps, 'completed'), { recursive: true })
  const now = Date.now()
  const today = new Date(now).toISOString().slice(0, 10)
  await writeFile(join(main, `dsh-${today}.log`), 'main today\n')
  await writeFile(join(main, 'crash-2026-11-03T01-02-03-004Z-host.log'), 'host crashed\n')
  await writeFile(join(main, 'unrelated.txt'), 'not ours')
  await writeFile(join(host, `dsh-${today}.log`), 'host today\n')
  await writeFile(join(host, `dsh-${today}.error.log`), 'host warning\n')
  await writeFile(join(dumps, 'completed', 'abc.dmp'), 'dump')
  await writeFile(join(root, 'secret.txt'), 'outside')
  await symlink(join(root, 'secret.txt'), join(host, 'dsh-2026-11-01.log'))

  const options = { outDir: out, mainLogsDir: main, hostLogsDir: host, crashDumpsDir: dumps, appName: 'TP Cowork', appVersion: '1.2.3' }
  const zip = await createDiagnosticsArchive(options)
  expect(list(zip)).toEqual([
    'crash-dumps/completed/abc.dmp',
    'crashes/crash-2026-11-03T01-02-03-004Z-host.log',
    'environment.json',
    'logs/host.jsonl',
    'logs/main.jsonl',
    'manifest.json',
  ])
  const env = JSON.parse(read(zip, 'environment.json'))
  expect(env.app).toMatchObject({ name: 'TP Cowork', version: '1.2.3' })
  const manifest = JSON.parse(read(zip, 'manifest.json'))
  expect(manifest.schemaVersion).toBe(2)
  expect(manifest.counts.crashes).toBe(1)

  await createDiagnosticsArchive(options)
  await createDiagnosticsArchive(options)
  await createDiagnosticsArchive(options)
  expect((await readdir(out)).filter(name => name.endsWith('.zip'))).toHaveLength(3)
})

it('works when nothing has been logged yet, and refuses a linked log directory', async () => {
  const root = await temporary()
  const zip = await createDiagnosticsArchive({ outDir: join(root, 'out'), mainLogsDir: join(root, 'missing'), hostLogsDir: join(root, 'missing-too'), appName: 'TP Cowork', appVersion: '1' })
  expect(list(zip)).toEqual(['environment.json', 'manifest.json'])
  await mkdir(join(root, 'real'))
  await symlink(join(root, 'real'), join(root, 'linked'))
  await expect(createDiagnosticsArchive({ outDir: join(root, 'out'), mainLogsDir: join(root, 'linked'), appName: 'TP Cowork', appVersion: '1' }))
    .rejects.toThrow('refusing linked log directory')
})
