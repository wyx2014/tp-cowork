import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { resolveBrowserAuthTarget, resolveHubEnvironment } from '../src/host/tpcoworkhub/hub-environment.ts'
import { LOCAL_HUB_ENDPOINT } from '../src/host/tpcoworkhub/index.ts'

const table = JSON.parse(readFileSync(new URL('../hub-environments.json', import.meta.url), 'utf8')) as Record<string, unknown>

describe('hub-environments.json', () => {
  it('maps local to loopback Hub without portal, test to test portal, and production to unified production Hub and portal', () => {
    expect(resolveHubEnvironment(table, undefined)).toEqual({ environment: 'local', endpoint: 'http://localhost:8080' })
    expect(resolveHubEnvironment(table, '', 'test')).toEqual({
      environment: 'test',
      endpoint: 'http://isptest.tpasset.com:54905',
      ssoPortalUrl: 'https://login.test.cntaiping.com',
    })
    expect(resolveHubEnvironment(table, 'production')).toEqual({
      environment: 'production',
      endpoint: 'https://isp.tpasset.com',
      ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
    })
    expect(resolveHubEnvironment(table, 'local').endpoint).toBe(LOCAL_HUB_ENDPOINT)
    // Trailing slash on the production SSO portal URL is normalized while preserving the full path.
    expect(resolveHubEnvironment({
      production: { endpoint: 'https://isp.tpasset.com', ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler/' },
    }, 'production')).toEqual({
      environment: 'production',
      endpoint: 'https://isp.tpasset.com',
      ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
    })
    // Legacy table format using `internal` (and ignored legacy keys) still resolves cleanly to the single endpoint.
    expect(resolveHubEnvironment({
      production: { internal: 'https://isp.tpasset.com', ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler' },
    }, 'production')).toEqual({
      environment: 'production',
      endpoint: 'https://isp.tpasset.com',
      ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
    })
  })
  it('refuses to build for an environment without an address, or with an unsafe hub or portal URL', () => {
    if (!table.production) expect(() => resolveHubEnvironment(table, 'production')).toThrow(/no Hub address for "production"/u)
    expect(() => resolveHubEnvironment(table, 'staging')).toThrow(/TPCOWORK_HUB_ENV must be/u)
    expect(() => resolveHubEnvironment({ production: 'http://8.8.8.8:80' }, 'production')).toThrow(/must be an HTTPS address/u)
    expect(() => resolveHubEnvironment({ production: { endpoint: 'http://8.8.8.8:80' } }, 'production')).toThrow(/must be an HTTPS address/u)
    expect(() => resolveHubEnvironment({ production: 'https://hub.example.com/app' }, 'production')).toThrow(/no path/u)
    expect(resolveHubEnvironment({ production: 'https://hub.example.com/' }, 'production').endpoint).toBe('https://hub.example.com')
    expect(() => resolveHubEnvironment({ test: { endpoint: 'http://isptest.tpasset.com:54905', ssoPortalUrl: 'http://login.test.cntaiping.com' } }, 'test')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ test: { endpoint: 'http://isptest.tpasset.com:54905', ssoPortalUrl: 'https://evil.example.com' } }, 'test')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ test: { endpoint: 'http://isptest.tpasset.com:54905', ssoPortalUrl: 'https://login.test.cntaiping.com?next=1' } }, 'test')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ production: { endpoint: 'https://isp.tpasset.com', ssoPortalUrl: 'https://isp.tpasset.com' } }, 'production')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ production: { endpoint: 'https://isp.tpasset.com', ssoPortalUrl: 'https://isp.tpasset.com/other' } }, 'production')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ production: { endpoint: 'https://isp.tpasset.com', ssoPortalUrl: 'http://isp.tpasset.com/dlt-cowork/dlt/sso/handler' } }, 'production')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ production: { endpoint: 'https://isp.tpasset.com', ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler?next=1' } }, 'production')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ production: { endpoint: 'https://isp.tpasset.com', ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler#frag' } }, 'production')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ production: { endpoint: 'https://isp.tpasset.com', ssoPortalUrl: 'https://login.cntaiping.com' } }, 'production')).toThrow(/allowlisted HTTPS SSO portal/u)
    expect(() => resolveHubEnvironment({ test: { endpoint: 'http://isptest.tpasset.com:54905', ssoPortalUrl: '' } }, 'test')).toThrow(/non-empty URL string/u)
  })
  it('resolves protocol mode by default for test/production builds and switches to loopback when requested, local, or endpointOverride', () => {
    expect(resolveBrowserAuthTarget({
      loginEndpoint: 'http://isptest.tpasset.com:54905',
      defaultEndpoint: 'http://isptest.tpasset.com:54905',
      preferredMode: 'protocol',
      endpointOverride: '',
      ssoPortalUrl: 'https://login.test.cntaiping.com',
      timeoutMs: 300000,
    })).toEqual({
      loginUrl: 'https://login.test.cntaiping.com',
      timeoutMs: 300000,
      mode: 'protocol',
    })
    expect(resolveBrowserAuthTarget({
      loginEndpoint: 'http://isptest.tpasset.com:54905',
      defaultEndpoint: 'http://isptest.tpasset.com:54905',
      preferredMode: 'loopback',
      endpointOverride: '',
      ssoPortalUrl: 'https://login.test.cntaiping.com',
      timeoutMs: 300000,
    })).toEqual({
      loginUrl: 'http://isptest.tpasset.com:54905/tp-cowork/desktop/authorize',
      timeoutMs: 300000,
      mode: 'loopback',
    })
    expect(resolveBrowserAuthTarget({
      loginEndpoint: 'https://isp.tpasset.com',
      defaultEndpoint: 'https://isp.tpasset.com',
      preferredMode: 'protocol',
      endpointOverride: '',
      ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
      timeoutMs: 300000,
    })).toEqual({
      loginUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
      timeoutMs: 300000,
      mode: 'protocol',
    })
    expect(resolveBrowserAuthTarget({
      loginEndpoint: 'https://isp.tpasset.com',
      defaultEndpoint: 'https://isp.tpasset.com',
      preferredMode: 'loopback',
      endpointOverride: '',
      ssoPortalUrl: 'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
      timeoutMs: 300000,
    })).toEqual({
      loginUrl: 'https://isp.tpasset.com/tp-cowork/desktop/authorize',
      timeoutMs: 300000,
      mode: 'loopback',
    })
    // Manual endpointOverride pointing to local or custom Hub must not redirect to the test/production portal.
    expect(resolveBrowserAuthTarget({
      loginEndpoint: 'http://localhost:8080',
      defaultEndpoint: 'http://isptest.tpasset.com:54905',
      preferredMode: 'protocol',
      endpointOverride: 'http://localhost:8080',
      ssoPortalUrl: 'https://login.test.cntaiping.com',
      timeoutMs: 300000,
    })).toEqual({
      loginUrl: 'http://localhost:8080/tp-cowork/desktop/authorize',
      timeoutMs: 300000,
      mode: 'loopback',
    })
    // Local build without portal URL keeps loopback authorize flow.
    expect(resolveBrowserAuthTarget({
      loginEndpoint: 'http://localhost:8080',
      defaultEndpoint: 'http://localhost:8080',
      preferredMode: 'protocol',
      endpointOverride: '',
      ssoPortalUrl: '',
      timeoutMs: 300000,
    })).toEqual({
      loginUrl: 'http://localhost:8080/tp-cowork/desktop/authorize',
      timeoutMs: 300000,
      mode: 'loopback',
    })
  })
})
