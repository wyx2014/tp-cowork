// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { MailPhoneSettings } from '../src/ui/MailPhoneSettings.tsx'
import type { PhoneSettingsApi } from '../src/ui/PhoneSettingsCard.tsx'
import { Skills } from '../src/ui/Skills.tsx'
import type { ToolboxState } from '../src/client/model.ts'
import { actions, catalog, phoneSetup, t } from './ui-fixture.ts'

afterEach(cleanup)

it('jumps to Settings → Mail & Phone (phone card) from the skill card without rendering an inline subpage', () => {
  const api = actions(), current = catalog()
  current.skills.items = [{ ...current.skills.items[0]!, name: 'call' }]
  render(React.createElement(Skills, { load: { value: current.skills, loading: false, failed: false }, available: true, query: '', actions: api, t }))
  fireEvent.click(screen.getByTestId('call-setup'))
  expect(api.openMailPhoneSettings).toHaveBeenCalledExactlyOnceWith('phone')
  expect(screen.queryByLabelText('My desk extension')).toBeNull()
})

it('configures Yealink inside MailPhoneSettings, updates status pill, clears password after save, and renders no clear button', async () => {
  const onChanged = vi.fn()
  const phoneApi: PhoneSettingsApi = {
    callSetup: vi.fn(async request => ({ ...phoneSetup, ...request, phoneUrl: request.caller ? 'https://phone.test' : '' })),
    saveCallSetup: vi.fn(async request => ({ ...phoneSetup, ...request, confirmed: true })),
  }
  render(React.createElement(MailPhoneSettings, { phoneApi, t, onChanged }))
  const caller = await screen.findByLabelText('My desk extension')
  expect((caller as HTMLInputElement).value).toBe('')
  expect(screen.getByTestId('phone-status-pill').textContent).toContain('Yealink · Not configured')
  // Owner decision: Yealink card must not add a Clear button.
  expect(screen.queryByRole('button', { name: /clear/i })).toBeNull()
  fireEvent.change(caller, { target: { value: '1234' } })
  fireEvent.click(screen.getByTestId('call-match-btn'))
  await screen.findByText('1234 → https://phone.test')
  fireEvent.change(screen.getByLabelText('Phone login password'), { target: { value: 'private-password' } })
  fireEvent.click(screen.getByTestId('phone-save-btn'))
  await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
  expect(phoneApi.saveCallSetup).toHaveBeenCalledWith(expect.objectContaining({ caller: '1234', phoneUrl: 'https://phone.test', password: 'private-password' }))
  expect((screen.getByLabelText('Phone login password') as HTMLInputElement).value).toBe('')
  expect(screen.getByTestId('phone-status-pill').textContent).toContain('Yealink · Ext. 1234')
  expect(screen.getByTestId('phone-settings-banner').textContent).toContain('Phone settings saved')
})

it('switches cleanly between Cisco and Yealink segmented buttons and saves Cisco without Yealink fields', async () => {
  const onChanged = vi.fn()
  const phoneApi: PhoneSettingsApi = {
    callSetup: vi.fn(async request => ({
      ...phoneSetup,
      ...request,
      type: request.type ?? 'cisco',
      confirmed: (request.type ?? 'cisco') === 'cisco',
    })),
    saveCallSetup: vi.fn(async request => ({ ...phoneSetup, ...request, type: request.type ?? 'yealink', confirmed: true })),
  }
  render(React.createElement(MailPhoneSettings, { phoneApi, t, onChanged }))
  const ciscoBtn = await screen.findByTestId('phone-type-cisco')
  const yealinkBtn = screen.getByTestId('phone-type-yealink')
  expect(ciscoBtn.getAttribute('aria-checked')).toBe('true')
  expect(yealinkBtn.getAttribute('aria-checked')).toBe('false')
  expect(screen.getByTestId('phone-status-pill').textContent).toContain('Cisco · Ready')
  expect(screen.queryByLabelText('Phone login password')).toBeNull()

  fireEvent.click(yealinkBtn)
  await screen.findByLabelText('My desk extension')
  fireEvent.change(screen.getByLabelText('Phone login password'), { target: { value: 'unsaved-password' } })

  fireEvent.click(ciscoBtn)
  await waitFor(() => expect(screen.queryByLabelText('My desk extension')).toBeNull())
  fireEvent.click(screen.getByTestId('phone-save-btn'))
  await screen.findByText('Cisco phone settings saved.')
  expect(phoneApi.saveCallSetup).toHaveBeenCalledExactlyOnceWith({ type: 'cisco' })
  expect(onChanged).toHaveBeenCalledOnce()
})

it('shows one-click re-enable notice when the Office Phone skill is disabled', async () => {
  const current = catalog()
  const callItem = { ...current.skills.items[0]!, id: 'skill:call', name: 'call', enabled: false }
  current.skills.items = [callItem]
  const toolboxState = createSnapshotStore<ToolboxState>({
    epoch: 1,
    tab: 'skills',
    description: null,
    skills: { value: current.skills, loading: false, failed: false },
    mcp: { value: null, loading: false, failed: false },
    teams: { value: null, loading: false, failed: false },
    choices: {},
    connection: 'live',
    failed: false,
  })
  const onEnableSkill = vi.fn(async () => current.skills)
  const phoneApi: PhoneSettingsApi = {
    callSetup: vi.fn(async () => ({ ...phoneSetup, type: 'cisco', confirmed: true })),
    saveCallSetup: vi.fn(async () => ({ ...phoneSetup, type: 'cisco', confirmed: true })),
  }
  render(React.createElement(MailPhoneSettings, { phoneApi, t, toolboxState, onEnableSkill }))
  const enableBtn = await screen.findByTestId('phone-skill-enable-btn')
  fireEvent.click(enableBtn)
  await waitFor(() => expect(onEnableSkill).toHaveBeenCalledWith(callItem, current.skills.revision))
})
