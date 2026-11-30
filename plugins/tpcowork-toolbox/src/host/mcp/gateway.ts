import { z } from 'zod'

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
  /** Juyuan omits required tool-list metadata under modern protocol negotiation. */
  legacyNegotiation: boolean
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

export interface LoadGatewayMcpOptions {
  /** Called for a server that was skipped; the reason never contains credentials. */
  skipped?: (name: string, reason: string) => void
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
async function authorizedNames(root: URL, apiKey: string, signal: AbortSignal): Promise<string[]> {
  const response = await request(root, 'api/mcp/my-servers', apiKey, signal)
  if (response.status === 404) { await response.body?.cancel(); return [...JUYUAN] }
  if (!response.ok) throw new Error('Gateway MCP catalog was unavailable')
  return myServers.parse(await response.json()).data.filter(row => row.protocol_type === 'streamableHttp').map(row => row.name)
}

async function loadOne(root: URL, name: string, apiKey: string, expiresAt: number, signal: AbortSignal): Promise<GatewayMcpConnection | undefined> {
  const response = await request(root, `api/mcp/my-servers/${encodeURIComponent(name)}/direct-config`, apiKey, signal)
  if (response.status === 403 || response.status === 404) { await response.body?.cancel(); return }
  if (!response.ok) throw new Error('Gateway MCP configuration was unavailable')
  const { data } = directConfig.parse(await response.json())
  if (data.name !== name) throw new Error('Gateway MCP configuration did not match the requested service')
  const url = new URL(data.endpoint)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Gateway MCP endpoint was unsupported')
  const query = data.query ?? (data.token && JUYUAN.has(name) ? { token: data.token } : {})
  return { name, endpoint: url.toString(), label: data.display_name, query, headers: data.headers ?? {}, legacyNegotiation: JUYUAN.has(name), expiresAt }
}

/**
 * Loads every streamableHttp MCP server the personal key is authorized for. A server whose
 * configuration cannot be loaded is skipped so one bad entry cannot hide the others; a
 * failure to list the servers at all rejects.
 */
export async function loadGatewayMcps(baseURL: string, apiKey: string, expiresAt: number, signal: AbortSignal, options: LoadGatewayMcpOptions = {}): Promise<GatewayMcpConnection[]> {
  const root = gatewayRoot(baseURL)
  if (!root) return []
  const names = [...new Set(await authorizedNames(root, apiKey, signal))]
  const settled = await Promise.allSettled(names.map(name => loadOne(root, name, apiKey, expiresAt, signal)))
  signal.throwIfAborted()
  const connections: GatewayMcpConnection[] = []
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') { if (result.value) connections.push(result.value) }
    else options.skipped?.(names[index]!, 'configuration unavailable')
  })
  return connections
}
