/** TpcoworkHub is a remote content source, never an execution or installation registry. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '../../../../tpcowork-core/src/gateway-contract.ts'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { randomUUID, webcrypto } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { homedir, release } from 'node:os'
import { join } from 'node:path'
import { z as zod } from 'zod'
import {
  collectDiagnosticsBundle,
  MAX_DIAGNOSTIC_BUNDLE_BYTES,
} from '../../../../tpcowork-diagnostics/src/archive.ts'
import type { CollectBundleOptions, CollectedDiagnosticsBundle, TpcoworkDiagnosticsService } from '../../../../tpcowork-diagnostics/src/contract.ts'
import { emitDiagnosticLog } from '../../../../tpcowork-diagnostics/src/logger.ts'
import { maskSecrets, truncateText } from '../../../../tpcowork-diagnostics/src/mask-secrets.ts'
import type {} from '../../host.ts'
import type { InstallSource, TpcoworkHubApi, TpcoworkHubFile, TpcoworkHubLoginChannel, TpcoworkHubSkill } from '../../contracts/index.ts'
import type { ResolvedSourcePackage, SkillInstaller } from '../installer/index.ts'
import { parseSkill, safeResource, sha256, type SkillFile } from '../installer/files.ts'
import { extractZipEntries } from '../installer/archive.ts'
import { SkillError } from '../installer/errors.ts'
import { parse, TpcoworkHubError } from './errors.ts'
import { allowedHubUrl, hubApiUrl } from './hub-url.ts'
import { buildClientHeaders, buildHeartbeatPayload, buildOfflinePayload, deviceIdFilePath, loadOrCreateDeviceId, normalizeArch, normalizePlatform, resolveAppVersion, type ClientMetadata } from './client-metadata.ts'
import { HEARTBEAT_PATH, HEARTBEAT_TIMEOUT_MS, OFFLINE_PATH, OFFLINE_TIMEOUT_MS, PresenceController } from './presence.ts'
import { decode, detail, fileContentSchema, loginResultSchema, page, remoteCount, websiteUserSchema } from './protocol.ts'
import { browserSessionSchema, detailSchema, feedbackIssueAttachments, feedbackIssuePage, feedbackIssueQuery, feedbackReceiptSchema, feedbackSchema, hostContribution, hubInstallSchema, listSchema, loginChannelSchema, loginSchema, modelKeyRevealSchema, publishResultSchema, publishSchema, resolveSkillAuthConsentSchema, userSchema } from './remote.ts'
import { uploadFiles } from './upload.ts'
import { apiBase, HUB_API, RelayAuthError, RelayForwardError, startRelay, type RelayHandle, type RelayLease } from './relay.ts'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import { bundledPythonPath } from '../../runtime-paths.ts'
import { dialCisco, type CiscoContact, type CiscoEndpoints } from '../skills/cisco-call.ts'
import { loadGatewayMcps, parseSkillHubMcpCatalog, type GatewayMcpConnection } from '../mcp/gateway.ts'
import type {} from '../mcp/index.ts'
import {
  matchAllowedTarget,
  parseSkillAuthManifest,
  SkillAuthPolicyStore,
  type SkillAuthTargetRule,
} from './skill-auth-policy.ts'
import {
  registerActiveSkillsProjection,
  resolveSessionTrust,
  type AuthGrantStatus,
  type SkillVersionVerifyRequest,
  type SkillVersionVerifyResult,
} from './active-skills.ts'
import {
  executeAuthenticatedRequest,
  inspectAuthRequest,
  type AuthInjectRequestMode,
  type AuthPlaceholders,
  type ExecutedAuthResponse,
} from './auth-injector.ts'
import { SkillAuthConsentQueue } from './skill-auth-consent.ts'
import type { SkillAuthConsentFrame } from '../../contracts/tpcoworkhub.ts'

export const name = 'toolbox-tpcoworkhub'
export const inject = ['credentials', 'skills', 'profileContext', 'typert', 'toolboxInstaller']
export interface Config {
  /** A Hub address for this profile only; empty uses the build's Hub ({@link HUB_ENDPOINT}). */
  endpointOverride: string; outsourceEndpointOverride: string; passwordEncoding: 'legacy' | 'sha256'; requestTimeoutMs: number; pageSize: number; maxCatalogItems: number; maxResponseBytes: number; browserAuthTimeoutMs: number
  /** Internal APIs skills may call with the user's login through the relay: name → base URL. `hub` is always the Hub. */
  apis: Record<string, string>
}
declare const __TPCOWORK_HUB_ENV__: string | undefined
declare const __TPCOWORK_HUB_ENDPOINT__: string | undefined
declare const __TPCOWORK_HUB_OUTSOURCE_ENDPOINT__: string | undefined
/** The local Hub that unbuilt source and tests use; `hub-environments.json` `local` lists the same address. */
export const LOCAL_HUB_ENDPOINT = 'http://localhost:8080'
/** Environment label baked in at build time (`local`, `test`, `production`). */
export const HUB_ENV: string = typeof __TPCOWORK_HUB_ENV__ === 'string' && __TPCOWORK_HUB_ENV__ ? __TPCOWORK_HUB_ENV__ : 'local'
/**
 * This build's TP Cowork Hub, baked in by the toolbox build from `hub-environments.json` and `TPCOWORK_HUB_ENV`.
 * Profiles keep no Hub address of their own, so installing a production build over a test one switches Hubs.
 */
export const HUB_ENDPOINT: string = typeof __TPCOWORK_HUB_ENDPOINT__ === 'string' ? __TPCOWORK_HUB_ENDPOINT__ : LOCAL_HUB_ENDPOINT
export const HUB_OUTSOURCE_ENDPOINT: string = typeof __TPCOWORK_HUB_OUTSOURCE_ENDPOINT__ === 'string' ? __TPCOWORK_HUB_OUTSOURCE_ENDPOINT__ : HUB_ENDPOINT
export const Config = z.object({
  // Profiles from builds before 2026-11-11 carry `endpoint` written by the release patch; it is ignored, not migrated.
  endpointOverride: z.string().default('').description('Hub address for this profile only; leave empty to use the Hub this build was made for.'),
  outsourceEndpointOverride: z.string().default('').description('Outsource Hub address for this profile only; leave empty to use the build default.'),
  passwordEncoding: z.union(['legacy', 'sha256']).default('legacy'),
  requestTimeoutMs: z.number().min(1).default(30000), pageSize: z.number().min(1).max(100).default(30),
  maxCatalogItems: z.number().min(1).default(10000), maxResponseBytes: z.number().min(1).default(96 * 1024 * 1024),
  browserAuthTimeoutMs: z.number().min(1000).max(900000).default(300000),
  apis: z.dict(z.string()).default({}).description('Internal APIs skills may call with the signed-in user\'s login: name → base URL.'),
})
export const sessionKey = credentialKey(name, 'session')
/** How long a Hub-confirmed login is trusted before account reads ask the Hub again. */
const VERIFY_INTERVAL_MS = 5 * 60_000
/** Account reads never wait longer than this for the Hub; a slow or unreachable Hub keeps the stored login. */
const VERIFY_TIMEOUT_MS = 5_000
/** Short bounded backoff delays for background re-verification when startup/wake verification hits a transient network error. */
const VERIFY_RETRY_DELAYS_MS = [3_000, 6_000, 15_000, 30_000] as const
const MODEL_REFRESH_MS = 5 * 60_000
const SKILL_AUTH_VERIFY_TTL_MS = 5 * 60_000
const BACKGROUND_LEASE_TTL_MS = 30 * 60_000
const FALLBACK_CHECK_MS = 30_000
const FEEDBACK_COLLECT_TIMEOUT_MS = 15_000
const FEEDBACK_UPLOAD_TIMEOUT_MS = 45_000
const MAX_FEEDBACK_LOG_ERROR_CHARS = 500
const FILE_DOWNLOAD_CONCURRENCY = 6
const DEFAULT_DOWNLOAD_RETRY_DELAYS_MS = [300, 1000] as const
const retryableErrors = new WeakSet<TpcoworkHubError>()
const httpStatusByError = new WeakMap<TpcoworkHubError, number>()
function markRetryable(error: TpcoworkHubError): TpcoworkHubError {
  retryableErrors.add(error)
  return error
}
function withHttpStatus(error: TpcoworkHubError, status: number): TpcoworkHubError {
  httpStatusByError.set(error, status)
  return error
}
function httpStatusOf(error: unknown): number | undefined {
  return error instanceof TpcoworkHubError ? httpStatusByError.get(error) : undefined
}
const feedbackUploadReceiptSchema = zod.union([
  feedbackReceiptSchema,
  zod.object({ id: feedbackReceiptSchema }).passthrough().transform(value => value.id),
])
function decodeDataUrlImage(dataUrl: string, index: number): { blob: Blob; filename: string } {
  const match = /^data:(image\/(png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/u.exec(dataUrl)
  if (!match) throw new TpcoworkHubError('invalid-request', { field: 'images' })
  const mime = match[1]!
  const ext = match[2] === 'jpeg' ? 'jpg' : match[2]!
  const bytes = Buffer.from(match[3]!.replace(/\s+/g, ''), 'base64')
  return {
    blob: new Blob([bytes], { type: mime }),
    filename: `screenshot-${index + 1}.${ext}`,
  }
}
function classifyHubRoute(
  route: string,
  hasDownloadOp: boolean,
  body?: RequestInit['body'],
): { module: string; tag: string } {
  if (hasDownloadOp) return { module: 'skillhub', tag: 'hub-download' }
  if (route === '/tpcoworkapi/users/login') return { module: 'auth', tag: 'auth' }
  if (route === '/tpcoworkapi/convex/query' && typeof body === 'string' && body.includes('"users:me"')) {
    return { module: 'auth', tag: 'auth' }
  }
  if (route.startsWith('/tpcoworkapi/feedback/')) return { module: 'feedback', tag: 'feedback' }
  if (route === '/tpcoworkapi/client-config' || route.startsWith('/tpcoworkapi/model-fallback/')) {
    return { module: 'model-config', tag: 'model-config' }
  }
  if (route.startsWith('/tpcoworkapi/skill-auth/')) return { module: 'skill-auth', tag: 'skill-auth' }
  if (route.startsWith('/tpcoworkapi/client/')) return { module: 'skillhub', tag: 'presence' }
  if (route.includes('/mcp/')) return { module: 'mcp', tag: 'mcp' }
  return { module: 'skillhub', tag: 'skillhub' }
}
function safeOrigin(raw: string): string {
  try { return new URL(raw).origin } catch { return 'unconfigured' }
}
function safeRoute(path: string): string {
  return path.split('?')[0] ?? path
}
function sanitizeErrorCause(error: unknown): string {
  if (error instanceof TpcoworkHubError) return error.details?.field ? `${error.code}(${error.details.field})` : error.code
  if (error instanceof SkillError) return error.code
  if (error instanceof Error) {
    const osCode = 'code' in error && typeof error.code === 'string' ? error.code : undefined
    const cleanMsg = error.message
      .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[REDACTED]')
      .replace(/https?:\/\/([^/\s?#]+)(\/[^\s?#]*)?\?[^\s)]+/gi, '$1$2?[REDACTED]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160)
    return osCode ? `${error.name}(${osCode}):${cleanMsg}` : `${error.name}:${cleanMsg}`
  }
  return typeof error
}
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted()
    return Promise.resolve()
  }
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) { rejectPromise(signal.reason ?? new DOMException('Aborted', 'AbortError')); return }
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T, active: AbortSignal) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const poolController = new AbortController()
  const active = AbortSignal.any([signal, poolController.signal])
  let cursor = 0
  let firstError: unknown
  let hasError = false
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (!hasError && !active.aborted) {
      const index = cursor++
      if (index >= items.length) return
      try {
        results[index] = await worker(items[index]!, active)
      } catch (error) {
        if (!hasError) {
          hasError = true
          firstError = error
          poolController.abort()
        }
        return
      }
    }
  })
  await Promise.all(workers)
  if (hasError) throw firstError
  signal.throwIfAborted()
  return results
}
type Session = { endpoint: string; token?: string; expiresAt?: number; expired?: boolean; user?: import('../../contracts/tpcoworkhub.ts').TpcoworkHubUser }
type PublishResult = Awaited<ReturnType<TpcoworkHubApi['publish']>>
function session(record: CredentialRecord | undefined): Session | undefined {
  if (record?.kind !== 'grant' || !record.payload || typeof record.payload !== 'object') return
  const raw = record.payload as Partial<Session>
  if (typeof raw.endpoint !== 'string' || (raw.token !== undefined && typeof raw.token !== 'string')) return
  const user = userSchema.safeParse(raw.user)
  return { endpoint: raw.endpoint, ...(raw.token ? { token: raw.token } : {}),
    ...(typeof raw.expiresAt === 'number' && Number.isSafeInteger(raw.expiresAt) ? { expiresAt: raw.expiresAt } : {}),
    ...(raw.expired === true ? { expired: true } : {}), ...(user.success ? { user: user.data } : {}) }
}
export interface SkillAuthExecuteInput {
  url: string
  method: string
  headers?: Readonly<Record<string, string | string[] | undefined>> | Headers | undefined
  body?: Uint8Array | Buffer | string | undefined
  contentType?: string | undefined
  placeholders: AuthPlaceholders
  mode: AuthInjectRequestMode
  timeoutMs?: number | undefined
  maxResponseBytes?: number | undefined
  signal?: AbortSignal | undefined
  sessionId?: string | undefined
  agent?: Agent | undefined
  relayLeaseKey?: string | undefined
  source: 'relay-forward' | 'tp_auth_fetch'
}

