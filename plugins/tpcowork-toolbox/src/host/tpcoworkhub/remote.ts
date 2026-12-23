/** Client-safe codecs shared by the Host contribution and existing Gateway Client. */
import { z } from 'zod'
import type { InvocationDescriptor, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry/types'
import { installSchema } from '../skills/remote.ts'
import { HANDOFF_CODE_PATTERN } from './hub-url.ts'

const id = z.string().min(1).max(200)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
export const userSchema = z.object({ id: z.string().min(1).max(200), username: z.string().min(1).max(200), name: z.string().max(200).optional() }).strict()
  .transform(user => ({ id: user.id, username: user.username, ...(user.name === undefined ? {} : { name: user.name }) }))
export const accountSchema = z.object({ configured: z.boolean(), writable: z.boolean(), state: z.enum(['unconfigured', 'signed_out', 'signed_in', 'expired']).optional(), user: userSchema.optional() }).strict()
const modelGrantId = z.string().uuid()
const revealPublicKey = z.string().min(1).max(256).regex(/^[A-Za-z0-9+/]+={0,2}$/)
export const modelKeyRevealSchema = z.object({ grantId: modelGrantId, publicKey: revealPublicKey }).strict()
export const browserAuthModeSchema = z.enum(['protocol', 'loopback'])
export const loginAuthModeSchema = z.object({ mode: browserAuthModeSchema }).strict()
export const browserSessionSchema = z.object({ token: z.string().min(1).max(32768) }).strict()
export const handoffCodeSchema = z.object({ code: z.string().regex(HANDOFF_CODE_PATTERN) }).strict()
export const loginSchema = z.object({ username: id, passwordRef: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(200) }).strict()
export const listSchema = z.object({ query: z.string().max(200).optional(), cursor: z.string().max(200).optional() }).strict()
export const popularSchema = z.object({ limit: z.number().int().min(1).max(50).optional(), forceRefresh: z.boolean().optional() }).strict()
export const detailSchema = z.object({ id, preview: z.boolean().optional() }).strict()
export const hubInstallSchema = installSchema.extend({ source: z.object({ kind: z.literal('tpcoworkhub'), skillId: id, versionId: id.optional(), fingerprint: hash.optional() }).strict() })
export const publishSchema = z.object({ requestId: id, sourceSkillId: id, slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64), displayName: z.string().min(1).max(200), version: z.string().regex(/^\d+\.\d+(?:\.\d+)?(?:[-+][a-zA-Z0-9.-]+)?$/).max(100) }).strict()
const feedbackAttachments = z.object({
  images: z.array(z.string().max(2_800_000).regex(/^data:image\/(?:png|jpeg|webp);base64,/u)).max(5),
  logArchive: z.string().max(1_400_000).regex(/^UEsDB[A-Za-z0-9+/=]+$/u).optional(),
}).strict()
const attachmentsFit = (request: z.infer<typeof feedbackAttachments>) =>
  request.images.reduce((total, image) => total + image.length, request.logArchive?.length ?? 0) <= 12_000_000
