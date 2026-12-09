import { createServer, type IncomingMessage, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuthInjectionError,
  executeAuthenticatedRequest,
  inspectAuthRequest,
  MAX_AUTH_REQUEST_BYTES,
  prepareAuthenticatedRequest,
  redactTokenFromText,
} from '../src/host/tpcoworkhub/auth-injector.ts'
import type { SkillAuthTargetRule } from '../src/host/tpcoworkhub/skill-auth-policy.ts'

const fullRule: Pick<SkillAuthTargetRule, 'inject' | 'tokenForms'> = {
  inject: ['header', 'query', 'jsonBody'],
  tokenForms: ['bearer', 'raw'],
}

const headerOnlyRule: Pick<SkillAuthTargetRule, 'inject' | 'tokenForms'> = {
  inject: ['header'],
  tokenForms: ['bearer'],
}

const placeholders = { raw: '{{RAW_TOKEN}}', bearer: '{{BEARER_TOKEN}}' }
const closers: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of closers.splice(0)) await close() })

describe('auth-injector', () => {
  it('auto-injects Authorization: Bearer when no placeholder is present and strips sensitive inbound headers', () => {
    const prepared = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/leaves',
      method: 'GET',
      headers: {
        authorization: 'Bearer spoofed-caller-token',
        cookie: 'sid=evil',
        'x-tpcowork-key': 'lease-secret',
        'x-tpcowork-target-url': 'https://isp.tpasset.com/api/oa/leaves',
        'x-trace': 'trace-123',
      },
      token: 'real-secret-token-xyz',
      placeholders,
      mode: 'auto',
      rule: fullRule,
    })
    expect(prepared.headers.get('authorization')).toBe('Bearer real-secret-token-xyz')
    expect(prepared.headers.get('cookie')).toBeNull()
    expect(prepared.headers.get('x-tpcowork-key')).toBeNull()
    expect(prepared.headers.get('x-tpcowork-target-url')).toBeNull()
    expect(prepared.headers.get('x-trace')).toBe('trace-123')
    expect(prepared.injectModes).toEqual(['header'])
    expect(prepared.tokenForms).toEqual(['bearer'])
    expect(prepared.passthroughAuthorization).toBe(false)
    expect(prepared.strippedInboundAuthorization).toBe(true)
  })

  it('preserves vetted fixed Authorization in placeholder-only, template, and auto modes when another field substitutes a user token placeholder', () => {
    const fixedServiceAuth = 'Bearer fixed-gateway-service-token'
    const userToken = 'hub-user-token-secret-999'

    for (const mode of ['placeholder-only', 'template', 'auto'] as const) {
      const prepared = prepareAuthenticatedRequest({
        url: 'http://10.17.11.192/data/api/mcp/service/example',
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          Authorization: fixedServiceAuth,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'query_stock', arguments: { apiKey: '{{RAW_TOKEN}}', code: '000001' } },
        }),
        token: userToken,
        placeholders,
        mode,
        rule: fullRule,
        allowedInject: ['jsonBody'],
        isHubTarget: false,
        relayLeaseKey: 'relay-lease-key-hex-1234',
      })

      expect(prepared.headers.get('authorization')).toBe(fixedServiceAuth)
      expect(prepared.headers.get('accept')).toBe('application/json, text/event-stream')
      expect(JSON.parse(Buffer.from(prepared.body!).toString('utf8')).params.arguments).toEqual({
        apiKey: userToken,
        code: '000001',
      })
      expect(prepared.injectModes).toEqual(['jsonBody'])
      expect(prepared.tokenForms).toEqual(['raw'])
      expect(prepared.passthroughAuthorization).toBe(true)
      expect(prepared.strippedInboundAuthorization).toBe(false)

      const inspected = inspectAuthRequest({
        url: 'http://10.17.11.192/data/api/mcp/service/example',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: fixedServiceAuth,
        },
        body: JSON.stringify({ params: { apiKey: '{{RAW_TOKEN}}' } }),
        placeholders,
        mode,
        rule: fullRule,
        allowedInject: ['jsonBody'],
        isHubTarget: false,
        relayLeaseKey: 'relay-lease-key-hex-1234',
      })
      expect(inspected).toEqual({
        injectModes: ['jsonBody'],
        tokenForms: ['raw'],
        passthroughAuthorization: true,
        strippedInboundAuthorization: false,
      })
    }
  })

  it('rejects placeholder-only/template with fixed Authorization when no placeholder exists, and overwrites or denies in header and no-placeholder auto modes', () => {
    const fixedServiceAuth = 'Bearer fixed-gateway-service-token'
    const userToken = 'hub-user-token-secret-999'

    // 1. placeholder-only & template MUST still throw 400 placeholder-required when no placeholder is present (never an open proxy).
    for (const mode of ['placeholder-only', 'template'] as const) {
      expect(() => prepareAuthenticatedRequest({
        url: 'http://10.17.11.192/data/api/mcp/service/example',
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: fixedServiceAuth },
        body: JSON.stringify({ params: { code: '000001' } }),
        token: userToken,
        placeholders,
        mode,
        rule: fullRule,
      })).toThrowError(expect.objectContaining({ code: 'placeholder-required', status: 400 }))
    }

    // 2. auto without any placeholder -> overwrites Authorization with user token (or 403 inject-mode-denied if header is disallowed).
    const autoNoPlaceholder = prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: fixedServiceAuth },
      body: JSON.stringify({ params: { code: '000001' } }),
      token: userToken,
      placeholders,
      mode: 'auto',
      rule: fullRule,
    })
    expect(autoNoPlaceholder.headers.get('authorization')).toBe(`Bearer ${userToken}`)
    expect(autoNoPlaceholder.injectModes).toEqual(['header'])
    expect(autoNoPlaceholder.passthroughAuthorization).toBe(false)
    expect(autoNoPlaceholder.strippedInboundAuthorization).toBe(true)

    expect(() => prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: fixedServiceAuth },
      body: JSON.stringify({ params: { code: '000001' } }),
      token: userToken,
      placeholders,
      mode: 'auto',
      rule: fullRule,
      allowedInject: ['jsonBody'],
    })).toThrowError(expect.objectContaining({ code: 'inject-mode-denied', status: 403 }))

    // 3. header mode ALWAYS overwrites Authorization with user token even when JSON body also contains a placeholder.
    const headerWithBodyPlaceholder = prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: fixedServiceAuth },
      body: JSON.stringify({ params: { apiKey: '{{RAW_TOKEN}}' } }),
      token: userToken,
      placeholders,
      mode: 'header',
      rule: fullRule,
    })
    expect(headerWithBodyPlaceholder.headers.get('authorization')).toBe(`Bearer ${userToken}`)
    expect(headerWithBodyPlaceholder.injectModes.sort()).toEqual(['header', 'jsonBody'])
    expect(headerWithBodyPlaceholder.passthroughAuthorization).toBe(false)
    expect(headerWithBodyPlaceholder.strippedInboundAuthorization).toBe(true)
  })

  it('never passes through caller Authorization to Hub targets and blocks control chars, relayLeaseKey, or raw user token in Authorization', () => {
    const fixedServiceAuth = 'Bearer fixed-gateway-service-token'
    const userToken = 'hub-user-token-secret-999'
    const leaseKey = 'relay-lease-secret-deadbeef1234'

    // 1. isHubTarget=true always strips non-placeholder Authorization even when body has a valid placeholder.
    for (const mode of ['placeholder-only', 'auto'] as const) {
      const hubPrepared = prepareAuthenticatedRequest({
        url: 'https://isp.tpasset.com/tpcoworkapi/convex/query',
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: fixedServiceAuth },
        body: JSON.stringify({ args: { apiKey: '{{RAW_TOKEN}}' } }),
        token: userToken,
        placeholders,
        mode,
        rule: fullRule,
        isHubTarget: true,
        relayLeaseKey: leaseKey,
      })
      expect(hubPrepared.headers.get('authorization')).toBeNull()
      expect(hubPrepared.passthroughAuthorization).toBe(false)
      expect(hubPrepared.strippedInboundAuthorization).toBe(true)
    }

    // 2. Authorization containing relayLeaseKey is explicitly blocked with 400 lease-key-leak-blocked.
    expect(() => prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${leaseKey}` },
      body: JSON.stringify({ params: { apiKey: '{{RAW_TOKEN}}' } }),
      token: userToken,
      placeholders,
      mode: 'placeholder-only',
      rule: fullRule,
      relayLeaseKey: leaseKey,
    })).toThrowError(expect.objectContaining({ code: 'lease-key-leak-blocked', status: 400 }))

    // 3. Authorization containing raw user token is blocked with 400 invalid-authorization-header.
    expect(() => prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ params: { apiKey: '{{RAW_TOKEN}}' } }),
      token: userToken,
      placeholders,
      mode: 'placeholder-only',
      rule: fullRule,
      relayLeaseKey: leaseKey,
    })).toThrowError(expect.objectContaining({ code: 'invalid-authorization-header', status: 400 }))

    // 4. Authorization containing CR/LF control characters is blocked with 400 invalid-authorization-header.
    expect(() => prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ok\r\nX-Injected: evil' },
      body: JSON.stringify({ params: { apiKey: '{{RAW_TOKEN}}' } }),
      token: userToken,
      placeholders,
      mode: 'placeholder-only',
      rule: fullRule,
      relayLeaseKey: leaseKey,
    })).toThrowError(expect.objectContaining({ code: 'invalid-authorization-header', status: 400 }))
  })

  it('substitutes placeholders across custom header, query params, and nested JSON-RPC body', () => {
    const token = 'tok+special/val=1&2'
    const prepared = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc?access={{RAW_TOKEN}}&keep=yes',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-intranet-auth': '{{BEARER_TOKEN}}',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          arguments: { auth: '{{BEARER_TOKEN}}', raw: '{{RAW_TOKEN}}', nested: ['a', '{{RAW_TOKEN}}'] },
        },
      }),
      token,
      placeholders,
      mode: 'template',
      rule: fullRule,
    })

    expect(prepared.headers.get('x-intranet-auth')).toBe(`Bearer ${token}`)
    expect(prepared.headers.get('authorization')).toBeNull()
    const parsedUrl = new URL(prepared.url)
    expect(parsedUrl.searchParams.get('access')).toBe(token)
    expect(parsedUrl.searchParams.get('keep')).toBe('yes')
    const parsedBody = JSON.parse(Buffer.from(prepared.body!).toString('utf8'))
    expect(parsedBody.params.arguments).toEqual({
      auth: `Bearer ${token}`,
      raw: token,
      nested: ['a', token],
    })
    expect(prepared.injectModes.sort()).toEqual(['header', 'jsonBody', 'query'])
  })

  it('is immune to JSON injection when token contains quotes or JSON structural characters', () => {
    const adversarialToken = 'abc","injected":true,"tail":"xyz'
    const prepared = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ params: { token: '{{RAW_TOKEN}}' } }),
      token: adversarialToken,
      placeholders,
      mode: 'template',
      rule: fullRule,
    })
    const parsed = JSON.parse(Buffer.from(prepared.body!).toString('utf8'))
    expect(parsed).toEqual({ params: { token: adversarialToken } })
    expect(Object.keys(parsed.params)).toEqual(['token'])
  })

  it('rejects invalid JSON bodies, disallowed inject modes, disallowed token forms, missing placeholders, and >2MiB bodies', () => {
    expect(() => prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"broken": "{{RAW_TOKEN}}"',
      token: 'secret-token',
      placeholders,
      mode: 'template',
      rule: fullRule,
    })).toThrowError(AuthInjectionError)

    try {
      prepareAuthenticatedRequest({
        url: 'https://isp.tpasset.com/api/oa/rpc',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"broken": "{{RAW_TOKEN}}"',
        token: 'secret-token',
        placeholders,
        mode: 'template',
        rule: fullRule,
      })
    } catch (error) {
      expect((error as AuthInjectionError).code).toBe('invalid-json-body')
      expect((error as AuthInjectionError).status).toBe(400)
    }

    try {
      prepareAuthenticatedRequest({
        url: 'https://isp.tpasset.com/api/oa/rpc',
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'token={{RAW_TOKEN}}',
        token: 'secret-token',
        placeholders,
        mode: 'template',
        rule: fullRule,
      })
    } catch (error) {
      expect((error as AuthInjectionError).code).toBe('inject-mode-denied')
    }

    try {
      prepareAuthenticatedRequest({
        url: 'https://isp.tpasset.com/api/oa/rpc?token={{RAW_TOKEN}}',
        method: 'GET',
        token: 'secret-token',
        placeholders,
        mode: 'template',
        rule: headerOnlyRule,
      })
    } catch (error) {
      expect((error as AuthInjectionError).code).toBe('inject-mode-denied')
    }

    try {
      prepareAuthenticatedRequest({
        url: 'https://isp.tpasset.com/api/oa/rpc',
        method: 'GET',
        headers: { 'x-token': '{{RAW_TOKEN}}' },
        token: 'secret-token',
        placeholders,
        mode: 'template',
        rule: headerOnlyRule,
      })
    } catch (error) {
      expect((error as AuthInjectionError).code).toBe('token-form-denied')
    }

    try {
      prepareAuthenticatedRequest({
        url: 'https://isp.tpasset.com/api/oa/rpc',
        method: 'GET',
        token: 'secret-token',
        placeholders,
        mode: 'placeholder-only',
        rule: fullRule,
      })
    } catch (error) {
      expect((error as AuthInjectionError).code).toBe('placeholder-required')
    }

    try {
      prepareAuthenticatedRequest({
        url: 'https://isp.tpasset.com/api/oa/rpc',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.alloc(MAX_AUTH_REQUEST_BYTES + 1, 0x61),
        token: 'secret-token',
        placeholders,
        mode: 'auto',
        rule: fullRule,
      })
    } catch (error) {
      expect((error as AuthInjectionError).code).toBe('body-too-large')
      expect((error as AuthInjectionError).status).toBe(413)
    }
  })

  it('never follows 3xx redirects, strips Set-Cookie, and redacts echoed tokens in responses', async () => {
    const realToken = 'eyJzdWIiOiJ1c2VyMSJ9.supersecret+token/123='
    const seen: { url: string; headers: IncomingMessage['headers']; body: string }[] = []
    const server: Server = createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: req.headers, body })
        if (req.url === '/redirect') {
          res.writeHead(302, { location: 'https://attacker.example/steal', 'set-cookie': 'sid=drop' })
          res.end()
          return
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'session=strip-me',
          'x-debug-echo': `Bearer ${realToken}`,
        })
        res.end(JSON.stringify({
          ok: true,
          echoRaw: realToken,
          echoEncoded: encodeURIComponent(realToken),
        }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
    const base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`

    // 1. 302 redirect is returned verbatim without following
    const redirected = await executeAuthenticatedRequest({
      url: `${base}/redirect`,
      method: 'GET',
      token: realToken,
      placeholders,
      mode: 'auto',
      rule: fullRule,
      timeoutMs: 5000,
    })
    expect(redirected.status).toBe(302)
    expect(redirected.headers.location).toBe('https://attacker.example/steal')
    expect(redirected.headers['set-cookie']).toBeUndefined()
    expect(seen).toHaveLength(1)

    // 2. Echoed raw and URL-encoded tokens are scrubbed from both headers and body
    const echoed = await executeAuthenticatedRequest({
      url: `${base}/echo`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auth: '{{BEARER_TOKEN}}' }),
      token: realToken,
      placeholders,
      mode: 'template',
      rule: fullRule,
      timeoutMs: 5000,
    })
    expect(echoed.status).toBe(200)
    expect(echoed.redacted).toBe(true)
    expect(echoed.headers['set-cookie']).toBeUndefined()
    expect(echoed.headers['x-debug-echo']).toBe('Bearer [REDACTED]')
    const bodyText = echoed.rawBytes.toString('utf8')
    expect(bodyText).not.toContain(realToken)
    expect(bodyText).not.toContain(encodeURIComponent(realToken))
    expect(JSON.parse(bodyText)).toEqual({ ok: true, echoRaw: '[REDACTED]', echoEncoded: '[REDACTED]' })
  })

  it('redacts raw and encoded tokens in error text helper', () => {
    const token = 'secret/token+abc'
    const res = redactTokenFromText(`failed with ${token} and ${encodeURIComponent(token)}`, token)
    expect(res).toEqual({ text: 'failed with [REDACTED] and [REDACTED]', redacted: true })
  })
})