export class ToolboxTpcoworkHub extends TypertRemoteService implements TpcoworkHubApi {
  private revision = 0
  private readonly lifetime = new AbortController()
  private authLifetime = new AbortController()
  private authTail: Promise<unknown> = Promise.resolve()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly publications = new Map<string, { key: string; promise: Promise<PublishResult> }>()
  private readonly pages = new Map<string, { query: string; items: TpcoworkHubSkill[]; expires: number }>()
  private readonly rejected = new Set<string>()
  private readonly expiring = new Map<string, Promise<void>>()
  private expiringCredentials = false
  /** Tokens the Hub accepted recently (hash → check time), and checks in flight, so account reads stay cheap. */
  private readonly verified = new Map<string, number>()
  private readonly verifying = new Map<string, Promise<void>>()
  private verifyRetryTimer: ReturnType<typeof setTimeout> | undefined
  private verifyRetryKey: string | undefined
  private verifyRetryAttempt = 0
  private loginChannel: TpcoworkHubLoginChannel = 'internal'
  private activeSessionEndpoint: string | undefined
  private gatewayMcps: readonly GatewayMcpConnection[] = []
  private gatewayLoading = false
  private mcpSource: 'skillhub' | 'new-api' | null = null
  private lastMcpManaged: boolean | undefined = undefined
  private lastMcpRevision: string | undefined = undefined
  private lastFallbackRevision: string | null = null
  private lastLoggedIn = false
  private resetGatewaySession: (() => void) | undefined
  private triggerGatewayRefresh: (() => void) | undefined
  private readonly clientMetadata: ClientMetadata
  private readonly presence: PresenceController
  private presenceSyncSeq = 0
  private readonly pendingConflicts = new Map<string, string>()
  private readonly skillAuthPolicy = new SkillAuthPolicyStore()
  private readonly skillAuthConsent: SkillAuthConsentQueue
  private readonly verifiedSkillVersions = new Map<string, { result: SkillVersionVerifyResult; verifiedAt: number }>()
  private readonly executionLeases = new WeakMap<ToolExecutionToken, RelayLease>()
  private activeRelay: RelayHandle | undefined
  private skillAuthSyncInFlight: Promise<void> | undefined
  protected retryDelays: readonly number[] = DEFAULT_DOWNLOAD_RETRY_DELAYS_MS
  protected verifyRetryDelays: readonly number[] = VERIFY_RETRY_DELAYS_MS
  constructor(ctx: Context, readonly config: Config, readonly installer: SkillInstaller) {
    super(ctx, 'toolboxTpcoworkHub')
    this.skillAuthConsent = new SkillAuthConsentQueue({
      profileDir: ctx.profileContext.dir,
      log: (level, event, msg, data) => {
        emitDiagnosticLog(this.ctx, {
          level,
          module: 'skill-auth',
          event,
          msg,
          ...(data !== undefined ? { data } : {}),
        })
      },
    })
    const appVersion = resolveAppVersion()
    this.clientMetadata = {
      deviceId: loadOrCreateDeviceId(deviceIdFilePath(ctx.get('profileContext')), {
        warn: message => { ctx.logger.warn(message) },
      }),
      ...(appVersion !== undefined ? { appVersion } : {}),
      platform: normalizePlatform(),
      arch: normalizeArch(),
    }
    this.presence = new PresenceController({
      sendHeartbeat: (activeSession, signal) => this.request(
        HEARTBEAT_PATH,
        { method: 'POST', body: JSON.stringify(buildHeartbeatPayload(this.clientMetadata)) },
        AbortSignal.any([this.lifetime.signal, this.authLifetime.signal, signal]),
        activeSession.token,
        true,
        activeSession.endpoint,
        { timeoutMs: Math.min(this.config.requestTimeoutMs, HEARTBEAT_TIMEOUT_MS), expireOn401: true },
      ),
      sendOffline: async (activeSession, signal) => {
        await this.request(
          OFFLINE_PATH,
          { method: 'POST', body: JSON.stringify(buildOfflinePayload(this.clientMetadata)) },
          AbortSignal.any([this.lifetime.signal, signal]),
          activeSession.token,
          true,
          activeSession.endpoint,
          { timeoutMs: Math.min(this.config.requestTimeoutMs, OFFLINE_TIMEOUT_MS), expireOn401: false },
        )
      },
      isAuthExpiredError: error => error instanceof TpcoworkHubError && error.code === 'tpcoworkhub/session-expired',
      log: (level, message) => {
        if (level === 'warn') ctx.logger.warn(message)
        else ctx.logger.debug(message)
      },
    })
    ctx.on('credentials/record-updated', key => {
      if (key !== sessionKey) return
      this.stopVerifyRetry()
      this.resetMcpState()
      this.setGatewayMcps([])
      this.clearSkillAuthState()
      this.authLifetime.abort(this.expiringCredentials ? 'session-expired' : undefined)
      this.authLifetime = new AbortController(); this.pages.clear(); this.changed()
      void this.syncPresence()
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.activeRelay?.revokeAgentLeases(agent.id)
      this.skillAuthConsent.clearSession(agent.id)
    })
    ctx.inject(['sessionProjections'], scope => {
      scope.effect(() => registerActiveSkillsProjection(scope), 'toolbox-tpcoworkhub: active skills projection')
    })
    ctx.effect(() => installer.registerSource('tpcoworkhub', async (source, signal, opId) => {
      try { return await this.run(signal, active => this.download(source, active, opId)) }
      catch (error) {
        // T2 preserves SkillError codes in InstallResult; log before mapping so diagnostics always retain Hub failure context.
        if (error instanceof TpcoworkHubError) {
          if (!signal.aborted) {
            this.ctx.logger.warn(`[hub-download] source-failed op=${opId ?? '-'} errCode=${error.code}${error.details?.field ? ` field=${error.details.field}` : ''}`)
          }
          throw new SkillError(`skills/${error.code.replace('/', '-')}`)
        }
        throw error
      }
    }))
    ctx.effect(() => {
      const onBeforeExit = () => { void this.presence.goOffline() }
      process.on('beforeExit', onBeforeExit)
      void this.syncPresence()
      return async () => {
        process.off('beforeExit', onBeforeExit)
        this.stopVerifyRetry()
        await this.presence.dispose()
        this.clearSkillAuthState()
        this.skillAuthConsent.dispose()
        this.lifetime.abort()
        await Promise.allSettled([...this.pending])
        this.pages.clear()
      }
    })
    ctx.inject(['tpcoworkDiagnostics' as never], scope => {
      const diag = scope.get('tpcoworkDiagnostics' as never) as Partial<TpcoworkDiagnosticsService> | undefined
      if (typeof diag?.registerEnvironmentContributor !== 'function') return
      scope.effect(
        () => diag.registerEnvironmentContributor!('tpcoworkHub', () => this.diagnosticSnapshot()),
        'toolbox-tpcoworkhub: diagnostics environment contributor',
      )
    })
    ctx.inject(['toolboxMcpRuntime'], scope => {
      scope.toolboxMcpRuntime.setGatewayMcps?.(this.gatewayMcps)
      scope.toolboxMcpRuntime.setGatewayLoading?.(this.gatewayLoading)
      scope.toolboxMcpRuntime.setHubTokenResolver?.(async () => {
        try { return await this.token() } catch { return undefined }
      })
      scope.effect(() => () => {
        scope.toolboxMcpRuntime.setHubTokenResolver?.(undefined)
        scope.toolboxMcpRuntime.setGatewayMcps?.([])
        scope.toolboxMcpRuntime.setGatewayLoading?.(false)
      })
    })
    // The Hub session stays owned by this module; the personal gateway key is used only in Host services.
    ctx.inject(['tpcoworkGateway'], scope => {
      let revision = 0
      let inFlight: { controller: AbortController; promise: Promise<void> } | undefined
      let checkController: AbortController | undefined
      let configuredSessionId: string | undefined
      let nextFullRefresh = 0
      let fallbackRevision: string | null = null
      this.resetGatewaySession = () => { configuredSessionId = undefined; fallbackRevision = null; this.resetMcpState() }
      const refresh = (): Promise<void> => {
        const current = ++revision
        checkController?.abort()
        checkController = undefined
        inFlight?.controller.abort()
        const loading = new AbortController()
        nextFullRefresh = Date.now() + MODEL_REFRESH_MS
        if (!configuredSessionId) {
          fallbackRevision = null
          scope.tpcoworkGateway.clear('loading')
          this.setGatewayLoading(true)
        }
        const finishGatewayLoading = () => {
          if (current === revision) this.setGatewayLoading(false)
        }
        const promise = this.run(AbortSignal.any([loading.signal, AbortSignal.timeout(15_000)]), async active => {
          const allowed = this.allowedEndpoints()
          const record = await this.stored()
          active.throwIfAborted()
          if (current !== revision) return
          if (!record || !allowed.has(record.endpoint) || !record.token || record.expired || !record.user) {
            configuredSessionId = undefined
            fallbackRevision = null
            this.lastFallbackRevision = null
            this.lastLoggedIn = false
            this.resetMcpState()
            this.setGatewayMcps([])
            this.clearSkillAuthState()
            finishGatewayLoading()
            scope.tpcoworkGateway.clear(record?.expired ? 'expired' : 'signed_out')
            return
          }
          this.lastLoggedIn = true
          const sessionId = `${record.endpoint}\0${record.user.id}\0${record.token}`
          const previouslyConfigured = configuredSessionId === sessionId
          if (!previouslyConfigured) {
            configuredSessionId = undefined
            fallbackRevision = null
            this.lastFallbackRevision = null
            scope.tpcoworkGateway.clear('loading')
            this.resetMcpState()
            this.setGatewayMcps([])
            this.clearSkillAuthState()
            this.setGatewayLoading(true)
          }
          const liveToken = await this.token()
          const config = await this.request('/tpcoworkapi/client-config', { method: 'GET' }, active, liveToken, false, record.endpoint)
          active.throwIfAborted()
          if (current !== revision) return
          if (!config || typeof config !== 'object' || (config as { userId?: unknown }).userId !== record.user.id) {
            configuredSessionId = undefined
            throw new TpcoworkHubError('protocol')
          }
          const fallback = (config as { fallbackRevision?: unknown }).fallbackRevision
          if (fallback !== undefined && (typeof fallback !== 'string' || !fallback)) {
            configuredSessionId = undefined
            throw new TpcoworkHubError('protocol')
          }
          const mcpHints = this.parseClientConfigMcpHints(config)
          this.applyClientConfigSkillAuth(config, this.sessionTagFor(record))
          await scope.tpcoworkGateway.configure(config)
          active.throwIfAborted()
          if (current !== revision) return
          configuredSessionId = sessionId
          const nextFallbackRevision = typeof fallback === 'string' ? fallback : null
          if (nextFallbackRevision !== fallbackRevision) {
            emitDiagnosticLog(scope, {
              level: 'info',
              module: 'model-config',
              event: 'model_config.fallback.applied',
              msg: `Model fallback revision updated (${fallbackRevision ?? 'none'} -> ${nextFallbackRevision ?? 'none'})`,
              data: { previousRevision: fallbackRevision, nextRevision: nextFallbackRevision },
            })
          }
          fallbackRevision = nextFallbackRevision
          this.lastFallbackRevision = nextFallbackRevision
          if (mcpHints.mcpManaged !== undefined) this.lastMcpManaged = mcpHints.mcpManaged
          if (mcpHints.mcpRevision !== undefined) this.lastMcpRevision = mcpHints.mcpRevision
          try {
            await this.syncGatewayMcps({
              endpoint: record.endpoint,
              token: liveToken,
              fallbackRevision,
              wasConfigured: previouslyConfigured,
              signal: active,
              isCurrent: () => current === revision,
              gateway: scope.tpcoworkGateway,
            })
          } finally {
            finishGatewayLoading()
          }
        }).catch(error => {
          if (current !== revision) return
          const authLost = error instanceof TpcoworkHubError && ['tpcoworkhub/session-expired', 'tpcoworkhub/login-required', 'tpcoworkhub/not-configured', 'tpcoworkhub/protocol'].includes(error.code)
          const errCode = error instanceof TpcoworkHubError ? error.code : undefined
          const httpStatus = httpStatusOf(error)
          if (configuredSessionId && !authLost && scope.tpcoworkGateway.status !== 'signed_out' && scope.tpcoworkGateway.status !== 'expired') {
            nextFullRefresh = Date.now() + FALLBACK_CHECK_MS
            finishGatewayLoading()
            emitDiagnosticLog(scope, {
              level: 'warn',
              module: 'model-config',
              event: 'model_config.refresh.failed_kept_active',
              msg: `Personal model configuration refresh failed; keeping active configuration (${errCode ?? sanitizeErrorCause(error)}).`,
              data: {
                ...(errCode !== undefined ? { errCode } : {}),
                ...(httpStatus !== undefined ? { httpStatus } : {}),
                reason: sanitizeErrorCause(error),
              },
              error,
            })
            return
          }
          configuredSessionId = undefined
          fallbackRevision = null
          this.lastFallbackRevision = null
          const expired = error instanceof TpcoworkHubError && error.code === 'tpcoworkhub/session-expired'
          if (expired) this.lastLoggedIn = false
          this.resetMcpState()
          this.setGatewayMcps([])
          if (authLost || expired) this.clearSkillAuthState()
          finishGatewayLoading()
          scope.tpcoworkGateway.clear(expired ? 'expired' : 'unavailable')
          emitDiagnosticLog(scope, {
            level: 'warn',
            module: 'model-config',
            event: 'model_config.refresh.unavailable',
            msg: `Personal model configuration is unavailable; sign in or check the Hub configuration (${errCode ?? sanitizeErrorCause(error)}).`,
            data: {
              ...(errCode !== undefined ? { errCode } : {}),
              ...(httpStatus !== undefined ? { httpStatus } : {}),
              expired,
              reason: sanitizeErrorCause(error),
            },
            error,
          })
        }).finally(() => {
          if (inFlight?.controller === loading) inFlight = undefined
          finishGatewayLoading()
        })
        inFlight = { controller: loading, promise }
        return promise
      }
      this.triggerGatewayRefresh = () => {
        if (!inFlight) void refresh()
      }
      const ensureReady = async (signal?: AbortSignal): Promise<void> => {
        let pending = inFlight?.promise
        if (!pending && !configuredSessionId) {
          const record = await this.stored().catch(() => undefined)
          if (record?.token && record.user && !record.expired && this.allowedEndpoints().has(record.endpoint)) {
            pending = refresh()
          }
        }
        if (!pending) return
        if (!signal) { await pending; return }
        await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            if (signal.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return }
            signal.addEventListener('abort', () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')), { once: true })
          }),
        ])
      }
      const checkFallback = () => {
        if (inFlight || checkController) return
        if (Date.now() >= nextFullRefresh) { void refresh(); return }
        const checking = checkController = new AbortController()
        void this.run(AbortSignal.any([checking.signal, AbortSignal.timeout(VERIFY_TIMEOUT_MS)]), async active => {
          const record = await this.stored()
          if (!record?.token || !record.user || record.expired || !this.allowedEndpoints().has(record.endpoint)) return
          const result = await this.request('/tpcoworkapi/model-fallback/status', { method: 'GET' }, active, record.token, false, record.endpoint)
          active.throwIfAborted()
          const marker = (result as { revision?: unknown } | null)?.revision
          const mcpHints = this.parseClientConfigMcpHints(result)
          const mcpHintChanged = (mcpHints.mcpManaged !== undefined && mcpHints.mcpManaged !== this.lastMcpManaged)
            || (mcpHints.mcpRevision !== undefined && mcpHints.mcpRevision !== this.lastMcpRevision)
          if ((((marker === null || typeof marker === 'string') && marker !== fallbackRevision) || mcpHintChanged) && checkController === checking) {
            emitDiagnosticLog(scope, {
              level: 'info',
              module: 'model-config',
              event: 'model_config.fallback.revision_changed',
              msg: `Model fallback/MCP status changed (fallback ${fallbackRevision ?? 'none'} -> ${String(marker ?? 'none')}); triggering refresh`,
              data: {
                previousRevision: fallbackRevision,
                nextRevision: marker,
                ...(mcpHintChanged ? { mcpHintChanged: true } : {}),
              },
            })
            checkController = undefined
            void refresh()
          }
        }).catch(error => {
          if (checking.signal.aborted || this.lifetime.signal.aborted) return
          const errCode = error instanceof TpcoworkHubError ? error.code : undefined
          const httpStatus = httpStatusOf(error)
          emitDiagnosticLog(scope, {
            level: 'warn',
            module: 'model-config',
            event: 'model_config.fallback_poll.failed',
            msg: `Model fallback status poll failed (${errCode ?? sanitizeErrorCause(error)})`,
            data: {
              ...(errCode !== undefined ? { errCode } : {}),
              ...(httpStatus !== undefined ? { httpStatus } : {}),
              reason: sanitizeErrorCause(error),
            },
            error,
          })
        }).finally(() => { if (checkController === checking) checkController = undefined })
      }
      scope.on('credentials/record-updated', key => { if (key === sessionKey) void refresh() })
      scope.effect(() => {
        scope.tpcoworkGateway.setLoader?.(ensureReady)
        void refresh()
        const timer = setInterval(checkFallback, FALLBACK_CHECK_MS)
        return () => {
          revision++
          if (this.resetGatewaySession) this.resetGatewaySession = undefined
          if (this.triggerGatewayRefresh) this.triggerGatewayRefresh = undefined
          scope.tpcoworkGateway.setLoader?.(undefined)
          inFlight?.controller.abort()
          inFlight = undefined
          checkController?.abort()
          checkController = undefined
          clearInterval(timer)
          this.resetMcpState()
          this.setGatewayMcps([])
          this.setGatewayLoading(false)
          scope.tpcoworkGateway.clear()
        }
      })
    })
    // Skills call internal APIs as the signed-in user through a loopback relay; see relay.ts and docs/toolbox/skill-api-auth.md.
    ctx.inject(['shellEnv'], scope => {
      scope.on('tools/execute', async (exec, next) => {
        if ((exec.name !== 'bash' && exec.name !== 'pwsh') || !this.activeRelay) return next()
        const lease = this.activeRelay.mintLease({
          ...(exec.agent?.session.header.id ? { sessionId: String(exec.agent.session.header.id) } : {}),
          ...(exec.agent?.id ? { agentId: String(exec.agent.id) } : {}),
          callId: String(exec.callId),
        })
        this.executionLeases.set(exec.token, lease)
        let keepForBackground = (exec.arguments as { run_in_background?: unknown } | undefined)?.run_in_background === true
        try {
          const result = await next()
          if (!keepForBackground && !result.isError) {
            const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
            if (/^started background job\b/u.test(text) || text.includes('background job ')) {
              keepForBackground = true
            }
          }
          return result
        } finally {
          this.executionLeases.delete(exec.token)
          if (keepForBackground) {
            this.activeRelay?.extendLease(lease.key, BACKGROUND_LEASE_TTL_MS)
          } else {
            this.activeRelay?.revokeLease(lease.key)
          }
        }
      })
      scope.effect(() => {
        let closed = false
        let stop: (() => Promise<void>) | undefined
        let unregister: (() => void) | undefined
        void startRelay({
          apis: () => this.relayApis(),
          token: async () => {
            try { return await this.token() }
            catch (error) {
              const code = error instanceof TpcoworkHubError ? error.code : ''
              throw new RelayAuthError(code === 'tpcoworkhub/session-expired' ? 'login-expired' : code === 'tpcoworkhub/not-configured' ? 'not-configured' : 'login-required')
            }
          },
          unauthorized: (_api, token) => this.expire(token),
          forward: request => this.executeSkillAuthRequest({
            url: request.targetUrl,
            method: request.method,
            headers: request.headers,
            body: request.body,
            placeholders: request.placeholders,
            mode: request.authMode,
            timeoutMs: config.requestTimeoutMs,
            maxResponseBytes: config.maxResponseBytes,
            ...(request.signal ? { signal: request.signal } : {}),
            sessionId: request.lease.sessionId,
            relayLeaseKey: request.relayLeaseKey,
            source: 'relay-forward',
          }),
          timeoutMs: config.requestTimeoutMs,
          maxBytes: config.maxResponseBytes,
          log: (level, event, msg, data, error) => {
            emitDiagnosticLog(this.ctx, {
              level,
              module: 'skillhub',
              event,
              msg,
              ...(typeof data?.durationMs === 'number' ? { durationMs: data.durationMs } : {}),
              ...(data !== undefined ? { data } : {}),
              ...(error !== undefined ? { error } : {}),
            })
          },
        }).then((relay) => {
          if (closed) { void relay.close(); return }
          this.activeRelay = relay
          stop = async () => {
            if (this.activeRelay === relay) this.activeRelay = undefined
            await relay.close()
          }
          unregister = scope.shellEnv.register({
            name: 'tpcowork-skill-api',
            variables: {
              DSH_TPCOWORK_API_URL: { description: 'Loopback relay URL supporting /<api>/<path> and universal allowlisted /forward with the signed-in TP Cowork user\'s login.' },
              DSH_TPCOWORK_API_KEY: { description: 'Per-execution key for the loopback relay, sent as the X-TPCowork-Key header; it is not a login token.' },
              DSH_TPCOWORK_TOKEN_PLACEHOLDER: { description: 'Per-execution opaque placeholder substituted with the raw user token by the Host relay on allowlisted /forward requests.' },
              DSH_TPCOWORK_BEARER_PLACEHOLDER: { description: 'Per-execution opaque placeholder substituted with "Bearer <token>" by the Host relay on allowlisted /forward requests.' },
              DSH_TPCOWORK_PYTHON: { description: 'TP Cowork\'s bundled Python launcher: run "$DSH_TPCOWORK_PYTHON" script.py.' },
            },
            resolve: execution => {
              const lease = execution?.token ? this.executionLeases.get(execution.token) : undefined
              if (lease) {
                return {
                  DSH_TPCOWORK_API_URL: relay.url,
                  DSH_TPCOWORK_API_KEY: lease.key,
                  DSH_TPCOWORK_TOKEN_PLACEHOLDER: lease.tokenPlaceholder,
                  DSH_TPCOWORK_BEARER_PLACEHOLDER: lease.bearerPlaceholder,
                  DSH_TPCOWORK_PYTHON: bundledPythonPath(),
                }
              }
              return {
                DSH_TPCOWORK_API_URL: relay.url,
                DSH_TPCOWORK_API_KEY: relay.key,
                DSH_TPCOWORK_PYTHON: bundledPythonPath(),
              }
            },
          })
        }, (error: unknown) => {
          emitDiagnosticLog(this.ctx, {
            level: 'warn',
            module: 'skillhub',
            event: 'relay.start_failed',
            msg: `tpcowork skill API relay did not start: ${sanitizeErrorCause(error)}`,
            error,
          })
        })
        return () => { closed = true; unregister?.(); void stop?.() }
      }, 'toolbox-tpcoworkhub: skill API relay')
    })
  }
  private setGatewayMcps(connections: readonly GatewayMcpConnection[]): void {
    this.gatewayMcps = connections
    this.ctx.get('toolboxMcpRuntime')?.setGatewayMcps?.(connections)
  }
  private setGatewayLoading(loading: boolean): void {
    if (this.gatewayLoading === loading) return
    this.gatewayLoading = loading
    this.ctx.get('toolboxMcpRuntime')?.setGatewayLoading?.(loading)
  }
  private resetMcpState(): void {
    this.mcpSource = null
    this.lastMcpManaged = undefined
    this.lastMcpRevision = undefined
  }
  private parseClientConfigMcpHints(config: unknown): { hasHint: boolean; mcpManaged?: boolean; mcpRevision?: string } {
    if (!config || typeof config !== 'object') return { hasHint: false }
    const obj = config as { mcpManaged?: unknown; mcpRevision?: unknown }
    const mcpManaged = typeof obj.mcpManaged === 'boolean' ? obj.mcpManaged : undefined
    const mcpRevision = typeof obj.mcpRevision === 'string' && obj.mcpRevision.trim() ? obj.mcpRevision.trim() : undefined
    return {
      hasHint: mcpManaged !== undefined || mcpRevision !== undefined,
      ...(mcpManaged !== undefined ? { mcpManaged } : {}),
      ...(mcpRevision !== undefined ? { mcpRevision } : {}),
    }
  }
  private async fetchSkillHubMcps(
    endpoint: string,
    token: string,
    signal: AbortSignal,
    expiresAt: number = Infinity,
  ): Promise<{ outcome: 'managed'; revision?: string; servers: GatewayMcpConnection[] } | { outcome: 'unmanaged' }> {
    const raw = await this.request(
      '/tpcoworkapi/mcp/my-servers',
      { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json', 'Cache-Control': 'no-store' } },
      signal,
      token,
      false,
      endpoint,
      { expireOn401: true, silentStatuses: [404, 405] },
    )
    signal.throwIfAborted()
    const parsed = parseSkillHubMcpCatalog(raw, expiresAt, {
      skipped: (name, reason) => this.ctx.logger.warn(`SkillHub MCP '${name}' was skipped: ${reason}.`),
      log: (level, event, msg, data, error) => {
        emitDiagnosticLog(this.ctx, {
          level,
          module: 'mcp',
          event,
          msg,
          ...(typeof data?.durationMs === 'number' ? { durationMs: data.durationMs } : {}),
          ...(data !== undefined ? { data } : {}),
          ...(error !== undefined ? { error } : {}),
        })
      },
    })
    if (!parsed.managed) return { outcome: 'unmanaged' }
    return {
      outcome: 'managed',
      ...(parsed.revision !== undefined ? { revision: parsed.revision } : {}),
      servers: parsed.servers,
    }
  }
  private async syncGatewayMcps(options: {
    endpoint: string
    token: string
    expiresAt?: number
    fallbackRevision: string | null
    wasConfigured: boolean
    signal: AbortSignal
    isCurrent: () => boolean
    gateway: {
      modelConnection(): { baseURL: string; grantId: string } | null
      readModelKey(grantId: string): string | undefined
    }
  }): Promise<void> {
    const { endpoint, token, expiresAt, fallbackRevision, wasConfigured, signal, isCurrent, gateway } = options
    const effectiveExpiresAt = expiresAt ?? Infinity
    const mcpStartedAt = Date.now()

    // 1. Always attempt SkillHub-managed MCP catalog first, even during model fallback or non-active LLM quota.
    let shouldFallbackToNewApi = false
    try {
      const skillHub = await this.fetchSkillHubMcps(endpoint, token, signal, effectiveExpiresAt)
      signal.throwIfAborted()
      if (!isCurrent()) return
      if (skillHub.outcome === 'managed') {
        this.mcpSource = 'skillhub'
        this.lastMcpManaged = true
        if (skillHub.revision !== undefined) this.lastMcpRevision = skillHub.revision
        this.setGatewayMcps(skillHub.servers)
        const authModes: Record<string, number> = {}
        for (const server of skillHub.servers) {
          const mode = server.authMode ?? 'fixed'
          authModes[mode] = (authModes[mode] ?? 0) + 1
        }
        emitDiagnosticLog(this.ctx, {
          level: 'info',
          module: 'mcp',
          event: 'mcp.sync.skillhub',
          msg: `Synchronized ${String(skillHub.servers.length)} SkillHub-managed MCP server(s).`,
          durationMs: Date.now() - mcpStartedAt,
          data: {
            count: skillHub.servers.length,
            ...(skillHub.revision !== undefined ? { revision: skillHub.revision } : {}),
            authModes,
          },
        })
        return
      }
      this.lastMcpManaged = false
      shouldFallbackToNewApi = true
    } catch (error) {
      if (error instanceof TpcoworkHubError && error.code === 'tpcoworkhub/session-expired') {
        throw error
      }
      if (signal.aborted || !isCurrent()) return
      const status = httpStatusOf(error)
      if (status === 404 || status === 405 || (error instanceof TpcoworkHubError && error.code === 'tpcoworkhub/unsupported')) {
        shouldFallbackToNewApi = true
      } else {
        if (wasConfigured) {
          emitDiagnosticLog(this.ctx, {
            level: 'warn',
            module: 'mcp',
            event: 'mcp.sync.skillhub.failed_kept_active',
            msg: `SkillHub MCP catalog refresh failed; keeping active MCPs (${sanitizeErrorCause(error)}).`,
            durationMs: Date.now() - mcpStartedAt,
            data: {
              ...(status !== undefined ? { httpStatus: status } : {}),
              ...(error instanceof TpcoworkHubError ? { errCode: error.code } : {}),
            },
            error,
          })
          return
        }
        this.mcpSource = null
        this.setGatewayMcps([])
        emitDiagnosticLog(this.ctx, {
          level: 'warn',
          module: 'mcp',
          event: 'mcp.sync.skillhub.failed',
          msg: `SkillHub MCP catalog is unavailable (${sanitizeErrorCause(error)}).`,
          durationMs: Date.now() - mcpStartedAt,
          data: {
            ...(status !== undefined ? { httpStatus: status } : {}),
            ...(error instanceof TpcoworkHubError ? { errCode: error.code } : {}),
          },
          error,
        })
        return
      }
    }

    if (!shouldFallbackToNewApi) return

    // 2. Legacy New API fallback path (SkillHub returned managed: false or HTTP 404/405).
    if (fallbackRevision !== null) {
      if (isCurrent()) {
        this.mcpSource = 'new-api'
        this.setGatewayMcps([])
      }
      return
    }
    const connection = gateway.modelConnection()
    const key = connection && gateway.readModelKey(connection.grantId)
    try {
      const mcps = connection && key
        ? await loadGatewayMcps(connection.baseURL, key, effectiveExpiresAt, signal, {
          skipped: (name, reason) => this.ctx.logger.warn(`Personal gateway MCP '${name}' was skipped: ${reason}.`),
          log: (level, event, msg, data, error) => {
            emitDiagnosticLog(this.ctx, {
              level,
              module: 'mcp',
              event,
              msg,
              ...(typeof data?.durationMs === 'number' ? { durationMs: data.durationMs } : {}),
              ...(data !== undefined ? { data } : {}),
              ...(error !== undefined ? { error } : {}),
            })
          },
        }) : []
      signal.throwIfAborted()
      if (isCurrent()) {
        this.mcpSource = 'new-api'
        this.setGatewayMcps(mcps)
      }
    } catch (error) {
      if (isCurrent() && !signal.aborted) {
        if (wasConfigured && this.mcpSource === 'new-api') {
          emitDiagnosticLog(this.ctx, {
            level: 'warn',
            module: 'mcp',
            event: 'mcp.gateway.catalog_failed_kept_active',
            msg: 'Personal gateway MCP catalog refresh failed; keeping active MCPs.',
            durationMs: Date.now() - mcpStartedAt,
            data: {
              ...(connection ? { baseOrigin: safeOrigin(connection.baseURL) } : {}),
              ...(httpStatusOf(error) !== undefined ? { httpStatus: httpStatusOf(error) } : {}),
            },
            error,
          })
          return
        }
        this.mcpSource = 'new-api'
        this.setGatewayMcps([])
        emitDiagnosticLog(this.ctx, {
          level: 'warn',
          module: 'mcp',
          event: 'mcp.gateway.catalog_failed',
          msg: 'Personal gateway MCP catalog is unavailable.',
          durationMs: Date.now() - mcpStartedAt,
          data: {
            ...(connection ? { baseOrigin: safeOrigin(connection.baseURL) } : {}),
            ...(httpStatusOf(error) !== undefined ? { httpStatus: httpStatusOf(error) } : {}),
          },
          error,
        })
      }
    }
  }
  private sessionTagFor(record: Session): string {
    return `${record.endpoint}\0${record.user?.id ?? ''}\0${record.token ? sha256(record.token) : ''}`
  }
  private clearSkillAuthState(): void {
    this.skillAuthPolicy.clear()
    this.verifiedSkillVersions.clear()
    this.activeRelay?.revokeAllLeases()
    this.skillAuthConsent.clearAllSessions()
  }
  private applyClientConfigSkillAuth(config: unknown, sessionTag: string): void {
    const rawSkillAuth = config && typeof config === 'object' ? (config as { skillAuth?: unknown }).skillAuth : undefined
    this.skillAuthPolicy.update(rawSkillAuth, sessionTag)
    for (const versionId of this.skillAuthPolicy.revokedVersionIds()) {
      for (const cacheKey of [...this.verifiedSkillVersions.keys()]) {
        if (cacheKey.includes(`\0${versionId}\0`)) this.verifiedSkillVersions.delete(cacheKey)
      }
    }
  }
  private async ensureSkillAuthPolicy(record: Session, signal?: AbortSignal): Promise<void> {
    if (!record.token) return
    const tag = this.sessionTagFor(record)
    if (this.skillAuthPolicy.matchesSession(tag) && Date.now() - this.skillAuthPolicy.lastUpdatedAt() < MODEL_REFRESH_MS) {
      return
    }
    if (!this.skillAuthSyncInFlight) {
      const work = this.run(
        signal ? AbortSignal.any([signal, AbortSignal.timeout(VERIFY_TIMEOUT_MS)]) : AbortSignal.timeout(VERIFY_TIMEOUT_MS),
        async active => {
          const config = await this.request('/tpcoworkapi/client-config', { method: 'GET' }, active, record.token, false, record.endpoint)
          this.applyClientConfigSkillAuth(config, tag)
          const hints = this.parseClientConfigMcpHints(config)
          if (hints.hasHint
            && ((hints.mcpManaged !== undefined && hints.mcpManaged !== this.lastMcpManaged)
              || (hints.mcpRevision !== undefined && hints.mcpRevision !== this.lastMcpRevision))) {
            this.triggerGatewayRefresh?.()
          }
        },
      ).catch(error => {
        if (error instanceof TpcoworkHubError && error.code === 'tpcoworkhub/session-expired') throw error
        // Minimal Hub deployments or offline tests without /client-config still work with static/hub rules.
        if (!this.skillAuthPolicy.matchesSession(tag) && !this.skillAuthPolicy.current()) {
          this.skillAuthPolicy.update(undefined, tag)
        }
      }).finally(() => {
        if (this.skillAuthSyncInFlight === work) this.skillAuthSyncInFlight = undefined
      })
      this.skillAuthSyncInFlight = work
    }
    await this.skillAuthSyncInFlight
  }
  isSkillVersionRevoked(versionId: string): boolean {
    return this.skillAuthPolicy.isRevoked(versionId)
  }
  /** Expose the live policy store for Host diagnostics and tests. */
  getSkillAuthPolicyStore(): SkillAuthPolicyStore {
    return this.skillAuthPolicy
  }
  /** Expose the consent queue for Host diagnostics and tests. */
  getSkillAuthConsentQueue(): SkillAuthConsentQueue {
    return this.skillAuthConsent
  }
  /** Typert Remote stream delivering pending Skill Auth consent requests to the desktop UI. */
  watchSkillAuthConsents(signal: AbortSignal): AsyncIterable<SkillAuthConsentFrame> {
    if (this.ctx.invocation && this.ctx.invocation.peer.principal.kind !== 'owner') {
      throw new TpcoworkHubError('invalid-request')
    }
    return this.skillAuthConsent.watch(AbortSignal.any([signal, this.lifetime.signal]))
  }
  /** Owner-only RPC resolving a pending Skill Auth consent modal decision. */
  async resolveSkillAuthConsent(request: Parameters<TpcoworkHubApi['resolveSkillAuthConsent']>[0]): ReturnType<TpcoworkHubApi['resolveSkillAuthConsent']> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new TpcoworkHubError('invalid-request')
    const input = parse(resolveSkillAuthConsentSchema, request)
    const resolved = await this.skillAuthConsent.resolve(input.id, input.decision)
    return { resolved }
  }
  private async verifySkillVersions(
    versions: readonly SkillVersionVerifyRequest[],
    endpoint: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, SkillVersionVerifyResult> | undefined> {
    if (!versions.length) return new Map()
    const now = Date.now()
    const results = new Map<string, SkillVersionVerifyResult>()
    const missing: SkillVersionVerifyRequest[] = []
    for (const item of versions) {
      if (this.skillAuthPolicy.isRevoked(item.versionId)) {
        results.set(item.versionId, { versionId: item.versionId, authGrantStatus: 'revoked', valid: false })
        continue
      }
      const cacheKey = `${endpoint}\0${item.versionId}\0${item.fingerprint}`
      const cached = this.verifiedSkillVersions.get(cacheKey)
      if (cached && now - cached.verifiedAt < SKILL_AUTH_VERIFY_TTL_MS && cached.result.authGrantStatus === 'approved') {
        results.set(item.versionId, cached.result)
      } else {
        missing.push(item)
      }
    }
    if (!missing.length) return results
    try {
      const raw = await this.request(
        '/tpcoworkapi/skill-auth/verify',
        { method: 'POST', body: JSON.stringify({ versions: missing }) },
        signal ? AbortSignal.any([signal, AbortSignal.timeout(VERIFY_TIMEOUT_MS)]) : AbortSignal.timeout(VERIFY_TIMEOUT_MS),
        token,
        false,
        endpoint,
        { expireOn401: true },
      )
      const payload = raw && typeof raw === 'object' && 'code' in raw && (raw as { code?: unknown }).code === 200 && 'data' in raw
        ? (raw as { data?: unknown }).data
        : raw
      const rawResults = payload && typeof payload === 'object' ? (payload as { results?: unknown }).results : undefined
      const parseEntry = (versionId: string, entry: unknown): SkillVersionVerifyResult | undefined => {
        if (!entry || typeof entry !== 'object') return undefined
        const obj = entry as Record<string, unknown>
        const rawStatus = obj.authGrantStatus ?? obj.status
        const status: AuthGrantStatus = rawStatus === 'approved' || rawStatus === 'pending' || rawStatus === 'revoked' || rawStatus === 'none'
          ? rawStatus
          : obj.revoked === true ? 'revoked' : 'none'
        const manifest = parseSkillAuthManifest(obj.authManifest)
        const attestation = typeof obj.authAttestation === 'string' && obj.authAttestation.trim() ? obj.authAttestation.trim() : undefined
        const valid = typeof obj.valid === 'boolean' ? obj.valid : undefined
        const fpMatch = typeof obj.fingerprintMatch === 'boolean'
          ? obj.fingerprintMatch
          : typeof obj.fingerprintMatches === 'boolean' ? obj.fingerprintMatches : undefined
        return {
          versionId,
          authGrantStatus: status,
          ...(valid !== undefined ? { valid } : {}),
          ...(fpMatch !== undefined ? { fingerprintMatch: fpMatch } : {}),
          ...(manifest ? { authManifest: manifest } : {}),
          ...(attestation ? { authAttestation: attestation } : {}),
        }
      }
      if (Array.isArray(rawResults)) {
        for (const entry of rawResults) {
          if (!entry || typeof entry !== 'object') continue
          const versionId = typeof (entry as { versionId?: unknown }).versionId === 'string' ? (entry as { versionId: string }).versionId : undefined
          if (!versionId) continue
          const parsed = parseEntry(versionId, entry)
          if (!parsed) continue
          results.set(versionId, parsed)
          const req = missing.find(item => item.versionId === versionId)
          if (req) this.verifiedSkillVersions.set(`${endpoint}\0${versionId}\0${req.fingerprint}`, { result: parsed, verifiedAt: Date.now() })
        }
      } else if (rawResults && typeof rawResults === 'object') {
        for (const [versionId, entry] of Object.entries(rawResults as Record<string, unknown>)) {
          const parsed = parseEntry(versionId, entry)
          if (!parsed) continue
          results.set(versionId, parsed)
          const req = missing.find(item => item.versionId === versionId)
          if (req) this.verifiedSkillVersions.set(`${endpoint}\0${versionId}\0${req.fingerprint}`, { result: parsed, verifiedAt: Date.now() })
        }
      }
      return results
    } catch (error) {
      if (error instanceof TpcoworkHubError && error.code === 'tpcoworkhub/session-expired') throw error
      return results.size > 0 ? results : undefined
    }
  }
  /**
   * Unified Skill Auth Gatekeeper shared by Relay v2 (`/forward`) and `tp_auth_fetch`.
   * Enforces live login, enterprise allowlist, active-skill trust / consent modal, placeholder
   * injection (`redirect: 'manual'`), response token redaction, and secret-free audit logging.
   */
  async executeSkillAuthRequest(input: SkillAuthExecuteInput): Promise<ExecutedAuthResponse> {
    const startedAt = Date.now()
    const method = input.method.toUpperCase()
    const logAudit = (level: 'info' | 'warn', event: string, msg: string, data: Record<string, unknown>) => {
      emitDiagnosticLog(this.ctx, {
        level,
        module: 'skill-auth',
        event,
        msg,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        durationMs: Date.now() - startedAt,
        data: { source: input.source, method, ...data },
      })
    }

    // 1. Live Hub authentication
    let token: string
    try { token = await this.token() }
    catch (error) {
      const code = error instanceof TpcoworkHubError ? error.code : ''
      const mapped = code === 'tpcoworkhub/session-expired' ? 'login-expired' : code === 'tpcoworkhub/not-configured' ? 'not-configured' : 'login-required'
      logAudit('warn', 'skill-auth.deny', `Skill auth denied: ${mapped}.`, { code: mapped })
      throw new RelayAuthError(mapped)
    }
    const record = await this.stored()
    if (!record?.token || record.expired) {
      const mapped = record?.expired ? 'login-expired' : 'login-required'
      logAudit('warn', 'skill-auth.deny', `Skill auth denied: ${mapped}.`, { code: mapped })
      throw new RelayAuthError(mapped)
    }

    // 2. Sync enterprise allowlist policy if not yet fetched for this session
    try {
      await this.ensureSkillAuthPolicy(record, input.signal)
    } catch (error) {
      if (error instanceof TpcoworkHubError && error.code === 'tpcoworkhub/session-expired') {
        logAudit('warn', 'skill-auth.deny', 'Skill auth denied: login-expired during policy sync.', { code: 'login-expired' })
        throw new RelayAuthError('login-expired')
      }
    }

    // 3. Enterprise allowlist check (hard floor: cannot be bypassed even by user consent)
    const activeHubEndpoint = record.endpoint
    const effectiveRules: SkillAuthTargetRule[] = this.skillAuthPolicy.effectiveRules({
      activeHubEndpoint,
      staticApis: this.relayApis(),
    })
    const enterpriseMatch = matchAllowedTarget(input.url, effectiveRules, { activeHubEndpoint })
    if (!enterpriseMatch.allowed) {
      logAudit('warn', 'skill-auth.deny', `Skill auth denied by enterprise allowlist: ${enterpriseMatch.code}.`, {
        code: enterpriseMatch.code,
        targetOrigin: safeOrigin(input.url),
      })
      throw new RelayForwardError(enterpriseMatch.code, enterpriseMatch.reason)
    }

    // 4. Resolve active-skill trust tier (conservative mixed-session rule)
    const resolvedAgent = input.agent ?? (input.sessionId ? this.ctx.get('agents')?.get(SessionId(input.sessionId)) : undefined)
    const trust = await resolveSessionTrust(this.ctx, {
      agent: resolvedAgent,
      activeHubEndpoint,
      revokedVersionIds: this.skillAuthPolicy.revokedVersionIds(),
      verifySkillVersions: (versions, sig) => this.verifySkillVersions(versions, activeHubEndpoint, token, sig),
      signal: input.signal,
      maxBytes: this.installer.options.maxBytes,
      maxFiles: this.installer.options.maxFiles,
    })

    // 5. Enforce least-privilege declaredTargets & inject intersection when auto-allowed
    let effectiveRule = enterpriseMatch.rule
    let allowedInject = trust.decision === 'auto-allow' ? trust.allowedInject : undefined
    if (trust.decision === 'auto-allow' && trust.declaredTargets !== undefined) {
      const scopedMatch = matchAllowedTarget(input.url, [effectiveRule], {
        declaredTargets: trust.declaredTargets,
        activeHubEndpoint,
      })
      if (!scopedMatch.allowed) {
        logAudit('warn', 'skill-auth.deny', 'Skill auth denied: target outside declared metadata.auth.targets.', {
          code: scopedMatch.code,
          targetRuleId: effectiveRule.id,
          targetOrigin: safeOrigin(enterpriseMatch.normalizedUrl),
          activeSkills: trust.activeSkills.map(s => s.name),
        })
        throw new RelayForwardError(scopedMatch.code, scopedMatch.reason)
      }
      effectiveRule = scopedMatch.rule
    }

    // 6. Pre-validate body size, JSON syntax, and inject rules before any user prompt
    const inspection = inspectAuthRequest({
      url: enterpriseMatch.normalizedUrl,
      method,
      headers: input.headers,
      body: input.body,
      contentType: input.contentType,
      placeholders: input.placeholders,
      mode: input.mode,
      rule: effectiveRule,
      ...(allowedInject ? { allowedInject } : {}),
      isHubTarget: enterpriseMatch.isHubTarget,
      ...(input.relayLeaseKey ? { relayLeaseKey: input.relayLeaseKey } : {}),
    })

    // 7. Consent modal gate when session is not auto-trusted
    let consentSource: string | undefined
    if (trust.decision === 'requires-consent') {
      const outcome = await this.skillAuthConsent.requestConsent({
        sessionId: input.sessionId ?? (resolvedAgent ? String(resolvedAgent.id) : undefined),
        hubEndpoint: activeHubEndpoint,
        accountId: record.user?.id,
        skills: trust.untrustedSkills,
        targetRuleId: effectiveRule.id,
        targetLabel: effectiveRule.label,
        targetOrigin: safeOrigin(enterpriseMatch.normalizedUrl),
        targetPathPrefix: enterpriseMatch.matchedPathPrefix,
        targetUrl: enterpriseMatch.normalizedUrl,
        injectModes: inspection.injectModes,
        signal: input.signal,
      })
      logAudit(outcome.allowed ? 'info' : 'warn', 'skill-auth.consent', `Skill auth consent ${outcome.allowed ? 'granted' : 'denied'}.`, {
        allowed: outcome.allowed,
        ...(outcome.allowed ? { grantSource: outcome.source } : { reason: outcome.reason }),
        targetRuleId: effectiveRule.id,
        targetOrigin: safeOrigin(enterpriseMatch.normalizedUrl),
        skills: trust.untrustedSkills.map(s => `${s.name}:${s.status}`),
        injectModes: inspection.injectModes,
      })
      if (!outcome.allowed) {
        const denyCode = outcome.reason === 'timeout'
          ? 'consent-timeout'
          : outcome.reason === 'no-client'
            ? 'consent-no-client'
            : 'consent-denied'
        throw new RelayForwardError(denyCode)
      }
      consentSource = outcome.source
    }

    // 8. Re-verify live token right before outbound call (blocks logout/expiry during modal wait)
    let liveToken: string
    try { liveToken = await this.token() }
    catch (error) {
      const code = error instanceof TpcoworkHubError ? error.code : ''
      const mapped = code === 'tpcoworkhub/session-expired' ? 'login-expired' : code === 'tpcoworkhub/not-configured' ? 'not-configured' : 'login-required'
      logAudit('warn', 'skill-auth.deny', `Skill auth denied before dispatch: ${mapped}.`, { code: mapped })
      throw new RelayAuthError(mapped)
    }

    // 9. Substitute placeholders and execute outbound fetch (redirect: manual + response redaction)
    const executed = await executeAuthenticatedRequest({
      url: enterpriseMatch.normalizedUrl,
      method,
      headers: input.headers,
      body: input.body,
      contentType: input.contentType,
      token: liveToken,
      placeholders: input.placeholders,
      mode: input.mode,
      rule: effectiveRule,
      ...(allowedInject ? { allowedInject } : {}),
      isHubTarget: enterpriseMatch.isHubTarget,
      ...(input.relayLeaseKey ? { relayLeaseKey: input.relayLeaseKey } : {}),
      timeoutMs: input.timeoutMs ?? this.config.requestTimeoutMs,
      maxResponseBytes: input.maxResponseBytes ?? this.config.maxResponseBytes,
      signal: input.signal,
    })

    if (executed.status === 401 && enterpriseMatch.isHubTarget) {
      await this.expire(liveToken, activeHubEndpoint)
    }

    logAudit('info', 'skill-auth.allow', `Skill auth forwarded ${method} to ${effectiveRule.id} (HTTP ${String(executed.status)}).`, {
      targetRuleId: effectiveRule.id,
      targetOrigin: safeOrigin(enterpriseMatch.normalizedUrl),
      trustDecision: trust.decision,
      ...(consentSource ? { consentSource } : {}),
      injectModes: executed.injectModes,
      tokenForms: executed.tokenForms,
      httpStatus: executed.status,
      redacted: executed.redacted,
      passthroughAuthorization: executed.passthroughAuthorization,
      strippedInboundAuthorization: executed.strippedInboundAuthorization,
      activeSkills: trust.activeSkills.map(s => s.name),
    })

    return executed
  }
  /** The relay allowlist: configured internal APIs, and the Hub itself as `hub` when it is configured. */
  private relayApis(): Map<string, string> {
    const apis = new Map<string, string>()
    for (const [name, base] of Object.entries(this.config.apis ?? {})) {
      try { apis.set(name, apiBase(base)) } catch (error) { this.ctx.logger.warn(String(error)) }
    }
    try { apis.set(HUB_API, this.endpoint()) } catch { /* not configured */ }
    return apis
  }
  private changed(): void { this.ctx.emit('toolbox/changed', { domain: 'tpcoworkhub', revision: ++this.revision }) }
  private parseEndpoint(raw: string): string {
    try {
      const url = new URL(raw)
      if (url.search || url.hash || !allowedHubUrl(url)) throw new Error()
      return url.href.replace(/\/+$/, '')
    } catch { throw new TpcoworkHubError('not-configured') }
  }
  private endpointFor(channel: TpcoworkHubLoginChannel): string {
    if (channel === 'outsource') {
      return this.parseEndpoint(this.config.outsourceEndpointOverride || this.config.endpointOverride || HUB_OUTSOURCE_ENDPOINT)
    }
    return this.parseEndpoint(this.config.endpointOverride || HUB_ENDPOINT)
  }
  private allowedEndpoints(): Set<string> {
    return new Set([this.endpointFor('internal'), this.endpointFor('outsource')])
  }
  private loginEndpoint(): string { return this.endpointFor(this.loginChannel) }
  private endpoint(): string { return this.activeSessionEndpoint ?? this.endpointFor(this.loginChannel) }
  private run<T>(signal: AbortSignal | undefined, work: (active: AbortSignal) => Promise<T>, authenticated = true): Promise<T> {
    const active = AbortSignal.any([this.lifetime.signal, ...(authenticated ? [this.authLifetime.signal] : []), ...(signal ? [signal] : [])])
    const pending = (async () => {
      try { active.throwIfAborted(); return await work(active) }
      catch (error) {
        if (error instanceof TpcoworkHubError || error instanceof SkillError) throw error
        if (active.aborted) throw new TpcoworkHubError(active.reason === 'session-expired' ? 'session-expired' : 'cancelled')
        this.ctx.logger.error(`[tpcoworkhub] operation-failed detail=${sanitizeErrorCause(error)}`)
        throw new TpcoworkHubError('operation-failed')
      }
    })()
    this.pending.add(pending)
    void pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending))
    return pending
  }
  private resolveDshHome(): string {
    const profile = this.ctx.get('profileContext') as { readonly home?: string; readonly dir?: string } | undefined
    return profile?.home?.trim() || profile?.dir?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  }
  /** Credential-free snapshot consumed by tpcowork-diagnostics for environment.json. */
  diagnosticSnapshot(): Record<string, unknown> {
    let hubOrigin = 'unconfigured'
    try { hubOrigin = safeOrigin(this.endpoint()) } catch { /* unconfigured */ }
    return {
      hubEnv: HUB_ENV,
      hubOrigin,
      loginChannel: this.loginChannel,
      loggedIn: this.lastLoggedIn,
      fallbackRevision: this.lastFallbackRevision,
      gatewayMcpCount: this.gatewayMcps.length,
      ...(this.mcpSource ? { mcpSource: this.mcpSource } : {}),
      ...(this.lastMcpRevision !== undefined ? { mcpRevision: this.lastMcpRevision } : {}),
      skillAuthPolicyRevision: this.skillAuthPolicy.revision() ?? null,
      skillAuthTargetCount: this.skillAuthPolicy.current()?.targets.filter(t => t.enabled).length ?? 0,
      skillAuthRevokedCount: this.skillAuthPolicy.revokedVersionIds().length,
    }
  }
  private async stored(): Promise<Session | undefined> {
    try {
      const allowed = this.allowedEndpoints()
      const record = session(await this.ctx.credentials.readRecord(sessionKey))
      this.lifetime.signal.throwIfAborted()
      if (!record || !allowed.has(record.endpoint)) {
        this.activeSessionEndpoint = undefined
        return record
      }
      this.activeSessionEndpoint = record.endpoint
      if (record.token) {
        const tokenHash = sha256(record.endpoint + '\0' + record.token)
        const pendingExpire = this.expiring.get(tokenHash)
        if (pendingExpire) await pendingExpire
        if (this.rejected.has(tokenHash)) return { endpoint: record.endpoint, expired: true }
      }
      return record
    }
    catch (error) {
      if (!this.lifetime.signal.aborted) {
        emitDiagnosticLog(this.ctx, {
          level: 'error',
          module: 'auth',
          event: 'auth.credentials.read_failed',
          msg: 'Failed to read stored TP Cowork Hub session credentials',
          error,
        })
      }
      throw new TpcoworkHubError('credentials-unavailable')
    }
  }
  private async token(): Promise<string> {
    const allowed = this.allowedEndpoints()
    const record = await this.stored()
    if (!record || !allowed.has(record.endpoint) || !record.token) {
      throw new TpcoworkHubError(record && allowed.has(record.endpoint) && record.expired ? 'session-expired' : 'login-required')
    }
    if (this.rejected.has(sha256(record.endpoint + '\0' + record.token))) throw new TpcoworkHubError('session-expired')
    return record.token
  }
  /** Host-only action. The stored account grant never leaves the request path. */
  dialCisco(endpoints: CiscoEndpoints, contact: CiscoContact, signal: AbortSignal): Promise<string> {
    return this.run(signal, async active => dialCisco(endpoints, contact, await this.token(), active))
  }
  private stopVerifyRetry(): void {
    if (this.verifyRetryTimer !== undefined) {
      clearTimeout(this.verifyRetryTimer)
      this.verifyRetryTimer = undefined
    }
    this.verifyRetryKey = undefined
    this.verifyRetryAttempt = 0
  }
  private scheduleVerifyRetry(endpoint: string, token: string, expectedUserId?: string): void {
    if (this.lifetime.signal.aborted) return
    const key = sha256(endpoint + '\0' + token)
    const checked = this.verified.get(key)
    if (this.rejected.has(key) || (checked !== undefined && Date.now() - checked < VERIFY_INTERVAL_MS)) {
      if (this.verifyRetryKey === key) this.stopVerifyRetry()
      return
    }
    if (this.verifyRetryKey !== key) {
      this.stopVerifyRetry()
      this.verifyRetryKey = key
      this.verifyRetryAttempt = 0
    }
    if (this.verifyRetryTimer !== undefined) return
    const delays = this.verifyRetryDelays
    if (this.verifyRetryAttempt >= delays.length) return
    const delayMs = delays[this.verifyRetryAttempt]!
    this.verifyRetryAttempt++
    this.verifyRetryTimer = setTimeout(() => {
      this.verifyRetryTimer = undefined
      if (this.lifetime.signal.aborted || this.verifyRetryKey !== key) return
      void this.run(undefined, async () => {
        const current = await this.stored()
        if (!current?.token || current.expired || sha256(current.endpoint + '\0' + current.token) !== key) {
          this.stopVerifyRetry()
          return
        }
        const userId = current.user?.id ?? expectedUserId
        await this.verify(current.endpoint, current.token, {
          ...(userId !== undefined ? { expectedUserId: userId } : {}),
          isBackgroundRetry: true,
        })
      }, false).catch(() => undefined)
    }, delayMs)
    this.verifyRetryTimer.unref?.()
  }
  /**
   * Ask the Hub whether a stored desktop grant is still valid upstream. A 401, null users:me,
   * or user mismatch marks the session expired immediately; transient network/timeout failures
   * keep the stored login optimistically while scheduling bounded background re-verification.
   */
  private verify(
    endpoint: string,
    token: string,
    options?: { expectedUserId?: string; isBackgroundRetry?: boolean },
  ): Promise<void> {
    const key = sha256(endpoint + '\0' + token)
    const checked = this.verified.get(key)
    if (checked !== undefined && Date.now() - checked < VERIFY_INTERVAL_MS) return Promise.resolve()
    let pending = this.verifying.get(key)
    if (pending === undefined) {
      const startedAt = Date.now()
      const isRetry = Boolean(options?.isBackgroundRetry || (this.verifyRetryKey === key && this.verifyRetryAttempt > 0))
      pending = this.run(AbortSignal.timeout(VERIFY_TIMEOUT_MS), async active => {
        const raw = await this.request('/tpcoworkapi/convex/query', { method: 'POST', body: JSON.stringify({ path: 'users:me', args: {} }) }, active, token, false, endpoint)
        // The Hub's convex/query is public, so an expired token reads as anonymous: users:me answers null with HTTP 200.
        if (raw === null) {
          await this.expire(token, endpoint)
          return
        }
        const parsed = websiteUserSchema.safeParse(raw)
        if (!parsed.success) {
          emitDiagnosticLog(this.ctx, {
            level: isRetry ? 'debug' : 'warn',
            module: 'auth',
            event: 'auth.verify.invalid_payload',
            msg: 'Hub session verification returned a non-user payload; keeping session unverified for retry',
            durationMs: Date.now() - startedAt,
            data: { origin: safeOrigin(endpoint), isRetry },
          })
          this.scheduleVerifyRetry(endpoint, token, options?.expectedUserId)
          return
        }
        if (options?.expectedUserId !== undefined && parsed.data.id !== options.expectedUserId) {
          emitDiagnosticLog(this.ctx, {
            level: 'warn',
            module: 'auth',
            event: 'auth.verify.user_mismatch',
            msg: 'Hub session verification returned a different user than stored credentials; expiring session',
            durationMs: Date.now() - startedAt,
            data: { origin: safeOrigin(endpoint) },
          })
          await this.expire(token, endpoint)
          return
        }
        this.verified.set(key, Date.now())
        if (this.verifyRetryKey === key) this.stopVerifyRetry()
        if (this.ctx.get('tpcoworkGateway')?.status === 'unavailable') {
          this.triggerGatewayRefresh?.()
        }
      }).catch(error => {
        if (this.lifetime.signal.aborted) return
        const errCode = error instanceof TpcoworkHubError ? error.code : undefined
        if (errCode === 'tpcoworkhub/session-expired') {
          if (this.verifyRetryKey === key) this.stopVerifyRetry()
          return
        }
        const httpStatus = httpStatusOf(error)
        emitDiagnosticLog(this.ctx, {
          level: isRetry ? 'debug' : 'warn',
          module: 'auth',
          event: 'auth.verify.failed',
          msg: `Hub session verification failed (${errCode ?? sanitizeErrorCause(error)}); keeping stored login`,
          durationMs: Date.now() - startedAt,
          data: {
            origin: safeOrigin(endpoint),
            isRetry,
            ...(errCode !== undefined ? { errCode } : {}),
            ...(httpStatus !== undefined ? { httpStatus } : {}),
          },
          error,
        })
        this.scheduleVerifyRetry(endpoint, token, options?.expectedUserId)
      }).finally(() => { this.verifying.delete(key) })
      this.verifying.set(key, pending)
    }
    return pending
  }
  async account(): ReturnType<TpcoworkHubApi['account']> {
    let allowed: Set<string>
    try { allowed = this.allowedEndpoints() } catch { return { configured: false, writable: false, state: 'unconfigured' } }
    try {
      const restored = await this.stored()
      if (restored && allowed.has(restored.endpoint) && restored.token && !restored.expired
        && !this.rejected.has(sha256(restored.endpoint + '\0' + restored.token))) {
        await this.verify(restored.endpoint, restored.token, {
          ...(restored.user?.id !== undefined ? { expectedUserId: restored.user.id } : {}),
        })
      }
      const record = await this.stored()
      const { writable } = await this.ctx.credentials.describeRecord(sessionKey)
      const matched = record !== undefined && allowed.has(record.endpoint)
      const expired = matched && (record.expired || (record.token && this.rejected.has(sha256(record.endpoint + '\0' + record.token))))
      const configured = matched && !!record.token && !expired
      this.lastLoggedIn = configured
      return { configured, writable, state: configured ? 'signed_in' : expired ? 'expired' : 'signed_out', ...(configured && record?.user ? { user: record.user } : {}) }
    } catch (error) {
      if (!(error instanceof TpcoworkHubError)) {
        emitDiagnosticLog(this.ctx, {
          level: 'error',
          module: 'auth',
          event: 'auth.account.failed',
          msg: 'Failed to read TP Cowork Hub account state',
          error,
        })
      }
      throw new TpcoworkHubError('credentials-unavailable')
    }
  }
  submitFeedback(request: Parameters<TpcoworkHubApi['submitFeedback']>[0], signal?: AbortSignal): Promise<string> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new TpcoworkHubError('invalid-request')
    const { type, ...body } = parse(feedbackSchema, request)
    const path = type === 'issue' ? 'issues' : 'feature-requests'
    const payload = type === 'issue'
      ? {
          ...body,
          arch: this.clientMetadata.arch,
          osVersion: release(),
          deviceId: this.clientMetadata.deviceId,
        }
      : body
    const startedAt = Date.now()
    return this.run(signal, async active => {
      try {
        const receipt = decode(feedbackReceiptSchema, await this.request(
          '/tpcoworkapi/feedback/' + path, { method: 'POST', body: JSON.stringify(payload) }, active, await this.token(),
        ))
        emitDiagnosticLog(this.ctx, {
          level: 'info',
          module: 'feedback',
          event: 'feedback.submitted',
          msg: `Submitted ${type} feedback`,
          requestId: body.requestId,
          durationMs: Date.now() - startedAt,
          data: {
            type,
            issueId: receipt,
            ...(type === 'issue' ? {
              includeLogs: (body as { includeLogs?: boolean }).includeLogs,
              includeSession: (body as { includeSession?: boolean }).includeSession,
            } : {}),
          },
        })
        return receipt
      } catch (error) {
        if (!active.aborted) {
          emitDiagnosticLog(this.ctx, {
            level: 'warn',
            module: 'feedback',
            event: 'feedback.submit_failed',
            msg: `Failed to submit ${type} feedback`,
            requestId: body.requestId,
            durationMs: Date.now() - startedAt,
            data: {
              type,
              ...(httpStatusOf(error) !== undefined ? { httpStatus: httpStatusOf(error) } : {}),
              ...(error instanceof TpcoworkHubError ? { errCode: error.code } : {}),
            },
            error,
          })
        }
        throw error
      }
    })
  }
  private maskForLog(text: string): string {
    const diagnostics = this.ctx.get('tpcoworkDiagnostics' as never) as Partial<TpcoworkDiagnosticsService> | undefined
    return typeof diagnostics?.maskSecrets === 'function' ? diagnostics.maskSecrets(text) : maskSecrets(text)
  }
  private async collectLocalDiagnosticsBundle(options: CollectBundleOptions, signal: AbortSignal): Promise<CollectedDiagnosticsBundle> {
    const diagnostics = this.ctx.get('tpcoworkDiagnostics' as never) as Partial<TpcoworkDiagnosticsService> | undefined
    const collect = (): Promise<CollectedDiagnosticsBundle> => {
      if (diagnostics && typeof diagnostics.collectBundle === 'function') {
        return diagnostics.collectBundle(options)
      }
      return collectDiagnosticsBundle({
        ctx: this.ctx as unknown as { get?(name: string): unknown },
        dshHomeDir: this.resolveDshHome(),
        ...(this.clientMetadata.appVersion ? { appVersion: this.clientMetadata.appVersion } : {}),
        ...(typeof diagnostics?.maskSecrets === 'function' ? { maskFn: text => diagnostics.maskSecrets!(text) } : {}),
        ...options,
      })
    }
    const timeout = AbortSignal.timeout(FEEDBACK_COLLECT_TIMEOUT_MS)
    const active = AbortSignal.any([signal, timeout])
    active.throwIfAborted()
    let settled = false
    const work = collect()
    return await new Promise<CollectedDiagnosticsBundle>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        if (settled) return
        settled = true
        rejectPromise(signal.aborted ? new TpcoworkHubError('cancelled') : new TpcoworkHubError('timeout'))
      }
      active.addEventListener('abort', onAbort, { once: true })
      work.then(
        bundle => {
          active.removeEventListener('abort', onAbort)
          if (settled) { void bundle.dispose().catch(() => undefined); return }
          settled = true
          resolvePromise(bundle)
        },
        err => {
          active.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          rejectPromise(err)
        },
      )
    })
  }
  attachFeedbackIssue(request: Parameters<TpcoworkHubApi['attachFeedbackIssue']>[0], signal?: AbortSignal): Promise<string> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new TpcoworkHubError('invalid-request')
    const input = parse(feedbackIssueAttachments, request)
    const includeLogs = input.includeLogs ?? (input.logArchive !== undefined)
    const includeSession = Boolean(input.includeSession && input.sessionId)
    const shouldCollect = (includeLogs || includeSession) && input.logArchive === undefined
    const uploadTimeoutMs = Math.max(this.config.requestTimeoutMs, FEEDBACK_UPLOAD_TIMEOUT_MS)
    const startedAt = Date.now()

    return this.run(signal, async active => {
      const token = await this.token()
      const endpoint = this.endpoint()
      let bundle: CollectedDiagnosticsBundle | undefined
      let logStatus: 'uploaded' | 'failed' | 'not_requested' = 'not_requested'
      let logError: string | undefined
      let inlineZipBytes: Buffer | undefined

      try {
        if (input.logArchive !== undefined) {
          inlineZipBytes = Buffer.from(input.logArchive, 'base64')
          if (inlineZipBytes.byteLength > MAX_DIAGNOSTIC_BUNDLE_BYTES) {
            const err = new TpcoworkHubError('payload-too-large')
            emitDiagnosticLog(this.ctx, {
              level: 'error',
              module: 'feedback',
              event: 'feedback.bundle.too_large',
              msg: `Inline diagnostic archive (${String(inlineZipBytes.byteLength)} bytes) exceeds 10 MiB limit`,
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
              data: { issueId: input.id, sizeBytes: inlineZipBytes.byteLength, maxBytes: MAX_DIAGNOSTIC_BUNDLE_BYTES },
              error: err,
            })
            throw err
          }
          logStatus = 'uploaded'
        } else if (shouldCollect) {
          try {
            bundle = await this.collectLocalDiagnosticsBundle({
              windowHours: includeLogs ? 24 : 0,
              maxCompressedBytes: MAX_DIAGNOSTIC_BUNDLE_BYTES,
              ...(includeSession && input.sessionId ? { sessionId: input.sessionId } : {}),
              includeSession,
              includeCrashes: includeLogs,
            }, active)
            if (bundle.sizeBytes > MAX_DIAGNOSTIC_BUNDLE_BYTES) {
              const sizeBytes = bundle.sizeBytes
              await bundle.dispose().catch(() => undefined)
              bundle = undefined
              const err = new TpcoworkHubError('payload-too-large')
              emitDiagnosticLog(this.ctx, {
                level: 'error',
                module: 'feedback',
                event: 'feedback.bundle.too_large',
                msg: `Collected diagnostic bundle (${String(sizeBytes)} bytes) exceeds 10 MiB limit`,
                ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                data: { issueId: input.id, sizeBytes, maxBytes: MAX_DIAGNOSTIC_BUNDLE_BYTES },
                error: err,
              })
              throw err
            }
            logStatus = 'uploaded'
          } catch (collectError) {
            if (active.aborted || (collectError instanceof TpcoworkHubError && collectError.code === 'tpcoworkhub/payload-too-large')) {
              throw collectError
            }
            logStatus = 'failed'
            const detail = collectError instanceof Error ? collectError.message : String(collectError)
            logError = truncateText(this.maskForLog(detail) || 'Failed to collect local diagnostics bundle', MAX_FEEDBACK_LOG_ERROR_CHARS)
            emitDiagnosticLog(this.ctx, {
              level: 'error',
              module: 'feedback',
              event: 'feedback.bundle.collect_failed',
              msg: 'Local diagnostics bundle collection failed; proceeding with logStatus=failed',
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
              data: { issueId: input.id, includeLogs, includeSession },
              error: collectError,
            })
          }
        }

        const form = new FormData()
        form.set('includeLogs', String(includeLogs))
        form.set('includeSession', String(includeSession))
        form.set('logStatus', logStatus)
        if (logError) form.set('logError', truncateText(this.maskForLog(logError), MAX_FEEDBACK_LOG_ERROR_CHARS))
        if (bundle) {
          form.set('logArchive', await openAsBlob(bundle.zipPath, { type: 'application/zip' }), 'diagnostics-bundle.zip')
        } else if (inlineZipBytes) {
          form.set('logArchive', new Blob([Uint8Array.from(inlineZipBytes)], { type: 'application/zip' }), 'diagnostics-bundle.zip')
        }
        for (let i = 0; i < input.images.length; i++) {
          const { blob, filename } = decodeDataUrlImage(input.images[i]!, i)
          form.append('images', blob, filename)
        }

        try {
          const raw = await this.request(
            `/tpcoworkapi/feedback/issues/${input.id}/attachments/upload`,
            { method: 'POST', body: form },
            active,
            token,
            true,
            endpoint,
            { timeoutMs: uploadTimeoutMs },
          )
          const receipt = decode(feedbackUploadReceiptSchema, raw)
          emitDiagnosticLog(this.ctx, {
            level: 'info',
            module: 'feedback',
            event: 'feedback.attachments.uploaded',
            msg: `Uploaded feedback attachments (logStatus=${logStatus}, images=${input.images.length})`,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            durationMs: Date.now() - startedAt,
            data: {
              issueId: input.id,
              logStatus,
              logSizeBytes: bundle?.sizeBytes ?? inlineZipBytes?.byteLength ?? 0,
              imageCount: input.images.length,
              includeLogs,
              includeSession,
            },
          })
          return receipt
        } catch (error) {
          const status = httpStatusOf(error)
          if (!active.aborted) {
            emitDiagnosticLog(this.ctx, {
              level: status === 413 ? 'error' : 'warn',
              module: 'feedback',
              event: 'feedback.attachments.failed',
              msg: status === 413
                ? 'Feedback attachment upload rejected with HTTP 413 (exceeds 10 MiB limit)'
                : 'Feedback attachment upload failed',
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
              durationMs: Date.now() - startedAt,
              data: {
                issueId: input.id,
                ...(status !== undefined ? { httpStatus: status } : {}),
                ...(error instanceof TpcoworkHubError ? { errCode: error.code } : {}),
              },
              error,
            })
          }
          throw error
        }
      } finally {
        await bundle?.dispose().catch(() => undefined)
      }
    })
  }
  listFeedbackIssues(request: Parameters<TpcoworkHubApi['listFeedbackIssues']>[0], signal?: AbortSignal) {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new TpcoworkHubError('invalid-request')
    const { page } = parse(feedbackIssueQuery, request)
    return this.run(signal, async active => decode(feedbackIssuePage, await this.request(
      '/tpcoworkapi/feedback/issues?page=' + String(page), {}, active, await this.token(),
    )))
  }
  async selectLoginChannel(request: Parameters<TpcoworkHubApi['selectLoginChannel']>[0]): ReturnType<TpcoworkHubApi['selectLoginChannel']> {
    const invocation = this.ctx.invocation
    if (invocation && invocation.peer.principal.kind !== 'owner') throw new TpcoworkHubError('invalid-request')
    const { channel } = parse(loginChannelSchema, request)
    const endpoint = this.endpointFor(channel)
    const previousChannel = this.loginChannel
    this.loginChannel = channel
    if (previousChannel !== channel) {
      emitDiagnosticLog(this.ctx, {
        level: 'info',
        module: 'auth',
        event: 'auth.channel.selected',
        msg: `Switched Hub login channel (${previousChannel} -> ${channel})`,
        data: { previousChannel, channel, origin: safeOrigin(endpoint) },
      })
    }
    return { channel }
  }
  async modelConnection(): ReturnType<TpcoworkHubApi['modelConnection']> {
    return this.ctx.get('tpcoworkGateway')?.modelConnection() ?? null
  }
  async revealModelKey(request: Parameters<TpcoworkHubApi['revealModelKey']>[0]): ReturnType<TpcoworkHubApi['revealModelKey']> {
    const invocation = this.ctx.invocation
    if (invocation?.peer.principal.kind !== 'owner') throw new TpcoworkHubError('model-key-access-denied')
    const { grantId, publicKey } = parse(modelKeyRevealSchema, request)
    let peer: webcrypto.CryptoKey
    try {
      peer = await webcrypto.subtle.importKey('spki', Buffer.from(publicKey, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
    } catch { throw new TpcoworkHubError('invalid-request') }
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey'])
    const key = await webcrypto.subtle.deriveKey({ name: 'ECDH', public: peer }, pair.privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
    const sender = await webcrypto.subtle.exportKey('spki', pair.publicKey)
    const gateway = this.ctx.get('tpcoworkGateway')
    const value = gateway?.readModelKey(grantId)
    if (value === undefined) throw new TpcoworkHubError('session-expired')
    invocation.signal.throwIfAborted()
    const iv = webcrypto.getRandomValues(new Uint8Array(12))
    const ciphertext = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: Buffer.from(grantId) }, key, Buffer.from(value))
    invocation.signal.throwIfAborted()
    if (this.ctx.get('tpcoworkGateway')?.readModelKey(grantId) !== value) throw new TpcoworkHubError('session-expired')
    return { publicKey: Buffer.from(sender).toString('base64'), iv: Buffer.from(iv).toString('base64'), ciphertext: Buffer.from(ciphertext).toString('base64') }
  }
  async browserAuth(): ReturnType<TpcoworkHubApi['browserAuth']> {
    return { loginUrl: this.loginEndpoint() + '/tp-cowork/desktop/authorize', timeoutMs: this.config.browserAuthTimeoutMs }
  }
  acceptBrowserSession(request: Parameters<TpcoworkHubApi['acceptBrowserSession']>[0], signal?: AbortSignal): ReturnType<TpcoworkHubApi['acceptBrowserSession']> {
    return this.run(signal, active => {
      const work = this.authTail.then(async () => {
        const startedAt = Date.now()
        const { token } = parse(browserSessionSchema, request)
        const endpoint = this.loginEndpoint()
        try {
          if (!(await this.ctx.credentials.describeRecord(sessionKey)).writable) throw new TpcoworkHubError('credentials-unavailable')
          const raw = await this.request('/tpcoworkapi/convex/query', { method: 'POST', body: JSON.stringify({ path: 'users:me', args: {} }) }, active, token, false, endpoint)
          const user = decode(websiteUserSchema, raw)
          active.throwIfAborted()
          try {
            await this.ctx.credentials.modifyRecord(sessionKey, async () => {
              // Clear the previous desktop rejection before the credential update starts model refresh.
              this.rejected.delete(sha256(endpoint + '\0' + token))
              return { kind: 'grant', payload: { endpoint, token, user } }
            })
          }
          catch (error) {
            emitDiagnosticLog(this.ctx, {
              level: 'error',
              module: 'auth',
              event: 'auth.credentials.write_failed',
              msg: 'Failed to store browser session in credentials store',
              data: { channel: this.loginChannel, origin: safeOrigin(endpoint) },
              error,
            })
            throw new TpcoworkHubError('credentials-unavailable')
          }
          this.stopVerifyRetry()
          this.activeSessionEndpoint = endpoint
          this.lastLoggedIn = true
          this.verified.set(sha256(endpoint + '\0' + token), Date.now())
          return { configured: true }
        } catch (error) {
          if (!active.aborted) {
            emitDiagnosticLog(this.ctx, {
              level: 'warn',
              module: 'auth',
              event: 'auth.browser_session.failed',
              msg: `Failed to accept Hub browser session (${sanitizeErrorCause(error)})`,
              durationMs: Date.now() - startedAt,
              data: {
                channel: this.loginChannel,
                origin: safeOrigin(endpoint),
                ...(httpStatusOf(error) !== undefined ? { httpStatus: httpStatusOf(error) } : {}),
                ...(error instanceof TpcoworkHubError ? { errCode: error.code } : {}),
              },
              error,
            })
          }
          throw error
        }
      })
      this.authTail = work.catch(() => undefined)
      return work
    }, false)
  }
  login(request: Parameters<TpcoworkHubApi['login']>[0], signal?: AbortSignal): ReturnType<TpcoworkHubApi['login']> {
    return this.run(signal, active => {
      const work = this.authTail.then(async () => {
        const startedAt = Date.now()
        const input = parse(loginSchema, request)
        const endpoint = this.loginEndpoint()
        try {
          let password: string
          try {
            if (!(await this.ctx.credentials.describeRecord(sessionKey)).writable) throw new Error('Credentials store is read-only')
            const resolved = await this.ctx.credentials.resolve(credentialRef(input.passwordRef))
            if (!resolved) throw new Error('Password credential reference not found')
            password = resolved.value
          } catch (error) {
            emitDiagnosticLog(this.ctx, {
              level: 'error',
              module: 'auth',
              event: 'auth.credentials.resolve_failed',
              msg: 'Failed to resolve password credential reference for Hub login',
              data: { channel: this.loginChannel, origin: safeOrigin(endpoint) },
              error,
            })
            throw new TpcoworkHubError('credentials-unavailable')
          }
          const raw = await this.request('/tpcoworkapi/users/login', { method: 'POST', body: JSON.stringify({ username: input.username.trim(), passwordHash: this.config.passwordEncoding === 'sha256' ? sha256(password) : password }) }, active, undefined, true, endpoint)
          const result = decode(loginResultSchema, raw)
          active.throwIfAborted()
          try {
            await this.ctx.credentials.modifyRecord(sessionKey, async () => {
              this.rejected.delete(sha256(endpoint + '\0' + result.token))
              return { kind: 'grant', payload: { endpoint, token: result.token, user: result.user } }
            })
          }
          catch (error) {
            emitDiagnosticLog(this.ctx, {
              level: 'error',
              module: 'auth',
              event: 'auth.credentials.write_failed',
              msg: 'Failed to persist Hub login session',
              data: { channel: this.loginChannel, origin: safeOrigin(endpoint) },
              error,
            })
            throw new TpcoworkHubError('credentials-unavailable')
          }
          this.stopVerifyRetry()
          this.activeSessionEndpoint = endpoint
          this.lastLoggedIn = true
          this.verified.set(sha256(endpoint + '\0' + result.token), Date.now())
          return { configured: true }
        } catch (error) {
          if (!active.aborted) {
            emitDiagnosticLog(this.ctx, {
              level: 'warn',
              module: 'auth',
              event: 'auth.login.failed',
              msg: `Hub login failed (${sanitizeErrorCause(error)})`,
              durationMs: Date.now() - startedAt,
              data: {
                channel: this.loginChannel,
                origin: safeOrigin(endpoint),
                ...(httpStatusOf(error) !== undefined ? { httpStatus: httpStatusOf(error) } : {}),
                ...(error instanceof TpcoworkHubError ? { errCode: error.code } : {}),
              },
              error,
            })
          }
          throw error
        }
      })
      this.authTail = work.catch(() => undefined)
      return work
    }, false)
  }
  private async syncPresence(): Promise<void> {
    const seq = ++this.presenceSyncSeq
    try {
      if (this.lifetime.signal.aborted) return
      const allowed = this.allowedEndpoints()
      const record = await this.stored()
      if (seq !== this.presenceSyncSeq || this.lifetime.signal.aborted) return
      if (!record || !allowed.has(record.endpoint) || !record.token || record.expired) {
        this.presence.sync(undefined)
        return
      }
      this.presence.sync({
        endpoint: record.endpoint,
        token: record.token,
        ...(record.user?.id !== undefined ? { userId: record.user.id } : {}),
      })
    } catch {
      // Presence sync must never interrupt Hub startup or authentication flows.
    }
  }
  async logout(): Promise<void> {
    // Abort current downloads immediately; serialize deletion after any login already committing.
    this.authLifetime.abort(); this.authLifetime = new AbortController()
    return this.run(undefined, active => {
      const work = this.authTail.then(async () => {
        active.throwIfAborted()
        this.presenceSyncSeq++
        let offlineSession = this.presence.activeSession()
        if (!offlineSession) {
          try {
            const allowed = this.allowedEndpoints()
            const record = await this.stored()
            if (record?.token && !record.expired && allowed.has(record.endpoint)) {
              offlineSession = {
                endpoint: record.endpoint,
                token: record.token,
                ...(record.user?.id !== undefined ? { userId: record.user.id } : {}),
              }
            }
          } catch {
            // Best-effort offline lookup must not block logout.
          }
        }
        this.stopVerifyRetry()
        this.presence.stop()
        try { await this.ctx.credentials.deleteRecord(sessionKey) }
        catch (error) {
          emitDiagnosticLog(this.ctx, {
            level: 'error',
            module: 'auth',
            event: 'auth.logout.failed',
            msg: 'Failed to delete Hub session credentials during logout',
            error,
          })
          void this.syncPresence()
          throw new TpcoworkHubError('credentials-unavailable')
        }
        this.activeSessionEndpoint = undefined
        this.lastLoggedIn = false
        this.loginChannel = 'internal'
        this.resetMcpState()
        this.setGatewayMcps([])
        this.clearSkillAuthState()
        this.pages.clear(); this.changed()
        if (offlineSession) await this.presence.goOffline(offlineSession)
      })
      this.authTail = work.catch(() => undefined)
      return work
    }, false)
  }
  list(request: Parameters<TpcoworkHubApi['list']>[0], signal?: AbortSignal): ReturnType<TpcoworkHubApi['list']> {
    return this.run(signal, async active => {
      const input = parse(listSchema, request)
      const token = await this.token()
      const query = (input.query ?? '').trim().toLowerCase()
      let key: string, offset = 0, items: TpcoworkHubSkill[]
      if (input.cursor) {
        const match = /^([a-f0-9-]{36}):(\d+)$/.exec(input.cursor)
        if (!match) throw new TpcoworkHubError('invalid-request')
        key = match[1]!; offset = Number(match[2])
        const snapshot = this.pages.get(key)
        if (!snapshot || snapshot.expires < Date.now() || snapshot.query !== query || !Number.isSafeInteger(offset) || offset >= snapshot.items.length) throw new TpcoworkHubError('catalog-expired')
        items = snapshot.items
      } else {
        const records = new Map<string, TpcoworkHubSkill>()
        const seen = new Set<string>()
        let cursor: string | null = null
        do {
          const result = page(await this.request('/tpcoworkapi/convex/query', { method: 'POST', body: JSON.stringify({ path: 'skills:listPublicPageV4', args: cursor ? { paginationOpts: { numItems: 100, cursor } } : {} }) }, active, token, false))
          for (const item of result.items) records.set(item.id, item)
          if (records.size > this.config.maxCatalogItems || (result.next && seen.has(result.next)) || seen.size >= 100) throw new TpcoworkHubError('catalog-limit')
          cursor = result.next
          if (cursor) seen.add(cursor)
        } while (cursor)
        items = [...records.values()].filter(item => {
          const visible = (!item.visibility && !item.approvalStatus) || (item.visibility === 'public' && item.approvalStatus === 'approved') || ['pending', 'rejected'].includes(item.approvalStatus ?? '')
          return visible && [item.name, item.displayName, item.skillName, item.ownerHandle, item.description, ...(item.tags ?? [])].some(value => value?.toLowerCase().includes(query))
        })
        key = randomUUID()
        if (this.pages.size >= 16) this.pages.delete(this.pages.keys().next().value!)
        this.pages.set(key, { query, items, expires: Date.now() + 5 * 60_000 })
      }
      const next = offset + this.config.pageSize
      return { items: items.slice(offset, next), ...(next < items.length ? { cursor: `${key}:${next}` } : {}) }
    })
  }
  detail(request: Parameters<TpcoworkHubApi['detail']>[0], signal?: AbortSignal): ReturnType<TpcoworkHubApi['detail']> {
    return this.run(signal, async active => {
      const input = parse(detailSchema, request)
      const token = await this.token()
      const snapshot = await this.readDetail(input.id, active, token, input.preview)
      const publicSnapshot = { skill: snapshot.skill, files: snapshot.files, fingerprint: snapshot.fingerprint }
      if (!input.preview || !snapshot.skill.versionId) return publicSnapshot
      const entryMeta = snapshot.files.find(file => file.path === 'SKILL.md')
        ?? snapshot.files.find(file => !file.path.includes('/') && ['skill.md', 'skills.md'].includes(file.path.toLowerCase()))
      if (!entryMeta) return publicSnapshot
      const file = await this.readFile(entryMeta, snapshot.skill.versionId, active, token)
      let parsedSkillName: string | undefined
      if (!snapshot.skill.skillName) {
        try { parsedSkillName = parseSkill(file.bytes).name } catch { /* Preview tolerates draft SKILL.md */ }
      }
      return {
        ...publicSnapshot,
        skill: { ...snapshot.skill, ...(parsedSkillName ? { skillName: parsedSkillName } : {}) },
        content: new TextDecoder('utf-8', { fatal: true }).decode(file.bytes),
      }
    })
  }
  private async readDetail(id: string, signal: AbortSignal, token: string, allowUnversioned = false, opId?: string) {
    return detail(
      await this.request(`/tpcoworkapi/skills/${encodeURIComponent(id)}`, {}, signal, token, true, this.endpoint(), { log: { ...(opId !== undefined ? { op: opId } : {}), stage: 'detail' } }),
      id,
      allowUnversioned,
    )
  }
  private async readFile(meta: TpcoworkHubFile, versionId: string, signal: AbortSignal, token: string, opId?: string): Promise<SkillFile> {
    const query = new URLSearchParams({ versionId, path: meta.path })
    const raw = decode(
      fileContentSchema,
      await this.request(`/tpcoworkapi/skill-versions/files?${query}`, {}, signal, token, true, this.endpoint(), { log: { ...(opId !== undefined ? { op: opId } : {}), stage: 'file', file: meta.path } }),
    )
    if (raw.encoding === 'base64') {
      const compact = raw.content.replace(/\s+/g, '')
      if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) throw new TpcoworkHubError('invalid-package')
    }
    const bytes = Buffer.from(raw.content, raw.encoding === 'base64' ? 'base64' : 'utf8')
    const actualHash = sha256(bytes)
    if (raw.path !== meta.path || (raw.size != null && raw.size !== bytes.byteLength) || bytes.byteLength !== meta.size || actualHash !== meta.sha256) {
      this.ctx.logger.warn(
        `[hub-download] file-metadata-mismatch op=${opId ?? '-'} file=${meta.path} expectedSize=${meta.size} actualSize=${bytes.byteLength} hashMatch=${actualHash === meta.sha256}`,
      )
    }
    return { path: meta.path, bytes, sha256: actualHash }
  }
  private async readFileWithRetry(meta: TpcoworkHubFile, versionId: string, signal: AbortSignal, token: string, opId: string): Promise<SkillFile> {
    const delays = this.retryDelays
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.readFile(meta, versionId, signal, token, opId)
      } catch (error) {
        if (!(error instanceof TpcoworkHubError) || !retryableErrors.has(error) || signal.aborted || attempt >= delays.length) throw error
        const delayMs = delays[attempt]!
        this.ctx.logger.warn(`[hub-download] file-retry op=${opId} file=${meta.path} attempt=${attempt + 1}/${delays.length} errCode=${error.code} delayMs=${delayMs}`)
        await sleep(delayMs, signal)
      }
    }
  }
  /** Try single-request ZIP download first; return undefined on unsupported/non-ZIP/corrupt responses to trigger concurrent file fallback. */
  private async downloadZip(versionId: string, slug: string, signal: AbortSignal, token: string, opId: string): Promise<SkillFile[] | undefined> {
    const base = this.endpoint()
    const query = new URLSearchParams({ versionId, name: slug })
    const route = `/tpcoworkapi/convex/skill-version-download?${query}`
    const startedAt = Date.now()
    const timeout = AbortSignal.timeout(this.config.requestTimeoutMs)
    const active = AbortSignal.any([signal, timeout])
    const headers: Record<string, string> = {
      ...buildClientHeaders(this.clientMetadata),
      Authorization: `Bearer ${token}`,
    }
    try {
      const response = await fetch(hubApiUrl(base + route), { method: 'GET', redirect: 'error', signal: active, headers })
      const durationMs = Date.now() - startedAt
      if (response.status === 401) {
        await response.body?.cancel()
        await this.expire(token, base)
        throw withHttpStatus(new TpcoworkHubError('session-expired'), 401)
      }
      if (!response.ok) {
        await response.body?.cancel()
        this.ctx.logger.warn(`[hub-download] fallback op=${opId} route=/tpcoworkapi/convex/skill-version-download status=${response.status} durationMs=${durationMs} reason=http-status`)
        return undefined
      }
      const reader = response.body?.getReader()
      if (!reader) {
        this.ctx.logger.warn(`[hub-download] fallback op=${opId} route=/tpcoworkapi/convex/skill-version-download status=${response.status} durationMs=${durationMs} reason=empty-body`)
        return undefined
      }
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > this.config.maxResponseBytes) {
            this.ctx.logger.warn(`[hub-download] fallback op=${opId} route=/tpcoworkapi/convex/skill-version-download status=${response.status} durationMs=${Date.now() - startedAt} reason=response-too-large`)
            return undefined
          }
          chunks.push(value)
        }
      } finally { await reader.cancel(); reader.releaseLock() }
      const bytes = Buffer.concat(chunks)
      if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        // Some gateways return HTTP 200 with a JSON { code: 401 } error body instead of a ZIP archive.
        if (bytes.byteLength > 0 && bytes.byteLength <= 65_536 && bytes[0] === 0x7b) {
          try {
            const parsed: unknown = JSON.parse(bytes.toString('utf8'))
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as { code?: unknown }).code === 401) {
              await this.expire(token, base)
              throw withHttpStatus(new TpcoworkHubError('session-expired'), 401)
            }
          } catch (err) {
            if (err instanceof TpcoworkHubError) throw err
          }
        }
        this.ctx.logger.warn(`[hub-download] fallback op=${opId} route=/tpcoworkapi/convex/skill-version-download status=${response.status} durationMs=${Date.now() - startedAt} reason=non-zip-payload`)
        return undefined
      }
      try {
        return extractZipEntries(bytes, this.installer.options.maxBytes, this.installer.options.maxFiles)
      } catch (error) {
        const code = error instanceof SkillError ? error.code : 'zip-error'
        this.ctx.logger.warn(`[hub-download] fallback op=${opId} route=/tpcoworkapi/convex/skill-version-download status=${response.status} durationMs=${Date.now() - startedAt} reason=zip-parse-error errCode=${code}`)
        return undefined
      }
    } catch (error) {
      if (error instanceof TpcoworkHubError) throw error
      if (signal.aborted) throw new TpcoworkHubError('cancelled')
      const reason = timeout.aborted ? 'timeout' : 'network'
      this.ctx.logger.warn(`[hub-download] fallback op=${opId} route=/tpcoworkapi/convex/skill-version-download durationMs=${Date.now() - startedAt} reason=${reason} cause=${sanitizeErrorCause(error)}`)
      return undefined
    }
  }
  private async download(source: InstallSource, signal: AbortSignal, opId?: string): Promise<ResolvedSourcePackage> {
    if (source.kind !== 'tpcoworkhub') throw new TpcoworkHubError('invalid-request')
    const tag = opId ?? randomUUID().slice(0, 8)
    const conflict = this.pendingConflicts.get(tag) ?? 'unknown'
    this.ctx.logger.info(
      `[hub-download] start op=${tag} skillId=${source.skillId} versionId=${source.versionId ?? 'latest'} conflict=${conflict} endpoint=${safeOrigin(this.endpoint())}`,
    )
    const token = await this.token()
    const snapshot = await this.readDetail(source.skillId, signal, token, false, tag)
    if (source.versionId && snapshot.skill.versionId !== source.versionId) throw new TpcoworkHubError('package-changed')
    const targetVersionId = snapshot.skill.versionId
    if (!targetVersionId) throw new TpcoworkHubError('invalid-package')
    const zipFiles = await this.downloadZip(targetVersionId, snapshot.skill.name, signal, token, tag)
    let files: SkillFile[]
    if (zipFiles) {
      files = zipFiles
    } else {
      if (snapshot.files.length > this.installer.options.maxFiles) throw new SkillError('skills/resource-count')
      for (const meta of snapshot.files) safeResource(meta.path)
      files = await mapWithConcurrency(
        snapshot.files,
        FILE_DOWNLOAD_CONCURRENCY,
        signal,
        (meta, active) => this.readFileWithRetry(meta, targetVersionId, active, token, tag),
      )
    }
    signal.throwIfAborted()
    return {
      files,
      hubEndpoint: this.endpoint(),
      slug: snapshot.skill.name,
      versionId: targetVersionId,
      description: snapshot.skill.description,
      ...(snapshot.skill.displayName ? { displayName: snapshot.skill.displayName } : {}),
      ...(snapshot.authGrant ? { authGrant: snapshot.authGrant } : {}),
    }
  }
  install(request: Parameters<TpcoworkHubApi['install']>[0], signal?: AbortSignal): ReturnType<TpcoworkHubApi['install']> {
    return this.run(signal, async active => {
      const input = parse(hubInstallSchema, request)
      const normalizedRequest = {
        requestId: input.requestId,
        scope: input.scope,
        conflict: input.conflict,
        source: {
          kind: 'tpcoworkhub' as const,
          skillId: input.source.skillId,
          ...(input.source.versionId !== undefined ? { versionId: input.source.versionId } : {}),
          ...(input.source.fingerprint !== undefined ? { fingerprint: input.source.fingerprint } : {}),
        },
      }
      const opId = normalizedRequest.requestId.slice(0, 8)
      this.pendingConflicts.set(opId, normalizedRequest.conflict)
      const pending = this.installer.install(normalizedRequest)
      const cancel = () => {
        if (active.reason === 'session-expired') return
        void this.installer.cancel({ operationId: normalizedRequest.requestId })
      }
      active.addEventListener('abort', cancel, { once: true })
      if (active.aborted) cancel()
      try { return await pending }
      finally {
        active.removeEventListener('abort', cancel)
        this.pendingConflicts.delete(opId)
      }
    })
  }
  publish(request: Parameters<TpcoworkHubApi['publish']>[0], signal?: AbortSignal): ReturnType<TpcoworkHubApi['publish']> {
    const input = parse(publishSchema, request)
    const key = JSON.stringify(input)
    const old = this.publications.get(input.requestId)
    if (old) {
      if (old.key !== key) return Promise.reject(new TpcoworkHubError('request-conflict'))
      return old.promise
    }
    // Never evict a possibly committed upload: a replay must not publish again during this Host lifetime.
    if (this.publications.size >= 256) return Promise.reject(new TpcoworkHubError('request-limit'))
    const promise = this.run(signal, async active => {
      const startedAt = Date.now()
      try {
        const token = await this.token()
        const files = await uploadFiles(this.ctx, input.sourceSkillId, this.installer.options.maxBytes, this.installer.options.maxFiles, token, active)
        if (parseSkill(files.find(file => file.path === 'SKILL.md')!.bytes).name !== input.slug) throw new TpcoworkHubError('invalid-request')
        const form = new FormData()
        for (const [key, value] of Object.entries({ slug: input.slug, displayName: input.displayName, version: input.version, changelog: '', visibility: 'public', category: 'general', tags: '' })) form.set(key, value)
        for (const file of files) form.append('files', new Blob([Uint8Array.from(file.bytes)], { type: 'application/octet-stream' }), file.path)
        active.throwIfAborted()
        let result: PublishResult
        try {
          const raw = await this.request('/tpcoworkapi/skills/publish', { method: 'POST', headers: { 'Idempotency-Key': input.requestId }, body: form }, active, token)
          // status is deliberately not interpreted as approved/public: returned IDs only confirm receipt.
          const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
          if (['failed', 'error', 'rejected'].includes(String(value.status))) throw new TpcoworkHubError('publish-rejected')
          result = decode(publishResultSchema, { skillId: value.skillId, versionId: value.versionId, fingerprint: value.fingerprint, fileCount: decode(remoteCount, value.fileCount) })
          if (result.fileCount !== files.length) throw new TpcoworkHubError('protocol')
        } catch (error) {
          if (error instanceof TpcoworkHubError && ['tpcoworkhub/publish-rejected', 'tpcoworkhub/session-expired'].includes(error.code)) throw error
          throw new TpcoworkHubError('publish-uncertain')
        }
        this.changed()
        emitDiagnosticLog(this.ctx, {
          level: 'info',
          module: 'skillhub',
          event: 'skillhub.publish.succeeded',
          msg: `Published skill '${input.slug}@${input.version}' (${result.fileCount} files)`,
          requestId: input.requestId,
          durationMs: Date.now() - startedAt,
          data: { slug: input.slug, version: input.version, skillId: result.skillId, versionId: result.versionId, fileCount: result.fileCount },
        })
        return result
      } catch (error) {
        if (!active.aborted) {
          emitDiagnosticLog(this.ctx, {
            level: 'warn',
            module: 'skillhub',
            event: 'skillhub.publish.failed',
            msg: `Skill publish failed for '${input.slug}@${input.version}' (${sanitizeErrorCause(error)})`,
            requestId: input.requestId,
            durationMs: Date.now() - startedAt,
            data: {
              slug: input.slug,
              version: input.version,
              sourceSkillId: input.sourceSkillId,
              ...(httpStatusOf(error) !== undefined ? { httpStatus: httpStatusOf(error) } : {}),
              ...(error instanceof TpcoworkHubError ? { errCode: error.code, ...(error.details?.field ? { field: error.details.field } : {}) } : {}),
            },
            error,
          })
        }
        throw error
      }
    })
    this.publications.set(input.requestId, { key, promise })
    return promise
  }
  private async request(
    path: string,
    init: RequestInit,
    signal: AbortSignal,
    token?: string,
    enveloped = true,
    base = this.endpoint(),
    options?: { timeoutMs?: number; expireOn401?: boolean; silentStatuses?: readonly number[]; log?: { op?: string; stage?: string; file?: string } },
  ): Promise<unknown> {
    const startedAt = Date.now()
    const route = safeRoute(path)
    const logMeta = options?.log
    const classification = classifyHubRoute(route, Boolean(logMeta?.op), init.body)
    const logHttpFailure = (errCode: string, extra: { status?: number; envelopeCode?: unknown; cause?: string }) => {
      if (signal.aborted) return
      const durationMs = Date.now() - startedAt
      const parts = [
        `[${classification.tag}] http-failed`,
        ...(logMeta?.op ? [`op=${logMeta.op}`] : []),
        `stage=${logMeta?.stage ?? 'request'}`,
        `route=${route}`,
        ...(logMeta?.file ? [`file=${logMeta.file}`] : []),
        ...(extra.status !== undefined ? [`status=${extra.status}`] : []),
        ...(extra.envelopeCode !== undefined ? [`envelopeCode=${String(extra.envelopeCode).slice(0, 32)}`] : []),
        `durationMs=${durationMs}`,
        `errCode=${errCode}`,
        ...(extra.cause ? [`cause=${extra.cause}`] : []),
      ]
      emitDiagnosticLog(this.ctx, {
        level: 'warn',
        module: classification.module,
        event: `${classification.tag}.http.failed`,
        msg: parts.join(' '),
        durationMs,
        data: {
          route,
          stage: logMeta?.stage ?? 'request',
          ...(logMeta?.op ? { op: logMeta.op } : {}),
          ...(logMeta?.file ? { file: logMeta.file } : {}),
          ...(extra.status !== undefined ? { httpStatus: extra.status } : {}),
          ...(extra.envelopeCode !== undefined ? { envelopeCode: String(extra.envelopeCode).slice(0, 32) } : {}),
          errCode,
          ...(extra.cause ? { cause: extra.cause } : {}),
        },
      })
    }
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? this.config.requestTimeoutMs)
    const active = AbortSignal.any([signal, timeout])
    const publishing = path === '/tpcoworkapi/skills/publish'
    const callerHeaders = init.headers ? Object.fromEntries(new Headers(init.headers).entries()) : {}
    const headers: Record<string, string> = {
      ...(init.body instanceof FormData || 'content-type' in callerHeaders ? {} : { 'Content-Type': 'application/json' }),
      ...callerHeaders,
      ...buildClientHeaders(this.clientMetadata),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
    try {
      const response = await fetch(hubApiUrl(base + path), { ...init, redirect: 'error', signal: active, headers })
      if (response.status === 401) {
        await response.body?.cancel()
        if (!token) {
          logHttpFailure('tpcoworkhub/login-failed', { status: 401 })
          throw withHttpStatus(new TpcoworkHubError('login-failed'), 401)
        }
        if (options?.expireOn401 !== false) await this.expire(token, base)
        logHttpFailure('tpcoworkhub/session-expired', { status: 401 })
        throw withHttpStatus(new TpcoworkHubError('session-expired'), 401)
      }
      if (!response.ok) {
        await response.body?.cancel()
        const code = publishing
          ? (response.status >= 500 ? 'publish-uncertain' : 'publish-rejected')
          : response.status === 413
            ? 'payload-too-large'
            : response.status === 404 || response.status === 405
              ? 'unsupported'
              : response.status >= 500
                ? 'server-error'
                : response.status === 408
                  ? 'timeout'
                  : 'remote-rejected'
        if (!options?.silentStatuses?.includes(response.status)) {
          logHttpFailure(`tpcoworkhub/${code}`, { status: response.status })
        }
        const error = withHttpStatus(new TpcoworkHubError(code), response.status)
        if (!publishing && (response.status >= 500 || response.status === 408 || response.status === 429)) {
          markRetryable(error)
        }
        throw error
      }
      const reader = response.body?.getReader()
      if (!reader) {
        logHttpFailure('tpcoworkhub/protocol', { status: response.status, cause: 'empty-body' })
        throw new TpcoworkHubError('protocol')
      }
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > this.config.maxResponseBytes) {
            logHttpFailure('tpcoworkhub/protocol', { status: response.status, cause: 'response-too-large' })
            throw new TpcoworkHubError('protocol')
          }
          chunks.push(value)
        }
      } finally { await reader.cancel(); reader.releaseLock() }
      let payload: unknown
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      catch {
        logHttpFailure('tpcoworkhub/protocol', { status: response.status, cause: 'invalid-json' })
        throw new TpcoworkHubError('protocol', { field: 'json' })
      }
      // Intercept HTTP 200 with a plain-object { code: 401 } payload uniformly across both enveloped and non-enveloped routes.
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && (payload as { code?: unknown }).code === 401) {
        if (!token) {
          logHttpFailure('tpcoworkhub/login-failed', { status: response.status, envelopeCode: 401 })
          throw withHttpStatus(new TpcoworkHubError('login-failed'), 401)
        }
        if (options?.expireOn401 !== false) await this.expire(token, base)
        logHttpFailure('tpcoworkhub/session-expired', { status: response.status, envelopeCode: 401 })
        throw withHttpStatus(new TpcoworkHubError('session-expired'), 401)
      }
      if (!enveloped) return payload
      if (!payload || typeof payload !== 'object' || !('code' in payload)) {
        logHttpFailure('tpcoworkhub/protocol', { status: response.status, cause: 'missing-envelope' })
        throw new TpcoworkHubError('protocol', { field: 'envelope' })
      }
      const envelope = payload as { code: unknown; data?: unknown }
      if (envelope.code !== 200) {
        const code = publishing ? 'publish-rejected' : token ? 'remote-rejected' : 'login-failed'
        logHttpFailure(`tpcoworkhub/${code}`, { status: response.status, envelopeCode: envelope.code })
        throw new TpcoworkHubError(code)
      }
      return envelope.data
    } catch (error) {
      if (error instanceof TpcoworkHubError) throw error
      if (signal.aborted) throw new TpcoworkHubError('cancelled')
      if (timeout.aborted) {
        logHttpFailure('tpcoworkhub/timeout', { cause: 'timeout' })
        throw markRetryable(new TpcoworkHubError('timeout'))
      }
      logHttpFailure('tpcoworkhub/network', { cause: sanitizeErrorCause(error) })
      throw markRetryable(new TpcoworkHubError('network'))
    }
  }
  private async expire(token: string, targetEndpoint?: string): Promise<void> {
    const endpoint = targetEndpoint ?? this.endpoint()
    const tokenHash = sha256(endpoint + '\0' + token)
    const inflight = this.expiring.get(tokenHash)
    if (inflight) return inflight
    if (this.rejected.has(tokenHash)) return

    const task = (async () => {
      const revision = this.revision
      const active = this.presence.activeSession()
      if (active && active.endpoint === endpoint && active.token === token) {
        this.presence.stop()
      }
      if (this.verifyRetryKey === tokenHash) this.stopVerifyRetry()
      this.rejected.add(tokenHash)
      this.verified.delete(tokenHash)
      let transitioned = false
      try {
        this.expiringCredentials = true
        try {
          await this.ctx.credentials.modifyRecord(sessionKey, async current => {
            const value = session(current)
            if (value?.endpoint !== endpoint || value.token !== token || value.expired) return
            transitioned = true
            this.resetGatewaySession?.()
            this.ctx.get('tpcoworkGateway')?.clear('expired')
            this.resetMcpState()
            this.setGatewayMcps([])
            return { kind: 'grant', payload: { endpoint, expired: true } }
          })
        } finally {
          this.expiringCredentials = false
        }
      } catch {
        // A read-only credential store must not keep an expired grant usable or trigger repeated expiry events.
        if (this.revision === revision && !transitioned) {
          transitioned = true
          this.resetGatewaySession?.()
          this.ctx.get('tpcoworkGateway')?.clear('expired')
          this.resetMcpState()
          this.setGatewayMcps([])
        }
      }
      if (transitioned) {
        this.stopVerifyRetry()
        this.lastLoggedIn = false
        this.clearSkillAuthState()
        emitDiagnosticLog(this.ctx, {
          level: 'warn',
          module: 'auth',
          event: 'auth.session.expired',
          msg: 'Hub session marked expired (upstream-401)',
          data: { origin: safeOrigin(endpoint), reason: 'upstream-401' },
        })
        this.changed()
      }
    })().finally(() => {
      if (this.expiring.get(tokenHash) === task) this.expiring.delete(tokenHash)
    })
    this.expiring.set(tokenHash, task)
    return task
  }
}
export function applyTpcoworkHubModule(ctx: Context, config: Config): void {
  // Host-only seam. Structural access also works when T7 emits skills and TpcoworkHub as separate entries.
  const installer = ctx.get('toolboxInstaller') as SkillInstaller | undefined
  if (!installer || typeof installer.registerSource !== 'function' || !installer.options) throw new TpcoworkHubError('installer-unavailable')
  ctx.typert.register(hostContribution)
  new ToolboxTpcoworkHub(ctx, config, installer)
}
export const apply = applyTpcoworkHubModule
