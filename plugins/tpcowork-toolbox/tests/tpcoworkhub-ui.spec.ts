// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '../../../../deepseek-harness/node_modules/@testing-library/react/dist/index.js'
import { TpcoworkHub, extractFrontmatterDescription, formatFileSize, resolveStoreDetailDescription, resolveStoreSkillStatus } from '../src/ui/tpcoworkhub/index.tsx'
import { storeStyles } from '../src/ui/tpcoworkhub/styles.ts'
import { failureKey } from '../src/ui/tpcoworkhub/operation.tsx'
import { en, zh } from '../src/ui/locales.ts'
import { actions, catalog, t } from './ui-fixture.ts'
afterEach(cleanup)

it('explains a catalog response format error and lets the signed-in user refresh', async () => {
  const api = actions()
  api.hubList = vi.fn().mockRejectedValueOnce({ code: 'tpcoworkhub/protocol', message: 'private remote body' }).mockResolvedValue({ items: [] })
  render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api }))
  expect((await screen.findByRole('alert')).textContent).toBe('The skill store returned an unsupported data format. Refresh and retry.')
  expect(document.body.textContent).not.toContain('private remote body')
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await screen.findByText(t('storeEmpty'))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(api.hubLogout).not.toHaveBeenCalled()
})

it.each(['unconfigured', 'signed_out', 'expired'] as const)('hides account status and upload controls for %s accounts', async state => {
  const api = actions()
  api.hubAccount = vi.fn(async () => ({ configured: false, writable: state !== 'unconfigured', state }))
  render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api }))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  expect(screen.queryByText(/Logged in|Logged out/)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Upload skill' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Log in' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(api.hubList).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toMatch(/TpcoworkHub|expired|not configured/)
})
it('handles an expired list response without displaying account status', async () => {
  const api = actions()
  api.hubAccount = vi.fn().mockResolvedValueOnce({ configured: true, writable: true }).mockResolvedValue({ configured: false, writable: true, state: 'expired' })
  api.hubList = vi.fn(async () => { throw { code: 'tpcoworkhub/session-expired', message: 'must not render raw credential' } })
  render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api }))
  await waitFor(() => expect(api.hubAccount).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  expect(screen.queryByText(/Logged in|Logged out/)).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(document.body.textContent).not.toMatch(/must not render raw credential|expired|Log in/)
})
it('waits for cancelled Host installation cleanup before allowing retry', async () => {
  const api = actions()
  let signal: AbortSignal | undefined
  let finish!: () => void
  api.hubInstall = vi.fn((_request, active) => {
    signal = active
    return new Promise(resolve => { finish = () => resolve({ state: 'cancelled', operationId: 'test', error: { code: 'skills/cancelled', message: 'cancelled' } }) })
  })
  const { container } = render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api })))
  fireEvent.click(await screen.findByRole('button', { name: /^Details:/ }))
  await screen.findByText('SKILL.md')
  expect(screen.getByText('10 B')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Download to My skills' }))
  await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({ conflict: 'reject' }), expect.anything()))
  const pendingToast = await screen.findByRole('status')
  expect(container.contains(pendingToast)).toBe(false)
  expect(pendingToast.getAttribute('data-state')).toBe('pending')
  expect(pendingToast.textContent).toContain('Downloading /Research skill…')
  fireEvent.click(within(pendingToast).getByRole('button', { name: 'Cancel download' }))
  expect(signal?.aborted).toBe(true)
  expect(screen.getByRole('button', { name: 'Download to My skills' }).hasAttribute('disabled')).toBe(true)
  finish()
  await waitFor(() => expect(screen.getByRole('status').getAttribute('data-state')).toBe('cancelled'))
  expect(screen.getByRole('status').textContent).toContain('Operation cancelled')
  expect(screen.queryByText(/downloaded to My skills/i)).toBeNull()
  expect(screen.getByRole('button', { name: 'Download to My skills' }).hasAttribute('disabled')).toBe(false)
})
it('shows safe installation conflicts in a floating top toast and does not turn a failure into success', async () => {
  const api = actions()
  api.hubInstall = vi.fn(async () => ({ state: 'failed', operationId: 'test', error: { code: 'skills/user-modified', message: 'private remote body' } }))
  const { container } = render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api })))
  fireEvent.click(await screen.findByRole('button', { name: /^Details:/ }))
  await screen.findByText('SKILL.md')
  expect(screen.getByText('10 B')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Download to My skills' }))
  const alert = await screen.findByRole('alert')
  expect(container.contains(alert)).toBe(false)
  expect(alert.getAttribute('data-state')).toBe('failure')
  expect(alert.textContent).toContain('Failed to download /Research skill:')
  expect(screen.queryByText(/downloaded to My skills/i)).toBeNull()
  expect(document.body.textContent).not.toContain('private remote body')
  expect(api.refreshSkills).not.toHaveBeenCalled()
})
it('downloads directly from a store row with a floating top toast without wiping the list', async () => {
  const api = actions()
  const { container } = render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api })))
  fireEvent.click(await screen.findByRole('button', { name: 'Download to My skills: /Research skill' }))
  await waitFor(() => expect(screen.getByRole('status').getAttribute('data-state')).toBe('success'))
  const toast = screen.getByRole('status')
  expect(container.contains(toast)).toBe(false)
  expect(toast.textContent).toContain('/Research skill downloaded to My skills')
  expect(api.hubDetail).not.toHaveBeenCalled()
  expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({ scope: { kind: 'user' }, conflict: 'reject', source: { kind: 'tpcoworkhub', skillId: 'hub-1' } }), expect.anything())
  expect(screen.getByText('Installed · Up to date')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Reinstall: /Research skill' })).toBeTruthy()
  expect(screen.queryByRole('heading', { name: 'Skill instructions' })).toBeNull()
  expect(api.refreshSkills).toHaveBeenCalledOnce()
  expect(api.refresh).not.toHaveBeenCalled()
  expect(api.hubList).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss download notice' }))
  expect(screen.queryByRole('status')).toBeNull()
})
it('requires confirmation to update an installed same-source skill and shows failures in a floating top toast', async () => {
  const api = actions(), skills = catalog().skills
  skills.items[0] = { ...skills.items[0]!, origin: 'tpcoworkhub', hubSkillId: 'hub-1', version: 'v0', name: 'research SKILL', installed: true, managed: true }
  api.hubInstall = vi.fn(async () => ({ operationId: 'conflict', state: 'failed', error: { code: 'skills/user-modified', message: 'private remote body' } }))
  const { container } = render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills, t, query: '', actions: api })))
  fireEvent.click(await screen.findByRole('button', { name: 'Update skill: /Research skill' }))
  expect(screen.getByText('Update available')).toBeTruthy()
  expect(api.hubInstall).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Update skill' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const alert = await screen.findByRole('alert')
  expect(container.contains(alert)).toBe(false)
  expect(alert.getAttribute('data-state')).toBe('failure')
  expect(alert.textContent).toContain('Failed to update /Research skill:')
  expect(alert.textContent).toContain(en.hubUserModified)
  expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({ conflict: 'replace-owned' }), expect.anything())
  expect(api.refreshSkills).not.toHaveBeenCalled()
  expect(screen.queryByText(/downloaded to My skills/i)).toBeNull()
  expect(document.body.textContent).not.toContain('private remote body')
})
it('shows tags and review badges without a download action for unapproved submissions', async () => {
  const api = actions()
  api.hubList = vi.fn(async () => ({ items: [
    { id: 'pending', name: 'pending-skill', description: 'In review', versionId: 'v1', version: '1', tags: ['AI', 'Research'], approvalStatus: 'pending', visibility: 'public' },
    { id: 'rejected', name: 'rejected-skill', description: '', versionId: 'v1', version: '1', approvalStatus: 'rejected', visibility: 'private' },
  ] }))
  render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api }))
  await screen.findByText('Under review')
  expect(screen.getByText('Rejected')).toBeTruthy()
  expect(screen.getByText('AI · Research')).toBeTruthy()
  expect(screen.getByText('No description available')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Download to My skills/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Details: /pending-skill' }))
  expect(api.hubDetail).toHaveBeenCalledWith({ id: 'pending', preview: true }, expect.anything())
})
it('opens a page with the skill instructions and returns to the list', async () => {
  const api = actions()
  render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api }))
  fireEvent.click(await screen.findByRole('button', { name: /^Details:/ }))
  await screen.findByText('# Research instructions')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('heading', { name: '/Research skill' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
  expect(screen.getByRole('button', { name: 'Details: /Research skill' })).toBeTruthy()
})
it('ignores a late pagination result when the search changes', async () => {
  const api = actions()
  const first = { id: 'one', name: 'first-skill', description: '', versionId: 'v1', version: '1' }
  let finish!: (value: { items: typeof first[] }) => void
  api.hubList = vi.fn(async request => {
    if (request.cursor) return new Promise(resolve => { finish = resolve })
    return request.query ? { items: [{ ...first, id: 'new', name: 'new-search' }] } : { items: [first], cursor: 'page-2' }
  })
  const props = { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api }
  const view = render(React.createElement(TpcoworkHub, props))
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(api.hubList).toHaveBeenCalledWith({ query: '', cursor: 'page-2' }, expect.anything()))
  view.rerender(React.createElement(TpcoworkHub, { ...props, query: 'new-search' }))
  await screen.findByText('/new-search')
  finish({ items: [{ ...first, id: 'late', name: 'late-result' }] })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Details: /new-search' }).hasAttribute('disabled')).toBe(false))
  expect(screen.queryByText('/late-result')).toBeNull()
  expect(screen.queryByText('/first-skill')).toBeNull()
})
it('recognizes an installed store skill by hubSkillId even when its store slug differs from SKILL.md name', async () => {
  const api = actions(), skills = catalog().skills
  api.hubList = vi.fn(async () => ({ items: [{ id: 'hub-self-improving', name: 'self-improving-agent', description: 'Learn from errors', versionId: 'v2', version: '3.0.23' }] }))
  api.hubDetail = vi.fn(async () => ({
    skill: { id: 'hub-self-improving', name: 'self-improving-agent', description: 'Learn from errors', versionId: 'v2', version: '3.0.23' },
    fingerprint: 'sha256:2', content: '# Self improvement', files: [{ path: 'SKILL.md', size: 18, sha256: '2', contentType: 'text/markdown' }],
  }))
  skills.items = [{ ...skills.items[0]!, origin: 'tpcoworkhub', name: 'self-improvement', hubSkillId: 'hub-self-improving', version: 'v1', managed: true, installed: true }]
  render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills, t, query: '', actions: api }))
  const updateButton = await screen.findByRole('button', { name: 'Update skill: /self-improving-agent' })
  expect(screen.getByText('Update available')).toBeTruthy()
  fireEvent.click(updateButton)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Update skill' }))
  await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({
    conflict: 'replace-owned',
    source: { kind: 'tpcoworkhub', skillId: 'hub-self-improving' },
  }), expect.anything()))
})

