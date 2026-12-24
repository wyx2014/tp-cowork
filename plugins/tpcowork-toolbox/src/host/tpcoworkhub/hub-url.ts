const TEST_HUB_ORIGIN = 'http://isptest.tpasset.com:54905'
const PRODUCTION_HUB_ORIGIN = 'https://isp.tpasset.com'
const API_PREFIX = '/tpcoworkapi'

/** Explicit allowlist of normalized HTTPS unified SSO portal URLs used by protocol-based desktop sign-in. */
export const ALLOWED_SSO_PORTAL_URLS = new Set([
  'https://login.test.cntaiping.com',
  'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
])

/** Format constraint shared by Host and Desktop native handoff-code validation (base64url, 32-128 chars). */
export const HANDOFF_CODE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

/** Canonicalize an SSO portal URL while preserving its path and removing at most one trailing slash. */
export function normalizeSsoPortalUrl(url: URL): string {
  const pathname = url.pathname === '/' ? '' : url.pathname.replace(/\/$/u, '')
  return `${url.origin}${pathname}`
}

/** Whether `url` may serve as the TP Cowork Hub address (login page and API).
 * HTTPS is always accepted. Plain HTTP is accepted only on this machine (localhost) or a private intranet address
 * (10/8, 172.16/12, 192.168/16), plus the explicitly configured HTTP test deployment. */
export function allowedHubUrl(url: URL): boolean {
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  if (url.protocol !== 'http:') return false
  // This test deployment explicitly uses HTTP; keep its exception scoped to the exact origin and port.
  if (url.origin === TEST_HUB_ORIGIN) return true
  const host = url.hostname
  if (['localhost', '127.0.0.1', '[::1]'].includes(host)) return true
  const octets = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/u.exec(host)
  if (!octets) return false
  const [a, b] = [Number(octets[1]), Number(octets[2])]
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** Whether `url` is an explicitly allowlisted HTTPS unified SSO portal address for protocol-based sign-in. */
export function allowedSsoPortalUrl(url: URL): boolean {
  if (url.username || url.password) return false
  if (url.protocol !== 'https:') return false
  if (url.search || url.hash) return false
  return ALLOWED_SSO_PORTAL_URLS.has(normalizeSsoPortalUrl(url))
}

/** The test and production gateways strip one leading API prefix before routing to SkillHub. */
export function hubApiUrl(input: string): string {
  const url = new URL(input)
  if (url.origin !== TEST_HUB_ORIGIN && url.origin !== PRODUCTION_HUB_ORIGIN) return input
  if (!url.pathname.startsWith(`${API_PREFIX}/`)
    || url.pathname.startsWith(`${API_PREFIX}${API_PREFIX}/`)) return input
  url.pathname = API_PREFIX + url.pathname
  return url.href
}
