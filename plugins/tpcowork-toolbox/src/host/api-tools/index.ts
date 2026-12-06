/** Generic client-direct apiTool registry backed by New API /direct-config on demand. */
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '../../host.ts'
import type { ApiToolItem, ApiToolsApi, Catalog } from '../../contracts/index.ts'
import { loadGatewayApiToolConfig, type GatewayApiToolDescriptor } from '../mcp/gateway.ts'
import { hostContribution } from './remote.ts'

export const name = 'toolbox-api-tools'
export const inject = ['typert', 'tools']

const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
type HttpMethod = typeof ALLOWED_METHODS[number]
const MAX_RESPONSE_BYTES = 1024 * 1024

export interface GatewayApiToolSession {
  baseURL: string
  apiKey: string
  expiresAt: number
}

export interface ApiToolsRuntime {
  setGatewayApiTools(tools: readonly GatewayApiToolDescriptor[], getSession?: () => GatewayApiToolSession | undefined): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolboxApiToolsRuntime: ApiToolsRuntime
  }
}

interface ManagedEntry {
  descriptor: GatewayApiToolDescriptor
  status: 'ready' | 'conflict'
  dispose?: () => void
}

function buildTargetUrl(endpoint: string, relativePath: string | undefined, callQuery: Record<string, unknown> | undefined, serverQuery: Readonly<Record<string, string>>): URL {
  const base = new URL(endpoint)
  let target = base
  if (relativePath && relativePath.trim()) {
    const trimmed = relativePath.trim()
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed) || trimmed.startsWith('//') || /[\\\r\n\0]/.test(trimmed)) {
      throw new Error('API tool path must be a safe relative path.')
    }
    const baseHref = base.href.endsWith('/') ? base.href : `${base.href}/`
    const resolved = new URL(trimmed.replace(/^\/+/, ''), baseHref)
    if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname.replace(/\/+$/, ''))) {
      throw new Error('API tool path must stay within the configured endpoint.')
    }
    target = resolved
  }
  if (callQuery) {
    for (const [key, value] of Object.entries(callQuery)) {
      if (value === undefined || value === null) continue
      target.searchParams.set(key, String(value))
    }
  }
  // Server-configured query parameters take precedence and cannot be overridden by model arguments.
  for (const [key, value] of Object.entries(serverQuery)) {
    target.searchParams.set(key, value)
  }
  return target
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total
        if (remaining > 0) chunks.push(value.subarray(0, remaining))
        truncated = true
        await reader.cancel()
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return truncated ? `${text}\n...[truncated]` : text
}

async function executeApiTool(
  toolName: string,
  args: { method?: HttpMethod; path?: string; query?: Record<string, unknown>; body?: unknown },
  signal: AbortSignal,
  getSession: () => GatewayApiToolSession | undefined,
): Promise<string> {
  signal.throwIfAborted()
  const session = getSession()
  if (!session || Date.now() >= session.expiresAt) {
    throw new Error('TP Cowork Hub login has expired. Please sign in again.')
  }
  let config
  try {
    config = await loadGatewayApiToolConfig(session.baseURL, toolName, session.apiKey, signal)
  } catch (error) {
    if (signal.aborted) throw new Error('API tool request was cancelled.')
    throw new Error(error instanceof Error ? error.message : 'API tool configuration is unavailable.')
  }

  const method: HttpMethod = args.method ?? 'POST'
  const url = buildTargetUrl(config.endpoint, args.path, args.query, config.query)
  const headers: Record<string, string> = { Accept: 'application/json, text/plain;q=0.9, */*;q=0.8' }
  for (const [key, value] of Object.entries(config.headers)) headers[key] = value

  let body: string | undefined
  if (args.body !== undefined && method !== 'GET' && method !== 'DELETE') {
    body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body)
    if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json'
    }
  }

  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]),
    })
  } catch {
    if (signal.aborted) throw new Error('API tool request was cancelled.')
    throw new Error(`API tool '${toolName}' could not reach its configured endpoint.`)
  }

  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`API tool '${toolName}' failed (HTTP ${response.status}).`)
  }
  return readBoundedText(response, MAX_RESPONSE_BYTES)
}