it('distinguishes same-source installed entries from different-source same-name conflicts, displays author/version, and uses replace-user on explicit confirmation', async () => {
  const api = actions(), skills = catalog().skills
  api.hubList = vi.fn(async () => ({ items: [
    { id: 'hub-wang', name: 'self-improving-agent', skillName: 'self-improvement', ownerHandle: 'wangyb', description: 'Original entry', versionId: 'ver-1', version: '1.0.0' },
    { id: 'hub-admin', name: 'self-improvement', skillName: 'self-improvement', ownerHandle: 'admin', description: 'Updated entry', versionId: 'ver-2', version: '1.0.2' },
  ] }))
  api.hubDetail = vi.fn(async ({ id }) => ({
    skill: id === 'hub-wang'
      ? { id: 'hub-wang', name: 'self-improving-agent', skillName: 'self-improvement', ownerHandle: 'wangyb', description: 'Original entry', versionId: 'ver-1', version: '1.0.0' }
      : { id: 'hub-admin', name: 'self-improvement', skillName: 'self-improvement', ownerHandle: 'admin', description: 'Updated entry', versionId: 'ver-2', version: '1.0.2' },
    fingerprint: 'sha256:2', content: '# Self improvement', files: [{ path: 'SKILL.md', size: 18, sha256: '2', contentType: 'text/markdown' }],
  }))
  skills.items = [{
    ...skills.items[0]!,
    origin: 'tpcoworkhub',
    name: 'self-improvement',
    hubSkillId: 'hub-wang',
    version: 'ver-1',
    managed: true,
    installed: true,
    path: '/Users/test/workspace/skills/self-improvement/SKILL.md',
  }]
  render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills, t, query: '', actions: api })))

  await screen.findByText('@wangyb · v1.0.0')
  expect(screen.getByText('@admin · v1.0.2')).toBeTruthy()
  expect(screen.getByText('Installed · Up to date')).toBeTruthy()
  expect(screen.getByText('Same-name local skill')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Reinstall: /self-improving-agent' })).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Replace local version: /self-improvement' }))
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain('another store entry or Hub environment')
  expect(api.hubInstall).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Replace local version' }))
  await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({
    conflict: 'replace-user',
    source: { kind: 'tpcoworkhub', skillId: 'hub-admin' },
  }), expect.anything()))
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('/self-improvement replaced with store version'))
})

