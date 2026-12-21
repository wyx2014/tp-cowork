/** System-browser authentication supporting unified-portal protocol handoff (`dsh://auth?code=...`)
 * and local-dev loopback callback, with Host-owned credentials.
 * Built to a standalone ESM payload and installed into the desktop shell's lib/tpcoworkhub/desktop.js;
 * the shell only ever imports this file dynamically through a thin, generic loader (see
 * deepseek-harness/apps/desktop/src/tpcoworkhub-plugin.ts) and never contains TP Cowork Hub logic itself. */
import { spawn, type SpawnOptions } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { delimiter, dirname, join } from 'node:path'
import * as electron from 'electron'
import type { BrowserWindow } from 'electron'
import { allowedHubUrl, allowedSsoPortalUrl, HANDOFF_CODE_PATTERN } from '../src/host/tpcoworkhub/hub-url.ts'
import { resolvePendingUpdatesDir, verifyPreparedInstaller } from '../src/host/tpcoworkhub/update-paths.ts'
import { JsonlLogSink } from '../../tpcowork-diagnostics/src/log-files.ts'
import { serializeDiagnosticError } from '../../tpcowork-diagnostics/src/runtime-info.ts'
import { LOG_LIMITS } from '../../tpcowork-diagnostics/src/paths.ts'
import { maskSecrets, truncateText } from '../../tpcowork-diagnostics/src/mask-secrets.ts'

/** Safe account and authentication progress for the sidebar; mirrors TpcoworkHubAccountState in the shell. */
export interface TpcoworkHubAccountState {
  readonly status: 'signed_out' | 'signed_in' | 'expired' | 'unconfigured' | 'unavailable'
  readonly phase: 'idle' | 'waiting' | 'committing'
  readonly user?: { readonly id: string; readonly username: string; readonly name?: string }
  readonly error?: 'failed' | 'timeout'
}

/** Result returned to the renderer after requesting native installation of a verified update package. */
export interface TpcoworkHubInstallUpdateResult {
  readonly ok: boolean
  readonly mode?: 'launched' | 'revealed'
  readonly error?: string
  readonly installerPath?: string
}

export interface DesktopAuthLogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly module: string
  readonly event: string
  readonly msg: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: { readonly name?: string; readonly message: string; readonly code?: string; readonly stack?: string }
}

export type DesktopAuthLogger = (entry: DesktopAuthLogEntry) => void

export type DesktopOwnerAlwaysOnTopLevel = NonNullable<Parameters<BrowserWindow['setAlwaysOnTop']>[1]>

/** Minimal BrowserWindow surface needed to raise and focus the desktop window after sign-in. */
export interface DesktopOwnerWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  moveTop?(): void
  isAlwaysOnTop?(): boolean
  setAlwaysOnTop?(flag: boolean, level?: DesktopOwnerAlwaysOnTopLevel): void
}

/** Minimal Electron powerMonitor surface used to re-verify account state on system wake/unlock. */
export interface DesktopPowerMonitor {
  on(event: 'resume' | 'unlock-screen', listener: () => void): unknown
  off?(event: 'resume' | 'unlock-screen', listener: () => void): unknown
  removeListener?(event: 'resume' | 'unlock-screen', listener: () => void): unknown
}

/** Native dependencies supplied by the desktop shell's loader. */
export interface DesktopTpcoworkHubOptions {
  readonly owner: () => DesktopOwnerWindow | undefined
  readonly hostUrl: () => string | undefined
  readonly send: (url: string, init: RequestInit) => Promise<Response>
  readonly changed: (state: TpcoworkHubAccountState) => void
  readonly log?: DesktopAuthLogger
  readonly platform?: NodeJS.Platform
  readonly focusApp?: () => void
  readonly powerMonitor?: DesktopPowerMonitor | null
  readonly quitAndLaunchUpdater?: (launch?: () => Promise<void> | void) => Promise<boolean | void>
  readonly openInstaller?: (installerPath: string) => Promise<string>
  readonly revealInstaller?: (filePath: string) => void
  readonly pendingUpdatesDir?: string
  readonly spawnUpdater?: (command: string, args: readonly string[], options: SpawnOptions) => { unref?(): void; on?(event: string, listener: (...args: unknown[]) => void): unknown }
  readonly findCommand?: (command: string) => string | undefined
  readonly execPath?: string
}

const UPDATE_VERSION_PATTERN = /^[0-9A-Za-z._+-]{1,64}$/u
const LINUX_UPDATER_SCRIPT = [
  'sleep 1',
  'deb="$1"',
  'pkexec_bin="$2"',
  'tool_kind="$3"',
  'tool_bin="$4"',
  'app_bin="$5"',
  'if [ "$tool_kind" = "dpkg" ]; then',
  '  "$pkexec_bin" "$tool_bin" -i "$deb"',
  'else',
  '  "$pkexec_bin" "$tool_bin" install -y "$deb"',
  'fi',
  'status=$?',
  'if [ "$status" -eq 0 ] && [ -n "$app_bin" ] && [ -x "$app_bin" ]; then',
  '  nohup "$app_bin" --updated >/dev/null 2>&1 &',
  'fi',
].join('\n')

const TRUSTED_LINUX_BIN_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'] as const
const KNOWN_LINUX_EXECUTABLES = [
  '/opt/TP Cowork Linux/tpcowork-linux',
  '/opt/TP Cowork/tpcowork',
  '/usr/bin/tpcowork-linux',
  '/usr/bin/tpcowork',
] as const

