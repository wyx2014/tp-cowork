import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerPeer } from '../../../../deepseek-harness/packages/api/gateway/tests/peer.ts'
import { compareSemVer, isNewerVersion, parseSemVer } from '../src/host/tpcoworkhub/semver.ts'
import { buildInstallerFileName, verifyPreparedInstaller } from '../src/host/tpcoworkhub/update-paths.ts'
import { ClientUpdateManager, type UpdateSession } from '../src/host/tpcoworkhub/updater.ts'
import { hubFixture, secret } from './tpcoworkhub-fixture.ts'

const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

const tempDirs: string[] = []
const managers: ClientUpdateManager[] = []
const servers: Array<ReturnType<typeof createServer>> = []

afterEach(async () => {
  vi.useRealTimers()
  while (managers.length > 0) await managers.pop()!.dispose()
  while (servers.length > 0) {
    const server = servers.pop()!
    server.closeAllConnections()
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix = 'tpcowork-update-test-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startMockUpdateServer(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.push(server)
  const port = (server.address() as { port: number }).port
  return `http://127.0.0.1:${String(port)}`
}

describe('SemVer comparison', () => {
  it('parses and compares stable, rc, dotted CI prerelease, and leading-v versions accurately', () => {
    expect(parseSemVer('v0.1.0-rc.84')).toEqual({ major: 0, minor: 1, patch: 0, prerelease: ['rc', 84] })
    expect(parseSemVer('invalid')).toBeNull()
    expect(parseSemVer('01.2.3')).toBeNull()
    expect(compareSemVer('0.1.0-rc.9', '0.1.0-rc.10')).toBe(-1)
    expect(compareSemVer('0.1.0-rc.84', '0.1.0-rc.85')).toBe(-1)
    expect(compareSemVer('0.1.0-rc.84', '0.1.0')).toBe(-1)
    expect(compareSemVer('0.1.0-rc.84', '0.1.0-rc.84.20261217.1.1')).toBe(-1)
    expect(compareSemVer('0.1.0-rc.84.20261217.1.1', '0.1.0-rc.85')).toBe(-1)
    expect(compareSemVer('1.0.0+build.1', '1.0.0+build.2')).toBe(0)
    expect(isNewerVersion('0.1.0-rc.85', '0.1.0-rc.84')).toBe(true)
    expect(isNewerVersion('0.1.0-rc.84', '0.1.0-rc.84')).toBe(false)
    expect(isNewerVersion('0.1.0-rc.83', '0.1.0-rc.84')).toBe(false)
    expect(isNewerVersion('0.2.0', '0.1.0-rc.84')).toBe(true)
    expect(isNewerVersion('bad', '0.1.0')).toBe(false)
  })
})

describe('ClientUpdateManager', () => {
  it('checks updates via SkillHub contract, enforces local SemVer, supports gray releases and manual up-to-date notices', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('installer-payload-v0.1.0-rc.85')
    let serverResponse: Record<string, unknown> = {
      code: 200,
      data: {
        hasUpdate: true,
        release: {
          id: 'rel-85',
          version: '0.1.0-rc.85',
          platform: 'windows',
          arch: 'x64',
          fileName: 'tpcowork-0.1.0-rc.85-win-x64.exe',
          fileSize: payload.byteLength,
          sha256: sha256Hex(payload),
          releaseNotes: '1. 支持在线更新\n2. 性能优化',
          publishedAt: '2026-12-17T02:00:00Z',
          isGray: true,
        },
      },
    }
    const receivedUrls: string[] = []
    const endpoint = await startMockUpdateServer((req, res) => {
      receivedUrls.push(req.url ?? '')
      expect(req.headers.authorization).toBe('Bearer tok-1')
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(serverResponse))
    })

    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
    })
    managers.push(manager)

    const available = await manager.checkForUpdates({ manual: false })
    expect(receivedUrls[0]).toBe('/tpcoworkapi/client-releases/check?platform=windows&arch=x64&currentVersion=0.1.0-rc.84')
    expect(available.phase).toBe('available')
    expect(available.release?.version).toBe('0.1.0-rc.85')
    expect(available.release?.isGray).toBe(true)
    expect(available.upToDateNotice).toBe(false)

    // Flat response without { code, data } envelope + older version rejected by local SemVer guard.
    serverResponse = {
      hasUpdate: true,
      release: {
        id: 'rel-83',
        version: '0.1.0-rc.83',
        platform: 'windows',
        arch: 'x64',
        fileName: 'old.exe',
        fileSize: 100,
        sha256: sha256Hex('old'),
        releaseNotes: '',
        publishedAt: null,
        isGray: false,
      },
    }
    const upToDate = await manager.checkForUpdates({ manual: true })
    expect(upToDate.phase).toBe('idle')
    expect(upToDate.release).toBeNull()
    expect(upToDate.upToDateNotice).toBe(true)
  })

  it('supports Range 206 resume, 200 full restart, 416 auto-restart, SHA-256 verification, old file cleanup, and ready reuse', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.alloc(64 * 1024, 0x41)
    for (let i = 0; i < payload.length; i += 137) payload[i] = i % 251
    const digest = sha256Hex(payload)
    const release = {
      id: 'rel-90',
      version: '0.1.0-rc.90',
      platform: 'windows' as const,
      arch: 'x64',
      fileName: 'TP Cowork Setup 0.1.0-rc.90.exe',
      fileSize: payload.byteLength,
      sha256: digest,
      releaseNotes: 'Resumable update',
      publishedAt: 1765939200000,
      isGray: false,
    }

    // Plant an obsolete installer in pending-updates to verify cleanup after success.
    await writeFile(join(dir, 'rel-80-old.exe'), Buffer.from('old-installer'))

    // Plant a partial `.part` file for Range 206 resume.
    const expectedName = buildInstallerFileName(release.id, release.fileName)
    const partPath = join(dir, `${expectedName}.part`)
    const splitAt = 16 * 1024
    await writeFile(partPath, payload.subarray(0, splitAt))

    const rangeHeaders: Array<string | undefined> = []
    let mode: 'range-206' | '416-then-200' | 'tampered' = 'range-206'
    let requestsIn416 = 0
    const endpoint = await startMockUpdateServer((req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ code: 200, data: { hasUpdate: true, release } }))
        return
      }
      if (req.url === `/tpcoworkapi/client-releases/${release.id}/download`) {
        rangeHeaders.push(req.headers.range)
        if (mode === 'range-206') {
          expect(req.headers.range).toBe(`bytes=${String(splitAt)}-`)
          const tail = payload.subarray(splitAt)
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${String(splitAt)}-${String(payload.byteLength - 1)}/${String(payload.byteLength)}`,
            'Content-Length': String(tail.byteLength),
          })
          res.end(tail)
          return
        }
        if (mode === '416-then-200') {
          requestsIn416++
          if (requestsIn416 === 1) {
            res.writeHead(416)
            res.end()
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) })
          res.end(payload)
          return
        }
        if (mode === 'tampered') {
          const bad = Buffer.from(payload)
          bad[0] = (bad[0]! + 1) % 256
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bad.byteLength) })
          res.end(bad)
          return
        }
      }
      res.statusCode = 404
      res.end()
    })

    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      progressThrottleMs: 0,
    })
    managers.push(manager)

    // 1. Check + Range 206 resume -> verifies SHA-256 -> renames -> cleans up old file -> ready.
    expect((await manager.checkForUpdates({ manual: false })).phase).toBe('available')
    await manager.startUpdateDownload()
    await vi.waitFor(() => expect(manager.getState().phase).toBe('ready'))
    expect(rangeHeaders).toEqual([`bytes=${String(splitAt)}-`])
    expect(await readdir(dir)).toEqual([expectedName])
    expect((await readFile(join(dir, expectedName))).equals(payload)).toBe(true)

    const prepared = await manager.preparedUpdate(release.version)
    expect(prepared.version).toBe(release.version)
    expect(prepared.sha256).toBe(digest)

    // 2. Startup check when already verified file exists jumps directly to `ready`.
    const secondManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
    })
    managers.push(secondManager)
    const reused = await secondManager.checkForUpdates({ manual: false })
    expect(reused.phase).toBe('ready')
    expect(reused.percent).toBe(100)

    // 3. 416 Range Not Satisfiable automatically deletes stale `.part` and restarts with 200.
    await rm(join(dir, expectedName))
    await writeFile(partPath, Buffer.from('stale-part-bytes'))
    mode = '416-then-200'
    rangeHeaders.length = 0
    const thirdManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
    })
    managers.push(thirdManager)
    await thirdManager.checkForUpdates({ manual: false })
    await thirdManager.startUpdateDownload()
    await vi.waitFor(() => expect(thirdManager.getState().phase).toBe('ready'))
    expect(rangeHeaders).toEqual(['bytes=16-', undefined])

    // 4. Tampered download fails SHA-256 verification and deletes corrupted file immediately.
    await rm(join(dir, expectedName))
    mode = 'tampered'
    const fourthManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
    })
    managers.push(fourthManager)
    await fourthManager.checkForUpdates({ manual: false })
    await fourthManager.startUpdateDownload()
    await vi.waitFor(() => expect(fourthManager.getState().phase).toBe('error'))
    expect(fourthManager.getState().error).toBe('checksum-mismatch')
    expect(await readdir(dir)).toEqual([])
  })

  it('supports cancel with preserved .part for retry, and immediately cancels & resets on logout or 401', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.alloc(32 * 1024, 0x77)
    const release = {
      id: 'rel-91',
      version: '0.1.0-rc.91',
      platform: 'linux' as const,
      arch: 'x64',
      fileName: 'tpcowork-linux-0.1.0-rc.91-x64.deb',
      fileSize: payload.byteLength,
      sha256: sha256Hex(payload),
      releaseNotes: 'Linux update',
      publishedAt: null,
      isGray: false,
    }
    let stallFirst = true
    let releaseDownload!: () => void
    let downloadEntered!: () => void
    let enteredPromise = new Promise<void>(resolve => { downloadEntered = resolve })
    let holdPromise = new Promise<void>(resolve => { releaseDownload = resolve })
    let return401 = false
    let unauthorizedCalled = 0

    const endpoint = await startMockUpdateServer(async (req, res) => {
      if (return401) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 401 }))
        return
      }
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ hasUpdate: true, release }))
        return
      }
      if (req.url === `/tpcoworkapi/client-releases/${release.id}/download`) {
        if (stallFirst) {
          stallFirst = false
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) })
          res.write(payload.subarray(0, 4096))
          downloadEntered()
          await holdPromise
          if (!res.destroyed) res.end(payload.subarray(4096))
          return
        }
        const match = /^bytes=(\d+)-$/u.exec(req.headers.range ?? '')
        const start = match ? Number(match[1]) : 0
        const slice = payload.subarray(start)
        res.writeHead(start > 0 ? 206 : 200, {
          'Content-Type': 'application/octet-stream',
          ...(start > 0 ? { 'Content-Range': `bytes ${String(start)}-${String(payload.byteLength - 1)}/${String(payload.byteLength)}` } : {}),
          'Content-Length': String(slice.byteLength),
        })
        res.end(slice)
        return
      }
      res.statusCode = 404
      res.end()
    })

    let currentSession: UpdateSession | undefined = { endpoint, token: 'tok-live', userId: 'u1' }
    const manager = new ClientUpdateManager({
      getSession: async () => currentSession,
      onUnauthorized: async () => { unauthorizedCalled++; currentSession = undefined },
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'linux', arch: 'x64' },
      pendingDir: () => dir,
      progressThrottleMs: 0,
    })
    managers.push(manager)
    manager.syncSession(`${endpoint}\0u1`)

    await manager.checkForUpdates({ manual: false })
    await manager.startUpdateDownload()
    await enteredPromise
    await vi.waitFor(() => expect(manager.getState().downloadedBytes).toBeGreaterThanOrEqual(4096))

    // Cancel preserves `.part` by default and returns to `available`.
    const afterCancel = await manager.cancelUpdateDownload({ discard: false })
    releaseDownload()
    expect(afterCancel.phase).toBe('available')
    const expectedName = buildInstallerFileName(release.id, release.fileName)
    const filesAfterCancel = await readdir(dir)
    expect(filesAfterCancel).toContain(`${expectedName}.part`)

    // Retry resumes from preserved `.part` and finishes cleanly.
    await manager.startUpdateDownload()
    await vi.waitFor(() => expect(manager.getState().phase).toBe('ready'))

    // Logout immediately resets state to idle.
    manager.syncSession(undefined)
    expect(manager.getState().phase).toBe('idle')
    expect(manager.getState().release).toBeNull()

    // 401 during check revokes session and resets update state.
    return401 = true
    currentSession = { endpoint, token: 'tok-expired', userId: 'u1' }
    manager.syncSession(`${endpoint}\0u1`)
    const after401 = await manager.checkForUpdates({ manual: true })
    expect(unauthorizedCalled).toBe(1)
    expect(after401.phase).toBe('idle')
    expect(after401.release).toBeNull()
  })

  it('schedules 2s initial check, 30m periodic checks, and enforces 15m wake cooldown', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 17, 9, 0, 0))
    const dir = await makeTempDir()
    let checkCalls = 0
    const mockFetch = vi.fn(async () => {
      checkCalls++
      return new Response(JSON.stringify({ hasUpdate: false, forceUpdate: false, versionsBehind: 0, release: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint: 'https://hub.example.com', token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      fetchImpl: mockFetch as unknown as typeof fetch,
      now: () => Date.now(),
    })
    managers.push(manager)

    manager.syncSession('https://hub.example.com\0u1')
    expect(checkCalls).toBe(0)

    await vi.advanceTimersByTimeAsync(1_999)
    expect(checkCalls).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(checkCalls).toBe(1)

    // Wake within 15m on the same calendar day does NOT re-check.
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    manager.onWakeOrAccountVerified('https://hub.example.com\0u1')
    await vi.advanceTimersByTimeAsync(0)
    expect(checkCalls).toBe(1)

    // Wake after 15m DOES re-check.
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    manager.onWakeOrAccountVerified('https://hub.example.com\0u1')
    await vi.advanceTimersByTimeAsync(0)
    expect(checkCalls).toBe(2)

    // Periodic 30m check fires on schedule.
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(checkCalls).toBeGreaterThanOrEqual(3)
  })

  it('activates forceUpdate on 2s cold startup check, auto-downloads, and refuses dismiss/cancel', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.alloc(32 * 1024, 0x5a)
    const release = {
      id: 'rel-force-1',
      version: '0.1.0-rc.88',
      platform: 'windows' as const,
      arch: 'x64',
      fileName: 'tpcowork-0.1.0-rc.88-win-x64.exe',
      fileSize: payload.byteLength,
      sha256: sha256Hex(payload),
      releaseNotes: '关键安全更新与稳定性修复',
      publishedAt: '2026-12-17T08:00:00Z',
      isGray: false,
    }
    let downloadEntered!: () => void
    const enteredPromise = new Promise<void>(resolve => { downloadEntered = resolve })
    let releaseDownload!: () => void
    const holdPromise = new Promise<void>(resolve => { releaseDownload = resolve })

    const endpoint = await startMockUpdateServer(async (req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          code: 200,
          data: { hasUpdate: true, forceUpdate: true, versionsBehind: 4, release },
        }))
        return
      }
      if (req.url === `/tpcoworkapi/client-releases/${release.id}/download`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) })
        res.write(payload.subarray(0, 8192))
        downloadEntered()
        await holdPromise
        if (!res.destroyed) res.end(payload.subarray(8192))
        return
      }
      res.statusCode = 404
      res.end()
    })

    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      initialDelayMs: 30,
      progressThrottleMs: 0,
    })
    managers.push(manager)

    manager.syncSession(`${endpoint}\0u1`)
    await enteredPromise
    await vi.waitFor(() => expect(manager.getState().phase).toBe('downloading'))
    expect(manager.getState().forceUpdate).toBe(true)
    expect(manager.getState().versionsBehind).toBe(4)
    expect(manager.getState().pendingForceOnNextOpen).toBe(false)
    expect(manager.getState().dismissedVersion).toBeNull()

    // Under forceUpdate, dismissUpdate and cancelUpdateDownload(discard: true) are refused.
    const afterDismiss = manager.dismissUpdate(release.version)
    expect(afterDismiss.dismissedVersion).toBeNull()
    expect(afterDismiss.forceUpdate).toBe(true)

    const afterCancel = await manager.cancelUpdateDownload({ discard: true })
    expect(afterCancel.phase).toBe('downloading')
    expect(afterCancel.forceUpdate).toBe(true)

    releaseDownload()
    await vi.waitFor(() => expect(manager.getState().phase).toBe('ready'))
    expect(manager.getState().forceUpdate).toBe(true)
    expect(manager.getState().versionsBehind).toBe(4)
  })

  it('defers forceUpdate on same-day regular checks and activates on cross-day wake even within 15m cooldown', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('overnight-force-installer-bytes')
    const release = {
      id: 'rel-force-day2',
      version: '0.1.0-rc.89',
      platform: 'windows' as const,
      arch: 'x64',
      fileName: 'tpcowork-0.1.0-rc.89-win-x64.exe',
      fileSize: payload.byteLength,
      sha256: sha256Hex(payload),
      releaseNotes: '跨日强更版本',
      publishedAt: '2026-12-17T23:56:00Z',
      isGray: false,
    }
    let currentTime = new Date(2026, 11, 17, 23, 50, 0).getTime()
    let checkMode: 'none' | 'force' = 'none'
    let downloadCalls = 0
    const endpoint = await startMockUpdateServer((req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.setHeader('Content-Type', 'application/json')
        if (checkMode === 'none') {
          res.end(JSON.stringify({ hasUpdate: false, forceUpdate: false, versionsBehind: 0, release: null }))
        } else {
          res.end(JSON.stringify({ hasUpdate: true, forceUpdate: true, versionsBehind: 5, release }))
        }
        return
      }
      if (req.url === `/tpcoworkapi/client-releases/${release.id}/download`) {
        downloadCalls++
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) })
        res.end(payload)
        return
      }
      res.statusCode = 404
      res.end()
    })

    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      now: () => currentTime,
      initialDelayMs: 60_000,
    })
    managers.push(manager)
    manager.syncSession(`${endpoint}\0u1`)

    // 1. Cold start check on Day 1 (23:50) completes with no update.
    const day1Startup = await manager.checkForUpdates({ manual: false })
    expect(day1Startup.phase).toBe('idle')
    expect(day1Startup.forceUpdate).toBe(false)

    // 2. Later on the SAME calendar day (23:56), server starts returning forceUpdate: true.
    // Daytime/same-day check keeps forceUpdate: false (normal card) without auto-downloading.
    currentTime = new Date(2026, 11, 17, 23, 56, 0).getTime()
    checkMode = 'force'
    const sameDay = await manager.checkForUpdates({ manual: false })
    expect(sameDay.phase).toBe('available')
    expect(sameDay.forceUpdate).toBe(false)
    expect(sameDay.versionsBehind).toBe(5)
    expect(sameDay.pendingForceOnNextOpen).toBe(true)
    expect(downloadCalls).toBe(0)

    // User defers the normal update card on Day 1.
    expect(manager.dismissUpdate(release.version).dismissedVersion).toBe(release.version)

    // 3. Cross midnight to Day 2 (00:02 — only 6 minutes after 23:56, < 15m cooldown!).
    // Wake immediately bypasses 15m cooldown, clears dismissedVersion, activates forceUpdate, and auto-downloads.
    currentTime = new Date(2026, 11, 18, 0, 2, 0).getTime()
    manager.onWakeOrAccountVerified(`${endpoint}\0u1`)
    await vi.waitFor(() => expect(manager.getState().phase).toBe('ready'))
    expect(manager.getState().forceUpdate).toBe(true)
    expect(manager.getState().versionsBehind).toBe(5)
    expect(manager.getState().pendingForceOnNextOpen).toBe(false)
    expect(manager.getState().dismissedVersion).toBeNull()
    expect(downloadCalls).toBe(1)
  })

  it('never activates forceUpdate for gray releases even on cold startup', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('gray-release-bytes')
    let downloadCalls = 0
    const endpoint = await startMockUpdateServer((req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          hasUpdate: true,
          forceUpdate: true,
          versionsBehind: 6,
          release: {
            id: 'rel-gray-1',
            version: '0.1.0-rc.90',
            platform: 'windows',
            arch: 'x64',
            fileName: 'tpcowork-0.1.0-rc.90-win-x64.exe',
            fileSize: payload.byteLength,
            sha256: sha256Hex(payload),
            releaseNotes: 'Gray canary',
            publishedAt: null,
            isGray: true,
          },
        }))
        return
      }
      downloadCalls++
      res.statusCode = 500
      res.end()
    })

    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
    })
    managers.push(manager)

    const checked = await manager.checkForUpdates({ manual: false })
    expect(checked.phase).toBe('available')
    expect(checked.forceUpdate).toBe(false)
    expect(checked.pendingForceOnNextOpen).toBe(false)
    expect(checked.versionsBehind).toBe(6)
    expect(checked.release?.isGray).toBe(true)
    expect(downloadCalls).toBe(0)
  })

  it('keeps forceUpdate active on download failure with resumable retry, and jumps to ready when installer is cached', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.alloc(48 * 1024, 0x33)
    const digest = sha256Hex(payload)
    const release = {
      id: 'rel-force-resume',
      version: '0.1.0-rc.91',
      platform: 'windows' as const,
      arch: 'x64',
      fileName: 'tpcowork-0.1.0-rc.91-win-x64.exe',
      fileSize: payload.byteLength,
      sha256: digest,
      releaseNotes: 'Resumable force update',
      publishedAt: '2026-12-17T08:00:00Z',
      isGray: false,
    }
    let attempt = 0
    let dropConnection!: () => void
    const waitToDrop = new Promise<void>(resolve => { dropConnection = resolve })
    const rangeHeaders: Array<string | undefined> = []
    const endpoint = await startMockUpdateServer(async (req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ hasUpdate: true, forceUpdate: true, versionsBehind: 4, release }))
        return
      }
      if (req.url === `/tpcoworkapi/client-releases/${release.id}/download`) {
        attempt++
        rangeHeaders.push(req.headers.range)
        if (attempt === 1) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) })
          res.write(payload.subarray(0, 16 * 1024))
          await waitToDrop
          // Abruptly sever connection mid-download after first chunk is written to `.part`.
          res.socket?.destroy()
          return
        }
        const match = /^bytes=(\d+)-$/u.exec(req.headers.range ?? '')
        const start = match ? Number(match[1]) : 0
        const tail = payload.subarray(start)
        res.writeHead(start > 0 ? 206 : 200, {
          'Content-Type': 'application/octet-stream',
          ...(start > 0 ? { 'Content-Range': `bytes ${String(start)}-${String(payload.byteLength - 1)}/${String(payload.byteLength)}` } : {}),
          'Content-Length': String(tail.byteLength),
        })
        res.end(tail)
        return
      }
      res.statusCode = 404
      res.end()
    })

    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      progressThrottleMs: 0,
    })
    managers.push(manager)
    const unsubDrop = manager.subscribe(state => {
      if (state.phase === 'downloading' && state.downloadedBytes >= 16 * 1024) {
        dropConnection()
        unsubDrop()
      }
    })

    // 1. Cold start auto-downloads, fails mid-stream, keeps forceUpdate: true and retained bytes.
    await manager.checkForUpdates({ manual: false })
    await vi.waitFor(() => expect(manager.getState().phase).toBe('error'))
    expect(manager.getState().forceUpdate).toBe(true)
    expect(manager.getState().versionsBehind).toBe(4)
    expect(manager.getState().downloadedBytes).toBe(16 * 1024)

    // 2. Retry resumes via Range 206 and reaches ready with forceUpdate: true.
    await manager.startUpdateDownload()
    await vi.waitFor(() => expect(manager.getState().phase).toBe('ready'))
    expect(manager.getState().forceUpdate).toBe(true)
    expect(rangeHeaders).toEqual([undefined, `bytes=${String(16 * 1024)}-`])

    // 3. New startup with verified installer already cached jumps straight to ready without downloading again.
    const cachedDownloadsBefore = attempt
    const cachedManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
    })
    managers.push(cachedManager)
    const cachedReady = await cachedManager.checkForUpdates({ manual: false })
    expect(cachedReady.phase).toBe('ready')
    expect(cachedReady.forceUpdate).toBe(true)
    expect(cachedReady.versionsBehind).toBe(4)
    expect(cachedReady.percent).toBe(100)
    expect(attempt).toBe(cachedDownloadsBefore)
  })

  it('rejects symlink escapes and extension mismatches in verifyPreparedInstaller', async () => {
    const root = await makeTempDir()
    const pendingDir = join(root, 'pending-updates')
    const outsideDir = join(root, 'outside')
    await mkdir(pendingDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const bytes = Buffer.from('fake-exe-content')
    const hash = sha256Hex(bytes)
    const outsideFile = join(outsideDir, 'evil.exe')
    await writeFile(outsideFile, bytes)
    const linkInside = join(pendingDir, 'linked.exe')
    await symlink(outsideFile, linkInside)

    const linkResult = await verifyPreparedInstaller({
      installerPath: linkInside,
      expectedSha256: hash,
      pendingDir,
      platform: 'win32',
    })
    expect(linkResult.ok).toBe(false)
    if (!linkResult.ok) expect(linkResult.code).toBe('invalid-path')

    const traversalResult = await verifyPreparedInstaller({
      installerPath: join(pendingDir, '..', 'outside', 'evil.exe'),
      expectedSha256: hash,
      pendingDir,
      platform: 'win32',
    })
    expect(traversalResult.ok).toBe(false)
    if (!traversalResult.ok) expect(traversalResult.code).toBe('invalid-path')

    const wrongExtPath = join(pendingDir, 'rel-1-pkg.deb')
    await writeFile(wrongExtPath, bytes)
    const extResult = await verifyPreparedInstaller({
      installerPath: wrongExtPath,
      expectedSha256: hash,
      pendingDir,
      platform: 'win32',
    })
    expect(extResult.ok).toBe(false)
    if (!extResult.ok) expect(extResult.code).toBe('invalid-extension')
  })

  it('exposes update RPCs and watchUpdateState stream through ToolboxTpcoworkHub and enforces owner-only preparedUpdate', async () => {
    const { ctx, login, state, service } = await hubFixture()
    const payload = Buffer.from('hub-rpc-installer-bytes')
    const digest = sha256Hex(payload)
    const ext = process.platform === 'win32' ? '.exe' : process.platform === 'linux' ? '.deb' : '.dmg'
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'macos'
    const release = {
      id: 'rel-rpc-1',
      version: '9.9.9',
      platform,
      arch: process.arch,
      fileName: `tpcowork-9.9.9${ext}`,
      fileSize: payload.byteLength,
      sha256: digest,
      releaseNotes: 'RPC end-to-end release',
      publishedAt: 1765939200000,
      isGray: false,
    }
    state.override = (req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        if (req.headers.authorization !== `Bearer ${secret}`) { res.statusCode = 401; res.end(); return true }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ code: 200, data: { hasUpdate: true, forceUpdate: false, versionsBehind: 2, release } }))
        return true
      }
      if (req.url === `/tpcoworkapi/client-releases/${release.id}/download`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) })
        res.end(payload)
        return true
      }
      return false
    }

    await login()
    const streamController = new AbortController()
    const seenPhases: string[] = []
    const streamTask = (async () => {
      for await (const frame of service.watchUpdateState(streamController.signal)) {
        seenPhases.push(frame.phase)
        if (frame.phase === 'ready') streamController.abort()
      }
    })()

    const checked = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'checkForUpdates',
      args: { request: { manual: true } },
    }) as { phase: string; forceUpdate: boolean; versionsBehind: number; release: { version: string } | null }
    expect(checked.phase).toBe('available')
    expect(checked.forceUpdate).toBe(false)
    expect(checked.versionsBehind).toBe(2)
    expect(checked.release?.version).toBe('9.9.9')

    await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'startUpdateDownload',
      args: {},
    })
    await streamTask
    expect(seenPhases).toContain('available')
    expect(seenPhases).toContain('ready')

    const prepared = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'preparedUpdate',
      args: { request: { version: '9.9.9' } },
    }) as { version: string; sha256: string; installerPath: string }
    expect(prepared.version).toBe('9.9.9')
    expect(prepared.sha256).toBe(digest)

    // Dismiss records deferred version cleanly.
    const dismissed = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'dismissUpdate',
      args: { request: { version: '9.9.9' } },
    }) as { dismissedVersion: string | null }
    expect(dismissed.dismissedVersion).toBe('9.9.9')

    await service.logout()
    const afterLogout = await service.updateState()
    expect(afterLogout.phase).toBe('idle')
    expect(afterLogout.release).toBeNull()
  })
})
