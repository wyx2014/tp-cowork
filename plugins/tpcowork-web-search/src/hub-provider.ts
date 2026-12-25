/**
 * SkillHub-configured, client-direct web search provider (`id: 'tpcowork-hub'`).
 * Fetches `{ enabled, primary, providers }` from `GET /tpcoworkapi/web-search/config` into process
 * memory only (never disk, credentials store, or logs), then calls Bocha / Baidu Qianfan directly
 * from the desktop client with automatic primary-to-backup failover.
 */
import { credentialKey, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
} from '@deepseek-ai/dsh-web'
import { allowedHubUrl, hubApiUrl } from '../../tpcowork-toolbox/src/host/tpcoworkhub/hub-url.ts'
import {
  readBoundedErrorSummary,
  REQUEST_ID_HEADER,
  resolveClientRequestId,
  resolveResponseRequestId,
} from '../../tpcowork-toolbox/src/host/tpcoworkhub/request-trace.ts'
import {
  DEFAULT_HUB_SEARCH_MAX_RESULTS,
  DEFAULT_PROVIDER_SEARCH_TIMEOUT_MS,
  DirectProviderError,
  asNonEmptyTrimmedString,
  executeDirectProviderSearch,
  formatTransportFailureReason,
  parseHubWebSearchConfig,
  type DirectSearchProviderConfig,
  type DirectSearchProviderId,
  type HubWebSearchConfig,
} from './direct-providers.ts'

export {
  BOCHA_PROVIDER_ID,
  DEFAULT_HUB_SEARCH_MAX_RESULTS,
  DEFAULT_PROVIDER_SEARCH_TIMEOUT_MS,
  DirectProviderError,
  QIANFAN_MAX_QUERY_CODE_POINTS,
  QIANFAN_PROVIDER_ID,
  executeDirectProviderSearch,
  formatTransportFailureReason,
  isAllowedHttpUrl,
  mapBochaResponse,
  mapQianfanResponse,
  normalizeBochaUrl,
  normalizeDirectProviderUrl,
  normalizeQianfanUrl,
  parseHubWebSearchConfig,
  truncateByCodePoints,
} from './direct-providers.ts'
export type {
  DirectSearchExecutionOptions,
  DirectSearchProviderConfig,
  DirectSearchProviderId,
  HubWebSearchConfig,
} from './direct-providers.ts'

export const HUB_SEARCH_PROVIDER_ID = 'tpcowork-hub'
export const HUB_WEB_SEARCH_CONFIG_PATH = '/tpcoworkapi/web-search/config'
export const HUB_SESSION_CREDENTIAL_KEY = credentialKey('toolbox-tpcoworkhub', 'session')
export const DEFAULT_HUB_CONFIG_TIMEOUT_MS = 10_000
export const DEFAULT_HUB_CONFIG_CACHE_TTL_MS = 5 * 60_000
export const DEFAULT_AUTH_REFRESH_MIN_AGE_MS = 10_000

export const LEGACY_SEARCH_PROVIDERS = new Set([
  'deepseek-official',
  'deepseek-search-api',
  'bocha',
  'baidu',
])
export const LEGACY_FETCH_PROVIDERS = new Set(['deepseek-fetch-api'])

export const HUB_SEARCH_ERROR_MESSAGES = {
  auth: '请先登录 TP Cowork 后再使用网页搜索。',
  rateLimited: '当前网页搜索请求较多，请稍后再试。',
  unavailable: '网页搜索服务暂未开启，请联系管理员。',
  generic: '网页搜索暂时不可用，请稍后再试。',
  aborted: '网页搜索已取消。',
} as const

const USER_AGENT = 'tpcowork-web-search/0.1.0'

export interface HubSearchSession {
  readonly endpoint: string
  readonly token: string
}

export interface HubSearchDiagnosticEvent {
  readonly stage: 'config_fetch' | 'provider_search'
  readonly provider?: DirectSearchProviderId
  readonly reason: string
  readonly requestId?: string
  readonly traceId?: string
  readonly serverCode?: string
  readonly serverMsg?: string
  readonly durationMs: number
  readonly failingOver: boolean
}

export interface HubWebSearchProviderOptions {
  readonly resolveSession: () => Promise<HubSearchSession | undefined>
  readonly configTimeoutMs?: number
  readonly providerTimeoutMs?: number
  readonly configCacheTtlMs?: number
  readonly authRefreshMinAgeMs?: number
  readonly userAgent?: string
  readonly now?: () => number
  readonly logWarn?: (message: string, event: HubSearchDiagnosticEvent) => void
}

interface CachedHubConfig {
  readonly key: string
  readonly config: HubWebSearchConfig
  readonly fetchedAt: number
}

interface InFlightConfigRequest {
  readonly key: string
  readonly force: boolean
  readonly controller: AbortController
  waiters: number
  promise: Promise<CachedHubConfig>
}

