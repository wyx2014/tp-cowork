/** Browser-safe Typert remote contract shared by Host snapshot storage and Client rollback UI. */
import type { InvocationDescriptor, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry/types'
import { z } from 'zod'

const packageName = '@tpcowork/dsh-snapshots'

export const snapshotFileInfoSchema = z.object({
  path: z.string(),
  name: z.string(),
  kind: z.enum(['file', 'absent']),
  size: z.number().optional(),
})

export const snapshotTurnSummarySchema = z.object({
  turn: z.number().int().nonnegative(),
  updatedAt: z.string(),
  files: z.array(snapshotFileInfoSchema),
})

export const listSnapshotsInputSchema = z.object({ sessionId: z.string().min(1) })
export const listSnapshotsResultSchema = z.array(snapshotTurnSummarySchema)

export const restoreSnapshotInputSchema = z.object({
  sessionId: z.string().min(1),
  turn: z.number().int().nonnegative(),
})
export const restoreSnapshotResultSchema = z.object({
  restored: z.array(z.string()),
  removed: z.array(z.string()),
  revertedTurns: z.array(z.number().int().nonnegative()).optional(),
  replacementSessionId: z.string().nullable().optional(),
  workspaceId: z.string().optional(),
})

export const sessionDirInputSchema = z.object({ sessionId: z.string().min(1) })
export const sessionDirResultSchema = z.object({ sessionDir: z.string().nullable() })

export type SnapshotFileInfo = z.infer<typeof snapshotFileInfoSchema>
export type SnapshotTurnSummary = z.infer<typeof snapshotTurnSummarySchema>
export type RestoreSnapshotResult = z.infer<typeof restoreSnapshotResultSchema>
export type SessionDirResult = z.infer<typeof sessionDirResultSchema>

const listDescriptor: InvocationDescriptor = {
  id: `${packageName}#tpcoworkSnapshots/list`,
  service: 'tpcoworkSnapshots',
  namespace: 'tpcoworkSnapshots',
  method: 'list',
  invocation: { kind: 'direct' },
  parameters: [{ name: 'input', wire: 'input', source: 'json', codec: { mode: 'strict', typeSymbol: 'ListSnapshotsInput', create: () => listSnapshotsInputSchema } }],
  result: { mode: 'strict', typeSymbol: 'ListSnapshotsResult', create: () => listSnapshotsResultSchema },
}

const restoreDescriptor: InvocationDescriptor = {
  id: `${packageName}#tpcoworkSnapshots/restore`,
  service: 'tpcoworkSnapshots',
  namespace: 'tpcoworkSnapshots',
  method: 'restore',
  invocation: { kind: 'direct' },
  parameters: [{ name: 'input', wire: 'input', source: 'json', codec: { mode: 'strict', typeSymbol: 'RestoreSnapshotInput', create: () => restoreSnapshotInputSchema } }],
  result: { mode: 'strict', typeSymbol: 'RestoreSnapshotResult', create: () => restoreSnapshotResultSchema },
}

const sessionDirDescriptor: InvocationDescriptor = {
  id: `${packageName}#tpcoworkSnapshots/sessionDir`,
  service: 'tpcoworkSnapshots',
  namespace: 'tpcoworkSnapshots',
  method: 'sessionDir',
  invocation: { kind: 'direct' },
  parameters: [{ name: 'input', wire: 'input', source: 'json', codec: { mode: 'strict', typeSymbol: 'SessionDirInput', create: () => sessionDirInputSchema } }],
  result: { mode: 'strict', typeSymbol: 'SessionDirResult', create: () => sessionDirResultSchema },
}

const descriptors = [listDescriptor, restoreDescriptor, sessionDirDescriptor]
export const snapshotsRemote: TypertRemoteContribution = { package: packageName, descriptors }
export const snapshotsContribution: TypertContribution = {
  ...snapshotsRemote,
  face: 'host',
  invocations: descriptors,
  schemas: [],
  model: { services: [], events: [], objects: [] },
}
