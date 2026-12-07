import { SkillError } from './errors.ts'
/** Validate, gently normalize, and fingerprint skill trees before publication. Never follow imported links. */
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { parseSkillFrontmatter, parseSkillInvocationPolicy } from '@deepseek-ai/dsh-skill-filesystem'
import { z } from 'zod'

export const markerName = '.toolbox-install.json'
export type AuthGrantStatus = 'none' | 'pending' | 'approved' | 'revoked'
export const installAuthGrantSchema = z.object({
  versionId: z.string().min(1),
  fingerprint: z.string().min(1),
  hubFingerprint: z.string().min(1).optional(),
  authManifest: z.object({
    mode: z.literal('hub-token'),
    targets: z.array(z.string().min(1)).min(1),
    inject: z.array(z.enum(['header', 'query', 'jsonBody'])).min(1).optional(),
    reason: z.string().max(500).optional(),
  }).optional(),
  authGrantStatus: z.enum(['none', 'pending', 'approved', 'revoked']),
  authApprovedBy: z.string().min(1).optional(),
  authApprovedAt: z.number().int().nonnegative().optional(),
  authAttestation: z.string().min(1).optional(),
})
export type InstallAuthGrant = z.infer<typeof installAuthGrantSchema>
const ignoredEntryNames = new Set(['__pycache__', '.ds_store', 'thumbs.db', 'desktop.ini'])
const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const windowsIllegalChars = /[\u0000-\u001f<>:"|?*]/
const windowsReservedName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const simpleYamlScalar = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const yamlReservedWord = /^(?:true|false|yes|no|on|off|null|~)$/i

/** OS/runtime metadata entries excluded from skill trees and content fingerprints. */
export function isIgnoredEntry(name: string): boolean {
  return ignoredEntryNames.has(name.toLowerCase())
}
export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')
export interface SkillFile { path: string; bytes: Uint8Array; sha256: string }
export interface ValidateFilesOptions {
  /** Enforce `toolbox.json` `requiredFiles` and `checksums`; enabled for bundled release skills only. */
  strictManifest?: boolean
}
export interface SkillNormalizationHint {
  slug?: string
  name?: string
  description?: string
}
export interface NormalizedSkillPackage {
  files: SkillFile[]
  name: string
  actions: string[]
}

export const manifestSchema = z.object({
  name: z.string().regex(skillNamePattern).max(64),
  description: z.string().refine(value => value.trim().length > 0),
  'disable-model-invocation': z.boolean().optional(),
  'user-invocable': z.boolean().optional(),
}).passthrough()

export function parseSkill(bytes: Uint8Array) {
  const text = Buffer.from(bytes).toString('utf8')
  try {
    const parsed = parseSkillFrontmatter(text)
    if (!parsed) throw new SkillError('skills/invalid-frontmatter')
    const invocation = parseSkillInvocationPolicy(parsed.data)
    return { ...manifestSchema.parse({ ...parsed.data, 'disable-model-invocation': !invocation.modelInvocable, 'user-invocable': invocation.userInvocable }), content: parsed.body }
  } catch { throw new SkillError('skills/invalid-frontmatter') }
}

/** Reject path traversal, Windows-illegal filenames/device names, `.git`, and the installer marker. */
export function safeResource(path: string): string {
  if (!path || path.includes('\\') || path.includes('\0') || path.includes(':') || isAbsolute(path)
    || path.toLowerCase() === markerName) throw new SkillError('skills/unsafe-resource-path')
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || part === '.git'
      || windowsIllegalChars.test(part)
      || /[. ]$/.test(part)
      || windowsReservedName.test(part)) {
      throw new SkillError('skills/unsafe-resource-path')
    }
  }
  return path
}

export function contained(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return rel !== '' && !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..'
}

