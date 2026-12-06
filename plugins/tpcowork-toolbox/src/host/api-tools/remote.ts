import { z } from 'zod'
import type { InvocationDescriptor, RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry/types'
import type { ApiToolsApi } from '../../contracts/api-tools.ts'

const id = z.string().min(1)
export const itemSchema = z.object({
  id,
  name: id,
  displayName: z.string(),
  description: z.string(),
  status: z.enum(['ready', 'conflict']),
}).strict()
const catalog = z.object({
  revision: z.number().int().nonnegative(),
  complete: z.boolean(),
  items: z.array(itemSchema),
}).strict()
const packageName = '@tpcowork/dsh-toolbox-api-tools'

export const descriptors: readonly InvocationDescriptor[] = [{
  id: `${packageName}#toolboxApiTools/inventory`,
  service: 'toolboxApiTools',
  namespace: 'toolboxApiTools',
  method: 'inventory',
  invocation: { kind: 'direct' },
  parameters: [],
  result: { mode: 'strict', typeSymbol: `${packageName}#inventory-result`, create: () => catalog },
}]

export const remoteContribution: TypertRemoteContribution = { package: packageName, descriptors }
export const hostContribution: TypertContribution = {
  package: packageName,
  face: 'host',
  invocations: descriptors,
  schemas: [],
  model: { services: [], objects: [], events: [] },
}

type RemoteApi<T> = { [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<RemoteResult<R>> : never }
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertClientRemote {
    toolboxApiTools: RemoteApi<ApiToolsApi>
  }
}

