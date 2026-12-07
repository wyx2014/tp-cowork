import type { InstallRequest, InstallResult } from './installer.ts'
import type { GatewayModelConnection } from '../../../tpcowork-core/src/gateway-contract.ts'
export interface TpcoworkHubSkill {
  id: string; name: string; description: string; versionId: string; version: string
  displayName?: string; ownerHandle?: string; skillName?: string
  tags?: string[]; visibility?: string; approvalStatus?: string
}
export interface TpcoworkHubFile { path: string; size: number; sha256: string; contentType: string }
export interface TpcoworkHubUser { id: string; username: string; name?: string }
export type TpcoworkHubLoginChannel = 'internal' | 'outsource'
export type SkillAuthTrustStatus = 'local' | 'modified' | 'pending' | 'revoked' | 'unapproved' | 'unattributed'
export type SkillAuthConsentDecision = 'deny' | 'allow-session' | 'allow-always'
export interface SkillAuthConsentSkillInfo {
  name: string
  origin: 'bundled' | 'user' | 'project' | 'tpcoworkhub' | 'none'
  status: SkillAuthTrustStatus
  fingerprint: string
}
export interface SkillAuthConsentRequest {
  id: string
  sessionId?: string | undefined
  skills: SkillAuthConsentSkillInfo[]
  targetRuleId: string
  targetLabel: string
  targetOrigin: string
  targetPathPrefix: string
  targetUrl: string
  injectModes: Array<'header' | 'query' | 'jsonBody'>
  canAllowAlways: boolean
  createdAt: number
  expiresAt: number
}
export interface SkillAuthConsentFrame {
  type: 'snapshot'
  requests: SkillAuthConsentRequest[]
}
export interface TpcoworkHubIssueAttachments {
  images: string[]
  logArchive?: string
  includeLogs?: boolean
  includeSession?: boolean
  sessionId?: string
}
export type TpcoworkHubFeedback =
  | ({ type: 'issue'; requestId: string; content: string; contact?: string; includeLogs?: boolean; includeSession?: boolean } & Pick<TpcoworkHubIssueAttachments, 'images' | 'logArchive'>)
  | { type: 'feature'; requestId: string; content: string; solution: string; contact?: string }
export interface TpcoworkHubIssuePage {
  items: { id: string; content: string; status: 'new' | 'in_progress' | 'closed'; createdAt: number }[]
  total: number
}
export interface TpcoworkHubApi {
  account(): Promise<{ configured: boolean; writable: boolean; state?: 'unconfigured' | 'signed_out' | 'signed_in' | 'expired'; user?: TpcoworkHubUser }>
  /** Select whether desktop browser login uses the internal (内勤) or outsource (外包) Hub address. */
  selectLoginChannel(request: { channel: TpcoworkHubLoginChannel }): Promise<{ channel: TpcoworkHubLoginChannel }>
  /** Read-only connection metadata for the current gateway grant. */
  modelConnection(): Promise<GatewayModelConnection | null>
  /** Explicit reveal to an owner using an ephemeral P-256 public key. */
  revealModelKey(request: { grantId: string; publicKey: string }): Promise<{ publicKey: string; iv: string; ciphertext: string }>
  /** System-browser authorization page and callback timeout; contains no credentials. */
  browserAuth(): Promise<{ loginUrl: string; timeoutMs: number }>
  /** Validate the website token with TpcoworkHub before saving the shared Host session. */
  acceptBrowserSession(request: { token: string }, signal?: AbortSignal): Promise<{ configured: boolean }>
  /** Host resolves the DSH credential reference. Encoding follows the deployed login protocol. */
  login(request: { username: string; passwordRef: string }, signal?: AbortSignal): Promise<{ configured: boolean }>
  logout(): Promise<void>
  submitFeedback(request: TpcoworkHubFeedback, signal?: AbortSignal): Promise<string>
  attachFeedbackIssue(request: TpcoworkHubIssueAttachments & { id: string }, signal?: AbortSignal): Promise<string>
  listFeedbackIssues(request: { page: number }, signal?: AbortSignal): Promise<TpcoworkHubIssuePage>
  list(request: { query?: string; cursor?: string }, signal?: AbortSignal): Promise<{ items: TpcoworkHubSkill[]; cursor?: string }>
  detail(request: { id: string; preview?: boolean }, signal?: AbortSignal): Promise<{ skill: TpcoworkHubSkill; fingerprint: string; files: TpcoworkHubFile[]; content?: string }>
  /** Authentication and file download stay on Host; delegates to toolboxInstaller.install. */
  install(request: InstallRequest & { source: { kind: 'tpcoworkhub'; skillId: string; versionId?: string; fingerprint?: string } }, signal?: AbortSignal): Promise<InstallResult>
  /** T5 must require an explicit user action; source resources come from the DSH skill inventory. */
  publish(request: { requestId: string; sourceSkillId: string; slug: string; displayName: string; version: string }, signal?: AbortSignal): Promise<{ skillId: string; versionId: string; fingerprint: string; fileCount: number }>
  /** Owner-only decision for a pending local/unverified skill authentication consent prompt. */
  resolveSkillAuthConsent(request: { id: string; decision: SkillAuthConsentDecision }): Promise<{ resolved: boolean }>
}