export function fingerprint(files: readonly SkillFile[]): string {
  return sha256([...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map(file => `${file.path}\0${file.sha256}\n`).join(''))
}

/** Minimal safety baseline shared across all sources: bounded count/bytes, safe paths, and NFC/case conflict checks. */
export function validateFileSafety(files: readonly SkillFile[], maxBytes: number, maxFiles: number): void {
  if (!files.length || files.length > maxFiles) throw new SkillError('skills/resource-count')
  const seen = new Set<string>()
  let total = 0
  for (const file of files) {
    const key = safeResource(file.path).normalize('NFC').toLowerCase()
    if (seen.has(key) || [...seen].some(other => key.startsWith(other + '/') || other.startsWith(key + '/'))) throw new SkillError('skills/resource-conflict')
    seen.add(key)
    total += file.bytes.byteLength
    if (total > maxBytes) throw new SkillError('skills/resource-size')
  }
}

export function validateFiles(files: readonly SkillFile[], maxBytes: number, maxFiles: number, options: ValidateFilesOptions = {}): void {
  validateFileSafety(files, maxBytes, maxFiles)
  const entry = files.find(file => file.path === 'SKILL.md')
  if (!entry) throw new SkillError('skills/missing-entry')
  parseSkill(entry.bytes)
  if (options.strictManifest) {
    const declared = files.find(file => file.path === 'toolbox.json')
    if (declared) {
      const meta = z.object({ requiredFiles: z.array(z.string()), checksums: z.record(z.string(), z.string()).optional() }).passthrough()
        .parse(JSON.parse(Buffer.from(declared.bytes).toString('utf8')))
      for (const path of meta.requiredFiles) if (!files.some(file => file.path === safeResource(path))) throw new SkillError('skills/missing-resource')
      for (const [path, hash] of Object.entries(meta.checksums ?? {})) {
        const target = files.find(file => file.path === safeResource(path))
        if (!target || sha256(target.bytes) !== hash) throw new SkillError('skills/resource-hash')
      }
    }
  }
}

function coerceFrontmatterBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    switch (value.trim().toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
        return true
      case 'false':
      case 'no':
      case 'off':
        return false
    }
  }
  return undefined
}

function toSkillName(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const normalized = raw
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  return normalized && skillNamePattern.test(normalized) ? normalized : undefined
}

