// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import {
  ArchivesPage,
  DEFAULT_WORKSPACE_TITLE,
  LEGACY_DEFAULT_WORKSPACE_TITLE,
  formatWorkspaceTitle,
  type ArchivesPageProps,
} from '../src/client.tsx'
import { en, zh } from '../src/locales.ts'

afterEach(cleanup)
const source = <T,>(value: T) => ({ getSnapshot: () => value, subscribe: () => () => {} })
const t: ArchivesPageProps['t'] = (key, params) => String(zh[key]).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''))
const tEn: ArchivesPageProps['t'] = (key, params) => String(en[key]).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''))

it('opens a workspace archive as a list and keeps row restore and confirmed deletion', async () => {
  const api: ArchivesPageProps['api'] = {
    workspaces: source({ items: [], archivedSessionIds: ['a', 'b'] }),
    sessions: source({ byId: { a: { displayTitle: 'Research report', updatedAt: 200 }, b: { displayTitle: 'Weekly summary', updatedAt: 100 } } }),
    list: vi.fn().mockResolvedValue([{ sessionId: 'a', createdAt: 10 }, { sessionId: 'b', createdAt: 20 }]),
    remove: vi.fn().mockResolvedValue({ succeeded: 1, failed: 0, skipped: 0 }),
    unarchive: vi.fn().mockResolvedValue(undefined), rescan: vi.fn().mockResolvedValue(undefined),
  }
  const form = { ...source({ value: { autoArchive: false, autoArchiveDays: 7 }, status: 'ready', writable: true }), set: vi.fn().mockResolvedValue(true) } as unknown as ArchivesPageProps['form']
  const view = render(<ArchivesPage api={api} form={form} t={t} />)
  const toggle = await view.findByRole('button', { name: '未归类', exact: true })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  const list = view.getByRole('list', { name: '未归类' })
  expect(list.id).toBe(toggle.getAttribute('aria-controls'))
  expect(view.getAllByRole('listitem')).toHaveLength(2)
  expect(list.querySelectorAll('time[datetime]')).toHaveLength(2)
  fireEvent.click(view.getAllByRole('button', { name: '取消归档', exact: true })[0]!)
  expect(api.unarchive).toHaveBeenCalledWith('a')
  expect(api.remove).not.toHaveBeenCalled()
  const remove = view.getByRole('button', { name: '删除“Weekly summary”', exact: true })
  await waitFor(() => expect(remove.hasAttribute('disabled')).toBe(false))
  fireEvent.click(remove)
  expect(api.remove).not.toHaveBeenCalled()
  fireEvent.click(view.getByText('取消', { selector: 'button', exact: true }))
  expect(api.remove).not.toHaveBeenCalled()
  fireEvent.click(remove)
  fireEvent.click(view.getByRole('button', { name: '删除', exact: true }))
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith(['b']))
})

it('maps default and legacy default workspace titles in archive groups and project filter in zh and en', async () => {
  expect(formatWorkspaceTitle(DEFAULT_WORKSPACE_TITLE, t)).toBe('默认工作区')
  expect(formatWorkspaceTitle(LEGACY_DEFAULT_WORKSPACE_TITLE, t)).toBe('旧默认工作区')
  expect(formatWorkspaceTitle('产品文档', t)).toBe('产品文档')
  expect(formatWorkspaceTitle(null, t)).toBe('未归类')

  expect(formatWorkspaceTitle(DEFAULT_WORKSPACE_TITLE, tEn)).toBe('Default workspace')
  expect(formatWorkspaceTitle(LEGACY_DEFAULT_WORKSPACE_TITLE, tEn)).toBe('Previous default workspace')
  expect(formatWorkspaceTitle('Product Docs', tEn)).toBe('Product Docs')
  expect(formatWorkspaceTitle(null, tEn)).toBe('Unclassified')

  const api: ArchivesPageProps['api'] = {
    workspaces: source({
      items: [
        { workspaceId: 'ws-new', title: DEFAULT_WORKSPACE_TITLE, sessionIds: ['s1'] },
        { workspaceId: 'ws-old', title: LEGACY_DEFAULT_WORKSPACE_TITLE, sessionIds: ['s2'] },
        { workspaceId: 'ws-custom', title: 'Custom Workspace', sessionIds: ['s3'] },
      ],
      archivedSessionIds: ['s1', 's2', 's3'],
    }),
    sessions: source({
      byId: {
        s1: { displayTitle: 'New task', updatedAt: 300 },
        s2: { displayTitle: 'Old task', updatedAt: 200 },
        s3: { displayTitle: 'Custom task', updatedAt: 100 },
      },
    }),
    list: vi.fn().mockResolvedValue([
      { sessionId: 's1', createdAt: 300 },
      { sessionId: 's2', createdAt: 200 },
      { sessionId: 's3', createdAt: 100 },
    ]),
    remove: vi.fn().mockResolvedValue({ succeeded: 0, failed: 0, skipped: 0 }),
    unarchive: vi.fn().mockResolvedValue(undefined),
    rescan: vi.fn().mockResolvedValue(undefined),
  }
  const form = { ...source({ value: { autoArchive: false, autoArchiveDays: 7 }, status: 'ready', writable: true }), set: vi.fn().mockResolvedValue(true) } as unknown as ArchivesPageProps['form']

  const zhView = render(<ArchivesPage api={api} form={form} t={t} />)
  expect(await zhView.findByRole('button', { name: '默认工作区', exact: true })).toBeDefined()
  expect(zhView.getByRole('button', { name: '旧默认工作区', exact: true })).toBeDefined()
  expect(zhView.getByRole('button', { name: 'Custom Workspace', exact: true })).toBeDefined()
  fireEvent.click(zhView.getByRole('button', { name: zh.projectLabel, exact: true }))
  expect(zhView.getByRole('menuitem', { name: '默认工作区' })).toBeDefined()
  expect(zhView.getByRole('menuitem', { name: '旧默认工作区' })).toBeDefined()
  expect(zhView.getByRole('menuitem', { name: 'Custom Workspace' })).toBeDefined()
  cleanup()

  const enView = render(<ArchivesPage api={api} form={form} t={tEn} />)
  expect(await enView.findByRole('button', { name: 'Default workspace', exact: true })).toBeDefined()
  expect(enView.getByRole('button', { name: 'Previous default workspace', exact: true })).toBeDefined()
  expect(enView.getByRole('button', { name: 'Custom Workspace', exact: true })).toBeDefined()
  fireEvent.click(enView.getByRole('button', { name: en.projectLabel, exact: true }))
  expect(enView.getByRole('menuitem', { name: 'Default workspace' })).toBeDefined()
  expect(enView.getByRole('menuitem', { name: 'Previous default workspace' })).toBeDefined()
})
