/** Host-side TP Cowork client update state machine, resumable downloader, and SHA-256 verifier. */
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { ClientReleaseInfo, ClientUpdateState, PreparedClientUpdate } from '../../contracts/tpcoworkhub.ts'
import { buildClientHeaders, type ClientMetadata } from './client-metadata.ts'
import { TpcoworkHubError } from './errors.ts'
import { hubApiUrl } from './hub-url.ts'
import { remoteCount } from './protocol.ts'
import {
  extractServerErrorSummary,
  readBoundedErrorSummary,
  REQUEST_ID_HEADER,
  resolveClientRequestId,
  resolveResponseRequestId,
} from './request-trace.ts'
import { isNewerVersion, tryCompareSemVer } from './semver.ts'
import {
  buildInstallerFileName,
  expectedExtensionForPlatform,
  isPathContainedInDir,
  SHA256_HEX_PATTERN,
  sha256Equal,
  streamSha256File,
  toNodePlatform,
  verifyPreparedInstaller,
} from './update-paths.ts'

const INSTALLER_OR_PART_PATTERN = /\.(?:exe|deb|dmg|part)$/iu
const NON_VERSION_FILENAME_TOKENS = new Set([
  'win', 'win32', 'win64', 'windows',
  'linux', 'mac', 'macos', 'darwin',
  'x64', 'x86', 'x86_64', 'amd64', 'arm64', 'aarch64', 'ia32',
  'unsigned', 'signed', 'setup', 'installer', 'deb', 'dmg', 'exe',
])

/** Extract a comparable SemVer version from an installer or `.part` filename, stripping platform/packaging tags. */
export function extractInstallerVersion(fileName: string): string | null {
  if (typeof fileName !== 'string' || !INSTALLER_OR_PART_PATTERN.test(fileName)) return null
  const stem = fileName.replace(/\.part$/iu, '').replace(/\.(?:exe|deb|dmg)$/iu, '')
  const corePattern = /(?:^|[^0-9.])v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))/gu
  let lastCore: { value: string; end: number } | null = null
  for (const match of stem.matchAll(corePattern)) {
    if (match[1] && match.index !== undefined) {
      lastCore = { value: match[1], end: match.index + match[0].length }
    }
  }
  if (!lastCore) return null
  const remainder = stem.slice(lastCore.end)
  const suffixMatch = /^-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)/u.exec(remainder)
  if (!suffixMatch?.[1]) return lastCore.value
  const rawSuffixParts = suffixMatch[1].split('-')
  const keptSuffixParts: string[] = []
  for (const part of rawSuffixParts) {
    if (!part) break
    if (NON_VERSION_FILENAME_TOKENS.has(part.toLowerCase())) break
    const dotParts = part.split('.')
    const keptDotParts: string[] = []
    let hitToken = false
    for (const dotPart of dotParts) {
      if (!dotPart) { hitToken = true; break }
      if (NON_VERSION_FILENAME_TOKENS.has(dotPart.toLowerCase())) { hitToken = true; break }
      keptDotParts.push(dotPart)
    }
    if (keptDotParts.length > 0) keptSuffixParts.push(keptDotParts.join('.'))
    if (hitToken) break
  }
  return keptSuffixParts.length > 0 ? `${lastCore.value}-${keptSuffixParts.join('-')}` : lastCore.value
}

export const PROGRESS_THROTTLE_MS = 200
export const CHECK_TIMEOUT_MS = 15_000
export const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000
export const MAX_INSTALLER_BYTES = 2 * 1024 * 1024 * 1024