function fallbackDescriptionFromBody(body: string): string | undefined {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^#+\s*/, '').trim()
    if (!line || /^[-*_`>]{3,}$/.test(line)) continue
    return line.slice(0, 200)
  }
  return undefined
}

function extractLooseFrontmatterBlock(text: string): { rawYaml: string; body: string; delimiterRepaired: boolean } | undefined {
  const lines = text.split('\n')
  let openIdx = 0
  while (openIdx < lines.length && lines[openIdx]!.trim() === '') openIdx++
  if (openIdx >= lines.length) return undefined
  const openLine = lines[openIdx]!.replace(/\r$/, '')
  if (!/^---[ \t]*$/.test(openLine)) return undefined
  for (let i = openIdx + 1; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, '')
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
      const rawYaml = lines.slice(openIdx + 1, i).map(l => l.replace(/\r$/, '')).join('\n')
      const body = lines.slice(i + 1).join('\n')
      const delimiterRepaired = openIdx > 0 || openLine !== '---' || line !== '---'
      return { rawYaml, body, delimiterRepaired }
    }
  }
  return undefined
}

function parseLooseYamlLines(rawYaml: string): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  for (const rawLine of rawYaml.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const sep = line.indexOf(':')
    if (sep <= 0) continue
    const key = line.slice(0, sep).trim()
    if (!/^[A-Za-z0-9_-]+$/.test(key)) continue
    let value = line.slice(sep + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith('\'') && value.endsWith('\'') && value.length >= 2)) {
      value = value.slice(1, -1)
    }
    if (value) data[key] = value
  }
  return data
}

function formatYamlValue(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') {
    if (simpleYamlScalar.test(value) && !yamlReservedWord.test(value) && value.length <= 80) return value
    return JSON.stringify(value)
  }
  if (typeof value === 'boolean' || typeof value === 'number' || value === null) {
    return typeof value === 'number' && !Number.isFinite(value) ? undefined : JSON.stringify(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

function formatFrontmatter(data: Record<string, unknown>, body: string): string {
  const orderedKeys = ['name', 'description', 'whenToUse', 'disable-model-invocation', 'user-invocable']
  const seen = new Set<string>()
  const lines: string[] = []
  const emit = (key: string) => {
    if (seen.has(key) || !Object.hasOwn(data, key)) return
    seen.add(key)
    const formatted = formatYamlValue(data[key])
    if (formatted === undefined) return
    const yamlKey = /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
    lines.push(`${yamlKey}: ${formatted}`)
  }
  for (const key of orderedKeys) emit(key)
  for (const key of Object.keys(data)) emit(key)
  return `---\n${lines.join('\n')}\n---\n${body}`
}

/**
 * Gently normalize a downloaded skill package so `SKILL.md` satisfies the minimum
 * `deepseek-harness` `FileSystemSkillProvider` contract without dropping Markdown body content.
 * Computes final per-file SHA-256 once from the bytes that will be written to disk.
 */
export function normalizeSkillPackage(
  rawFiles: readonly SkillFile[],
  hint?: SkillNormalizationHint,
): NormalizedSkillPackage {
  const actions: string[] = []
  let entryIndex = rawFiles.findIndex(file => file.path === 'SKILL.md')
  if (entryIndex < 0) {
    entryIndex = rawFiles.findIndex(file => !file.path.includes('/') && file.path.toLowerCase() === 'skill.md')
    if (entryIndex < 0) {
      entryIndex = rawFiles.findIndex(file => !file.path.includes('/') && file.path.toLowerCase() === 'skills.md')
    }
    if (entryIndex < 0) throw new SkillError('skills/missing-entry')
    actions.push('rename-entry')
  }

  const entryFile = rawFiles[entryIndex]!
  let text = Buffer.from(entryFile.bytes).toString('utf8')
  let entryChanged = false
  if (text.startsWith('\uFEFF')) {
    text = text.slice(1)
    entryChanged = true
    actions.push('strip-bom')
  }

  let parsedName: string | undefined
  try {
    parsedName = parseSkill(Buffer.from(text, 'utf8')).name
  } catch {
    // Fall through to gentle frontmatter normalization.
  }

  if (parsedName === undefined) {
    const block = extractLooseFrontmatterBlock(text)
    let data: Record<string, unknown> = {}
    let body = text
    let canKeepRawYaml = false
    if (block) {
      body = block.body
      if (block.delimiterRepaired) actions.push('fix-frontmatter-delimiters')
      try {
        const reparsed = parseSkillFrontmatter(`---\n${block.rawYaml}\n---\n${body}`)
        if (reparsed) {
          data = { ...reparsed.data }
          canKeepRawYaml = true
        } else {
          data = parseLooseYamlLines(block.rawYaml)
          actions.push('repair-frontmatter-yaml')
        }
      } catch {
        data = parseLooseYamlLines(block.rawYaml)
        actions.push('repair-frontmatter-yaml')
      }
    } else {
      actions.push('add-frontmatter')
    }

    let dataModified = !canKeepRawYaml

    // Migrate legacy camelCase invocation keys rejected by `parseSkillInvocationPolicy`.
    let migratedInvocation = false
    if (Object.hasOwn(data, 'disableModelInvocation')) {
      if (!Object.hasOwn(data, 'disable-model-invocation')) {
        const coerced = coerceFrontmatterBool(data.disableModelInvocation)
        if (coerced !== undefined) data['disable-model-invocation'] = coerced
      }
      delete data.disableModelInvocation
      migratedInvocation = true
    }
    if (Object.hasOwn(data, 'modelInvocable')) {
      if (!Object.hasOwn(data, 'disable-model-invocation')) {
        const coerced = coerceFrontmatterBool(data.modelInvocable)
        if (coerced !== undefined) data['disable-model-invocation'] = !coerced
      }
      delete data.modelInvocable
      migratedInvocation = true
    }
    if (Object.hasOwn(data, 'userInvocable')) {
      if (!Object.hasOwn(data, 'user-invocable')) {
        const coerced = coerceFrontmatterBool(data.userInvocable)
        if (coerced !== undefined) data['user-invocable'] = coerced
      }
      delete data.userInvocable
      migratedInvocation = true
    }
    if (migratedInvocation) {
      actions.push('migrate-invocation-keys')
      dataModified = true
    }

    let droppedInvocation = false
    for (const key of ['disable-model-invocation', 'user-invocable'] as const) {
      if (!Object.hasOwn(data, key)) continue
      const coerced = coerceFrontmatterBool(data[key])
      if (coerced === undefined) {
        delete data[key]
        droppedInvocation = true
      } else if (data[key] !== coerced) {
        data[key] = coerced
        dataModified = true
      }
    }
    if (droppedInvocation) {
      actions.push('drop-invalid-invocation')
      dataModified = true
    }

    if (Object.hasOwn(data, 'metadata') && (typeof data.metadata !== 'object' || data.metadata === null || Array.isArray(data.metadata))) {
      delete data.metadata
      actions.push('drop-invalid-metadata')
      dataModified = true
    }

    const rawName = typeof data.name === 'string' ? data.name.trim() : undefined
    const validName = rawName && rawName.length <= 64 && skillNamePattern.test(rawName) ? rawName : undefined
    const resolvedName = validName
      ?? toSkillName(rawName)
      ?? toSkillName(hint?.slug)
      ?? toSkillName(hint?.name)
      ?? `skill-${sha256(hint?.slug || hint?.name || text).slice(0, 8)}`
    if (data.name !== resolvedName) {
      data.name = resolvedName
      actions.push('fill-name')
      dataModified = true
    }

    const rawDesc = typeof data.description === 'string' ? data.description.trim() : ''
    if (!rawDesc) {
      data.description = hint?.description?.trim()
        || hint?.name?.trim()
        || fallbackDescriptionFromBody(body)
        || resolvedName
      actions.push('fill-description')
      dataModified = true
    }

    let candidateText = !dataModified && block ? `---\n${block.rawYaml}\n---\n${body}` : formatFrontmatter(data, body)
    try {
      parsedName = parseSkill(Buffer.from(candidateText, 'utf8')).name
    } catch {
      const minimal: Record<string, unknown> = { name: resolvedName, description: data.description }
      if (typeof data.whenToUse === 'string' && data.whenToUse.trim()) minimal.whenToUse = data.whenToUse.trim()
      if (typeof data['disable-model-invocation'] === 'boolean') minimal['disable-model-invocation'] = data['disable-model-invocation']
      if (typeof data['user-invocable'] === 'boolean') minimal['user-invocable'] = data['user-invocable']
      candidateText = formatFrontmatter(minimal, body)
      parsedName = parseSkill(Buffer.from(candidateText, 'utf8')).name
    }
    text = candidateText
    entryChanged = true
  }

  const finalEntryBytes = entryChanged ? Buffer.from(text, 'utf8') : entryFile.bytes
  const files: SkillFile[] = rawFiles.map((file, index) => {
    if (index === entryIndex) {
      return { path: 'SKILL.md', bytes: finalEntryBytes, sha256: entryChanged || !file.sha256 ? sha256(finalEntryBytes) : file.sha256 }
    }
    return file.sha256 ? file : { path: file.path, bytes: file.bytes, sha256: sha256(file.bytes) }
  })
  return { files, name: parsedName, actions: [...new Set(actions)] }
}

/** Read an on-disk skill tree without following links or enforcing package-import checksums. */
export async function collectTree(root: string, maxBytes: number, maxFiles: number, owned = false): Promise<SkillFile[]> {
  if ((await lstat(root)).isSymbolicLink()) throw new SkillError('skills/symlink')
  const files: SkillFile[] = []
  let total = 0
  async function walk(directory: string, prefix: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (isIgnoredEntry(entry.name)) continue
      if (owned && prefix === '' && entry.name === markerName) continue
      const path = safeResource(prefix + entry.name)
      const target = join(directory, entry.name)
      const stat = await lstat(target)
      if (stat.isSymbolicLink()) throw new SkillError('skills/symlink')
      if (stat.isDirectory()) { await walk(target, path + '/'); continue }
      if (!stat.isFile()) throw new SkillError('skills/special-file')
      total += stat.size
      if (total > maxBytes || files.length >= maxFiles) throw new SkillError('skills/resource-size')
      const bytes = await readFile(target)
      files.push({ path, bytes, sha256: sha256(bytes) })
    }
  }
  await walk(root, '')
  return files
}

export async function readTree(root: string, maxBytes: number, maxFiles: number, owned = false, options?: ValidateFilesOptions): Promise<SkillFile[]> {
  const files = await collectTree(root, maxBytes, maxFiles, owned)
  validateFiles(files, maxBytes, maxFiles, options)
  return files
}
