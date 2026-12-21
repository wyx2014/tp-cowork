import { z } from 'zod'
import { maskSecrets } from '../../../../tpcowork-diagnostics/src/mask-secrets.ts'
import { sanitizeUrlForLog } from '../../../../tpcowork-diagnostics/src/logger.ts'

export type GatewayMcpAuthMode = 'none' | 'fixed' | 'hub-token'

export interface GatewayMcpHubTokenBinding {
  target: 'header' | 'query'
  key: string
  format: 'bearer' | 'raw'
}

export type HubMcpTokenBinding = GatewayMcpHubTokenBinding

export interface HubMcpServerEntry {
  name: string
  displayName: string
  description?: string | null
  protocolType: 'streamableHttp'
  endpoint: string
  authMode: GatewayMcpAuthMode
  headers?: Record<string, string>
  query?: Record<string, string>
  hubTokenBindings?: HubMcpTokenBinding[]
  timeoutSeconds?: number
  roles?: string[] | null
}

export interface HubMcpCatalogResponse {
  managed: boolean
  revision?: string
  servers: HubMcpServerEntry[]
}

export interface ParsedSkillHubMcpCatalog {
  managed: boolean
  revision?: string
  servers: GatewayMcpConnection[]
}

export const DEFAULT_HUB_TOKEN_BINDINGS: readonly GatewayMcpHubTokenBinding[] = [
  { target: 'header', key: 'Authorization', format: 'bearer' },
]

/**
 * One authorized MCP server reached directly from the desktop Host. The upstream query
 * parameters, headers and live token bindings carry credentials, so they stay in Host memory
 * and are never part of a definition, a public catalog entry or a log line.
 */
export interface GatewayMcpConnection {
  /** The server name (SkillHub or New API); also the preferred catalog id. */
  name: string
  endpoint: string
  label: string
  description?: string
  query: Readonly<Record<string, string>>
  headers: Readonly<Record<string, string>>
  authMode?: GatewayMcpAuthMode
  hubTokenBindings?: readonly GatewayMcpHubTokenBinding[]
  source?: 'skillhub' | 'new-api'
  timeoutSeconds?: number
  /** Optional normalized lowercase role tags (e.g. `['finance_suite']`) assigned by SkillHub. */
  roles?: readonly string[]
  /** Optional local expiry timestamp (ms). Defaults to Infinity when omitted (server-driven revocation). */
  expiresAt?: number
}

