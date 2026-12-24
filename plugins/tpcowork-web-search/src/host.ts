/**
 * Host-only entry for `@tpcowork/dsh-web-search`.
 * Registers the `tpcowork-hub` search provider on `ctx.web`, which loads search provider
 * configuration from SkillHub into memory and calls Bocha / Baidu Qianfan directly with failover,
 * while migrating legacy persisted `web.searchProvider` / `web.fetchProvider` values.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-credentials'
import type { SettingsPathOp } from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-web'
import {
  HUB_SEARCH_PROVIDER_ID,
  HUB_SESSION_CREDENTIAL_KEY,
  HubWebSearchProvider,
  LEGACY_FETCH_PROVIDERS,
  LEGACY_SEARCH_PROVIDERS,
  readHubSession,
} from './hub-provider.ts'

export {
  BOCHA_PROVIDER_ID,
  DEFAULT_AUTH_REFRESH_MIN_AGE_MS,
  DEFAULT_HUB_CONFIG_CACHE_TTL_MS,
  DEFAULT_HUB_CONFIG_TIMEOUT_MS,
  DEFAULT_HUB_SEARCH_MAX_RESULTS,
  DEFAULT_PROVIDER_SEARCH_TIMEOUT_MS,
  DirectProviderError,
  HUB_SEARCH_ERROR_MESSAGES,
  HUB_SEARCH_PROVIDER_ID,
  HUB_SESSION_CREDENTIAL_KEY,
  HUB_WEB_SEARCH_CONFIG_PATH,
  HubWebSearchProvider,
  LEGACY_FETCH_PROVIDERS,
  LEGACY_SEARCH_PROVIDERS,
  QIANFAN_MAX_QUERY_CODE_POINTS,
  QIANFAN_PROVIDER_ID,
  executeDirectProviderSearch,
  formatDiagnosticLogMessage,
  formatTransportFailureReason,
  isAllowedHttpUrl,
  mapBochaResponse,
  mapQianfanResponse,
  normalizeBochaUrl,
  normalizeDirectProviderUrl,
  normalizeQianfanUrl,
  parseHubWebSearchConfig,
  readHubSession,
  resolveHubConfigUrl,
  truncateByCodePoints,
} from './hub-provider.ts'
export type {
  DirectSearchExecutionOptions,
  DirectSearchProviderConfig,
  DirectSearchProviderId,
  HubSearchDiagnosticEvent,
  HubSearchSession,
  HubWebSearchConfig,
  HubWebSearchProviderOptions,
} from './hub-provider.ts'

declare const __TPCOWORK_HUB_ENDPOINT__: string | undefined

/** Fallback SkillHub origin baked in at build time from `hub-environments.json` and `TPCOWORK_HUB_ENV`. */
export const DEFAULT_HUB_ENDPOINT: string | undefined =
  typeof __TPCOWORK_HUB_ENDPOINT__ === 'string' && __TPCOWORK_HUB_ENDPOINT__.trim().length > 0
    ? __TPCOWORK_HUB_ENDPOINT__.trim()
    : undefined

export const name = 'tpcowork-web-search'
export const inject = ['web']

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function isSettingsConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'SETTINGS_CONFLICT'
}

/**
 * Compute path ops to migrate retired persisted `web` provider selections to `tpcowork-hub` / `http`.
 * Leaves unrelated fields untouched.
 */
export function buildLegacyWebMigrationOps(userSection: unknown, resolvedValue: unknown): SettingsPathOp[] {
  const user = asPlainRecord(userSection)
  const resolved = asPlainRecord(resolvedValue)
  const currentSearch = user?.searchProvider ?? resolved?.searchProvider
  const currentFetch = user?.fetchProvider ?? resolved?.fetchProvider
  const ops: SettingsPathOp[] = []
  if (typeof currentSearch === 'string' && LEGACY_SEARCH_PROVIDERS.has(currentSearch)) {
    ops.push({ op: 'set', path: ['searchProvider'], value: HUB_SEARCH_PROVIDER_ID })
  }
  if (typeof currentFetch === 'string' && LEGACY_FETCH_PROVIDERS.has(currentFetch)) {
    ops.push({ op: 'set', path: ['fetchProvider'], value: 'http' })
  }
  return ops
}

/** Reset retired persisted `web` provider overrides when `ctx.settings` is served. */
export async function migrateLegacyWebSettings(ctx: Context): Promise<boolean> {
  const settings = ctx.get('settings')
  if (settings === undefined) return false
  for (let attempt = 0; attempt < 2; attempt++) {
    const descriptor = settings.describe().find(row => row.ns === 'web')
    if (descriptor === undefined) return false
    const ops = buildLegacyWebMigrationOps(descriptor.user, descriptor.value)
    if (ops.length === 0) return false
    try {
      await settings.mutate('web', ops, descriptor.revision)
      return true
    } catch (error) {
      if (attempt === 0 && isSettingsConflict(error)) continue
      ctx.logger?.warn('tpcowork-web-search: failed to migrate legacy web settings')
      return false
    }
  }
  return false
}

export function apply(ctx: Context): void {
  const provider = new HubWebSearchProvider({
    resolveSession: async () => {
      const credentials = ctx.get('credentials')
      if (credentials === undefined) return undefined
      try {
        const record = await credentials.readRecord(HUB_SESSION_CREDENTIAL_KEY)
        return readHubSession(record, DEFAULT_HUB_ENDPOINT)
      } catch {
        return undefined
      }
    },
    logWarn: message => {
      ctx.logger?.warn?.(message)
    },
  })

  ctx.web.registerSearchProvider(provider)

  const disposeSessionListener = typeof ctx.on === 'function'
    ? (ctx.on as (event: string, listener: (key: string) => void) => () => void)('credentials/record-updated', key => {
        if (key === HUB_SESSION_CREDENTIAL_KEY) provider.clearCache()
      })
    : undefined

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposeSessionListener?.()
      provider.clearCache()
    })
  }

  ctx.inject(['settings'], scope => {
    let disposed = false
    scope.effect(() => () => { disposed = true })
    const loader = (scope.root as { loader?: { await?: () => Promise<void> } } | undefined)?.loader
    const ready = typeof loader?.await === 'function' ? loader.await() : Promise.resolve()
    void ready
      .then(async () => {
        if (disposed) return
        await migrateLegacyWebSettings(scope)
      })
      .catch(() => {
        if (!disposed) scope.logger?.warn('tpcowork-web-search: skipped legacy web settings migration')
      })
  })
}