it('warns loudly and offers Open skill folder before replacing a locally modified skill', async () => {
  const api = actions(), skills = catalog().skills
  api.hubList = vi.fn(async () => ({ items: [
    { id: 'hub-1', name: 'self-improvement', ownerHandle: 'admin', description: 'Updated', versionId: 'v2', version: '1.0.2' },
  ] }))
  api.hubDetail = vi.fn(async () => ({
    skill: { id: 'hub-1', name: 'self-improvement', ownerHandle: 'admin', description: 'Updated', versionId: 'v2', version: '1.0.2' },
    fingerprint: 'sha256:2', content: '# Updated', files: [{ path: 'SKILL.md', size: 10, sha256: '2', contentType: 'text/markdown' }],
  }))
  skills.items = [{
    ...skills.items[0]!,
    origin: 'tpcoworkhub',
    name: 'self-improvement',
    hubSkillId: 'hub-1',
    version: 'v1',
    managed: false,
    installed: true,
    path: '/Users/test/workspace/skills/self-improvement/SKILL.md',
  }]
  render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills, t, query: '', actions: api })))

  await screen.findByText('Locally modified')
  expect(screen.getByText('Update available')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Replace local version: /self-improvement' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByRole('alert').textContent).toContain(en.storeReplaceModifiedWarning)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Open skill folder' }))
  expect(api.openSkillDirectory).toHaveBeenCalledWith('/Users/test/workspace/skills/self-improvement/')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Replace local version' }))
  await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({ conflict: 'replace-user' }), expect.anything()))
})

