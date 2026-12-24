import { expect, it } from 'vitest'
import { allowedHubUrl, allowedSsoPortalUrl, HANDOFF_CODE_PATTERN, hubApiUrl, normalizeSsoPortalUrl } from '../src/host/tpcoworkhub/hub-url.ts'

it('accepts HTTPS, local HTTP and the exact configured HTTP test origin', () => {
  const ok = (url: string) => allowedHubUrl(new URL(url))
  for (const url of ['https://hub.example.com', 'http://127.0.0.1:1', 'http://localhost:8080', 'http://10.17.12.229:20255/', 'http://172.16.0.1', 'http://172.31.255.1', 'http://192.168.1.2', 'http://isptest.tpasset.com:54905', 'http://isptest.tpasset.com:54905/tp-cowork/desktop/authorize'])
    expect(ok(url), url).toBe(true)
  for (const url of ['http://hub.example.com', 'http://8.8.8.8', 'http://172.32.0.1', 'http://11.0.0.1', 'http://10.1.2.3.example.com', 'ftp://10.0.0.1', 'https://user:pw@hub.example.com', 'http://user@10.0.0.1', 'http://isptest.tpasset.com', 'http://isptest.tpasset.com:54906', 'http://sub.isptest.tpasset.com:54905', 'http://isptest.tpasset.com.evil.example:54905', 'http://user@isptest.tpasset.com:54905'])
    expect(ok(url), url).toBe(false)
})

it('restricts unified SSO portal URLs to the explicit HTTPS allowlist and preserves exact path', () => {
  const ok = (url: string) => allowedSsoPortalUrl(new URL(url))
  for (const url of [
    'https://login.test.cntaiping.com',
    'https://login.test.cntaiping.com/',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler/',
  ]) expect(ok(url), url).toBe(true)
  expect(normalizeSsoPortalUrl(new URL('https://login.test.cntaiping.com/'))).toBe('https://login.test.cntaiping.com')
  expect(normalizeSsoPortalUrl(new URL('https://isp.tpasset.com/dlt-cowork/dlt/sso/handler'))).toBe('https://isp.tpasset.com/dlt-cowork/dlt/sso/handler')
  expect(normalizeSsoPortalUrl(new URL('https://isp.tpasset.com/dlt-cowork/dlt/sso/handler/'))).toBe('https://isp.tpasset.com/dlt-cowork/dlt/sso/handler')
  for (const url of [
    'http://login.test.cntaiping.com',
    'http://isp.tpasset.com/dlt-cowork/dlt/sso/handler',
    'https://login.test.cntaiping.com:8443',
    'https://isp.tpasset.com:8443/dlt-cowork/dlt/sso/handler',
    'https://login.test.cntaiping.com/other',
    'https://login.test.cntaiping.com?next=1',
    'https://login.test.cntaiping.com#frag',
    'https://sub.isp.tpasset.com/dlt-cowork/dlt/sso/handler',
    'https://isp.tpasset.com.evil.example/dlt-cowork/dlt/sso/handler',
    'https://user:pass@isp.tpasset.com/dlt-cowork/dlt/sso/handler',
    'https://isp.tpasset.com',
    'https://isp.tpasset.com/',
    'https://isp.tpasset.com/other',
    'https://isp.tpasset.com/tp-cowork/desktop/authorize',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler/extra',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler/../other',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler//',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/Handler',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler?next=1',
    'https://isp.tpasset.com/dlt-cowork/dlt/sso/handler#frag',
    'https://login.cntaiping.com',
    'https://login.cntaiping.com/',
    'http://localhost:8080',
  ]) expect(ok(url), url).toBe(false)
})

it('validates base64url handoff codes with 32 to 128 characters', () => {
  expect(HANDOFF_CODE_PATTERN.test('A'.repeat(43))).toBe(true)
  expect(HANDOFF_CODE_PATTERN.test('aB09_-'.repeat(6))).toBe(true)
  expect(HANDOFF_CODE_PATTERN.test('a'.repeat(32))).toBe(true)
  expect(HANDOFF_CODE_PATTERN.test('a'.repeat(128))).toBe(true)
  for (const bad of ['', 'short', 'a'.repeat(31), 'a'.repeat(129), `${'a'.repeat(42)}=`, `${'a'.repeat(42)}+`, `${'a'.repeat(42)}/`, `${'a'.repeat(42)} `]) {
    expect(HANDOFF_CODE_PATTERN.test(bad), bad).toBe(false)
  }
})

it.each(['http://isptest.tpasset.com:54905', 'https://isp.tpasset.com'])('adds one gateway prefix to API requests for %s', (origin) => {
  const request = '/tpcoworkapi/skill-versions/files?path=foo%2Fbar'
  const prefixed = `${origin}/tpcoworkapi${request}`
  const handoff = '/tpcoworkapi/users/desktop-handoff-exchange'
  for (const [input, expected] of [
    [origin + request, prefixed],
    [prefixed, prefixed],
    [origin + handoff, `${origin}/tpcoworkapi${handoff}`],
    [origin + '/tp-cowork/desktop/authorize', origin + '/tp-cowork/desktop/authorize'],
    ...['http://localhost:8080', 'https://hub.example.com', 'http://isptest.tpasset.com:54906', 'https://isp.tpasset.com:8443']
      .map(host => [host + request, host + request]),
  ]) expect(hubApiUrl(input!), input).toBe(expected)
})
