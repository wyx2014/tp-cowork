import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { collectDiagnosticsBundle, createDiagnosticsArchive, MAX_DIAGNOSTIC_BUNDLE_BYTES, normalizeTopErrorMessage } from '../src/archive.ts'
import { writeDesktopRuntimeInfo } from '../src/runtime-info.ts'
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

it('bundles schemaVersion 2 slim manifest with inline environment, crashes, desktop-runtime.json handoff, and count DESC topErrors', async () => {
  const root = await temporary()
  const home = join(root, 'home')
  const main = join(root, 'main')
  const host = join(home, 'logs', 'host')
  await mkdir(main, { recursive: true })
  await mkdir(host, { recursive: true })
  const now = Date.now()
  const pad = (n: number) => String(n).padStart(2, '0')
  const d = new Date(now)
  const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

  writeDesktopRuntimeInfo({
    logsDir: main,
    appName: 'TP Cowork',
    appVersion: '0.1.0-rc.75',
    electron: '43.0.0',
    chrome: '134.0.0',
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    osRelease: '24.3.0',
    locale: 'zh-CN',
    pid: process.pid,
    updatedAt: new Date(now).toISOString(),
  }, join(home, 'logs', 'desktop-runtime.json'))

  await writeFile(join(main, `main-${dateStr}.jsonl`), [
    JSON.stringify({ ts: new Date(now - 3000).toISOString(), level: 'info', process: 'main', module: 'desktop', msg: 'Authorization: Bearer fixture-credential' }),
    JSON.stringify({ ts: new Date(now - 2000).toISOString(), level: 'info', process: 'main', module: 'desktop', msg: 'Window opened code=200 sessionId=sess_abc' }),
  ].join('\n') + '\n')
  await writeFile(join(main, `renderer-${dateStr}.jsonl`), [
    JSON.stringify({ ts: new Date(now - 2500).toISOString(), level: 'warn', process: 'renderer', module: 'ui', event: 'ui.warn', msg: 'frequent-warning' }),
    JSON.stringify({ ts: new Date(now - 2400).toISOString(), level: 'warn', process: 'renderer', module: 'ui', event: 'ui.warn', msg: 'frequent-warning' }),
    JSON.stringify({ ts: new Date(now - 2300).toISOString(), level: 'warn', process: 'renderer', module: 'ui', event: 'ui.warn', msg: 'frequent-warning' }),
  ].join('\n') + '\n')
  await writeFile(join(main, 'crash-2026-11-03T01-02-03-004Z-host.log'), 'Crash report DSH_TPCOWORK_API_KEY=super-secret-value\n')
  await writeFile(join(host, `host-${dateStr}.jsonl`), `${JSON.stringify({ ts: new Date(now - 1000).toISOString(), level: 'error', process: 'host', module: 'mcp', event: 'mcp.failed', msg: 'critical-error-must-survive code=502 sessionId=sess_abc' })}\n`)
  await writeFile(join(host, 'outside.txt'), 'Unrelated file\n')

  const bundle = await collectDiagnosticsBundle({
    dshHomeDir: home,
    environmentContributors: new Map([['tpcowork', { hubEnv: 'test', model: { activeModel: 'deepseek-chat', fallbackActive: false } }]]),
    now,
  })
  try {
    expect(bundle.manifest.maxBytes).toBe(MAX_DIAGNOSTIC_BUNDLE_BYTES)
    expect(bundle.manifest.schemaVersion).toBe(2)
    expect(bundle.manifest.redactionVersion).toBe(2)
    expect('profile' in bundle.manifest).toBe(false)
    expect(bundle.manifest.truncated).toBe(false)
    expect(bundle.manifest.omittedLines).toBe(0)
    expect(bundle.manifest.omittedTimeRange).toBeNull()
    expect(bundle.manifest.environment).toMatchObject({
      appVersion: '0.1.0-rc.75',
      platform: process.platform,
      arch: process.arch,
      hubEnv: 'test',
      model: 'deepseek-chat',
      fallbackActive: false,
    })
    expect(bundle.manifest.counts.crashes).toBe(1)
    expect(bundle.manifest.counts.error).toBe(1)
    expect(bundle.manifest.counts.warn).toBe(3)
    // topErrors sorted by count DESC, ts DESC.
    expect(bundle.manifest.topErrors[0]).toMatchObject({ msg: 'frequent-warning', count: 3, level: 'warn' })
    expect(bundle.manifest.topErrors[1]).toMatchObject({ msg: 'critical-error-must-survive code=502 sessionId=sess_abc', count: 1, level: 'error' })

    expect(list(bundle.zipPath)).toEqual([
      'crashes/crash-2026-11-03T01-02-03-004Z-host.log',
      'environment.json',
      'logs/host.jsonl',
      'logs/main.jsonl',
      'logs/renderer.jsonl',
      'manifest.json',
    ])
    const envJson = JSON.parse(read(bundle.zipPath, 'environment.json'))
    expect(envJson.runtime).toMatchObject({ electron: '43.0.0', chrome: '134.0.0', locale: 'zh-CN' })
    const mainJsonl = read(bundle.zipPath, 'logs/main.jsonl')
    expect(mainJsonl).toContain('Window opened code=200 sessionId=sess_abc')
    expect(mainJsonl).not.toContain('fixture-credential')
    expect(read(bundle.zipPath, 'crashes/crash-2026-11-03T01-02-03-004Z-host.log')).not.toContain('super-secret-value')
  } finally {
    await bundle.dispose()
  }
})