it('maps source-mismatch, not-owned, user-modified and name-conflict to distinct localized messages and resolves all 4 store states', () => {
  const keys = [
    failureKey({ code: 'skills/source-mismatch' }),
    failureKey({ code: 'skills/not-owned' }),
    failureKey({ code: 'skills/user-modified' }),
    failureKey({ code: 'skills/name-conflict' }),
  ]
  expect(keys).toEqual(['hubSourceMismatch', 'hubNotOwned', 'hubUserModified', 'hubNameConflict'])
  expect(new Set(keys.map(key => zh[key])).size).toBe(4)
  expect(new Set(keys.map(key => en[key])).size).toBe(4)

  const baseSkill = catalog().skills.items[0]!
  const skills = {
    revision: 1,
    complete: true,
    items: [
      { ...baseSkill, origin: 'tpcoworkhub' as const, hubSkillId: 'id-current', version: 'v1', name: 'alpha', managed: true, installed: true },
      { ...baseSkill, origin: 'tpcoworkhub' as const, hubSkillId: 'id-stale', version: 'v1', name: 'beta', managed: true, installed: true },
      { ...baseSkill, origin: 'user' as const, name: 'gamma', managed: false, installed: true },
      { ...baseSkill, origin: 'user' as const, name: 'delta', managed: true, installed: true },
    ],
  }
  expect(resolveStoreSkillStatus({ id: 'id-current', name: 'alpha', description: '', versionId: 'v1', version: '1.0.0' }, skills).kind).toBe('installed-current')
  expect(resolveStoreSkillStatus({ id: 'id-stale', name: 'beta', description: '', versionId: 'v2', version: '2.0.0' }, skills).kind).toBe('update-available')
  expect(resolveStoreSkillStatus({ id: 'id-other', name: 'alpha-alias', skillName: 'alpha', description: '', versionId: 'v1', version: '1.0.0' }, skills)).toMatchObject({ kind: 'conflict-other-source', reason: 'other-hub', modified: false })
  expect(resolveStoreSkillStatus({ id: 'id-gamma', name: 'gamma', description: '', versionId: 'v1', version: '1.0.0' }, skills)).toMatchObject({ kind: 'conflict-other-source', reason: 'unmanaged', modified: true })
  expect(resolveStoreSkillStatus({ id: 'id-delta', name: 'delta', description: '', versionId: 'v1', version: '1.0.0' }, skills)).toMatchObject({ kind: 'conflict-other-source', reason: 'local-import', modified: false })
  expect(resolveStoreSkillStatus({ id: 'id-fresh', name: 'epsilon', description: '', versionId: 'v1', version: '1.0.0' }, skills).kind).toBe('not-installed')
})

