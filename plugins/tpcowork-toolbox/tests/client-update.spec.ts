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
import { ClientUpdateManager, extractInstallerVersion, type UpdateSession } from '../src/host/tpcoworkhub/updater.ts'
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

  it('drives checks exclusively from heartbeat updateSignal, avoids redundant /check calls, handles legacy servers & null signals, and resets idle on hasUpdate=false without erasing persisted warnings', async () => {
    const dir = await makeTempDir()
    const warningPath = join(dir, 'client-update-warning.json')
    const payload = Buffer.from('heartbeat-update-payload')
    let checkCalls = 0
    let serverForceUpdate = false
    let serverIsGray = false
    let serverVersion = '0.1.0-rc.85'

    const endpoint = await startMockUpdateServer((req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        checkCalls++
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          code: 200,
          data: {
            hasUpdate: true,
            forceUpdate: serverForceUpdate,
            versionsBehind: serverForceUpdate ? 4 : 1,
            release: {
              id: `rel-${serverVersion}`,
              version: serverVersion,
              platform: 'windows',
              arch: 'x64',
              fileName: `tpcowork-${serverVersion}.exe`,
              fileSize: payload.byteLength,
              sha256: sha256Hex(payload),
              releaseNotes: 'Heartbeat driven release',
              publishedAt: '2026-12-18T08:00:00Z',
              isGray: serverIsGray,
            },
          },
        }))
        return
      }
      res.statusCode = 404
      res.end()
    })

    const sessionKey = `${endpoint}\0u1`
    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => join(dir, 'pending-updates'),
      warningStatePath: () => warningPath,
    })
    managers.push(manager)
    manager.syncSession(sessionKey)

    // 1. updateSignal === null is silently ignored and does not trigger /check or change state.
    await manager.onHeartbeatAck({ serverTime: 1, nextIntervalSec: 60, updateSignal: null }, sessionKey)
    expect(checkCalls).toBe(0)
    expect(manager.getState().phase).toBe('idle')

    // 2. First real updateSignal with hasUpdate=true triggers /check once; identical subsequent heartbeats do 0 /check requests.
    await manager.onHeartbeatAck({
      serverTime: 2,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.85', forceUpdate: false, isGray: false },
    }, sessionKey)
    expect(checkCalls).toBe(1)
    expect(manager.getState().phase).toBe('available')
    expect(manager.getState().pendingForceOnNextOpen).toBe(false)

    // User dismisses normal update card; repeated identical heartbeat sends 0 HTTP /check requests.
    expect(manager.dismissUpdate('0.1.0-rc.85').dismissedVersion).toBe('0.1.0-rc.85')
    await manager.onHeartbeatAck({
      serverTime: 3,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.85', forceUpdate: false, isGray: false },
    }, sessionKey)
    expect(checkCalls).toBe(1)

    // 3. When forceUpdate eligibility flips false -> true, /check runs, switches to pendingForceOnNextOpen, and clears dismissedVersion.
    serverForceUpdate = true
    await manager.onHeartbeatAck({
      serverTime: 4,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.85', forceUpdate: true, isGray: false },
    }, sessionKey)
    expect(checkCalls).toBe(2)
    expect(manager.getState().forceUpdate).toBe(false)
    expect(manager.getState().pendingForceOnNextOpen).toBe(true)
    expect(manager.getState().dismissedVersion).toBeNull()

    // Visible UI acknowledges warning -> persisted on disk.
    await manager.acknowledgeForceUpdateWarning('0.1.0-rc.84')
    expect(JSON.parse(await readFile(warningPath, 'utf8')).warnedCurrentVersion).toBe('0.1.0-rc.84')

    // 4. Null updateSignal preserves state and does NOT clear persisted warning.
    await manager.onHeartbeatAck({ serverTime: 5, nextIntervalSec: 60, updateSignal: null }, sessionKey)
    expect(manager.getState().phase).toBe('available')
    expect(manager.getState().pendingForceOnNextOpen).toBe(true)
    expect(JSON.parse(await readFile(warningPath, 'utf8')).warnedCurrentVersion).toBe('0.1.0-rc.84')

    // 5. hasUpdate=false resets available/ready/error to idle within 1 heartbeat, but MUST NOT erase persisted warning.
    await manager.onHeartbeatAck({
      serverTime: 6,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: false, version: '', forceUpdate: false, isGray: false },
    }, sessionKey)
    expect(checkCalls).toBe(2)
    expect(manager.getState().phase).toBe('idle')
    expect(manager.getState().release).toBeNull()
    expect(JSON.parse(await readFile(warningPath, 'utf8')).warnedCurrentVersion).toBe('0.1.0-rc.84')

    // 6. Version/isGray change triggers /check again.
    serverVersion = '0.1.0-rc.86'
    serverIsGray = true
    serverForceUpdate = false
    await manager.onHeartbeatAck({
      serverTime: 7,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.86', forceUpdate: false, isGray: true },
    }, sessionKey)
    expect(checkCalls).toBe(3)
    expect(manager.getState().phase).toBe('available')
    expect(manager.getState().release?.isGray).toBe(true)

    // 7. Legacy SkillHub omitting updateSignal key falls back exactly once on the first heartbeat of a session.
    const legacyManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => join(dir, 'pending-updates'),
      warningStatePath: () => join(dir, 'legacy-warning.json'),
    })
    managers.push(legacyManager)
    legacyManager.syncSession(sessionKey)
    const callsBeforeLegacy = checkCalls
    await legacyManager.onHeartbeatAck({ serverTime: 10, nextIntervalSec: 60 }, sessionKey)
    expect(checkCalls).toBe(callsBeforeLegacy + 1)
    expect(legacyManager.getState().phase).toBe('available')
    await legacyManager.onHeartbeatAck({ serverTime: 11, nextIntervalSec: 60 }, sessionKey)
    expect(checkCalls).toBe(callsBeforeLegacy + 1)
  })

  it('implements Rhythm A across all boundaries: warns on first hit, stays unlocked same-day/manual, locks on reopen/relogin/cross-day, tracks currentVersion, and clears on upgrade or revocation', async () => {
    const dir = await makeTempDir()
    const pendingDir = join(dir, 'pending-updates')
    const warningPath = join(dir, 'client-update-warning.json')
    const payload = Buffer.alloc(32 * 1024, 0x5a)
    let releaseVersion = '0.1.0-rc.85'
    let serverForceUpdate = true
    let downloadCalls = 0

    const makeRelease = (version: string) => ({
      id: `rel-${version}`,
      version,
      platform: 'windows' as const,
      arch: 'x64',
      fileName: `tpcowork-${version}-win-x64.exe`,
      fileSize: payload.byteLength,
      sha256: sha256Hex(payload),
      releaseNotes: `Release ${version}`,
      publishedAt: '2026-12-18T08:00:00Z',
      isGray: false,
    })

    let downloadEntered!: () => void
    const enteredPromise = new Promise<void>(resolve => { downloadEntered = resolve })
    let releaseDownload!: () => void
    const holdPromise = new Promise<void>(resolve => { releaseDownload = resolve })

    const endpoint = await startMockUpdateServer(async (req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          code: 200,
          data: {
            hasUpdate: true,
            forceUpdate: serverForceUpdate,
            versionsBehind: serverForceUpdate ? 5 : 2,
            release: makeRelease(releaseVersion),
          },
        }))
        return
      }
      if (req.url?.endsWith('/download')) {
        downloadCalls++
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

    let currentTime = new Date(2026, 11, 18, 10, 0, 0).getTime()
    const sessionKey = `${endpoint}\0u1`

    // 1. First cold start on rc.80 with no warning file: lets user in with pendingForceOnNextOpen=true, 0 auto-downloads.
    const day1Manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.80', platform: 'windows', arch: 'x64' },
      pendingDir: () => pendingDir,
      warningStatePath: () => warningPath,
      now: () => currentTime,
      progressThrottleMs: 0,
    })
    managers.push(day1Manager)
    day1Manager.syncSession(sessionKey)
    await day1Manager.onHeartbeatAck({
      serverTime: currentTime,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.85', forceUpdate: true, isGray: false },
    }, sessionKey)

    expect(day1Manager.getState().phase).toBe('available')
    expect(day1Manager.getState().forceUpdate).toBe(false)
    expect(day1Manager.getState().pendingForceOnNextOpen).toBe(true)
    expect(day1Manager.getState().forceWarningAcknowledged).toBe(false)
    expect(downloadCalls).toBe(0)

    // Acknowledge visible warning -> writes client-update-warning.json & sets warnedInCurrentRunDay.
    const acked = await day1Manager.acknowledgeForceUpdateWarning('0.1.0-rc.80')
    expect(acked.forceWarningAcknowledged).toBe(true)
    const persisted = JSON.parse(await readFile(warningPath, 'utf8')) as { warnedCurrentVersion: string; warnedDate: string }
    expect(persisted.warnedCurrentVersion).toBe('0.1.0-rc.80')
    expect(persisted.warnedDate).toBe('2026-12-18')

    // User clicks "知道了" -> collapses card locally for this session.
    expect(day1Manager.dismissUpdate('0.1.0-rc.85').dismissedVersion).toBe('0.1.0-rc.85')

    // Boundary 2: same-day subsequent heartbeat (even with newer target rc.86) and manual check MUST NOT lock in same run.
    currentTime = new Date(2026, 11, 18, 15, 0, 0).getTime()
    releaseVersion = '0.1.0-rc.86'
    await day1Manager.onHeartbeatAck({
      serverTime: currentTime,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.86', forceUpdate: true, isGray: false },
    }, sessionKey)
    expect(day1Manager.getState().forceUpdate).toBe(false)
    expect(day1Manager.getState().pendingForceOnNextOpen).toBe(true)

    const manualSameDay = await day1Manager.checkForUpdates({ manual: true })
    expect(manualSameDay.forceUpdate).toBe(false)
    expect(manualSameDay.pendingForceOnNextOpen).toBe(true)
    expect(manualSameDay.dismissedVersion).toBeNull()
    expect(downloadCalls).toBe(0)

    // Re-login on same day resets session boundary and immediately locks (Boundary 2 relogin).
    day1Manager.syncSession(undefined)
    day1Manager.syncSession(sessionKey)
    await day1Manager.onHeartbeatAck({
      serverTime: currentTime,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.86', forceUpdate: true, isGray: false },
    }, sessionKey)
    await enteredPromise
    await vi.waitFor(() => expect(day1Manager.getState().phase).toBe('downloading'))
    expect(day1Manager.getState().forceUpdate).toBe(true)
    expect(day1Manager.getState().pendingForceOnNextOpen).toBe(false)
    expect(day1Manager.dismissUpdate('0.1.0-rc.86').dismissedVersion).toBeNull()
    expect((await day1Manager.cancelUpdateDownload({ discard: true })).phase).toBe('downloading')
    releaseDownload()
    await vi.waitFor(() => expect(day1Manager.getState().phase).toBe('ready'))

    // Boundary 5: if admin withdraws forceUpdate (server returns forceUpdate=false for formal release), warning file is cleared and lock releases.
    serverForceUpdate = false
    await day1Manager.onHeartbeatAck({
      serverTime: currentTime,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.86', forceUpdate: false, isGray: false },
    }, sessionKey)
    expect(day1Manager.getState().forceUpdate).toBe(false)
    expect(day1Manager.getState().pendingForceOnNextOpen).toBe(false)
    await expect(readFile(warningPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    // Re-seed warning on rc.80 and verify Boundary 1: upgrading to rc.85 automatically clears old rc.80 warning record.
    await writeFile(warningPath, JSON.stringify({ warnedCurrentVersion: '0.1.0-rc.80', warnedAt: currentTime, warnedDate: '2026-12-18' }))
    serverForceUpdate = true
    releaseVersion = '0.1.0-rc.87'
    const upgradedManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.85', platform: 'windows', arch: 'x64' },
      pendingDir: () => pendingDir,
      warningStatePath: () => warningPath,
      now: () => currentTime,
    })
    managers.push(upgradedManager)
    upgradedManager.syncSession(sessionKey)
    await upgradedManager.onHeartbeatAck({
      serverTime: currentTime,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: '0.1.0-rc.87', forceUpdate: true, isGray: false },
    }, sessionKey)
    expect(upgradedManager.getState().forceUpdate).toBe(false)
    expect(upgradedManager.getState().pendingForceOnNextOpen).toBe(true)
    await expect(readFile(warningPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('activates forceUpdate on cross-day heartbeat when app stays open overnight after Day 1 warning', async () => {
    const dir = await makeTempDir()
    const pendingDir = join(dir, 'pending-updates')
    const warningPath = join(dir, 'client-update-warning.json')
    const payload = Buffer.from('overnight-force-installer-bytes')
    const release = {
      id: 'rel-force-day2',
      version: '0.1.0-rc.89',
      platform: 'windows' as const,
      arch: 'x64',
      fileName: 'tpcowork-0.1.0-rc.89-win-x64.exe',
      fileSize: payload.byteLength,
      sha256: sha256Hex(payload),
      releaseNotes: '跨日自动更新版本',
      publishedAt: '2026-12-17T23:56:00Z',
      isGray: false,
    }
    let currentTime = new Date(2026, 11, 17, 23, 50, 0).getTime()
    let signalUpdate = false
    let downloadCalls = 0
    const endpoint = await startMockUpdateServer((req, res) => {
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ hasUpdate: signalUpdate, forceUpdate: signalUpdate, versionsBehind: signalUpdate ? 5 : 0, release: signalUpdate ? release : null }))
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

    const sessionKey = `${endpoint}\0u1`
    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => pendingDir,
      warningStatePath: () => warningPath,
      now: () => currentTime,
    })
    managers.push(manager)
    manager.syncSession(sessionKey)

    // 1. Day 1 (23:50) initial heartbeat has no update.
    await manager.onHeartbeatAck({
      serverTime: currentTime,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: false, version: '', forceUpdate: false, isGray: false },
    }, sessionKey)
    expect(manager.getState().phase).toBe('idle')

    // 2. Day 1 (23:56) update arrives -> shows warning card, user sees it and dismisses for Day 1.
    currentTime = new Date(2026, 11, 17, 23, 56, 0).getTime()
    signalUpdate = true
    await manager.onHeartbeatAck({
      serverTime: currentTime,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: release.version, forceUpdate: true, isGray: false },
    }, sessionKey)
    expect(manager.getState().phase).toBe('available')
    expect(manager.getState().forceUpdate).toBe(false)
    expect(manager.getState().pendingForceOnNextOpen).toBe(true)
    expect(downloadCalls).toBe(0)

    await manager.acknowledgeForceUpdateWarning('0.1.0-rc.84')
    expect(manager.dismissUpdate(release.version).dismissedVersion).toBe(release.version)

    // 3. Cross midnight to Day 2 (00:02) while app stayed open -> next heartbeat crosses day, locks & downloads!
    currentTime = new Date(2026, 11, 18, 0, 2, 0).getTime()
    await manager.onHeartbeatAck({
      serverTime: currentTime,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: release.version, forceUpdate: true, isGray: false },
    }, sessionKey)
    await vi.waitFor(() => expect(manager.getState().phase).toBe('ready'))
    expect(manager.getState().forceUpdate).toBe(true)
    expect(manager.getState().pendingForceOnNextOpen).toBe(false)
    expect(manager.getState().dismissedVersion).toBeNull()
    expect(downloadCalls).toBe(1)
  })

  it('never activates forceUpdate for gray releases and never deletes existing formal warning records', async () => {
    const dir = await makeTempDir()
    const warningPath = join(dir, 'client-update-warning.json')
    await writeFile(warningPath, JSON.stringify({ warnedCurrentVersion: '0.1.0-rc.84', warnedAt: 1766000000000, warnedDate: '2026-12-17' }))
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
      pendingDir: () => join(dir, 'pending-updates'),
      warningStatePath: () => warningPath,
    })
    managers.push(manager)

    const checked = await manager.checkForUpdates({ manual: false, entryBoundary: true })
    expect(checked.phase).toBe('available')
    expect(checked.forceUpdate).toBe(false)
    expect(checked.pendingForceOnNextOpen).toBe(false)
    expect(checked.versionsBehind).toBe(6)
    expect(checked.release?.isGray).toBe(true)
    expect(downloadCalls).toBe(0)
    // Formal warning record must remain untouched after gray check.
    expect(JSON.parse(await readFile(warningPath, 'utf8')).warnedCurrentVersion).toBe('0.1.0-rc.84')
  })

  it('skips download in 0s when warning-day downloaded installer is cached, supports Range resume on reopen, and degrades safely on corrupt warning files', async () => {
    const dir = await makeTempDir()
    const pendingDir = join(dir, 'pending-updates')
    const warningPath = join(dir, 'client-update-warning.json')
    await writeFile(warningPath, '{corrupted-json')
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

    const sessionKey = `${endpoint}\0u1`
    // 1. Corrupt warning file is treated safely as unwarned (pendingForceOnNextOpen=true).
    const firstManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => pendingDir,
      warningStatePath: () => warningPath,
      progressThrottleMs: 0,
    })
    managers.push(firstManager)
    firstManager.syncSession(sessionKey)
    await firstManager.onHeartbeatAck({
      serverTime: 1,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: release.version, forceUpdate: true, isGray: false },
    }, sessionKey)
    expect(firstManager.getState().forceUpdate).toBe(false)
    expect(firstManager.getState().pendingForceOnNextOpen).toBe(true)

    // User acknowledges warning and starts download on Day 1, which drops mid-stream.
    await firstManager.acknowledgeForceUpdateWarning('0.1.0-rc.84')
    const unsubDrop = firstManager.subscribe(state => {
      if (state.phase === 'downloading' && state.downloadedBytes >= 16 * 1024) {
        dropConnection()
        unsubDrop()
      }
    })
    await firstManager.startUpdateDownload()
    await vi.waitFor(() => expect(firstManager.getState().phase).toBe('error'))
    expect(firstManager.getState().downloadedBytes).toBe(16 * 1024)

    // 2. User reopens app -> hits entryBoundary + persisted warning -> auto-resumes via Range 206 and finishes!
    const reopenResumeManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => pendingDir,
      warningStatePath: () => warningPath,
      progressThrottleMs: 0,
    })
    managers.push(reopenResumeManager)
    reopenResumeManager.syncSession(sessionKey)
    await reopenResumeManager.onHeartbeatAck({
      serverTime: 2,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: release.version, forceUpdate: true, isGray: false },
    }, sessionKey)
    await vi.waitFor(() => expect(reopenResumeManager.getState().phase).toBe('ready'))
    expect(reopenResumeManager.getState().forceUpdate).toBe(true)
    expect(rangeHeaders).toEqual([undefined, `bytes=${String(16 * 1024)}-`])

    // 3. Reopening again when installer is already verified jumps straight to ready with 0 downloads!
    const cachedDownloadsBefore = attempt
    const cachedManager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1', userId: 'u1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.84', platform: 'windows', arch: 'x64' },
      pendingDir: () => pendingDir,
      warningStatePath: () => warningPath,
    })
    managers.push(cachedManager)
    cachedManager.syncSession(sessionKey)
    await cachedManager.onHeartbeatAck({
      serverTime: 3,
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: true, version: release.version, forceUpdate: true, isGray: false },
    }, sessionKey)
    const cachedReady = cachedManager.getState()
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
      if (req.url === '/tpcoworkapi/client/heartbeat') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          code: 200,
          data: {
            serverTime: Date.now(),
            nextIntervalSec: 60,
            updateSignal: { hasUpdate: true, version: release.version, forceUpdate: true, isGray: false },
          },
        }))
        return true
      }
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        if (req.headers.authorization !== `Bearer ${secret}`) { res.statusCode = 401; res.end(); return true }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ code: 200, data: { hasUpdate: true, forceUpdate: true, versionsBehind: 4, release } }))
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

    // Heartbeat piggyback drives initial check into Rhythm A warning state (pendingForceOnNextOpen=true, forceUpdate=false).
    await vi.waitFor(async () => {
      const s = await service.updateState()
      expect(s.phase).toBe('available')
      expect(s.pendingForceOnNextOpen).toBe(true)
    })

    const acked = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'acknowledgeForceUpdateWarning',
      args: { request: {} },
    }) as { forceWarningAcknowledged?: boolean }
    expect(acked.forceWarningAcknowledged).toBe(true)

    const checked = await ctx.typertGateway.invoke({
      peer: ownerPeer(ctx),
      namespace: 'toolboxTpcoworkHub',
      method: 'checkForUpdates',
      args: { request: { manual: true } },
    }) as { phase: string; forceUpdate: boolean; versionsBehind: number; pendingForceOnNextOpen?: boolean; release: { version: string } | null }
    expect(checked.phase).toBe('available')
    expect(checked.forceUpdate).toBe(false)
    expect(checked.pendingForceOnNextOpen).toBe(true)
    expect(checked.versionsBehind).toBe(4)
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

  it('extracts comparable installer versions while stripping platform and packaging tags', () => {
    expect(extractInstallerVersion('rel-90-tpcowork-0.1.0-rc.90-win-x64-unsigned.exe')).toBe('0.1.0-rc.90')
    expect(extractInstallerVersion('rel-90-tpcowork-0.1.0-rc.90-win-x64-unsigned.exe.part')).toBe('0.1.0-rc.90')
    expect(extractInstallerVersion('rel-89-tpcowork-0.1.0-rc.89.exe')).toBe('0.1.0-rc.89')
    expect(extractInstallerVersion('rel-91-tpcowork-0.1.0-rc.91-win-x64-unsigned.exe')).toBe('0.1.0-rc.91')
    expect(extractInstallerVersion('rel-90-tpcowork-0.1.0-rc.90.20261222.1.1-win-x64.exe')).toBe('0.1.0-rc.90.20261222.1.1')
    expect(extractInstallerVersion('tpcowork-0.1.0-win-x64.exe')).toBe('0.1.0')
    expect(extractInstallerVersion('tpcowork-linux-0.1.0-rc.90-x64.deb')).toBe('0.1.0-rc.90')
    expect(extractInstallerVersion('tpcowork-0.1.0-rc.90-arm64.dmg')).toBe('0.1.0-rc.90')
    expect(extractInstallerVersion('tpcowork-0.1.0-rc.90.win.x64.exe')).toBe('0.1.0-rc.90')
    expect(extractInstallerVersion('rel-0.1.0-rc.91-tpcowork-0.1.0-rc.90-win.exe')).toBe('0.1.0-rc.90')
    expect(extractInstallerVersion('rel-80-old.exe')).toBeNull()
    expect(extractInstallerVersion('notes.txt')).toBeNull()
  })

  it('cleans <= currentVersion stale installers on syncSession while keeping newer packages', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'rel-90-tpcowork-0.1.0-rc.90-win-x64-unsigned.exe'), Buffer.from('rc90'))
    await writeFile(join(dir, 'rel-89-tpcowork-0.1.0-rc.89.exe'), Buffer.from('rc89'))
    await writeFile(join(dir, 'rel-89-tpcowork-0.1.0-rc.89.exe.part'), Buffer.from('rc89-part'))
    await writeFile(join(dir, 'rel-91-tpcowork-0.1.0-rc.91-win-x64-unsigned.exe'), Buffer.from('rc91'))
    await writeFile(join(dir, 'rel-80-old.exe'), Buffer.from('unversioned'))
    await writeFile(join(dir, 'keep-me.txt'), Buffer.from('unrelated'))

    const logs: Array<{ level: string; event: string; data?: Record<string, unknown> }> = []
    const manager = new ClientUpdateManager({
      getSession: async () => undefined,
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.90', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      log: (level, event, _msg, data) => { logs.push({ level, event, data }) },
    })
    managers.push(manager)

    manager.syncSession('https://hub.example\0u1')
    await vi.waitFor(async () => {
      expect((await readdir(dir)).sort()).toEqual([
        'keep-me.txt',
        'rel-80-old.exe',
        'rel-91-tpcowork-0.1.0-rc.91-win-x64-unsigned.exe',
      ])
    })
    expect(logs.some(entry => entry.level === 'info' && entry.event === 'update.pending.cleaned' && entry.data?.removedCount === 3 && entry.data?.maxVersionInclusive === '0.1.0-rc.90')).toBe(true)
  })

  it('cleans <= currentVersion on heartbeat hasUpdate=false without deleting newer packages during rollout windows', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'rel-90-tpcowork-0.1.0-rc.90-win-x64-unsigned.exe'), Buffer.from('rc90'))
    await writeFile(join(dir, 'rel-89-tpcowork-0.1.0-rc.89.exe.part'), Buffer.from('rc89-part'))
    await writeFile(join(dir, 'rel-91-tpcowork-0.1.0-rc.91-win-x64-unsigned.exe'), Buffer.from('rc91'))

    const manager = new ClientUpdateManager({
      getSession: async () => undefined,
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.90', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
    })
    managers.push(manager)

    // Seed session directly via onHeartbeatAck with hasUpdate=false after placing fresh files.
    await manager.onHeartbeatAck({
      serverTime: Date.now(),
      nextIntervalSec: 60,
      updateSignal: { hasUpdate: false, version: '', forceUpdate: false, isGray: false },
    }, 'https://hub.example\0u1')
    expect((await readdir(dir)).sort()).toEqual(['rel-91-tpcowork-0.1.0-rc.91-win-x64-unsigned.exe'])
  })

  it('clears all stale installers when checkForUpdates confirms up-to-date', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'rel-90-tpcowork-0.1.0-rc.90-win-x64-unsigned.exe'), Buffer.from('rc90'))
    await writeFile(join(dir, 'rel-91-tpcowork-0.1.0-rc.91-win-x64-unsigned.exe'), Buffer.from('rc91'))
    await writeFile(join(dir, 'rel-80-old.exe'), Buffer.from('old'))
    await writeFile(join(dir, 'rel-80-old.exe.part'), Buffer.from('part'))
    await writeFile(join(dir, 'other.deb'), Buffer.from('deb'))
    await writeFile(join(dir, 'other.dmg'), Buffer.from('dmg'))
    await writeFile(join(dir, 'keep-me.txt'), Buffer.from('unrelated'))

    const endpoint = await startMockUpdateServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 200, data: { hasUpdate: false, release: null } }))
    })
    const logs: Array<{ event: string; data?: Record<string, unknown> }> = []
    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.90', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      log: (_level, event, _msg, data) => { logs.push({ event, data }) },
    })
    managers.push(manager)

    const result = await manager.checkForUpdates({ manual: true })
    expect(result.phase).toBe('idle')
    expect(result.upToDateNotice).toBe(true)
    expect(await readdir(dir)).toEqual(['keep-me.txt'])
    expect(logs.some(entry => entry.event === 'update.pending.cleaned' && entry.data?.removedCount === 6 && entry.data?.maxVersionInclusive === undefined)).toBe(true)
  })

  it('cleans obsolete installers and logs update.download.reused when reusing a verified cached package', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('cached-rc91-bytes')
    const release = {
      id: 'rel-91',
      version: '0.1.0-rc.91',
      platform: 'windows' as const,
      arch: 'x64',
      fileName: 'tpcowork-0.1.0-rc.91-win-x64-unsigned.exe',
      fileSize: payload.byteLength,
      sha256: sha256Hex(payload),
      releaseNotes: 'Cached release',
      publishedAt: null,
      isGray: false,
    }
    const finalName = buildInstallerFileName(release.id, release.fileName)
    await writeFile(join(dir, finalName), payload)
    await writeFile(join(dir, 'rel-89-tpcowork-0.1.0-rc.89.exe'), Buffer.from('old-89'))
    await writeFile(join(dir, 'rel-90-tpcowork-0.1.0-rc.90-win-x64-unsigned.exe.part'), Buffer.from('old-90-part'))

    const endpoint = await startMockUpdateServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 200, data: { hasUpdate: true, forceUpdate: false, release } }))
    })
    const logs: Array<{ level: string; event: string; data?: Record<string, unknown> }> = []
    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token: 'tok-1' }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.90', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      log: (level, event, _msg, data) => { logs.push({ level, event, data }) },
    })
    managers.push(manager)

    const reused = await manager.checkForUpdates({ manual: false })
    expect(reused.phase).toBe('ready')
    expect(await readdir(dir)).toEqual([finalName])
    expect(logs).toContainEqual({
      level: 'info',
      event: 'update.download.reused',
      data: {
        currentVersion: '0.1.0-rc.90',
        releaseVersion: '0.1.0-rc.91',
        releaseId: 'rel-91',
        forceUpdate: false,
      },
    })
    expect(logs.some(entry => entry.event === 'update.pending.cleaned' && entry.data?.removedCount === 2)).toBe(true)
  })

  it('skips cleanup during downloading/verifying/installing and ignores subdirectories or symlinked pendingDir', async () => {
    const root = await makeTempDir()
    const pendingDir = join(root, 'pending-updates')
    const outsideDir = join(root, 'outside')
    const nestedDir = join(pendingDir, 'nested.exe')
    await mkdir(nestedDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(nestedDir, 'inner.exe'), Buffer.from('nested'))
    await writeFile(join(pendingDir, 'rel-89-tpcowork-0.1.0-rc.89.exe'), Buffer.from('rc89'))
    const outsideFile = join(outsideDir, 'rel-89-outside.exe')
    await writeFile(outsideFile, Buffer.from('outside'))

    const manager = new ClientUpdateManager({
      getSession: async () => undefined,
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.90', platform: 'windows', arch: 'x64' },
      pendingDir: () => pendingDir,
    })
    managers.push(manager)

    for (const busyPhase of ['downloading', 'verifying', 'installing'] as const) {
      ;(manager as unknown as { state: { phase: string } }).state.phase = busyPhase
      expect(await manager.cleanupPendingInstallers({ maxVersionInclusive: '0.1.0-rc.90' })).toBe(0)
      expect((await readdir(pendingDir)).sort()).toEqual(['nested.exe', 'rel-89-tpcowork-0.1.0-rc.89.exe'])
    }

    ;(manager as unknown as { state: { phase: string } }).state.phase = 'idle'
    expect(await manager.cleanupPendingInstallers({ maxVersionInclusive: '0.1.0-rc.90' })).toBe(1)
    expect(await readdir(pendingDir)).toEqual(['nested.exe'])
    expect(await readdir(nestedDir)).toEqual(['inner.exe'])

    const symlinkDir = join(root, 'linked-pending')
    await symlink(outsideDir, symlinkDir)
    const symlinkManager = new ClientUpdateManager({
      getSession: async () => undefined,
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-1', appVersion: '0.1.0-rc.90', platform: 'windows', arch: 'x64' },
      pendingDir: () => symlinkDir,
    })
    managers.push(symlinkManager)
    expect(await symlinkManager.cleanupPendingInstallers()).toBe(0)
    expect(await readdir(outsideDir)).toEqual(['rel-89-outside.exe'])
  })

  it('includes deviceId, appVersion, platform, and arch in ToolboxTpcoworkHub diagnosticSnapshot', async () => {
    const { service } = await hubFixture()
    const snapshot = service.diagnosticSnapshot()
    expect(snapshot).toHaveProperty('deviceId')
    expect(typeof snapshot.deviceId).toBe('string')
    expect((snapshot.deviceId as string).length).toBeGreaterThan(0)
    expect(snapshot).toHaveProperty('appVersion')
    expect(snapshot).toHaveProperty('platform')
    expect(snapshot).toHaveProperty('arch')
    expect(typeof snapshot.platform).toBe('string')
    expect(typeof snapshot.arch).toBe('string')
  })

  it('sends X-Request-Id and logs server X-Request-Id, durationMs, httpStatus, and bounded redacted error summaries on check and download failures', async () => {
    const dir = await makeTempDir()
    const payload = Buffer.from('installer-payload-trace')
    const release = {
      id: 'rel-trace',
      version: '0.1.0-rc.99',
      platform: 'windows' as const,
      arch: 'x64',
      fileName: 'tpcowork-0.1.0-rc.99-win-x64.exe',
      fileSize: payload.byteLength,
      sha256: sha256Hex(payload),
      releaseNotes: 'Trace test',
      publishedAt: '2026-12-25T00:00:00Z',
      isGray: false,
    }

    let checkFail = true
    const seenHeaders: Array<{ path: string; reqId: string | string[] | undefined }> = []
    const token = 'eyJhbGciOiJIUzI1NiJ9.updater-secret-token-123456'
    const endpoint = await startMockUpdateServer((req, res) => {
      seenHeaders.push({ path: req.url ?? '', reqId: req.headers['x-request-id'] })
      if (req.url?.startsWith('/tpcoworkapi/client-releases/check')) {
        if (checkFail) {
          res.writeHead(502, {
            'Content-Type': 'application/json',
            'X-Request-Id': 'srv-upd-check-502',
          })
          res.end(JSON.stringify({
            code: 'RELEASE_UPSTREAM_502',
            message: `Mirror error with Bearer ${token}`,
            traceId: 'trace-upd-check',
            extraRaw: 'SHOULD_NOT_LOG_EXTRA',
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 200, data: { hasUpdate: true, release } }))
        return
      }
      if (req.url === `/tpcoworkapi/client-releases/${release.id}/download`) {
        res.writeHead(500, {
          'Content-Type': 'application/json',
          'X-Request-Id': 'srv-upd-dl-500',
        })
        res.end(JSON.stringify({
          code: 'STORAGE_ERR',
          message: `Object store failed sk-secret1234567890123456`,
          ignoredBody: 'SHOULD_NOT_LOG_DL_EXTRA',
        }))
        return
      }
      res.statusCode = 404
      res.end()
    })

    const updateLogs: Array<{ level: string; event: string; msg: string; data?: Record<string, unknown> }> = []
    const manager = new ClientUpdateManager({
      getSession: async () => ({ endpoint, token }),
      onUnauthorized: async () => {},
      clientMetadata: { deviceId: 'dev-trace', appVersion: '0.1.0-rc.96', platform: 'windows', arch: 'x64' },
      pendingDir: () => dir,
      log: (level, event, msg, data) => { updateLogs.push({ level, event, msg, ...(data ? { data } : {}) }) },
    })
    managers.push(manager)

    // 1. /check HTTP 502
    const failedCheck = await manager.checkForUpdates({ manual: true })
    expect(failedCheck.phase).toBe('error')
    expect(failedCheck.error).toBe('server-error')
    expect(seenHeaders[0]?.reqId).toMatch(/^[A-Za-z0-9._-]{8,64}$/)
    const checkLog = updateLogs.find(item => item.event === 'update.check.http_failed')
    expect(checkLog).toBeDefined()
    expect(checkLog?.msg).toContain('requestId=srv-upd-check-502')
    expect(checkLog?.msg).toContain('durationMs=')
    expect(checkLog?.msg).toContain('serverCode=RELEASE_UPSTREAM_502')
    expect(checkLog?.msg).not.toContain(token)
    expect(checkLog?.msg).not.toContain('SHOULD_NOT_LOG_EXTRA')
    expect(checkLog?.data).toMatchObject({
      httpStatus: 502,
      requestId: 'srv-upd-check-502',
      traceId: 'trace-upd-check',
      serverCode: 'RELEASE_UPSTREAM_502',
    })
    expect(typeof checkLog?.data?.durationMs).toBe('number')

    // 2. /check succeeds -> /download HTTP 500
    checkFail = false
    expect((await manager.checkForUpdates({ manual: true })).phase).toBe('available')
    await manager.startUpdateDownload()
    await vi.waitFor(() => expect(manager.getState().phase).toBe('error'))
    expect(seenHeaders.at(-1)?.reqId).toMatch(/^[A-Za-z0-9._-]{8,64}$/)
    const dlLog = updateLogs.find(item => item.event === 'update.download.failed')
    expect(dlLog).toBeDefined()
    expect(dlLog?.msg).toContain('requestId=srv-upd-dl-500')
    expect(dlLog?.msg).toContain('status=500')
    expect(dlLog?.msg).toContain('durationMs=')
    expect(dlLog?.msg).toContain('serverCode=STORAGE_ERR')
    expect(dlLog?.msg).not.toContain('sk-secret1234567890123456')
    expect(dlLog?.msg).not.toContain('SHOULD_NOT_LOG_DL_EXTRA')
    expect(dlLog?.data).toMatchObject({
      httpStatus: 500,
      requestId: 'srv-upd-dl-500',
      serverCode: 'STORAGE_ERR',
    })
    expect(typeof dlLog?.data?.durationMs).toBe('number')
  })
})
