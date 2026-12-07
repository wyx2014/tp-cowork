/** Read only an actual DSH provider candidate; never accept a path supplied by the page. */
import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { skillId } from '../installer/index.ts'
import { markerName, parseSkill, safeResource, sha256, validateFiles, type SkillFile } from '../installer/files.ts'
import { TpcoworkHubError } from './errors.ts'
import { emitDiagnosticLog } from '../../../../tpcowork-diagnostics/src/logger.ts'

export function privateResource(path: string): boolean {
  return path.split('/').some(part => /^(?:\.git|\.svn|\.hg|node_modules|__pycache__|\.DS_Store|\.ssh|\.aws|\.dsh|\.multica|\.netrc|\.npmrc|\.pypirc|\.git-credentials|auth\.json|skill-auth-grants\.json|sessions?|logs?|memory)$/i.test(part)
    || /^\.env(?:\.|$)/i.test(part) || /^(?:credentials?|secrets?|tokens?)(?:\.|$)/i.test(part)
    || /^(?:USER|SOUL|MEMORY)\.md$/i.test(part) || /^(?:deployment|config|settings)\.local\./i.test(part)
    || /\.(?:pem|key|p12|pfx|keystore)$/i.test(part) || part === markerName)
}
function detectSecretRule(bytes: Uint8Array, token: string): string | undefined {
  const text = Buffer.from(bytes).toString('utf8')
  if (token.length >= 8 && text.includes(token)) return 'session_token'
  if (/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/.test(text)) return 'private_key'
  if (/\bBearer\s+(?!__TPCOWORK_)(?!YOUR_|REPLACE_|EXAMPLE_|PLACEHOLDER)[A-Za-z0-9_+\/.=-]{12,}/.test(text)) return 'bearer_token'
  if (/\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16})\b/.test(text)) return 'api_or_cloud_key'
  if (/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(text)) return 'jwt_token'
  if (/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/.test(text)) return 'skillhub_token'
  if (/\b(?:x-tpcowork-key|x-tpcowork-lease-key)\s*[:=]\s*["']?[a-f0-9]{32,}\b/i.test(text)) return 'relay_key'
  if (/(?:\/Users\/|\/home\/)[\w.-]+\//.test(text)) return 'personal_home_path'
  if ([...text.matchAll(/(?:["']?(?:api[_-]?key|tpcowork[_-]?key|relay[_-]?key|lease[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)["']?)\s*[:=]\s*["']([^"'\r\n]+)["']/gi)]
    .some(match => !/^(?:\$\{|\$[A-Z_]|<|\{\{|__TPCOWORK_|YOUR[_ -]|REPLACE[_ -]|example|placeholder|test[-_]|\*{3}|process\.env\.|os\.environ)/i.test(match[1]!))) {
    return 'named_secret'
  }
  return undefined
}
export async function uploadFiles(ctx: Context, id: string, maxBytes: number, maxFiles: number, token: string, signal: AbortSignal): Promise<SkillFile[]> {
  const observation = await ctx.skills.inventory({ cwd: ctx.profileContext.cwd, signal })
  if (!observation.complete) throw new TpcoworkHubError('source-changed')
  const candidate = observation.entries.map(entry => entry.skill).find(item => item.resourceBase?.kind === 'directory'
    && item.path !== undefined && basename(item.path) === 'SKILL.md' && skillId(item.resourceBase.path) === id)
  if (candidate?.resourceBase?.kind !== 'directory') throw new TpcoworkHubError('source-changed')
  const root = candidate.resourceBase.path
  const files: SkillFile[] = []
  let total = 0
  let entries = 0
  async function walk(directory: string, prefix: string): Promise<void> {
    signal.throwIfAborted()
    if ((await lstat(directory)).isSymbolicLink()) {
      emitDiagnosticLog(ctx, {
        level: 'warn', module: 'skillhub', event: 'skillhub.publish.scan_rejected',
        msg: 'Skill publish rejected symlink directory.', data: { sourceSkillId: id, file: prefix || '.', rule: 'symlink_directory' },
      })
      throw new TpcoworkHubError('unsafe-upload')
    }
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      signal.throwIfAborted()
      if (++entries > maxFiles * 4) throw new TpcoworkHubError('invalid-package')
      const relative = prefix + entry.name
      if (privateResource(relative)) continue
      const path = safeResource(relative)
      const target = join(directory, entry.name)
      const stat = await lstat(target)
      if (stat.isSymbolicLink()) {
        emitDiagnosticLog(ctx, {
          level: 'warn', module: 'skillhub', event: 'skillhub.publish.scan_rejected',
          msg: `Skill publish rejected symlink '${path}'.`, data: { sourceSkillId: id, file: path, rule: 'symlink_file' },
        })
        throw new TpcoworkHubError('unsafe-upload')
      }
      if (stat.isDirectory()) { await walk(target, path + '/'); continue }
      if (!stat.isFile() || files.length >= maxFiles || (total += stat.size) > maxBytes) {
        emitDiagnosticLog(ctx, {
          level: 'warn', module: 'skillhub', event: 'skillhub.publish.scan_rejected',
          msg: `Skill publish exceeded file/size limits at '${path}'.`, data: { sourceSkillId: id, file: path, rule: 'limit_exceeded', files: files.length, totalBytes: total },
        })
        throw new TpcoworkHubError('invalid-package')
      }
      const bytes = await readFile(target)
      if (bytes.byteLength !== stat.size) throw new TpcoworkHubError('source-changed')
      const secretRule = detectSecretRule(bytes, token)
      if (secretRule) {
        emitDiagnosticLog(ctx, {
          level: 'warn', module: 'skillhub', event: 'skillhub.publish.scan_rejected',
          msg: `Skill publish blocked by safety scan on '${path}' (${secretRule}).`,
          data: { sourceSkillId: id, file: path, rule: secretRule },
        })
        throw new TpcoworkHubError('unsafe-upload')
      }
      files.push({ path, bytes, sha256: sha256(bytes) })
    }
  }
  try {
    await walk(root, '')
    validateFiles(files, maxBytes, maxFiles)
    for (const file of files.filter(file => file.path.endsWith('.md'))) {
      for (const link of Buffer.from(file.bytes).toString('utf8').matchAll(/\]\(([^\s)]+)\)/g)) {
        const target = decodeURIComponent(link[1]!.split('#')[0]!)
        if (target && privateResource(target)) {
          emitDiagnosticLog(ctx, {
            level: 'warn', module: 'skillhub', event: 'skillhub.publish.scan_rejected',
            msg: `Skill publish rejected private Markdown link in '${file.path}'.`,
            data: { sourceSkillId: id, file: file.path, rule: 'private_markdown_link' },
          })
          throw new TpcoworkHubError('invalid-package')
        }
      }
    }
    if (parseSkill(files.find(file => file.path === 'SKILL.md')!.bytes).name !== candidate.name) throw new TpcoworkHubError('source-changed')
    return files
  } catch (error) {
    if (error instanceof TpcoworkHubError) throw error
    signal.throwIfAborted()
    emitDiagnosticLog(ctx, {
      level: 'warn', module: 'skillhub', event: 'skillhub.publish.invalid_package',
      msg: 'Skill publish failed local package validation.', data: { sourceSkillId: id }, error,
    })
    throw new TpcoworkHubError('invalid-package')
  }
}
