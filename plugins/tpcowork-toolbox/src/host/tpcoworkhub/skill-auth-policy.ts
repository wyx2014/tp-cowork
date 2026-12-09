/**
 * Client-side enterprise allowlist and target matching for SkillHub-authenticated skill calls.
 * Enforces strict URL normalization, private-only HTTP rules, wildcard host safety, and least-privilege
 * intersection with each skill's declared `metadata.auth.targets`.
 */
import { z } from 'zod'
import { hubApiUrl } from './hub-url.ts'

export type SkillAuthScheme = 'https' | 'http'
export type SkillAuthInjectMode = 'header' | 'query' | 'jsonBody'
export type SkillAuthTokenForm = 'bearer' | 'raw'

export interface SkillAuthTargetRule {
  id: string
  label: string
  schemes: Array<SkillAuthScheme>
  /** Exact hostname/IP or wildcard `*.example.com` with at least two suffix labels. */
  hostPattern: string
  /** Optional explicit port list; omitted defaults to 443 for https and 80 for http. */
  ports?: number[]
  pathPrefixes: string[]
  inject: Array<SkillAuthInjectMode>
  tokenForms: Array<SkillAuthTokenForm>
  enabled: boolean
}

export interface ClientSkillAuthPolicy {
  version: number
  revision: string
  targets: SkillAuthTargetRule[]
  revokedVersionIds: string[]
}

export interface SkillAuthManifest {
  mode: 'hub-token'
  targets: string[]
  inject?: SkillAuthInjectMode[] | undefined
  reason?: string | undefined
}

export type TargetDenyCode =
  | 'bad-url'
  | 'http-not-allowed'
  | 'target-not-allowed'
  | 'declared-target-mismatch'

export type TargetMatchResult =
  | {
    allowed: true
    rule: SkillAuthTargetRule
    normalizedUrl: string
    effectivePort: number
    matchedPathPrefix: string
    isHubTarget: boolean
  }
  | {
    allowed: false
    code: TargetDenyCode
    reason: string
  }

const MAX_URL_LENGTH = 8192
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u
const IPV6_BRACKETED = /^\[[0-9a-f:]+\]$/iu
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/iu

const schemeSchema = z.enum(['https', 'http'])
const injectModeSchema = z.enum(['header', 'query', 'jsonBody'])
const tokenFormSchema = z.enum(['bearer', 'raw'])

/** Return the effective TCP port for an HTTP(S) URL. */
export function effectivePortOf(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === 'https:' ? 443 : 80
}

/** Parse and validate an IPv4 address into four 0..255 octets, or undefined if not IPv4. */
function parseIpv4(host: string): [number, number, number, number] | undefined {
  const match = IPV4_PATTERN.exec(host)
  if (!match) return undefined
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as [number, number, number, number]
  if (octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined
  return octets
}

/** True when `hostname` is loopback (`localhost`, `127.0.0.0/8`, `::1`) or RFC1918 private IPv4. */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  if (normalized === 'localhost' || normalized === '::1') return true
  const octets = parseIpv4(normalized)
  if (!octets) return false
  const [a, b] = octets
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/**
 * Plain HTTP is permitted only for loopback, RFC1918 private IPv4 addresses, or the explicitly configured
 * active HTTP Hub host (e.g. intranet test deployment `isptest.tpasset.com`). Never arbitrary public HTTP.
 */
export function isAllowedHttpHost(hostname: string, activeHubEndpoint?: string): boolean {
  if (isPrivateOrLoopbackHost(hostname)) return true
  if (!activeHubEndpoint) return false
  try {
    const hub = new URL(activeHubEndpoint)
    return hub.protocol === 'http:' && hub.hostname.toLowerCase() === hostname.trim().toLowerCase()
  } catch {
    return false
  }
}

/** Validate a hostPattern: exact hostname/IP or `*.suffix` with >= 2 valid DNS labels (rejects `*`, `*.com`). */
export function normalizeHostPattern(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed.length > 253) return undefined
  if (IPV6_BRACKETED.test(trimmed)) return trimmed
  if (/[\s/:@?#\\]/u.test(trimmed)) return undefined
  if (trimmed.startsWith('*.')) {
    const suffix = trimmed.slice(2)
    if (!suffix || suffix.includes('*')) return undefined
    if (parseIpv4(suffix) || IPV6_BRACKETED.test(suffix)) return undefined
    const labels = suffix.split('.')
    if (labels.length < 2) return undefined
    if (labels.some(label => !DNS_LABEL.test(label))) return undefined
    return `*.${suffix}`
  }
  if (trimmed.includes('*')) return undefined
  if (parseIpv4(trimmed)) return trimmed
  const clean = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed
  const labels = clean.split('.')
  if (!labels.length || labels.some(label => !DNS_LABEL.test(label))) return undefined
  return clean
}

/** Normalize a rule path prefix; rejects empty, non-root, backslash, query/hash, and dot/encoded traversal. */
export function normalizePathPrefix(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || !trimmed.startsWith('/')) return undefined
  if (trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#') || /[\u0000-\u001f\s]/u.test(trimmed)) return undefined
  if (ENCODED_TRAVERSAL.test(trimmed)) return undefined
  const segments = trimmed.split('/')
  if (segments.some(segment => segment === '.' || segment === '..')) return undefined
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/u, '') || '/'
}

/** Segment-safe path prefix check (`/api/oa` matches `/api/oa` and `/api/oa/x`, never `/api/oa-evil`). */
export function pathMatchesPrefix(pathname: string, normalizedPrefix: string): boolean {
  if (normalizedPrefix === '/') return pathname.startsWith('/')
  return pathname === normalizedPrefix || pathname.startsWith(normalizedPrefix + '/')
}

/** Match a parsed URL hostname against a normalized host pattern (`exact` or `*.suffix`). */
export function matchHostPattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/u, '')
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2)
    return host.endsWith('.' + suffix) && host.length > suffix.length + 1
  }
  return host === pattern
}

