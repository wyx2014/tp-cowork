import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadGatewayApiToolConfig, loadGatewayCapabilities, loadGatewayMcps } from '../src/host/mcp/gateway.ts'

const base = 'https://gateway.example/modelgw/v1'
const expiresAt = Date.now() + 60_000
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const config = (name: string, extra: Record<string, unknown> = {}) => json({ success: true, data: {
  name, display_name: name, endpoint: `https://${name}.example/mcp`, protocol_type: 'streamableHttp', ...extra,
} })

function mockGateway(routes: Record<string, () => Response>) {
  const seen: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const path = new URL(String(input)).pathname.replace('/modelgw/api/mcp/', '')
    seen.push(path)
    const route = routes[path]
    return route ? route() : new Response(null, { status: 404 })
  })
  return seen
}

afterEach(() => vi.restoreAllMocks())

describe('gateway MCP discovery', () => {
  it('loads every authorized streamableHttp server directly with its query and headers', async () => {
    const seen = mockGateway({
      'my-servers': () => json({ success: true, data: [
        { name: 'juyuan_api', protocol_type: 'streamableHttp' }, { name: 'gildata-aidata-all-mcp', protocol_type: 'streamableHttp' },
        { name: 'caihui_mcp', protocol_type: 'streamableHttp' }, { name: 'ifind', protocol_type: 'streamableHttp' }, { name: 'legacy_sse', protocol_type: 'sse' },
      ] }),
      'my-servers/juyuan_api/direct-config': () => config('juyuan_api', { query: { token: 'q1' } }),
      'my-servers/gildata-aidata-all-mcp/direct-config': () => config('gildata-aidata-all-mcp', { query: { token: 'q2' } }),
      'my-servers/caihui_mcp/direct-config': () => config('caihui_mcp', { headers: { 'X-Api-Key': 'k1' } }),
      'my-servers/ifind/direct-config': () => config('ifind', { headers: { Authorization: 'k2' }, query: { region: 'cn' } }),
    })
    const result = await loadGatewayMcps(base, 'sk-key', expiresAt, new AbortController().signal)
    expect(result).toEqual([
      { name: 'juyuan_api', endpoint: 'https://juyuan_api.example/mcp', label: 'juyuan_api', query: { token: 'q1' }, headers: {}, expiresAt },
      { name: 'gildata-aidata-all-mcp', endpoint: 'https://gildata-aidata-all-mcp.example/mcp', label: 'gildata-aidata-all-mcp', query: { token: 'q2' }, headers: {}, expiresAt },
      { name: 'caihui_mcp', endpoint: 'https://caihui_mcp.example/mcp', label: 'caihui_mcp', query: {}, headers: { 'X-Api-Key': 'k1' }, expiresAt },
      { name: 'ifind', endpoint: 'https://ifind.example/mcp', label: 'ifind', query: { region: 'cn' }, headers: { Authorization: 'k2' }, expiresAt },
    ])
    expect(seen).not.toContain('my-servers/legacy_sse/direct-config')
  })

  it('skips a server that is forbidden, malformed or unreachable without hiding the others', async () => {
    mockGateway({
      'my-servers': () => json({ success: true, data: ['a', 'b', 'c', 'd'].map(name => ({ name, protocol_type: 'streamableHttp' })) }),
      'my-servers/a/direct-config': () => new Response(null, { status: 403 }),
      'my-servers/b/direct-config': () => config('b', { endpoint: 'https://user:secret@b.example/mcp' }),
      'my-servers/c/direct-config': () => new Response(null, { status: 500 }),
      'my-servers/d/direct-config': () => config('d', { headers: { 'X-Bad': 'line\r\nbreak' } }),
    })
    const skipped = vi.fn()
    expect(await loadGatewayMcps(base, 'sk-key', expiresAt, new AbortController().signal, { skipped })).toEqual([])
    expect(skipped.mock.calls.map(([name]) => name)).toEqual(['b', 'c', 'd'])
    expect(JSON.stringify(skipped.mock.calls)).not.toContain('secret')
  })

  it('accepts the legacy Juyuan-only response and falls back when the listing endpoint is absent', async () => {
    mockGateway({ 'my-servers/juyuan/direct-config': () => config('juyuan', { token: 'legacy-token' }) })
    expect(await loadGatewayMcps(base, 'sk-key', expiresAt, new AbortController().signal)).toMatchObject([
      { name: 'juyuan', query: { token: 'legacy-token' }, headers: {} },
    ])
  })

  it('rejects when the listing fails and returns nothing for a non-v1 gateway', async () => {
    mockGateway({ 'my-servers': () => new Response(null, { status: 500 }) })
    await expect(loadGatewayMcps(base, 'sk-key', expiresAt, new AbortController().signal)).rejects.toThrow('unavailable')
    expect(await loadGatewayMcps('https://gateway.example/other', 'sk-key', expiresAt, new AbortController().signal)).toEqual([])
  })

  it('splits apiTool entries without fetching direct-config eagerly and loads one on demand', async () => {
    const seen = mockGateway({
      'my-servers': () => json({
        success: true,
        data: [
          { name: 'caihui_mcp', protocol_type: 'streamableHttp' },
          { name: 'example_api_tool', display_name: 'Example API Tool', description: 'Search docs', protocol_type: 'apiTool' },
          { name: 'legacy_sse', protocol_type: 'sse' },
        ],
      }),
      'my-servers/caihui_mcp/direct-config': () => config('caihui_mcp', { headers: { 'X-Api-Key': 'k1' } }),
      'my-servers/example_api_tool/direct-config': () => json({
        success: true,
        data: {
          name: 'example_api_tool',
          display_name: 'Example API Tool',
          protocol_type: 'apiTool',
          endpoint: 'https://api.example.com/v1/query',
          query: { tenant: 'demo' },
          headers: { Authorization: 'Bearer fixture-secret' },
          timeout: 30,
        },
      }),
    })

    const caps = await loadGatewayCapabilities(base, 'sk-key', expiresAt, new AbortController().signal)
    expect(caps.mcps).toHaveLength(1)
    expect(caps.apiTools).toEqual([
      { name: 'example_api_tool', displayName: 'Example API Tool', description: 'Search docs' },
    ])
    expect(seen).not.toContain('my-servers/example_api_tool/direct-config')

    const onDemand = await loadGatewayApiToolConfig(base, 'example_api_tool', 'sk-key', new AbortController().signal)
    expect(onDemand).toEqual({
      name: 'example_api_tool',
      displayName: 'Example API Tool',
      endpoint: 'https://api.example.com/v1/query',
      query: { tenant: 'demo' },
      headers: { Authorization: 'Bearer fixture-secret' },
      timeoutMs: 30_000,
    })
  })
})
