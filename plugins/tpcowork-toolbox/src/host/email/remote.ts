/** Client-safe Typert codecs shared between the Host `toolboxEmail` service and Client UI. */
import { z } from 'zod'
import type { InvocationDescriptor, RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry/types'
import type { EmailApi, EmailSendConfirmationFrame } from '../../contracts/email.ts'

export const emailSecuritySchema = z.enum(['ssl', 'starttls', 'none'])
export const emailIncomingProtocolSchema = z.enum(['imap', 'pop3'])
export const emailEncryptionBackendSchema = z.enum(['safeStorage', 'aes-256-gcm', 'none'])

export const emailServerEndpointSchema = z.object({
  host: z.string().max(255),
  port: z.number().int().min(1).max(65535),
  security: emailSecuritySchema,
}).strict()

export const emailIncomingServerEndpointSchema = emailServerEndpointSchema.extend({
  protocol: emailIncomingProtocolSchema,
}).strict()

export const emailConfigSnapshotSchema = z.object({
  configured: z.boolean(),
  passwordConfigured: z.boolean(),
  encryptionBackend: emailEncryptionBackendSchema,
  email: z.string().max(320),
  username: z.string().max(320),
  incoming: emailIncomingServerEndpointSchema,
  smtp: emailServerEndpointSchema,
  allowSelfSigned: z.boolean(),
  emailDomainHint: z.string().max(255).optional(),
  hasDefaults: z.boolean(),
  accountClearedNotice: z.boolean().optional(),
}).strict()

export const saveEmailConfigRequestSchema = z.object({
  email: z.string().max(320),
  password: z.string().max(4096).optional(),
}).strict()

export const testEmailConnectionRequestSchema = saveEmailConfigRequestSchema

export const emailProtocolTestResultSchema = z.object({
  ok: z.boolean(),
  message: z.string().max(1000),
  messageCount: z.number().int().nonnegative().optional(),
}).strict()

export const emailIncomingProtocolTestResultSchema = emailProtocolTestResultSchema.extend({
  protocol: emailIncomingProtocolSchema,
}).strict()

export const emailConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  incoming: emailIncomingProtocolTestResultSchema,
  smtp: emailProtocolTestResultSchema,
}).strict()

export const emailAttachmentPreviewSchema = z.object({
  filename: z.string().max(300),
  path: z.string().max(1000),
  size: z.number().int().nonnegative(),
  contentType: z.string().max(200),
}).strict()

export const emailSendConfirmationRequestSchema = z.object({
  id: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(256).optional(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  from: z.string().max(320),
  to: z.array(z.string().max(320)).max(50),
  cc: z.array(z.string().max(320)).max(50),
  bcc: z.array(z.string().max(320)).max(50),
  subject: z.string().max(1000),
  bodyPreview: z.string().max(20_000),
  bodyLength: z.number().int().nonnegative(),
  bodyTruncated: z.boolean(),
  isReply: z.boolean(),
  inReplyToSubject: z.string().max(1000).optional(),
  attachments: z.array(emailAttachmentPreviewSchema).max(20),
  totalAttachmentBytes: z.number().int().nonnegative(),
}).strict()

export const emailSendConfirmationFrameSchema = z.object({
  type: z.literal('snapshot'),
  requests: z.array(emailSendConfirmationRequestSchema),
}).strict()

export const resolveEmailSendConfirmationRequestSchema = z.object({
  id: z.string().min(1).max(128),
  approved: z.boolean(),
}).strict()

export const resolveEmailSendConfirmationResultSchema = z.object({
  resolved: z.boolean(),
}).strict()

const packageName = '@tpcowork/dsh-toolbox-email'

function descriptor(
  method: string,
  input: z.ZodType | undefined,
  output: z.ZodType,
  cancellable = false,
): InvocationDescriptor {
  return {
    id: `${packageName}#toolboxEmail/${method}`,
    service: 'toolboxEmail',
    namespace: 'toolboxEmail',
    method,
    invocation: { kind: 'direct' },
    parameters: input
      ? [{
          name: 'request',
          wire: 'request',
          source: 'json',
          codec: { mode: 'strict', typeSymbol: `${packageName}#${method}-request`, create: () => input },
        }]
      : [],
    ...(cancellable ? { cancellation: { parameter: 'signal' } } : {}),
    result: { mode: 'strict', typeSymbol: `${packageName}#${method}-result`, create: () => output },
  }
}

export const descriptors: InvocationDescriptor[] = [
  descriptor('getConfig', undefined, emailConfigSnapshotSchema),
  descriptor('saveConfig', saveEmailConfigRequestSchema, emailConfigSnapshotSchema),
  descriptor('clearConfig', undefined, emailConfigSnapshotSchema),
  descriptor('testConnection', testEmailConnectionRequestSchema, emailConnectionTestResultSchema, true),
  descriptor('resolveSendConfirmation', resolveEmailSendConfirmationRequestSchema, resolveEmailSendConfirmationResultSchema),
  {
    id: `${packageName}#toolboxEmail/watchSendConfirmations`,
    service: 'toolboxEmail',
    namespace: 'toolboxEmail',
    method: 'watchSendConfirmations',
    invocation: { kind: 'direct' },
    mode: 'stream',
    parameters: [],
    cancellation: { parameter: 'signal' },
    result: {
      mode: 'strict',
      typeSymbol: `${packageName}#watchSendConfirmations-frame`,
      create: () => emailSendConfirmationFrameSchema,
    },
  },
]

export const remoteContribution: TypertRemoteContribution = { package: packageName, descriptors }
export const hostContribution: TypertContribution = {
  package: packageName,
  face: 'host',
  invocations: descriptors,
  schemas: [],
  model: { services: [], objects: [], events: [] },
}

type RemoteApi<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<RemoteResult<R>> : never
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertClientRemote {
    toolboxEmail: RemoteApi<EmailApi> & {
      watchSendConfirmations(signal: AbortSignal): RemoteStreamHandle<EmailSendConfirmationFrame, never>
    }
  }
}
