/** Shared path-containment, filename sanitization, and streaming SHA-256 verification for client updates. */
import { createHash, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path'

export const PENDING_UPDATES_DIRNAME = 'pending-updates'
export const CLIENT_UPDATE_WARNING_FILENAME = 'client-update-warning.json'
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u

/** Resolve the controlled pending-updates directory shared between Host and desktop main process. */
export function resolvePendingUpdatesDir(
  dshHome?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const base = dshHome?.trim() || env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(base, PENDING_UPDATES_DIRNAME)
}

/** Sanitize a release ID so it cannot inject separators, dots, or control characters into filenames. */
export function sanitizeReleaseId(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/gu, '_').replace(/^\.+/, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid release identifier')
  }
  return cleaned.slice(0, 64)
}

/** Sanitize a remote installer filename, preserving its extension while stripping directories and unsafe chars. */
export function sanitizeReleaseFileName(raw: string): string {
  const leaf = basename(raw.replace(/\\/gu, '/')).trim()
  const cleaned = leaf.replace(/[^A-Za-z0-9._-]+/gu, '_').replace(/^\.+/, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid release filename')
  }
  return cleaned.slice(0, 160)
}

/** Build the deterministic local installer filename prefixed with the sanitized release ID. */
export function buildInstallerFileName(releaseId: string, fileName: string): string {
  return `${sanitizeReleaseId(releaseId)}-${sanitizeReleaseFileName(fileName)}`
}

/** Expected installer file extension for a given Node platform. */
export function expectedExtensionForPlatform(platform: NodeJS.Platform): '.exe' | '.deb' | '.dmg' | null {
  if (platform === 'win32') return '.exe'
  if (platform === 'linux') return '.deb'
  if (platform === 'darwin') return '.dmg'
  return null
}

/** Map SkillHub's normalized client platform string to Node's platform identifier. */
export function toNodePlatform(platform: string): NodeJS.Platform | null {
  if (platform === 'windows' || platform === 'win32') return 'win32'
  if (platform === 'linux') return 'linux'
  if (platform === 'macos' || platform === 'darwin') return 'darwin'
  return null
}

/** Whether `targetRealPath` is strictly contained within `rootRealPath` without escaping via `..` or absolute jump. */
export function isPathContainedInDir(
  targetRealPath: string,
  rootRealPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalize = (value: string) => (platform === 'win32' ? value.toLowerCase() : value)
  const rel = relative(normalize(rootRealPath), normalize(targetRealPath))
  if (!rel || rel === '.' || rel === '..') return false
  if (rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) return false
  if (isAbsolute(rel)) return false
  return true
}

/** Constant-time equality check between two 64-char lowercase hex SHA-256 digests. */
export function sha256Equal(actual: string, expected: string): boolean {
  const left = actual.trim().toLowerCase()
  const right = expected.trim().toLowerCase()
  if (!SHA256_HEX_PATTERN.test(left) || !SHA256_HEX_PATTERN.test(right)) return false
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

/** Compute the streaming SHA-256 hex digest and byte length of a file on disk. */
export async function streamSha256File(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ readonly sha256: string; readonly size: number }> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  let size = 0
  const stream = createReadStream(filePath)
  const onAbort = () => { stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Aborted')) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted()
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.byteLength
      hash.update(bytes)
    }
    signal?.throwIfAborted()
    return { sha256: hash.digest('hex'), size }
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

export type VerifyPreparedInstallerResult =
  | { readonly ok: true; readonly realPath: string; readonly size: number }
  | { readonly ok: false; readonly code: 'invalid-path' | 'invalid-extension' | 'not-found' | 'checksum-mismatch'; readonly error: string }

/** Independently verify a local installer stays inside `pendingDir`, matches platform extension, and passes SHA-256. */
export async function verifyPreparedInstaller(options: {
  readonly installerPath: string
  readonly expectedSha256: string
  readonly pendingDir: string
  readonly platform: NodeJS.Platform
  readonly signal?: AbortSignal
}): Promise<VerifyPreparedInstallerResult> {
  const { installerPath, expectedSha256, pendingDir, platform, signal } = options
  if (typeof installerPath !== 'string' || !installerPath.trim() || installerPath.includes('\0')) {
    return { ok: false, code: 'invalid-path', error: 'Installer path is empty or malformed.' }
  }
  const normalizedExpected = expectedSha256.trim().toLowerCase()
  if (!SHA256_HEX_PATTERN.test(normalizedExpected)) {
    return { ok: false, code: 'checksum-mismatch', error: 'Expected SHA-256 digest is invalid.' }
  }
  const expectedExt = expectedExtensionForPlatform(platform)
  if (expectedExt === null) {
    return { ok: false, code: 'invalid-extension', error: `Unsupported update platform: ${platform}.` }
  }

  let dirStat
  let rootRealPath: string
  try {
    dirStat = await lstat(pendingDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, code: 'invalid-path', error: 'Pending updates directory is not a regular directory.' }
    }
    rootRealPath = await realpath(pendingDir)
  } catch {
    return { ok: false, code: 'not-found', error: 'Pending updates directory does not exist.' }
  }

  let fileStat
  let realFilePath: string
  try {
    fileStat = await lstat(installerPath)
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return { ok: false, code: 'invalid-path', error: 'Installer must be a regular file, not a symbolic link.' }
    }
    realFilePath = await realpath(installerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { ok: false, code: 'not-found', error: 'Prepared installer file is missing.' }
    }
    return { ok: false, code: 'invalid-path', error: 'Installer path could not be resolved.' }
  }

  if (!isPathContainedInDir(realFilePath, rootRealPath, platform)) {
    return { ok: false, code: 'invalid-path', error: 'Installer path escapes the pending updates directory.' }
  }
  if (extname(realFilePath).toLowerCase() !== expectedExt) {
    return { ok: false, code: 'invalid-extension', error: `Installer extension must be ${expectedExt} on ${platform}.` }
  }

  const digest = await streamSha256File(realFilePath, signal)
  if (!sha256Equal(digest.sha256, normalizedExpected)) {
    return { ok: false, code: 'checksum-mismatch', error: 'Installer SHA-256 digest mismatch.' }
  }
  return { ok: true, realPath: realFilePath, size: digest.size }
}
