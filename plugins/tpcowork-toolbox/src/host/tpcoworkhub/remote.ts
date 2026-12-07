/** Client-safe codecs shared by the Host contribution and existing Gateway Client. */
import { z } from 'zod'
import type { InvocationDescriptor, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry/types'
import { installSchema } from '../skills/remote.ts'

const id = z.string().min(1).max(200)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
export const userSchema = z.object({ id: z.string().min(1).max(200), username: z.string().min(1).max(200), name: z.string().max(200).optional() }).strict()
  .transform(user => ({ id: user.id, username: user.username, ...(user.name === undefined ? {} : { name: user.name }) }))
export const accountSchema = z.object({ configured: z.boolean(), writable: z.boolean(), state: z.enum(['unconfigured', 'signed_out', 'signed_in', 'expired']).optional(), user: userSchema.optional() }).strict()
export const loginChannelSchema = z.object({ channel: z.enum(['internal', 'outsource']) }).strict()
const modelGrantId = z.string().uuid()
const revealPublicKey = z.string().min(1).max(256).regex(/^[A-Za-z0-9+/]+={0,2}$/)
export const modelKeyRevealSchema = z.object({ grantId: modelGrantId, publicKey: revealPublicKey }).strict()
export const browserSessionSchema = z.object({ token: z.string().min(1).max(32768) }).strict()
export const loginSchema = z.object({ username: id, passwordRef: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(200) }).strict()
export const listSchema = z.object({ query: z.string().max(200).optional(), cursor: z.string().max(200).optional() }).strict()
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
export const hubSkillSchema = z.object({ id, name: z.string(), description: z.string(), versionId: z.string(), version: z.string(), displayName: z.string().optional(), ownerHandle: z.string().optional(), skillName: z.string().optional(), tags: z.array(z.string()).optional(), visibility: z.string().optional(), approvalStatus: z.string().optional() }).strict()
export const fileSchema = z.object({ path: z.string().min(1).max(1000), size: z.number().int().nonnegative(), sha256: hash, contentType: z.string().max(200) })
export const skillAuthConsentSkillSchema = z.object({
  name: z.string().min(1).max(200),
  origin: z.enum(['bundled', 'user', 'project', 'tpcoworkhub', 'none']),
  status: z.enum(['local', 'modified', 'pending', 'revoked', 'unapproved', 'unattributed']),
  fingerprint: z.string().max(128),
}).strict()
export const skillAuthConsentRequestSchema = z.object({
  id: z.string().min(1).max(200),
  sessionId: z.string().min(1).max(200).optional(),
  skills: z.array(skillAuthConsentSkillSchema).max(64),
  targetRuleId: z.string().min(1).max(120),
  targetLabel: z.string().min(1).max(200),
  targetOrigin: z.string().min(1).max(512),
  targetPathPrefix: z.string().min(1).max(1024),
  targetUrl: z.string().min(1).max(2048),
  injectModes: z.array(z.enum(['header', 'query', 'jsonBody'])).max(3),
  canAllowAlways: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
}).strict()
export const skillAuthConsentFrameSchema = z.object({
  type: z.literal('snapshot'),
  requests: z.array(skillAuthConsentRequestSchema).max(64),
}).strict()
export const resolveSkillAuthConsentSchema = z.object({
  id: z.string().min(1).max(200),
  decision: z.enum(['deny', 'allow-session', 'allow-always']),
}).strict()
const installResult = z.object({ operationId: z.string(), state: z.enum(['installed', 'unchanged', 'failed', 'cancelled']), skillId: z.string().optional(), fingerprint: z.string().optional(), error: z.object({ code: z.string(), message: z.string() }).optional() }).strict()
// The service's publication fingerprint is opaque; install fingerprints use T2's documented algorithm.
export const publishResultSchema = z.object({ skillId: id, versionId: id, fingerprint: z.string().min(1).max(256), fileCount: z.number().int().positive() }).strict()
const packageName = '@tpcowork/dsh-toolbox-tpcoworkhub'
function descriptor(method: string, input: z.ZodType | undefined, output: z.ZodType, cancel = false): InvocationDescriptor {
  return { id: `${packageName}#toolboxTpcoworkHub/${method}`, service: 'toolboxTpcoworkHub', namespace: 'toolboxTpcoworkHub', method, invocation: { kind: 'direct' },
    parameters: input ? [{ name: 'request', wire: 'request', source: 'json', codec: { mode: 'strict', typeSymbol: `${packageName}#${method}-request`, create: () => input } }] : [],
    ...(cancel ? { cancellation: { parameter: 'signal' } } : {}),
    result: { mode: 'strict', typeSymbol: `${packageName}#${method}-result`, create: () => output },
  }
}
export const descriptors: InvocationDescriptor[] = [
  descriptor('browserAuth', undefined, z.object({ loginUrl: z.string(), timeoutMs: z.number().positive() }).strict()),
  descriptor('selectLoginChannel', loginChannelSchema, loginChannelSchema),
  descriptor('acceptBrowserSession', browserSessionSchema, z.object({ configured: z.boolean() }).strict(), true),
  descriptor('account', undefined, accountSchema), descriptor('login', loginSchema, z.object({ configured: z.boolean() }).strict(), true), descriptor('logout', undefined, z.void()),
  descriptor('submitFeedback', feedbackSchema, feedbackReceiptSchema, true),
  descriptor('attachFeedbackIssue', feedbackIssueAttachments, feedbackReceiptSchema, true),
  descriptor('listFeedbackIssues', feedbackIssueQuery, feedbackIssuePage, true),
  descriptor('modelConnection', undefined, z.object({ baseURL: z.string(), api: z.string(), grantId: modelGrantId }).strict().nullable()),
  descriptor('revealModelKey', modelKeyRevealSchema, z.object({ publicKey: revealPublicKey, iv: z.string(), ciphertext: z.string() }).strict()),
  descriptor('list', listSchema, z.object({ items: z.array(hubSkillSchema), cursor: z.string().optional() }).strict(), true),
  descriptor('detail', detailSchema, z.object({ skill: hubSkillSchema, fingerprint: hash, files: z.array(fileSchema), content: z.string().optional() }).strict(), true),
  descriptor('install', hubInstallSchema, installResult, true), descriptor('publish', publishSchema, publishResultSchema, true),
  descriptor('resolveSkillAuthConsent', resolveSkillAuthConsentSchema, z.object({ resolved: z.boolean() }).strict()),
  {
    id: `${packageName}#toolboxTpcoworkHub/watchSkillAuthConsents`,
    service: 'toolboxTpcoworkHub',
    namespace: 'toolboxTpcoworkHub',
    method: 'watchSkillAuthConsents',
    invocation: { kind: 'direct' },
    mode: 'stream',
    parameters: [],
    cancellation: { parameter: 'signal' },
    result: { mode: 'strict', typeSymbol: `${packageName}#watchSkillAuthConsents-result`, create: () => skillAuthConsentFrameSchema },
  },
]
export const remoteContribution: TypertRemoteContribution = { package: packageName, descriptors }
export const hostContribution: TypertContribution = { package: packageName, face: 'host', invocations: descriptors, schemas: [], model: { services: [], objects: [], events: [] } }
