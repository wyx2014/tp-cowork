import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_HUB_TOKEN_BINDINGS, loadGatewayMcps, parseSkillHubMcpCatalog } from '../src/host/mcp/gateway.ts'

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
})

describe('parseSkillHubMcpCatalog', () => {
  it('parses enveloped and raw managed catalogs across none, fixed, and hub-token auth modes', () => {
    const rawCatalog = {
      managed: true,
      revision: 'rev-42',
      servers: [
        {
          name: 'a'.repeat(32),
          displayName: '',
          description: null,
          protocolType: 'streamableHttp',
          endpoint: 'https://open.example/mcp',
          authMode: 'none',
        },
        {
          name: 'juyuan-ds-mcp',
          displayName: '聚源金融数据',
          description: '金融行情与财务数据',
          protocolType: 'streamableHttp',
          endpoint: 'https://api.gildata.com/mcp-servers/juyuan',
          authMode: 'fixed',
          query: { token: 'fixed-q' },
          headers: { 'X-Vendor-Key': 'fixed-h' },
          timeoutSeconds: 90,
          roles: [' Finance_Suite ', 'finance_suite', 'alpha_role', ''],
        },
        {
          name: 'erp_assistant',
          displayName: '内部 ERP',
          protocolType: 'streamableHttp',
          endpoint: 'https://erp.internal.example/mcp',
          authMode: 'hub-token',
        },
        {
          name: 'oa-gateway',
          displayName: '内部 OA',
          protocolType: 'streamableHttp',
          endpoint: 'https://oa.internal.example/mcp',
          authMode: 'hub-token',
          headers: { 'X-Client': 'tpcowork' },
          hubTokenBindings: [
            { target: 'header', key: 'X-Hub-Token', format: 'raw' },
            { target: 'query', key: 'access_token', format: 'raw' },
          ],
        },
      ],
    }

    const fromEnvelope = parseSkillHubMcpCatalog({ code: 200, message: 'ok', data: rawCatalog }, expiresAt)
    const fromRaw = parseSkillHubMcpCatalog(rawCatalog, expiresAt)
    expect(fromEnvelope).toEqual(fromRaw)
    expect(fromEnvelope).toEqual({
      managed: true,
      revision: 'rev-42',
      servers: [
        {
          name: 'a'.repeat(32),
          endpoint: 'https://open.example/mcp',
          label: 'a'.repeat(32),
          query: {},
          headers: {},
          authMode: 'none',
          roles: [],
          source: 'skillhub',
          expiresAt,
        },
        {
          name: 'juyuan-ds-mcp',
          endpoint: 'https://api.gildata.com/mcp-servers/juyuan',
          label: '聚源金融数据',
          description: '金融行情与财务数据',
          query: { token: 'fixed-q' },
          headers: { 'X-Vendor-Key': 'fixed-h' },
          authMode: 'fixed',
          timeoutSeconds: 90,
          roles: ['alpha_role', 'finance_suite'],
          source: 'skillhub',
          expiresAt,
        },
        {
          name: 'erp_assistant',
          endpoint: 'https://erp.internal.example/mcp',
          label: '内部 ERP',
          query: {},
          headers: {},
          authMode: 'hub-token',
          hubTokenBindings: [...DEFAULT_HUB_TOKEN_BINDINGS],
          roles: [],
          source: 'skillhub',
          expiresAt,
        },
        {
          name: 'oa-gateway',
          endpoint: 'https://oa.internal.example/mcp',
          label: '内部 OA',
          query: {},
          headers: { 'X-Client': 'tpcowork' },
          authMode: 'hub-token',
          hubTokenBindings: [
            { target: 'header', key: 'X-Hub-Token', format: 'raw' },
            { target: 'query', key: 'access_token', format: 'raw' },
          ],
          roles: [],
          source: 'skillhub',
          expiresAt,
        },
      ],
    })
  })

  it('handles managed: false cleanly without requiring servers', () => {
    expect(parseSkillHubMcpCatalog({ code: 200, data: { managed: false } }, expiresAt)).toEqual({
      managed: false,
      servers: [],
    })
    expect(parseSkillHubMcpCatalog({ managed: false, revision: 'rev-0', servers: [] }, expiresAt)).toEqual({
      managed: false,
      revision: 'rev-0',
      servers: [],
    })
  })

  it('skips malformed individual entries with credential-free warnings without failing valid siblings', () => {
    const skipped = vi.fn()
    const log = vi.fn()
    const valid = {
      name: 'good_server',
      displayName: 'Good Server',
      protocolType: 'streamableHttp',
      endpoint: 'https://good.example/mcp',
      authMode: 'none',
    }
    const result = parseSkillHubMcpCatalog({
      managed: true,
      servers: [
        valid,
        { ...valid, name: 'good_server' }, // duplicate
        { ...valid, name: 'x'.repeat(33) }, // 33 chars (> 32)
        { ...valid, name: 'UpperCase' }, // uppercase
        { ...valid, name: '-leading-dash' }, // invalid leading char
        { ...valid, name: 'sse_server', protocolType: 'sse' }, // unsupported protocol
        { ...valid, name: 'userinfo_url', endpoint: 'https://user:TOP_SECRET_1@bad.example/mcp' },
        { ...valid, name: 'query_url', endpoint: 'https://bad.example/mcp?token=TOP_SECRET_2' },
        { ...valid, name: 'fragment_url', endpoint: 'https://bad.example/mcp#frag' },
        { ...valid, name: 'ftp_url', endpoint: 'ftp://bad.example/mcp' },
        { ...valid, name: 'bad_auth', authMode: 'oauth' },
        { ...valid, name: 'bad_header', authMode: 'fixed', headers: { 'X-Test': 'val\r\ninjected' } },
        { ...valid, name: 'bad_binding', authMode: 'hub-token', hubTokenBindings: [{ target: 'cookie', key: 'sid', format: 'raw' }] },
        { ...valid, name: 'bad_roles', roles: 'finance_suite' },
      ],
    }, expiresAt, { skipped, log })

    expect(result.managed).toBe(true)
    expect(result.servers).toHaveLength(1)
    expect(result.servers[0]?.name).toBe('good_server')
    expect(skipped).toHaveBeenCalledTimes(13)
    expect(log).toHaveBeenCalledTimes(13)
    expect(JSON.stringify(skipped.mock.calls)).not.toContain('TOP_SECRET')
    expect(JSON.stringify(log.mock.calls)).not.toContain('TOP_SECRET')
  })

  it('throws on invalid top-level catalog shapes or non-200 envelopes', () => {
    expect(() => parseSkillHubMcpCatalog(null, expiresAt)).toThrow()
    expect(() => parseSkillHubMcpCatalog([], expiresAt)).toThrow()
    expect(() => parseSkillHubMcpCatalog({ code: 500, data: { managed: true, servers: [] } }, expiresAt)).toThrow()
    expect(() => parseSkillHubMcpCatalog({ managed: 'yes', servers: [] }, expiresAt)).toThrow()
    expect(() => parseSkillHubMcpCatalog({ managed: true, servers: 'not-array' }, expiresAt)).toThrow()
    expect(() => parseSkillHubMcpCatalog({ managed: true, revision: 123, servers: [] }, expiresAt)).toThrow()
  })
})
