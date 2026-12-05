/**
 * Self-contained Electron main-process half of TP Cowork diagnostics (Plan A).
 * Runs inside the browser plugin's desktop payload (`tpcowork-browser/lib/desktop.js`) with
 * ZERO `@deepseek-ai/cordis` imports:
 *  - Atomically writes `$DSH_HOME/logs/desktop-runtime.json` (`0o600`) for Host bundle handoff.
 *  - Persists structured `main-YYYY-MM-DD.jsonl` and `renderer-YYYY-MM-DD.jsonl` logs sharing a
 *    7-day / 200 MiB retention pool and redactionVersion 2 rules.
 *  - Observes main-process uncaught exceptions & rejections via `uncaughtExceptionMonitor` without
 *    calling `reportFatal` or altering Electron's exit semantics.
 *  - Subscribes to `child-process-gone`, `render-process-gone`, and window `webContents` events
 *    (`console-message` warn/error, `unresponsive`, `did-fail-load`, `preload-error`).
 *  - Handles `logRendererEvent`, `feedbackScreenshot`, and `export` (native save dialog -> single
 *    10 MiB ZIP with `includeSession: false`) over the existing `browserAutomation` diagnostics channel.
 */
import { app, dialog, shell, type BrowserWindow, type MessageBoxOptions, type SaveDialogOptions } from 'electron'
import { release } from 'node:os'
import { join } from 'node:path'
import { createDiagnosticsArchive, exportDiagnosticsArchiveToPath, MAX_DIAGNOSTIC_BUNDLE_BYTES } from './archive.ts'
import type { DiagnosticLogLevel } from './contract.ts'
import { JsonlLogSink } from './log-files.ts'
import { maskSecrets, truncateText } from './mask-secrets.ts'
import { desktopRuntimeFile, hostLogsDir, LOG_LIMITS, LOG_RETENTION_DAYS } from './paths.ts'
import { formatLocalIso, sanitizeUrlForLog, serializeDiagnosticError, writeDesktopRuntimeInfo } from './runtime-info.ts'

export type DiagnosticsLocale = 'zh' | 'en'

/** Privacy confirmation copy naming what the local diagnostic archive contains. */
export const PRIVACY_COPY: Record<DiagnosticsLocale, {
  title: string
  saveTitle: string
  message: string
  detail: string
  confirm: string
  cancel: string
  failed: string
}> = {
  zh: {
    title: '导出诊断信息',
    saveTitle: '保存诊断日志包',
    message: '分享诊断包前请先检查其中的内容。',
    detail: '诊断包包含最近的应用日志、崩溃报告、本地崩溃转储和系统信息（默认不包含会话记录）。日志可能包含本地路径、工作区 ID 和会话 ID，崩溃转储可能包含进程内存片段。系统会对日志中可识别的认证凭据进行脱敏，但公开上传前仍应检查诊断包。',
    confirm: '导出',
    cancel: '取消',
    failed: '无法导出诊断信息',
  },
  en: {
    title: 'Export Diagnostics',
    saveTitle: 'Save Diagnostic Archive',
    message: 'Review the diagnostic archive before sharing it.',
    detail: 'The archive contains recent application logs, crash reports, local crash dumps, and system information (session transcripts are excluded). Logs may contain local paths, workspace IDs, and session IDs. Crash dumps may contain fragments of process memory. Authentication credentials are masked in logs when recognized, but you should still review the archive before uploading it publicly.',
    confirm: 'Export',
    cancel: 'Cancel',
    failed: 'Could not export diagnostics',
  },
}

export type DiagnosticsResult =
  | { readonly status: 'exported'; readonly path: string }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly message: string }

export interface DesktopDiagnosticsOptions {
  readonly window: () => BrowserWindow | undefined
  readonly userData: string
}

