import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import type { McpConnectionStatus, Config as NativeConfig } from '@deepseek-ai/dsh-mcp-client'
import type { McpDefinition } from '../../contracts/mcp.ts'
import { DEFAULT_HUB_TOKEN_BINDINGS, type GatewayMcpConnection } from './gateway.ts'
import { emitDiagnosticLog, sanitizeUrlForLog } from '../../../../tpcowork-diagnostics/src/logger.ts'

export type HubTokenResolver = () => Promise<string | undefined>

export const HUB_TOKEN_UNAVAILABLE_FAILURE: McpFailureReason = {
  code: 'probe_auth_failed',
  message: '当前 TP Cowork 登录状态已失效，请重新登录后使用该 MCP。',
}

export interface McpFailureReason {
  code: 'probe_timeout' | 'probe_auth_failed' | 'probe_protocol_incompatible' | 'probe_failed'
  message: string
}

export const DEFAULT_PROBE_FAILURE: McpFailureReason = {
  code: 'probe_failed',
  message: '请检查网络、服务与凭证后重新探测。',
}

/** Structured, credential-free connection failure surfaced from Host MCP probing. */
export class McpConnectError extends Error {
  constructor(readonly reason: McpFailureReason) {
    super(`toolbox/mcp-connect-failed: ${reason.message}`)
  }
}

const TIMEOUT_PATTERN = /\b(?:Request timed out|timed out|timeout|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)\b/i
const AUTH_PATTERN = /\b(?:HTTP\s*40[13]|status(?:\s+code)?\s*[:=]?\s*40[13]|returned\s+40[13]|Unauthorized|Forbidden|requires authorization|denied access|insufficient_scope|Failed to authorize|re-authentication)\b/i
const PROTOCOL_PATTERN = /\b(?:Invalid result for|Server sent invalid initialize result|protocol version is not supported|UnsupportedProtocolVersion|Unsupported protocol version|EraNegotiationFailed|not supported by the negotiated protocol version|Cannot run the initialize handshake|invalid tool list|server instructions exceed maxInstructionBytes)\b|Version negotiation failed: (?:the server did not offer|the server gave no modern evidence)/i

/** Map sanitized MCP client/transport failures into fixed, credential-free diagnostics. */
export function classifyMcpFailure(error: unknown, timedOut = false): McpFailureReason {
  if (timedOut) return { code: 'probe_timeout', message: '连接超时，请检查网络或调大连接超时时间。' }
  const messages: string[] = []
  let timeoutDetected = false
  let authStatus = false
  let cursor: unknown = error
  for (let depth = 0; depth < 6 && cursor !== undefined && cursor !== null; depth++) {
    if (cursor instanceof McpConnectError) return cursor.reason
    if (cursor instanceof Error) {
      if (cursor.name === 'TimeoutError' || cursor.name === 'AbortError') timeoutDetected = true
      if (cursor.name === 'UnauthorizedError') authStatus = true
      messages.push(`${cursor.name}: ${cursor.message}`)
      const data = (cursor as Error & { data?: { status?: unknown } }).data
      if (data?.status === 401 || data?.status === 403) authStatus = true
      cursor = cursor.cause
    } else {
      messages.push(String(cursor))
      break
    }
  }
  const combined = messages.join('\n')
  if (timeoutDetected || TIMEOUT_PATTERN.test(combined)) {
    return { code: 'probe_timeout', message: '连接超时，请检查网络或调大连接超时时间。' }
  }
  if (authStatus || AUTH_PATTERN.test(combined)) {
    return { code: 'probe_auth_failed', message: '认证失败，请检查凭证或访问权限。' }
  }
  if (PROTOCOL_PATTERN.test(combined)) {
    return { code: 'probe_protocol_incompatible', message: '服务端 MCP 协议响应不兼容，请联系服务提供方或检查协议版本。' }
  }
  return DEFAULT_PROBE_FAILURE
}

