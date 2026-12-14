/**
 * Workspace-confined file access for email attachments (read for SMTP send, write for POP3 download).
 *
 * Security invariants:
 * - Only workspace-relative paths are accepted; absolute paths and `..` traversal are rejected.
 * - Every resolved target and ancestor directory is verified via `realpath` to stay within `realpath(cwd)`.
 * - Send attachments are hashed (SHA-256) before user confirmation and re-verified immediately before
 *   SMTP transmission to prevent TOCTOU file replacement.
 * - Download attachments use exclusive creation (`wx`, mode `0o600`) so existing workspace files
 *   or pre-planted symlinks are never silently overwritten.
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { EmailAttachmentPreview } from '../../contracts/email.ts'
import { sanitizeAttachmentFilename } from './mime.ts'

export const MAX_SEND_ATTACHMENT_BYTES = 15 * 1024 * 1024
export const MAX_SEND_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_SEND_ATTACHMENT_COUNT = 10
export const MAX_DOWNLOAD_ATTACHMENT_BYTES = 20 * 1024 * 1024

export interface PreparedWorkspaceAttachment extends EmailAttachmentPreview {
  realPath: string
  sha256: string
}

export class WorkspaceFileError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'WorkspaceFileError'
  }
}

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.html': 'text/html; charset=utf-8',
}

function guessContentType(filename: string): string {
  return MIME_BY_EXT[extname(filename).toLowerCase()] ?? 'application/octet-stream'
}

function isContained(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

function assertRelativePath(inputPath: string): string {
  if (typeof inputPath !== 'string') {
    throw new WorkspaceFileError('email/invalid-path', '文件路径必须是字符串。')
  }
  const trimmed = inputPath.trim()
  if (!trimmed || trimmed.includes('\0') || isAbsolute(trimmed) || /^[a-zA-Z]:/u.test(trimmed)) {
    throw new WorkspaceFileError('email/invalid-path', '附件路径必须是当前工作区内的相对路径。')
  }
  return trimmed
}

/** Validate and hash workspace files prior to showing the hard-confirmation modal. */
export async function prepareWorkspaceAttachments(
  cwd: string,
  paths: readonly string[],
): Promise<PreparedWorkspaceAttachment[]> {
  if (paths.length === 0) return []
  if (paths.length > MAX_SEND_ATTACHMENT_COUNT) {
    throw new WorkspaceFileError('email/too-many-attachments', `单封邮件最多添加 ${MAX_SEND_ATTACHMENT_COUNT} 个附件。`)
  }
  const root = await realpath(cwd)
  const prepared: PreparedWorkspaceAttachment[] = []
  let totalBytes = 0
  const seenRealPaths = new Set<string>()

  for (const rawPath of paths) {
    const relInput = assertRelativePath(rawPath)
    const candidate = resolve(root, relInput)
    if (!isContained(root, candidate)) {
      throw new WorkspaceFileError('email/path-outside-workspace', `附件路径「${relInput}」超出当前工作区范围，已拒绝读取。`)
    }
    let linkInfo
    try {
      linkInfo = await lstat(candidate)
    } catch {
      throw new WorkspaceFileError('email/attachment-not-found', `找不到工作区附件「${relInput}」。`)
    }
    const resolvedReal = await realpath(candidate)
    if (!isContained(root, resolvedReal)) {
      throw new WorkspaceFileError('email/path-outside-workspace', `附件「${relInput}」指向工作区外部文件，已拒绝读取。`)
    }
    const targetStat = linkInfo.isSymbolicLink() ? await stat(resolvedReal) : linkInfo
    if (!targetStat.isFile()) {
      throw new WorkspaceFileError('email/attachment-not-file', `「${relInput}」不是可发送的常规文件。`)
    }
    if (targetStat.size > MAX_SEND_ATTACHMENT_BYTES) {
      throw new WorkspaceFileError(
        'email/attachment-too-large',
        `单个附件「${basename(resolvedReal)}」超过 ${Math.round(MAX_SEND_ATTACHMENT_BYTES / (1024 * 1024))} MB 上限。`,
      )
    }
    if (seenRealPaths.has(resolvedReal)) continue
    seenRealPaths.add(resolvedReal)
    totalBytes += targetStat.size
    if (totalBytes > MAX_SEND_TOTAL_ATTACHMENT_BYTES) {
      throw new WorkspaceFileError(
        'email/attachments-total-too-large',
        `附件总大小超过 ${Math.round(MAX_SEND_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))} MB 上限。`,
      )
    }

    const bytes = await readFile(resolvedReal)
    if (bytes.byteLength > MAX_SEND_ATTACHMENT_BYTES) {
      throw new WorkspaceFileError('email/attachment-too-large', `单个附件「${basename(resolvedReal)}」超过大小上限。`)
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    const displayRel = relative(root, resolvedReal).split(sep).join('/')
    const filename = basename(resolvedReal)
    prepared.push({
      filename,
      path: displayRel,
      size: bytes.byteLength,
      contentType: guessContentType(filename),
      realPath: resolvedReal,
      sha256: digest,
    })
  }
  return prepared
}

/**
 * Re-read and verify every prepared attachment's realpath containment and SHA-256 right before
 * SMTP transmission to defeat TOCTOU swaps while the confirmation modal was open.
 */
export async function readVerifiedAttachments(
  cwd: string,
  prepared: readonly PreparedWorkspaceAttachment[],
): Promise<Array<{ filename: string; contentType: string; content: Buffer }>> {
  if (prepared.length === 0) return []
  const root = await realpath(cwd)
  const loaded: Array<{ filename: string; contentType: string; content: Buffer }> = []
  let total = 0

  for (const item of prepared) {
    let actualReal: string
    try {
      actualReal = await realpath(resolve(root, item.path))
    } catch {
      throw new WorkspaceFileError('email/attachment-changed', `附件「${item.path}」在确认期间已失效或被移除，已中止发送。`)
    }
    if (actualReal !== item.realPath || !isContained(root, actualReal)) {
      throw new WorkspaceFileError('email/attachment-changed', `附件「${item.path}」路径在确认期间发生变化，已中止发送。`)
    }
    const handle = await open(actualReal, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size !== item.size || info.size > MAX_SEND_ATTACHMENT_BYTES) {
        throw new WorkspaceFileError('email/attachment-changed', `附件「${item.path}」在确认期间已被修改，已中止发送，请重新确认。`)
      }
      const content = await handle.readFile()
      const digest = createHash('sha256').update(content).digest('hex')
      if (digest !== item.sha256) {
        throw new WorkspaceFileError('email/attachment-changed', `附件「${item.path}」内容校验不一致（确认期间被修改），已中止发送。`)
      }
      total += content.byteLength
      if (total > MAX_SEND_TOTAL_ATTACHMENT_BYTES) {
        throw new WorkspaceFileError('email/attachments-total-too-large', '附件总大小超出上限，已中止发送。')
      }
      loaded.push({ filename: item.filename, contentType: item.contentType, content })
    } finally {
      await handle.close()
    }
  }
  return loaded
}