/** Strict URL parsing rejecting control chars, userinfo, backslashes, and raw or percent-encoded path traversal. */
export function parseSafeHttpUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; code: 'bad-url'; reason: string } {
  if (typeof rawUrl !== 'string') return { ok: false, code: 'bad-url', reason: 'Target URL must be a string.' }
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, code: 'bad-url', reason: 'Target URL is empty or exceeds maximum allowed length.' }
  }
  if (/[\u0000-\u001f\u007f\s]/u.test(trimmed)) {
    return { ok: false, code: 'bad-url', reason: 'Target URL contains invalid whitespace or control characters.' }
  }
  const beforeQueryOrHash = trimmed.split(/[?#]/u, 1)[0] ?? ''
  if (beforeQueryOrHash.includes('\\')) {
    return { ok: false, code: 'bad-url', reason: 'Target URL must not contain backslashes.' }
  }
  const schemeEnd = beforeQueryOrHash.indexOf('://')
  if (schemeEnd <= 0) {
    return { ok: false, code: 'bad-url', reason: 'Target URL must include an explicit http:// or https:// scheme.' }
  }
  const afterScheme = beforeQueryOrHash.slice(schemeEnd + 3)
  const pathStart = afterScheme.indexOf('/')
  const authority = pathStart >= 0 ? afterScheme.slice(0, pathStart) : afterScheme
  if (authority.includes('@')) {
    return { ok: false, code: 'bad-url', reason: 'Target URL must not contain userinfo credentials.' }
  }
  const rawPath = pathStart >= 0 ? afterScheme.slice(pathStart) : '/'
  if (ENCODED_TRAVERSAL.test(rawPath)) {
    return { ok: false, code: 'bad-url', reason: 'Target URL path contains forbidden percent-encoded traversal characters.' }
  }
  if (rawPath.split('/').some(segment => segment === '.' || segment === '..')) {
    return { ok: false, code: 'bad-url', reason: 'Target URL path contains forbidden dot segments.' }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false, code: 'bad-url', reason: 'Target URL could not be parsed.' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, code: 'bad-url', reason: 'Target URL scheme must be http or https.' }
  }
  if (url.username || url.password) {
    return { ok: false, code: 'bad-url', reason: 'Target URL must not contain userinfo credentials.' }
  }
  url.hash = ''
  return { ok: true, url }
}

const rawRuleSchema = z.object({
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(200),
  schemes: z.array(schemeSchema).min(1),
  hostPattern: z.string().min(1).max(253),
  ports: z.array(z.number().int().min(1).max(65535)).optional(),
  pathPrefixes: z.array(z.string().min(1).max(1024)).min(1),
  inject: z.array(injectModeSchema).min(1),
  tokenForms: z.array(tokenFormSchema).min(1),
  enabled: z.boolean(),
})

