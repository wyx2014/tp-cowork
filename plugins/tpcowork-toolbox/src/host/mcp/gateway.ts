import { z } from 'zod'
import { maskSecrets } from '../../../../tpcowork-diagnostics/src/mask-secrets.ts'
import { sanitizeUrlForLog } from '../../../../tpcowork-diagnostics/src/logger.ts'

/**
 * One authorized MCP server reached directly from the desktop Host. The upstream query
 * parameters and headers carry credentials, so they stay in Host memory and are never
 * part of a definition, a public catalog entry or a log line.
 */
export interface GatewayMcpConnection {
  /** The New API server name; also the preferred catalog id. */
  name: string
  endpoint: string
  label: string
  query: Readonly<Record<string, string>>
  headers: Readonly<Record<string, string>>
  expiresAt: number
}

export interface GatewayApiToolDescriptor {
  name: string
  displayName: string
  description: string
}

export interface GatewayApiToolConfig {
  name: string
  displayName: string
  endpoint: string
  query: Readonly<Record<string, string>>
  headers: Readonly<Record<string, string>>
  timeoutMs: number
}

export interface GatewayCapabilities {
  mcps: GatewayMcpConnection[]
  apiTools: GatewayApiToolDescriptor[]
}

const DEFAULT_API_TOOL_TIMEOUT_SECONDS = 60
const MAX_API_TOOL_TIMEOUT_SECONDS = 300
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const headerName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/)
const headerValue = z.string().max(8192).refine(value => !/[\r\n\0]/.test(value))
const queryName = z.string().min(1).max(128)
const queryValue = z.string().max(8192)
const myServers = z.object({
  success: z.literal(true),
  data: z.array(z.object({
    name: identifier,
    protocol_type: z.string(),
    display_name: z.string().max(120).optional(),
    description: z.string().max(2048).optional(),
  }).passthrough()),
})
const directConfigData = z.object({
  name: identifier,
  display_name: z.string().trim().min(1).max(120),
  endpoint: z.string().min(1).max(2048),
  query: z.record(queryName, queryValue).optional(),
  headers: z.record(headerName, headerValue).optional(),
  // Gateways that predate the generic contract returned Juyuan's credential as `token`.
  token: z.string().min(1).max(512).optional(),
  timeout: z.number().int().positive().max(86400).optional(),
})
const directConfig = z.object({ success: z.literal(true), data: directConfigData.extend({ protocol_type: z.literal('streamableHttp') }) })
const apiToolDirectConfig = z.object({ success: z.literal(true), data: directConfigData.extend({ protocol_type: z.literal('apiTool') }) })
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

function parseEndpoint(raw: string): string {
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Gateway endpoint was unsupported')
  }
  return url.toString()
}

/** Entries this key may use. A gateway without the listing endpoint can only offer Juyuan. */
async function authorizedEntries(root: URL, apiKey: string, signal: AbortSignal, log?: GatewayMcpLogCallback): Promise<{ mcpNames: string[]; apiTools: GatewayApiToolDescriptor[] }> {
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
  if (response.status === 404) { await response.body?.cancel(); return { mcpNames: [...JUYUAN], apiTools: [] } }
  if (!response.ok) {
    await response.body?.cancel()
    log?.('warn', 'mcp.gateway.list_failed', `Gateway MCP listing failed with HTTP ${String(response.status)}.`, { url, httpStatus: response.status, durationMs })
    throw new Error(`Gateway MCP catalog was unavailable (HTTP ${String(response.status)})`)
  }
  let rows: z.infer<typeof myServers>['data']
  try {
    rows = myServers.parse(await response.json()).data
  } catch (error) {
    log?.('warn', 'mcp.gateway.list_invalid', 'Gateway MCP listing returned invalid JSON or schema.', { url, httpStatus: response.status, durationMs }, error)
    throw error
  }
  const mcpNames: string[] = []
  const seenApiTools = new Set<string>()
  const apiTools: GatewayApiToolDescriptor[] = []
  for (const row of rows) {
    if (row.protocol_type === 'streamableHttp') {
      mcpNames.push(row.name)
    } else if (row.protocol_type === 'apiTool' && !seenApiTools.has(row.name)) {
      seenApiTools.add(row.name)
      const displayName = row.display_name?.trim() || row.name
      const description = row.description?.trim() ?? ''
      apiTools.push({ name: row.name, displayName, description })
    }
  }
  return { mcpNames, apiTools }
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
  const endpoint = parseEndpoint(data.endpoint)
  const query = data.query ?? (data.token && JUYUAN.has(name) ? { token: data.token } : {})
  return { name, endpoint, label: data.display_name, query, headers: data.headers ?? {}, expiresAt }
}

