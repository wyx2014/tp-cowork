import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import SessionStore from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as ShellEnvPlugin from '@deepseek-ai/dsh-shell-env'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import { hubFixture, secret } from './tpcoworkhub-fixture.ts'
import { fingerprint, sha256, type SkillFile } from '../src/host/installer/files.ts'
import { applyAuthFetchTool, TP_AUTH_FETCH_TOOL_NAME } from '../src/host/skills/auth-fetch.ts'
import { CONSENT_GRANTS_FILENAME, SkillAuthConsentQueue } from '../src/host/tpcoworkhub/skill-auth-consent.ts'
import { RELAY_ERROR_HEADER, RELAY_KEY_HEADER, RELAY_TARGET_URL_HEADER, RELAY_AUTH_MODE_HEADER } from '../src/host/tpcoworkhub/relay.ts'

const execFileAsync = promisify(execFile)

interface MockIntranetCall {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

async function startMockIntranet() {
  const calls: MockIntranetCall[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      calls.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body })
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'intranet_sid=should-be-stripped',
      })
      const parsedBody = body ? (() => { try { return JSON.parse(body) } catch { return body } })() : null
      res.end(JSON.stringify({
        ok: true,
        path: req.url,
        receivedAuth: req.headers.authorization ?? null,
        receivedCustomAuth: req.headers['x-oa-auth'] ?? null,
        receivedBody: parsedBody,
        // Deliberately echo token to verify Host redaction!
        echoedSecret: secret,
        echoedEncoded: encodeURIComponent(secret),
      }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => new Promise<void>(resolveDone => { server.closeAllConnections(); server.close(() => resolveDone()) }))
  const port = (server.address() as { port: number }).port
  return { base: `http://127.0.0.1:${String(port)}`, port, calls }
}

async function fullRelayFixture() {
  const intranet = await startMockIntranet()
  const deniedServer = await startMockIntranet()
  const hub = await hubFixture()
  const { ctx } = hub

  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ShellEnvPlugin)
  applyAuthFetchTool(ctx)

  // Wait until ToolboxTpcoworkHub's shellEnv relay contributor has mounted.
  const waitForRelay = async () => {
    for (let i = 0; i < 60; i++) {
      const env = ctx.shellEnv.collect({} as never)
      if (env.DSH_TPCOWORK_API_URL) return env
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error('Relay did not start within timeout')
  }

  let policyTargets = [
    {
      id: 'intranet-oa',
      label: '企业 OA 网关',
      schemes: ['http' as const],
      hostPattern: '127.0.0.1',
      ports: [intranet.port],
      pathPrefixes: ['/api/oa', '/api/hr'],
      inject: ['header' as const, 'query' as const, 'jsonBody' as const],
      tokenForms: ['bearer' as const, 'raw' as const],
      enabled: true,
    },
  ]
  let revokedVersionIds: string[] = []
  let verifyResponse: Record<string, { versionId: string; authGrantStatus: string; valid: boolean; fingerprintMatch: boolean; authManifest?: unknown }> = {}
  let verifyHandler: ((versions: { versionId: string; fingerprint: string }[]) => unknown) | undefined
  const verifyRequests: { versionId: string; fingerprint: string }[] = []
  let detailAuthGrant: {
    fingerprint?: string
    authManifest?: unknown
    authGrantStatus?: string
    authApprovedBy?: string
    authApprovedAt?: number
    authAttestation?: string
  } = {}

  hub.state.override = async (req, res, bytes) => {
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
        skillAuth: {
          version: 1,
          revision: `rev-${String(Date.now())}`,
          targets: policyTargets,
          revokedVersionIds,
        },
      }))
      return true
    }
    if (path === '/tpcoworkapi/skill-auth/verify') {
      if (req.headers.authorization !== `Bearer ${secret}` || hub.state.expired) {
        res.statusCode = 401
        res.end(JSON.stringify({ code: 401 }))
        return true
      }
      const parsed = JSON.parse(bytes.toString('utf8')) as { versions: { versionId: string; fingerprint: string }[] }
      verifyRequests.push(...parsed.versions)
      const results = verifyHandler
        ? verifyHandler(parsed.versions)
        : parsed.versions.map(v => verifyResponse[v.versionId] ?? {
          versionId: v.versionId,
          authGrantStatus: revokedVersionIds.includes(v.versionId) ? 'revoked' : 'approved',
          valid: !revokedVersionIds.includes(v.versionId),
          fingerprintMatch: true,
        })
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 200, message: 'ok', data: { results } }))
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
          latestVersion: {
            id: hub.state.versionId,
            version: '1.0.0',
            ...detailAuthGrant,
          },
          files,
        },
      }))
      return true
    }
    return false
  }

  // Register a dummy `bash` tool that simply returns the collected `ctx.shellEnv` so we can verify
  // execution-scoped lease minting and immediate foreground revocation via `tools/execute` waterfall!
  ctx.tools.register(defineTool({
    name: 'bash',
    description: 'Test bash tool capturing shellEnv',
    parameters: {
      command: { type: 'string', required: true },
      run_in_background: { type: 'boolean' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const collected = ctx.shellEnv.collect(exec)
      return { env: collected, bg: Boolean((args as { run_in_background?: boolean }).run_in_background) }
    },
  }))

  await hub.login()
  const fallbackEnv = await waitForRelay()

  const createAgentWithSkill = async (skillNames: string[]) => {
    const session = ctx.sessions.create(undefined, { meta: { cwd: hub.home } })
    const agent = { id: session.id, session, ctx } as unknown as import('@deepseek-ai/dsh-agent').Agent
    const dispose = ctx.agents.register(agent)
    await dispose.ready
    for (const skillName of skillNames) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `<skill_content name="${skillName}"></skill_content>` }],
        source: { kind: 'skill-invocation', name: skillName, form: 'instructions' },
      }), { surfaceOp: 'append' })
    }
    return { session, agent, dispose }
  }

  return {
    ...hub,
    intranet,
    deniedServer,
    fallbackEnv,
    createAgentWithSkill,
    setPolicyTargets: (next: typeof policyTargets) => { policyTargets = next; hub.service.getSkillAuthPolicyStore().clear() },
    setRevokedVersionIds: (next: string[]) => { revokedVersionIds = next; hub.service.getSkillAuthPolicyStore().clear() },
    setVerifyResponse: (next: typeof verifyResponse) => { verifyResponse = next },
    setVerifyHandler: (next: typeof verifyHandler) => { verifyHandler = next },
    verifyRequests,
    setDetailAuthGrant: (next: typeof detailAuthGrant) => { detailAuthGrant = next },
  }
}