async function ensureContainedParentDirs(root: string, target: string): Promise<void> {
  let cursor = root
  const parentRel = relative(root, dirname(target))
  for (const part of parentRel.split(sep).filter(Boolean)) {
    cursor = resolve(cursor, part)
    try {
      await mkdir(cursor, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const actual = await realpath(cursor)
    if (actual !== root && !actual.startsWith(root + sep)) {
      throw new WorkspaceFileError('email/path-outside-workspace', '目标目录穿过工作区外符号链接，已拒绝写入。')
    }
  }
  const actualParent = await realpath(dirname(target))
  if (actualParent !== root && !actualParent.startsWith(root + sep)) {
    throw new WorkspaceFileError('email/path-outside-workspace', '目标目录位于工作区外，已拒绝写入。')
  }
}

/**
 * Safely persist a downloaded POP3 attachment inside the active session workspace.
 * - When `requestedOutputPath` is omitted, writes under `email-attachments/<safeName>` with auto-suffixing on collision.
 * - When `requestedOutputPath` is explicit, uses `wx` exclusive write and refuses overwriting existing files.
 */
export async function saveWorkspaceAttachment(
  cwd: string,
  requestedOutputPath: string | undefined,
  rawFilename: string,
  bytes: Buffer,
): Promise<{ relativePath: string; absolutePath: string; size: number }> {
  if (bytes.byteLength > MAX_DOWNLOAD_ATTACHMENT_BYTES) {
    throw new WorkspaceFileError(
      'email/attachment-too-large',
      `该附件大小为 ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MB，超出单附件下载上限（${Math.round(MAX_DOWNLOAD_ATTACHMENT_BYTES / (1024 * 1024))} MB）。`,
    )
  }
  const root = await realpath(cwd)
  const safeName = sanitizeAttachmentFilename(rawFilename, 0)

  if (requestedOutputPath !== undefined && requestedOutputPath.trim().length > 0) {
    const relInput = assertRelativePath(requestedOutputPath)
    const target = resolve(root, relInput)
    if (!isContained(root, target)) {
      throw new WorkspaceFileError('email/path-outside-workspace', `保存路径「${relInput}」超出当前工作区范围，已拒绝写入。`)
    }
    await ensureContainedParentDirs(root, target)
    try {
      await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new WorkspaceFileError('email/file-exists', `目标文件「${relInput}」已存在，请指定其他相对路径以避免覆盖。`)
      }
      throw error
    }
    return {
      relativePath: relative(root, target).split(sep).join('/'),
      absolutePath: target,
      size: bytes.byteLength,
    }
  }

  const ext = extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidateName = attempt === 0 ? safeName : `${stem}-${attempt}${ext}`
    const target = resolve(root, join('email-attachments', candidateName))
    if (!isContained(root, target)) {
      throw new WorkspaceFileError('email/path-outside-workspace', '默认附件目录越界，已拒绝写入。')
    }
    await ensureContainedParentDirs(root, target)
    try {
      await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
      return {
        relativePath: relative(root, target).split(sep).join('/'),
        absolutePath: target,
        size: bytes.byteLength,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
  }
  throw new WorkspaceFileError('email/file-exists', '默认附件目录中同名文件过多，请显式指定 outputPath。')
}