it('shows unmanaged legacy confirmation copy with warning and backup folder link before replacing', async () => {
  const api = actions(), skills = catalog().skills
  api.hubList = vi.fn(async () => ({ items: [
    { id: 'hub-stock', name: 'a-stock-analysis', ownerHandle: 'admin', description: 'Stock analysis', versionId: 'v2', version: '2.0.0' },
  ] }))
  api.hubDetail = vi.fn(async () => ({
    skill: { id: 'hub-stock', name: 'a-stock-analysis', ownerHandle: 'admin', description: 'Stock analysis', versionId: 'v2', version: '2.0.0' },
    fingerprint: 'sha256:2', content: '# Stock', files: [{ path: 'SKILL.md', size: 10, sha256: '2', contentType: 'text/markdown' }],
  }))
  skills.items = [{
    ...skills.items[0]!,
    origin: 'user',
    name: 'a-stock-analysis',
    managed: false,
    installed: true,
    path: '/Users/test/workspace/skills/a-stock-analysis-1-0-0/SKILL.md',
  }]
  render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills, t, query: '', actions: api })))

  await screen.findByText('Same-name local skill')
  fireEvent.click(screen.getByRole('button', { name: 'Replace local version: /a-stock-analysis' }))
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain('legacy or manually maintained folder')
  expect(within(dialog).getByRole('alert').textContent).toContain(en.storeReplaceModifiedWarning)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Open skill folder' }))
  expect(api.openSkillDirectory).toHaveBeenCalledWith('/Users/test/workspace/skills/a-stock-analysis-1-0-0/')
})

it('maps granular skill validation errors and package-changed to distinct localized messages', () => {
  const cases: ReadonlyArray<readonly [string, keyof typeof zh]> = [
    ['tpcoworkhub/package-changed', 'hubPackageChanged'],
    ['skills/tpcoworkhub-package-changed', 'hubPackageChanged'],
    ['skills/invalid-frontmatter', 'skillInvalidFrontmatter'],
    ['skills/missing-resource', 'hubMissingResources'],
    ['skills/missing-entry', 'hubMissingResources'],
    ['skills/resource-hash', 'skillResourceHash'],
    ['skills/package-hash', 'skillPackageHash'],
    ['skills/unsafe-resource-path', 'skillUnsafeResourcePath'],
    ['skills/resource-conflict', 'skillResourceConflict'],
    ['skills/resource-size', 'skillTooLarge'],
    ['skills/resource-count', 'skillTooLarge'],
    ['tpcoworkhub/invalid-package', 'hubPackage'],
    ['skills/tpcoworkhub-invalid-package', 'hubPackage'],
    ['skills/tpcoworkhub-protocol', 'hubProtocol'],
    ['skills/tpcoworkhub-network', 'hubNetwork'],
    ['tpcoworkhub/unsupported', 'hubUnsupported'],
    ['skills/tpcoworkhub-unsupported', 'hubUnsupported'],
    ['tpcoworkhub/server-error', 'hubServerError'],
    ['skills/tpcoworkhub-server-error', 'hubServerError'],
    ['skills/tpcoworkhub-timeout', 'hubTimeout'],
    ['tpcoworkhub/remote-rejected', 'hubRemoteRejected'],
    ['skills/tpcoworkhub-remote-rejected', 'hubRemoteRejected'],
    ['tpcoworkhub/credentials-unavailable', 'hubCredentialsUnavailable'],
    ['skills/tpcoworkhub-credentials-unavailable', 'hubCredentialsUnavailable'],
    ['tpcoworkhub/invalid-request', 'hubInvalidRequest'],
    ['skills/tpcoworkhub-invalid-request', 'hubInvalidRequest'],
    ['tpcoworkhub/operation-failed', 'skillInstallFailed'],
    ['skills/tpcoworkhub-operation-failed', 'skillInstallFailed'],
    ['skills/installation-failed', 'skillInstallFailed'],
    ['skills/incomplete-inventory', 'skillIncompleteInventory'],
    ['skills/filesystem-EACCES', 'skillFilesystemPermission'],
    ['skills/filesystem-EPERM', 'skillFilesystemBusy'],
    ['skills/filesystem-EBUSY', 'skillFilesystemBusy'],
    ['skills/filesystem-ENOSPC', 'skillFilesystemNoSpace'],
    ['skills/filesystem-ENOENT', 'skillFilesystemError'],
    ['skills/filesystem-EIO', 'skillFilesystemError'],
    ['skills/filesystem-EROFS', 'skillFilesystemError'],
    ['gateway/input-invalid', 'hubGatewayError'],
    ['gateway/internal', 'hubGatewayError'],
    ['gateway/definition-unavailable', 'hubGatewayError'],
    ['gateway/cancelled', 'cancelled'],
  ]
  for (const [code, expected] of cases) {
    expect(failureKey({ code })).toBe(expected)
    expect(zh[expected].length).toBeGreaterThan(0)
    expect(en[expected].length).toBeGreaterThan(0)
    if (expected !== 'cancelled') {
      expect(zh[expected]).not.toBe(zh.failed)
      expect(en[expected]).not.toBe(en.failed)
    }
  }
  const distinctKeys = [
    'hubPackageChanged',
    'skillInvalidFrontmatter',
    'hubMissingResources',
    'skillResourceHash',
    'skillUnsafeResourcePath',
    'skillResourceConflict',
    'skillTooLarge',
    'hubPackage',
    'hubUnsupported',
    'hubServerError',
    'hubRemoteRejected',
    'hubCredentialsUnavailable',
    'hubInvalidRequest',
    'hubGatewayError',
    'skillIncompleteInventory',
    'skillFilesystemPermission',
    'skillFilesystemBusy',
    'skillFilesystemNoSpace',
    'skillFilesystemError',
    'skillInstallFailed',
  ] as const
  expect(new Set(distinctKeys.map(key => zh[key])).size).toBe(distinctKeys.length)
  expect(new Set(distinctKeys.map(key => en[key])).size).toBe(distinctKeys.length)
})

