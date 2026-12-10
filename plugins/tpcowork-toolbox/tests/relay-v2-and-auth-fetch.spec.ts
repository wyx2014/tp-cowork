import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import SessionStore from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as ShellEnvPlugin from '@deepseek-ai/dsh-shell-env'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { hubFixture, secret } from './tpcoworkhub-fixture.ts'
import { fingerprint, markerName, sha256, type SkillFile } from '../src/host/installer/files.ts'
import { applyAuthFetchTool, TP_AUTH_FETCH_TOOL_NAME } from '../src/host/skills/auth-fetch.ts'
import { RELAY_ERROR_HEADER, RELAY_KEY_HEADER, RELAY_TARGET_URL_HEADER } from '../src/host/tpcoworkhub/relay.ts'

const execFileAsync = promisify(execFile)

interface MockIntranetCall {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

async function startMockIntranet() {
  const calls: MockIntranetCall[] = []
  let statusOverride: number | undefined
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      calls.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body })
      if (req.url === '/api/oa/redirect') {
        res.writeHead(302, { location: 'https://evil.example/steal', 'set-cookie': 'redir=1' })
        res.end()
        return
      }
      const status = statusOverride ?? 200
      res.writeHead(status, {
        'content-type': 'application/json',
        'set-cookie': 'intranet_sid=should-be-stripped',
      })
      const parsedBody = body ? (() => { try { return JSON.parse(body) } catch { return body } })() : null
      res.end(JSON.stringify({
        ok: status >= 200 && status < 300,
        path: req.url,
        receivedAuth: req.headers.authorization ?? null,
        receivedCustomAuth: req.headers['x-oa-auth'] ?? null,
        receivedBody: parsedBody,
        echoedSecret: secret,
        echoedEncoded: encodeURIComponent(secret),
      }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => new Promise<void>(resolveDone => { server.closeAllConnections(); server.close(() => resolveDone()) }))
  const port = (server.address() as { port: number }).port
  return {
    base: `http://127.0.0.1:${String(port)}`,
    port,
    calls,
    setStatus: (status: number | undefined) => { statusOverride = status },
  }
}

async function fullRelayFixture() {
  const intranet = await startMockIntranet()
  const deniedServer = await startMockIntranet()
  const hub = await hubFixture()
  const { ctx } = hub

  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ShellEnvPlugin)
  applyAuthFetchTool(ctx)

  const waitForRelay = async () => {
    for (let i = 0; i < 60; i++) {
      const env = ctx.shellEnv.collect({} as never)
      if (env.DSH_TPCOWORK_API_URL) return env
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error('Relay did not start within timeout')
  }

  let skillAuthPayload: unknown = {
    version: 1,
    revision: 'rev-initial',
    targets: [
      {
        id: 'intranet-oa',
        label: '企业 OA 网关',
        schemes: ['http'],
        hostPattern: '127.0.0.1',
        ports: [intranet.port],
        pathPrefixes: ['/api/oa', '/api/hr'],
        // Legacy SkillHub fields included to prove backward compatibility
        inject: ['header'],
        tokenForms: ['bearer'],
        enabled: true,
      },
    ],
    revokedVersionIds: ['legacy-revoked-ver'],
  }

  hub.state.override = async (req, res) => {
    const path = req.url ?? ''
    if (path === '/tpcoworkapi/client-config') {
      if (req.headers.authorization !== `Bearer ${secret}` || hub.state.expired) {
        res.statusCode = 401
        res.end(JSON.stringify({ code: 401 }))
        return true
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        version: 1,
        userId: 'user-1',
        skillAuth: skillAuthPayload,
      }))
      return true
    }
    if (path === '/tpcoworkapi/skills/store-1') {
      if (req.headers.authorization !== `Bearer ${secret}` || hub.state.expired) {
        res.statusCode = 401
        res.end(JSON.stringify({ code: 401 }))
        return true
      }
      const files = hub.state.files.map(file => ({
        path: file.path,
        size: file.bytes.byteLength,
        sha256: file.sha256,
        contentType: 'application/octet-stream',
      }))
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        code: 200,
        message: 'ok',
        data: {
          skill: { id: 'store-1', slug: 'oa-hub-skill', description: 'OA hub skill' },
          // Legacy SkillHub detail fields included to prove backward compatibility
          latestVersion: {
            id: hub.state.versionId,
            version: '1.0.0',
            fingerprint: 'legacy-hub-fp',
            authGrantStatus: 'approved',
            authApprovedBy: 'admin-1',
            authApprovedAt: Date.now(),
            authAttestation: 'signed-legacy-attestation',
            authManifest: { mode: 'hub-token', targets: [`${intranet.base}/api/oa/`], inject: ['jsonBody'] },
          },
          files,
        },
      }))
      return true
    }
    return false
  }

  await hub.login()
  const relayEnv = await waitForRelay()

  const session = ctx.sessions.create(undefined, { meta: { cwd: hub.home } })
  const agent = { id: session.id, session, ctx } as unknown as import('@deepseek-ai/dsh-agent').Agent
  const dispose = ctx.agents.register(agent)
  await dispose.ready

  return {
    ...hub,
    intranet,
    deniedServer,
    relayEnv,
    agent,
    setSkillAuthPayload: (next: unknown) => {
      skillAuthPayload = next
      hub.service.getSkillAuthPolicyStore().clear()
    },
  }
}