/** Normalize and validate one target rule; returns undefined when invalid. */
export function parseSkillAuthTargetRule(raw: unknown): SkillAuthTargetRule | undefined {
  const parsed = rawRuleSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const hostPattern = normalizeHostPattern(parsed.data.hostPattern)
  if (!hostPattern) return undefined
  const pathPrefixes: string[] = []
  for (const prefix of parsed.data.pathPrefixes) {
    const normalized = normalizePathPrefix(prefix)
    if (!normalized) return undefined
    if (!pathPrefixes.includes(normalized)) pathPrefixes.push(normalized)
  }
  if (!pathPrefixes.length) return undefined
  const schemes = [...new Set(parsed.data.schemes)]
  const inject = [...new Set(parsed.data.inject)]
  const tokenForms = [...new Set(parsed.data.tokenForms)]
  const ports = parsed.data.ports?.length ? [...new Set(parsed.data.ports)] : undefined
  return {
    id: parsed.data.id,
    label: parsed.data.label,
    schemes,
    hostPattern,
    ...(ports ? { ports } : {}),
    pathPrefixes,
    inject,
    tokenForms,
    enabled: parsed.data.enabled,
  }
}

/** Validate the optional `skillAuth` payload returned by `GET /tpcoworkapi/client-config`. */
export function parseClientSkillAuthPolicy(raw: unknown): ClientSkillAuthPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const version = typeof obj.version === 'number' && Number.isInteger(obj.version) && obj.version >= 1 ? obj.version : undefined
  const revision = typeof obj.revision === 'string' && obj.revision.trim().length > 0 ? obj.revision.trim() : undefined
  if (version === undefined || revision === undefined) return undefined
  if (!Array.isArray(obj.targets)) return undefined
  const targets: SkillAuthTargetRule[] = []
  const seenIds = new Set<string>()
  for (const item of obj.targets) {
    const rule = parseSkillAuthTargetRule(item)
    if (!rule || seenIds.has(rule.id)) continue
    seenIds.add(rule.id)
    targets.push(rule)
  }
  const revokedVersionIds = Array.isArray(obj.revokedVersionIds)
    ? [...new Set(obj.revokedVersionIds.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map(v => v.trim()))]
    : []
  return { version, revision, targets, revokedVersionIds }
}

/** Parse and validate `metadata.auth` from `SKILL.md` frontmatter or a SkillHub `authManifest` value. */
export function parseSkillAuthManifest(raw: unknown): SkillAuthManifest | undefined {
  let candidate: unknown = raw
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim()
    if (!trimmed) return undefined
    try { candidate = JSON.parse(trimmed) } catch { return undefined }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined
  const record = candidate as Record<string, unknown>
  // Accept either `{ auth: { ... } }` (full frontmatter metadata) or `{ mode: 'hub-token', ... }` directly.
  const auth = 'mode' in record ? record : (record.auth && typeof record.auth === 'object' && !Array.isArray(record.auth) ? record.auth as Record<string, unknown> : undefined)
  if (!auth || auth.mode !== 'hub-token') return undefined
  if (!Array.isArray(auth.targets) || auth.targets.length === 0) return undefined
  const targets: string[] = []
  for (const rawTarget of auth.targets) {
    if (typeof rawTarget !== 'string') return undefined
    const checked = parseSafeHttpUrl(rawTarget)
    if (!checked.ok || checked.url.search || checked.url.hash) return undefined
    const normalizedPath = normalizePathPrefix(checked.url.pathname)
    if (!normalizedPath) return undefined
    const normalized = `${checked.url.origin}${normalizedPath === '/' ? '/' : normalizedPath}`
    if (!targets.includes(normalized)) targets.push(normalized)
  }
  let inject: SkillAuthInjectMode[] = ['header']
  if (auth.inject !== undefined && auth.inject !== null) {
    if (!Array.isArray(auth.inject) || auth.inject.length === 0) return undefined
    const parsedInject: SkillAuthInjectMode[] = []
    for (const mode of auth.inject) {
      const result = injectModeSchema.safeParse(mode)
      if (!result.success) return undefined
      if (!parsedInject.includes(result.data)) parsedInject.push(result.data)
    }
    inject = parsedInject
  }
  let reason: string | undefined
  if (auth.reason !== undefined) {
    if (typeof auth.reason !== 'string') return undefined
    const trimmed = auth.reason.trim()
    if (trimmed.length > 500) return undefined
    if (trimmed) reason = trimmed
  }
  return {
    mode: 'hub-token',
    targets,
    inject,
    ...(reason ? { reason } : {}),
  }
}