/** Resolve only inside Host memory, once per operation; never persist the native config. */
async function nativeConfig(
  ctx: Context,
  definition: McpDefinition,
  secretValues: Record<string, string>,
  secretsToRedact: string[],
  managed?: GatewayMcpConnection,
  resolveHubToken?: HubTokenResolver,
): Promise<NativeConfig> {
  const env: Record<string, string> = {}; const headers: Record<string, string> = {}
  const url = definition.transport === 'streamable-http' ? new URL(definition.endpoint) : undefined
  for (const binding of definition.credentials) {
    let value: string | undefined
    try { value = secretValues[binding.ref] ?? (await ctx.get('credentials')?.resolve(credentialRef(binding.ref)))?.value }
    catch { throw new Error('toolbox/mcp-credentials-unavailable: 请检查 TP Cowork 凭证服务。') }
    if (!value) throw new Error('toolbox/mcp-needs-configuration: 请配置所需的 TP Cowork 凭证引用。')
    if (binding.target === 'env') env[binding.key] = value
    else if (binding.target === 'header') headers[binding.key] = value
    else url!.searchParams.set(binding.key, value)
  }
  // Gateway-managed servers carry their upstream credentials in memory only.
  if (managed) {
    for (const [key, value] of Object.entries(managed.query)) url?.searchParams.set(key, value)
    Object.assign(headers, managed.headers)
    if (managed.authMode === 'hub-token') {
      let liveToken: string | undefined
      try { liveToken = await resolveHubToken?.() }
      catch { liveToken = undefined }
      const trimmed = typeof liveToken === 'string' ? liveToken.trim() : ''
      if (!trimmed || /[\r\n\0]/.test(trimmed)) {
        throw new McpConnectError(HUB_TOKEN_UNAVAILABLE_FAILURE)
      }
      const bearer = `Bearer ${trimmed}`
      secretsToRedact.push(trimmed, bearer, encodeURIComponent(trimmed), encodeURIComponent(bearer))
      const bindings = managed.hubTokenBindings?.length ? managed.hubTokenBindings : DEFAULT_HUB_TOKEN_BINDINGS
      for (const binding of bindings) {
        const value = binding.format === 'bearer' ? bearer : trimmed
        if (binding.target === 'header') {
          const lower = binding.key.toLowerCase()
          for (const existing of Object.keys(headers)) {
            if (existing.toLowerCase() === lower && existing !== binding.key) delete headers[existing]
          }
          headers[binding.key] = value
        } else {
          url?.searchParams.set(binding.key, value)
        }
      }
    }
  }
  const base = { serverName: definition.id, toolCallTimeoutMs: (definition.toolTimeout ?? 60) * 1000, failOnStartupError: true, reconnect: { enabled: false } }
  return definition.transport === 'stdio'
    ? { ...base, transport: 'stdio', command: definition.command, args: [...definition.args], cwd: definition.cwd ?? '', env }
    : { ...base, transport: 'streamable-http', url: url!.toString(), headers }
}

/** A disposable native DSH connection in an explicit registration scope. */
export async function connect(ctx: Context, definition: McpDefinition, signal: AbortSignal, timeoutMs: number,
  status: (snapshot: McpConnectionStatus) => void, secretValues: Record<string, string> = {},
  managed?: GatewayMcpConnection, resolveHubToken?: HubTokenResolver): Promise<{ close(): Promise<void> }> {
  signal.throwIfAborted()
  const startedAt = Date.now()
  const endpointSummary = definition.transport === 'streamable-http'
    ? sanitizeUrlForLog(definition.endpoint)
    : definition.command
  const secretsToRedact = [
    ...Object.values(secretValues),
    ...(managed
      ? [
        ...Object.values(managed.query),
        ...Object.values(managed.query).map(value => encodeURIComponent(value)),
        ...Object.values(managed.headers),
      ]
      : []),
  ]
  const config = await nativeConfig(ctx, definition, secretValues, secretsToRedact, managed, resolveHubToken)
  signal.throwIfAborted()
  const scope = createScope(ctx, scopeOf(ctx) ?? {})
  let latest: McpConnectionStatus = { serverName: definition.id, state: 'connecting', generation: 0, toolCount: 0, observedAt: Date.now() }
  let stopping: Promise<void> | undefined
  const close = () => stopping ??= scope.dispose()
  const cancel = () => { void close().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  // Timeout bounds negotiation/discovery, not the lifetime of a ready task connection.
  let timedOut = false
  const timeout = setTimeout(() => { timedOut = true; cancel() }, definition.connectTimeout === undefined ? timeoutMs : definition.connectTimeout * 1000)
  scope.ctx.on('mcp/connection-status', snapshot => { if (snapshot.serverName === definition.id) { latest = snapshot; status(snapshot) } })
  scope.ctx.effect(() => () => {
    signal.removeEventListener('abort', cancel)
    status({ ...latest, state: 'disconnected', toolCount: 0, observedAt: Date.now() })
  })
  try {
    await scope.ctx.plugin(McpClient, config)
    if (signal.aborted || stopping || timedOut) throw new Error(timedOut ? 'Request timed out' : 'cancelled')
    return { close }
  } catch (error) {
    await close()
    const durationMs = Date.now() - startedAt
    if (signal.aborted) throw new Error('toolbox/mcp-cancelled: 连接已取消。')
    const reason = classifyMcpFailure(error, timedOut)
    emitDiagnosticLog(ctx, {
      level: 'error', module: 'mcp', event: 'mcp.connect.failed',
      msg: `MCP connection failed for '${definition.id}' (${reason.code}).`,
      durationMs,
      data: { serverId: definition.id, transport: definition.transport, endpoint: endpointSummary, managed: Boolean(managed), timedOut, classifiedCode: reason.code },
      error,
    }, secretsToRedact)
    throw new McpConnectError(reason)
  } finally { clearTimeout(timeout) }
}
