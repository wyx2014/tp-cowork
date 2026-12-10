import { createServer, type IncomingMessage, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  executeAuthenticatedRequest,
  MAX_AUTH_REQUEST_BYTES,
  prepareAuthenticatedRequest,
  redactTokenFromText,
} from '../src/host/tpcoworkhub/auth-injector.ts'

const closers: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of closers.splice(0)) await close() })

describe('auth-injector', () => {
  it('auto-injects Authorization: Bearer when no placeholder or Authorization header is present, and strips sensitive headers', () => {
    const prepared = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/leaves',
      method: 'GET',
      headers: {
        cookie: 'sid=evil',
        'proxy-authorization': 'Basic secret',
        'x-tpcowork-key': 'relay-secret',
        'x-tpcowork-target-url': 'https://isp.tpasset.com/api/oa/leaves',
        'x-tpcowork-auth-mode': 'placeholder-only',
        'x-trace': 'trace-123',
      },
      token: 'real-secret-token-xyz',
    })
    expect(prepared.headers.get('authorization')).toBe('Bearer real-secret-token-xyz')
    expect(prepared.headers.get('cookie')).toBeNull()
    expect(prepared.headers.get('proxy-authorization')).toBeNull()
    expect(prepared.headers.get('x-tpcowork-key')).toBeNull()
    expect(prepared.headers.get('x-tpcowork-target-url')).toBeNull()
    expect(prepared.headers.get('x-tpcowork-auth-mode')).toBeNull()
    expect(prepared.headers.get('x-trace')).toBe('trace-123')
    expect(prepared.injectModes).toEqual(['header'])
    expect(prepared.tokenForms).toEqual(['bearer'])
    expect(prepared.passthroughAuthorization).toBe(false)
    expect(prepared.strippedInboundAuthorization).toBe(false)
  })

  it('preserves vetted fixed Authorization and business headers when another field substitutes a user token placeholder (dual-auth)', () => {
    const fixedServiceAuth = 'Bearer fixed-gateway-service-token'
    const userToken = 'hub-user-token-secret-999'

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
      isHubTarget: false,
      relayKey: 'relay-key-hex-1234',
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
  })

  it('rejects non-empty custom Authorization when no placeholder is present anywhere (400 invalid-authorization-header)', () => {
    expect(() => prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer fixed-gateway-service-token' },
      body: JSON.stringify({ params: { code: '000001' } }),
      token: 'hub-user-token-secret-999',
      isHubTarget: false,
    })).toThrowError(expect.objectContaining({ code: 'invalid-authorization-header', status: 400 }))
  })

  it('never passes through caller Authorization to Hub targets and blocks control chars, relayKey, or raw user token in Authorization', () => {
    const fixedServiceAuth = 'Bearer fixed-gateway-service-token'
    const userToken = 'hub-user-token-secret-999'
    const relayKey = 'relay-secret-deadbeef1234'

    // 1. isHubTarget=true always strips non-placeholder Authorization even when body has a placeholder
    const hubWithPlaceholder = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/tpcoworkapi/convex/query',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: fixedServiceAuth },
      body: JSON.stringify({ args: { apiKey: '{{RAW_TOKEN}}' } }),
      token: userToken,
      isHubTarget: true,
      relayKey,
    })
    expect(hubWithPlaceholder.headers.get('authorization')).toBeNull()
    expect(hubWithPlaceholder.passthroughAuthorization).toBe(false)
    expect(hubWithPlaceholder.strippedInboundAuthorization).toBe(true)

    // 2. isHubTarget=true without placeholders strips spoofed Authorization and injects real user Bearer
    const hubNoPlaceholder = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/tpcoworkapi/convex/query',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: fixedServiceAuth },
      body: JSON.stringify({ path: 'users:me', args: {} }),
      token: userToken,
      isHubTarget: true,
      relayKey,
    })
    expect(hubNoPlaceholder.headers.get('authorization')).toBe(`Bearer ${userToken}`)
    expect(hubNoPlaceholder.strippedInboundAuthorization).toBe(true)

    // 3. Authorization containing relayKey is blocked with 400 lease-key-leak-blocked
    expect(() => prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${relayKey}` },
      body: JSON.stringify({ params: { apiKey: '{{RAW_TOKEN}}' } }),
      token: userToken,
      relayKey,
    })).toThrowError(expect.objectContaining({ code: 'lease-key-leak-blocked', status: 400 }))

    // 4. Authorization containing raw user token is blocked with 400 invalid-authorization-header
    expect(() => prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ params: { apiKey: '{{RAW_TOKEN}}' } }),
      token: userToken,
      relayKey,
    })).toThrowError(expect.objectContaining({ code: 'invalid-authorization-header', status: 400 }))

    // 5. Authorization containing CR/LF control chars is blocked with 400 invalid-authorization-header
    expect(() => prepareAuthenticatedRequest({
      url: 'http://10.17.11.192/data/api/mcp/service/example',
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ok\r\nX-Injected: evil' },
      body: JSON.stringify({ params: { apiKey: '{{RAW_TOKEN}}' } }),
      token: userToken,
      relayKey,
    })).toThrowError(expect.objectContaining({ code: 'invalid-authorization-header', status: 400 }))
  })

  it('substitutes placeholders across Authorization, custom headers, query params, and nested JSON-RPC body', () => {
    const token = 'tok+special/val=1&2'
    const prepared = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc?access={{RAW_TOKEN}}&keep=yes',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: '{{BEARER_TOKEN}}',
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
    })

    const outUrl = new URL(prepared.url)
    expect(outUrl.searchParams.get('access')).toBe(token)
    expect(outUrl.searchParams.get('keep')).toBe('yes')
    expect(prepared.headers.get('authorization')).toBe(`Bearer ${token}`)
    expect(prepared.headers.get('x-intranet-auth')).toBe(`Bearer ${token}`)
    const outBody = JSON.parse(Buffer.from(prepared.body!).toString('utf8'))
    expect(outBody.params.arguments).toEqual({
      auth: `Bearer ${token}`,
      raw: token,
      nested: ['a', token],
    })
    expect(prepared.injectModes.sort()).toEqual(['header', 'jsonBody', 'query'])
    expect(prepared.tokenForms.sort()).toEqual(['bearer', 'raw'])
  })

  it('is immune to JSON injection when token contains quotes or JSON structural characters', () => {
    const evilToken = 'abc","injected":true,"x":"def'
    const prepared = prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: '{{RAW_TOKEN}}' }),
      token: evilToken,
    })
    const parsed = JSON.parse(Buffer.from(prepared.body!).toString('utf8')) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(['token'])
    expect(parsed.token).toBe(evilToken)
    expect(parsed.injected).toBeUndefined()
  })

  it('rejects invalid JSON bodies, non-JSON placeholder bodies, placeholders in JSON/query keys, and >2MiB bodies', () => {
    expect(() => prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not-valid-json "{{RAW_TOKEN}}"',
      token: 'secret-token',
    })).toThrowError(expect.objectContaining({ code: 'invalid-json-body', status: 400 }))

    expect(() => prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc',
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'token={{RAW_TOKEN}}',
      token: 'secret-token',
    })).toThrowError(expect.objectContaining({ code: 'invalid-json-body', status: 400 }))

    expect(() => prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ '{{RAW_TOKEN}}': 'val' }),
      token: 'secret-token',
    })).toThrowError(expect.objectContaining({ code: 'invalid-json-body', status: 400 }))

    expect(() => prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/rpc?{{RAW_TOKEN}}=1',
      method: 'GET',
      token: 'secret-token',
    })).toThrowError(expect.objectContaining({ code: 'invalid-placeholder-location', status: 400 }))

    const oversized = Buffer.alloc(MAX_AUTH_REQUEST_BYTES + 1, 0x61)
    expect(() => prepareAuthenticatedRequest({
      url: 'https://isp.tpasset.com/api/oa/upload',
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: oversized,
      token: 'secret-token',
    })).toThrowError(expect.objectContaining({ code: 'body-too-large', status: 413 }))
  })

  it('never follows 3xx redirects, strips Set-Cookie, and redacts echoed tokens in responses', async () => {
    const secret = 'eyJhbGciOiJIUzI1NiJ9.supersecret+token/12345'
    const seen: { url: string; headers: IncomingMessage['headers'] }[] = []
    const server: Server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers })
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'https://evil.example/steal', 'set-cookie': 's=1' })
        res.end()
        return
      }
      if (req.url === '/echo') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'session=secret',
          'x-echo': `Bearer ${secret}`,
        })
        res.end(JSON.stringify({ raw: secret, encoded: encodeURIComponent(secret) }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
    const base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`

    const redir = await executeAuthenticatedRequest({
      url: `${base}/redirect`,
      method: 'GET',
      token: secret,
      timeoutMs: 5000,
    })
    expect(redir.status).toBe(302)
    expect(redir.headers.location).toBe('https://evil.example/steal')
    expect(redir.headers['set-cookie']).toBeUndefined()
    expect(seen).toHaveLength(1)

    const echoed = await executeAuthenticatedRequest({
      url: `${base}/echo`,
      method: 'GET',
      token: secret,
      timeoutMs: 5000,
    })
    expect(echoed.redacted).toBe(true)
    expect(echoed.headers['set-cookie']).toBeUndefined()
    expect(echoed.headers['x-echo']).toBe('Bearer [REDACTED]')
    const bodyText = echoed.rawBytes.toString('utf8')
    expect(bodyText).not.toContain(secret)
    expect(bodyText).not.toContain(encodeURIComponent(secret))
    expect(JSON.parse(bodyText)).toEqual({ raw: '[REDACTED]', encoded: '[REDACTED]' })

    const bin = await executeAuthenticatedRequest({
      url: `${base}/binary`,
      method: 'GET',
      token: secret,
      timeoutMs: 5000,
    })
    expect(bin.redacted).toBe(false)
    expect(bin.rawBytes.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
  })

  it('redacts raw and encoded tokens in error text helper', () => {
    const token = 'tok/secret+999'
    const res = redactTokenFromText(`failed calling https://x?t=${encodeURIComponent(token)} with ${token}`, token)
    expect(res.redacted).toBe(true)
    expect(res.text).toBe('failed calling https://x?t=[REDACTED] with [REDACTED]')
  })
})