it('prefers ctx.get(sessionPersistence) with subagents lineage and structurally redacts every event', async () => {
  const root = await temporary()
  const flush = vi.fn(async () => {})
  const sessions = { get: vi.fn((id: string) => (id === 'sess_root' ? { id } : undefined)), flush }
  const persistence = {
    open: vi.fn(async (id: string) => ({
      header: { id, version: 4, createdAt: 1700000000000, cwd: '/Users/dev/work' },
      read: async () => ({
        events: id === 'sess_root'
          ? [{ seq: 1, type: 'user/message', data: { text: 'call with OPENAI_API_KEY=sk-secret12345678901234', apiKey: 'raw-key' } }]
          : [{ seq: 1, type: 'assistant/message', data: { text: 'subagent token=eyJ1c2VySWQiOiJ1MSIsInJvbGUiOiJhZG1pbiJ9.AbCdEfGhIjKlMnOpQrStUvWxYz012345' } }],
      }),
      close: async () => {},
    })),
  }
  const sessionQuery = {
    traceSession: vi.fn(async () => ({
      descendants: [{ session: { header: { id: 'sess_sub_1' } }, descendants: [] }],
    })),
  }
  const ctx = {
    get: (name: string) => (name === 'sessionPersistence' ? persistence : name === 'sessions' ? sessions : name === 'sessionQuery' ? sessionQuery : undefined),
  }

  const bundle = await collectDiagnosticsBundle({
    ctx,
    dshHomeDir: join(root, 'home'),
    mainLogsDir: join(root, 'missing-main'),
    hostLogsDir: join(root, 'missing-host'),
    sessionId: 'sess_root',
    includeSession: true,
  })
  try {
    expect(flush).toHaveBeenCalledTimes(1)
    expect(bundle.manifest.hasSession).toBe(true)
    expect(bundle.manifest.sessionId).toBe('sess_root')
    const names = list(bundle.zipPath)
    expect(names).toEqual([
      'environment.json',
      'manifest.json',
      'session/session-meta.json',
      'session/session.v4.jsonl',
      'session/subagents/sess_sub_1/session.v4.jsonl',
    ])
    const meta = JSON.parse(read(bundle.zipPath, 'session/session-meta.json'))
    expect(meta).toMatchObject({ sessionId: 'sess_root', subagentCount: 1, binaryMediaExcluded: true })

    const rootLines = read(bundle.zipPath, 'session/session.v4.jsonl').trim().split('\n')
    expect(rootLines).toHaveLength(2)
    for (const line of rootLines) expect(() => JSON.parse(line)).not.toThrow()
    expect(rootLines[1]).not.toContain('sk-secret12345678901234')
    expect(rootLines[1]).not.toContain('raw-key')

    const subLines = read(bundle.zipPath, 'session/subagents/sess_sub_1/session.v4.jsonl').trim().split('\n')
    expect(subLines).toHaveLength(2)
    for (const line of subLines) expect(() => JSON.parse(line)).not.toThrow()
    expect(subLines[1]).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz012345')
  } finally {
    await bundle.dispose()
  }
})