/**
 * Parse the stored `toolbox-tpcoworkhub/session` grant record.
 * Matches `tpcoworkhub/index.ts`, where the live bearer string is stored in `payload.token`.
 */
export function readHubSession(
  record: CredentialRecord | undefined,
  defaultEndpoint?: string,
): HubSearchSession | undefined {
  if (record?.kind !== 'grant' || !record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
    return undefined
  }
  const payload = record.payload as Record<string, unknown>
  if (payload.expired === true) return undefined
  const token = asNonEmptyTrimmedString(payload.token)
  if (token === undefined) return undefined
  const endpoint = asNonEmptyTrimmedString(payload.endpoint) ?? asNonEmptyTrimmedString(defaultEndpoint)
  if (endpoint === undefined) return undefined
  return { endpoint, token }
}

/** Build the SkillHub config URL using the shared gateway prefix helper without duplicating `/tpcoworkapi`. */
export function resolveHubConfigUrl(endpoint: string): string {
  const normalized = endpoint.trim().replace(/\/+$/u, '')
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
  }
  if (parsed.search || parsed.hash || !allowedHubUrl(parsed)) {
    throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
  }
  return hubApiUrl(`${normalized}${HUB_WEB_SEARCH_CONFIG_PATH}`)
}

/** Render a strictly credential-free single-line diagnostic warning for Host logs. */
export function formatDiagnosticLogMessage(event: HubSearchDiagnosticEvent): string {
  const parts = [
    'tpcowork-web-search:',
    `stage=${event.stage}`,
    ...(event.provider !== undefined ? [`provider=${event.provider}`] : []),
    `reason=${event.reason}`,
    ...(event.requestId !== undefined ? [`requestId=${event.requestId}`] : []),
    ...(event.traceId !== undefined && event.traceId !== event.requestId ? [`traceId=${event.traceId}`] : []),
    `durationMs=${String(Math.max(0, Math.round(event.durationMs)))}`,
    `failingOver=${String(event.failingOver)}`,
    ...(event.serverCode !== undefined ? [`serverCode=${event.serverCode}`] : []),
    ...(event.serverMsg !== undefined ? [`serverMsg=${JSON.stringify(event.serverMsg)}`] : []),
  ]
  return parts.join(' ')
}