/** Minimal process surface for non-fatal uncaught exception & rejection monitoring. */
export interface MainProcessMonitor {
  on(event: 'uncaughtExceptionMonitor', listener: (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void): unknown
  off(event: 'uncaughtExceptionMonitor', listener: (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void): unknown
}

/** Electron surfaces used here; tests pass fakes. */
export interface DesktopDiagnosticsRuntime {
  readonly logsDir: string
  readonly crashDumpsDir: string
  readonly downloadsDir?: string | undefined
  readonly appName: string
  readonly appVersion: string
  readonly locale?: string
  readonly process?: MainProcessMonitor
  readonly now?: () => Date
  readonly rendererRateLimitMax?: number
  readonly rendererRateLimitWindowMs?: number
  showMessageBox(window: BrowserWindow | undefined, options: MessageBoxOptions): Promise<{ response: number }>
  showSaveDialog?(window: BrowserWindow | undefined, options: SaveDialogOptions): Promise<{ canceled: boolean; filePath?: string }>
  showError(title: string, content: string): void
  reveal(path: string): void
  on(event: string, listener: (...args: unknown[]) => void): void
  off(event: string, listener: (...args: unknown[]) => void): void
}

interface RateLimitState {
  windowStartMs: number
  windowCount: number
  suppressedCount: number
}

interface ParsedRendererEvent {
  readonly level: DiagnosticLogLevel
  readonly module: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly requestId?: string
  readonly traceId?: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: unknown
}

const MAX_RENDERER_DATA_JSON_CHARS = 16_384
const DEFAULT_RATE_LIMIT_MAX = 100
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const trimOpt = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined

const exitCode = (code: number): string => `${String(code)} / 0x${(code >>> 0).toString(16).padStart(8, '0')}`

function defaultArchiveFilename(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `tpcowork-diagnostics-${String(date.getFullYear())}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.zip`
}

function parseRendererEventPayload(raw: unknown): ParsedRendererEvent | undefined {
  if (!isObject(raw)) return undefined
  const source = isObject(raw.entry) ? raw.entry : raw
  const level = source.level
  if (level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error') return undefined
  if (typeof source.msg !== 'string' || source.msg.trim().length === 0) return undefined
  let data: Record<string, unknown> | undefined
  if (isObject(source.data)) {
    try {
      const json = JSON.stringify(source.data)
      data = json.length <= MAX_RENDERER_DATA_JSON_CHARS ? source.data : { truncated: true, rawChars: json.length }
    } catch {
      data = { truncated: true }
    }
  }
  const eventName = trimOpt(source.event)
  const sessionId = trimOpt(source.sessionId)
  const turnId = trimOpt(source.turnId)
  const requestId = trimOpt(source.requestId)
  const traceId = trimOpt(source.traceId)
  const durationMs = typeof source.durationMs === 'number' && Number.isFinite(source.durationMs)
    ? Math.round(source.durationMs)
    : undefined
  return {
    level,
    module: trimOpt(source.module) ?? 'ui',
    ...(eventName ? { event: eventName } : {}),
    msg: truncateText(source.msg, 4096),
    ...(sessionId ? { sessionId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(traceId ? { traceId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(data ? { data } : {}),
    ...(source.error !== undefined ? { error: source.error } : {}),
  }
}

function electronRuntime(): DesktopDiagnosticsRuntime {
  return {
    get logsDir() { return app.getPath('logs') },
    get crashDumpsDir() { return app.getPath('crashDumps') },
    get downloadsDir() {
      try { return app.getPath('downloads') } catch { return undefined }
    },
    get appName() { return app.getName() },
    get appVersion() { return process.env.TPCOWORK_APP_VERSION?.trim() || app.getVersion() },
    get locale() {
      try { return typeof app.getLocale === 'function' ? app.getLocale() : Intl.DateTimeFormat().resolvedOptions().locale }
      catch { return Intl.DateTimeFormat().resolvedOptions().locale }
    },
    showMessageBox: (window, options) => window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options),
    showSaveDialog: (window, options) => window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options),
    showError: (title, content) => { dialog.showErrorBox(title, content) },
    reveal: path => { shell.showItemInFolder(path) },
    on: (event, listener) => { app.on(event as 'quit', listener) },
    off: (event, listener) => { app.off(event as 'quit', listener) },
  }
}

export function createDesktopDiagnostics(options: DesktopDiagnosticsOptions, runtime: DesktopDiagnosticsRuntime = electronRuntime()) {
  const now = runtime.now ?? (() => new Date())
  const rateMax = runtime.rendererRateLimitMax ?? DEFAULT_RATE_LIMIT_MAX
  const rateWindowMs = runtime.rendererRateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS
  const ipcLimit: RateLimitState = { windowStartMs: 0, windowCount: 0, suppressedCount: 0 }
  const consoleLimit: RateLimitState = { windowStartMs: 0, windowCount: 0, suppressedCount: 0 }

  // Hand off Electron log paths & versions to Host collectBundle via $DSH_HOME/logs/desktop-runtime.json.
  try {
    writeDesktopRuntimeInfo({
      logsDir: runtime.logsDir,
      appName: runtime.appName,
      appVersion: runtime.appVersion,
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      osRelease: release(),
      locale: runtime.locale ?? Intl.DateTimeFormat().resolvedOptions().locale,
      pid: process.pid,
      updatedAt: formatLocalIso(now()),
    }, desktopRuntimeFile())
  } catch (error) {
    process.stderr.write(`tpcowork-diagnostics: desktop-runtime.json unavailable: ${error instanceof Error ? error.message : String(error)}\n`)
  }

  let mainSink: JsonlLogSink | undefined
  let rendererSink: JsonlLogSink | undefined
  try {
    const sharedOptions = { ...LOG_LIMITS, managedPrefixes: ['main', 'renderer'] as const, now }
    mainSink = new JsonlLogSink(runtime.logsDir, 'main', sharedOptions)
    rendererSink = new JsonlLogSink(runtime.logsDir, 'renderer', sharedOptions)
    mainSink.purgeOlderThan(LOG_RETENTION_DAYS)
  } catch (error) {
    mainSink = undefined
    rendererSink = undefined
    process.stderr.write(`tpcowork-diagnostics: desktop log unavailable: ${error instanceof Error ? error.message : String(error)}\n`)
  }

  const writeLane = (
    lane: 'main' | 'renderer',
    level: DiagnosticLogLevel,
    moduleName: string,
    event: string,
    msg: string,
    extras?: {
      sessionId?: string
      turnId?: string
      requestId?: string
      traceId?: string
      durationMs?: number
      data?: Record<string, unknown>
      error?: unknown
    },
  ): void => {
    const target = lane === 'renderer' ? rendererSink : mainSink
    if (!target) return
    try {
      const errorInfo = extras?.error !== undefined ? serializeDiagnosticError(extras.error) : undefined
      target.writeRecord({
        ts: formatLocalIso(now()),
        level,
        process: lane,
        module: moduleName,
        event,
        msg: truncateText(maskSecrets(msg), 16_384),
        ...(extras?.sessionId ? { sessionId: extras.sessionId } : {}),
        ...(extras?.turnId ? { turnId: extras.turnId } : {}),
        ...(extras?.requestId ? { requestId: extras.requestId } : {}),
        ...(extras?.traceId ? { traceId: extras.traceId } : {}),
        ...(extras?.durationMs !== undefined ? { durationMs: extras.durationMs } : {}),
        ...(extras?.data ? { data: extras.data } : {}),
        ...(errorInfo ? { error: errorInfo } : {}),
      })
    } catch { /* best-effort diagnostic logging must never throw */ }
  }

  writeLane('main', 'info', 'desktop', 'desktop.started',
    `TP Cowork desktop started (${runtime.appName} ${runtime.appVersion}, ${process.platform}-${process.arch}, electron=${process.versions.electron ?? '?'}, pid=${String(process.pid)})`,
    { data: { appName: runtime.appName, appVersion: runtime.appVersion, platform: process.platform, arch: process.arch, electron: process.versions.electron ?? '', pid: process.pid } },
  )

  const allowRateLimited = (state: RateLimitState, event: string, label: string): boolean => {
    const nowMs = now().getTime()
    if (nowMs - state.windowStartMs >= rateWindowMs) {
      if (state.suppressedCount > 0) {
        const suppressedCount = state.suppressedCount
        state.suppressedCount = 0
        writeLane('renderer', 'warn', 'diagnostics', event, `Suppressed ${String(suppressedCount)} ${label} in the previous window`, {
          data: { suppressedCount },
        })
      }
      state.windowStartMs = nowMs
      state.windowCount = 0
    }
    if (state.windowCount >= rateMax) {
      state.suppressedCount += 1
      return false
    }
    state.windowCount += 1
    return true
  }

  // Observe main-process uncaughtException & unhandledRejection without calling reportFatal or altering exit semantics.
  const processTarget: MainProcessMonitor = runtime.process ?? process
  const onUncaughtMonitor = (error: Error, origin: NodeJS.UncaughtExceptionOrigin): void => {
    try {
      const isRej = origin === 'unhandledRejection'
      const detail = error instanceof Error ? (error.message || error.name) : String(error)
      writeLane(
        'main',
        'error',
        'crash',
        isRej ? 'main.unhandled_rejection' : 'main.uncaught_exception',
        isRej ? `Main unhandled rejection: ${detail}` : `Main uncaught exception: ${detail}`,
        { data: { origin }, error },
      )
    } catch { /* never throw inside uncaughtExceptionMonitor */ }
  }
  try { processTarget.on('uncaughtExceptionMonitor', onUncaughtMonitor) } catch { /* ignore unsupported process mock */ }

  const disposers: Array<() => void> = []
  const attachedContents = new WeakSet<object>()

  const attachWebContents = (win: BrowserWindow | undefined): void => {
    if (!win) return
    try { if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return } catch { return }
    const contents = (win as unknown as { webContents?: { on?: (...args: unknown[]) => unknown; off?: (...args: unknown[]) => unknown; once?: (...args: unknown[]) => unknown } }).webContents
    if (!contents || typeof contents.on !== 'function' || attachedContents.has(contents)) return
    attachedContents.add(contents)
    const label = win === options.window() ? 'main' : `window-${String((win as unknown as { id?: number }).id ?? 'unknown')}`

    const onConsole = (...args: unknown[]): void => {
      try {
        let level: 'warn' | 'error' | undefined
        let message = ''
        let lineNumber: number | undefined
        let sourceId = ''
        const first = args[0]
        if (isObject(first) && typeof first.level === 'string') {
          if (first.level === 'error') level = 'error'
          else if (first.level === 'warning' || first.level === 'warn') level = 'warn'
          message = typeof first.message === 'string' ? first.message : ''
          lineNumber = typeof first.lineNumber === 'number' ? first.lineNumber : undefined
          sourceId = typeof first.sourceId === 'string' ? first.sourceId : ''
        } else if (typeof args[1] === 'number') {
          // Electron deprecated positional signature: (event, level: 0..3, message, line, sourceId).
          if (args[1] === 3) level = 'error'
          else if (args[1] === 2) level = 'warn'
          message = typeof args[2] === 'string' ? args[2] : ''
          lineNumber = typeof args[3] === 'number' ? args[3] : undefined
          sourceId = typeof args[4] === 'string' ? args[4] : ''
        }
        if (!level || !message.trim()) return
        if (!allowRateLimited(consoleLimit, 'renderer.console.throttled', 'renderer console messages')) return
        writeLane('renderer', level, 'ui', 'renderer.console', message, {
          data: {
            window: label,
            ...(sourceId ? { sourceId: sanitizeUrlForLog(sourceId) } : {}),
            ...(lineNumber !== undefined ? { lineNumber } : {}),
          },
        })
      } catch { /* best-effort */ }
    }
    const onUnresponsive = (): void => {
      writeLane('renderer', 'warn', 'ui', 'renderer.unresponsive', `Renderer became unresponsive (${label})`, { data: { window: label } })
    }
    const onDidFailLoad = (_event: unknown, code: unknown, description: unknown, validatedURL: unknown, isMainFrame: unknown): void => {
      if (code === -3) return
      const url = typeof validatedURL === 'string' ? sanitizeUrlForLog(validatedURL) : ''
      writeLane('renderer', 'error', 'ui', 'renderer.did_fail_load',
        `Renderer failed to load (${label}): ${String(code ?? '?')} ${String(description ?? '')}`.trim(),
        { data: { window: label, code, description: String(description ?? ''), ...(url ? { url } : {}), isMainFrame: Boolean(isMainFrame) } },
      )
    }
    const onPreloadError = (_event: unknown, preloadPath: unknown, error: unknown): void => {
      const detail = error instanceof Error ? error.message : String(error ?? 'preload error')
      writeLane('renderer', 'error', 'ui', 'renderer.preload_error', `Renderer preload failed (${label}): ${detail}`, {
        data: { window: label, preloadPath: typeof preloadPath === 'string' ? preloadPath : '' },
        error,
      })
    }

    const pairs: Array<[string, (...args: unknown[]) => void]> = [
      ['console-message', onConsole],
      ['unresponsive', onUnresponsive],
      ['did-fail-load', onDidFailLoad],
      ['preload-error', onPreloadError],
    ]
    for (const [ev, fn] of pairs) contents.on(ev, fn)
    let detached = false
    const detach = (): void => {
      if (detached) return
      detached = true
      if (typeof contents.off === 'function') {
        for (const [ev, fn] of pairs) {
          try { contents.off(ev, fn) } catch { /* ignore already-destroyed webContents */ }
        }
      }
    }
    disposers.push(detach)
    if (typeof contents.once === 'function') {
      try { contents.once('destroyed', detach) } catch { /* ignore */ }
    }
  }

  const childGone = (_event: unknown, details: unknown): void => {
    const row = (details ?? {}) as { type?: string; reason?: string; exitCode?: number; name?: string; serviceName?: string }
    writeLane('main', 'error', 'crash', 'main.child_process_gone',
      `child process gone (type: ${row.type ?? '?'}, name: ${row.name ?? row.serviceName ?? 'unnamed'}, reason: ${row.reason ?? '?'}, exitCode: ${exitCode(row.exitCode ?? 0)})`,
      { data: { type: row.type ?? '?', name: row.name ?? row.serviceName ?? 'unnamed', reason: row.reason ?? '?', exitCode: row.exitCode ?? 0 } },
    )
  }
  const rendererGone = (_event: unknown, _contents: unknown, details: unknown): void => {
    const row = (details ?? {}) as { reason?: string; exitCode?: number }
    writeLane('main', 'error', 'crash', 'renderer.process_gone',
      `renderer process gone (reason: ${row.reason ?? '?'}, exitCode: ${exitCode(row.exitCode ?? 0)})`,
      { data: { reason: row.reason ?? '?', exitCode: row.exitCode ?? 0 } },
    )
  }
  const browserWindowCreated = (_event: unknown, window: unknown): void => {
    attachWebContents(window as BrowserWindow | undefined)
  }

  try {
    runtime.on('child-process-gone', childGone)
    runtime.on('render-process-gone', rendererGone)
    runtime.on('browser-window-created', browserWindowCreated)
  } catch { /* no process events to watch (tests, or an Electron without them) */ }
  attachWebContents(options.window())

  let running: Promise<DiagnosticsResult> | undefined
  const exportDiagnostics = async (locale: DiagnosticsLocale): Promise<DiagnosticsResult> => {
    const copy = PRIVACY_COPY[locale]
    try {
      const confirmation = await runtime.showMessageBox(options.window(), {
        type: 'warning', title: copy.title, message: copy.message, detail: copy.detail,
        buttons: [copy.confirm, copy.cancel], defaultId: 1, cancelId: 1, noLink: true,
      })
      if (confirmation.response !== 0) return { status: 'cancelled' }

      let exportedPath: string
      if (typeof runtime.showSaveDialog === 'function') {
        const defaultDir = runtime.downloadsDir || join(options.userData, 'diagnostics')
        const chosen = await runtime.showSaveDialog(options.window(), {
          title: copy.saveTitle,
          defaultPath: join(defaultDir, defaultArchiveFilename(now())),
          filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
        })
        if (chosen.canceled || !chosen.filePath) return { status: 'cancelled' }
        const exported = await exportDiagnosticsArchiveToPath(chosen.filePath, {
          mainLogsDir: runtime.logsDir,
          hostLogsDir: hostLogsDir(),
          crashDumpsDir: runtime.crashDumpsDir,
          appName: runtime.appName,
          appVersion: runtime.appVersion,
          maxCompressedBytes: MAX_DIAGNOSTIC_BUNDLE_BYTES,
          windowHours: 24,
          includeSession: false,
        })
        exportedPath = exported.path
      } else {
        exportedPath = await createDiagnosticsArchive({
          outDir: join(options.userData, 'diagnostics'),
          mainLogsDir: runtime.logsDir,
          hostLogsDir: hostLogsDir(),
          crashDumpsDir: runtime.crashDumpsDir,
          appName: runtime.appName,
          appVersion: runtime.appVersion,
          includeSession: false,
        })
      }

      writeLane('main', 'info', 'diagnostics', 'diagnostics.export.completed', `diagnostics exported (${exportedPath})`)
      runtime.reveal(exportedPath)
      return { status: 'exported', path: exportedPath }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      writeLane('main', 'error', 'diagnostics', 'diagnostics.export.failed', `diagnostics export failed: ${message}`, { error })
      runtime.showError(copy.failed, message)
      return { status: 'failed', message }
    }
  }

  function request(payload: { action: 'export'; locale?: unknown }): Promise<DiagnosticsResult>
  function request(payload: { action: 'logRendererEvent'; entry?: unknown }): Promise<{ readonly accepted: boolean }>
  function request(payload: unknown): Promise<DiagnosticsResult | { readonly accepted: boolean } | string | null>
  async function request(payload: unknown): Promise<DiagnosticsResult | { readonly accepted: boolean } | string | null> {
    const input = (payload ?? {}) as { action?: unknown; locale?: unknown; entry?: unknown }
    if (input.action === 'logRendererEvent') {
      const parsed = parseRendererEventPayload(input)
      if (!parsed) return { accepted: false }
      if (!allowRateLimited(ipcLimit, 'renderer.log.throttled', 'renderer diagnostic events')) {
        return { accepted: false }
      }
      writeLane('renderer', parsed.level, parsed.module, parsed.event ?? 'renderer.event', parsed.msg, {
        ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        ...(parsed.turnId ? { turnId: parsed.turnId } : {}),
        ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
        ...(parsed.traceId ? { traceId: parsed.traceId } : {}),
        ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
        ...(parsed.data ? { data: parsed.data } : {}),
        ...(parsed.error !== undefined ? { error: parsed.error } : {}),
      })
      return { accepted: true }
    }
    if (input.action === 'feedbackScreenshot') {
      const window = options.window()
      if (!window || window.isDestroyed()) return null
      const image = await window.webContents.capturePage()
      if (image.isEmpty()) return null
      const { width, height } = image.getSize()
      const bounded = Math.max(width, height) > 1600
        ? image.resize(width >= height ? { width: 1600 } : { height: 1600 }) : image
      return 'data:image/jpeg;base64,' + bounded.toJPEG(85).toString('base64')
    }
    if (input.action !== 'export') throw new Error('tpcowork-diagnostics: unknown action')
    running ??= exportDiagnostics(input.locale === 'en' ? 'en' : 'zh').finally(() => { running = undefined })
    return running
  }

  return {
    request,
    dispose(): void {
      try { processTarget.off('uncaughtExceptionMonitor', onUncaughtMonitor) } catch { /* ignore */ }
      try {
        runtime.off('child-process-gone', childGone)
        runtime.off('render-process-gone', rendererGone)
        runtime.off('browser-window-created', browserWindowCreated)
      } catch { /* never subscribed */ }
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* ignore */ }
      }
      mainSink?.close()
      rendererSink?.close()
    },
  }
}
