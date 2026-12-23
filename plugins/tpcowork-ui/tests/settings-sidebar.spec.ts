import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import * as ReactDOM from 'react-dom'
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { createSettingsSidebarChrome } from '../src/settings-sidebar.js'

afterEach(() => cleanup())

it('orders mail-phone under basic settings between browser and shortcuts and ships its monochrome icon', () => {
  const SettingsSidebarChrome = createSettingsSidebarChrome(
    React,
    ReactDOM,
    { Tooltip: ({ children }: { children: React.ReactNode }) => children },
    () => null,
    { nav: 'mock-nav', navList: 'mock-list', navCell: 'mock-cell', close: 'mock-close' },
  )

  const sections = [
    { id: 'general', label: '通用设置', order: 0 },
    { id: 'appearance', label: '外观', order: 1 },
    { id: 'models', label: '模型', order: 2 },
    { id: '@tpcowork/dsh-browser', label: '浏览器控制', order: 10 },
    { id: 'mail-phone', label: '邮箱电话', order: 24 },
    { id: 'shortcuts', label: '键盘快捷键', order: 50 },
    { id: 'usage', label: '用量统计', order: 60 },
  ]

  const view = render(
    React.createElement('div', { role: 'dialog' },
      React.createElement('nav', { className: 'mock-nav' },
        React.createElement('div', { className: 'mock-list' },
          sections.map(section =>
            React.createElement('button', { key: section.id, type: 'button', className: 'mock-cell' }, section.label),
          ),
        ),
      ),
      React.createElement(SettingsSidebarChrome, {
        sections: () => sections,
        t: (key: string) => key,
      }),
    ),
  )

  const orderOf = (label: string) => Number(view.getByRole('button', { name: label }).style.order)
  expect(orderOf('通用设置')).toBeLessThan(orderOf('外观'))
  expect(orderOf('外观')).toBeLessThan(orderOf('模型'))
  expect(orderOf('模型')).toBeLessThan(orderOf('浏览器控制'))
  expect(orderOf('浏览器控制')).toBeLessThan(orderOf('邮箱电话'))
  expect(orderOf('邮箱电话')).toBeLessThan(orderOf('键盘快捷键'))
  expect(orderOf('键盘快捷键')).toBeLessThan(orderOf('用量统计'))

  const selectors = JSON.parse(readFileSync(resolve(import.meta.dirname, '../src/settings-icon-selectors.json'), 'utf8'))
  expect(selectors['mail-phone']).toBe('[data-tpcowork-nav-icon="mail-phone"]')

  const svg = readFileSync(resolve(import.meta.dirname, '../assets/settings-icons/mail-phone.svg'), 'utf8')
  expect(svg).toContain('viewBox="0 0 24 24"')
  expect(svg).toContain('stroke-width="2"')

  const builtClient = readFileSync(resolve(import.meta.dirname, '../client.js'), 'utf8')
  expect(builtClient).toContain(JSON.stringify('[data-tpcowork-nav-icon="mail-phone"]').slice(1, -1))
})