/** Fetches one client-direct apiTool configuration on demand; callers must not persist or cache credentials. */
export async function loadGatewayApiToolConfig(baseURL: string, name: string, apiKey: string, signal: AbortSignal): Promise<GatewayApiToolConfig> {
  const root = gatewayRoot(baseURL)
  if (!root) throw new Error('Gateway endpoint was unsupported')
  const response = await request(root, `api/mcp/my-servers/${encodeURIComponent(name)}/direct-config`, apiKey, signal)
  if (response.status === 403 || response.status === 404) {
    await response.body?.cancel()
    throw new Error('Gateway API tool is unavailable or unauthorized')
  }
  if (!response.ok) throw new Error('Gateway API tool configuration was unavailable')
  const { data } = apiToolDirectConfig.parse(await response.json())
  if (data.name !== name) throw new Error('Gateway API tool configuration did not match the requested service')
  const endpoint = parseEndpoint(data.endpoint)
  const timeoutSeconds = Math.min(MAX_API_TOOL_TIMEOUT_SECONDS, data.timeout ?? DEFAULT_API_TOOL_TIMEOUT_SECONDS)
  return {
    name,
    displayName: data.display_name,
    endpoint,
    query: data.query ?? {},
    headers: data.headers ?? {},
    timeoutMs: timeoutSeconds * 1000,
  }
}

/**
 * Loads every streamableHttp MCP connection and lists every authorized apiTool descriptor
 * in a single catalog request. apiTool credentials are never fetched eagerly here.
 */
export async function loadGatewayCapabilities(baseURL: string, apiKey: string, expiresAt: number, signal: AbortSignal, options: LoadGatewayMcpOptions = {}): Promise<GatewayCapabilities> {
  const root = gatewayRoot(baseURL)
  if (!root) return { mcps: [], apiTools: [] }
  const { mcpNames, apiTools } = await authorizedEntries(root, apiKey, signal, options.log)
  const names = [...new Set(mcpNames)]
  const settled = await Promise.allSettled(names.map(name => loadOne(root, name, apiKey, expiresAt, signal, options.log)))
  signal.throwIfAborted()
  const mcps: GatewayMcpConnection[] = []
  settled.forEach((result, index) => {
    const serverName = names[index]!
    if (result.status === 'fulfilled') {
      if (result.value) mcps.push(result.value)
    } else {
      const reason = safeReason(result.reason)
      options.log?.('warn', 'mcp.gateway.server_load_failed', `Gateway MCP '${serverName}' failed to load: ${reason}.`, { serverName, reason }, result.reason)
      options.skipped?.(serverName, reason)
    }
  })
  return { mcps, apiTools }
}

/**
 * Loads every streamableHttp MCP server the personal key is authorized for. A server whose
 * configuration cannot be loaded is skipped so one bad entry cannot hide the others; a
 * failure to list the servers at all rejects.
 */
export async function loadGatewayMcps(baseURL: string, apiKey: string, expiresAt: number, signal: AbortSignal, options: LoadGatewayMcpOptions = {}): Promise<GatewayMcpConnection[]> {
  return (await loadGatewayCapabilities(baseURL, apiKey, expiresAt, signal, options)).mcps
}
