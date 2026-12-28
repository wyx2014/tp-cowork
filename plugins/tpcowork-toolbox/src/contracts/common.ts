/** Facts come from DSH; selection and execution are separate, task-scoped facts. */
export interface Readiness {
  state: 'unknown' | 'checking' | 'ready' | 'blocked' | 'error'
  checkedAt?: number
  reasons: Array<{ code: string; message: string }>
}
export interface Catalog<T> {
  revision: number
  complete: boolean
  items: T[]
}
export interface RevisionRequest { expectedRevision: number }
/** Reference names only. Resolve values on the Host for each operation. */
export interface CredentialBinding {
  ref: string
  target: 'header' | 'env' | 'url-query'
  key: string
}
export interface Change {
  revision: number
  domain: 'skills' | 'mcp' | 'teams' | 'installer' | 'tpcoworkhub' | 'modules'
  id?: string
}
export type ChangeFrame = { type: 'ready' } | { type: 'changed'; change: Change }
/** Resource identifiers and safe error codes; never raw filesystem errors or credentials. */
export interface InitializationIssue {
  kind: 'skill' | 'resources' | 'mcp' | 'settings'
  resourceId: string
  code: string
}
export interface ToolboxInitialization {
  state: 'pending' | 'running' | 'ready' | 'failed'
  issues: InitializationIssue[]
}
export interface ToolboxDescription {
  contractVersion: 1
  initialization: ToolboxInitialization
  modules: { skills: boolean; mcp: boolean; teams: boolean; installer: boolean; tpcoworkhub: boolean }
  defaultMcpIds: string[]
  userSkillsDirectory?: string | undefined
  imageExtractReady?: boolean | undefined
}
export interface ToolboxApi {
  describe(): Promise<ToolboxDescription>
  /** Retry default resources without restarting modules or restoring user-removed defaults. */
  retryInitialization(): Promise<ToolboxDescription>
}