it('trims oldest logs chronologically (including error/warn) in a single cap, records omittedTimeRange, and reads only target sessionId on disk fallback', async () => {
  const root = await temporary()
  const main = join(root, 'main')
  const host = join(root, 'host')
  const home = join(root, 'home')
  const sessionDir = join(home, 'sessions', 'proj-1', 'sess_target')
  const subagentDir = join(sessionDir, 'subagents', 'sub_a')
  const otherSessionDir = join(home, 'sessions', 'proj-1', 'sess_unrelated')
  const mediaDir = join(sessionDir, 'attachments')
  await mkdir(main, { recursive: true })
  await mkdir(host, { recursive: true })
  await mkdir(mediaDir, { recursive: true })
  await mkdir(subagentDir, { recursive: true })
  await mkdir(otherSessionDir, { recursive: true })

  const now = Date.now()
  // Write 300 high-entropy error/info lines so even error/warn lines must be trimmed oldest-first to fit 6000 B.
  const hostLines: string[] = []
  for (let i = 0; i < 300; i++) {
    const noise = `${String(i * 7919)}_${String((i * 104729) % 999983)}_${Buffer.from(String(i * 1234567)).toString('base64')}`
    hostLines.push(JSON.stringify({
      ts: new Date(now - (300 - i) * 1000).toISOString(),
      level: i % 2 === 0 ? 'error' : 'info',
      process: 'host',
      module: 'agent',
      msg: `line-${String(i)}-${noise}`,
    }))
  }
  await writeFile(join(host, 'host-2026-12-04.jsonl'), hostLines.join('\n') + '\n')
  await writeFile(join(sessionDir, 'session.v4.jsonl'), [
    JSON.stringify({ id: 'sess_target', title: 'Test Session', cwd: '/work' }),
    JSON.stringify({ seq: 1, type: 'user/message', data: { text: 'hello {"apiKey":"secret-123"} curl -H "Authorization: Bearer tok123456789" code=500' } }),
  ].join('\n') + '\n')
  await writeFile(join(subagentDir, 'session.v4.jsonl'), [
    JSON.stringify({ id: 'sub_a' }),
    JSON.stringify({ seq: 1, type: 'assistant/message', data: { text: 'child output password=hunter2' } }),
  ].join('\n') + '\n')
  await writeFile(join(mediaDir, 'huge.png'), Buffer.alloc(4096, 0x89))
  // Corrupt unrelated session zstd file must NEVER be read or decompressed when targeting sess_target.
  await writeFile(join(otherSessionDir, 'session.v4.jsonl.zstd'), Buffer.from('not-valid-zstd-payload'))

  const bundle = await collectDiagnosticsBundle({
    mainLogsDir: main,
    hostLogsDir: host,
    dshHomeDir: home,
    sessionId: 'sess_target',
    includeSession: true,
    maxCompressedBytes: 6000,
    now,
  })
  try {
    expect(bundle.sizeBytes).toBeLessThanOrEqual(6000)
    expect(existsSync(bundle.zipPath)).toBe(true)
    const names = list(bundle.zipPath)
    expect(names).toContain('manifest.json')
    expect(names).toContain('environment.json')
    expect(names).toContain('logs/host.jsonl')
    expect(names).toContain('session/session-meta.json')
    expect(names).toContain('session/session.v4.jsonl')
    expect(names).toContain('session/subagents/sub_a/session.v4.jsonl')
    expect(names.some(n => n.includes('huge.png'))).toBe(false)
    expect(names.some(n => n.includes('sess_unrelated'))).toBe(false)

    // Newest log line survives; oldest log line trimmed with accurate manifest truncation metadata.
    const hostOut = read(bundle.zipPath, 'logs/host.jsonl')
    expect(hostOut).toContain('line-299-')
    expect(hostOut).not.toContain('line-0-')
    expect(bundle.manifest.truncated).toBe(true)
    expect(bundle.manifest.omittedLines).toBeGreaterThan(0)
    expect(bundle.manifest.omittedTimeRange).not.toBeNull()
    expect(Date.parse(bundle.manifest.omittedTimeRange!.from)).toBeLessThanOrEqual(Date.parse(bundle.manifest.omittedTimeRange!.to))

    // Every exported session JSONL line must be valid JSON with secrets structurally redacted.
    const sessionLines = read(bundle.zipPath, 'session/session.v4.jsonl').trim().split('\n')
    expect(sessionLines).toHaveLength(2)
    for (const line of sessionLines) expect(() => JSON.parse(line)).not.toThrow()
    expect(sessionLines[1]).toContain('code=500')
    expect(sessionLines[1]).not.toContain('secret-123')
    expect(sessionLines[1]).not.toContain('tok123456789')
    expect(read(bundle.zipPath, 'session/subagents/sub_a/session.v4.jsonl')).not.toContain('hunter2')
  } finally {
    const pathBeforeDispose = bundle.zipPath
    await bundle.dispose()
    expect(existsSync(pathBeforeDispose)).toBe(false)
  }
})

