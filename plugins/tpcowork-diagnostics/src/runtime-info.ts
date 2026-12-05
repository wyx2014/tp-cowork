/**
 * Pure Node helpers shared between Host diagnostics and Electron main-process diagnostics.
 * Intentionally carries zero `@deepseek-ai/cordis` imports so Electron bundles stay lean.
 */
import { randomUUID } from 'node:crypto'
import { constants, existsSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { DiagnosticErrorInfo } from './contract.ts'
import { maskSecrets, redactStructuredValue, truncateText } from './mask-secrets.ts'
import { desktopRuntimeFile, desktopRuntimeFileForHome } from './paths.ts'

const MAX_MSG_CHARS = 1000
const MAX_STACK_CHARS = 2000
const MAX_CAUSE_CHARS = 400
const MAX_RUNTIME_FILE_BYTES = 64 * 1024

/** Runtime descriptor persisted atomically to `$DSH_HOME/logs/desktop-runtime.json`. */
export interface DesktopRuntimeInfo {
  readonly logsDir: string
  readonly appName: string
  readonly appVersion: string
  readonly electron: string
  readonly chrome: string
  readonly node: string
  readonly platform: string
  readonly arch: string
  readonly osRelease: string
  readonly locale: string
  readonly pid: number
  readonly updatedAt: string
}

/** Format a local ISO-8601 timestamp with numeric timezone offset (e.g. `2026-12-05T11:30:00.123+08:00`). */
export function formatLocalIso(date: Date = new Date()): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  const offset = -date.getTimezoneOffset()
  const abs = Math.abs(offset)
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offset >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

function readStringField(record: object, key: string): string | undefined {
  const value: unknown = Reflect.get(record, key)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readCodeField(record: object): string | undefined {
  const value: unknown = Reflect.get(record, 'code')
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * Normalize an unknown error or pre-serialized `{ name, message, code, cause, stack }` descriptor
 * into a redacted, JSON-safe diagnostic payload without collapsing plain objects to `[object Object]`.
 */
export function serializeDiagnosticError(
  error: unknown,
  redactValues: readonly string[] = [],
  maskFn: (text: string) => string = maskSecrets,
): DiagnosticErrorInfo | undefined {
  if (error === undefined || error === null) return undefined
  const clean = (raw: string, limit: number): string => {
    let text = raw
    for (const secret of redactValues) {
      if (secret && secret.length >= 6) text = text.replaceAll(secret, '[REDACTED]')
    }
    return truncateText(maskFn(text), limit)
  }
  if (error instanceof Error) {
    const codeValue = readCodeField(error)
    const causeValue = error.cause !== undefined
      ? clean(error.cause instanceof Error ? `${error.cause.name}: ${error.cause.message}` : String(error.cause), MAX_CAUSE_CHARS)
      : undefined
    return {
      name: error.name || 'Error',
      message: clean(error.message || error.name || 'Unknown error', MAX_MSG_CHARS),
      ...(codeValue !== undefined ? { code: codeValue } : {}),
      ...(causeValue !== undefined ? { cause: causeValue } : {}),
      ...(typeof error.stack === 'string' && error.stack ? { stack: clean(error.stack, MAX_STACK_CHARS) } : {}),
    }
  }
  if (typeof error === 'object') {
    const name = readStringField(error, 'name')
    const rawMessage = readStringField(error, 'message')
    const code = readCodeField(error)
    const rawCause: unknown = Reflect.get(error, 'cause')
    const cause = rawCause !== undefined
      ? clean(rawCause instanceof Error ? `${rawCause.name}: ${rawCause.message}` : String(rawCause), MAX_CAUSE_CHARS)
      : undefined
    const stack = readStringField(error, 'stack')
    let fallbackMessage = rawMessage
    if (fallbackMessage === undefined) {
      try { fallbackMessage = JSON.stringify(redactStructuredValue(error, maskFn)) }
      catch { fallbackMessage = 'Unknown error object' }
    }
    return {
      ...(name !== undefined ? { name } : {}),
      message: clean(fallbackMessage || name || 'Unknown error', MAX_MSG_CHARS),
      ...(code !== undefined ? { code } : {}),
      ...(cause !== undefined ? { cause } : {}),
      ...(stack !== undefined ? { stack: clean(stack, MAX_STACK_CHARS) } : {}),
    }
  }
  return {
    message: clean(typeof error === 'string' ? error : String(error), MAX_MSG_CHARS),
  }
}

/** Return a credential-free URL string (scheme + host + pathname) for safe diagnostic logging. */
export function sanitizeUrlForLog(raw: string | URL): string {
  try {
    const url = raw instanceof URL ? raw : new URL(raw)
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'ws:' || url.protocol === 'wss:') {
      return `${url.origin}${url.pathname}`
    }
    return maskSecrets(`${url.protocol}//${url.host}${url.pathname}`)
  } catch {
    return maskSecrets(String(raw)).split('?')[0] ?? ''
  }
}

/** Atomically persist `$DSH_HOME/logs/desktop-runtime.json` with mode `0o600`, refusing symlinks. */
export function writeDesktopRuntimeInfo(info: DesktopRuntimeInfo, targetPath: string = desktopRuntimeFile()): void {
  const dir = dirname(targetPath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dirStats = lstatSync(dir)
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
    throw new Error('tpcowork-diagnostics: refusing linked logs directory for desktop-runtime.json')
  }
  if (existsSync(targetPath)) {
    const targetStats = lstatSync(targetPath)
    if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
      throw new Error('tpcowork-diagnostics: refusing linked desktop-runtime.json')
    }
  }
  const tmpPath = `${targetPath}.tmp-${String(process.pid)}-${randomUUID()}`
  const payload = `${JSON.stringify(info, null, 2)}\n`
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 })
    renameSync(tmpPath, targetPath)
  } catch (error) {
    try { unlinkSync(tmpPath) } catch { /* ignore cleanup error */ }
    throw error
  }
}

function asNonEmptyString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

/** Safely read `$DSH_HOME/logs/desktop-runtime.json` (refusing symlinks); returns `undefined` if absent or invalid. */
export async function readDesktopRuntimeInfo(homeDir?: string): Promise<DesktopRuntimeInfo | undefined> {
  const targetPath = homeDir !== undefined ? desktopRuntimeFileForHome(homeDir) : desktopRuntimeFile()
  const dir = dirname(targetPath)
  try {
    const dirStats = await lstat(dir)
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) return undefined
  } catch {
    return undefined
  }
  let handle
  try {
    handle = await open(targetPath, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size === 0 || stats.size > MAX_RUNTIME_FILE_BYTES) return undefined
    const parsed: unknown = JSON.parse((await handle.readFile()).toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const row = parsed as Record<string, unknown>
    const logsDir = asNonEmptyString(row.logsDir)
    if (!logsDir) return undefined
    return {
      logsDir,
      appName: asNonEmptyString(row.appName),
      appVersion: asNonEmptyString(row.appVersion),
      electron: asNonEmptyString(row.electron),
      chrome: asNonEmptyString(row.chrome),
      node: asNonEmptyString(row.node),
      platform: asNonEmptyString(row.platform),
      arch: asNonEmptyString(row.arch),
      osRelease: asNonEmptyString(row.osRelease),
      locale: asNonEmptyString(row.locale),
      pid: typeof row.pid === 'number' && Number.isFinite(row.pid) ? row.pid : 0,
      updatedAt: asNonEmptyString(row.updatedAt),
    }
  } catch {
    return undefined
  } finally {
    await handle?.close()
  }
}
