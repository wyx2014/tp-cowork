import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolboxApiTools, type GatewayApiToolSession } from '../src/host/api-tools/index.ts'

interface RegisteredTool {
  name: string
  description: string
  execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<string>
}

function createTestContext(existingTools: string[] = []) {
  const ctx = new Context()
  const registered = new Map<string, RegisteredTool>()
  for (const name of existingTools) {
    registered.set(name, { name, description: 'built-in', execute: async () => 'built-in' })
  }
  const changed: unknown[] = []
  ctx.on('toolbox/changed', payload => { changed.push(payload) })
  ctx.provide('tools', {
    get: (name: string) => registered.get(name),
    register: (tool: RegisteredTool) => {
      registered.set(tool.name, tool)
      return () => {
        if (registered.get(tool.name) === tool) registered.delete(tool.name)
      }
    },
  } as never)
  return { ctx, registered, changed }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})

afterEach(() => vi.restoreAllMocks())

describe('ToolboxApiTools', () => {
  it('registers apiTools 1-to-1, skips name conflicts, exposes secret-free inventory, and unmounts on logout', async () => {
    const { ctx, registered, changed } = createTestContext(['call'])
    const service = new ToolboxApiTools(ctx as never)
    const session: GatewayApiToolSession = {
      baseURL: 'https://gateway.example/modelgw/v1',
      apiKey: 'sk-user-key',
      expiresAt: Date.now() + 60_000,
    }

    service.setGatewayApiTools([
      { name: 'example_api_tool', displayName: 'Example API Tool', description: 'Query external REST API' },
      { name: 'call', displayName: 'Conflicting Tool', description: 'Should not overwrite native call' },
    ], () => session)

    expect(registered.has('example_api_tool')).toBe(true)
    expect(registered.get('call')?.description).toBe('built-in')
    expect(changed.length).toBeGreaterThan(0)

    const catalog = await service.inventory()
    expect(catalog.complete).toBe(true)
    expect(catalog.items).toEqual([
      { id: 'example_api_tool', name: 'example_api_tool', displayName: 'Example API Tool', description: 'Query external REST API', status: 'ready' },
      { id: 'call', name: 'call', displayName: 'Conflicting Tool', description: 'Should not overwrite native call', status: 'conflict' },
    ])

    service.setGatewayApiTools([])
    expect(registered.has('example_api_tool')).toBe(false)
    expect(registered.get('call')?.description).toBe('built-in')
    expect((await service.inventory()).items).toEqual([])
  })

  it('fetches direct-config per call, preserves server headers/query precedence, blocks path escape, and sanitizes errors', async () => {
    const { ctx, registered } = createTestContext()
    const service = new ToolboxApiTools(ctx as never)
    const session: GatewayApiToolSession = {
      baseURL: 'https://gateway.example/modelgw/v1',
      apiKey: 'sk-user-key',
      expiresAt: Date.now() + 60_000,
    }
    service.setGatewayApiTools([
      { name: 'example_api_tool', displayName: 'Example API Tool', description: 'Query external REST API' },
    ], () => session)

    let upstreamUrl = ''
    let upstreamHeaders: Record<string, string> = {}
    let upstreamBody = ''
    let directConfigCalls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/mcp/my-servers/example_api_tool/direct-config')) {
        directConfigCalls++
        return json({
          success: true,
          data: {
            name: 'example_api_tool',
            display_name: 'Example API Tool',
            protocol_type: 'apiTool',
            endpoint: 'https://api.example.com/v1/query',
            query: { tenant: 'locked-tenant' },
            headers: { Authorization: 'Bearer fixture-upstream-secret' },
            timeout: 15,
          },
        })
      }
      upstreamUrl = url
      upstreamHeaders = Object.fromEntries(new Headers(init?.headers).entries())
      upstreamBody = String(init?.body ?? '')
      if (url.includes('fail=1')) {
        return new Response('secret upstream error body', { status: 502 })
      }
      return json({ ok: true, items: ['a'] })
    })

    const tool = registered.get('example_api_tool')!
    const output = await tool.execute(
      { method: 'POST', query: { tenant: 'spoofed', q: 'hello' }, body: { q: 'hello' } },
      { signal: new AbortController().signal },
    )
    expect(directConfigCalls).toBe(1)
    expect(output).toContain('"ok":true')
    const parsed = new URL(upstreamUrl)
    expect(parsed.origin + parsed.pathname).toBe('https://api.example.com/v1/query')
    expect(parsed.searchParams.get('tenant')).toBe('locked-tenant')
    expect(parsed.searchParams.get('q')).toBe('hello')
    expect(upstreamHeaders.authorization).toBe('Bearer fixture-upstream-secret')
    expect(upstreamBody).toBe('{"q":"hello"}')

    await expect(tool.execute(
      { path: 'https://evil.example/steal' },
      { signal: new AbortController().signal },
    )).rejects.toThrow('safe relative path')

    await expect(tool.execute(
      { path: '../../other' },
      { signal: new AbortController().signal },
    )).rejects.toThrow('configured endpoint')

    await expect(tool.execute(
      { query: { fail: '1' } },
      { signal: new AbortController().signal },
    )).rejects.toThrow('HTTP 502')
  })
})

