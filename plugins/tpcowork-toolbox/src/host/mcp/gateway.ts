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

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const headerName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/)
const headerValue = z.string().max(8192).refine(value => !/[\r\n\0]/.test(value))
const queryName = z.string().min(1).max(128)
const queryValue = z.string().max(8192)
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
  if (response.status === 404) {
    await response.body?.cancel()
    log?.('info', 'mcp.gateway.list_fallback_404', 'Gateway MCP listing returned 404; falling back to legacy Juyuan server names.', { url, httpStatus: 404, durationMs })
    return [...JUYUAN]
  }
  if (!response.ok) {
    await response.body?.cancel()
    log?.('warn', 'mcp.gateway.list_failed', `Gateway MCP listing failed with HTTP ${String(response.status)}.`, { url, httpStatus: response.status, durationMs })
    throw new Error(`Gateway MCP catalog was unavailable (HTTP ${String(response.status)})`)
  }
  try {
    const names = myServers.parse(await response.json()).data.filter(row => row.protocol_type === 'streamableHttp').map(row => row.name)
    log?.('info', 'mcp.gateway.list_succeeded', `Gateway MCP listing returned ${String(names.length)} streamableHttp server(s).`, { url, httpStatus: response.status, durationMs, count: names.length, servers: names })
    return names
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
  if (response.status === 403 || response.status === 404) {
    await response.body?.cancel()
    log?.('info', 'mcp.gateway.server_skipped', `Gateway MCP '${name}' skipped due to HTTP ${String(response.status)}.`, {
      serverName: name, url, httpStatus: response.status, durationMs, reason: response.status === 403 ? 'forbidden' : 'not_found',
    })
    return
  }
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
  log?.('info', 'mcp.gateway.direct_config_loaded', `Loaded gateway MCP '${name}'.`, {
    serverName: name, url, httpStatus: response.status, durationMs, endpoint: sanitizeUrlForLog(endpointUrl),
  })
  return { name, endpoint: endpointUrl.toString(), label: data.display_name, query, headers: data.headers ?? {}, expiresAt }
}

/**
 * Loads every streamableHttp MCP server the personal key is authorized for. A server whose
 * configuration cannot be loaded is skipped so one bad entry cannot hide the others; a
 * failure to list the servers at all rejects.
 */
export async function loadGatewayMcps(baseURL: string, apiKey: string, expiresAt: number, signal: AbortSignal, options: LoadGatewayMcpOptions = {}): Promise<GatewayMcpConnection[]> {
  const root = gatewayRoot(baseURL)
  if (!root) return []
  const names = [...new Set(await authorizedNames(root, apiKey, signal, options.log))]
  const settled = await Promise.allSettled(names.map(name => loadOne(root, name, apiKey, expiresAt, signal, options.log)))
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