function providerFingerprint(provider: DirectSearchProviderConfig): string {
  return `${provider.id}\0${provider.baseUrl}\0${provider.apiKey}`
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    return Promise.reject(new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason }))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export class HubWebSearchProvider implements WebSearchProvider {
  readonly id = HUB_SEARCH_PROVIDER_ID
  private readonly configTimeoutMs: number
  private readonly providerTimeoutMs: number
  private readonly configCacheTtlMs: number
  private readonly authRefreshMinAgeMs: number
  private readonly userAgent: string
  private readonly now: () => number
  private readonly logWarn: ((message: string, event: HubSearchDiagnosticEvent) => void) | undefined

  private activeSessionKey: string | undefined
  private cache: CachedHubConfig | undefined
  private inFlight: InFlightConfigRequest | undefined

  constructor(private readonly options: HubWebSearchProviderOptions) {
    this.configTimeoutMs = options.configTimeoutMs ?? DEFAULT_HUB_CONFIG_TIMEOUT_MS
    this.providerTimeoutMs = options.providerTimeoutMs ?? DEFAULT_PROVIDER_SEARCH_TIMEOUT_MS
    this.configCacheTtlMs = options.configCacheTtlMs ?? DEFAULT_HUB_CONFIG_CACHE_TTL_MS
    this.authRefreshMinAgeMs = options.authRefreshMinAgeMs ?? DEFAULT_AUTH_REFRESH_MIN_AGE_MS
    this.userAgent = options.userAgent ?? USER_AGENT
    this.now = options.now ?? (() => Date.now())
    this.logWarn = options.logWarn
  }

  /** Always report usable so `ctx.web` routes searches here and returns a clear Chinese sign-in prompt when logged out. */
  available(): boolean {
    return true
  }

  /** Purge all cached search provider keys from memory immediately (e.g. on logout, 401, account switch, or dispose). */
  clearCache(): void {
    this.activeSessionKey = undefined
    this.cache = undefined
    if (this.inFlight !== undefined) {
      const stale = this.inFlight
      this.inFlight = undefined
      stale.controller.abort()
    }
  }

  private emitWarn(event: HubSearchDiagnosticEvent): void {
    if (!this.logWarn) return
    try {
      this.logWarn(formatDiagnosticLogMessage(event), event)
    } catch {
      // Diagnostic logging must never interrupt search execution.
    }
  }

  private async fetchConfigFromHub(
    session: HubSearchSession,
    cacheKey: string,
    abortSignal: AbortSignal,
  ): Promise<CachedHubConfig> {
    const url = resolveHubConfigUrl(session.endpoint)
    const startedAt = this.now()
    const clientReqId = resolveClientRequestId()
    const timeoutController = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      timeoutController.abort()
    }, this.configTimeoutMs)
    const combinedSignal = AbortSignal.any([abortSignal, timeoutController.signal])

    let response: Response
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${session.token}`,
          accept: 'application/json',
          'user-agent': this.userAgent,
          [REQUEST_ID_HEADER]: clientReqId,
        },
        redirect: 'error',
        signal: combinedSignal,
      })
    } catch (error) {
      clearTimeout(timer)
      if (abortSignal.aborted) {
        throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: abortSignal.reason })
      }
      this.emitWarn({
        stage: 'config_fetch',
        reason: formatTransportFailureReason(error, timedOut),
        requestId: clientReqId,
        durationMs: Math.max(0, this.now() - startedAt),
        failingOver: false,
      })
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
    }

    try {
      const trace = resolveResponseRequestId(response, clientReqId, [session.token])
      if (!response.ok) {
        const status = response.status
        const summary = await readBoundedErrorSummary(response, [session.token])
        const effectiveReqId = trace.serverReqId ?? summary.serverBodyRequestId ?? clientReqId
        const traceId = summary.serverTraceId ?? trace.headerTraceId
        this.emitWarn({
          stage: 'config_fetch',
          reason: `http_${String(status)}`,
          requestId: effectiveReqId,
          ...(traceId !== undefined ? { traceId } : {}),
          ...(summary.serverCode !== undefined ? { serverCode: summary.serverCode } : {}),
          ...(summary.serverMsg !== undefined ? { serverMsg: summary.serverMsg } : {}),
          durationMs: Math.max(0, this.now() - startedAt),
          failingOver: false,
        })
        if (status === 401) {
          this.clearCache()
          throw new WebError(HUB_SEARCH_ERROR_MESSAGES.auth, 'WEB_MISSING_CREDENTIAL')
        }
        if (status === 429) {
          throw new WebError(HUB_SEARCH_ERROR_MESSAGES.rateLimited, 'WEB_PROVIDER_ERROR')
        }
        if (status === 503) {
          throw new WebError(HUB_SEARCH_ERROR_MESSAGES.unavailable, 'WEB_PROVIDER_ERROR')
        }
        throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        if (abortSignal.aborted) {
          throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: abortSignal.reason })
        }
        this.emitWarn({
          stage: 'config_fetch',
          reason: timedOut ? 'timeout' : 'invalid_json',
          requestId: trace.effectiveReqId,
          ...(trace.headerTraceId !== undefined ? { traceId: trace.headerTraceId } : {}),
          durationMs: Math.max(0, this.now() - startedAt),
          failingOver: false,
        })
        throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
      }

      let config: HubWebSearchConfig
      try {
        config = parseHubWebSearchConfig(payload)
      } catch (error) {
        const reason = error instanceof DirectProviderError ? error.reason : 'invalid_payload'
        this.emitWarn({
          stage: 'config_fetch',
          reason,
          requestId: trace.effectiveReqId,
          ...(trace.headerTraceId !== undefined ? { traceId: trace.headerTraceId } : {}),
          durationMs: Math.max(0, this.now() - startedAt),
          failingOver: false,
        })
        throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
      }

      const cached: CachedHubConfig = {
        key: cacheKey,
        config,
        fetchedAt: this.now(),
      }
      if (this.activeSessionKey === cacheKey) {
        this.cache = cached
      }
      return cached
    } finally {
      clearTimeout(timer)
    }
  }

  private async acquireConfig(
    session: HubSearchSession,
    signal: AbortSignal | undefined,
    options: { readonly force: boolean; readonly staleFetchedAt?: number },
  ): Promise<{ readonly cached: CachedHubConfig; readonly fromCache: boolean }> {
    const cacheKey = `${session.endpoint}\0${session.token}`
    const currentNow = this.now()

    if (this.cache !== undefined && this.cache.key !== cacheKey) {
      this.cache = undefined
    }
    if (!options.force && this.cache !== undefined && this.cache.key === cacheKey) {
      if (currentNow - this.cache.fetchedAt < this.configCacheTtlMs) {
        return { cached: this.cache, fromCache: true }
      }
      this.cache = undefined
    }
    if (
      options.force
      && options.staleFetchedAt !== undefined
      && this.cache !== undefined
      && this.cache.key === cacheKey
      && this.cache.fetchedAt > options.staleFetchedAt
      && currentNow - this.cache.fetchedAt < this.configCacheTtlMs
    ) {
      return { cached: this.cache, fromCache: false }
    }

    let entry = this.inFlight
    const canReuseInFlight =
      entry !== undefined
      && entry.key === cacheKey
      && (!options.force || entry.force)

    if (!canReuseInFlight) {
      const controller = new AbortController()
      const created: InFlightConfigRequest = {
        key: cacheKey,
        force: options.force,
        controller,
        waiters: 0,
        promise: Promise.resolve() as unknown as Promise<CachedHubConfig>,
      }
      created.promise = this.fetchConfigFromHub(session, cacheKey, controller.signal).finally(() => {
        if (this.inFlight === created) this.inFlight = undefined
      })
      void created.promise.catch(() => undefined)
      this.inFlight = created
      entry = created
    }

    entry!.waiters += 1
    try {
      const cached = await raceWithSignal(entry!.promise, signal)
      return { cached, fromCache: false }
    } finally {
      entry!.waiters -= 1
      if (entry!.waiters === 0 && this.inFlight === entry) {
        this.inFlight = undefined
        entry!.controller.abort()
      }
    }
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (signal?.aborted) {
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason })
    }
    const session = await this.options.resolveSession()
    if (signal?.aborted) {
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason })
    }
    if (!session) {
      this.clearCache()
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.auth, 'WEB_MISSING_CREDENTIAL')
    }

    const cacheKey = `${session.endpoint}\0${session.token}`
    if (this.activeSessionKey !== undefined && this.activeSessionKey !== cacheKey) {
      this.cache = undefined
    }
    this.activeSessionKey = cacheKey

    const initial = await this.acquireConfig(session, signal, { force: false })
    let activeCached = initial.cached
    let usedCachedConfig = initial.fromCache
    let hasForcedRefresh = false

    if (!activeCached.config.enabled || activeCached.config.providers.length === 0) {
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.unavailable, 'WEB_PROVIDER_ERROR')
    }

    const attemptedFingerprints = new Set<string>()
    let failedAttempts = 0
    let rateLimitedAttempts = 0
    let queue: DirectSearchProviderConfig[] = [...activeCached.config.providers]

    while (queue.length > 0) {
      if (signal?.aborted) {
        throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason })
      }
      const provider = queue.shift()!
      const fingerprint = providerFingerprint(provider)
      if (attemptedFingerprints.has(fingerprint)) continue
      attemptedFingerprints.add(fingerprint)

      const providerStart = this.now()
      try {
        return await executeDirectProviderSearch(
          provider,
          {
            query: request.query,
            maxResults: request.maxResults ?? DEFAULT_HUB_SEARCH_MAX_RESULTS,
          },
          { timeoutMs: this.providerTimeoutMs, userAgent: this.userAgent },
          signal,
        )
      } catch (error) {
        if (signal?.aborted) {
          throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason })
        }
        const durationMs = Math.max(0, this.now() - providerStart)
        const failure = error instanceof DirectProviderError
          ? error
          : new DirectProviderError({ reason: formatTransportFailureReason(error, false) })
        failedAttempts += 1
        if (failure.isRateLimited) rateLimitedAttempts += 1

        const canRefreshForAuth =
          failure.isAuthError
          && usedCachedConfig
          && !hasForcedRefresh
          && this.now() - activeCached.fetchedAt >= this.authRefreshMinAgeMs

        if (canRefreshForAuth) {
          hasForcedRefresh = true
          try {
            const refreshed = await this.acquireConfig(session, signal, {
              force: true,
              staleFetchedAt: activeCached.fetchedAt,
            })
            activeCached = refreshed.cached
            usedCachedConfig = false
            if (!activeCached.config.enabled || activeCached.config.providers.length === 0) {
              this.emitWarn({
                stage: 'provider_search',
                provider: provider.id,
                reason: failure.reason,
                durationMs,
                failingOver: false,
              })
              throw new WebError(HUB_SEARCH_ERROR_MESSAGES.unavailable, 'WEB_PROVIDER_ERROR')
            }
            queue = activeCached.config.providers.filter(
              candidate => !attemptedFingerprints.has(providerFingerprint(candidate)),
            )
          } catch (refreshError) {
            if (
              refreshError instanceof WebError
              && (refreshError.code === 'WEB_ABORTED'
                || refreshError.code === 'WEB_MISSING_CREDENTIAL'
                || refreshError.message === HUB_SEARCH_ERROR_MESSAGES.unavailable)
            ) {
              throw refreshError
            }
            // Transient SkillHub config refresh errors were already logged; continue failing over to remaining providers.
          }
        }

        const hasNext = queue.some(candidate => !attemptedFingerprints.has(providerFingerprint(candidate)))
        this.emitWarn({
          stage: 'provider_search',
          provider: provider.id,
          reason: failure.reason,
          durationMs,
          failingOver: hasNext,
        })
      }
    }

    if (failedAttempts > 0 && rateLimitedAttempts === failedAttempts) {
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.rateLimited, 'WEB_PROVIDER_ERROR')
    }
    throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
  }
}