/** Normalize role slugs: trim, lowercase, drop empty entries, deduplicate, and sort ascending. */
export function normalizeMcpRoles(roles: readonly string[] | null | undefined): string[] {
  if (!roles?.length) return []
  const unique = new Set<string>()
  for (const raw of roles) {
    const normalized = raw.trim().toLowerCase()
    if (normalized) unique.add(normalized)
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const skillHubName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
const headerName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/)
const headerValue = z.string().max(8192).refine(value => !/[\r\n\0]/.test(value))
const queryName = z.string().min(1).max(128)
const queryValue = z.string().max(8192)
const hubTokenBindingSchema = z.discriminatedUnion('target', [
  z.object({ target: z.literal('header'), key: headerName, format: z.enum(['bearer', 'raw']) }).strict(),
  z.object({ target: z.literal('query'), key: queryName, format: z.enum(['bearer', 'raw']) }).strict(),
])
const skillHubServerSchema = z.object({
  name: skillHubName,
  displayName: z.string().max(120).nullish(),
  description: z.string().max(2000).nullish(),
  protocolType: z.literal('streamableHttp'),
  endpoint: z.string().min(1).max(2048),
  authMode: z.enum(['none', 'fixed', 'hub-token']),
  headers: z.record(headerName, headerValue).nullish(),
  query: z.record(queryName, queryValue).nullish(),
  hubTokenBindings: z.array(hubTokenBindingSchema).max(16).nullish(),
  timeoutSeconds: z.number().int().min(1).max(600).nullish(),
  roles: z.array(z.string().max(64)).max(32).nullish(),
}).passthrough()
const myServers = z.object({ success: z.literal(true), data: z.array(z.object({ name: identifier, protocol_type: z.string() }).passthrough()) })
const directConfig = z.object({ success: z.literal(true), data: z.object({
  name: identifier,
  display_name: z.string().trim().min(1).max(120),
  endpoint: z.string().min(1).max(2048),
  protocol_type: z.literal('streamableHttp'),
  query: z.record(queryName, queryValue).optional(),
  headers: z.record(headerName, headerValue).optional(),
  // Gateways that predate the generic contract returned Juyuan's credential as `token`.
  token: z.string().min(1).max(512).optional(),
}) })
const JUYUAN = new Set(['juyuan_api', 'juyuan'])

export type GatewayMcpLogCallback = (
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  msg: string,
  data?: Record<string, unknown>,
  error?: unknown,
) => void

export interface LoadGatewayMcpOptions {
  /** Called for a server that was skipped; the reason never contains credentials. */
  skipped?: (name: string, reason: string) => void
  /** Structured diagnostic sink for gateway listing and direct-config requests. */
  log?: GatewayMcpLogCallback
}

function safeReason(error: unknown): string {
  if (error instanceof Error) {
    const clean = maskSecrets(error.message).replace(/\s+/gu, ' ').trim().slice(0, 160)
    return clean ? `${error.name}: ${clean}` : error.name
  }
  return maskSecrets(String(error)).slice(0, 160)
}

function gatewayRoot(baseURL: string): URL | undefined {
  const root = new URL(baseURL)
  if (!/\/v1\/?$/.test(root.pathname)) return
  root.pathname = root.pathname.replace(/\/v1\/?$/, '/')
  return root
}

async function request(root: URL, path: string, apiKey: string, signal: AbortSignal): Promise<Response> {
  return fetch(new URL(path, root), {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    signal, redirect: 'error', cache: 'no-store',
  })
}

/** Names this key may use. A gateway without the listing endpoint can only offer Juyuan. */
async function authorizedNames(root: URL, apiKey: string, signal: AbortSignal, log?: GatewayMcpLogCallback): Promise<string[]> {
  const path = 'api/mcp/my-servers'
  const url = sanitizeUrlForLog(new URL(path, root))
  const startedAt = Date.now()
  let response: Response
  try {
    response = await request(root, path, apiKey, signal)
  } catch (error) {
    if (!signal.aborted) {
      log?.('warn', 'mcp.gateway.list_failed', 'Gateway MCP listing request failed.', { url, durationMs: Date.now() - startedAt }, error)
    }
    throw error
  }
  const durationMs = Date.now() - startedAt
  if (response.status === 404) { await response.body?.cancel(); return [...JUYUAN] }
  if (!response.ok) {
    await response.body?.cancel()
    log?.('warn', 'mcp.gateway.list_failed', `Gateway MCP listing failed with HTTP ${String(response.status)}.`, { url, httpStatus: response.status, durationMs })
    throw new Error(`Gateway MCP catalog was unavailable (HTTP ${String(response.status)})`)
  }
  try {
    return myServers.parse(await response.json()).data.filter(row => row.protocol_type === 'streamableHttp').map(row => row.name)
  } catch (error) {
    log?.('warn', 'mcp.gateway.list_invalid', 'Gateway MCP listing returned invalid JSON or schema.', { url, httpStatus: response.status, durationMs }, error)
    throw error
  }
}

async function loadOne(root: URL, name: string, apiKey: string, expiresAt: number, signal: AbortSignal, log?: GatewayMcpLogCallback): Promise<GatewayMcpConnection | undefined> {
  const path = `api/mcp/my-servers/${encodeURIComponent(name)}/direct-config`
  const url = sanitizeUrlForLog(new URL(path, root))
  const startedAt = Date.now()
  let response: Response
  try {
    response = await request(root, path, apiKey, signal)
  } catch (error) {
    if (!signal.aborted) {
      log?.('warn', 'mcp.gateway.direct_config_failed', `Gateway MCP direct-config request failed for '${name}'.`, { serverName: name, url, durationMs: Date.now() - startedAt }, error)
    }
    throw error
  }
  const durationMs = Date.now() - startedAt
  if (response.status === 403 || response.status === 404) { await response.body?.cancel(); return }
  if (!response.ok) {
    await response.body?.cancel()
    log?.('warn', 'mcp.gateway.direct_config_failed', `Gateway MCP direct-config failed for '${name}' with HTTP ${String(response.status)}.`, { serverName: name, url, httpStatus: response.status, durationMs })
    throw new Error(`Gateway MCP configuration was unavailable (HTTP ${String(response.status)})`)
  }
  const { data } = directConfig.parse(await response.json())
  if (data.name !== name) throw new Error('Gateway MCP configuration did not match the requested service')
  const endpointUrl = new URL(data.endpoint)
  if (!['http:', 'https:'].includes(endpointUrl.protocol) || endpointUrl.username || endpointUrl.password || endpointUrl.search || endpointUrl.hash) {
    throw new Error('Gateway MCP endpoint was unsupported')
  }
  const query = data.query ?? (data.token && JUYUAN.has(name) ? { token: data.token } : {})
  return { name, endpoint: endpointUrl.toString(), label: data.display_name, query, headers: data.headers ?? {}, expiresAt }
}

/**
 * Loads every streamableHttp MCP server the personal key is authorized for. A server whose
 * configuration cannot be loaded is skipped so one bad entry cannot hide the others; a
 * failure to list the servers at all rejects.
 */
export async function loadGatewayMcps(baseURL: string, apiKey: string, expiresAt: number | undefined, signal: AbortSignal, options: LoadGatewayMcpOptions = {}): Promise<GatewayMcpConnection[]> {
  const root = gatewayRoot(baseURL)
  if (!root) return []
  const effectiveExpiresAt = expiresAt ?? Infinity
  const names = [...new Set(await authorizedNames(root, apiKey, signal, options.log))]
  const settled = await Promise.allSettled(names.map(name => loadOne(root, name, apiKey, effectiveExpiresAt, signal, options.log)))
  signal.throwIfAborted()
  const connections: GatewayMcpConnection[] = []
  settled.forEach((result, index) => {
    const serverName = names[index]!
    if (result.status === 'fulfilled') {
      if (result.value) connections.push(result.value)
    } else {
      const reason = safeReason(result.reason)
      options.log?.('warn', 'mcp.gateway.server_load_failed', `Gateway MCP '${serverName}' failed to load: ${reason}.`, { serverName, reason }, result.reason)
      options.skipped?.(serverName, reason)
    }
  })
  return connections
}

function skipSkillHubEntry(
  rawEntry: unknown,
  index: number,
  reason: string,
  options: LoadGatewayMcpOptions,
): void {
  const rawName = rawEntry && typeof rawEntry === 'object' && typeof (rawEntry as { name?: unknown }).name === 'string'
    ? (rawEntry as { name: string }).name.slice(0, 64)
    : `#${String(index)}`
  const cleanReason = maskSecrets(reason).replace(/\s+/gu, ' ').trim().slice(0, 160)
  options.log?.('warn', 'mcp.skillhub.server_skipped', `SkillHub MCP '${rawName}' was skipped: ${cleanReason}.`, { serverName: rawName, reason: cleanReason })
  options.skipped?.(rawName, cleanReason)
}

/**
 * Parses and validates SkillHub's `/tpcoworkapi/mcp/my-servers` catalog (enveloped or raw).
 * Throws when the top-level catalog envelope or shape is invalid; malformed individual entries
 * are skipped with a credential-free warning so one bad row cannot hide valid servers.
 */
export function parseSkillHubMcpCatalog(
  raw: unknown,
  expiresAt: number = Infinity,
  options: LoadGatewayMcpOptions = {},
): ParsedSkillHubMcpCatalog {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('SkillHub MCP catalog payload must be an object')
  }
  let payload: unknown = raw
  if ('code' in raw) {
    const envelope = raw as { code?: unknown; data?: unknown }
    if (envelope.code !== 200) {
      throw new Error(`SkillHub MCP catalog envelope returned code ${String(envelope.code)}`)
    }
    payload = envelope.data
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('SkillHub MCP catalog data must be an object')
  }
  const obj = payload as Record<string, unknown>
  if (typeof obj.managed !== 'boolean') {
    throw new Error('SkillHub MCP catalog missing boolean managed flag')
  }
  let revision: string | undefined
  if (obj.revision !== undefined && obj.revision !== null) {
    if (typeof obj.revision !== 'string') {
      throw new Error('SkillHub MCP catalog revision must be a string')
    }
    const trimmed = obj.revision.trim()
    if (trimmed) revision = trimmed
  }
  if (!obj.managed) {
    if (obj.servers !== undefined && obj.servers !== null && !Array.isArray(obj.servers)) {
      throw new Error('SkillHub MCP catalog servers must be an array')
    }
    return { managed: false, ...(revision !== undefined ? { revision } : {}), servers: [] }
  }
  if (!Array.isArray(obj.servers)) {
    throw new Error('SkillHub MCP catalog missing servers array')
  }

  const seenNames = new Set<string>()
  const servers: GatewayMcpConnection[] = []
  obj.servers.forEach((rawEntry, index) => {
    const parsed = skillHubServerSchema.safeParse(rawEntry)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const field = issue?.path?.length ? issue.path.join('.') : 'entry'
      skipSkillHubEntry(rawEntry, index, `invalid ${field}`, options)
      return
    }
    const entry = parsed.data
    if (seenNames.has(entry.name)) {
      skipSkillHubEntry(rawEntry, index, 'duplicate server name', options)
      return
    }
    let endpointUrl: URL
    try {
      endpointUrl = new URL(entry.endpoint)
    } catch {
      skipSkillHubEntry(rawEntry, index, 'invalid endpoint URL', options)
      return
    }
    if (!['http:', 'https:'].includes(endpointUrl.protocol)
      || endpointUrl.username || endpointUrl.password || endpointUrl.search || endpointUrl.hash) {
      skipSkillHubEntry(rawEntry, index, 'unsupported endpoint URL', options)
      return
    }
    seenNames.add(entry.name)
    const label = entry.displayName?.trim() || entry.name
    const description = entry.description?.trim() || undefined
    const bindings = entry.authMode === 'hub-token'
      ? (entry.hubTokenBindings && entry.hubTokenBindings.length > 0
        ? entry.hubTokenBindings.map(b => ({ target: b.target, key: b.key, format: b.format }))
        : DEFAULT_HUB_TOKEN_BINDINGS.map(b => ({ ...b })))
      : undefined
    servers.push({
      name: entry.name,
      endpoint: endpointUrl.toString(),
      label,
      ...(description !== undefined ? { description } : {}),
      query: entry.query ? { ...entry.query } : {},
      headers: entry.headers ? { ...entry.headers } : {},
      authMode: entry.authMode,
      ...(bindings !== undefined ? { hubTokenBindings: bindings } : {}),
      ...(entry.timeoutSeconds !== undefined && entry.timeoutSeconds !== null ? { timeoutSeconds: entry.timeoutSeconds } : {}),
      roles: normalizeMcpRoles(entry.roles),
      source: 'skillhub',
      expiresAt,
    })
  })

  return { managed: true, ...(revision !== undefined ? { revision } : {}), servers }
}