it('keeps store download enabled even when local skill catalog reports complete: false', async () => {
  const api = actions()
  const incompleteSkills = { ...catalog().skills, complete: false }
  render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: incompleteSkills, t, query: '', actions: api })))
  const button = await screen.findByRole('button', { name: 'Download to My skills: /Research skill' })
  expect(button.hasAttribute('disabled')).toBe(false)
  fireEvent.click(button)
  await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({
    conflict: 'reject',
    source: { kind: 'tpcoworkhub', skillId: 'hub-1' },
  }), expect.anything()))
  await waitFor(() => expect(screen.getByRole('status').getAttribute('data-state')).toBe('success'))
})

it('shows package-changed feedback and auto-refreshes stale detail snapshots so retry succeeds', async () => {
  const api = actions()
  let version = 1
  api.hubList = vi.fn(async () => ({ items: [
    { id: 'hub-1', name: 'Research skill', description: 'Find sources', versionId: `v${version}`, version: `${version}.0.0` },
  ] }))
  api.hubDetail = vi.fn(async () => ({
    skill: { id: 'hub-1', name: 'Research skill', description: 'Find sources', versionId: `v${version}`, version: `${version}.0.0` },
    fingerprint: `sha256:${version}`,
    content: `# Research v${version}`,
    files: [{ path: 'SKILL.md', size: 12, sha256: `${version}`, contentType: 'text/markdown' }],
  }))
  api.hubInstall = vi.fn(async request => {
    if (request.source.kind === 'tpcoworkhub' && request.source.versionId === 'v1') {
      version = 2
      return { state: 'failed', operationId: 'stale', error: { code: 'skills/tpcoworkhub-package-changed', message: 'stale' } }
    }
    return { state: 'installed', operationId: 'fresh', skillId: 'skill-1', fingerprint: 'sha256:2' }
  })

  render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: api })))

  fireEvent.click(await screen.findByRole('button', { name: 'Details: /Research skill' }))
  await screen.findByText('# Research v1')
  fireEvent.click(screen.getByRole('button', { name: 'Download to My skills' }))

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain(en.hubPackageChanged)
  await screen.findByText('# Research v2')
  await waitFor(() => expect(api.hubDetail).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(api.hubList).toHaveBeenCalledTimes(2))

  fireEvent.click(screen.getByRole('button', { name: 'Download to My skills' }))
  await waitFor(() => expect(api.hubInstall).toHaveBeenLastCalledWith(expect.objectContaining({
    source: { kind: 'tpcoworkhub', skillId: 'hub-1', versionId: 'v2' },
  }), expect.anything()))
  await waitFor(() => expect(screen.getByRole('status').getAttribute('data-state')).toBe('success'))
})

