import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: {}, dialog: {}, shell: {} }))
const { createDesktopDiagnostics, PRIVACY_COPY } = await import('../src/desktop.ts')
const { collectDiagnosticsBundle } = await import('../src/archive.ts')

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const step of cleanup.splice(0)) await step(); vi.unstubAllEnvs() })

function localDateSuffix(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

async function setup(options: {
  answer?: number
  saveCanceled?: boolean
  savePath?: (root: string) => string
  rateMax?: number
  rateWindowMs?: number
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tpcowork-diagnostics-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  vi.stubEnv('DSH_HOME', home)
  await mkdir(join(home, 'logs', 'host'), { recursive: true })
  const suffix = localDateSuffix()
  await writeFile(
    join(home, 'logs', 'host', `host-${suffix}.jsonl`),
    `${JSON.stringify({ ts: new Date().toISOString(), level: 'info', process: 'host', module: 'host', msg: 'host line' })}\n`,
  )
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const webContents = new EventEmitter()
  const mainWindow = { id: 1, isDestroyed: () => false, webContents }
  const procMonitor = new EventEmitter()
  const prompts: { message?: string; buttons?: string[] }[] = []
  const saveDialogs: { title?: string; defaultPath?: string }[] = []
  const revealed: string[] = []
  const errors: string[] = []
  let nowMs = Date.now()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const chosenPath = options.savePath ? options.savePath(root) : join(root, 'exports', 'user-picked.zip')
  const runtime = {
    logsDir: join(root, 'Logs'),
    crashDumpsDir: join(root, 'Crashpad'),
    downloadsDir: join(root, 'Downloads'),
    appName: 'TP Cowork',
    appVersion: '9.9.9',
    locale: 'zh-CN',
    process: procMonitor,
    now: () => new Date(nowMs),
    ...(options.rateMax !== undefined ? { rendererRateLimitMax: options.rateMax } : {}),
    ...(options.rateWindowMs !== undefined ? { rendererRateLimitWindowMs: options.rateWindowMs } : {}),
    showMessageBox: async (_window: unknown, opts: { message?: string; buttons?: string[] }) => {
      prompts.push(opts)
      await gate
      return { response: options.answer ?? 0 }
    },
    showSaveDialog: async (_window: unknown, opts: { title?: string; defaultPath?: string }) => {
      saveDialogs.push(opts)
      if (options.saveCanceled) return { canceled: true }
      return { canceled: false, filePath: chosenPath }
    },
    showError: (title: string, content: string) => { errors.push(`${title}: ${content}`) },
    reveal: (path: string) => { revealed.push(path) },
    on: (event: string, listener: (...args: unknown[]) => void) => { listeners.set(event, listener) },
    off: (event: string) => { listeners.delete(event) },
  }
  const diagnostics = createDesktopDiagnostics({ window: () => mainWindow as never, userData: join(root, 'userData') }, runtime as never)
  cleanup.push(async () => { diagnostics.dispose() })
  return {
    root, home, chosenPath, diagnostics, listeners, webContents, procMonitor,
    prompts, saveDialogs, revealed, errors, release,
    advanceMs: (delta: number) => { nowMs += delta },
  }
}

it('writes desktop-runtime.json (0o600), captures main/renderer JSONL events & uncaughtExceptionMonitor, and exports via Save Dialog without session', async () => {
  const { root, home, chosenPath, diagnostics, listeners, webContents, procMonitor, prompts, saveDialogs, revealed, release } = await setup({ answer: 0 })

  // 1) desktop-runtime.json handoff written atomically with 0o600 permissions.
  const runtimePath = join(home, 'logs', 'desktop-runtime.json')
  const runtimeInfo = JSON.parse(await readFile(runtimePath, 'utf8'))
  expect(runtimeInfo).toMatchObject({
    logsDir: join(root, 'Logs'),
    appName: 'TP Cowork',
    appVersion: '9.9.9',
    platform: process.platform,
    arch: process.arch,
    locale: 'zh-CN',
    pid: process.pid,
  })
  if (process.platform !== 'win32') {
    expect((await stat(runtimePath)).mode & 0o777).toBe(0o600)
  }

  // 2) Main-process crash & error observers (non-fatal, never throws).
  listeners.get('child-process-gone')!({}, { type: 'Utility', name: 'network', reason: 'crashed', exitCode: -1073741819 })
  expect(() => procMonitor.emit('uncaughtExceptionMonitor', new Error('boom sk-secret12345678901234'), 'uncaughtException')).not.toThrow()
  expect(() => procMonitor.emit('uncaughtExceptionMonitor', new Error('rejected promise'), 'unhandledRejection')).not.toThrow()

  // 3) Renderer webContents events (console-message warn/error captured, info ignored; unresponsive; did-fail-load; preload-error).
  webContents.emit('console-message', { level: 'info', message: 'ignore-info-console', lineNumber: 1, sourceId: 'dsh://app/main.js' })
  webContents.emit('console-message', { level: 'warning', message: 'warn console msg', lineNumber: 12, sourceId: 'https://user:pass@app.local/ui.js?token=abc' })
  webContents.emit('console-message', { level: 'error', message: 'err console msg', lineNumber: 42, sourceId: 'dsh://app/ui.js' })
  webContents.emit('unresponsive')
  webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://app.local', true)
  webContents.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://app.local/chat?token=sec', true)
  webContents.emit('preload-error', {}, '/app/preload.js', new Error('preload failed'))

  // 4) Renderer IPC logRendererEvent with secret redaction.
  const accepted = await diagnostics.request({
    action: 'logRendererEvent',
    entry: { level: 'error', module: 'ui', event: 'renderer.error', msg: 'UI failed Authorization: Bearer renderer-secret-token' },
  })
  expect(accepted).toEqual({ accepted: true })

  // 5) Export opens privacy dialog then Save Dialog, single-flight deduplicates concurrent calls, writes 10 MiB ZIP with includeSession=false.
  const first = diagnostics.request({ action: 'export', locale: 'zh' })
  const second = diagnostics.request({ action: 'export', locale: 'zh' })
  release()
  const [a, b] = await Promise.all([first, second])
  expect(a).toEqual(b)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatchObject({ message: PRIVACY_COPY.zh.message, buttons: ['导出', '取消'] })
  expect(saveDialogs).toHaveLength(1)
  expect(a).toEqual({ status: 'exported', path: chosenPath })
  expect(revealed).toEqual([chosenPath])

  const names = execFileSync('unzip', ['-Z1', chosenPath], { encoding: 'utf8' }).trim().split('\n').sort()
  expect(names).toEqual(['environment.json', 'logs/host.jsonl', 'logs/main.jsonl', 'logs/renderer.jsonl', 'manifest.json'])
  const manifest = JSON.parse(execFileSync('unzip', ['-p', chosenPath, 'manifest.json'], { encoding: 'utf8' }))
  expect(manifest.schemaVersion).toBe(2)
  expect(manifest.hasSession).toBe(false)

  const mainJsonl = execFileSync('unzip', ['-p', chosenPath, 'logs/main.jsonl'], { encoding: 'utf8' })
  expect(mainJsonl).toContain('child process gone (type: Utility, name: network, reason: crashed, exitCode: -1073741819 / 0xc0000005)')
  expect(mainJsonl).toContain('main.uncaught_exception')
  expect(mainJsonl).toContain('main.unhandled_rejection')
  expect(mainJsonl).not.toContain('sk-secret12345678901234')

  const rendererJsonl = execFileSync('unzip', ['-p', chosenPath, 'logs/renderer.jsonl'], { encoding: 'utf8' })
  expect(rendererJsonl).not.toContain('ignore-info-console')
  expect(rendererJsonl).toContain('warn console msg')
  expect(rendererJsonl).toContain('err console msg')
  expect(rendererJsonl).toContain('renderer.unresponsive')
  expect(rendererJsonl).toContain('renderer.did_fail_load')
  expect(rendererJsonl).not.toContain('ERR_ABORTED')
  expect(rendererJsonl).toContain('renderer.preload_error')
  expect(rendererJsonl).toContain('Authorization: Bearer [REDACTED]')
  expect(rendererJsonl).not.toContain('renderer-secret-token')

  // 6) Host-side collectDiagnosticsBundle discovers mainLogsDir automatically from desktop-runtime.json without mainLogsDir option.
  const hostBundle = await collectDiagnosticsBundle({ dshHomeDir: home })
  try {
    expect(hostBundle.manifest.processes).toEqual(expect.arrayContaining(['host', 'main', 'renderer']))
    expect(hostBundle.manifest.environment.appVersion).toBe('9.9.9')
  } finally {
    await hostBundle.dispose()
  }
})

it('rate-limits logRendererEvent per window, rejects malformed entries, and handles privacy decline / save cancel / failure cleanly', async () => {
  const throttled = await setup({ rateMax: 2, rateWindowMs: 10_000 })
  expect(await throttled.diagnostics.request({ action: 'logRendererEvent', entry: { level: 'bogus', msg: 'x' } })).toEqual({ accepted: false })
  expect(await throttled.diagnostics.request({ action: 'logRendererEvent', entry: { level: 'warn', msg: 'm1' } })).toEqual({ accepted: true })
  expect(await throttled.diagnostics.request({ action: 'logRendererEvent', entry: { level: 'warn', msg: 'm2' } })).toEqual({ accepted: true })
  expect(await throttled.diagnostics.request({ action: 'logRendererEvent', entry: { level: 'warn', msg: 'm3' } })).toEqual({ accepted: false })
  throttled.advanceMs(10_000)
  expect(await throttled.diagnostics.request({ action: 'logRendererEvent', entry: { level: 'warn', msg: 'm4' } })).toEqual({ accepted: true })
  const rendererText = await readFile(join(throttled.root, 'Logs', `renderer-${localDateSuffix()}.jsonl`), 'utf8')
  expect(rendererText).toContain('Suppressed 1 renderer diagnostic events')

  // Privacy notice declined -> returns cancelled without opening save dialog.
  const declined = await setup({ answer: 1 })
  declined.release()
  expect(await declined.diagnostics.request({ action: 'export', locale: 'en' })).toEqual({ status: 'cancelled' })
  expect(declined.prompts[0]).toMatchObject({ buttons: ['Export', 'Cancel'] })
  expect(declined.saveDialogs).toHaveLength(0)
  expect(declined.revealed).toEqual([])

  // Save dialog cancelled -> returns cancelled without writing archive.
  const canceledSave = await setup({ answer: 0, saveCanceled: true })
  canceledSave.release()
  expect(await canceledSave.diagnostics.request({ action: 'export', locale: 'en' })).toEqual({ status: 'cancelled' })
  expect(canceledSave.saveDialogs).toHaveLength(1)
  expect(canceledSave.revealed).toEqual([])

  // Export write failure shows native error and returns failed.
  const failing = await setup({ answer: 0, savePath: r => join(r, 'blocked-dir', 'out.zip') })
  failing.release()
  await writeFile(join(failing.root, 'blocked-dir'), 'a file where the folder should be')
  const result = await failing.diagnostics.request({ action: 'export', locale: 'zh' })
  expect(result.status).toBe('failed')
  expect(failing.errors[0]).toMatch(/^无法导出诊断信息: /u)
  await expect(failing.diagnostics.request({ action: 'other' })).rejects.toThrow('unknown action')
})