export interface UpdaterSpawnSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly options: SpawnOptions
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultFindCommand(command: string): string | undefined {
  for (const dir of TRUSTED_LINUX_BIN_DIRS) {
    const candidate = join(dir, command)
    if (isExecutableFile(candidate)) return candidate
  }
  const pathEnv = process.env.PATH ?? ''
  for (const segment of pathEnv.split(delimiter)) {
    const dir = segment.trim()
    if (!dir || !dir.startsWith('/')) continue
    const candidate = join(dir, command)
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

function defaultRevealInstaller(filePath: string): void {
  if (typeof electron.shell?.showItemInFolder === 'function') {
    electron.shell.showItemInFolder(filePath)
  }
}

/** Resolve the installed TP Cowork Linux binary to relaunch after elevated `.deb` upgrade. */
export function resolveLinuxRelaunchExecutable(execPath: string, exists: (path: string) => boolean = isExecutableFile): string {
  if ((execPath.startsWith('/opt/') || execPath.startsWith('/usr/'))
    && !execPath.endsWith('/node')
    && !execPath.endsWith('/electron')
    && exists(execPath)) {
    return execPath
  }
  for (const candidate of KNOWN_LINUX_EXECUTABLES) {
    if (exists(candidate)) return candidate
  }
  return ''
}

/** Build a shell-injection-free Linux elevated `.deb` upgrade spawn spec (elevates only install, relaunches as desktop user). */
export function buildLinuxUpdaterSpawnSpec(params: {
  readonly installerPath: string
  readonly pkexecPath: string
  readonly toolKind: 'dpkg' | 'apt-get'
  readonly toolPath: string
  readonly relaunchPath: string
}): UpdaterSpawnSpec {
  return {
    command: '/bin/sh',
    args: [
      '-c',
      LINUX_UPDATER_SCRIPT,
      'tpcowork-updater',
      params.installerPath,
      params.pkexecPath,
      params.toolKind,
      params.toolPath,
      params.relaunchPath,
    ],
    options: {
      cwd: dirname(params.installerPath),
      detached: true,
      stdio: 'ignore',
      shell: false,
    },
  }
}

/** Build a shell-injection-free Linux desktop opener spawn spec for opening a `.deb` package directly. */
export function buildLinuxPackageOpenerSpawnSpec(params: {
  readonly installerPath: string
  readonly openerKind: 'xdg-open' | 'gio'
  readonly openerPath: string
}): UpdaterSpawnSpec {
  return {
    command: params.openerPath,
    args: params.openerKind === 'gio' ? ['open', params.installerPath] : [params.installerPath],
    options: {
      cwd: dirname(params.installerPath),
      detached: true,
      stdio: 'ignore',
      shell: false,
    },
  }
}

function defaultFocusApp(): void {
  if (typeof electron.app?.focus === 'function') electron.app.focus({ steal: true })
}

function scrubSecretText(raw: string, secrets: readonly string[] = []): string {
  let text = raw
  for (const secret of secrets) {
    if (secret && secret.length >= 4) text = text.replaceAll(secret, '[REDACTED]')
  }
  return truncateText(maskSecrets(text), 800)
}

function createMainAuthLogger(): { log: DesktopAuthLogger; close: () => void } {
  let sink: JsonlLogSink | undefined
  const resolveLogsDir = (): string | undefined => {
    const fromEnv = process.env.DSH_DESKTOP_LOGS_DIR?.trim()
    if (fromEnv) return fromEnv
    try {
      if (typeof electron.app?.getPath === 'function') return electron.app.getPath('logs')
    } catch { /* app may be mocked or not ready in unit tests */ }
    return undefined
  }
  const ensureSink = (): JsonlLogSink | undefined => {
    if (sink) return sink
    const dir = resolveLogsDir()
    if (!dir) return undefined
    try { sink = new JsonlLogSink(dir, 'main', { ...LOG_LIMITS, managedPrefixes: ['main', 'renderer'] }) }
    catch { sink = undefined }
    return sink
  }
  return {
    log(entry) {
      const target = ensureSink()
      if (target) {
        try {
          target.writeRecord({
            ts: new Date().toISOString(),
            level: entry.level,
            process: 'main',
            module: entry.module,
            event: entry.event,
            msg: maskSecrets(entry.msg),
            ...(entry.durationMs !== undefined ? { durationMs: Math.round(entry.durationMs) } : {}),
            ...(entry.data ? { data: entry.data } : {}),
            ...(entry.error ? { error: entry.error } : {}),
          })
          return
        } catch { /* fall back to console only on sink failure */ }
      }
      if (entry.level === 'error' || entry.level === 'warn') {
        try { console.error(`[${entry.module}] ${entry.event} ${maskSecrets(entry.msg)}`) } catch { /* ignore */ }
      }
    },
    close() {
      sink?.close()
      sink = undefined
    },
  }
}

type Invoke = (method: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
type Failure = 'failed' | 'timeout' | 'cancelled'
interface AuthenticationAttempt {
  controller: AbortController
  committing: boolean
  takenOverBy?: Promise<TpcoworkHubAccountState>
  cancelWait?: () => void
}
class AuthenticationError extends Error {
  constructor(readonly code: Failure) { super(code) }
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Create an authenticated client of the installed TP Cowork Hub Host service.
 * @param hostUrl - current authenticated local Host URL.
 * @param send - Electron's cookie-preserving HTTP client.
 * @returns the native-only RPC caller, which never returns Host diagnostics.
 */
export function createTpcoworkHubClient(hostUrl: () => string | undefined,
  send: (url: string, init: RequestInit) => Promise<Response>): Invoke {
  return async (method, args, signal) => {
    const host = hostUrl()
    if (host === undefined) throw new AuthenticationError('failed')
    const rpcId = randomUUID()
    const route = `toolboxTpcoworkHub/${method}`
    const response = await send(new URL(`/api/${route}`, host).href, {
      method: 'POST', credentials: 'include', redirect: 'error',
      headers: method === 'account'
        ? { 'content-type': 'application/json', connection: 'close' }
        : { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: route, payload: { args } }),
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) { await response.body?.cancel(); throw new AuthenticationError('failed') }
    const envelope: unknown = await response.json()
    if (!record(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId
      || !record(envelope.result) || envelope.result.ok !== true) throw new AuthenticationError('failed')
    return envelope.result.value
  }
}

/** Own one system-browser authorization attempt and the credential handoff to the Host. */
export class DesktopTpcoworkHub {
  private snapshot: TpcoworkHubAccountState = { status: 'signed_out', phase: 'idle' }
  private pending: Promise<TpcoworkHubAccountState> | undefined
  private attempt: AuthenticationAttempt | undefined
  private activeProtocolCode: string | undefined
  private signingOut: Promise<TpcoworkHubAccountState> | undefined
  private installingUpdate: Promise<TpcoworkHubInstallUpdateResult> | undefined
  private generation = 0
  private disposed = false
  private readonly closeOwnedLogger: (() => void) | undefined
  private readonly authLog: DesktopAuthLogger
  private readonly platform: NodeJS.Platform
  private readonly focusApp: () => void
  private readonly quitAndLaunchUpdater: ((launch?: () => Promise<void> | void) => Promise<boolean | void>) | undefined
  private readonly openInstaller: ((installerPath: string) => Promise<string>) | undefined
  private readonly revealInstaller: (filePath: string) => void
  private readonly pendingUpdatesDir: string | undefined
  private readonly spawnUpdater: NonNullable<DesktopTpcoworkHubOptions['spawnUpdater']>
  private readonly findCommand: (command: string) => string | undefined
  private readonly execPath: string
  private detachPowerMonitor: (() => void) | undefined

  /** @param owner - primary application window. @param invoke - private Host caller.
   * @param changed - safe state publisher. @param openBrowser - system website opener.
   * @param log - optional structured auth logger. @param runtime - optional platform/app-focus/powerMonitor/updater hooks.
   */
  constructor(private readonly owner: () => DesktopOwnerWindow | undefined, private readonly invoke: Invoke,
    private readonly changed: (state: TpcoworkHubAccountState) => void,
    private readonly openBrowser: (url: string) => Promise<void> = url => electron.shell.openExternal(url),
    log?: DesktopAuthLogger,
    runtime?: Pick<
      DesktopTpcoworkHubOptions,
      | 'platform'
      | 'focusApp'
      | 'powerMonitor'
      | 'quitAndLaunchUpdater'
      | 'openInstaller'
      | 'revealInstaller'
      | 'pendingUpdatesDir'
      | 'spawnUpdater'
      | 'findCommand'
      | 'execPath'
    >) {
    if (log) {
      this.authLog = log
    } else {
      const owned = createMainAuthLogger()
      this.authLog = owned.log
      this.closeOwnedLogger = owned.close
    }
    this.platform = runtime?.platform ?? process.platform
    this.focusApp = runtime?.focusApp ?? defaultFocusApp
    this.quitAndLaunchUpdater = runtime?.quitAndLaunchUpdater
    this.openInstaller = runtime?.openInstaller
    this.revealInstaller = runtime?.revealInstaller ?? defaultRevealInstaller
    this.pendingUpdatesDir = runtime?.pendingUpdatesDir
    this.spawnUpdater = runtime?.spawnUpdater ?? ((command, args, options) => spawn(command, [...args], options))
    this.findCommand = runtime?.findCommand ?? defaultFindCommand
    this.execPath = runtime?.execPath ?? process.execPath
    let monitor: DesktopPowerMonitor | null | undefined
    if (runtime && 'powerMonitor' in runtime) {
      monitor = runtime.powerMonitor
    } else {
      try { monitor = (electron as { powerMonitor?: DesktopPowerMonitor }).powerMonitor }
      catch { monitor = undefined }
    }
    if (monitor && typeof monitor.on === 'function') {
      const onWake = (): void => {
        if (this.disposed) return
        void this.state()
      }
      try {
        monitor.on('resume', onWake)
        monitor.on('unlock-screen', onWake)
        this.detachPowerMonitor = () => {
          try {
            if (typeof monitor.off === 'function') {
              monitor.off('resume', onWake)
              monitor.off('unlock-screen', onWake)
            } else if (typeof monitor.removeListener === 'function') {
              monitor.removeListener('resume', onWake)
              monitor.removeListener('unlock-screen', onWake)
            }
          } catch { /* ignore cleanup errors in mocked/non-Electron environments */ }
        }
      } catch {
        // Electron powerMonitor may throw before app readiness or in non-Electron test harnesses.
      }
    }
  }

  private emitLog(
    level: DesktopAuthLogEntry['level'],
    event: string,
    msg: string,
    extra: { durationMs?: number; data?: Record<string, unknown>; error?: unknown; secrets?: readonly string[] } = {},
  ): void {
    try {
      const serialized = serializeDiagnosticError(extra.error, extra.secrets)
      this.authLog({
        level,
        module: 'auth',
        event,
        msg: scrubSecretText(msg, extra.secrets),
        ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
        ...(extra.data ? { data: extra.data } : {}),
        ...(serialized ? { error: serialized } : {}),
      })
    } catch { /* diagnostics must never disrupt auth state machine */ }
  }

  private publish(state: TpcoworkHubAccountState): TpcoworkHubAccountState {
    this.snapshot = state
    if (!this.disposed) {
      try { this.changed(state) }
      catch (error) {
        this.emitLog('error', 'auth.publish.failed', 'TP Cowork Hub account state could not be delivered to the application.', {
          data: { status: state.status, phase: state.phase }, error,
        })
      }
    }
    return state
  }

  private async read(): Promise<TpcoworkHubAccountState> {
    const value = await this.invoke('account', {})
    if (!record(value) || typeof value.configured !== 'boolean'
      || !['signed_out', 'signed_in', 'expired', 'unconfigured'].includes(String(value.state))) throw new AuthenticationError('failed')
    const status = value.state as 'signed_out' | 'signed_in' | 'expired' | 'unconfigured'
    let user: TpcoworkHubAccountState['user']
    if (status === 'signed_in' && value.user !== undefined) {
      if (!record(value.user) || typeof value.user.id !== 'string' || typeof value.user.username !== 'string'
        || (value.user.name !== undefined && typeof value.user.name !== 'string')) throw new AuthenticationError('failed')
      user = { id: value.user.id, username: value.user.username, ...(value.user.name === undefined ? {} : { name: value.user.name }) }
    }
    return { status, phase: 'idle', ...(user === undefined ? {} : { user }) }
  }

  /** @returns the current Host account; preserves a signed-in snapshot on transient read failure. */
  async state(): Promise<TpcoworkHubAccountState> {
    if (this.pending !== undefined || this.signingOut !== undefined) return this.snapshot
    const generation = this.generation
    let state: TpcoworkHubAccountState
    try { state = await this.read() }
    catch (error) {
      const keptSignedIn = generation === this.generation && this.snapshot.status === 'signed_in'
      this.emitLog('warn', 'auth.state.read_failed', 'Failed to read TP Cowork Hub account state from Host.', {
        data: { previousStatus: this.snapshot.status, keptSignedIn }, error,
      })
      if (keptSignedIn) return this.snapshot
      state = { status: 'unavailable', phase: 'idle', error: 'failed' }
    }
    return generation === this.generation ? this.publish(state) : this.snapshot
  }

  /** @returns the coalesced authentication result after explicit website confirmation. */
  start(): Promise<TpcoworkHubAccountState> {
    if (this.disposed) return Promise.resolve({ status: 'unavailable', phase: 'idle', error: 'failed' })
    if (this.signingOut !== undefined) return this.signingOut
    if (this.pending !== undefined) return this.pending
    this.generation++
    const attempt: AuthenticationAttempt = { controller: new AbortController(), committing: false }
    this.attempt = attempt
    const { error: _previousError, ...previous } = this.snapshot
    this.publish({ ...previous, phase: 'waiting' })
    this.pending = this.authenticate(attempt).finally(() => {
      if (this.attempt === attempt) {
        this.pending = undefined
        this.attempt = undefined
      }
    })
    return this.pending
  }

  /**
   * Complete sign-in from a `dsh://auth?code=...` protocol invocation delivered by the desktop shell.
   * Accepted regardless of whether `start()` is currently waiting (covers waiting login, portal cold/warm launch,
   * and account switching while already signed in).
   */
  async handleProtocolAuth(code: string): Promise<TpcoworkHubAccountState> {
    if (this.disposed) return { status: 'unavailable', phase: 'idle', error: 'failed' }
    if (typeof code !== 'string' || !HANDOFF_CODE_PATTERN.test(code)) {
      this.emitLog('warn', 'auth.protocol.invalid_code', 'Rejected protocol handoff auth with invalid code format.', {
        data: { codeType: typeof code, length: typeof code === 'string' ? code.length : 0 },
        secrets: typeof code === 'string' && code.length > 0 ? [code] : [],
      })
      return this.snapshot
    }
    while (this.signingOut !== undefined || (this.pending !== undefined && this.attempt?.committing === true)) {
      if (this.activeProtocolCode === code && this.pending !== undefined) return this.pending
      await (this.signingOut ?? this.pending)
      if (this.disposed) return { status: 'unavailable', phase: 'idle', error: 'failed' }
    }
    const priorSignedIn: TpcoworkHubAccountState | undefined = this.snapshot.status === 'signed_in'
      ? { status: 'signed_in', phase: 'idle', ...(this.snapshot.user === undefined ? {} : { user: this.snapshot.user }) }
      : undefined
    this.generation++
    this.activeProtocolCode = code
    if (this.attempt !== undefined && !this.attempt.committing && this.pending !== undefined) {
      const waitingAttempt = this.attempt
      const pendingStart = this.pending
      waitingAttempt.committing = true
      const commitPromise = this.commitProtocolAuth(code, priorSignedIn).finally(() => {
        if (this.activeProtocolCode === code) this.activeProtocolCode = undefined
      })
      waitingAttempt.takenOverBy = commitPromise
      waitingAttempt.cancelWait?.()
      waitingAttempt.controller.abort()
      return pendingStart
    }
    const attempt: AuthenticationAttempt = { controller: new AbortController(), committing: true }
    this.attempt = attempt
    const pending = this.commitProtocolAuth(code, priorSignedIn).finally(() => {
      if (this.activeProtocolCode === code) this.activeProtocolCode = undefined
      if (this.attempt === attempt) {
        this.pending = undefined
        this.attempt = undefined
      }
    })
    this.pending = pending
    return pending
  }

  private async commitProtocolAuth(
    code: string,
    priorSignedIn: TpcoworkHubAccountState | undefined,
  ): Promise<TpcoworkHubAccountState> {
    const startedAt = Date.now()
    const { error: _previousError, ...previous } = this.snapshot
    this.publish({ ...previous, phase: 'committing' })
    try {
      const accepted = await this.invoke('acceptHandoffCode', { request: { code } })
      if (!record(accepted) || accepted.configured !== true) throw new AuthenticationError('failed')
      const account = await this.read()
      if (account.status !== 'signed_in') throw new AuthenticationError('failed')
      const published = this.publish(account)
      try { this.focusOwner() }
      catch (error) {
        this.emitLog('warn', 'auth.focus.failed', 'TP Cowork Hub signed in via protocol handoff, but the application window could not be focused.', { error })
      }
      return published
    } catch (error) {
      this.emitLog('warn', 'auth.protocol.exchange_failed', 'Protocol handoff code sign-in failed.', {
        durationMs: Date.now() - startedAt,
        data: { hadSignedInSession: priorSignedIn !== undefined },
        error,
        secrets: [code],
      })
      let state: TpcoworkHubAccountState
      try {
        state = await this.read()
      } catch (readError) {
        this.emitLog('warn', 'auth.state.read_failed', 'Failed to refresh account state after protocol handoff failure.', {
          error: readError,
          secrets: [code],
        })
        if (priorSignedIn !== undefined) return this.publish(priorSignedIn)
        return this.publish({ status: 'unavailable', phase: 'idle', error: 'failed' })
      }
      if (state.status === 'signed_in') return this.publish(state)
      return this.publish({ ...state, phase: 'idle', error: 'failed' })
    }
  }

  private async authenticate(attempt: AuthenticationAttempt): Promise<TpcoworkHubAccountState> {
    const startedAt = Date.now()
    try {
      const options = await this.invoke('browserAuth', {}, attempt.controller.signal)
      if (attempt.takenOverBy !== undefined) return await attempt.takenOverBy
      attempt.controller.signal.throwIfAborted()
      if (!record(options) || typeof options.loginUrl !== 'string' || typeof options.timeoutMs !== 'number'
        || !Number.isFinite(options.timeoutMs) || options.timeoutMs < 1000) throw new AuthenticationError('failed')
      const mode = options.mode === undefined ? 'loopback' : options.mode
      if (mode !== 'loopback' && mode !== 'protocol') throw new AuthenticationError('failed')
      const login = new URL(options.loginUrl)
      if (mode === 'protocol' ? !allowedSsoPortalUrl(login) : !allowedHubUrl(login)) throw new AuthenticationError('failed')
      const state = mode === 'protocol'
        ? await this.protocolSession(login, options.timeoutMs, attempt)
        : await this.browserSession(login, options.timeoutMs, attempt)
      if (attempt.takenOverBy !== undefined) return await attempt.takenOverBy
      const published = this.publish(state)
      try { this.focusOwner() }
      catch (error) {
        this.emitLog('warn', 'auth.focus.failed', 'TP Cowork Hub signed in, but the application window could not be focused.', { error })
      }
      return published
    } catch (error) {
      if (attempt.takenOverBy !== undefined) return await attempt.takenOverBy
      const code = attempt.controller.signal.aborted ? 'cancelled' : error instanceof AuthenticationError ? error.code : 'failed'
      if (code !== 'cancelled') {
        this.emitLog('warn', code === 'timeout' ? 'auth.oauth.timeout' : 'auth.oauth.failed',
          `System-browser OAuth sign-in ended with '${code}'.`, { durationMs: Date.now() - startedAt, data: { code }, error })
      }
      let state: TpcoworkHubAccountState
      try { state = await this.read() }
      catch (readError) {
        this.emitLog('warn', 'auth.state.read_failed', 'Failed to refresh account state after OAuth termination.', { error: readError })
        state = { status: 'unavailable', phase: 'idle' }
      }
      return this.publish({ ...state, ...(code === 'cancelled' ? {} : { error: code }) })
    }
  }

  private async protocolSession(login: URL, timeoutMs: number, attempt: AuthenticationAttempt): Promise<TpcoworkHubAccountState> {
    let deadline: ReturnType<typeof setTimeout> | undefined
    let abort = (): void => {}
    try {
      return await new Promise<TpcoworkHubAccountState>((resolve, reject) => {
        let settled = false
        const finish = (value: TpcoworkHubAccountState | AuthenticationError): void => {
          if (settled) return
          settled = true
          clearTimeout(deadline)
          deadline = undefined
          if (value instanceof AuthenticationError) reject(value)
          else resolve(value)
        }
        abort = () => { finish(new AuthenticationError('cancelled')) }
        attempt.cancelWait = abort
        attempt.controller.signal.addEventListener('abort', abort, { once: true })
        if (attempt.controller.signal.aborted) { abort(); return }
        deadline = setTimeout(() => { finish(new AuthenticationError('timeout')) }, timeoutMs)
        const portalUrl = login.pathname === '/' && !login.search && !login.hash ? login.origin : login.href
        void this.openBrowser(portalUrl).catch(error => {
          this.emitLog('error', 'auth.oauth.browser_open_failed', 'Failed to launch system browser for unified portal sign-in.', {
            data: { loginOrigin: login.origin, mode: 'protocol' }, error,
          })
          finish(new AuthenticationError('failed'))
        })
      })
    } finally {
      clearTimeout(deadline)
      attempt.cancelWait = undefined
      attempt.controller.signal.removeEventListener('abort', abort)
    }
  }

  private focusOwner(): void {
    const owner = this.owner()
    if (owner === undefined || owner.isDestroyed()) return
    if (owner.isMinimized()) owner.restore()
    owner.show()
    if (this.platform === 'win32') {
      // Windows foreground lock can keep the system browser above Electron when OAuth completes;
      // briefly elevating always-on-top raises Z-order and always resets in finally.
      if (!(owner.isAlwaysOnTop?.() ?? false) && typeof owner.setAlwaysOnTop === 'function') {
        try {
          owner.setAlwaysOnTop(true, 'screen-saver')
          owner.moveTop?.()
          owner.focus()
        } finally {
          if (!owner.isDestroyed()) owner.setAlwaysOnTop(false)
        }
        return
      }
      owner.moveTop?.()
      owner.focus()
      return
    }
    if (this.platform === 'darwin') {
      this.focusApp()
      owner.focus()
      return
    }
    owner.moveTop?.()
    owner.focus()
  }

  private async browserSession(login: URL, timeoutMs: number, attempt: AuthenticationAttempt): Promise<TpcoworkHubAccountState> {
    const state = randomBytes(32).toString('base64url')
    const server = createServer()
    let deadline: ReturnType<typeof setTimeout> | undefined
    let abort = (): void => {}
    try {
      return await new Promise<TpcoworkHubAccountState>((resolve, reject) => {
        let settled = false
        let accepting = false
        let callbackHost = ''
        const finish = (value: TpcoworkHubAccountState | AuthenticationError): void => {
          if (settled) return
          settled = true
          if (value instanceof AuthenticationError) reject(value)
          else resolve(value)
        }
        const respond = (response: ServerResponse, status: number, result: string, complete?: () => void): void => {
          if (response.destroyed || response.writableEnded) { complete?.(); return }
          if (complete !== undefined) response.once('close', complete)
          response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' })
          response.end(JSON.stringify({ status: result }), complete)
        }
        server.on('request', (request, response) => {
          if (request.headers.host !== callbackHost || request.headers.origin !== login.origin || request.url !== '/callback') {
            this.emitLog('warn', 'auth.oauth.callback_rejected', 'Rejected OAuth loopback callback due to host, origin, or path mismatch.', {
              data: { status: 403, reason: 'host_or_origin_mismatch', method: request.method, path: request.url?.split('?')[0], origin: request.headers.origin ?? null, expectedOrigin: login.origin },
            })
            respond(response, 403, 'rejected'); return
          }
          response.setHeader('access-control-allow-origin', login.origin)
          response.setHeader('vary', 'Origin')
          if (request.method === 'OPTIONS') {
            response.setHeader('access-control-allow-methods', 'POST')
            response.setHeader('access-control-allow-headers', 'content-type')
            response.setHeader('access-control-allow-private-network', 'true')
            respond(response, 204, 'ready'); return
          }
          if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json') {
            this.emitLog('warn', 'auth.oauth.callback_rejected', 'Rejected OAuth callback with unexpected method or content-type.', {
              data: { status: 405, reason: 'method_or_content_type', method: request.method, contentType: request.headers['content-type'] ?? null },
            })
            respond(response, 405, 'rejected'); return
          }
          let body = ''
          let bytes = 0
          let oversized = false
          request.setEncoding('utf8')
          request.on('error', error => {
            this.emitLog('warn', 'auth.oauth.callback_rejected', 'OAuth callback request stream error.', { data: { status: 400, reason: 'stream_error' }, error })
            respond(response, 400, 'rejected')
          })
          request.on('data', (chunk: string) => {
            bytes += Buffer.byteLength(chunk)
            if (bytes > 65536) {
              if (!oversized) {
                this.emitLog('warn', 'auth.oauth.callback_rejected', 'Rejected oversized OAuth callback payload.', { data: { status: 413, reason: 'payload_too_large', bytes } })
              }
              oversized = true; body = ''; respond(response, 413, 'rejected')
            } else if (!oversized) body += chunk
          })
          request.on('end', () => {
            if (oversized) return
            let payload: unknown
            try { payload = JSON.parse(body) }
            catch (error) {
              this.emitLog('warn', 'auth.oauth.callback_rejected', 'Rejected OAuth callback with malformed JSON.', { data: { status: 400, reason: 'invalid_json' }, error })
              respond(response, 400, 'rejected'); return
            }
            body = ''
            if (!record(payload) || payload.state !== state) {
              this.emitLog('warn', 'auth.oauth.callback_rejected', 'Rejected OAuth callback due to state mismatch.', { data: { status: 403, reason: 'state_mismatch' } })
              respond(response, 403, 'rejected'); return
            }
            if (settled || accepting) {
              this.emitLog('warn', 'auth.oauth.callback_rejected', 'Rejected duplicate or already-settled OAuth callback.', { data: { status: 409, reason: 'duplicate_or_settled' } })
              respond(response, 409, 'expired'); return
            }
            if (payload.action === 'cancel') {
              respond(response, 200, 'cancelled', () => { finish(new AuthenticationError('cancelled')) }); return
            }
            if (payload.action !== 'confirm' || typeof payload.token !== 'string'
              || payload.token.length === 0 || payload.token.length > 32768) {
              this.emitLog('warn', 'auth.oauth.callback_rejected', 'Rejected OAuth callback with invalid action or token shape.', { data: { status: 400, reason: 'invalid_action_or_token' } })
              respond(response, 400, 'rejected'); return
            }
            accepting = true
            attempt.committing = true
            clearTimeout(deadline)
            this.publish({ ...this.snapshot, phase: 'committing' })
            const token = payload.token
            void (async () => {
              const accepted = await this.invoke('acceptBrowserSession', { request: { token } }, attempt.controller.signal)
              if (!record(accepted) || accepted.configured !== true) throw new AuthenticationError('failed')
              const account = await this.read()
              if (account.status !== 'signed_in') throw new AuthenticationError('failed')
              respond(response, 200, 'signed_in', () => { finish(account) })
            })().catch(error => {
              this.emitLog('error', 'auth.oauth.accept_failed', 'Host rejected or failed to commit OAuth browser session.', {
                error, secrets: [token, state],
              })
              respond(response, 400, 'failed', () => { finish(new AuthenticationError('failed')) })
            })
          })
        })
        server.on('error', error => {
          this.emitLog('error', 'auth.oauth.server_error', 'OAuth loopback callback server error.', { error })
          finish(new AuthenticationError('failed'))
        })
        abort = () => { finish(new AuthenticationError('cancelled')) }
        attempt.cancelWait = abort
        server.listen(0, '127.0.0.1', () => {
          attempt.controller.signal.addEventListener('abort', abort, { once: true })
          if (attempt.controller.signal.aborted) { abort(); return }
          const address = server.address()
          if (address === null || typeof address === 'string') { finish(new AuthenticationError('failed')); return }
          callbackHost = `127.0.0.1:${address.port}`
          const url = new URL(login)
          url.searchParams.set('redirect_uri', `http://${callbackHost}/callback`)
          url.searchParams.set('state', state)
          deadline = setTimeout(() => { finish(new AuthenticationError('timeout')) }, timeoutMs)
          void this.openBrowser(url.href).catch(error => {
            this.emitLog('error', 'auth.oauth.browser_open_failed', 'Failed to launch system browser for OAuth authorization.', {
              data: { loginOrigin: login.origin, port: address.port }, error, secrets: [state],
            })
            finish(new AuthenticationError('failed'))
          })
        })
      })
    } finally {
      clearTimeout(deadline)
      attempt.cancelWait = undefined
      attempt.controller.signal.removeEventListener('abort', abort)
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  }

  /** @returns after the active login has stopped; an ongoing Host commit is allowed to settle. */
  async cancel(): Promise<TpcoworkHubAccountState> {
    if (this.attempt !== undefined && !this.attempt.committing) this.attempt.controller.abort()
    return await this.pending ?? this.snapshot
  }

  /** @returns after clearing the shared Host session, or a visible failure if deletion fails. */
  signOut(): Promise<TpcoworkHubAccountState> {
    if (this.signingOut !== undefined) return this.signingOut
    this.generation++
    this.signingOut = (async () => {
      await this.cancel()
      this.publish({ ...this.snapshot, phase: 'committing' })
      try { await this.invoke('logout', {}); return this.publish(await this.read()) }
      catch (error) {
        this.emitLog('warn', 'auth.sign_out.failed', 'Sign-out RPC failed.', { error })
        return this.publish({ status: 'unavailable', phase: 'idle', error: 'failed' })
      }
    })().finally(() => { this.signingOut = undefined })
    return this.signingOut
  }

  /**
   * Independently re-verify a Host-prepared installer inside `pending-updates` and launch the platform updater.
   * Renderer passes only the target version string; installer path and SHA-256 come strictly from Host RPC.
   */
  installUpdate(version: string): Promise<TpcoworkHubInstallUpdateResult> {
    if (this.disposed) return Promise.resolve({ ok: false, error: 'disposed' })
    const normalizedVersion = typeof version === 'string' ? version.trim() : ''
    if (!UPDATE_VERSION_PATTERN.test(normalizedVersion)) {
      return Promise.resolve({ ok: false, error: 'invalid-version' })
    }
    if (this.installingUpdate !== undefined) return this.installingUpdate
    const run = this.performInstallUpdate(normalizedVersion).finally(() => {
      if (this.installingUpdate === run) this.installingUpdate = undefined
    })
    this.installingUpdate = run
    return run
  }

  private async performInstallUpdate(version: string): Promise<TpcoworkHubInstallUpdateResult> {
    let prepared: unknown
    try {
      prepared = await this.invoke('preparedUpdate', { request: { version } })
    } catch (error) {
      this.emitLog('warn', 'update.install.prepare_failed', 'Failed to query Host for prepared update package.', {
        data: { version }, error,
      })
      return { ok: false, error: 'prepare-failed' }
    }
    if (!record(prepared)
      || prepared.version !== version
      || typeof prepared.installerPath !== 'string'
      || typeof prepared.sha256 !== 'string'
      || typeof prepared.fileName !== 'string') {
      this.emitLog('warn', 'update.install.invalid_metadata', 'Host returned invalid prepared update metadata.', {
        data: { version },
      })
      return { ok: false, error: 'invalid-metadata' }
    }

    const pendingDir = this.pendingUpdatesDir ?? resolvePendingUpdatesDir()
    const verification = await verifyPreparedInstaller({
      installerPath: prepared.installerPath,
      expectedSha256: prepared.sha256,
      pendingDir,
      platform: this.platform,
    })
    if (!verification.ok) {
      this.emitLog('error', 'update.install.verification_failed', `Main process rejected prepared installer (${verification.code}).`, {
        data: { version, platform: this.platform, code: verification.code },
      })
      return { ok: false, error: verification.code }
    }

    const realPath = verification.realPath
    this.emitLog('info', 'update.install.verified', `Verified prepared installer for v${version}.`, {
      data: { version, platform: this.platform, size: verification.size },
    })
    const revealFallback = (reason: string, failureError = 'reveal-failed'): TpcoworkHubInstallUpdateResult => {
      try {
        this.revealInstaller(realPath)
      } catch (error) {
        this.emitLog('error', 'update.install.reveal_failed', 'Failed to reveal installer in file manager.', {
          data: { version, platform: this.platform, reason }, error,
        })
        return { ok: false, error: failureError }
      }
      this.emitLog('info', 'update.install.revealed', `Revealed verified installer in file manager (${reason}).`, {
        data: { version, platform: this.platform, reason },
      })
      return { ok: true, mode: 'revealed', installerPath: realPath }
    }

    if (this.platform === 'win32') {
      if (typeof this.openInstaller !== 'function') {
        return revealFallback('missing-open-hook')
      }
      let openError = ''
      let thrownError: unknown
      try {
        const result = await this.openInstaller(realPath)
        openError = typeof result === 'string' ? result : String(result ?? 'open-failed')
      } catch (error) {
        thrownError = error
        openError = error instanceof Error ? error.message : String(error)
      }
      if (openError !== '' || thrownError !== undefined) {
        this.emitLog('error', 'update.install.open_failed', 'Failed to open Windows installer via native shell.', {
          data: { version, platform: 'win32', openError: openError || 'open-failed' },
          ...(thrownError !== undefined ? { error: thrownError } : {}),
        })
        return revealFallback('open-failed', 'launch-failed')
      }
      this.emitLog('info', 'update.install.launched', `Opened visible Windows installer for v${version}.`, {
        data: { version, platform: 'win32', mode: 'visible-installer' },
      })
      if (typeof this.quitAndLaunchUpdater !== 'function') {
        this.emitLog('warn', 'update.install.quit_unavailable', 'Windows installer opened, but desktop quit hook is unavailable.', {
          data: { version, platform: 'win32', mode: 'visible-installer' },
        })
        return { ok: true, mode: 'revealed', installerPath: realPath }
      }
      try {
        const quitStarted = await this.quitAndLaunchUpdater()
        if (quitStarted === false) {
          this.emitLog('warn', 'update.install.quit_skipped', 'Windows installer opened, but desktop quit was not started (already quitting or declined).', {
            data: { version, platform: 'win32', mode: 'visible-installer', quitStarted: false },
          })
          return { ok: true, mode: 'revealed', installerPath: realPath }
        }
        return { ok: true, mode: 'launched', installerPath: realPath }
      } catch (error) {
        this.emitLog('error', 'update.install.quit_failed', 'Windows installer opened, but desktop quit failed.', {
          data: { version, platform: 'win32', mode: 'visible-installer' }, error,
        })
        return { ok: true, mode: 'revealed', installerPath: realPath }
      }
    }

    if (this.platform === 'linux') {
      const openOrRevealLinuxFallback = (reason: string): TpcoworkHubInstallUpdateResult => {
        const openers: Array<{ kind: 'xdg-open' | 'gio'; path: string }> = []
        const xdgOpenPath = this.findCommand('xdg-open')
        if (xdgOpenPath) openers.push({ kind: 'xdg-open', path: xdgOpenPath })
        const gioPath = this.findCommand('gio')
        if (gioPath) openers.push({ kind: 'gio', path: gioPath })

        const tryOpener = (index: number): TpcoworkHubInstallUpdateResult => {
          const opener = openers[index]
          if (!opener) {
            return revealFallback(index === 0 ? reason : `${reason}-opener-failed`)
          }
          const spec = buildLinuxPackageOpenerSpawnSpec({
            installerPath: realPath,
            openerKind: opener.kind,
            openerPath: opener.path,
          })
          let failedSync = false
          let handledFailure = false
          let returned = false
          const onOpenerFailed = (event: string, error?: unknown, exitCode?: number): void => {
            if (handledFailure) return
            handledFailure = true
            this.emitLog('warn', 'update.install.linux_opener_failed', `Failed to open Linux package via ${opener.kind}.`, {
              data: {
                version,
                platform: 'linux',
                opener: opener.kind,
                reason,
                event,
                ...(exitCode === undefined ? {} : { exitCode }),
              },
              ...(error === undefined ? {} : { error }),
            })
            if (returned) {
              if (!this.disposed) void tryOpener(index + 1)
            } else {
              failedSync = true
            }
          }
          try {
            const child = this.spawnUpdater(spec.command, spec.args, spec.options)
            child.on?.('error', error => { onOpenerFailed('error', error) })
            child.on?.('exit', code => {
              if (typeof code === 'number' && code !== 0) onOpenerFailed('exit', undefined, code)
            })
            if (failedSync) {
              return tryOpener(index + 1)
            }
            child.unref?.()
            returned = true
            this.emitLog('info', 'update.install.opened', `Opened verified Linux installer via ${opener.kind} (${reason}).`, {
              data: { version, platform: 'linux', opener: opener.kind, reason },
            })
            return { ok: true, mode: 'revealed', installerPath: realPath }
          } catch (error) {
            onOpenerFailed('throw', error)
            return tryOpener(index + 1)
          }
        }

        return tryOpener(0)
      }

      const pkexecPath = this.findCommand('pkexec')
      const dpkgPath = this.findCommand('dpkg')
      const aptPath = this.findCommand('apt-get')
      const toolKind: 'dpkg' | 'apt-get' | null = dpkgPath ? 'dpkg' : aptPath ? 'apt-get' : null
      const toolPath = dpkgPath ?? aptPath
      if (!pkexecPath || !toolKind || !toolPath || typeof this.quitAndLaunchUpdater !== 'function') {
        return openOrRevealLinuxFallback(!pkexecPath ? 'no-pkexec' : !toolPath ? 'no-pkg-tool' : 'missing-quit-hook')
      }
      const relaunchPath = resolveLinuxRelaunchExecutable(this.execPath)
      const spec = buildLinuxUpdaterSpawnSpec({
        installerPath: realPath,
        pkexecPath,
        toolKind,
        toolPath,
        relaunchPath,
      })
      try {
        const quitStarted = await this.quitAndLaunchUpdater(() => {
          const child = this.spawnUpdater(spec.command, spec.args, spec.options)
          child.on?.('error', error => {
            this.emitLog('error', 'update.install.spawn_error', 'Linux updater helper process emitted an error.', {
              data: { version, platform: 'linux', tool: toolKind }, error,
            })
          })
          child.unref?.()
        })
        if (quitStarted === false) {
          this.emitLog('warn', 'update.install.quit_skipped', 'Elevated Linux upgrade was not started because desktop quit was skipped.', {
            data: { version, platform: 'linux', tool: toolKind, quitStarted: false },
          })
          return { ok: true, mode: 'revealed', installerPath: realPath }
        }
        this.emitLog('info', 'update.install.launched', `Scheduled elevated Linux package upgrade for v${version}.`, {
          data: { version, platform: 'linux', tool: toolKind, hasRelaunch: Boolean(relaunchPath) },
        })
        return { ok: true, mode: 'launched', installerPath: realPath }
      } catch (error) {
        this.emitLog('warn', 'update.install.launch_failed_fallback', 'Elevated Linux upgrade failed to launch; falling back to desktop package opener.', {
          data: { version, platform: 'linux', tool: toolKind }, error,
        })
        return openOrRevealLinuxFallback('launch-failed')
      }
    }

    if (this.platform === 'darwin' && typeof this.openInstaller === 'function') {
      let openError = ''
      let thrownError: unknown
      try {
        const result = await this.openInstaller(realPath)
        openError = typeof result === 'string' ? result : String(result ?? 'open-failed')
      } catch (error) {
        thrownError = error
        openError = error instanceof Error ? error.message : String(error)
      }
      if (openError === '' && thrownError === undefined) {
        this.emitLog('info', 'update.install.opened', `Opened verified macOS installer for v${version}.`, {
          data: { version, platform: 'darwin', mode: 'open-installer' },
        })
        return { ok: true, mode: 'revealed', installerPath: realPath }
      }
      this.emitLog('warn', 'update.install.open_failed', 'Failed to open macOS installer via native shell; falling back to reveal.', {
        data: { version, platform: 'darwin', openError: openError || 'open-failed' },
        ...(thrownError !== undefined ? { error: thrownError } : {}),
      })
      return revealFallback('open-failed')
    }

    return revealFallback('platform-manual')
  }

  /** Stop publishing, detach wake listeners, cancel pending authentication and await callback listener cleanup. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.detachPowerMonitor?.()
    this.detachPowerMonitor = undefined
    await this.cancel()
    await this.signingOut
    this.closeOwnedLogger?.()
  }
}

/** Factory consumed by the desktop shell's generic native-plugin loader. */
export function createDesktopTpcoworkHub(options: DesktopTpcoworkHubOptions): DesktopTpcoworkHub {
  return new DesktopTpcoworkHub(
    options.owner,
    createTpcoworkHubClient(options.hostUrl, options.send),
    options.changed,
    undefined,
    options.log,
    {
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.focusApp === undefined ? {} : { focusApp: options.focusApp }),
      ...(options.powerMonitor === undefined ? {} : { powerMonitor: options.powerMonitor }),
      ...(options.quitAndLaunchUpdater === undefined ? {} : { quitAndLaunchUpdater: options.quitAndLaunchUpdater }),
      ...(options.openInstaller === undefined ? {} : { openInstaller: options.openInstaller }),
      ...(options.revealInstaller === undefined ? {} : { revealInstaller: options.revealInstaller }),
      ...(options.pendingUpdatesDir === undefined ? {} : { pendingUpdatesDir: options.pendingUpdatesDir }),
      ...(options.spawnUpdater === undefined ? {} : { spawnUpdater: options.spawnUpdater }),
      ...(options.findCommand === undefined ? {} : { findCommand: options.findCommand }),
      ...(options.execPath === undefined ? {} : { execPath: options.execPath }),
    },
  )
}