it('marks bundled and project same-name collisions as protected conflicts without offering replace-local', async () => {
  const baseSkill = catalog().skills.items[0]!
  const skills = {
    revision: 1,
    complete: true,
    items: [
      { ...baseSkill, id: 'bundled:office-docx', name: 'office-docx', origin: 'bundled' as const, installed: true },
      { ...baseSkill, id: 'project:team-guide', name: 'team-guide', origin: 'project' as const, installed: true },
      { ...baseSkill, id: 'bundled:uninstalled-demo', name: 'uninstalled-demo', origin: 'bundled' as const, installed: false },
    ],
  }

  expect(resolveStoreSkillStatus({ id: 'hub-docx', name: 'office-docx', description: '', versionId: 'v1', version: '1.0.0' }, skills))
    .toMatchObject({ kind: 'conflict-other-source', reason: 'protected', modified: false, local: expect.objectContaining({ origin: 'bundled' }) })
  expect(resolveStoreSkillStatus({ id: 'hub-proj', name: 'team-guide-slug', skillName: 'Team-Guide', description: '', versionId: 'v1', version: '1.0.0' }, skills))
    .toMatchObject({ kind: 'conflict-other-source', reason: 'protected', modified: false, local: expect.objectContaining({ origin: 'project' }) })
  expect(resolveStoreSkillStatus({ id: 'hub-uninstalled', name: 'uninstalled-demo', description: '', versionId: 'v1', version: '1.0.0' }, skills).kind)
    .toBe('not-installed')

  const api = actions()
  api.hubList = vi.fn(async () => ({ items: [
    { id: 'hub-docx', name: 'office-docx', description: 'Store docx', versionId: 'v1', version: '1.0.0' },
  ] }))
  api.hubDetail = vi.fn(async () => ({
    skill: { id: 'hub-docx', name: 'office-docx', description: 'Store docx', versionId: 'v1', version: '1.0.0' },
    fingerprint: 'sha256:1', content: '# Store docx', files: [{ path: 'SKILL.md', size: 12, sha256: '1', contentType: 'text/markdown' }],
  }))
  render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills, t, query: '', actions: api })))

  await screen.findByText(en.storeProtectedConflict)
  expect(screen.queryByRole('button', { name: /Download to My skills|Replace local version|Update skill|Reinstall/ })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Details: /office-docx' }))
  await screen.findByText('# Store docx')
  expect(screen.getByText(en.storeProtectedConflict)).toBeTruthy()
  expect(screen.getByRole('note').textContent).toBe(en.hubNameConflict)
  expect(screen.queryByRole('button', { name: /Download to My skills|Replace local version|Update skill|Reinstall/ })).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.hubInstall).not.toHaveBeenCalled()
})

it('uses subdued Reinstall button when installed and up to date, recovers full frontmatter description, formats file sizes, and keeps store card actions visible', async () => {
  expect(formatFileSize(0)).toBe('0 B')
  expect(formatFileSize(135)).toBe('135 B')
  expect(formatFileSize(13102)).toBe('12.8 KB')
  expect(formatFileSize(1572864)).toBe('1.5 MB')

  const part1 = '同花顺 iFinD 金融数据查询技能，支持 A'
  const part2 = '股、港股、美股实时行情、财务报表、研报摘要以及多维度指标筛选与导出分析。'
  const fullDescription = `${part1} ${part2}`
  const truncatedSummary = fullDescription.slice(0, 32)
  const markdown = `---\nname: ifind-finance-data\ndescription: >\n  ${part1}\n  ${part2}\n---\n\n# Usage\n`
  expect(extractFrontmatterDescription(markdown)).toBe(fullDescription)
  expect(resolveStoreDetailDescription(truncatedSummary, markdown)).toBe(fullDescription)
  expect(resolveStoreDetailDescription('Custom override', markdown)).toBe('Custom override')

  // Card action buttons must stay visible by default (never hidden behind opacity:0 hover).
  expect(storeStyles).not.toMatch(/\.tp-store-download[^}]*opacity\s*:\s*0/u)

  const api = actions(), skills = catalog().skills
  api.hubList = vi.fn(async () => ({ items: [
    { id: 'hub-ifind', name: 'ifind-finance-data', ownerHandle: 'admin', description: truncatedSummary, versionId: 'v1', version: '1.0.0' },
  ] }))
  api.hubDetail = vi.fn(async () => ({
    skill: { id: 'hub-ifind', name: 'ifind-finance-data', ownerHandle: 'admin', description: truncatedSummary, versionId: 'v1', version: '1.0.0' },
    fingerprint: 'sha256:1',
    content: markdown,
    files: [
      { path: 'SKILL.md', size: 13102, sha256: '1', contentType: 'text/markdown' },
      { path: 'scripts/query.py', size: 135, sha256: '2', contentType: 'text/x-python' },
    ],
  }))
  skills.items = [{
    ...skills.items[0]!,
    origin: 'tpcoworkhub',
    name: 'ifind-finance-data',
    hubSkillId: 'hub-ifind',
    version: 'v1',
    managed: true,
    installed: true,
  }]

  render(React.createElement('section', { className: 'tp-toolbox' },
    React.createElement(TpcoworkHub, { available: true, epoch: 1, skills, t, query: '', actions: api })))

  // List card exposes visible Details and Reinstall buttons.
  const detailBtn = await screen.findByRole('button', { name: 'Details: /ifind-finance-data' })
  expect(detailBtn.textContent).toBe('Details')
  const cardReinstallBtn = screen.getByRole('button', { name: 'Reinstall: /ifind-finance-data' })
  expect(cardReinstallBtn.textContent).toContain('Reinstall')

  // Detail page shows full untruncated description, formatted file sizes, and subdued Reinstall button.
  fireEvent.click(detailBtn)
  await screen.findByText('12.8 KB')
  expect(screen.getByText('135 B')).toBeTruthy()
  expect(screen.queryByText(/\(13102\)|\(135\)/)).toBeNull()
  expect(screen.getByText(fullDescription)).toBeTruthy()

  const detailAction = screen.getByRole('button', { name: 'Reinstall' })
  expect(detailAction.className).toContain('tp-store-reinstall')
  expect(detailAction.className).not.toContain('tp-toolbox-primary')
  expect(screen.queryByRole('button', { name: 'Update skill' })).toBeNull()

  // Clicking Reinstall opens a Reinstall confirmation dialog rather than Update skill.
  fireEvent.click(detailAction)
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain('already up to date')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Reinstall' }))
  await waitFor(() => expect(api.hubInstall).toHaveBeenCalledWith(expect.objectContaining({
    conflict: 'replace-owned',
    source: { kind: 'tpcoworkhub', skillId: 'hub-ifind', versionId: 'v1' },
  }), expect.anything()))
})

