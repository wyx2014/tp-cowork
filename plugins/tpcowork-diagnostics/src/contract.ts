/**
 * Cross-repository diagnostics contract shared with deepseek-harness (v2).
 * Structural types allow external plugins to bind to `ctx.get('diagnostics')`
 * without requiring build-time coupling to a specific harness release.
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

export interface DiagnosticsManifest {
  readonly schemaVersion: 2
  readonly generatedAt: string
  readonly windowHours: number
  readonly profile: 'full' | 'compact'
  readonly redactionVersion: 2
  readonly hasSession: boolean
  readonly sessionId?: string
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
  readonly profile?: 'full' | 'compact'
}

export interface CollectedDiagnosticsBundle {
  readonly zipPath: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly manifest: DiagnosticsManifest
  dispose(): Promise<void>
}

export type DiagnosticsEnvironmentContributor = () => Record<string, unknown> | Promise<Record<string, unknown>>

export interface DiagnosticsService {
  log(entry: DiagnosticLogInput): void
  maskSecrets(text: string): string
  registerEnvironmentContributor(id: string, contributor: DiagnosticsEnvironmentContributor): () => void
  registerLogSource(id: string, source: DiagnosticLogSource): () => void
  collectBundle(options?: CollectBundleOptions): Promise<CollectedDiagnosticsBundle>
}