describe('Slimmed Skill Auth allowlist, Relay /forward, tp_auth_fetch, and tpcowork_auth.py', () => {
  it('allows allowlisted targets via tp_auth_fetch (auto Bearer, Query/JSON placeholders, dual-auth, legacy injectAuth ignored), blocks non-allowlisted 403, and redacts echoed tokens', async () => {
    const fx = await fullRelayFixture()

    // 1. Standard Bearer auto-injection via tp_auth_fetch
    const res1 = await fx.ctx.tools.execute({
      callId: ToolCallId('call-1'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: {
        url: `${fx.intranet.base}/api/oa/leaves`,
        method: 'GET',
        query: { status: 'open' },
      },
      agent: fx.agent,
      signal: new AbortController().signal,
    })
    expect(res1.isError).toBe(false)
    const parsed1 = JSON.parse((res1.content[0] as { text: string }).text) as { status: number; body: Record<string, unknown>; headers: Record<string, string> }
    expect(parsed1.status).toBe(200)
    expect(parsed1.headers['set-cookie']).toBeUndefined()
    expect(parsed1.body.echoedSecret).toBe('[REDACTED]')
    expect(parsed1.body.echoedEncoded).toBe('[REDACTED]')
    expect(fx.intranet.calls.at(-1)?.headers.authorization).toBe(`Bearer ${secret}`)

    // 2. Dual-auth (fixed upstream Authorization + JSON body {{RAW_TOKEN}}) AND legacy undeclared `injectAuth: 'template'` arg accepted by defineTool
    const fixedAuth = 'Bearer fixed-gateway-service-token'
    const res2 = await fx.ctx.tools.execute({
      callId: ToolCallId('call-2'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: {
        url: `${fx.intranet.base}/api/oa/mcp`,
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          Authorization: fixedAuth,
          'X-OA-Auth': '{{BEARER_TOKEN}}',
        },
        query: { token: '{{RAW_TOKEN}}' },
        body: { jsonrpc: '2.0', id: 1, params: { arguments: { apiKey: '{{RAW_TOKEN}}' } } },
        injectAuth: 'template',
      },
      agent: fx.agent,
      signal: new AbortController().signal,
    })
    expect(res2.isError).toBe(false)
    const call2 = fx.intranet.calls.at(-1)!
    expect(call2.headers.authorization).toBe(fixedAuth)
    expect(call2.headers['x-oa-auth']).toBe(`Bearer ${secret}`)
    expect(new URL(`${fx.intranet.base}${call2.url}`).searchParams.get('token')).toBe(secret)
    expect(JSON.parse(call2.body).params.arguments.apiKey).toBe(secret)
    expect((res2.content[0] as { text: string }).text).not.toContain(secret)

    // 3. No placeholder + custom Authorization -> 400 invalid-authorization-header
    const res3 = await fx.ctx.tools.execute({
      callId: ToolCallId('call-3'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: {
        url: `${fx.intranet.base}/api/oa/mcp`,
        method: 'POST',
        headers: { Authorization: fixedAuth },
        body: { no: 'placeholder' },
      },
      agent: fx.agent,
      signal: new AbortController().signal,
    })
    expect(res3.isError).toBe(true)
    expect((res3.content[0] as { text: string }).text).toContain('invalid-authorization-header')

    // 4. Non-allowlisted server -> 403 target-not-allowed
    const res4 = await fx.ctx.tools.execute({
      callId: ToolCallId('call-4'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: {
        url: `${fx.deniedServer.base}/api/oa/steal`,
        method: 'GET',
      },
      agent: fx.agent,
      signal: new AbortController().signal,
    })
    expect(res4.isError).toBe(true)
    expect((res4.content[0] as { text: string }).text).toContain('target-not-allowed')
    expect(fx.deniedServer.calls).toHaveLength(0)

    // 5. Redirect 302 is never followed
    const res5 = await fx.ctx.tools.execute({
      callId: ToolCallId('call-5'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: { url: `${fx.intranet.base}/api/oa/redirect`, method: 'GET' },
      agent: fx.agent,
      signal: new AbortController().signal,
    })
    expect(res5.isError).toBe(false)
    const parsed5 = JSON.parse((res5.content[0] as { text: string }).text) as { status: number; headers: Record<string, string> }
    expect(parsed5.status).toBe(302)
    expect(parsed5.headers.location).toBe('https://evil.example/steal')
  })

  it('exposes process-scoped relay env, runs tpcowork_auth.py end-to-end (including caihui-stock-basic dual-auth pattern), blocks key leaks, and emits secret-free audit logs', async () => {
    const fx = await fullRelayFixture()
    const fixedServiceAuth = 'Bearer fixed-intranet-service-token-demo'
    const auditLogs: Array<{ event: string; data?: Record<string, unknown> }> = []
    fx.ctx.provide('tpcoworkDiagnostics' as never, {
      log(entry: { event: string; data?: Record<string, unknown> }) {
        auditLogs.push(entry)
      },
    } as never)

    // 1. Verify shellEnv exposes the 5 DSH_TPCOWORK_* vars with unified static placeholders and never the real token
    expect(Object.keys(fx.relayEnv).filter(k => k.startsWith('DSH_TPCOWORK_')).sort()).toEqual([
      'DSH_TPCOWORK_API_KEY',
      'DSH_TPCOWORK_API_URL',
      'DSH_TPCOWORK_BEARER_PLACEHOLDER',
      'DSH_TPCOWORK_PYTHON',
      'DSH_TPCOWORK_TOKEN_PLACEHOLDER',
    ])
    expect(fx.relayEnv.DSH_TPCOWORK_TOKEN_PLACEHOLDER).toBe('{{RAW_TOKEN}}')
    expect(fx.relayEnv.DSH_TPCOWORK_BEARER_PLACEHOLDER).toBe('{{BEARER_TOKEN}}')
    expect(Object.values(fx.relayEnv).join('\n')).not.toContain(secret)

    // 2. Bad X-TPCowork-Key is rejected with 403 bad-key
    const badKey = await fetch(`${fx.relayEnv.DSH_TPCOWORK_API_URL}/forward`, {
      method: 'GET',
      headers: {
        [RELAY_KEY_HEADER]: 'wrong-key',
        [RELAY_TARGET_URL_HEADER]: `${fx.intranet.base}/api/oa/leaves`,
      },
    })
    expect(badKey.status).toBe(403)
    expect(badKey.headers.get(RELAY_ERROR_HEADER)).toBe('bad-key')

    // 3. Raw /forward silently ignores legacy X-TPCowork-Auth-Mode header
    const legacyHeaderRes = await fetch(`${fx.relayEnv.DSH_TPCOWORK_API_URL}/forward`, {
      method: 'POST',
      headers: {
        [RELAY_KEY_HEADER]: fx.relayEnv.DSH_TPCOWORK_API_KEY!,
        [RELAY_TARGET_URL_HEADER]: `${fx.intranet.base}/api/oa/mcp`,
        'x-tpcowork-auth-mode': 'placeholder-only',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ apiKey: '{{RAW_TOKEN}}' }),
    })
    expect(legacyHeaderRes.status).toBe(200)

    // 4. Execute real Python using tpcowork_auth.py (standard Bearer + caihui-stock-basic exact pattern + error checks)
    const bundledPython = fx.relayEnv.DSH_TPCOWORK_PYTHON
    const useBundledPython = Boolean(bundledPython && existsSync(bundledPython))
    const pythonHelperDir = resolve(import.meta.dirname, '../resources/python')
    const pyScript = [
      'import json, os, sys',
      ...(useBundledPython ? [] : [`sys.path.insert(0, ${JSON.stringify(pythonHelperDir)})`]),
      'from tpcowork_auth import DEFAULT_TIMEOUT, get, post, BEARER_PLACEHOLDER, TOKEN_PLACEHOLDER, RelayError',
      'oa_url, mcp_url, denied_url, fixed_auth = sys.argv[1:5]',
      'r_bearer = get(oa_url)',
      'r_caihui = post(mcp_url, headers={"Accept": "application/json, text/event-stream", "Authorization": fixed_auth}, json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"arguments": {"apiKey": TOKEN_PLACEHOLDER, "bearer": BEARER_PLACEHOLDER}}}, auth_mode="placeholder-only")',
      'denied_code = leak_code = conflict_code = None',
      'try:',
      '    get(denied_url)',
      'except RelayError as err:',
      '    denied_code = err.code',
      'try:',
      '    post(mcp_url, headers={"Authorization": "Bearer " + os.environ["DSH_TPCOWORK_API_KEY"]}, json={"apiKey": "{{RAW_TOKEN}}"})',
      'except RelayError as err:',
      '    leak_code = err.code',
      'try:',
      '    post(mcp_url, headers={"Authorization": fixed_auth}, json={"no": "placeholder"})',
      'except RelayError as err:',
      '    conflict_code = err.code',
      'print(json.dumps({"timeout": DEFAULT_TIMEOUT, "bearer": r_bearer.json(), "caihui": r_caihui.json(), "denied": denied_code, "leak": leak_code, "conflict": conflict_code}))',
    ].join('\n')
    const { stdout } = await execFileAsync(useBundledPython ? bundledPython! : 'python3', [
      '-c', pyScript,
      `${fx.intranet.base}/api/oa/leaves`,
      `${fx.intranet.base}/api/oa/mcp`,
      `${fx.deniedServer.base}/api/oa/steal`,
      fixedServiceAuth,
    ], { env: { ...process.env, ...fx.relayEnv } })

    const pyOut = JSON.parse(stdout) as {
      timeout: number
      bearer: Record<string, unknown>
      caihui: { receivedAuth: string; echoedSecret: string }
      denied: string
      leak: string
      conflict: string
    }
    expect(pyOut.timeout).toBe(30)
    expect(pyOut.bearer.ok).toBe(true)
    expect(pyOut.bearer.echoedSecret).toBe('[REDACTED]')
    expect(pyOut.caihui.receivedAuth).toBe(fixedServiceAuth)
    expect(pyOut.caihui.echoedSecret).toBe('[REDACTED]')
    expect(pyOut.denied).toBe('target-not-allowed')
    expect(pyOut.leak).toBe('lease-key-leak-blocked')
    expect(pyOut.conflict).toBe('invalid-authorization-header')
    expect(stdout).not.toContain(secret)

    const caihuiUpstream = fx.intranet.calls.find(c => c.url === '/api/oa/mcp' && c.headers.authorization === fixedServiceAuth)!
    expect(JSON.parse(caihuiUpstream.body).params.arguments).toEqual({
      apiKey: secret,
      bearer: `Bearer ${secret}`,
    })

    // 5. Audit logs record booleans/rule metadata only — never Authorization or secret token
    const allowAudit = auditLogs.filter(entry => entry.event === 'skill-auth.allow')
    expect(allowAudit.some(entry => entry.data?.passthroughAuthorization === true)).toBe(true)
    expect(JSON.stringify(auditLogs)).not.toContain(fixedServiceAuth)
    expect(JSON.stringify(auditLogs)).not.toContain(secret)
  })

  it('preserves login on third-party 401, expires immediately on Hub 401 or logout, and supports slim client-config + legacy .toolbox-install.json', async () => {
    const fx = await fullRelayFixture()

    // 1. Bundled tpcowork-api-auth passes strictManifest (toolbox.json SHA-256 checksums!)
    const bundledInstall = await fx.installer.install({
      requestId: 'install-bundled-api-auth',
      source: { kind: 'bundled', resourceId: 'tpcowork-api-auth' },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })
    expect(bundledInstall.state).toBe('installed')

    // 2. Old SkillHub detail response (with authGrantStatus/authAttestation) installs cleanly
    const skillBytes = Buffer.from('---\nname: oa-hub-skill\ndescription: Legacy metadata.auth skill\nmetadata:\n  auth:\n    mode: hub-token\n    targets:\n      - https://isp.tpasset.com/api/oa/\n---\n# OA Skill\n')
    const files: SkillFile[] = [{ path: 'SKILL.md', bytes: skillBytes, sha256: sha256(skillBytes) }]
    const fp = fingerprint(files)
    fx.state.files = files
    fx.state.versionId = 'ver-legacy-1'
    const hubInstall = await fx.service.install(fx.installRequest('req-install-legacy-hub', fp))
    expect(hubInstall.state).toBe('installed')

    // 3. Existing on-disk skill whose .toolbox-install.json contains a legacy `authGrant` still loads & passes owned()
    const legacyDir = join(fx.userRoot, 'oa-hub-skill')
    const legacyMarkerPath = join(legacyDir, markerName)
    await writeFile(legacyMarkerPath, JSON.stringify({
      owner: 'tpcowork-toolbox',
      source: 'tpcoworkhub:store-1',
      fingerprint: fp,
      requestId: 'req-old',
      version: 'ver-legacy-1',
      authGrant: {
        versionId: 'ver-legacy-1',
        fingerprint: fp,
        hubFingerprint: 'hub-fp-old',
        authGrantStatus: 'approved',
        authAttestation: 'old-attestation',
      },
    }))
    await expect(fx.installer.owned(legacyDir)).resolves.toMatchObject({ source: 'tpcoworkhub:store-1', fingerprint: fp })
    const inv = await fx.ctx.toolboxSkills.inventory({})
    expect(inv.items.find(i => i.name === 'oa-hub-skill')).toMatchObject({ origin: 'tpcoworkhub', managed: true })

    // 4. Slim SkillHub client-config (minimal targets only) works seamlessly
    fx.setSkillAuthPayload({
      targets: [{ hostPattern: '127.0.0.1', ports: [fx.intranet.port], pathPrefixes: ['/api/oa'] }],
    })
    const slimRes = await fetch(`${fx.relayEnv.DSH_TPCOWORK_API_URL}/forward`, {
      method: 'GET',
      headers: {
        [RELAY_KEY_HEADER]: fx.relayEnv.DSH_TPCOWORK_API_KEY!,
        [RELAY_TARGET_URL_HEADER]: `${fx.intranet.base}/api/oa/ping`,
      },
    })
    expect(slimRes.status).toBe(200)

    // 5. Third-party intranet 401 passes through WITHOUT expiring TP Cowork session
    fx.intranet.setStatus(401)
    const thirdParty401 = await fetch(`${fx.relayEnv.DSH_TPCOWORK_API_URL}/forward`, {
      method: 'GET',
      headers: {
        [RELAY_KEY_HEADER]: fx.relayEnv.DSH_TPCOWORK_API_KEY!,
        [RELAY_TARGET_URL_HEADER]: `${fx.intranet.base}/api/oa/forbidden`,
      },
    })
    expect(thirdParty401.status).toBe(401)
    expect((await fx.service.account()).state).toBe('signed_in')
    fx.intranet.setStatus(undefined)

    // 6. Hub 401 immediately expires TP Cowork session (aligned with PR #29)
    fx.state.expired = true
    const hub401 = await fetch(`${fx.relayEnv.DSH_TPCOWORK_API_URL}/forward`, {
      method: 'POST',
      headers: {
        [RELAY_KEY_HEADER]: fx.relayEnv.DSH_TPCOWORK_API_KEY!,
        [RELAY_TARGET_URL_HEADER]: `${fx.endpoint}/tpcoworkapi/convex/query`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: 'users:me', args: {} }),
    })
    expect(hub401.status).toBe(401)
    expect((await fx.service.account()).state).toBe('expired')

    // 7. Re-login then logout immediately blocks both /forward and tp_auth_fetch
    fx.state.expired = false
    await fx.login()
    await fx.service.logout()
    const afterLogoutRelay = await fetch(`${fx.relayEnv.DSH_TPCOWORK_API_URL}/forward`, {
      method: 'GET',
      headers: {
        [RELAY_KEY_HEADER]: fx.relayEnv.DSH_TPCOWORK_API_KEY!,
        [RELAY_TARGET_URL_HEADER]: `${fx.intranet.base}/api/oa/leaves`,
      },
    })
    expect(afterLogoutRelay.status).toBe(401)
    expect(afterLogoutRelay.headers.get(RELAY_ERROR_HEADER)).toBe('login-required')

    const afterLogoutTool = await fx.ctx.tools.execute({
      callId: ToolCallId('after-logout-tool'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
      agent: fx.agent,
      signal: new AbortController().signal,
    })
    expect(afterLogoutTool.isError).toBe(true)
    expect((afterLogoutTool.content[0] as { text: string }).text).toContain('连接使用')
  })
})
