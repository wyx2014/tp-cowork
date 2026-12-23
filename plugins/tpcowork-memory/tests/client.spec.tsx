// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import {
  DEFAULT_WORKSPACE_TITLE,
  LEGACY_DEFAULT_WORKSPACE_TITLE,
  MemoryPage,
  formatWorkspaceLabel,
  type MemoryPageProps,
} from '../src/client.tsx'
import { en, zh, type MemoryKey } from '../src/locales.ts'

afterEach(cleanup)

const makeT = (dict: typeof en): MemoryPageProps['t'] =>
  (key: MemoryKey, params?: Record<string, unknown>) =>
    dict[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''))

const readyForm = () => {
  const snapshot = { value: { enabled: true }, status: 'ready', writable: true }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: vi.fn().mockResolvedValue(true),
  } as unknown as MemoryPageProps['form']
}

describe('memory workspace display title mapping', () => {
  it('maps default and legacy default workspace labels in zh and en while keeping custom names', () => {
    const tZh = makeT(zh)
    const tEn = makeT(en)

    expect(formatWorkspaceLabel(DEFAULT_WORKSPACE_TITLE, tZh)).toBe('默认工作区')
    expect(formatWorkspaceLabel(LEGACY_DEFAULT_WORKSPACE_TITLE, tZh)).toBe('旧默认工作区')
    expect(formatWorkspaceLabel('项目 Alpha', tZh)).toBe('项目 Alpha')

    expect(formatWorkspaceLabel(DEFAULT_WORKSPACE_TITLE, tEn)).toBe('Default workspace')
    expect(formatWorkspaceLabel(LEGACY_DEFAULT_WORKSPACE_TITLE, tEn)).toBe('Previous default workspace')
    expect(formatWorkspaceLabel('My Project', tEn)).toBe('My Project')
  })

  it('renders localized default and legacy workspace titles in the MemoryPage workspace picker', async () => {
    const catalog = vi.fn().mockResolvedValue([
      {
        id: 'default-workspace-1111111111111111',
        label: DEFAULT_WORKSPACE_TITLE,
        updatedAt: 200,
        files: [{ name: 'MEMORY.md', path: '/a/MEMORY.md', kind: 'index', size: 10, updatedAt: 200 }],
      },
      {
        id: 'default-workspace-2222222222222222',
        label: LEGACY_DEFAULT_WORKSPACE_TITLE,
        updatedAt: 150,
        files: [{ name: 'MEMORY.md', path: '/b/MEMORY.md', kind: 'index', size: 10, updatedAt: 150 }],
      },
      {
        id: 'custom-3333333333333333',
        label: 'Custom Lab',
        updatedAt: 100,
        files: [{ name: 'MEMORY.md', path: '/c/MEMORY.md', kind: 'index', size: 10, updatedAt: 100 }],
      },
    ])

    const zhView = render(<MemoryPage t={makeT(zh)} form={readyForm()} catalog={catalog} />)
    const trigger = await zhView.findByRole('button', { name: '默认工作区' })
    fireEvent.click(trigger)
    expect(zhView.getByRole('menuitem', { name: '默认工作区' })).toBeDefined()
    expect(zhView.getByRole('menuitem', { name: '旧默认工作区' })).toBeDefined()
    expect(zhView.getByRole('menuitem', { name: 'Custom Lab' })).toBeDefined()
    cleanup()

    const enView = render(<MemoryPage t={makeT(en)} form={readyForm()} catalog={catalog} />)
    const enTrigger = await enView.findByRole('button', { name: 'Default workspace' })
    fireEvent.click(enTrigger)
    expect(enView.getByRole('menuitem', { name: 'Default workspace' })).toBeDefined()
    expect(enView.getByRole('menuitem', { name: 'Previous default workspace' })).toBeDefined()
    expect(enView.getByRole('menuitem', { name: 'Custom Lab' })).toBeDefined()
  })
})
