/**
 * Which TP Cowork Hub a build talks to. `hub-environments.json` lists one address per environment; the toolbox build
 * reads `TPCOWORK_HUB_ENV` and bakes the chosen address (and optional unified SSO portal URL) into the Host, so an
 * installer always uses its own Hub and no address is written into user profiles. Local runs (`npm run dev`) default
 * to `local`, installers to `test`.
 */
import type { TpcoworkHubBrowserAuthMode, TpcoworkHubLoginChannel } from '../../contracts/tpcoworkhub.ts'
import { allowedHubUrl, allowedSsoPortalUrl } from './hub-url.ts'

export const HUB_ENVIRONMENTS = ['local', 'test', 'production'] as const
export type HubEnvironment = typeof HUB_ENVIRONMENTS[number]

export interface ResolvedHubEnvironment {
  environment: HubEnvironment
  endpoint: string
  outsourceEndpoint?: string
  ssoPortalUrl?: string
}

function parseHubOrigin(value: unknown, environment: HubEnvironment, label: string = environment): string {
  if (typeof value !== 'string' || !value) throw new Error(`hub-environments.json has no Hub address for "${label}"; fill it in before building for this environment`)
  let url: URL
  try { url = new URL(value) } catch { throw new Error(`hub-environments.json: "${label}" is not a URL: ${value}`) }
  if (url.search || url.hash || url.pathname !== '/' || !allowedHubUrl(url)) {
    throw new Error(`hub-environments.json: "${label}" must be an HTTPS address, or HTTP on this machine or a private intranet address, with no path: ${value}`)
  }
  return url.origin
}

function parseSsoPortalUrl(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`hub-environments.json: "${label}" must be a non-empty URL string`)
  }
  let url: URL
  try { url = new URL(value) } catch { throw new Error(`hub-environments.json: "${label}" is not a URL: ${value}`) }
  if (url.search || url.hash || !allowedSsoPortalUrl(url)) {
    throw new Error(`hub-environments.json: "${label}" must be an allowlisted HTTPS SSO portal address without query or fragment: ${value}`)
  }
  return url.pathname === '/' ? url.origin : url.href.replace(/\/+$/, '')
}

/**
 * @param table - Contents of `hub-environments.json`.
 * @param name - Requested environment; an unset value selects `fallback`.
 * @returns The environment, its Hub address(es), and optional unified SSO portal URL without trailing slashes.
 */
export function resolveHubEnvironment(
  table: unknown,
  name: string | undefined,
  fallback: HubEnvironment = 'local',
): ResolvedHubEnvironment {
  const environment = (name?.trim() || fallback) as HubEnvironment
  if (!HUB_ENVIRONMENTS.includes(environment)) throw new Error(`TPCOWORK_HUB_ENV must be ${HUB_ENVIRONMENTS.join(', ')}; got "${String(name)}"`)
  const entry = table && typeof table === 'object' ? (table as Record<string, unknown>)[environment] : undefined
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>
    const endpoint = parseHubOrigin(record.internal, environment, `${environment}.internal`)
    const outsource = record.outsource === undefined ? endpoint : parseHubOrigin(record.outsource, environment, `${environment}.outsource`)
    const ssoPortalUrl = record.ssoPortalUrl === undefined ? undefined : parseSsoPortalUrl(record.ssoPortalUrl, `${environment}.ssoPortalUrl`)
    return {
      environment,
      endpoint,
      ...(outsource !== endpoint ? { outsourceEndpoint: outsource } : {}),
      ...(ssoPortalUrl !== undefined ? { ssoPortalUrl } : {}),
    }
  }
  return { environment, endpoint: parseHubOrigin(entry, environment) }
}

/**
 * Resolve the desktop browser sign-in URL and mode.
 * Unified SSO portal (`protocol`) applies only when the build configures an allowlisted portal URL,
 * the active channel is `internal`, and no profile `endpointOverride` points to a different Hub.
 */
export function resolveBrowserAuthTarget(params: {
  loginEndpoint: string
  defaultEndpoint: string
  loginChannel: TpcoworkHubLoginChannel
  endpointOverride: string
  ssoPortalUrl: string
  timeoutMs: number
}): { loginUrl: string; timeoutMs: number; mode: TpcoworkHubBrowserAuthMode } {
  const portal = params.ssoPortalUrl.trim()
  const hasDifferentOverride = params.endpointOverride.trim().length > 0 && params.loginEndpoint !== params.defaultEndpoint
  if (portal && params.loginChannel === 'internal' && !hasDifferentOverride) {
    let url: URL | undefined
    try { url = new URL(portal) } catch { url = undefined }
    if (url && !url.search && !url.hash && allowedSsoPortalUrl(url)) {
      return {
        loginUrl: url.pathname === '/' ? url.origin : url.href.replace(/\/+$/, ''),
        timeoutMs: params.timeoutMs,
        mode: 'protocol',
      }
    }
  }
  return {
    loginUrl: params.loginEndpoint + '/tp-cowork/desktop/authorize',
    timeoutMs: params.timeoutMs,
    mode: 'loopback',
  }
}
