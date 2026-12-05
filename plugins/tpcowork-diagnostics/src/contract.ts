/**
 * Self-contained TP Cowork diagnostics contract (v2 slim).
 * Structural types shared across `tpcowork-diagnostics`, `tpcowork-toolbox`,
 * `tpcowork-core`, `tpcowork-automation`, and `tpcowork-experts`.
 */

export type DiagnosticLogLevel = 'debug' | 'info' | 'warn' | 'error'
export type DiagnosticProcess = 'main' | 'host' | 'renderer' | 'mcp'

export interface DiagnosticErrorInfo {
  readonly name?: string
  readonly message: string
  readonly code?: string
  readonly cause?: string
  readonly stack?: string
}

export interface DiagnosticLogInput {
  readonly level: DiagnosticLogLevel
  readonly process?: DiagnosticProcess
  readonly module: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly requestId?: string
  readonly traceId?: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: DiagnosticErrorInfo | unknown
}

export interface DiagnosticLogRecord {
  readonly ts: string
  readonly level: DiagnosticLogLevel
  readonly process: DiagnosticProcess
  readonly module: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly requestId?: string
  readonly traceId?: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: DiagnosticErrorInfo
}

export interface RendererLogEventInput {
  readonly level: DiagnosticLogLevel
  readonly module?: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly requestId?: string
  readonly traceId?: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: DiagnosticErrorInfo | unknown
}

export interface DiagnosticLogSource {
  readonly dir?: string
  readonly file?: string
  readonly pattern?: RegExp
  readonly archiveDir: string
  readonly process?: DiagnosticProcess
  readonly maxFiles?: number
}

export interface DiagnosticsTopError {
  readonly ts: string
  readonly level: 'error' | 'warn'
  readonly process: string
  readonly module: string
  readonly event?: string
  readonly msg: string
  readonly sessionId?: string
  readonly requestId?: string
  readonly count: number
}

export interface DiagnosticsFileEntry {
  readonly path: string
  readonly bytes: number
  readonly lines: number
  readonly truncated: boolean
}

export interface DiagnosticsOmittedTimeRange {
  readonly from: string
  readonly to: string
}

export interface DiagnosticsManifestEnvironment {
  readonly appVersion?: string
  readonly dshVersion?: string
  readonly platform: string
  readonly arch: string
  readonly osRelease: string
  readonly hubEnv?: string
  readonly model?: string
  readonly fallbackActive: boolean
  readonly proxyConfigured: boolean
}

export interface DiagnosticsManifest {
  readonly schemaVersion: 2
  readonly generatedAt: string
  readonly windowHours: number
  readonly maxBytes: number
  readonly redactionVersion: 2
  readonly hasSession: boolean
  readonly sessionId?: string
  readonly truncated: boolean
  readonly omittedLines: number
  readonly omittedTimeRange: DiagnosticsOmittedTimeRange | null
  readonly counts: {
    readonly totalLines: number
    readonly error: number
    readonly warn: number
    readonly info: number
    readonly debug: number
    readonly crashes: number
  }
  readonly modules: string[]
  readonly processes: string[]
  readonly environment: DiagnosticsManifestEnvironment
  readonly topErrors: DiagnosticsTopError[]
  readonly files: DiagnosticsFileEntry[]
  readonly omitted: string[]
}

export interface CollectBundleOptions {
  readonly windowHours?: number
  readonly maxCompressedBytes?: number
  readonly sessionId?: string
  readonly includeSession?: boolean
  readonly includeCrashes?: boolean
}

export interface CollectedDiagnosticsBundle {
  readonly zipPath: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly manifest: DiagnosticsManifest
  dispose(): Promise<void>
}

export type DiagnosticsEnvironmentContributor = () => Record<string, unknown> | Promise<Record<string, unknown>>

/** Self-contained Host diagnostics service registered as `ctx.tpcoworkDiagnostics`. */
export interface TpcoworkDiagnosticsService {
  log(entry: DiagnosticLogInput): void
  maskSecrets(text: string): string
  redactValue(val: unknown): unknown
  registerEnvironmentContributor(id: string, contributor: DiagnosticsEnvironmentContributor): () => void
  registerLogSource(id: string, source: DiagnosticLogSource): () => void
  collectBundle(options?: CollectBundleOptions): Promise<CollectedDiagnosticsBundle>
}

/** Alias retained for callers importing `DiagnosticsService`. */
export type DiagnosticsService = TpcoworkDiagnosticsService