/** Check whether `url` falls within a single declared target URL prefix. */
export function urlMatchesDeclaredTarget(url: URL, declaredTarget: string): boolean {
  const checked = parseSafeHttpUrl(declaredTarget)
  if (!checked.ok) return false
  const target = checked.url
  if (url.protocol !== target.protocol) return false
  if (url.hostname.toLowerCase() !== target.hostname.toLowerCase()) return false
  if (effectivePortOf(url) !== effectivePortOf(target)) return false
  const prefix = normalizePathPrefix(target.pathname)
  if (!prefix) return false
  return pathMatchesPrefix(url.pathname, prefix)
}

/**
 * Compute the least-privilege intersection of multiple skill target-prefix arrays.
 * Returns `undefined` if no skill declared target restrictions; returns an array (possibly empty
 * when skills have disjoint scopes) when at least one skill declared targets.
 */
export function intersectDeclaredTargets(targetSets: readonly (readonly string[])[]): string[] | undefined {
  const nonEmpty = targetSets.filter(set => set.length > 0)
  if (nonEmpty.length === 0) return undefined
  if (nonEmpty.length === 1) return [...nonEmpty[0]!]
  const candidates = [...new Set(nonEmpty.flat())]
  const result: string[] = []
  for (const candidate of candidates) {
    const parsed = parseSafeHttpUrl(candidate)
    if (!parsed.ok) continue
    const coveredByAll = nonEmpty.every(set => set.some(prefix => urlMatchesDeclaredTarget(parsed.url, prefix)))
    if (coveredByAll) result.push(candidate)
  }
  return result
}

/** Build a target rule from a static URL base (built-in `hub` or legacy `tpcoworkhub.apis` entry). */
export function ruleFromStaticBase(id: string, label: string, baseUrl: string): SkillAuthTargetRule | undefined {
  const checked = parseSafeHttpUrl(baseUrl)
  if (!checked.ok || checked.url.search || checked.url.hash) return undefined
  const hostPattern = normalizeHostPattern(checked.url.hostname)
  const pathPrefix = normalizePathPrefix(checked.url.pathname)
  if (!hostPattern || !pathPrefix) return undefined
  const scheme: SkillAuthScheme = checked.url.protocol === 'https:' ? 'https' : 'http'
  return {
    id,
    label,
    schemes: [scheme],
    hostPattern,
    ports: [effectivePortOf(checked.url)],
    pathPrefixes: [pathPrefix],
    inject: ['header'],
    tokenForms: ['bearer'],
    enabled: true,
  }
}

export interface EffectivePolicyOptions {
  activeHubEndpoint?: string | undefined
  staticApis?: ReadonlyMap<string, string> | undefined
}

export interface MatchTargetOptions {
  declaredTargets?: readonly string[] | undefined
  activeHubEndpoint?: string | undefined
}

/**
 * Match `rawUrl` against the effective allowlist policy (and optional skill `declaredTargets` intersection).
 */