it('syncs desktop account state immediately when Skill Store list, detail, install, or account reports session expiry', async () => {
  const desktopState = vi.fn(async () => ({ status: 'expired', phase: 'idle' }))
  const prevDesktop = (globalThis as { dshDesktop?: unknown }).dshDesktop
  ;(globalThis as { dshDesktop?: unknown }).dshDesktop = { tpcoworkHub: { state: desktopState } }
  try {
    // 1. hubList rejects with session-expired.
    const listApi = actions()
    listApi.hubAccount = vi.fn().mockResolvedValueOnce({ configured: true, writable: true, state: 'signed_in' }).mockResolvedValue({ configured: false, writable: true, state: 'expired' })
    listApi.hubList = vi.fn(async () => { throw { code: 'tpcoworkhub/session-expired', message: 'expired' } })
    const first = render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: listApi }))
    await waitFor(() => expect(desktopState).toHaveBeenCalledTimes(1))
    first.unmount()

    // 2. hubAccount reports state === 'expired'.
    desktopState.mockClear()
    const acctApi = actions()
    acctApi.hubAccount = vi.fn(async () => ({ configured: false, writable: true, state: 'expired' }))
    const second = render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: acctApi }))
    await waitFor(() => expect(desktopState).toHaveBeenCalledTimes(1))
    second.unmount()

    // 3. hubDetail rejects with session-expired.
    desktopState.mockClear()
    const detailApi = actions()
    detailApi.hubDetail = vi.fn(async () => { throw { code: 'tpcoworkhub/session-expired', message: 'expired' } })
    const third = render(React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: detailApi }))
    fireEvent.click(await screen.findByRole('button', { name: /^Details:/ }))
    await waitFor(() => expect(desktopState).toHaveBeenCalledTimes(1))
    third.unmount()

    // 4. hubInstall fails with skills/tpcoworkhub-session-expired.
    desktopState.mockClear()
    const installApi = actions()
    installApi.hubInstall = vi.fn(async () => ({ operationId: 'exp', state: 'failed', error: { code: 'skills/tpcoworkhub-session-expired', message: 'expired' } }))
    const fourth = render(React.createElement('section', { className: 'tp-toolbox' },
      React.createElement(TpcoworkHub, { available: true, epoch: 1, skills: catalog().skills, t, query: '', actions: installApi })))
    fireEvent.click(await screen.findByRole('button', { name: 'Download to My skills: /Research skill' }))
    await waitFor(() => expect(desktopState).toHaveBeenCalledTimes(1))
    fourth.unmount()
  } finally {
    if (prevDesktop === undefined) delete (globalThis as { dshDesktop?: unknown }).dshDesktop
    else (globalThis as { dshDesktop?: unknown }).dshDesktop = prevDesktop
  }
})
