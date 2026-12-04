import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: {}, dialog: {}, shell: {} }))
const { createDesktopDiagnostics, PRIVACY_COPY } = await import('../src/desktop.ts')

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const step of cleanup.splice(0)) await step(); vi.unstubAllEnvs() })

async function setup(answer: number) {
  const root = await mkdtemp(join(tmpdir(), 'tpcowork-diagnostics-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', join(root, 'home'))
  await mkdir(join(root, 'home/logs/host'), { recursive: true })
  const today = new Date().toISOString().slice(0, 10)
  await writeFile(join(root, `home/logs/host/dsh-${today}.log`), 'host line\n')
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const prompts: { message?: string; buttons?: string[] }[] = []
  const revealed: string[] = []
  const errors: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const runtime = {
    logsDir: join(root, 'Logs'), crashDumpsDir: join(root, 'Crashpad'), appName: 'TP Cowork', appVersion: '9.9.9',
    showMessageBox: async (_window: unknown, options: { message?: string; buttons?: string[] }) => { prompts.push(options); await gate; return { response: answer } },
    showError: (title: string, content: string) => { errors.push(`${title}: ${content}`) },
    reveal: (path: string) => { revealed.push(path) },
    on: (event: string, listener: (...args: unknown[]) => void) => { listeners.set(event, listener) },
    off: (event: string) => { listeners.delete(event) },
  }
  const diagnostics = createDesktopDiagnostics({ window: () => undefined, userData: join(root, 'userData') }, runtime as never)
  cleanup.push(async () => { diagnostics.dispose() })
  return { root, diagnostics, listeners, prompts, revealed, errors, release }
}

it('asks first, then exports schemaVersion 2 archive once for concurrent requests and reveals it', async () => {
  const { root, diagnostics, listeners, prompts, revealed, release } = await setup(0)
  listeners.get('child-process-gone')!({}, { type: 'Utility', name: 'network', reason: 'crashed', exitCode: -1073741819 })
  diagnostics.log({ level: 'warn', module: 'browser', event: 'browser.navigation.failed', msg: 'did-fail-load', data: { errorCode: -105 } })
  const first = diagnostics.request({ action: 'export', locale: 'zh' })
  const second = diagnostics.request({ action: 'export', locale: 'zh' })
  release()
  const [a, b] = await Promise.all([first, second])
  expect(a).toEqual(b)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatchObject({ message: PRIVACY_COPY.zh.message, buttons: ['导出', '取消'] })
  if (a.status !== 'exported') throw new Error('not exported')
  expect(a.path.startsWith(join(root, 'userData', 'diagnostics', 'diagnostics-'))).toBe(true)
  expect(revealed).toEqual([a.path])
  const names = execFileSync('unzip', ['-Z1', a.path], { encoding: 'utf8' }).trim().split('\n').sort()
  expect(names).toEqual(['environment.json', 'logs/host.jsonl', 'logs/main.jsonl', 'manifest.json'])
  const mainJsonl = execFileSync('unzip', ['-p', a.path, 'logs/main.jsonl'], { encoding: 'utf8' })
  expect(mainJsonl).toContain('child process gone (type: Utility, name: network, reason: crashed, exitCode: -1073741819 / 0xc0000005)')
  expect(mainJsonl).toContain('browser.navigation.failed')
  const today = new Date()
  const suffix = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const mainLog = await readFile(join(root, 'Logs', `dsh-${suffix}.log`), 'utf8')
  expect(mainLog).toContain('--- TP Cowork 9.9.9 desktop')
})

it('does nothing when the privacy notice is declined, and reports failures in a native error', async () => {
  const declined = await setup(1)
  declined.release()
  expect(await declined.diagnostics.request({ action: 'export', locale: 'en' })).toEqual({ status: 'cancelled' })
  expect(declined.prompts[0]).toMatchObject({ buttons: ['Export', 'Cancel'] })
  expect(declined.revealed).toEqual([])

  const failing = await setup(0)
  failing.release()
  await writeFile(join(failing.root, 'userData'), 'a file where the folder should be')
  const result = await failing.diagnostics.request({ action: 'export', locale: 'zh' })
  expect(result.status).toBe('failed')
  expect(failing.errors[0]).toMatch(/^无法导出诊断信息: /u)
  await expect(failing.diagnostics.request({ action: 'other' })).rejects.toThrow('unknown action')
})
