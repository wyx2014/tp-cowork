/**
 * Desktop main-process half of diagnostics: confirms the privacy notice in a native dialog,
 * builds the schemaVersion: 2 archive off the UI thread, publishes it to `<userData>/diagnostics`,
 * and reveals it in the file manager. Also writes structured main-process logs (process/window
 * failures, browser events, export records) to `app.getPath('logs')`.
 */
import { app, dialog, shell, type BrowserWindow, type MessageBoxOptions } from 'electron'
import { join } from 'node:path'
import { createDiagnosticsArchive, createFeedbackLogArchive } from './archive.ts'
import type { DiagnosticLogLevel } from './contract.ts'
import { localTimestamp } from './file-exporter.ts'
import { JsonlLogSink, LogFileSink } from './log-files.ts'
import { serializeDiagnosticError } from './logger.ts'
import { maskSecrets } from './mask-secrets.ts'
import { hostLogsDir, LOG_LIMITS, LOG_RETENTION_DAYS } from './paths.ts'

export type DiagnosticsLocale = 'zh' | 'en'

/** dsh-desktop's privacy confirmation, naming what this product's archive holds. */
export const PRIVACY_COPY: Record<DiagnosticsLocale, { title: string; message: string; detail: string; confirm: string; cancel: string; failed: string }> = {
  zh: {
    title: '导出诊断信息',
    message: '分享诊断包前请先检查其中的内容。',
    detail: '诊断包包含最近的应用日志、崩溃报告、本地崩溃转储和系统信息。日志可能包含本地路径、工作区 ID 和会话 ID，崩溃转储可能包含进程内存片段。系统会对日志中可识别的认证凭据进行脱敏，但公开上传前仍应检查诊断包。',
    confirm: '导出',
    cancel: '取消',
    failed: '无法导出诊断信息',
  },
  en: {
    title: 'Export Diagnostics',
    message: 'Review the diagnostic archive before sharing it.',
    detail: 'The archive contains recent application logs, crash reports, local crash dumps, and system information. Logs may contain local paths, workspace IDs, and session IDs. Crash dumps may contain fragments of process memory. Authentication credentials are masked in logs when recognized, but you should still review the archive before uploading it publicly.',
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

/** Electron surfaces used here; tests pass fakes. */
export interface DesktopDiagnosticsRuntime {
  readonly logsDir: string
  readonly crashDumpsDir: string
  readonly appName: string
  readonly appVersion: string
  showMessageBox(window: BrowserWindow | undefined, options: MessageBoxOptions): Promise<{ response: number }>
  showError(title: string, content: string): void
  reveal(path: string): void
  on(event: string, listener: (...args: unknown[]) => void): void
  off(event: string, listener: (...args: unknown[]) => void): void
}

function electronRuntime(): DesktopDiagnosticsRuntime {
  return {
    get logsDir() { return app.getPath('logs') },
    get crashDumpsDir() { return app.getPath('crashDumps') },
    get appName() { return app.getName() },
    get appVersion() { return process.env.TPCOWORK_APP_VERSION?.trim() || app.getVersion() },
    showMessageBox: (window, options) => window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options),
    showError: (title, content) => { dialog.showErrorBox(title, content) },
    reveal: path => { shell.showItemInFolder(path) },
    on: (event, listener) => { app.on(event as 'quit', listener) },
    off: (event, listener) => { app.off(event as 'quit', listener) },
  }
}

const exitCode = (code: number): string => `${String(code)} / 0x${(code >>> 0).toString(16).padStart(8, '0')}`

export interface DesktopStructuredLogInput {
  readonly level: DiagnosticLogLevel
  readonly module: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly data?: Record<string, unknown>
  readonly error?: unknown
}

export function createDesktopDiagnostics(options: DesktopDiagnosticsOptions, runtime: DesktopDiagnosticsRuntime = electronRuntime()) {
  let sink: LogFileSink | undefined
  let jsonlSink: JsonlLogSink | undefined
  try {
    sink = new LogFileSink(runtime.logsDir, LOG_LIMITS)
    sink.purgeOlderThan(LOG_RETENTION_DAYS)
    sink.writeHeader(`--- ${runtime.appName} ${runtime.appVersion} desktop ${process.platform}-${process.arch} electron ${process.versions.electron ?? '?'} pid ${String(process.pid)} ${new Date().toISOString()} ---`)
    jsonlSink = new JsonlLogSink(runtime.logsDir, 'main', LOG_LIMITS)
    jsonlSink.purgeOlderThan(LOG_RETENTION_DAYS)
  } catch (error) {
    sink = undefined
    jsonlSink = undefined
    process.stderr.write(`tpcowork-diagnostics: desktop log unavailable: ${error instanceof Error ? error.message : String(error)}\n`)
  }

  const logEvent = (entry: DesktopStructuredLogInput): void => {
    const level = entry.level
    const maskedMsg = maskSecrets(entry.msg)
    const errorInfo = serializeDiagnosticError(entry.error)
    try {
      jsonlSink?.writeRecord({
        ts: new Date().toISOString(),
        level,
        process: 'main',
        module: entry.module,
        ...(entry.event ? { event: entry.event } : {}),
        msg: maskedMsg,
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        ...(entry.data ? { data: entry.data } : {}),
        ...(errorInfo ? { error: errorInfo } : {}),
      })
    } catch { /* best-effort */ }
    try {
      const tag = level.charAt(0).toUpperCase()
      const suffix = entry.data && Object.keys(entry.data).length > 0 ? ` ${maskSecrets(JSON.stringify(entry.data))}` : ''
      const errSuffix = errorInfo ? ` error=${errorInfo.name ?? 'Error'}${errorInfo.code ? `(${errorInfo.code})` : ''}: ${errorInfo.message}` : ''
      sink?.write(level, `${localTimestamp(Date.now())} [${tag}] [${entry.module}] ${entry.event ? `${entry.event} ` : ''}${maskedMsg}${suffix}${errSuffix}`)
    } catch { /* best-effort */ }
  }

  const log = (type: 'error' | 'warn' | 'info', message: string, event?: string, data?: Record<string, unknown>): void => {
    logEvent({ level: type, module: 'desktop', ...(event ? { event } : {}), msg: message, ...(data ? { data } : {}) })
  }

  // The Chromium-level record of a failure is often the only evidence of why the window went blank or the Host died.
  const childGone = (_event: unknown, details: unknown): void => {
    const row = details as { type?: string; reason?: string; exitCode?: number; name?: string; serviceName?: string }
    log('error', `child process gone (type: ${row.type ?? '?'}, name: ${row.name ?? row.serviceName ?? 'unnamed'}, reason: ${row.reason ?? '?'}, exitCode: ${exitCode(row.exitCode ?? 0)})`,
      'process.child_gone', { type: row.type, name: row.name ?? row.serviceName, reason: row.reason, exitCode: row.exitCode })
  }
  const rendererGone = (_event: unknown, _contents: unknown, details: unknown): void => {
    const row = details as { reason?: string; exitCode?: number }
    log('error', `renderer process gone (reason: ${row.reason ?? '?'}, exitCode: ${exitCode(row.exitCode ?? 0)})`,
      'process.renderer_gone', { reason: row.reason, exitCode: row.exitCode })
  }
  try {
    runtime.on('child-process-gone', childGone as (...args: unknown[]) => void)
    runtime.on('render-process-gone', rendererGone as (...args: unknown[]) => void)
  } catch { /* no process events to watch (tests, or an Electron without them) */ }

  let running: Promise<DiagnosticsResult> | undefined
  const exportDiagnostics = async (
    locale: DiagnosticsLocale,
    extra: { sessionId?: string; includeSession?: boolean } = {},
  ): Promise<DiagnosticsResult> => {
    const copy = PRIVACY_COPY[locale]
    try {
      const confirmation = await runtime.showMessageBox(options.window(), {
        type: 'warning', title: copy.title, message: copy.message, detail: copy.detail,
        buttons: [copy.confirm, copy.cancel], defaultId: 1, cancelId: 1, noLink: true,
      })
      if (confirmation.response !== 0) return { status: 'cancelled' }
      const path = await createDiagnosticsArchive({
        outDir: join(options.userData, 'diagnostics'),
        mainLogsDir: runtime.logsDir,
        hostLogsDir: hostLogsDir(),
        crashDumpsDir: runtime.crashDumpsDir,
        appName: runtime.appName,
        appVersion: runtime.appVersion,
        ...(extra.sessionId ? { sessionId: extra.sessionId } : {}),
        ...(extra.includeSession !== undefined ? { includeSession: extra.includeSession } : {}),
      })
      log('info', `diagnostics exported (${path})`, 'diagnostics.exported')
      runtime.reveal(path)
      return { status: 'exported', path }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logEvent({ level: 'error', module: 'diagnostics', event: 'diagnostics.export_failed', msg: `diagnostics export failed: ${message}`, error })
      runtime.showError(copy.failed, message)
      return { status: 'failed', message }
    }
  }

  function request(payload: { action: 'export'; locale?: unknown; sessionId?: unknown; includeSession?: unknown }): Promise<DiagnosticsResult>
  function request(payload: unknown): Promise<DiagnosticsResult | string | null>
  async function request(payload: unknown): Promise<DiagnosticsResult | string | null> {
    const input = (payload ?? {}) as { action?: unknown; locale?: unknown; sessionId?: unknown; includeSession?: unknown }
    if (input.action === 'feedbackLogs') {
      return createFeedbackLogArchive(runtime.logsDir, hostLogsDir(), {
        ...(typeof input.sessionId === 'string' && input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(typeof input.includeSession === 'boolean' ? { includeSession: input.includeSession } : {}),
      })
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
    const extra = {
      ...(typeof input.sessionId === 'string' && input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(typeof input.includeSession === 'boolean' ? { includeSession: input.includeSession } : {}),
    }
    running ??= exportDiagnostics(input.locale === 'en' ? 'en' : 'zh', extra).finally(() => { running = undefined })
    return running
  }

  return {
    request,
    log: logEvent,
    dispose(): void {
      try {
        runtime.off('child-process-gone', childGone as (...args: unknown[]) => void)
        runtime.off('render-process-gone', rendererGone as (...args: unknown[]) => void)
      } catch { /* never subscribed */ }
      sink?.close()
      jsonlSink?.close()
    },
  }
}
