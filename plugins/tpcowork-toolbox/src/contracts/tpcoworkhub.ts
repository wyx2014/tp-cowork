import type { InstallRequest, InstallResult } from './installer.ts'
import type { GatewayModelConnection } from '../../../tpcowork-core/src/gateway-contract.ts'
export interface TpcoworkHubSkill {
  id: string; name: string; description: string; versionId: string; version: string
  displayName?: string; ownerHandle?: string; skillName?: string
  tags?: string[]; visibility?: string; approvalStatus?: string
  downloads?: number
}
export interface TpcoworkHubFile { path: string; size: number; sha256: string; contentType: string }
export interface TpcoworkHubUser { id: string; username: string; name?: string }
export type TpcoworkHubBrowserAuthMode = 'protocol' | 'loopback'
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
export type ClientUpdatePhase = 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error'
export interface ClientReleaseInfo {
  id: string
  version: string
  platform: 'windows' | 'linux' | 'macos'
  arch: string
  fileName: string
  fileSize: number
  sha256: string
  releaseNotes: string
  publishedAt: string | number | null
  isGray: boolean
}
export interface ClientUpdateState {
  phase: ClientUpdatePhase
  currentVersion: string
  platform: 'windows' | 'linux' | 'macos' | 'unknown'
  arch: string
  release: ClientReleaseInfo | null
  percent: number
  downloadedBytes: number
  totalBytes: number
  error: string | null
  dismissedVersion: string | null
  checkedAt: number | null
  upToDateNotice: boolean
  forceUpdate: boolean
  versionsBehind: number
  pendingForceOnNextOpen?: boolean
  forceWarningAcknowledged?: boolean
}
export interface PreparedClientUpdate {
  version: string
  fileName: string
  installerPath: string
  sha256: string
  platform: 'windows' | 'linux' | 'macos'
}
export interface TpcoworkHubApi {
  account(): Promise<{ configured: boolean; writable: boolean; state?: 'unconfigured' | 'signed_out' | 'signed_in' | 'expired'; user?: TpcoworkHubUser }>
  /** Select whether desktop browser login uses unified SSO portal handoff (`protocol`) or Hub password authorization (`loopback`). */
  selectLoginAuthMode(request: { mode: TpcoworkHubBrowserAuthMode }): Promise<{ mode: TpcoworkHubBrowserAuthMode }>
  /** Read-only connection metadata for the current gateway grant. */
  modelConnection(): Promise<GatewayModelConnection | null>
  /** Explicit reveal to an owner using an ephemeral P-256 public key. */
  revealModelKey(request: { grantId: string; publicKey: string }): Promise<{ publicKey: string; iv: string; ciphertext: string }>
  /** System-browser authorization page and callback timeout; contains no credentials. */
  browserAuth(): Promise<{ loginUrl: string; timeoutMs: number; mode: TpcoworkHubBrowserAuthMode }>
  /** Validate the website token with TpcoworkHub before saving the shared Host session. */
  acceptBrowserSession(request: { token: string }, signal?: AbortSignal): Promise<{ configured: boolean }>
  /** Exchange a one-time desktop handoff code for a Hub access token and save the shared Host session. */
  acceptHandoffCode(request: { code: string }, signal?: AbortSignal): Promise<{ configured: boolean }>
  /** Host resolves the DSH credential reference. Encoding follows the deployed login protocol. */
  login(request: { username: string; passwordRef: string }, signal?: AbortSignal): Promise<{ configured: boolean }>
  logout(): Promise<void>
  submitFeedback(request: TpcoworkHubFeedback, signal?: AbortSignal): Promise<string>
  attachFeedbackIssue(request: TpcoworkHubIssueAttachments & { id: string }, signal?: AbortSignal): Promise<string>
  listFeedbackIssues(request: { page: number }, signal?: AbortSignal): Promise<TpcoworkHubIssuePage>
  list(request: { query?: string; cursor?: string }, signal?: AbortSignal): Promise<{ items: TpcoworkHubSkill[]; cursor?: string }>
  /** Fetch top popular approved public skills ranked by download count, with 404/405 fallback to catalog sorting. */
  popular(request?: { limit?: number; forceRefresh?: boolean }, signal?: AbortSignal): Promise<{ items: TpcoworkHubSkill[]; updatedAt?: number }>
  detail(request: { id: string; preview?: boolean }, signal?: AbortSignal): Promise<{ skill: TpcoworkHubSkill; fingerprint: string; files: TpcoworkHubFile[]; content?: string }>
  /** Authentication and file download stay on Host; delegates to toolboxInstaller.install. */
  install(request: InstallRequest & { source: { kind: 'tpcoworkhub'; skillId: string; versionId?: string; fingerprint?: string } }, signal?: AbortSignal): Promise<InstallResult>
  /** T5 must require an explicit user action; source resources come from the DSH skill inventory. */
  publish(request: { requestId: string; sourceSkillId: string; slug: string; displayName: string; version: string }, signal?: AbortSignal): Promise<{ skillId: string; versionId: string; fingerprint: string; fileCount: number }>
  /** Read the current client update snapshot without triggering a network request. */
  updateState(): Promise<ClientUpdateState>
  /** Check SkillHub for a newer desktop release (`manual: true` surfaces up-to-date/error notices). */
  checkForUpdates(request: { manual?: boolean }, signal?: AbortSignal): Promise<ClientUpdateState>
  /** Begin or resume downloading the available release in the background with Range + SHA-256 verification. */
  startUpdateDownload(): Promise<ClientUpdateState>
  /** Abort an active download, optionally removing the `.part` file. */
  cancelUpdateDownload(request: { discard?: boolean }): Promise<ClientUpdateState>
  /** Defer update prompts for `version` during the current session. */
  dismissUpdate(request: { version: string }): Promise<ClientUpdateState>
  /** Record that the user has visibly seen the upcoming-auto-update warning card. */
  acknowledgeForceUpdateWarning(request?: { currentVersion?: string }): Promise<ClientUpdateState>
  /** Owner-only metadata lookup consumed by the native main-process updater bridge before installation. */
  preparedUpdate(request: { version: string }): Promise<PreparedClientUpdate>
}