export class ToolboxApiTools extends TypertRemoteService implements ApiToolsApi, ApiToolsRuntime {
  private revision = 1
  private closed = false
  private sessionGetter: () => GatewayApiToolSession | undefined = () => undefined
  private readonly entries = new Map<string, ManagedEntry>()

  constructor(ctx: Context) {
    super(ctx, 'toolboxApiTools')
  }

  private emitChanged(): void {
    void this.ctx.parallel('toolbox/changed', { domain: 'apiTools', revision: ++this.revision })
      .catch(() => { this.ctx.logger.warn('toolbox-api-tools: 状态订阅者处理失败。') })
  }

  private mountTool(descriptor: GatewayApiToolDescriptor): ManagedEntry {
    if (this.ctx.tools.get(descriptor.name)) {
      this.ctx.logger.warn(`Gateway API tool '${descriptor.name}' skipped: tool name already registered.`)
      return { descriptor, status: 'conflict' }
    }
    const dispose = this.ctx.tools.register(defineTool({
      name: descriptor.name,
      description: descriptor.description || descriptor.displayName,
      parameters: {
        method: { type: 'string', enum: [...ALLOWED_METHODS], description: 'HTTP method; defaults to POST.' },
        path: { type: 'string', description: 'Optional relative sub-path appended to the configured endpoint.' },
        query: { type: 'object', additionalProperties: true, description: 'Optional query parameters.' },
        body: { type: 'json', description: 'Optional JSON or text request body for POST/PUT/PATCH.' },
      },
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      isConcurrencySafe: () => true,
      execute: (args, exec) => executeApiTool(
        descriptor.name,
        args as { method?: HttpMethod; path?: string; query?: Record<string, unknown>; body?: unknown },
        exec.signal,
        () => this.sessionGetter(),
      ),
    }))
    return { descriptor, status: 'ready', dispose }
  }

  setGatewayApiTools(tools: readonly GatewayApiToolDescriptor[], getSession?: () => GatewayApiToolSession | undefined): void {
    if (this.closed) return
    this.sessionGetter = getSession ?? (() => undefined)
    const next = new Map<string, GatewayApiToolDescriptor>()
    for (const tool of tools) {
      if (!next.has(tool.name)) next.set(tool.name, tool)
    }

    let changed = false
    for (const [toolName, current] of [...this.entries]) {
      const replacement = next.get(toolName)
      if (
        replacement
        && replacement.displayName === current.descriptor.displayName
        && replacement.description === current.descriptor.description
      ) {
        next.delete(toolName)
        continue
      }
      current.dispose?.()
      this.entries.delete(toolName)
      changed = true
    }

    for (const [toolName, descriptor] of next) {
      this.entries.set(toolName, this.mountTool(descriptor))
      changed = true
    }

    if (changed) this.emitChanged()
  }

  async inventory(): Promise<Catalog<ApiToolItem>> {
    const items: ApiToolItem[] = [...this.entries.values()].map(({ descriptor, status }) => ({
      id: descriptor.name,
      name: descriptor.name,
      displayName: descriptor.displayName,
      description: descriptor.description,
      status,
    }))
    return { revision: this.revision, complete: true, items }
  }

  dispose(): void {
    this.closed = true
    this.sessionGetter = () => undefined
    for (const entry of this.entries.values()) entry.dispose?.()
    this.entries.clear()
  }
}

export function applyApiToolsModule(ctx: Context): void {
  ctx.typert.register(hostContribution)
  const service = new ToolboxApiTools(ctx)
  ctx.provide('toolboxApiToolsRuntime', service)
  ctx.effect(() => () => service.dispose())
}