export function matchAllowedTarget(
  rawUrl: string,
  rules: readonly SkillAuthTargetRule[],
  options: MatchTargetOptions = {},
): TargetMatchResult {
  const parsed = parseSafeHttpUrl(rawUrl)
  if (!parsed.ok) return { allowed: false, code: parsed.code, reason: parsed.reason }
  const url = parsed.url
  const scheme: SkillAuthScheme = url.protocol === 'https:' ? 'https' : 'http'
  const port = effectivePortOf(url)

  if (scheme === 'http' && !isAllowedHttpHost(url.hostname, options.activeHubEndpoint)) {
    return {
      allowed: false,
      code: 'http-not-allowed',
      reason: `Plain HTTP is only allowed for loopback, RFC1918 intranet IPs, or the configured HTTP test Hub (blocked host: ${url.hostname}).`,
    }
  }

  let matchedRule: SkillAuthTargetRule | undefined
  let matchedPathPrefix = '/'
  for (const rule of rules) {
    if (!rule.enabled) continue
    if (!rule.schemes.includes(scheme)) continue
    if (!matchHostPattern(url.hostname, rule.hostPattern)) continue
    const allowedPorts = rule.ports && rule.ports.length > 0 ? rule.ports : [scheme === 'https' ? 443 : 80]
    if (!allowedPorts.includes(port)) continue
    let bestPrefix: string | undefined
    for (const rawPrefix of rule.pathPrefixes) {
      const prefix = normalizePathPrefix(rawPrefix)
      if (!prefix) continue
      if (pathMatchesPrefix(url.pathname, prefix)) {
        if (bestPrefix === undefined || prefix.length > bestPrefix.length) bestPrefix = prefix
      }
    }
    if (bestPrefix !== undefined) {
      matchedRule = rule
      matchedPathPrefix = bestPrefix
      break
    }
  }

  if (!matchedRule) {
    return {
      allowed: false,
      code: 'target-not-allowed',
      reason: `Target ${url.origin}${url.pathname} is not in the enterprise Skill Auth allowlist.`,
    }
  }

  if (options.declaredTargets !== undefined) {
    const withinDeclared = options.declaredTargets.some(prefix => urlMatchesDeclaredTarget(url, prefix))
    if (!withinDeclared) {
      return {
        allowed: false,
        code: 'declared-target-mismatch',
        reason: `Target ${url.origin}${url.pathname} is outside the active skill's declared metadata.auth.targets scope.`,
      }
    }
  }

  let isHubTarget = false
  if (options.activeHubEndpoint) {
    try {
      const hub = new URL(options.activeHubEndpoint)
      isHubTarget = hub.origin.toLowerCase() === url.origin.toLowerCase()
    } catch { /* ignore */ }
  }

  const normalizedUrl = isHubTarget ? hubApiUrl(url.href) : url.href
  return {
    allowed: true,
    rule: matchedRule,
    normalizedUrl,
    effectivePort: port,
    matchedPathPrefix,
    isHubTarget,
  }
}

/** Host-side in-memory store for the latest SkillHub `skillAuth` policy. Cleared immediately on logout/expiry. */
export class SkillAuthPolicyStore {
  private policy: ClientSkillAuthPolicy | undefined
  private sessionTag: string | undefined
  private updatedAt = 0

  update(rawPolicy: unknown, sessionTag?: string): boolean {
    if (rawPolicy === undefined || rawPolicy === null) {
      this.policy = undefined
      this.sessionTag = sessionTag
      this.updatedAt = Date.now()
      return false
    }
    const parsed = parseClientSkillAuthPolicy(rawPolicy)
    if (!parsed) return false
    this.policy = parsed
    this.sessionTag = sessionTag
    this.updatedAt = Date.now()
    return true
  }

  clear(): void {
    this.policy = undefined
    this.sessionTag = undefined
    this.updatedAt = 0
  }

  current(): ClientSkillAuthPolicy | undefined {
    return this.policy
  }

  revision(): string | undefined {
    return this.policy?.revision
  }

  lastUpdatedAt(): number {
    return this.updatedAt
  }

  matchesSession(sessionTag: string | undefined): boolean {
    return this.sessionTag !== undefined && this.sessionTag === sessionTag && this.updatedAt > 0
  }

  revokedVersionIds(): readonly string[] {
    return this.policy?.revokedVersionIds ?? []
  }

  isRevoked(versionId: string | undefined): boolean {
    if (!versionId) return false
    return this.policy?.revokedVersionIds.includes(versionId) ?? false
  }

  /**
   * Merge dynamic enterprise allowlist targets (highest priority, richer inject rules)
   * with legacy static `tpcoworkhub.apis` entries and the built-in active Hub origin.
   */
  effectiveRules(options: EffectivePolicyOptions = {}): SkillAuthTargetRule[] {
    const rules: SkillAuthTargetRule[] = []
    const seenIds = new Set<string>()
    for (const rule of this.policy?.targets ?? []) {
      if (!rule.enabled || seenIds.has(rule.id)) continue
      seenIds.add(rule.id)
      rules.push(rule)
    }
    if (options.staticApis) {
      for (const [name, base] of options.staticApis) {
        if (name === 'hub') continue
        const id = `static:${name}`
        if (seenIds.has(id)) continue
        const rule = ruleFromStaticBase(id, `内部接口 (${name})`, base)
        if (rule) {
          seenIds.add(id)
          rules.push(rule)
        }
      }
    }
    if (options.activeHubEndpoint) {
      const id = 'builtin:hub'
      if (!seenIds.has(id)) {
        const rule = ruleFromStaticBase(id, 'TP Cowork Hub', options.activeHubEndpoint)
        if (rule) {
          // Hub origin supports all paths under `/` on its origin.
          rules.push({ ...rule, pathPrefixes: ['/'] })
        }
      }
    }
    return rules
  }
}
