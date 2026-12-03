import { z } from 'zod'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'

type AttachmentId = Extract<UserMessage['content'][number], { type: 'file' }>['attachment']['attachmentId']
const attachmentId = z.string().min(1).transform(value => value as AttachmentId)
const dimension = z.number().int().positive()
const file = z.object({ attachmentId, bytes: z.number().int().nonnegative(), name: z.string() })
const image = file.extend({
  name: z.string().optional(), mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  width: dimension, height: dimension, originalDimensions: z.object({ width: dimension, height: dimension }).optional(),
}).transform(({ name, originalDimensions, ...ref }) => ({
  ...ref, ...(name === undefined ? {} : { name }), ...(originalDimensions === undefined ? {} : { originalDimensions }),
}))

export const teamInputRecord = 'plugin:tpcowork-experts/input'
export const teamInputSchema = z.object({
  version: z.literal(1), requestId: z.string().min(1), content: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('image'), attachment: image }),
    z.object({ type: z.literal('file'), attachment: file }),
  ])).min(1),
})

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:tpcowork-experts/input': z.infer<typeof teamInputSchema>
  }
}