it('clamps maxCompressedBytes to the 10 MiB hard ceiling', async () => {
  const root = await temporary()
  const bundle = await collectDiagnosticsBundle({
    mainLogsDir: join(root, 'missing-main'),
    hostLogsDir: join(root, 'missing-host'),
    maxCompressedBytes: 50 * 1024 * 1024,
  })
  try {
    expect(bundle.manifest.maxBytes).toBe(MAX_DIAGNOSTIC_BUNDLE_BYTES)
  } finally {
    await bundle.dispose()
  }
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
  const slightlyOlder = new Date(now - 5_000)
  await utimes(join(host, `dsh-${today}.error.log`), slightlyOlder, slightlyOlder)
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
  expect(manifest.maxBytes).toBe(MAX_DIAGNOSTIC_BUNDLE_BYTES)
  expect(manifest.counts.crashes).toBe(1)

  await createDiagnosticsArchive(options)
  await createDiagnosticsArchive(options)
  await createDiagnosticsArchive(options)
  expect((await readdir(out)).filter(name => name.endsWith('.zip'))).toHaveLength(3)
})

it('filters plain-text logs by inline 24h timestamps, preserves real log levels, and drops stale legacy startup headers', async () => {
  const root = await temporary()
  const main = join(root, 'main')
  const host = join(root, 'host')
  const petDir = join(root, 'dsh-pet')
  await mkdir(main, { recursive: true })
  await mkdir(host, { recursive: true })
  await mkdir(petDir, { recursive: true })

  const now = Date.parse('2026-12-05T12:00:00.000+08:00')
  const oneHourAgoIso = '2026-12-05T11:00:00.000+08:00'
  const recentLegacyTs = (() => {
    const d = new Date(now - 30 * 60_000)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.123`
  })()

  // dsh-pet/logs.txt has a fresh mtime (just written) but mixes 10-day-old lines (and stack trace) with 1h-old lines.
  const petLogPath = join(petDir, 'logs.txt')
  await writeFile(petLogPath, [
    '2026-11-25T06:09:42.309+01:00 [warn] stale pet warning from 10 days ago',
    '2026-11-25T06:09:43.000+01:00 [error] stale pet error from 10 days ago',
    '    at staleStackFrame (pet.js:42:5)',
    `${oneHourAgoIso} [warn] recent pet warning`,
    '2026-12-05T11:01:00.000+08:00 [error] recent pet error',
    '2026-12-05T11:02:00.000+08:00 [info] recent pet info',
    '2026-12-05T11:03:00.000+08:00 [debug] recent pet debug',
    '2026-12-05T11:04:00.000+08:00 [W] short-tag pet warn',
    '2026-12-05T11:05:00.000+08:00 [E] short-tag pet error',
  ].join('\n') + '\n')

  // Current v2 main JSONL is newest; older legacy dsh-*.log has residual rc.73/rc.74 headers with no in-window entries.
  const mainJsonlPath = join(main, 'main-2026-12-05.jsonl')
  await writeFile(mainJsonlPath, `${JSON.stringify({
    ts: '2026-12-05T11:55:00.000+08:00',
    level: 'info',
    process: 'main',
    module: 'desktop',
    msg: 'current v2 main log',
  })}\n`)

  const staleLegacyPath = join(main, 'dsh-2026-12-04.log')
  await writeFile(staleLegacyPath, [
    '--- TP Cowork 0.1.0-rc.73 desktop darwin-arm64 ---',
    '--- TP Cowork 0.1.0-rc.74 desktop darwin-arm64 ---',
    '--- TP Cowork 0.1.0-rc.73 desktop darwin-arm64 electron 43.0.0 pid 100 2026-11-25T06:09:42.309+01:00 ---',
    '2026-11-25 06:10:00.000 [W] [desktop] expired legacy warning',
  ].join('\n') + '\n')

  // A legacy file with an untimestamped header followed by a real in-window entry keeps its active section and real level.
  const activeLegacyPath = join(main, 'dsh-2026-12-05.log')
  await writeFile(activeLegacyPath, [
    '--- TP Cowork 0.1.0-rc.73 desktop expired-section ---',
    '2026-11-25 06:12:00.000 [I] [desktop] expired section entry',
    '--- TP Cowork 0.1.0-rc.75 desktop active-section ---',
    `${recentLegacyTs} [W] [desktop] active legacy warning`,
  ].join('\n') + '\n')

  const twoHoursAgo = new Date(now - 2 * 3600_000)
  const thirtyMinAgo = new Date(now - 30 * 60_000)
  const fiveMinAgo = new Date(now - 5 * 60_000)
  await utimes(staleLegacyPath, twoHoursAgo, twoHoursAgo)
  await utimes(activeLegacyPath, thirtyMinAgo, thirtyMinAgo)
  await utimes(mainJsonlPath, fiveMinAgo, fiveMinAgo)
  await utimes(petLogPath, fiveMinAgo, fiveMinAgo)

  const bundle = await collectDiagnosticsBundle({
    mainLogsDir: main,
    hostLogsDir: host,
    logSources: new Map([['dsh-pet', { file: petLogPath, archiveDir: 'logs', process: 'host', maxFiles: 1 }]]),
    windowHours: 24,
    now,
  })
  try {
    const hostRecords = read(bundle.zipPath, 'logs/host.jsonl')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { level: string; module: string; msg: string })
    expect(hostRecords.map(r => [r.level, r.module, r.msg])).toEqual([
      ['warn', 'dsh-pet', 'recent pet warning'],
      ['error', 'dsh-pet', 'recent pet error'],
      ['info', 'dsh-pet', 'recent pet info'],
      ['debug', 'dsh-pet', 'recent pet debug'],
      ['warn', 'dsh-pet', 'short-tag pet warn'],
      ['error', 'dsh-pet', 'short-tag pet error'],
    ])

    const mainRecords = read(bundle.zipPath, 'logs/main.jsonl')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { level: string; module: string; msg: string })
    const mainMsgs = mainRecords.map(r => r.msg)
    expect(mainMsgs).toContain('current v2 main log')
    expect(mainMsgs).toContain('--- TP Cowork 0.1.0-rc.75 desktop active-section ---')
    expect(mainRecords.find(r => r.msg === 'active legacy warning')?.level).toBe('warn')
    expect(mainMsgs.some(m => m.includes('rc.73') || m.includes('rc.74') || m.includes('expired'))).toBe(false)
  } finally {
    await bundle.dispose()
  }
})

it('normalizes dynamic fields when aggregating topErrors and preserves the latest sample ts and msg', async () => {
  expect(normalizeTopErrorMessage(
    '[model-config] http-failed op=9f8e7d6c route=/tpcoworkapi/model-fallback/status status=503 retry #3 attempt=2/5 pid=43210 durationMs=12 delayMs=300 id=550e8400-e29b-41d4-a716-446655440000',
  )).toBe(
    '[model-config] http-failed op=* route=/tpcoworkapi/model-fallback/status status=503 retry #* attempt=* pid=* durationMs=* delayMs=* id=*',
  )

  const root = await temporary()
  const host = join(root, 'host')
  await mkdir(host, { recursive: true })
  const now = Date.parse('2026-12-05T12:00:00.000+08:00')
  const rows: string[] = []
  for (let i = 1; i <= 5; i++) {
    rows.push(JSON.stringify({
      ts: new Date(now - (10 - i) * 1000).toISOString(),
      level: 'warn',
      process: 'host',
      module: 'skillhub',
      event: 'http.failed',
      msg: `[model-config] http-failed op=a1b2c3d${String(i)} route=/tpcoworkapi/model-fallback/status status=503 durationMs=${String(i)}`,
    }))
  }
  for (let i = 1; i <= 6; i++) {
    rows.push(JSON.stringify({
      ts: new Date(now - (20 - i) * 1000).toISOString(),
      level: 'warn',
      process: 'host',
      module: 'skillhub',
      event: 'http.failed',
      msg: `[presence] http-failed route=/tpcoworkapi/presence/heartbeat retry #${String(i)} durationMs=${String(i)}`,
    }))
  }
  rows.push(JSON.stringify({
    ts: new Date(now - 500).toISOString(),
    level: 'error',
    process: 'host',
    module: 'mcp',
    event: 'mcp.failed',
    msg: 'distinct-mcp-error status=502 pid=1001 id=123e4567-e89b-12d3-a456-426614174000',
  }))
  rows.push(JSON.stringify({
    ts: new Date(now - 200).toISOString(),
    level: 'error',
    process: 'host',
    module: 'mcp',
    event: 'mcp.failed',
    msg: 'distinct-mcp-error status=502 pid=2002 id=999e4567-e89b-12d3-a456-426614174999',
  }))
  await writeFile(join(host, 'host-2026-12-05.jsonl'), `${rows.join('\n')}\n`)

  const bundle = await collectDiagnosticsBundle({
    mainLogsDir: join(root, 'missing-main'),
    hostLogsDir: host,
    windowHours: 24,
    now,
  })
  try {
    expect(bundle.manifest.topErrors).toHaveLength(3)
    expect(bundle.manifest.topErrors[0]).toMatchObject({
      count: 6,
      level: 'warn',
      ts: new Date(now - 14 * 1000).toISOString(),
      msg: '[presence] http-failed route=/tpcoworkapi/presence/heartbeat retry #6 durationMs=6',
    })
    expect(bundle.manifest.topErrors[1]).toMatchObject({
      count: 5,
      level: 'warn',
      ts: new Date(now - 5 * 1000).toISOString(),
      msg: '[model-config] http-failed op=a1b2c3d5 route=/tpcoworkapi/model-fallback/status status=503 durationMs=5',
    })
    expect(bundle.manifest.topErrors[2]).toMatchObject({
      count: 2,
      level: 'error',
      ts: new Date(now - 200).toISOString(),
      msg: 'distinct-mcp-error status=502 pid=2002 id=999e4567-e89b-12d3-a456-426614174999',
    })
  } finally {
    await bundle.dispose()
  }
})