const attachmentLimit = 'Feedback attachments exceed the combined limit'
export const feedbackSchema = z.discriminatedUnion('type', [
  feedbackAttachments.extend({
    type: z.literal('issue'), requestId: z.string().uuid(), content: z.string().trim().min(1).max(4000),
    contact: z.string().trim().max(250).optional(),
    includeLogs: z.boolean().optional(),
    includeSession: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('feature'), requestId: z.string().uuid(), content: z.string().trim().min(1).max(2000),
    solution: z.string().trim().min(1).max(2000), contact: z.string().trim().max(250).optional(),
  }).strict(),
]).refine(request => request.type !== 'issue' || attachmentsFit(request), attachmentLimit)
export const feedbackReceiptSchema = z.string().uuid()
export const feedbackIssueAttachments = feedbackAttachments.extend({
  id: feedbackReceiptSchema,
  includeLogs: z.boolean().optional(),
  includeSession: z.boolean().optional(),
  sessionId: z.string().min(1).max(200).optional(),
}).strict().refine(attachmentsFit, attachmentLimit)
export const feedbackIssueQuery = z.object({ page: z.number().int().min(1).max(10000) }).strict()
export const feedbackIssuePage = z.object({
  items: z.array(z.object({
    id: z.string().uuid(), content: z.string(), status: z.enum(['new', 'in_progress', 'closed']),
    createdAt: z.number().nonnegative(),
  })).max(20),
  total: z.number().int().nonnegative(),
})
export const hubSkillSchema = z.object({ id, name: z.string(), description: z.string(), versionId: z.string(), version: z.string(), displayName: z.string().optional(), ownerHandle: z.string().optional(), skillName: z.string().optional(), tags: z.array(z.string()).optional(), visibility: z.string().optional(), approvalStatus: z.string().optional(), downloads: z.number().int().nonnegative().optional() }).strict()
export const popularResultSchema = z.object({ items: z.array(hubSkillSchema), updatedAt: z.number().int().nonnegative().optional() }).strict()
export const fileSchema = z.object({ path: z.string().min(1).max(1000), size: z.number().int().nonnegative(), sha256: hash, contentType: z.string().max(200) })
const installResult = z.object({ operationId: z.string(), state: z.enum(['installed', 'unchanged', 'failed', 'cancelled']), skillId: z.string().optional(), fingerprint: z.string().optional(), error: z.object({ code: z.string(), message: z.string() }).optional() }).strict()
// The service's publication fingerprint is opaque; install fingerprints use T2's documented algorithm.
export const publishResultSchema = z.object({ skillId: id, versionId: id, fingerprint: z.string().min(1).max(256), fileCount: z.number().int().positive() }).strict()
export const updatePhaseSchema = z.enum(['idle', 'checking', 'available', 'downloading', 'verifying', 'ready', 'installing', 'error'])
export const clientReleaseSchema = z.object({
  id,
  version: z.string().min(1).max(64),
  platform: z.enum(['windows', 'linux', 'macos']),
  arch: z.string().min(1).max(32),
  fileName: z.string().min(1).max(255),
  fileSize: z.number().int().positive(),
  sha256: hash,
  releaseNotes: z.string().max(65_536),
  publishedAt: z.union([z.number(), z.string()]).nullable(),
  isGray: z.boolean(),
}).strict()
export const clientUpdateStateSchema = z.object({
  phase: updatePhaseSchema,
  currentVersion: z.string().max(64),
  platform: z.enum(['windows', 'linux', 'macos', 'unknown']),
  arch: z.string().max(32),
  release: clientReleaseSchema.nullable(),
  percent: z.number().int().min(0).max(100),
  downloadedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  error: z.string().max(200).nullable(),
  dismissedVersion: z.string().max(64).nullable(),
  checkedAt: z.number().int().nonnegative().nullable(),
  upToDateNotice: z.boolean(),
  forceUpdate: z.boolean(),
  versionsBehind: z.number().int().nonnegative(),
  pendingForceOnNextOpen: z.boolean().optional(),
  forceWarningAcknowledged: z.boolean().optional(),
}).strict()
export const checkForUpdatesSchema = z.object({
  manual: z.boolean().optional(),
}).strict()
export const cancelUpdateDownloadSchema = z.object({
  discard: z.boolean().optional(),
}).strict()
export const dismissUpdateSchema = z.object({
  version: z.string().min(1).max(64),
}).strict()
export const acknowledgeForceUpdateWarningSchema = z.object({
  currentVersion: z.string().trim().min(1).max(64).optional(),
}).strict()
export const preparedUpdateRequestSchema = z.object({
  version: z.string().min(1).max(64),
}).strict()
export const preparedUpdateResultSchema = z.object({
  version: z.string().min(1).max(64),
  fileName: z.string().min(1).max(255),
  installerPath: z.string().min(1).max(2048),
  sha256: hash,
  platform: z.enum(['windows', 'linux', 'macos']),
}).strict()
const packageName = '@tpcowork/dsh-toolbox-tpcoworkhub'
function descriptor(method: string, input: z.ZodType | undefined, output: z.ZodType, cancel = false): InvocationDescriptor {
  return { id: `${packageName}#toolboxTpcoworkHub/${method}`, service: 'toolboxTpcoworkHub', namespace: 'toolboxTpcoworkHub', method, invocation: { kind: 'direct' },
    parameters: input ? [{ name: 'request', wire: 'request', source: 'json', codec: { mode: 'strict', typeSymbol: `${packageName}#${method}-request`, create: () => input } }] : [],
    ...(cancel ? { cancellation: { parameter: 'signal' } } : {}),
    result: { mode: 'strict', typeSymbol: `${packageName}#${method}-result`, create: () => output },
  }
}
export const descriptors: InvocationDescriptor[] = [
  descriptor('browserAuth', undefined, z.object({ loginUrl: z.string(), timeoutMs: z.number().positive(), mode: browserAuthModeSchema.optional() }).strict()),
  descriptor('selectLoginAuthMode', loginAuthModeSchema, loginAuthModeSchema),
  descriptor('acceptBrowserSession', browserSessionSchema, z.object({ configured: z.boolean() }).strict(), true),
  descriptor('acceptHandoffCode', handoffCodeSchema, z.object({ configured: z.boolean() }).strict(), true),
  descriptor('account', undefined, accountSchema), descriptor('login', loginSchema, z.object({ configured: z.boolean() }).strict(), true), descriptor('logout', undefined, z.void()),
  descriptor('submitFeedback', feedbackSchema, feedbackReceiptSchema, true),
  descriptor('attachFeedbackIssue', feedbackIssueAttachments, feedbackReceiptSchema, true),
  descriptor('listFeedbackIssues', feedbackIssueQuery, feedbackIssuePage, true),
  descriptor('modelConnection', undefined, z.object({ baseURL: z.string(), api: z.string(), grantId: modelGrantId }).strict().nullable()),
  descriptor('revealModelKey', modelKeyRevealSchema, z.object({ publicKey: revealPublicKey, iv: z.string(), ciphertext: z.string() }).strict()),
  descriptor('list', listSchema, z.object({ items: z.array(hubSkillSchema), cursor: z.string().optional() }).strict(), true),
  descriptor('popular', popularSchema, popularResultSchema, true),
  descriptor('detail', detailSchema, z.object({ skill: hubSkillSchema, fingerprint: hash, files: z.array(fileSchema), content: z.string().optional() }).strict(), true),
  descriptor('install', hubInstallSchema, installResult, true), descriptor('publish', publishSchema, publishResultSchema, true),
  descriptor('updateState', undefined, clientUpdateStateSchema),
  descriptor('checkForUpdates', checkForUpdatesSchema, clientUpdateStateSchema, true),
  descriptor('startUpdateDownload', undefined, clientUpdateStateSchema),
  descriptor('cancelUpdateDownload', cancelUpdateDownloadSchema, clientUpdateStateSchema),
  descriptor('dismissUpdate', dismissUpdateSchema, clientUpdateStateSchema),
  descriptor('acknowledgeForceUpdateWarning', acknowledgeForceUpdateWarningSchema, clientUpdateStateSchema),
  descriptor('preparedUpdate', preparedUpdateRequestSchema, preparedUpdateResultSchema),
  {
    id: `${packageName}#toolboxTpcoworkHub/watchUpdateState`,
    service: 'toolboxTpcoworkHub',
    namespace: 'toolboxTpcoworkHub',
    method: 'watchUpdateState',
    invocation: { kind: 'direct' },
    mode: 'stream',
    parameters: [],
    cancellation: { parameter: 'signal' },
    result: { mode: 'strict', typeSymbol: `${packageName}#watchUpdateState-frame`, create: () => clientUpdateStateSchema },
  },
]
export const remoteContribution: TypertRemoteContribution = { package: packageName, descriptors }
export const hostContribution: TypertContribution = { package: packageName, face: 'host', invocations: descriptors, schemas: [], model: { services: [], objects: [], events: [] } }
