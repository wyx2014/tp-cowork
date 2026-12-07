// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SkillAuthConsentModal, type SkillAuthConsentState } from '../src/ui/SkillAuthConsentModal.tsx'
import type { SkillAuthConsentRequest } from '../src/contracts/index.ts'
import { t } from './ui-fixture.ts'

afterEach(cleanup)

function makeRequest(overrides: Partial<SkillAuthConsentRequest> = {}): SkillAuthConsentRequest {
  return {
    id: 'consent-1',
    sessionId: 'sess-1',
    skills: [{ name: 'local-oa', origin: 'user', status: 'local', fingerprint: 'a'.repeat(64) }],
    targetRuleId: 'isp-oa',
    targetLabel: '企业 OA 网关',
    targetOrigin: 'https://isp.tpasset.com',
    targetPathPrefix: '/api/oa',
    targetUrl: 'https://isp.tpasset.com/api/oa/leaves',
    injectModes: ['header', 'jsonBody'],
    canAllowAlways: true,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    ...overrides,
  }
}

describe('SkillAuthConsentModal', () => {
  it('renders skill badge, target service, and 3 buttons with Deny as default autofocus', () => {
    const store = createSnapshotStore<SkillAuthConsentState>({ requests: [makeRequest()] })
    const resolveConsent = vi.fn(async () => ({ resolved: true }))
    render(React.createElement(SkillAuthConsentModal, {
      useConsent: (sel: (s: SkillAuthConsentState) => unknown) => sel(store.getSnapshot()) as never,
      resolveConsent,
      t,
    } as never))

    expect(screen.getByTestId('skill-auth-consent-modal')).toBeTruthy()
    expect(document.body.textContent).toContain('local-oa')
    expect(document.body.textContent).toContain('企业 OA 网关')
    expect(document.body.textContent).toContain('https://isp.tpasset.com/api/oa/leaves')

    const denyBtn = screen.getByTestId('skill-auth-deny')
    const sessionBtn = screen.getByTestId('skill-auth-allow-session')
    const alwaysBtn = screen.getByTestId('skill-auth-allow-always')
    expect(denyBtn.hasAttribute('data-modal-autofocus')).toBe(true)
    expect(sessionBtn).toBeTruthy()
    expect(alwaysBtn).toBeTruthy()

    fireEvent.click(alwaysBtn)
    expect(resolveConsent).toHaveBeenCalledWith({ id: 'consent-1', decision: 'allow-always' })
  })

  it('hides Always Allow button when canAllowAlways is false (unattributed session)', () => {
    const store = createSnapshotStore<SkillAuthConsentState>({
      requests: [makeRequest({
        id: 'consent-2',
        skills: [{ name: '(未加载技能)', origin: 'none', status: 'unattributed', fingerprint: '' }],
        canAllowAlways: false,
      })],
    })
    const resolveConsent = vi.fn(async () => ({ resolved: true }))
    render(React.createElement(SkillAuthConsentModal, {
      useConsent: (sel: (s: SkillAuthConsentState) => unknown) => sel(store.getSnapshot()) as never,
      resolveConsent,
      t,
    } as never))

    expect(screen.queryByTestId('skill-auth-allow-always')).toBeNull()
    fireEvent.click(screen.getByTestId('skill-auth-deny'))
    expect(resolveConsent).toHaveBeenCalledWith({ id: 'consent-2', decision: 'deny' })
  })
})