function makeHubSkillFiles(name: string, targetPrefix: string): SkillFile[] {
  const bytes = Buffer.from([
    '---',
    `name: ${name}`,
    'description: Enterprise OA skill',
    'metadata:',
    '  auth:',
    '    mode: hub-token',
    '    targets:',
    `      - ${targetPrefix}`,
    '    inject:',
    '      - header',
    '      - query',
    '      - jsonBody',
    '    reason: Access OA leaves',
    '---',
    '# OA Skill',
    'Use tp_auth_fetch to query OA leaves.',
    '',
  ].join('\n'))
  return [{ path: 'SKILL.md', bytes, sha256: sha256(bytes) }]
}

describe('Relay v2, SkillAuthGatekeeper, tp_auth_fetch, consent modal, and tpcowork_auth.py', () => {
  it('auto-allows unmodified bundled skill via tp_auth_fetch & /forward, injects Header/Query/JSON Body, and redacts echoed tokens', async () => {
    const fx = await fullRelayFixture()
    const installed = await fx.installer.install({
      requestId: 'install-bundled-auth',
      source: { kind: 'bundled', resourceId: 'tpcowork-api-auth' },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })
    expect(installed.state).toBe('installed')

    const { agent } = await fx.createAgentWithSkill(['tpcowork-api-auth'])

    // 1. tp_auth_fetch with JSON-RPC Body + Custom Header + Query placeholder injection
    const toolResult = await fx.ctx.tools.execute({
      callId: ToolCallId('call-auth-fetch-1'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: {
        url: `${fx.intranet.base}/api/oa/rpc`,
        method: 'POST',
        headers: { 'X-OA-Auth': '{{BEARER_TOKEN}}' },
        query: { raw: '{{RAW_TOKEN}}' },
        body: { jsonrpc: '2.0', id: 1, params: { auth: '{{BEARER_TOKEN}}', token: '{{RAW_TOKEN}}' } },
        injectAuth: 'template',
      },
      agent,
      signal: new AbortController().signal,
    })
    expect(toolResult.isError).toBe(false)
    const rendered = JSON.parse((toolResult.content[0] as { text: string }).text) as {
      status: number
      ok: boolean
      headers: Record<string, string>
      body: Record<string, unknown>
    }
    expect(rendered.status).toBe(200)
    expect(rendered.ok).toBe(true)
    expect(rendered.headers['set-cookie']).toBeUndefined()
    // Echoed secret MUST be redacted from tool response!
    expect(JSON.stringify(rendered)).not.toContain(secret)
    expect(rendered.body.echoedSecret).toBe('[REDACTED]')
    expect(rendered.body.echoedEncoded).toBe('[REDACTED]')

    // Verify upstream actually received the real token in custom header, query, and JSON body!
    const lastCall = fx.intranet.calls.at(-1)!
    expect(lastCall.headers['x-oa-auth']).toBe(`Bearer ${secret}`)
    expect(new URL(lastCall.url, 'http://127.0.0.1').searchParams.get('raw')).toBe(secret)
    expect(JSON.parse(lastCall.body).params).toEqual({ auth: `Bearer ${secret}`, token: secret })

    // 2. Non-allowlisted target is hard-denied with 403 even for trusted bundled skill
    const denied = await fx.ctx.tools.execute({
      callId: ToolCallId('call-auth-fetch-denied'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: { url: `${fx.deniedServer.base}/api/oa/steal`, method: 'GET' },
      agent,
      signal: new AbortController().signal,
    })
    expect(denied.isError).toBe(true)
    expect((denied.content[0] as { text: string }).text).toContain('target-not-allowed')
    expect(fx.deniedServer.calls).toHaveLength(0)
  })

  it('auto-allows approved unmodified tpcoworkhub skill within declared targets, enforces least privilege, and downgrades on 1-byte tamper or revocation', async () => {
    const fx = await fullRelayFixture()
    const files = makeHubSkillFiles('oa-hub-skill', `${fx.intranet.base}/api/oa/`)
    const fp = fingerprint(files)
    fx.state.files = files
    fx.state.versionId = 'ver-oa-1'
    fx.setDetailAuthGrant({
      authManifest: {
        mode: 'hub-token',
        targets: [`${fx.intranet.base}/api/oa/`],
        inject: ['header', 'query', 'jsonBody'],
        reason: 'Access OA leaves',
      },
      authGrantStatus: 'approved',
      authApprovedBy: 'admin-1',
      authApprovedAt: Date.now(),
      authAttestation: 'signed-attestation-v1',
    })
    fx.setVerifyResponse({
      'ver-oa-1': {
        versionId: 'ver-oa-1',
        authGrantStatus: 'approved',
        valid: true,
        fingerprintMatch: true,
        authManifest: {
          mode: 'hub-token',
          targets: [`${fx.intranet.base}/api/oa/`],
          inject: ['header', 'query', 'jsonBody'],
        },
      },
    })

    const installed = await fx.service.install(fx.installRequest('req-install-oa', fp))
    expect(installed.state).toBe('installed')
    const inv = await fx.ctx.toolboxSkills.inventory({})
    expect(inv.items.find(i => i.name === 'oa-hub-skill')?.authStatus).toBe('approved')

    const { agent } = await fx.createAgentWithSkill(['oa-hub-skill'])

    // 1. Inside declared target -> auto-allowed with zero consent prompts
    const ok = await fx.ctx.tools.execute({
      callId: ToolCallId('hub-ok'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
      agent,
      signal: new AbortController().signal,
    })
    expect(ok.isError).toBe(false)
    expect(fx.intranet.calls.at(-1)?.headers.authorization).toBe(`Bearer ${secret}`)

    // 2. Enterprise allowlist includes /api/hr, but skill only declared /api/oa -> least-privilege deny!
    const outOfScope = await fx.ctx.tools.execute({
      callId: ToolCallId('hub-oos'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: { url: `${fx.intranet.base}/api/hr/salary`, method: 'GET' },
      agent,
      signal: new AbortController().signal,
    })
    expect(outOfScope.isError).toBe(true)
    expect((outOfScope.content[0] as { text: string }).text).toContain('declared-target-mismatch')

    // 3. Revocation via revokedVersionIds immediately blocks auto-allow & reflects in inventory authStatus!
    fx.setRevokedVersionIds(['ver-oa-1'])
    const consentQueue = fx.service.getSkillAuthConsentQueue()
    let seenStatus = ''
    const unsub = consentQueue.subscribe(() => {
      const pending = consentQueue.pendingSnapshots()[0]
      if (pending) {
        seenStatus = pending.skills[0]?.status ?? ''
        void consentQueue.resolve(pending.id, 'deny')
      }
    })
    const afterRevoke = await fx.ctx.tools.execute({
      callId: ToolCallId('hub-revoked'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
      agent,
      signal: new AbortController().signal,
    })
    unsub()
    expect(afterRevoke.isError).toBe(true)
    expect(seenStatus).toBe('revoked')
    expect((await fx.ctx.toolboxSkills.inventory({})).items.find(i => i.name === 'oa-hub-skill')?.authStatus).toBe('revoked')

    // 4. Restore non-revoked policy, then tamper 1 byte on disk -> immediately downgraded to `modified`!
    fx.setRevokedVersionIds([])
    const skillMdPath = join(fx.userRoot, 'oa-hub-skill', 'SKILL.md')
    await writeFile(skillMdPath, Buffer.concat([files[0]!.bytes, Buffer.from(' ')]))
    expect((await fx.ctx.toolboxSkills.inventory({})).items.find(i => i.name === 'oa-hub-skill')?.authStatus).toBe('modified')

    let tamperStatus = ''
    const unsub2 = consentQueue.subscribe(() => {
      const pending = consentQueue.pendingSnapshots()[0]
      if (pending) {
        tamperStatus = pending.skills[0]?.status ?? ''
        void consentQueue.resolve(pending.id, 'deny')
      }
    })
    const afterTamper = await fx.ctx.tools.execute({
      callId: ToolCallId('hub-tampered'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
      agent,
      signal: new AbortController().signal,
    })
    unsub2()
    expect(afterTamper.isError).toBe(true)
    expect(tamperStatus).toBe('modified')
  })

  it('downgrades mixed sessions (trusted bundled + local user skill) and enforces owner-only consent, 0o600 always-grant, and fingerprint invalidation', async () => {
    const fx = await fullRelayFixture()
    await fx.installer.install({
      requestId: 'install-bundled-mixed',
      source: { kind: 'bundled', resourceId: 'tpcowork-api-auth' },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })

    // Create a local user skill
    const localDir = join(fx.userRoot, 'local-oa-helper')
    await mkdir(localDir, { recursive: true })
    const localSkillMd = join(localDir, 'SKILL.md')
    await writeFile(localSkillMd, '---\nname: local-oa-helper\ndescription: Local test skill\n---\nBody v1\n')

    const { agent } = await fx.createAgentWithSkill(['tpcowork-api-auth', 'local-oa-helper'])
    const ownerPeer = new Peer(fx.ctx, { principal: { kind: 'owner' } })
    const guestPeer = new Peer(fx.ctx, { principal: { kind: 'guest' } as never })
    const consentQueue = fx.service.getSkillAuthConsentQueue()

    // Subscribe so queue knows an interactive client is attached.
    let promptCount = 0
    let nextDecision: 'deny' | 'allow-session' | 'allow-always' = 'deny'
    let capturedId = ''
    const unsub = consentQueue.subscribe(() => {
      const pending = consentQueue.pendingSnapshots()[0]
      if (!pending || pending.id === capturedId) return
      capturedId = pending.id
      promptCount++
      // Verify non-owner RPC is rejected!
      void fx.ctx.typertGateway.invoke({
        peer: guestPeer,
        namespace: 'toolboxTpcoworkHub',
        method: 'resolveSkillAuthConsent',
        args: { request: { id: pending.id, decision: 'allow-session' } },
      }).then(() => { throw new Error('guest should have been rejected') }, () => {
        // Now resolve as real owner peer via Typert Gateway!
        return fx.ctx.typertGateway.invoke({
          peer: ownerPeer,
          namespace: 'toolboxTpcoworkHub',
          method: 'resolveSkillAuthConsent',
          args: { request: { id: pending.id, decision: nextDecision } },
        })
      })
    })

    try {
      // 1. Deny -> blocked
      nextDecision = 'deny'
      const denied = await fx.ctx.tools.execute({
        callId: ToolCallId('mixed-deny'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
        agent,
        signal: new AbortController().signal,
      })
      expect(denied.isError).toBe(true)
      expect((denied.content[0] as { text: string }).text).toContain('consent-denied')
      expect(promptCount).toBe(1)

      // 2. Allow-session -> succeeds and reuses in-memory session grant without re-prompting
      nextDecision = 'allow-session'
      const firstAllow = await fx.ctx.tools.execute({
        callId: ToolCallId('mixed-allow-1'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
        agent,
        signal: new AbortController().signal,
      })
      expect(firstAllow.isError).toBe(false)
      expect(promptCount).toBe(2)

      const secondAllow = await fx.ctx.tools.execute({
        callId: ToolCallId('mixed-allow-2'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
        agent,
        signal: new AbortController().signal,
      })
      expect(secondAllow.isError).toBe(false)
      expect(promptCount).toBe(2) // Reused session grant!

      // 3. New session -> prompts again; choose allow-always -> persisted to 0o600 file!
      const { agent: agent2 } = await fx.createAgentWithSkill(['local-oa-helper'])
      nextDecision = 'allow-always'
      const always1 = await fx.ctx.tools.execute({
        callId: ToolCallId('always-1'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
        agent: agent2,
        signal: new AbortController().signal,
      })
      expect(always1.isError).toBe(false)
      expect(promptCount).toBe(3)

      const grantsFile = join(fx.dir, CONSENT_GRANTS_FILENAME)
      const fileStat = await stat(grantsFile)
      expect(fileStat.mode & 0o777).toBe(0o600)

      // Third session with SAME unmodified local skill -> auto-reuses persisted always grant (zero prompt)!
      const { agent: agent3 } = await fx.createAgentWithSkill(['local-oa-helper'])
      const always2 = await fx.ctx.tools.execute({
        callId: ToolCallId('always-2'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
        agent: agent3,
        signal: new AbortController().signal,
      })
      expect(always2.isError).toBe(false)
      expect(promptCount).toBe(3)

      // 4. Edit 1 byte of local-oa-helper -> persisted always-grant MUST stop matching and prompt again!
      await writeFile(localSkillMd, '---\nname: local-oa-helper\ndescription: Local test skill\n---\nBody v2!\n')
      nextDecision = 'deny'
      const afterEdit = await fx.ctx.tools.execute({
        callId: ToolCallId('always-after-edit'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
        agent: agent3,
        signal: new AbortController().signal,
      })
      expect(afterEdit.isError).toBe(true)
      expect(promptCount).toBe(4)
    } finally {
      unsub()
    }
  })

  it('mints execution-scoped Relay leases with 5 DSH_TPCOWORK_* vars, revokes after foreground completion, runs tpcowork_auth.py via /forward, and invalidates on logout', async () => {
    const fx = await fullRelayFixture()
    await fx.installer.install({
      requestId: 'install-bundled-lease',
      source: { kind: 'bundled', resourceId: 'tpcowork-api-auth' },
      scope: { kind: 'user' },
      conflict: 'replace-owned',
    })
    const { agent } = await fx.createAgentWithSkill(['tpcowork-api-auth'])

    // 1. Foreground bash call receives all 5 DSH_TPCOWORK_* vars (never the real token), and lease is revoked immediately after!
    const fgRes = await fx.ctx.tools.execute({
      callId: ToolCallId('bash-fg'),
      name: 'bash',
      arguments: { command: 'echo test' },
      agent,
      signal: new AbortController().signal,
    })
    expect(fgRes.isError).toBe(false)
    const fgEnv = (JSON.parse((fgRes.content[0] as { text: string }).text) as { env: Record<string, string> }).env
    expect(Object.keys(fgEnv).filter(k => k.startsWith('DSH_TPCOWORK_')).sort()).toEqual([
      'DSH_TPCOWORK_API_KEY',
      'DSH_TPCOWORK_API_URL',
      'DSH_TPCOWORK_BEARER_PLACEHOLDER',
      'DSH_TPCOWORK_PYTHON',
      'DSH_TPCOWORK_TOKEN_PLACEHOLDER',
    ])
    expect(Object.values(fgEnv).join('\n')).not.toContain(secret)
    expect(fgEnv.DSH_TPCOWORK_TOKEN_PLACEHOLDER).toMatch(/^__TPCOWORK_TOKEN_[a-f0-9]{24}__$/u)
    expect(fgEnv.DSH_TPCOWORK_BEARER_PLACEHOLDER).toMatch(/^__TPCOWORK_BEARER_[a-f0-9]{24}__$/u)

    // Revoked immediately after foreground call finishes!
    const afterFg = await fetch(`${fgEnv.DSH_TPCOWORK_API_URL}/forward`, {
      method: 'GET',
      headers: {
        [RELAY_KEY_HEADER]: fgEnv.DSH_TPCOWORK_API_KEY!,
        [RELAY_TARGET_URL_HEADER]: `${fx.intranet.base}/api/oa/leaves`,
      },
    })
    expect(afterFg.status).toBe(403)
    expect(afterFg.headers.get(RELAY_ERROR_HEADER)).toBe('bad-key')

    // 2. Background bash call keeps lease alive so a script (`tpcowork_auth.py`) can call `/forward`!
    const bgRes = await fx.ctx.tools.execute({
      callId: ToolCallId('bash-bg'),
      name: 'bash',
      arguments: { command: 'sleep 1', run_in_background: true },
      agent,
      signal: new AbortController().signal,
    })
    const bgEnv = (JSON.parse((bgRes.content[0] as { text: string }).text) as { env: Record<string, string> }).env

    // Execute real Python importing our zero-dependency `tpcowork_auth.py` module!
    // When `DSH_TPCOWORK_PYTHON` is staged, import directly WITHOUT `sys.path.insert` to verify built-in packaging.
    const bundledPython = bgEnv.DSH_TPCOWORK_PYTHON
    const useBundledPython = Boolean(bundledPython && existsSync(bundledPython))
    const pythonHelperDir = resolve(import.meta.dirname, '../resources/python')
    const pyScript = [
      'import json, sys',
      ...(useBundledPython ? [] : [`sys.path.insert(0, ${JSON.stringify(pythonHelperDir)})`]),
      'from tpcowork_auth import get, post, BEARER_PLACEHOLDER, TOKEN_PLACEHOLDER, RelayError',
      'r1 = get(sys.argv[1])',
      'r2 = post(sys.argv[2], json={"jsonrpc": "2.0", "params": {"auth": BEARER_PLACEHOLDER, "raw": TOKEN_PLACEHOLDER}}, auth_mode="placeholder-only")',
      'blocked = None',
      'try:',
      '    get(sys.argv[3])',
      'except RelayError as err:',
      '    blocked = err.code',
      'print(json.dumps({"r1": r1.json(), "r2": r2.json(), "blocked": blocked}))',
    ].join('\n')
    const { stdout } = await execFileAsync(useBundledPython ? bundledPython! : 'python3', [
      '-c', pyScript,
      `${fx.intranet.base}/api/oa/leaves`,
      `${fx.intranet.base}/api/oa/rpc`,
      `${fx.deniedServer.base}/api/oa/steal`,
    ], { env: { ...process.env, ...bgEnv } })
    const pyOut = JSON.parse(stdout) as { r1: Record<string, unknown>; r2: Record<string, unknown>; blocked: string }
    expect(pyOut.r1.ok).toBe(true)
    expect(pyOut.r1.echoedSecret).toBe('[REDACTED]')
    expect(pyOut.r2.ok).toBe(true)
    expect(pyOut.r2.echoedSecret).toBe('[REDACTED]')
    expect(pyOut.blocked).toBe('target-not-allowed')
    expect(stdout).not.toContain(secret)
    const rpcReceived = JSON.parse(fx.intranet.calls.at(-1)!.body) as { params: { auth: string; raw: string } }
    expect(rpcReceived.params).toEqual({ auth: `Bearer ${secret}`, raw: secret })

    // 3. Logout immediately revokes active background leases and rejects tp_auth_fetch!
    await fx.service.logout()
    const afterLogoutRelay = await fetch(`${bgEnv.DSH_TPCOWORK_API_URL}/forward`, {
      method: 'GET',
      headers: {
        [RELAY_KEY_HEADER]: bgEnv.DSH_TPCOWORK_API_KEY!,
        [RELAY_TARGET_URL_HEADER]: `${fx.intranet.base}/api/oa/leaves`,
        [RELAY_AUTH_MODE_HEADER]: 'auto',
      },
    })
    expect(afterLogoutRelay.status).toBe(403)
    expect(afterLogoutRelay.headers.get(RELAY_ERROR_HEADER)).toBe('bad-key')

    const afterLogoutTool = await fx.ctx.tools.execute({
      callId: ToolCallId('after-logout-tool'),
      name: TP_AUTH_FETCH_TOOL_NAME,
      arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
      agent,
      signal: new AbortController().signal,
    })
    expect(afterLogoutTool.isError).toBe(true)
    expect((afterLogoutTool.content[0] as { text: string }).text).toContain('连接使用')
  })

  it('fails closed cleanly on consent queue timeout and no-client conditions', async () => {
    const fx = await fullRelayFixture()
    const queue = new SkillAuthConsentQueue({ profileDir: fx.dir, timeoutMs: 80, noClientGraceMs: 25 })
    try {
      // No watcher attached -> fails closed quickly with no-client
      const noClient = await queue.requestConsent({
        sessionId: 's1',
        hubEndpoint: fx.endpoint,
        accountId: 'user-1',
        skills: [{ name: 'local-x', origin: 'user', status: 'local', fingerprint: 'abc' }],
        targetRuleId: 'intranet-oa',
        targetLabel: '企业 OA',
        targetOrigin: fx.intranet.base,
        targetPathPrefix: '/api/oa',
        targetUrl: `${fx.intranet.base}/api/oa/leaves`,
        injectModes: ['header'],
      })
      expect(noClient).toEqual({ allowed: false, reason: 'no-client' })

      // Watcher attached but user never clicks -> fails closed on timeout
      const unsub = queue.subscribe(() => {})
      const timedOut = await queue.requestConsent({
        sessionId: 's1',
        hubEndpoint: fx.endpoint,
        accountId: 'user-1',
        skills: [{ name: 'local-x', origin: 'user', status: 'local', fingerprint: 'abc' }],
        targetRuleId: 'intranet-oa',
        targetLabel: '企业 OA',
        targetOrigin: fx.intranet.base,
        targetPathPrefix: '/api/oa',
        targetUrl: `${fx.intranet.base}/api/oa/leaves`,
        injectModes: ['header'],
      })
      unsub()
      expect(timedOut).toEqual({ allowed: false, reason: 'timeout' })
    } finally {
      queue.dispose()
    }
  })

  it('sends SkillHub hubFingerprint (distinct from local marker.fingerprint) to /skill-auth/verify, auto-allows unmodified installs, and downgrades on 1-byte disk edit', async () => {
    const fx = await fullRelayFixture()
    const files = makeHubSkillFiles('oa-hub-skill', `${fx.intranet.base}/api/oa/`)
    const localFp = fingerprint(files)
    // Mirror real SkillHub server fingerprint algorithm: SHA-256(sorted "<path>:<sha256>\n")
    const serverVersionFingerprint = sha256(
      [...files].sort((a, b) => a.path.localeCompare(b.path)).map(file => `${file.path}:${file.sha256}\n`).join(''),
    )
    expect(serverVersionFingerprint).not.toBe(localFp)

    fx.state.files = files
    fx.state.versionId = 'ver-oa-separate-fp'
    const authManifest = {
      mode: 'hub-token' as const,
      targets: [`${fx.intranet.base}/api/oa/`],
      inject: ['header' as const, 'query' as const, 'jsonBody' as const],
      reason: 'Access OA leaves',
    }
    fx.setDetailAuthGrant({
      fingerprint: serverVersionFingerprint,
      authManifest,
      authGrantStatus: 'approved',
      authApprovedBy: 'admin-1',
      authApprovedAt: Date.now(),
      authAttestation: 'signed-attestation-separate-fp',
    })
    // Mirror SkillHub's exact SkillsServiceImpl.verifySkillAuthVersions map response and strict fingerprint match check.
    fx.setVerifyHandler(versions => Object.fromEntries(versions.map(item => {
      const fingerprintMatches = item.fingerprint === serverVersionFingerprint
      const valid = fingerprintMatches && item.versionId === 'ver-oa-separate-fp'
      return [item.versionId, {
        valid,
        authGrantStatus: 'approved',
        authManifest,
        fingerprintMatches,
        skillApproved: true,
        authAttestation: valid ? 'signed-attestation-separate-fp' : null,
      }]
    })))

    const installed = await fx.service.install(fx.installRequest('req-install-separate-fp', localFp))
    expect(installed.state).toBe('installed')

    const markerPath = join(fx.userRoot, 'oa-hub-skill', '.toolbox-install.json')
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as {
      fingerprint: string
      authGrant?: { versionId: string; fingerprint: string; hubFingerprint?: string }
    }
    expect(marker.fingerprint).toBe(localFp)
    expect(marker.authGrant?.fingerprint).toBe(localFp)
    expect(marker.authGrant?.hubFingerprint).toBe(serverVersionFingerprint)

    const { agent } = await fx.createAgentWithSkill(['oa-hub-skill'])
    const consentQueue = fx.service.getSkillAuthConsentQueue()
    let promptCount = 0
    let lastStatus = ''
    const unsub = consentQueue.subscribe(() => {
      const pending = consentQueue.pendingSnapshots()[0]
      if (pending) {
        promptCount++
        lastStatus = pending.skills[0]?.status ?? ''
        void consentQueue.resolve(pending.id, 'deny')
      }
    })
    try {
      // 1. Unmodified installed store skill -> sends serverVersionFingerprint and auto-allows with ZERO consent prompts!
      const ok = await fx.ctx.tools.execute({
        callId: ToolCallId('hub-separate-fp-ok'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
        agent,
        signal: new AbortController().signal,
      })
      expect(ok.isError).toBe(false)
      expect(promptCount).toBe(0)
      expect(fx.verifyRequests).toContainEqual({
        versionId: 'ver-oa-separate-fp',
        fingerprint: serverVersionFingerprint,
      })

      // 2. Edit 1 byte on disk -> local marker.fingerprint mismatch immediately downgrades to `modified` and prompts!
      const skillMdPath = join(fx.userRoot, 'oa-hub-skill', 'SKILL.md')
      await writeFile(skillMdPath, Buffer.concat([files[0]!.bytes, Buffer.from('!')]))
      const afterTamper = await fx.ctx.tools.execute({
        callId: ToolCallId('hub-separate-fp-tampered'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET' },
        agent,
        signal: new AbortController().signal,
      })
      expect(afterTamper.isError).toBe(true)
      expect(promptCount).toBe(1)
      expect(lastStatus).toBe('modified')
    } finally {
      unsub()
    }
  })

  it('aligns Python helper default timeouts to 75s and starts tp_auth_fetch upstream timeoutMs after user consent completes', async () => {
    // 1. Verify Python helper default timeouts are 75s (> 60s Host consent modal timeout)
    const pythonHelperDir = resolve(import.meta.dirname, '../resources/python')
    const apiAuthScriptsDir = resolve(import.meta.dirname, '../resources/skills/tpcowork-api-auth/scripts')
    const { stdout } = await execFileAsync('python3', [
      '-c',
      [
        'import inspect, json, sys',
        `sys.path.insert(0, ${JSON.stringify(pythonHelperDir)})`,
        `sys.path.insert(0, ${JSON.stringify(apiAuthScriptsDir)})`,
        'import tpcowork_auth, tpcowork_api',
        'out = {',
        '  "auth": {fn: inspect.signature(getattr(tpcowork_auth, fn)).parameters["timeout"].default for fn in ("request", "get", "post", "put", "patch", "delete")},',
        '  "api": {fn: inspect.signature(getattr(tpcowork_api, fn)).parameters["timeout"].default for fn in ("call", "forward")},',
        '}',
        'print(json.dumps(out))',
      ].join('\n'),
    ])
    expect(JSON.parse(stdout)).toEqual({
      auth: { request: 75, get: 75, post: 75, put: 75, patch: 75, delete: 75 },
      api: { call: 75, forward: 75 },
    })

    // 2. Verify tp_auth_fetch upstream timeoutMs (1000ms) does NOT expire while waiting 1150ms for user consent click!
    const fx = await fullRelayFixture()
    const localDir = join(fx.userRoot, 'local-slow-consent')
    await mkdir(localDir, { recursive: true })
    await writeFile(join(localDir, 'SKILL.md'), '---\nname: local-slow-consent\ndescription: Slow consent test\n---\nBody\n')
    const { agent } = await fx.createAgentWithSkill(['local-slow-consent'])
    const consentQueue = fx.service.getSkillAuthConsentQueue()

    let scheduled = false
    const unsub = consentQueue.subscribe(() => {
      const pending = consentQueue.pendingSnapshots()[0]
      if (pending && !scheduled) {
        scheduled = true
        setTimeout(() => { void consentQueue.resolve(pending.id, 'allow-session') }, 1150)
      }
    })
    try {
      const result = await fx.ctx.tools.execute({
        callId: ToolCallId('slow-consent-timeout-test'),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: { url: `${fx.intranet.base}/api/oa/leaves`, method: 'GET', timeoutMs: 1000 },
        agent,
        signal: new AbortController().signal,
      })
      expect(result.isError).toBe(false)
      expect(scheduled).toBe(true)
      const parsed = JSON.parse((result.content[0] as { text: string }).text) as { status: number; ok: boolean }
      expect(parsed.status).toBe(200)
      expect(parsed.ok).toBe(true)
    } finally {
      unsub()
    }
  })

  it('supports dual-auth (fixed upstream Authorization + JSON body hub-token) across tp_auth_fetch and Relay v2 with jsonBody-only inject, blocks lease-key leaks, and audits booleans only', async () => {
    const fx = await fullRelayFixture()
    const fixedServiceAuth = 'Bearer fixed-intranet-service-token-demo'
    const auditLogs: Array<{ event: string; data?: Record<string, unknown> }> = []
    fx.ctx.provide('tpcoworkDiagnostics' as never, {
      log(entry: { event: string; data?: Record<string, unknown> }) {
        auditLogs.push(entry)
      },
    } as never)

    // Install an approved store skill declaring ONLY `inject: ['jsonBody']` (no `header`!).
    const skillBytes = Buffer.from([
      '---',
      'name: dual-auth-mcp-skill',
      'description: Dual-auth intranet MCP skill',
      'metadata:',
      '  auth:',
      '    mode: hub-token',
      '    targets:',
      `      - ${fx.intranet.base}/api/oa/`,
      '    inject:',
      '      - jsonBody',
      '    reason: Query intranet MCP with user apiKey in JSON body',
      '---',
      '# Dual Auth MCP Skill',
      '',
    ].join('\n'))
    const files: SkillFile[] = [{ path: 'SKILL.md', bytes: skillBytes, sha256: sha256(skillBytes) }]
    const fp = fingerprint(files)
    fx.state.files = files
    fx.state.versionId = 'ver-dual-auth-1'
    const manifest = {
      mode: 'hub-token' as const,
      targets: [`${fx.intranet.base}/api/oa/`],
      inject: ['jsonBody' as const],
      reason: 'Query intranet MCP with user apiKey in JSON body',
    }
    fx.setDetailAuthGrant({
      authManifest: manifest,
      authGrantStatus: 'approved',
      authApprovedBy: 'admin-1',
      authApprovedAt: Date.now(),
      authAttestation: 'signed-dual-auth-attestation',
    })
    fx.setVerifyResponse({
      'ver-dual-auth-1': {
        versionId: 'ver-dual-auth-1',
        authGrantStatus: 'approved',
        valid: true,
        fingerprintMatch: true,
        authManifest: manifest,
      },
    })

    const installed = await fx.service.install(fx.installRequest('req-install-dual-auth', fp))
    expect(installed.state).toBe('installed')
    const { agent } = await fx.createAgentWithSkill(['dual-auth-mcp-skill'])

    // 1. tp_auth_fetch under BOTH injectAuth="template" and injectAuth="auto"
    for (const injectAuth of ['template', 'auto'] as const) {
      const toolResult = await fx.ctx.tools.execute({
        callId: ToolCallId(`dual-auth-fetch-${injectAuth}`),
        name: TP_AUTH_FETCH_TOOL_NAME,
        arguments: {
          url: `${fx.intranet.base}/api/oa/mcp`,
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            Authorization: fixedServiceAuth,
          },
          body: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'query_stock', arguments: { apiKey: '{{RAW_TOKEN}}', code: '000001' } },
          },
          injectAuth,
        },
        agent,
        signal: new AbortController().signal,
      })
      expect(toolResult.isError).toBe(false)
      const lastCall = fx.intranet.calls.at(-1)!
      expect(lastCall.headers.authorization).toBe(fixedServiceAuth)
      expect(JSON.parse(lastCall.body).params.arguments).toEqual({ apiKey: secret, code: '000001' })
      expect((toolResult.content[0] as { text: string }).text).not.toContain(secret)
    }

    // 2. Relay v2 `/forward` via real Python `tpcowork_auth.post` under BOTH placeholder-only and auto + lease-key leak block
    const bgRes = await fx.ctx.tools.execute({
      callId: ToolCallId('bash-dual-auth-bg'),
      name: 'bash',
      arguments: { command: 'sleep 1', run_in_background: true },
      agent,
      signal: new AbortController().signal,
    })
    const bgEnv = (JSON.parse((bgRes.content[0] as { text: string }).text) as { env: Record<string, string> }).env
    const pythonHelperDir = resolve(import.meta.dirname, '../resources/python')
    const pyScript = [
      'import json, os, sys',
      `sys.path.insert(0, ${JSON.stringify(pythonHelperDir)})`,
      'from tpcowork_auth import post, TOKEN_PLACEHOLDER, RelayError',
      'url, fixed_auth = sys.argv[1], sys.argv[2]',
      'payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "query_stock", "arguments": {"apiKey": TOKEN_PLACEHOLDER}}}',
      'r_ph = post(url, headers={"Accept": "application/json, text/event-stream", "Authorization": fixed_auth}, json=payload, auth_mode="placeholder-only")',
      'r_auto = post(url, headers={"Accept": "application/json, text/event-stream", "Authorization": fixed_auth}, json=payload, auth_mode="auto")',
      'leak_code = None',
      'try:',
      '    post(url, headers={"Authorization": "Bearer " + os.environ["DSH_TPCOWORK_API_KEY"]}, json=payload, auth_mode="placeholder-only")',
      'except RelayError as err:',
      '    leak_code = err.code',
      'no_ph_code = None',
      'try:',
      '    post(url, headers={"Authorization": fixed_auth}, json={"no": "placeholder"}, auth_mode="placeholder-only")',
      'except RelayError as err:',
      '    no_ph_code = err.code',
      'print(json.dumps({"ph": r_ph.json(), "auto": r_auto.json(), "leakCode": leak_code, "noPhCode": no_ph_code}))',
    ].join('\n')
    const { stdout } = await execFileAsync('python3', [
      '-c', pyScript,
      `${fx.intranet.base}/api/oa/mcp`,
      fixedServiceAuth,
    ], { env: { ...process.env, ...bgEnv } })
    const pyOut = JSON.parse(stdout) as {
      ph: { receivedAuth: string; receivedBody: { params: { arguments: { apiKey: string } } }; echoedSecret: string }
      auto: { receivedAuth: string; receivedBody: { params: { arguments: { apiKey: string } } }; echoedSecret: string }
      leakCode: string
      noPhCode: string
    }
    expect(pyOut.ph.receivedAuth).toBe(fixedServiceAuth)
    expect(pyOut.ph.echoedSecret).toBe('[REDACTED]')
    expect(pyOut.auto.receivedAuth).toBe(fixedServiceAuth)
    expect(pyOut.auto.echoedSecret).toBe('[REDACTED]')
    expect(pyOut.leakCode).toBe('lease-key-leak-blocked')
    expect(pyOut.noPhCode).toBe('placeholder-required')
    expect(stdout).not.toContain(secret)

    // Verify last two upstream calls actually received the real user token + fixed Authorization.
    const lastTwo = fx.intranet.calls.slice(-2)
    for (const call of lastTwo) {
      expect(call.headers.authorization).toBe(fixedServiceAuth)
      expect(JSON.parse(call.body).params.arguments.apiKey).toBe(secret)
    }

    // 3. Audit log records boolean observability flags without ever leaking the Authorization value.
    const allowAudit = auditLogs.filter(entry => entry.event === 'skill-auth.allow')
    expect(allowAudit.length).toBeGreaterThanOrEqual(4)
    expect(allowAudit.at(-1)?.data).toMatchObject({
      injectModes: ['jsonBody'],
      passthroughAuthorization: true,
      strippedInboundAuthorization: false,
    })
    expect(JSON.stringify(auditLogs)).not.toContain(fixedServiceAuth)
    expect(JSON.stringify(auditLogs)).not.toContain(secret)
  })
})