it('deduplicates auxiliary log source lines mirrored from Cordis host logs while keeping unique entries', async () => {
  const root = await temporary()
  const host = join(root, 'host')
  const petDir = join(root, 'dsh-pet')
  await mkdir(host, { recursive: true })
  await mkdir(petDir, { recursive: true })

  const now = Date.parse('2026-12-05T12:00:00.000+08:00')
  await writeFile(join(host, 'host-2026-12-05.jsonl'), [
    JSON.stringify({
      ts: '2026-12-05T11:50:00.100+08:00',
      level: 'info',
      process: 'host',
      module: 'pet',
      event: 'cordis.logger',
      msg: '[dsh-pet] 桌面判定：pets=1，桌面可见=1',
    }),
    JSON.stringify({
      ts: '2026-12-05T11:50:00.250+08:00',
      level: 'info',
      process: 'host',
      module: 'pet',
      event: 'cordis.logger',
      msg: '[dsh-pet] dsh-pet desktop pet started via desktop host bridge (windows=1)',
    }),
  ].join('\n') + '\n')

  const petLogPath = join(petDir, 'logs.txt')
  await writeFile(petLogPath, [
    // Mirrored 8ms and 15ms later by dsh-pet FileLogger -> must be deduplicated.
    '2026-12-05T11:50:00.108+08:00 [info] [dsh-pet] 桌面判定：pets=1，桌面可见=1',
    '2026-12-05T11:50:00.265+08:00 [info] [dsh-pet] dsh-pet desktop pet started via desktop host bridge (windows=1)',
    // Standalone / helper-only line absent from Cordis host-*.jsonl -> must be preserved.
    '2026-12-05T11:51:00.000+08:00 [warn] [dsh-pet] helper-only warning outside cordis',
    // Same text occurring much later (> 2s window) -> must be preserved as a separate occurrence.
    '2026-12-05T11:55:00.000+08:00 [info] [dsh-pet] 桌面判定：pets=1，桌面可见=1',
  ].join('\n') + '\n')

  const bundle = await collectDiagnosticsBundle({
    mainLogsDir: join(root, 'missing-main'),
    hostLogsDir: host,
    logSources: new Map([['dsh-pet', { file: petLogPath, archiveDir: 'logs', process: 'host', maxFiles: 1 }]]),
    windowHours: 24,
    now,
  })
  try {
    const hostRecords = read(bundle.zipPath, 'logs/host.jsonl')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { level: string; module: string; event?: string; msg: string; ts: string })
    expect(hostRecords.map(r => [r.module, r.event ?? null, r.msg])).toEqual([
      ['pet', 'cordis.logger', '[dsh-pet] 桌面判定：pets=1，桌面可见=1'],
      ['pet', 'cordis.logger', '[dsh-pet] dsh-pet desktop pet started via desktop host bridge (windows=1)'],
      ['dsh-pet', null, '[dsh-pet] helper-only warning outside cordis'],
      ['dsh-pet', null, '[dsh-pet] 桌面判定：pets=1，桌面可见=1'],
    ])
  } finally {
    await bundle.dispose()
  }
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
