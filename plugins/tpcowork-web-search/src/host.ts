/**
 * Host-only entry for `@tpcowork/dsh-web-search`.
 * Registers the SkillHub-proxied `tpcowork-hub` search provider on `ctx.web`
 * and migrates legacy persisted `web.searchProvider` / `web.fetchProvider` values.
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
  DEFAULT_HUB_SEARCH_MAX_RESULTS,
  DEFAULT_HUB_SEARCH_TIMEOUT_MS,
  HUB_SEARCH_ERROR_MESSAGES,
  HUB_SEARCH_PROVIDER_ID,
  HUB_SESSION_CREDENTIAL_KEY,
  HUB_WEB_SEARCH_PATH,
  HubWebSearchProvider,
  LEGACY_FETCH_PROVIDERS,
  LEGACY_SEARCH_PROVIDERS,
  isSafeServerMessage,
  mapHubSearchResponse,
  readHubSession,
  resolveHubSearchUrl,
} from './hub-provider.ts'
export type { HubSearchSession, HubWebSearchProviderOptions } from './hub-provider.ts'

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
  ctx.web.registerSearchProvider(new HubWebSearchProvider({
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
  }))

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
