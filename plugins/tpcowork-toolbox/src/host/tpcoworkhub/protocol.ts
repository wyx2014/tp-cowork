import { z } from 'zod'
import type { TpcoworkHubSkill } from '../../contracts/tpcoworkhub.ts'
import { fingerprint } from '../installer/files.ts'
import { TpcoworkHubError } from './errors.ts'
import { fileSchema } from './remote.ts'

const rawSkill = z.object({
  id: z.string().optional(), _id: z.string().optional(), slug: z.string().nullish(), name: z.string().nullish(), displayName: z.string().nullish(),
  ownerHandle: z.string().nullish(), author: z.string().nullish(), skillName: z.string().nullish(),
  description: z.string().nullish(), summary: z.string().nullish(), version: z.string().nullish(), latestVersionId: z.string().nullish(),
  tags: z.union([z.string(), z.array(z.string())]).nullish(), visibility: z.string().nullish(), approvalStatus: z.string().nullish(),
})
// Deployed Hubs serialize Java Long values as strings so browsers keep their precision.
export const remoteCount = z.union([z.number(), z.string().regex(/^\d{1,16}$/).transform(Number)]).pipe(z.number().int().nonnegative().safe())
// The Hub stores content_type as nullable and may emit long MIME strings; truncate or default instead of rejecting the whole skill.
const remoteContentType = z.string().nullish().transform(value => {
  const trimmed = value?.trim()
  return trimmed ? trimmed.slice(0, 200) : 'application/octet-stream'
})
const remoteFile = fileSchema.extend({ size: remoteCount, contentType: remoteContentType })
export function decode<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new TpcoworkHubError('protocol', { field: parsed.error.issues[0]?.path.join('.') || 'response' })
  return parsed.data
}
function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}
function skill(value: unknown): TpcoworkHubSkill {
  const raw = decode(rawSkill, value)
  const id = raw.id || raw._id
  if (!id || id.length > 200) throw new TpcoworkHubError('protocol')
  const ownerHandle = nonEmpty(raw.ownerHandle) ?? nonEmpty(raw.author)
  const skillName = nonEmpty(raw.skillName)
  return { id, name: raw.slug || raw.name || raw.displayName || id, description: raw.description || raw.summary || '', versionId: raw.latestVersionId || '', version: raw.version || '',
    ...(raw.displayName ? { displayName: raw.displayName } : {}),
    ...(ownerHandle ? { ownerHandle } : {}),
    ...(skillName ? { skillName } : {}),
    ...(raw.tags != null ? { tags: [...new Set((Array.isArray(raw.tags) ? raw.tags : raw.tags.split(',')).map(tag => tag.trim()).filter(Boolean))] } : {}),
    ...(raw.visibility != null ? { visibility: raw.visibility } : {}), ...(raw.approvalStatus != null ? { approvalStatus: raw.approvalStatus } : {}),
  }
}
export function page(value: unknown) {
  const row = z.object({
    skill: rawSkill,
    latestVersion: z.object({ id: z.string().nullish(), _id: z.string().nullish(), version: z.string().nullish(), skillName: z.string().nullish() }).nullish(),
    ownerHandle: z.string().nullish(),
    owner: z.object({ username: z.string().nullish() }).nullish(),
  })
  const raw = decode(z.object({ page: z.array(row).optional(), items: z.array(row).optional(), continueCursor: z.string().nullable().optional(), isDone: z.boolean().optional() }), value)
  if (!raw.page && !raw.items) throw new TpcoworkHubError('protocol')
  if (raw.isDone === false && !raw.continueCursor) throw new TpcoworkHubError('protocol')
  return {
    items: (raw.page ?? raw.items!).map(row => skill({
      ...row.skill,
      version: row.latestVersion?.version ?? row.skill.version,
      latestVersionId: row.skill.latestVersionId ?? row.latestVersion?._id ?? row.latestVersion?.id,
      ownerHandle: row.ownerHandle ?? row.owner?.username ?? row.skill.ownerHandle ?? row.skill.author,
      skillName: row.skill.skillName ?? row.latestVersion?.skillName,
    })),
    next: raw.isDone === true ? null : raw.continueCursor || null,
  }
}
export function detail(value: unknown, id: string, allowUnversioned = false) {
  const raw = decode(z.object({
    skill: rawSkill,
    latestVersion: z.object({ id: z.string().min(1).max(200), version: z.string(), skillName: z.string().nullish() }).nullish(),
    ownerHandle: z.string().nullish(),
    owner: z.object({ username: z.string().nullish() }).nullish(),
    files: z.array(remoteFile),
  }), value)
  const item = {
    ...skill({
      ...raw.skill,
      ownerHandle: raw.ownerHandle ?? raw.owner?.username ?? raw.skill.ownerHandle ?? raw.skill.author,
      skillName: raw.skill.skillName ?? raw.latestVersion?.skillName,
    }),
    versionId: raw.latestVersion?.id ?? '',
    version: raw.latestVersion?.version ?? '',
  }
  if (item.id !== id) throw new TpcoworkHubError('protocol', { field: 'skill.id' })
  if (!raw.latestVersion) {
    if (!allowUnversioned || raw.files.length) throw new TpcoworkHubError('invalid-package')
  } else if (!raw.files.length) {
    throw new TpcoworkHubError('invalid-package')
  }
  return { skill: item, files: raw.files, fingerprint: fingerprint(raw.files.map(file => ({ ...file, bytes: new Uint8Array() }))) }
}
const userIdSchema = z.union([z.string().min(1).max(200), z.number().int().nonnegative().safe().transform(String)])
export const websiteUserSchema = z.object({
  _id: userIdSchema.optional(), id: userIdSchema.optional(),
  username: z.string().min(1).max(200), name: z.string().max(200).nullish(),
}).refine(value => !!(value._id || value.id)).transform(value => ({
  id: (value._id || value.id)!, username: value.username, ...(value.name ? { name: value.name } : {}),
}))
const accessTokenSchema = z.string().min(1).max(32768).refine(value => value.trim().length > 0)
export const loginResultSchema = z.union([
  z.object({ accessToken: accessTokenSchema, tokenType: z.literal('Bearer').optional(), userInfo: websiteUserSchema })
    .transform(value => ({ token: value.accessToken, user: value.userInfo })),
  z.object({ token: accessTokenSchema, user: websiteUserSchema }),
])
/** Parse `/tpcoworkapi/users/desktop-handoff-exchange` responses (`data.accessToken` or flat `accessToken`). */
export function parseHandoffExchangeResponse(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TpcoworkHubError('protocol', { field: 'response' })
  }
  const body = raw as { code?: unknown; data?: unknown; accessToken?: unknown }
  if ('code' in body && body.code !== undefined && body.code !== 200) {
    throw new TpcoworkHubError('login-failed')
  }
  const data = body.data && typeof body.data === 'object' && !Array.isArray(body.data)
    ? body.data as { accessToken?: unknown }
    : undefined
  const parsed = accessTokenSchema.safeParse(data?.accessToken ?? body.accessToken)
  if (!parsed.success) {
    throw new TpcoworkHubError('protocol', { field: 'accessToken' })
  }
  return parsed.data
}
/** Tolerant file-content response schema; path and decodable content are required, while metadata fields may vary. */
export const fileContentSchema = z.object({
  path: z.string().min(1).max(1000),
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).optional(),
  size: remoteCount.nullish(),
  sha256: z.string().nullish(),
  contentType: remoteContentType,
})
