import { describe, expect, it } from 'vitest'
import {
  matchAllowedTarget,
  normalizeHostPattern,
  parseClientSkillAuthPolicy,
  SkillAuthPolicyStore,
  type SkillAuthTargetRule,
} from '../src/host/tpcoworkhub/skill-auth-policy.ts'

const ispRule: SkillAuthTargetRule = {
  id: 'isp-main',
  label: '企业 ISP 网关',
  schemes: ['https'],
  hostPattern: 'isp.tpasset.com',
  ports: [443],
  pathPrefixes: ['/api/oa', '/api/hr/'],
  enabled: true,
}

const wildcardRule: SkillAuthTargetRule = {
  id: 'intra-wildcard',
  label: '内网子域',
  schemes: ['https'],
  hostPattern: '*.tpasset.com',
  pathPrefixes: ['/v1'],
  enabled: true,
}

const privateHttpRule: SkillAuthTargetRule = {
  id: 'intra-dev-http',
  label: '内网测试 HTTP',
  schemes: ['http'],
  hostPattern: '10.10.20.30',
  ports: [8080],
  pathPrefixes: ['/'],
  enabled: true,
}

describe('skill-auth-policy', () => {
  it('validates hostPattern strictly and rejects overbroad wildcards', () => {
    expect(normalizeHostPattern('isp.tpasset.com')).toBe('isp.tpasset.com')
    expect(normalizeHostPattern('*.tpasset.com')).toBe('*.tpasset.com')
    expect(normalizeHostPattern('10.1.2.3')).toBe('10.1.2.3')
    expect(normalizeHostPattern('localhost')).toBe('localhost')
    expect(normalizeHostPattern('[::1]')).toBe('[::1]')

    expect(normalizeHostPattern('*')).toBeUndefined()
    expect(normalizeHostPattern('*.com')).toBeUndefined()
    expect(normalizeHostPattern('*.*.tpasset.com')).toBeUndefined()
    expect(normalizeHostPattern('foo.*.tpasset.com')).toBeUndefined()
    expect(normalizeHostPattern('*.127.0.0.1')).toBeUndefined()
    expect(normalizeHostPattern('isp.tpasset.com:443')).toBeUndefined()
    expect(normalizeHostPattern('user@isp.tpasset.com')).toBeUndefined()
  })

  it('rejects userinfo, traversal, encoded dot/slash, backslashes, and non-http schemes', () => {
    const rules = [ispRule]
    expect(matchAllowedTarget('https://user:pass@isp.tpasset.com/api/oa/leaves', rules)).toMatchObject({ allowed: false, code: 'bad-url' })
    expect(matchAllowedTarget('https://isp.tpasset.com/api/oa/../admin', rules)).toMatchObject({ allowed: false, code: 'bad-url' })
    expect(matchAllowedTarget('https://isp.tpasset.com/api/oa/%2e%2e/admin', rules)).toMatchObject({ allowed: false, code: 'bad-url' })
    expect(matchAllowedTarget('https://isp.tpasset.com/api/oa/%2fadmin', rules)).toMatchObject({ allowed: false, code: 'bad-url' })
    expect(matchAllowedTarget('https://isp.tpasset.com/api/oa\\admin', rules)).toMatchObject({ allowed: false, code: 'bad-url' })
    expect(matchAllowedTarget('file:///etc/passwd', rules)).toMatchObject({ allowed: false, code: 'bad-url' })
    expect(matchAllowedTarget('ftp://isp.tpasset.com/api/oa', rules)).toMatchObject({ allowed: false, code: 'bad-url' })
  })

  it('enforces private/loopback/active-HTTP-hub restriction on plain HTTP targets', () => {
    const publicHttpRule: SkillAuthTargetRule = {
      ...ispRule,
      id: 'bad-public-http',
      schemes: ['http'],
      hostPattern: 'public.example.com',
      ports: [80],
      pathPrefixes: ['/'],
    }
    expect(matchAllowedTarget('http://public.example.com/api', [publicHttpRule])).toMatchObject({
      allowed: false,
      code: 'http-not-allowed',
    })
    // RFC1918 private IP allowed
    expect(matchAllowedTarget('http://10.10.20.30:8080/oa/list', [privateHttpRule])).toMatchObject({
      allowed: true,
      rule: { id: 'intra-dev-http' },
    })
    // Configured HTTP test Hub host allowed
    const testHubRule: SkillAuthTargetRule = {
      id: 'test-hub',
      label: '测试 Hub',
      schemes: ['http'],
      hostPattern: 'isptest.tpasset.com',
      ports: [54905],
      pathPrefixes: ['/'],
      enabled: true,
    }
    expect(matchAllowedTarget('http://isptest.tpasset.com:54905/api/oa', [testHubRule], {
      activeHubEndpoint: 'http://isptest.tpasset.com:54905',
    })).toMatchObject({ allowed: true, rule: { id: 'test-hub' } })
    // Same host blocked when active Hub is NOT that HTTP host
    expect(matchAllowedTarget('http://isptest.tpasset.com:54905/api/oa', [testHubRule], {
      activeHubEndpoint: 'https://isp.tpasset.com',
    })).toMatchObject({ allowed: false, code: 'http-not-allowed' })
  })

  it('matches scheme, wildcard host, port, and segment-safe path prefixes', () => {
    const rules = [ispRule, wildcardRule]
    expect(matchAllowedTarget('https://isp.tpasset.com/api/oa', rules)).toMatchObject({ allowed: true, rule: { id: 'isp-main' } })
    expect(matchAllowedTarget('https://isp.tpasset.com/api/oa/leaves?page=1', rules)).toMatchObject({ allowed: true, rule: { id: 'isp-main' } })
    // Prefix boundary: /api/oa must NOT match /api/oa-evil
    expect(matchAllowedTarget('https://isp.tpasset.com/api/oa-evil/steal', rules)).toMatchObject({ allowed: false, code: 'target-not-allowed' })
    // Port mismatch
    expect(matchAllowedTarget('https://isp.tpasset.com:8443/api/oa/leaves', rules)).toMatchObject({ allowed: false, code: 'target-not-allowed' })
    // Wildcard matches subdomain only, not apex
    expect(matchAllowedTarget('https://oa.tpasset.com/v1/tasks', rules)).toMatchObject({ allowed: true, rule: { id: 'intra-wildcard' } })
    expect(matchAllowedTarget('https://tpasset.com/v1/tasks', rules)).toMatchObject({ allowed: false, code: 'target-not-allowed' })
  })

  it('parses both legacy SkillHub payloads (with inject/tokenForms/revokedVersionIds) and slim payloads, merges static apis + hub, and clears immediately', () => {
    // Legacy SkillHub payload carrying removed fields
    const legacy = parseClientSkillAuthPolicy({
      version: 1,
      revision: 'rev-legacy-1',
      targets: [
        { ...ispRule, inject: ['header'], tokenForms: ['bearer'] },
        { ...ispRule, id: 'invalid-wildcard', hostPattern: '*.com', inject: ['header'], tokenForms: ['bearer'] },
      ],
      revokedVersionIds: ['ver-revoked-1'],
    })
    expect(legacy?.targets.map(t => t.id)).toEqual(['isp-main'])

    // Slim SkillHub payload omitting version/revision/id/label/schemes/pathPrefixes/enabled/inject/tokenForms
    const slim = parseClientSkillAuthPolicy({
      targets: [
        { hostPattern: 'oa.tpasset.com' },
        { hostPattern: '10.17.11.192', ports: [80], pathPrefixes: ['/data/api/'] },
        { hostPattern: 'disabled.tpasset.com', enabled: false },
      ],
    })
    expect(slim).toMatchObject({ version: 1, revision: '' })
    expect(slim?.targets).toHaveLength(3)
    expect(matchAllowedTarget('https://oa.tpasset.com/anything', slim!.targets)).toMatchObject({ allowed: true })
    // Public HTTP is still blocked even when a slim rule omits `schemes`
    expect(matchAllowedTarget('http://oa.tpasset.com/anything', slim!.targets)).toMatchObject({ allowed: false, code: 'http-not-allowed' })
    // Private RFC1918 HTTP works cleanly when `schemes` is omitted
    expect(matchAllowedTarget('http://10.17.11.192/data/api/mcp', slim!.targets)).toMatchObject({ allowed: true })
    // Disabled rule stays blocked
    expect(matchAllowedTarget('https://disabled.tpasset.com/a', slim!.targets)).toMatchObject({ allowed: false, code: 'target-not-allowed' })

    const store = new SkillAuthPolicyStore()
    store.update(legacy, 'session-a')
    const rules = store.effectiveRules({
      activeHubEndpoint: 'http://127.0.0.1:8080',
      staticApis: new Map([['crm', 'http://127.0.0.1:9000/crm'], ['hub', 'http://127.0.0.1:8080']]),
    })
    expect(rules.map(r => r.id)).toEqual(['isp-main', 'static:crm', 'builtin:hub'])

    store.clear()
    expect(store.current()).toBeUndefined()
  })
})