/** Format a Unix timestamp in milliseconds as the host machine's local calendar day (`YYYY-MM-DD`). */
export function formatLocalCalendarDate(timestampMs: number): string {
  const date = new Date(timestampMs)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(year)}-${month}-${day}`
}

export interface UpdateSession {
  readonly endpoint: string
  readonly token: string
  readonly userId?: string
}

export interface UpdateLogger {
  (level: 'debug' | 'info' | 'warn' | 'error', event: string, msg: string, data?: Record<string, unknown>, error?: unknown): void
}

export interface ClientUpdateManagerOptions {
  readonly getSession: () => Promise<UpdateSession | undefined>
  readonly getSecrets?: () => readonly string[]
  readonly onUnauthorized: (token: string, endpoint: string) => Promise<void>
  readonly clientMetadata: ClientMetadata
  readonly pendingDir: () => string
  readonly warningStatePath?: () => string
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly localDate?: (timestampMs: number) => string
  readonly log?: UpdateLogger
  readonly progressThrottleMs?: number
  readonly checkTimeoutMs?: number
  readonly downloadIdleTimeoutMs?: number
}

interface PersistedForceWarning {
  readonly warnedCurrentVersion: string
  readonly warnedAt: number
  readonly warnedDate: string
}

const persistedWarningSchema = z.object({
  warnedCurrentVersion: z.string().trim().min(1).max(64),
  warnedAt: z.number().finite().nonnegative(),
  warnedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
})

const heartbeatUpdateSignalSchema = z.object({
  hasUpdate: z.boolean(),
  version: z.string().trim().max(64).nullish().transform(value => value ?? ''),
  forceUpdate: z.boolean().nullish().transform(value => Boolean(value)),
  isGray: z.boolean().nullish().transform(value => Boolean(value)),
})

const releaseIdSchema = z.union([
  z.string().trim().min(1).max(200),
  z.number().int().nonnegative().safe().transform(String),
])

const remoteReleaseSchema = z.object({
  id: releaseIdSchema,
  version: z.string().trim().min(1).max(64),
  platform: z.enum(['windows', 'linux', 'macos']),
  arch: z.string().trim().min(1).max(32),
  fileName: z.string().trim().min(1).max(255),
  fileSize: remoteCount.refine(size => size > 0 && size <= MAX_INSTALLER_BYTES, 'Invalid release fileSize'),
  sha256: z.string().trim().transform(value => value.toLowerCase()).refine(value => SHA256_HEX_PATTERN.test(value), 'Invalid release sha256'),
  releaseNotes: z.string().nullish().transform(value => value ?? ''),
  publishedAt: z.union([z.number(), z.string()]).nullish().transform(value => value ?? null),
  isGray: z.boolean().nullish().transform(value => Boolean(value)),
})

const checkResponseSchema = z.object({
  hasUpdate: z.boolean(),
  forceUpdate: z.boolean().nullish().transform(value => Boolean(value)),
  versionsBehind: remoteCount.nullish().transform(value => value ?? 0),
  release: remoteReleaseSchema.nullable().optional(),
})

function computePercent(downloaded: number, total: number, maxBeforeDone = 99): number {
  if (total <= 0) return 0
  const raw = Math.floor((downloaded / total) * 100)
  return Math.max(0, Math.min(maxBeforeDone, raw))
}

function parseContentRangeStart(header: string | null): number | null {
  if (!header) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/iu.exec(header.trim())
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null
  return start
}

function mapHttpErrorCode(status: number): string {
  if (status === 404 || status === 405) return 'unsupported'
  if (status === 408) return 'timeout'
  if (status >= 500) return 'server-error'
  return 'remote-rejected'
}

function cloneState(state: ClientUpdateState): ClientUpdateState {
  return {
    ...state,
    release: state.release ? { ...state.release } : null,
  }
}

/** Own heartbeat-driven update checks, Rhythm A warning persistence, resumable Range downloads, and SHA-256 verification. */
export class ClientUpdateManager {
  private state: ClientUpdateState
  private readonly listeners = new Set<(state: ClientUpdateState) => void>()
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly localDate: (timestampMs: number) => string
  private readonly progressThrottleMs: number
  private readonly checkTimeoutMs: number
  private readonly downloadIdleTimeoutMs: number

  private activeSessionKey: string | undefined
  private disposed = false
  private lastActiveDate: string | null = null
  private firstSignalProcessed = false
  private lastSignalForceEligible: boolean | null = null
  private warnedInCurrentRunDay: string | null = null
  private warningLoaded = false
  private warningLoadPromise: Promise<void> | undefined
  private warningRecord: PersistedForceWarning | null = null
  private warningIoTail: Promise<void> = Promise.resolve()

  private checkInFlight: { promise: Promise<ClientUpdateState>; manual: boolean } | undefined
  private checkAbort: AbortController | undefined

  private downloadGeneration = 0
  private downloadAbort: AbortController | undefined
  private downloadTask: Promise<void> | undefined
  private lastProgressPublishAt = 0

  constructor(private readonly options: ClientUpdateManagerOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? (() => Date.now())
    this.localDate = options.localDate ?? formatLocalCalendarDate
    this.progressThrottleMs = options.progressThrottleMs ?? PROGRESS_THROTTLE_MS
    this.checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS
    this.downloadIdleTimeoutMs = options.downloadIdleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS
    this.state = this.createIdleState()
  }

  private createIdleState(): ClientUpdateState {
    return {
      phase: 'idle',
      currentVersion: this.options.clientMetadata.appVersion ?? '',
      platform: this.options.clientMetadata.platform,
      arch: this.options.clientMetadata.arch,
      release: null,
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      error: null,
      dismissedVersion: null,
      checkedAt: null,
      upToDateNotice: false,
      forceUpdate: false,
      versionsBehind: 0,
      pendingForceOnNextOpen: false,
      forceWarningAcknowledged: false,
    }
  }

  private collectSecrets(token?: string): string[] {
    const secrets = new Set<string>()
    for (const value of this.options.getSecrets?.() ?? []) {
      if (value) secrets.add(value)
    }
    if (token) secrets.add(token)
    return [...secrets]
  }

  private isNewCalendarDay(timestampMs = this.now()): boolean {
    return this.lastActiveDate !== null && this.localDate(timestampMs) > this.lastActiveDate
  }

  private recordActiveDay(timestampMs: number): void {
    const day = this.localDate(timestampMs)
    if (this.lastActiveDate === null || day > this.lastActiveDate) {
      this.lastActiveDate = day
    }
  }

  private async ensureWarningLoaded(currentVersion: string): Promise<void> {
    if (!this.warningLoaded) {
      if (!this.warningLoadPromise) {
        this.warningLoadPromise = this.loadPersistedWarningFromDisk().finally(() => {
          this.warningLoadPromise = undefined
        })
      }
      await this.warningLoadPromise
    }
    if (currentVersion && this.warningRecord && this.warningRecord.warnedCurrentVersion !== currentVersion) {
      await this.clearPersistedWarning()
    }
  }

  private async loadPersistedWarningFromDisk(): Promise<void> {
    const filePath = this.options.warningStatePath?.()
    if (!filePath) {
      this.warningLoaded = true
      return
    }
    try {
      const stat = await lstat(filePath)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        this.warningRecord = null
        this.warningLoaded = true
        await rm(filePath, { force: true }).catch(() => undefined)
        return
      }
      const rawText = await readFile(filePath, 'utf8')
      const parsed = persistedWarningSchema.safeParse(JSON.parse(rawText))
      if (parsed.success) {
        if (!this.warningLoaded) this.warningRecord = parsed.data
      } else {
        this.warningRecord = null
        await rm(filePath, { force: true }).catch(() => undefined)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        this.options.log?.('debug', 'update.warning.read_failed', 'Failed to read client update warning state; treating as unwarned', undefined, error)
        await rm(filePath, { force: true }).catch(() => undefined)
      }
      if (!this.warningLoaded) this.warningRecord = null
    } finally {
      this.warningLoaded = true
    }
  }

  private async persistWarning(record: PersistedForceWarning): Promise<void> {
    this.warningRecord = record
    this.warningLoaded = true
    const filePath = this.options.warningStatePath?.()
    if (!filePath) return
    const task = this.warningIoTail.then(async () => {
      const dir = dirname(filePath)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const dirStat = await lstat(dir)
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
      try {
        const existing = await lstat(filePath)
        if (existing.isSymbolicLink()) await rm(filePath, { force: true })
      } catch { /* ENOENT or inaccessible. */ }
      const tmpPath = `${filePath}.tmp-${String(process.pid)}-${String(this.now())}`
      try {
        await writeFile(tmpPath, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        await rename(tmpPath, filePath)
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined)
        throw error
      }
    }).catch(error => {
      this.options.log?.('warn', 'update.warning.persist_failed', 'Failed to persist client update warning state', undefined, error)
    })
    this.warningIoTail = task
    await task
  }

  private async clearPersistedWarning(): Promise<void> {
    this.warningRecord = null
    this.warningLoaded = true
    this.warnedInCurrentRunDay = null
    const filePath = this.options.warningStatePath?.()
    if (!filePath) return
    const task = this.warningIoTail.then(async () => {
      await rm(filePath, { force: true })
    }).catch(error => {
      this.options.log?.('debug', 'update.warning.clear_failed', 'Failed to clear client update warning state', undefined, error)
    })
    this.warningIoTail = task
    await task
  }

  getState(): ClientUpdateState {
    return cloneState(this.state)
  }

  subscribe(listener: (state: ClientUpdateState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Stream the current update state immediately and every subsequent update until aborted or disposed. */
  async *watch(signal: AbortSignal): AsyncIterable<ClientUpdateState> {
    if (this.disposed || signal.aborted) return
    let pending: ClientUpdateState | undefined
    let wake: (() => void) | undefined
    const unsubscribe = this.subscribe(next => {
      pending = next
      wake?.()
    })
    const onAbort = () => { wake?.() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      yield this.getState()
      while (!this.disposed && !signal.aborted) {
        if (pending !== undefined) {
          const next = pending
          pending = undefined
          yield next
          continue
        }
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      unsubscribe()
    }
  }

  private publish(patch: Partial<ClientUpdateState>, force = true): ClientUpdateState {
    this.state = { ...this.state, ...patch }
    const snapshot = cloneState(this.state)
    if (force) {
      this.lastProgressPublishAt = this.now()
      for (const listener of this.listeners) {
        try { listener(snapshot) } catch { /* Listener isolation. */ }
      }
    }
    return snapshot
  }

  private publishProgress(downloadedBytes: number, totalBytes: number): void {
    const percent = computePercent(downloadedBytes, totalBytes, 99)
    const now = this.now()
    const elapsed = now - this.lastProgressPublishAt
    const shouldEmit = elapsed >= this.progressThrottleMs
      || (percent !== this.state.percent && elapsed >= Math.min(50, this.progressThrottleMs))
    this.state = {
      ...this.state,
      downloadedBytes,
      totalBytes,
      percent,
    }
    if (shouldEmit) {
      this.lastProgressPublishAt = now
      const snapshot = cloneState(this.state)
      for (const listener of this.listeners) {
        try { listener(snapshot) } catch { /* Listener isolation. */ }
      }
    }
  }

  /** Synchronize the active account session; logout, 401, or account switch aborts downloads and resets session boundaries. */
  syncSession(sessionKey: string | undefined): void {
    if (this.disposed) return
    if (!sessionKey) {
      const hadSession = this.activeSessionKey !== undefined
      const hasNonIdleState = this.state.phase !== 'idle' || this.state.release !== null
      this.activeSessionKey = undefined
      this.lastActiveDate = null
      this.firstSignalProcessed = false
      this.lastSignalForceEligible = null
      this.warnedInCurrentRunDay = null
      if (!hadSession && !hasNonIdleState) return
      this.abortActiveOperations()
      this.publish(this.createIdleState(), true)
      return
    }
    if (this.activeSessionKey === sessionKey) return
    const hadPrevious = this.activeSessionKey !== undefined
    this.activeSessionKey = sessionKey
    this.lastActiveDate = null
    this.firstSignalProcessed = false
    this.lastSignalForceEligible = null
    this.warnedInCurrentRunDay = null
    this.abortActiveOperations()
    if (hadPrevious || this.state.phase !== 'idle' || this.state.release !== null) {
      this.publish(this.createIdleState(), true)
    }
    const currentVersion = this.options.clientMetadata.appVersion?.trim() ?? ''
    if (currentVersion) {
      void this.cleanupPendingInstallers({ maxVersionInclusive: currentVersion })
    }
  }

  /** Convenience wrapper for boolean signed-in transitions. */
  syncSignedIn(signedIn: boolean): void {
    this.syncSession(signedIn ? (this.activeSessionKey ?? 'signed-in') : undefined)
  }

  private isBusyPhase(): boolean {
    return this.state.phase === 'downloading'
      || this.state.phase === 'verifying'
      || this.state.phase === 'installing'
  }

  private async handleNoUpdateSignal(): Promise<void> {
    this.lastSignalForceEligible = false
    const currentVersion = this.options.clientMetadata.appVersion?.trim() ?? ''
    if (this.state.phase === 'available' || this.state.phase === 'ready' || this.state.phase === 'error') {
      const hasPersistedWarning = Boolean(currentVersion && this.warningRecord?.warnedCurrentVersion === currentVersion)
      this.publish({
        phase: 'idle',
        release: null,
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        error: null,
        dismissedVersion: null,
        upToDateNotice: false,
        forceUpdate: false,
        versionsBehind: 0,
        pendingForceOnNextOpen: false,
        forceWarningAcknowledged: hasPersistedWarning,
      })
    }
    if (currentVersion) {
      await this.cleanupPendingInstallers({ maxVersionInclusive: currentVersion })
    }
  }

  /** Process SkillHub's heartbeat `updateSignal` piggyback without triggering redundant `/check` requests. */
  async onHeartbeatAck(ackPayload: unknown, sessionKey?: string): Promise<void> {
    if (this.disposed) return
    const resolvedKey = sessionKey ?? this.activeSessionKey
    if (!resolvedKey) return
    if (this.activeSessionKey !== resolvedKey) {
      this.syncSession(resolvedKey)
    }

    const currentVersion = this.options.clientMetadata.appVersion?.trim() ?? ''
    await this.ensureWarningLoaded(currentVersion)
    if (this.disposed || this.activeSessionKey !== resolvedKey) return

    if (!ackPayload || typeof ackPayload !== 'object' || Array.isArray(ackPayload)) {
      return
    }

    const timestamp = this.now()
    const prevFirstSignalProcessed = this.firstSignalProcessed
    const prevLastActiveDate = this.lastActiveDate
    const isFirstSignalOfSession = !this.firstSignalProcessed
    const isNewDay = this.isNewCalendarDay(timestamp)
    const entryBoundary = isFirstSignalOfSession || isNewDay

    if (!('updateSignal' in ackPayload) || (ackPayload as { updateSignal?: unknown }).updateSignal === undefined) {
      this.firstSignalProcessed = true
      this.recordActiveDay(timestamp)
      if (isFirstSignalOfSession) {
        await this.checkForUpdates({ manual: false, entryBoundary: true })
      }
      return
    }

    const rawSignal = (ackPayload as { updateSignal?: unknown }).updateSignal
    if (rawSignal === null) {
      return
    }

    const parsedSignal = heartbeatUpdateSignalSchema.safeParse(rawSignal)
    if (!parsedSignal.success) {
      return
    }

    this.firstSignalProcessed = true
    this.recordActiveDay(timestamp)

    const signal = parsedSignal.data
    if (!signal.hasUpdate || !currentVersion || !signal.version || !isNewerVersion(signal.version, currentVersion)) {
      await this.handleNoUpdateSignal()
      return
    }

    const signalForceEligible = signal.forceUpdate && !signal.isGray
    const shouldCheck = this.state.phase === 'idle'
      || this.state.release?.version !== signal.version
      || Boolean(this.state.release?.isGray) !== signal.isGray
      || this.lastSignalForceEligible !== signalForceEligible
      || (entryBoundary && signalForceEligible && !this.state.forceUpdate)

    if (!shouldCheck) {
      return
    }

    const prevCheckedAt = this.state.checkedAt
    await this.checkForUpdates({ manual: false, entryBoundary })
    // Preserve entryBoundary across the next heartbeat if the follow-up /check failed transiently before completing.
    if (entryBoundary && this.state.checkedAt === prevCheckedAt && this.state.phase === 'idle') {
      this.firstSignalProcessed = prevFirstSignalProcessed
      this.lastActiveDate = prevLastActiveDate
    }
  }

  /** Persist that the user visibly saw the upcoming-auto-update warning card in this run. */
  async acknowledgeForceUpdateWarning(currentVersion?: string): Promise<ClientUpdateState> {
    if (this.disposed) return this.getState()
    const appVersion = this.options.clientMetadata.appVersion?.trim() ?? ''
    const requested = currentVersion?.trim() ?? ''
    if (appVersion && requested && requested !== appVersion) {
      return this.getState()
    }
    const effectiveCurrentVersion = appVersion || requested || this.state.currentVersion.trim()
    if (!effectiveCurrentVersion) return this.getState()
    await this.ensureWarningLoaded(effectiveCurrentVersion)
    if (this.disposed) return this.getState()
    if (!this.state.pendingForceOnNextOpen || this.state.forceUpdate || this.state.release?.isGray) {
      return this.getState()
    }
    const timestamp = this.now()
    const dateStr = this.localDate(timestamp)
    this.warnedInCurrentRunDay = dateStr
    await this.persistWarning({
      warnedCurrentVersion: effectiveCurrentVersion,
      warnedAt: timestamp,
      warnedDate: dateStr,
    })
    return this.publish({ forceWarningAcknowledged: true })
  }

  private abortActiveOperations(): void {
    this.downloadGeneration++
    this.checkAbort?.abort()
    this.checkAbort = undefined
    this.downloadAbort?.abort()
    this.downloadAbort = undefined
  }

  /** Check SkillHub for a newer client release; silent checks never surface transient error cards. */
  async checkForUpdates(
    request: { readonly manual?: boolean | undefined; readonly entryBoundary?: boolean | undefined } = {},
    signal?: AbortSignal,
  ): Promise<ClientUpdateState> {
    if (this.disposed) return this.getState()
    const manual = Boolean(request.manual)
    const entryBoundary = manual ? false : Boolean(request.entryBoundary)

    if (this.state.phase === 'downloading' || this.state.phase === 'verifying' || this.state.phase === 'installing') {
      return this.getState()
    }

    if (this.checkInFlight) {
      if (manual) this.checkInFlight.manual = true
      return await this.checkInFlight.promise
    }

    const holder = { manual, promise: Promise.resolve(this.getState()) }
    const run = (async (): Promise<ClientUpdateState> => {
      const previous = this.getState()
      const session = await this.options.getSession()
      if (!session?.token || !session.endpoint) {
        if (!holder.manual) return this.getState()
        return this.publish({
          phase: 'error',
          error: 'login-required',
          checkedAt: this.now(),
          upToDateNotice: false,
        })
      }

      const currentVersion = this.options.clientMetadata.appVersion?.trim() ?? ''
      const platform = this.options.clientMetadata.platform
      const arch = this.options.clientMetadata.arch
      if (platform === 'unknown' || !currentVersion) {
        if (!holder.manual) return this.getState()
        return this.publish({
          phase: 'idle',
          release: null,
          percent: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          error: null,
          checkedAt: this.now(),
          upToDateNotice: true,
          forceUpdate: false,
          versionsBehind: 0,
          pendingForceOnNextOpen: false,
        })
      }

      if (holder.manual) {
        this.publish({ phase: 'checking', error: null, upToDateNotice: false })
      }

      const controller = new AbortController()
      this.checkAbort = controller
      const timeout = AbortSignal.timeout(this.checkTimeoutMs)
      const active = AbortSignal.any([controller.signal, timeout, ...(signal ? [signal] : [])])
      const checkStartedAt = this.now()
      const clientReqId = resolveClientRequestId()
      let effectiveReqId = clientReqId
      let lastTraceId: string | undefined
      let lastHttpStatus: number | undefined
      let lastServerCode: string | undefined
      let lastServerMsg: string | undefined

      try {
        const query = new URLSearchParams({ platform, arch, currentVersion })
        const url = hubApiUrl(`${session.endpoint}/tpcoworkapi/client-releases/check?${query.toString()}`)
        const response = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          signal: active,
          headers: {
            Accept: 'application/json',
            ...buildClientHeaders(this.options.clientMetadata),
            [REQUEST_ID_HEADER]: clientReqId,
            Authorization: `Bearer ${session.token}`,
          },
        })
        const secrets = this.collectSecrets(session.token)
        const trace = resolveResponseRequestId(response, clientReqId, secrets)
        effectiveReqId = trace.effectiveReqId
        lastTraceId = trace.headerTraceId
        lastHttpStatus = response.status
        if (response.status === 401) {
          const durationMs = Math.max(0, this.now() - checkStartedAt)
          const summary = await readBoundedErrorSummary(response, secrets)
          effectiveReqId = trace.serverReqId ?? summary.serverBodyRequestId ?? clientReqId
          lastTraceId = summary.serverTraceId ?? trace.headerTraceId
          const details = [
            ...(summary.serverCode ? [`serverCode=${summary.serverCode}`] : []),
            ...(summary.serverMsg ? [`serverMsg=${JSON.stringify(summary.serverMsg)}`] : []),
          ]
          this.options.log?.(
            'warn',
            'update.check.http_failed',
            `Client release check failed with HTTP 401 requestId=${effectiveReqId} durationMs=${String(durationMs)}${details.length ? ` ${details.join(' ')}` : ''}`,
            {
              httpStatus: 401,
              manual: holder.manual,
              errorCode: 'session-expired',
              requestId: effectiveReqId,
              ...(effectiveReqId !== clientReqId ? { clientRequestId: clientReqId } : {}),
              ...(lastTraceId !== undefined ? { traceId: lastTraceId } : {}),
              durationMs,
              ...(summary.serverCode !== undefined ? { serverCode: summary.serverCode } : {}),
              ...(summary.serverMsg !== undefined ? { serverMsg: summary.serverMsg } : {}),
            },
          )
          await this.options.onUnauthorized(session.token, session.endpoint)
          this.syncSignedIn(false)
          return this.getState()
        }
        if (!response.ok) {
          const durationMs = Math.max(0, this.now() - checkStartedAt)
          const errorCode = mapHttpErrorCode(response.status)
          const silent404 = response.status === 404 || response.status === 405
          const summary = !holder.manual && silent404
            ? (await response.body?.cancel(), {})
            : await readBoundedErrorSummary(response, secrets)
          effectiveReqId = trace.serverReqId ?? summary.serverBodyRequestId ?? clientReqId
          lastTraceId = summary.serverTraceId ?? trace.headerTraceId
          const details = [
            ...(summary.serverCode ? [`serverCode=${summary.serverCode}`] : []),
            ...(summary.serverMsg ? [`serverMsg=${JSON.stringify(summary.serverMsg)}`] : []),
          ]
          this.options.log?.(
            !holder.manual && silent404 ? 'debug' : 'warn',
            'update.check.http_failed',
            `Client release check failed with HTTP ${String(response.status)} requestId=${effectiveReqId} durationMs=${String(durationMs)}${details.length ? ` ${details.join(' ')}` : ''}`,
            {
              httpStatus: response.status,
              manual: holder.manual,
              errorCode,
              requestId: effectiveReqId,
              ...(effectiveReqId !== clientReqId ? { clientRequestId: clientReqId } : {}),
              ...(lastTraceId !== undefined ? { traceId: lastTraceId } : {}),
              durationMs,
              ...(summary.serverCode !== undefined ? { serverCode: summary.serverCode } : {}),
              ...(summary.serverMsg !== undefined ? { serverMsg: summary.serverMsg } : {}),
            },
          )
          if (!holder.manual) {
            return this.getState()
          }
          if (previous.phase === 'ready' && previous.release) {
            return this.publish(previous)
          }
          return this.publish({
            phase: 'error',
            error: errorCode,
            checkedAt: this.now(),
            upToDateNotice: false,
          })
        }

        const raw: unknown = await response.json()
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'code' in raw) {
          const envelope = raw as { code?: unknown; data?: unknown }
          if (envelope.code === 401) {
            await this.options.onUnauthorized(session.token, session.endpoint)
            this.syncSignedIn(false)
            return this.getState()
          }
          if (envelope.code !== undefined && envelope.code !== 200) {
            const summary = extractServerErrorSummary(raw, secrets)
            effectiveReqId = trace.serverReqId ?? summary.serverBodyRequestId ?? clientReqId
            lastTraceId = summary.serverTraceId ?? trace.headerTraceId
            lastServerCode = summary.serverCode
            lastServerMsg = summary.serverMsg
            throw new TpcoworkHubError('remote-rejected')
          }
        }
        const unwrapped = raw && typeof raw === 'object' && !Array.isArray(raw) && 'data' in raw && (raw as { data?: unknown }).data !== undefined
          ? (raw as { data: unknown }).data
          : raw
        const parsed = checkResponseSchema.safeParse(unwrapped)
        if (!parsed.success) {
          const durationMs = Math.max(0, this.now() - checkStartedAt)
          this.options.log?.(
            'warn',
            'update.check.invalid_payload',
            `Client release check returned invalid payload requestId=${effectiveReqId} durationMs=${String(durationMs)}`,
            {
              manual: holder.manual,
              issue: parsed.error.issues[0]?.path.join('.') ?? 'root',
              requestId: effectiveReqId,
              ...(lastTraceId !== undefined ? { traceId: lastTraceId } : {}),
              durationMs,
            },
          )
          if (!holder.manual) return this.getState()
          return this.publish({
            phase: 'error',
            error: 'protocol',
            checkedAt: this.now(),
            upToDateNotice: false,
          })
        }

        const checkedAt = this.now()
        this.recordActiveDay(checkedAt)
        await this.ensureWarningLoaded(currentVersion)
        const candidate = parsed.data.hasUpdate ? parsed.data.release ?? null : null
        if (!candidate || candidate.platform !== platform || !isNewerVersion(candidate.version, currentVersion)) {
          this.lastSignalForceEligible = false
          await this.cleanupPendingInstallers()
          const hasPersistedWarning = this.warningRecord?.warnedCurrentVersion === currentVersion
          return this.publish({
            phase: 'idle',
            currentVersion,
            platform,
            arch,
            release: null,
            percent: 0,
            downloadedBytes: 0,
            totalBytes: 0,
            error: null,
            checkedAt,
            upToDateNotice: holder.manual,
            forceUpdate: false,
            versionsBehind: 0,
            pendingForceOnNextOpen: false,
            forceWarningAcknowledged: hasPersistedWarning,
          })
        }

        const release: ClientReleaseInfo = {
          id: candidate.id,
          version: candidate.version,
          platform: candidate.platform,
          arch: candidate.arch,
          fileName: candidate.fileName,
          fileSize: candidate.fileSize,
          sha256: candidate.sha256,
          releaseNotes: candidate.releaseNotes,
          publishedAt: candidate.publishedAt,
          isGray: candidate.isGray,
        }

        const versionsBehind = parsed.data.versionsBehind
        // Gray releases must never trigger blocking force updates or overwrite formal warning records.
        const serverForceEligible = parsed.data.forceUpdate && !release.isGray
        this.lastSignalForceEligible = serverForceEligible
        if (!serverForceEligible && !release.isGray) {
          await this.clearPersistedWarning()
        }
        const hasPersistedWarning = this.warningRecord?.warnedCurrentVersion === currentVersion
        const warnedSameRunToday = this.warnedInCurrentRunDay !== null && this.warnedInCurrentRunDay === this.localDate(checkedAt)
        const shouldActivateForce = serverForceEligible && (previous.forceUpdate || (entryBoundary && hasPersistedWarning && !warnedSameRunToday))
        const pendingForceOnNextOpen = serverForceEligible && !shouldActivateForce
        const forceWarningAcknowledged = hasPersistedWarning

        const transitionedToPendingForce = pendingForceOnNextOpen
          && (!previous.pendingForceOnNextOpen || previous.release?.version !== release.version)
        const dismissedVersion = shouldActivateForce || transitionedToPendingForce
          ? null
          : holder.manual && this.state.dismissedVersion === release.version
            ? null
            : this.state.dismissedVersion

        // Reuse an already-downloaded installer if it exists in pending-updates and passes SHA-256.
        const nodePlatform = toNodePlatform(release.platform)
        if (nodePlatform !== null) {
          const finalName = buildInstallerFileName(release.id, release.fileName)
          const finalPath = join(this.options.pendingDir(), finalName)
          const existing = await verifyPreparedInstaller({
            installerPath: finalPath,
            expectedSha256: release.sha256,
            pendingDir: this.options.pendingDir(),
            platform: nodePlatform,
            signal: active,
          })
          if (existing.ok) {
            await this.cleanupPendingInstallers({ keepFileName: finalName })
            this.options.log?.('info', 'update.download.reused', `Reused verified client update ${release.version}`, {
              currentVersion,
              releaseVersion: release.version,
              releaseId: release.id,
              forceUpdate: shouldActivateForce,
            })
            return this.publish({
              phase: 'ready',
              currentVersion,
              platform,
              arch,
              release,
              percent: 100,
              downloadedBytes: existing.size,
              totalBytes: release.fileSize,
              error: null,
              dismissedVersion,
              checkedAt,
              upToDateNotice: false,
              forceUpdate: shouldActivateForce,
              versionsBehind,
              pendingForceOnNextOpen,
              forceWarningAcknowledged,
            })
          }
        }

        const availableState = this.publish({
          phase: 'available',
          currentVersion,
          platform,
          arch,
          release,
          percent: 0,
          downloadedBytes: 0,
          totalBytes: release.fileSize,
          error: null,
          dismissedVersion,
          checkedAt,
          upToDateNotice: false,
          forceUpdate: shouldActivateForce,
          versionsBehind,
          pendingForceOnNextOpen,
          forceWarningAcknowledged,
        })

        if (shouldActivateForce && !this.disposed) {
          this.options.log?.('info', 'update.force.activated', `Force update activated for v${release.version}; starting automatic download`, {
            version: release.version,
            versionsBehind,
            entryBoundary,
          })
          try {
            return await this.startUpdateDownload()
          } catch (downloadError) {
            if (this.disposed || !this.state.forceUpdate || this.state.release?.version !== release.version) {
              return this.getState()
            }
            const code = downloadError instanceof TpcoworkHubError
              ? downloadError.code.replace(/^tpcoworkhub\//u, '')
              : 'operation-failed'
            return this.publish({
              phase: 'error',
              error: code,
              upToDateNotice: false,
              forceUpdate: true,
            })
          }
        }

        return availableState
      } catch (error) {
        if (this.disposed || controller.signal.aborted) {
          return this.getState()
        }
        const durationMs = Math.max(0, this.now() - checkStartedAt)
        const errorCode = timeout.aborted
          ? 'timeout'
          : error instanceof TpcoworkHubError
            ? error.code.replace(/^tpcoworkhub\//u, '')
            : 'network'
        const details = [
          ...(lastServerCode ? [`serverCode=${lastServerCode}`] : []),
          ...(lastServerMsg ? [`serverMsg=${JSON.stringify(lastServerMsg)}`] : []),
        ]
        this.options.log?.(
          holder.manual ? 'warn' : 'debug',
          'update.check.failed',
          `Client release check failed (${errorCode}) requestId=${effectiveReqId} durationMs=${String(durationMs)}${details.length ? ` ${details.join(' ')}` : ''}`,
          {
            manual: holder.manual,
            errorCode,
            requestId: effectiveReqId,
            ...(lastTraceId !== undefined ? { traceId: lastTraceId } : {}),
            ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
            durationMs,
            ...(lastServerCode !== undefined ? { serverCode: lastServerCode } : {}),
            ...(lastServerMsg !== undefined ? { serverMsg: lastServerMsg } : {}),
          },
          error,
        )
        if (!holder.manual) {
          return this.getState()
        }
        if (previous.phase === 'ready' && previous.release) {
          return this.publish(previous)
        }
        return this.publish({
          phase: 'error',
          error: errorCode,
          checkedAt: this.now(),
          upToDateNotice: false,
        })
      } finally {
        if (this.checkAbort === controller) this.checkAbort = undefined
        if (this.checkInFlight === holder) this.checkInFlight = undefined
      }
    })()

    holder.promise = run
    this.checkInFlight = holder
    return await run
  }

  /** Begin or resume downloading the available release in the background; returns immediately. */
  async startUpdateDownload(): Promise<ClientUpdateState> {
    if (this.disposed) return this.getState()
    if (this.state.phase === 'downloading' || this.state.phase === 'verifying' || this.state.phase === 'installing') {
      return this.getState()
    }
    const release = this.state.release
    if (!release) {
      throw new TpcoworkHubError('invalid-request', { field: 'release' })
    }
    const session = await this.options.getSession()
    if (!session?.token || !session.endpoint) {
      throw new TpcoworkHubError('login-required')
    }
    const nodePlatform = toNodePlatform(release.platform)
    const expectedExt = nodePlatform ? expectedExtensionForPlatform(nodePlatform) : null
    if (!nodePlatform || !expectedExt) {
      throw new TpcoworkHubError('invalid-request', { field: 'platform' })
    }

    const dir = this.options.pendingDir()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const dirStat = await lstat(dir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new TpcoworkHubError('operation-failed')
    }

    const finalName = buildInstallerFileName(release.id, release.fileName)
    if (!finalName.toLowerCase().endsWith(expectedExt)) {
      return this.publish({
        phase: 'error',
        error: 'invalid-extension',
        upToDateNotice: false,
      })
    }
    const finalPath = join(dir, finalName)
    const partPath = `${finalPath}.part`

    // Fast path: already verified installer present on disk.
    const verified = await verifyPreparedInstaller({
      installerPath: finalPath,
      expectedSha256: release.sha256,
      pendingDir: dir,
      platform: nodePlatform,
    })
    if (verified.ok) {
      if (this.disposed || this.state.release?.id !== release.id) return this.getState()
      return this.publish({
        phase: 'ready',
        percent: 100,
        downloadedBytes: verified.size,
        totalBytes: release.fileSize,
        error: null,
        dismissedVersion: this.state.forceUpdate || this.state.dismissedVersion === release.version ? null : this.state.dismissedVersion,
        upToDateNotice: false,
      })
    }

    // Determine resumable offset from any existing `.part` file.
    let initialOffset = 0
    try {
      const partStat = await lstat(partPath)
      if (partStat.isSymbolicLink() || !partStat.isFile()) {
        await rm(partPath, { force: true })
      } else if (partStat.size > release.fileSize) {
        await rm(partPath, { force: true })
      } else if (partStat.size === release.fileSize) {
        // Completed `.part` left behind right before atomic rename: verify directly.
        const digest = await streamSha256File(partPath)
        if (sha256Equal(digest.sha256, release.sha256)) {
          await rename(partPath, finalPath)
          await this.removePendingInstallers({ keepFileName: finalName })
          if (this.disposed || this.state.release?.id !== release.id) return this.getState()
          return this.publish({
            phase: 'ready',
            percent: 100,
            downloadedBytes: digest.size,
            totalBytes: release.fileSize,
            error: null,
            dismissedVersion: this.state.forceUpdate || this.state.dismissedVersion === release.version ? null : this.state.dismissedVersion,
            upToDateNotice: false,
          })
        }
        await rm(partPath, { force: true })
      } else if (partStat.size > 0) {
        initialOffset = partStat.size
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        await rm(partPath, { force: true }).catch(() => undefined)
      }
    }

    if (this.disposed || this.state.release?.id !== release.id) return this.getState()

    const gen = ++this.downloadGeneration
    const controller = new AbortController()
    this.downloadAbort = controller

    const startedState = this.publish({
      phase: 'downloading',
      percent: computePercent(initialOffset, release.fileSize, 99),
      downloadedBytes: initialOffset,
      totalBytes: release.fileSize,
      error: null,
      dismissedVersion: this.state.forceUpdate || this.state.dismissedVersion === release.version ? null : this.state.dismissedVersion,
      upToDateNotice: false,
    })

    const task = this.runDownload({
      release,
      session,
      finalName,
      finalPath,
      partPath,
      initialOffset,
      generation: gen,
      signal: controller.signal,
    }).finally(() => {
      if (this.downloadAbort === controller) this.downloadAbort = undefined
      if (this.downloadTask === task) this.downloadTask = undefined
    })
    this.downloadTask = task
    return startedState
  }

  private async runDownload(params: {
    readonly release: ClientReleaseInfo
    readonly session: UpdateSession
    readonly finalName: string
    readonly finalPath: string
    readonly partPath: string
    readonly initialOffset: number
    readonly generation: number
    readonly signal: AbortSignal
  }): Promise<void> {
    const { release, session, finalName, finalPath, partPath, generation, signal } = params
    let offset = params.initialOffset
    const downloadUrl = hubApiUrl(`${session.endpoint}/tpcoworkapi/client-releases/${encodeURIComponent(release.id)}/download`)
    const downloadStartedAt = this.now()
    let lastRequestId = resolveClientRequestId()
    let lastClientReqId = lastRequestId
    let lastTraceId: string | undefined
    let lastHttpStatus: number | undefined
    let lastServerCode: string | undefined
    let lastServerMsg: string | undefined

    const isStale = () => this.disposed || generation !== this.downloadGeneration || signal.aborted

    try {
      let downloaded = offset
      let finishedTransfer = false

      for (let attempt = 0; attempt < 2 && !finishedTransfer; attempt++) {
        if (isStale()) return
        const clientReqId = attempt === 0 ? lastRequestId : resolveClientRequestId()
        lastClientReqId = clientReqId
        lastRequestId = clientReqId
        lastTraceId = undefined
        lastHttpStatus = undefined
        lastServerCode = undefined
        lastServerMsg = undefined

        const requestController = new AbortController()
        let timedOut = false
        let idleTimer: ReturnType<typeof setTimeout> | undefined
        const resetIdleTimer = () => {
          if (idleTimer !== undefined) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => {
            timedOut = true
            requestController.abort(new Error('timeout'))
          }, this.downloadIdleTimeoutMs)
          idleTimer.unref?.()
        }
        const clearIdleTimer = () => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer)
            idleTimer = undefined
          }
        }
        const onOuterAbort = () => { requestController.abort(signal.reason) }
        signal.addEventListener('abort', onOuterAbort, { once: true })

        let fileHandle: Awaited<ReturnType<typeof open>> | undefined
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
        try {
          resetIdleTimer()
          const headers: Record<string, string> = {
            ...buildClientHeaders(this.options.clientMetadata),
            [REQUEST_ID_HEADER]: clientReqId,
            Authorization: `Bearer ${session.token}`,
            ...(offset > 0 ? { Range: `bytes=${String(offset)}-` } : {}),
          }
          const response = await this.fetchImpl(downloadUrl, {
            method: 'GET',
            redirect: 'error',
            signal: requestController.signal,
            headers,
          })
          resetIdleTimer()
          const secrets = this.collectSecrets(session.token)
          const trace = resolveResponseRequestId(response, clientReqId, secrets)
          lastRequestId = trace.effectiveReqId
          lastTraceId = trace.headerTraceId
          lastHttpStatus = response.status

          if (response.status === 401) {
            const summary = await readBoundedErrorSummary(response, secrets)
            lastRequestId = trace.serverReqId ?? summary.serverBodyRequestId ?? clientReqId
            lastTraceId = summary.serverTraceId ?? trace.headerTraceId
            const durationMs = Math.max(0, this.now() - downloadStartedAt)
            const details = [
              ...(summary.serverCode ? [`serverCode=${summary.serverCode}`] : []),
              ...(summary.serverMsg ? [`serverMsg=${JSON.stringify(summary.serverMsg)}`] : []),
            ]
            this.options.log?.(
              'warn',
              'update.download.failed',
              `Client update download failed (session-expired) status=401 requestId=${lastRequestId} durationMs=${String(durationMs)}${details.length ? ` ${details.join(' ')}` : ''}`,
              {
                releaseId: release.id,
                version: release.version,
                errorCode: 'session-expired',
                httpStatus: 401,
                requestId: lastRequestId,
                ...(lastRequestId !== clientReqId ? { clientRequestId: clientReqId } : {}),
                ...(lastTraceId !== undefined ? { traceId: lastTraceId } : {}),
                durationMs,
                ...(summary.serverCode !== undefined ? { serverCode: summary.serverCode } : {}),
                ...(summary.serverMsg !== undefined ? { serverMsg: summary.serverMsg } : {}),
              },
            )
            await this.options.onUnauthorized(session.token, session.endpoint)
            this.syncSignedIn(false)
            return
          }

          if (response.status === 416) {
            await response.body?.cancel()
            await rm(partPath, { force: true }).catch(() => undefined)
            offset = 0
            downloaded = 0
            this.publish({ percent: 0, downloadedBytes: 0 })
            if (attempt === 0) continue
            throw new Error('range-not-satisfiable')
          }

          let openFlags: 'w' | 'a' = 'w'
          if (response.status === 206) {
            const rangeStart = parseContentRangeStart(response.headers.get('content-range'))
            if (offset <= 0 || rangeStart !== offset) {
              await response.body?.cancel()
              await rm(partPath, { force: true }).catch(() => undefined)
              offset = 0
              downloaded = 0
              this.publish({ percent: 0, downloadedBytes: 0 })
              if (attempt === 0) continue
              throw new Error('protocol')
            }
            openFlags = 'a'
            downloaded = offset
          } else if (response.status === 200) {
            const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
            if (contentType.includes('application/json')) {
              const text = await response.text()
              try {
                const parsed = JSON.parse(text) as { code?: unknown }
                if (parsed && typeof parsed === 'object' && parsed.code === 401) {
                  await this.options.onUnauthorized(session.token, session.endpoint)
                  this.syncSignedIn(false)
                  return
                }
                const summary = extractServerErrorSummary(parsed, secrets)
                lastRequestId = trace.serverReqId ?? summary.serverBodyRequestId ?? clientReqId
                lastTraceId = summary.serverTraceId ?? trace.headerTraceId
                lastServerCode = summary.serverCode
                lastServerMsg = summary.serverMsg
              } catch { /* Non-JSON or unrelated payload. */ }
              throw new Error('protocol')
            }
            offset = 0
            downloaded = 0
            openFlags = 'w'
            this.publishProgress(0, release.fileSize)
          } else {
            const summary = await readBoundedErrorSummary(response, secrets)
            lastRequestId = trace.serverReqId ?? summary.serverBodyRequestId ?? clientReqId
            lastTraceId = summary.serverTraceId ?? trace.headerTraceId
            lastServerCode = summary.serverCode
            lastServerMsg = summary.serverMsg
            throw new Error(mapHttpErrorCode(response.status))
          }

          reader = response.body?.getReader()
          if (!reader) throw new Error('protocol')

          fileHandle = await open(partPath, openFlags, 0o600)
          for (;;) {
            if (isStale()) return
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            resetIdleTimer()
            downloaded += value.byteLength
            if (downloaded > release.fileSize || downloaded > MAX_INSTALLER_BYTES) {
              await reader.cancel().catch(() => undefined)
              await fileHandle.close().catch(() => undefined)
              fileHandle = undefined
              await rm(partPath, { force: true }).catch(() => undefined)
              throw new Error('checksum-mismatch')
            }
            await fileHandle.write(value, 0, value.byteLength)
            this.publishProgress(downloaded, release.fileSize)
          }

          await fileHandle.sync().catch(() => undefined)
          await fileHandle.close()
          fileHandle = undefined
          finishedTransfer = true
        } catch (innerError) {
          if (timedOut) throw new Error('timeout')
          throw innerError
        } finally {
          clearIdleTimer()
          signal.removeEventListener('abort', onOuterAbort)
          if (reader) {
            await reader.cancel().catch(() => undefined)
            try { reader.releaseLock() } catch { /* ignore */ }
          }
          if (fileHandle) {
            await fileHandle.close().catch(() => undefined)
          }
        }
      }

      if (isStale() || !finishedTransfer) return

      this.publish({
        phase: 'verifying',
        percent: 100,
        downloadedBytes: downloaded,
        totalBytes: release.fileSize,
        error: null,
      })

      const digest = await streamSha256File(partPath, signal)
      if (isStale()) return

      if (digest.size !== release.fileSize || !sha256Equal(digest.sha256, release.sha256)) {
        await rm(partPath, { force: true }).catch(() => undefined)
        this.options.log?.('error', 'update.verify.failed', 'Downloaded installer failed SHA-256 verification', {
          releaseId: release.id,
          version: release.version,
          expectedSize: release.fileSize,
          actualSize: digest.size,
        })
        this.publish({
          phase: 'error',
          percent: 0,
          downloadedBytes: 0,
          totalBytes: release.fileSize,
          error: 'checksum-mismatch',
        })
        return
      }

      await rename(partPath, finalPath)
      await this.removePendingInstallers({ keepFileName: finalName })
      if (isStale()) return

      this.options.log?.('info', 'update.download.ready', `Verified client update ${release.version}`, {
        releaseId: release.id,
        version: release.version,
        fileSize: digest.size,
      })
      this.publish({
        phase: 'ready',
        percent: 100,
        downloadedBytes: digest.size,
        totalBytes: release.fileSize,
        error: null,
      })
    } catch (error) {
      if (isStale()) return
      const code = error instanceof Error && ['timeout', 'checksum-mismatch', 'server-error', 'unsupported', 'remote-rejected', 'protocol'].includes(error.message)
        ? error.message
        : 'network'
      let retainedBytes = 0
      try {
        const partStat = await lstat(partPath)
        if (!partStat.isSymbolicLink() && partStat.isFile()) retainedBytes = partStat.size
      } catch { /* No retained partial file. */ }
      const durationMs = Math.max(0, this.now() - downloadStartedAt)
      const details = [
        ...(lastHttpStatus !== undefined ? [`status=${String(lastHttpStatus)}`] : []),
        `requestId=${lastRequestId}`,
        `durationMs=${String(durationMs)}`,
        ...(lastServerCode ? [`serverCode=${lastServerCode}`] : []),
        ...(lastServerMsg ? [`serverMsg=${JSON.stringify(lastServerMsg)}`] : []),
      ]
      this.options.log?.('warn', 'update.download.failed', `Client update download failed (${code}) ${details.join(' ')}`, {
        releaseId: release.id,
        version: release.version,
        errorCode: code,
        retainedBytes,
        requestId: lastRequestId,
        ...(lastRequestId !== lastClientReqId ? { clientRequestId: lastClientReqId } : {}),
        ...(lastTraceId !== undefined ? { traceId: lastTraceId } : {}),
        ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
        durationMs,
        ...(lastServerCode !== undefined ? { serverCode: lastServerCode } : {}),
        ...(lastServerMsg !== undefined ? { serverMsg: lastServerMsg } : {}),
      }, error)
      this.publish({
        phase: 'error',
        percent: computePercent(retainedBytes, release.fileSize, 99),
        downloadedBytes: retainedBytes,
        totalBytes: release.fileSize,
        error: code,
      })
    }
  }

  /** Safely remove stale top-level installers (and `.part` files) from `pendingDir()` unless a transfer is active. */
  async cleanupPendingInstallers(options: {
    readonly keepFileName?: string | undefined
    readonly maxVersionInclusive?: string | undefined
  } = {}): Promise<number> {
    if (this.disposed || this.isBusyPhase()) return 0
    return await this.removePendingInstallers(options)
  }

  private async removePendingInstallers(options: {
    readonly keepFileName?: string | undefined
    readonly maxVersionInclusive?: string | undefined
  } = {}): Promise<number> {
    const dir = this.options.pendingDir()
    const maxVersion = options.maxVersionInclusive?.trim() || undefined
    let removedCount = 0
    try {
      const dirStat = await lstat(dir)
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const name = entry.name
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) continue
        if (options.keepFileName && name === options.keepFileName) continue
        if (!INSTALLER_OR_PART_PATTERN.test(name)) continue
        if (maxVersion !== undefined) {
          const fileVersion = extractInstallerVersion(name)
          if (!fileVersion) continue
          const comparison = tryCompareSemVer(fileVersion, maxVersion)
          if (comparison === null || comparison > 0) continue
        }
        const entryPath = join(dir, name)
        if (!isPathContainedInDir(entryPath, dir)) continue
        try {
          const entryStat = await lstat(entryPath)
          if (!entryStat.isFile() && !entryStat.isSymbolicLink()) continue
          await rm(entryPath, { force: true })
          removedCount++
        } catch { /* Best-effort per-file cleanup. */ }
      }
      if (removedCount > 0) {
        this.options.log?.('info', 'update.pending.cleaned', `Cleaned ${String(removedCount)} stale pending installer file(s)`, {
          removedCount,
          ...(maxVersion !== undefined ? { maxVersionInclusive: maxVersion } : {}),
        })
      }
    } catch { /* Missing or inaccessible pending-updates directory is safe to ignore. */ }
    return removedCount
  }

  /** Abort an active download, optionally discarding the `.part` file, and return to `available` (or `idle`). */
  async cancelUpdateDownload(request: { readonly discard?: boolean | undefined } = {}): Promise<ClientUpdateState> {
    if (this.state.forceUpdate) {
      this.options.log?.('debug', 'update.force.cancel_blocked', 'Refused cancelUpdateDownload while forceUpdate is active', {
        discard: Boolean(request.discard),
      })
      return this.getState()
    }
    this.downloadGeneration++
    const abort = this.downloadAbort
    const task = this.downloadTask
    this.downloadAbort = undefined
    abort?.abort()
    if (task) {
      await Promise.race([task.catch(() => undefined), new Promise<void>(resolve => { setTimeout(resolve, 1500).unref?.() })])
    }
    const release = this.state.release
    if (request.discard && release) {
      try {
        const partPath = `${join(this.options.pendingDir(), buildInstallerFileName(release.id, release.fileName))}.part`
        await rm(partPath, { force: true })
      } catch { /* Ignore cleanup failure. */ }
    }
    if (!release) {
      return this.publish({
        phase: 'idle',
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        error: null,
      })
    }
    return this.publish({
      phase: 'available',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: release.fileSize,
      error: null,
    })
  }

  /** Record the version the user deferred ("稍后再说") for this session. */
  dismissUpdate(version: string): ClientUpdateState {
    if (this.state.forceUpdate) {
      this.options.log?.('debug', 'update.force.dismiss_blocked', 'Refused dismissUpdate while forceUpdate is active', {
        version: version.trim(),
      })
      return this.getState()
    }
    const trimmed = version.trim()
    return this.publish({ dismissedVersion: trimmed || null })
  }

  /** Resolve and re-verify the prepared installer metadata for the main-process native bridge. */
  async preparedUpdate(version: string): Promise<PreparedClientUpdate> {
    const release = this.state.release
    if (!release || release.version !== version || (this.state.phase !== 'ready' && this.state.phase !== 'installing')) {
      throw new TpcoworkHubError('invalid-request', { field: 'version' })
    }
    const nodePlatform = toNodePlatform(release.platform)
    if (!nodePlatform) {
      throw new TpcoworkHubError('invalid-request', { field: 'platform' })
    }
    const dir = this.options.pendingDir()
    const fileName = buildInstallerFileName(release.id, release.fileName)
    const installerPath = join(dir, fileName)
    const verified = await verifyPreparedInstaller({
      installerPath,
      expectedSha256: release.sha256,
      pendingDir: dir,
      platform: nodePlatform,
    })
    if (!verified.ok) {
      this.publish({
        phase: 'error',
        percent: 0,
        downloadedBytes: 0,
        error: verified.code === 'checksum-mismatch' ? 'checksum-mismatch' : 'not-found',
      })
      throw new TpcoworkHubError('invalid-package')
    }
    return {
      version: release.version,
      fileName,
      installerPath: verified.realPath,
      sha256: release.sha256,
      platform: release.platform,
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.activeSessionKey = undefined
    this.abortActiveOperations()
    const finalSnapshot = this.getState()
    for (const listener of [...this.listeners]) {
      try { listener(finalSnapshot) } catch { /* Ignore teardown listener errors. */ }
    }
    this.listeners.clear()
    await Promise.race([
      this.warningIoTail.catch(() => undefined),
      new Promise<void>(resolve => { setTimeout(resolve, 1500).unref?.() }),
    ])
    if (this.downloadTask) {
      await Promise.race([
        this.downloadTask.catch(() => undefined),
        new Promise<void>(resolve => { setTimeout(resolve, 1500).unref?.() }),
      ])
    }
  }
}
