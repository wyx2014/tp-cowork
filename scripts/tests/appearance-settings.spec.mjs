import { registerHooks } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold } from '../../../deepseek-harness/apps/web/tests/scaffold.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const artifacts = join(root, 'artifacts/appearance-settings')

it('moves appearance out of General and persists theme and independent font settings', async () => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
  } })
  onTestFinished(() => hooks.deregister())
  const scaffold = await launchWebScaffold({
    extraOverlayPath: [join(root, '../deepseek-harness/apps/web/tests/pin-browse-picker.overlay.yml')],
    profile: { hmr: false, packages: [{ dir: join(root, 'plugins/tpcowork-ui'), enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch({ executablePath: process.env.TPCOWORK_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
  // Existing profiles have finished the first-run guide; first-run-guide.spec.mjs covers it.
  await page.addInitScript(() => {
    localStorage.setItem('tpcowork.first-run-guide.v2', 'done')
    const readZoom = () => {
      const saved = Number(localStorage.getItem('__tpcowork_test_zoom_level'))
      return Number.isFinite(saved) ? saved : 0
    }
    const writeZoom = level => localStorage.setItem('__tpcowork_test_zoom_level', String(level))
    window.dshDesktop = {
      tpcoworkHub: {
        state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'appearance-fixture', username: 'fixture' } }),
        subscribe: () => () => {},
      },
      browserAutomation: {
        version: 1,
        subscribe: () => () => {},
        request: async (op, payload) => {
          if (op !== 'windowZoom') throw new Error(`unexpected ${op}`)
          let level = readZoom()
          if (payload?.action === 'reset') level = 0
          else if (payload?.action === 'in') level = Math.min(5, level + 1)
          else if (payload?.action === 'out') level = Math.max(-3, level - 1)
          else if (payload?.action === 'set') level = Math.max(-3, Math.min(5, Math.round(Number(payload.level))))
          writeZoom(level)
          return { level, min: -3, max: 5 }
        },
      },
    }
  })
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(scaffold.authenticatedUrl)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  const open = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await dialog.getByRole('button', { name: '外观', exact: true }).click()
    await dialog.getByRole('button', { name: '界面主题', exact: true }).waitFor()
  }
  const homeFooter = await page.locator('.tpcowork-settings-launcher').evaluate(node => {
    const avatar = node.querySelector('.tpcowork-profile-avatar').getBoundingClientRect()
    const gear = node.querySelector('.tpcowork-settings-button').getBoundingClientRect()
    return { avatarX: avatar.x, avatarY: avatar.y, gearX: gear.x, gearY: gear.y }
  })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  expect(await dialog.getByRole('button', { name: '浅色', exact: true }).count()).toBe(0)
  expect(await dialog.getByRole('spinbutton').count()).toBe(0)
  await dialog.getByRole('button', { name: '外观', exact: true }).click()
  await dialog.getByRole('button', { name: '界面主题', exact: true }).click()
  for (const label of ['浅色', '深色', '跟随系统']) expect(await page.getByRole('menuitem', { name: label, exact: true }).locator('svg').count()).toBeGreaterThan(0)
  await mkdir(artifacts, { recursive: true })
  await page.screenshot({ path: join(artifacts, 'theme-options.png'), fullPage: true })
  await page.getByRole('menuitem', { name: '深色', exact: true }).click()
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  const code = dialog.getByRole('spinbutton', { name: '代码字号', exact: true })
  await code.fill('14')
  await code.press('Enter')
  await page.waitForFunction(() => document.body.style.getPropertyValue('--dsh-code-font-size') === '14px')
  const terminal = dialog.getByRole('spinbutton', { name: '终端字号', exact: true })
  await terminal.fill('15')
  await terminal.press('Enter')
  await page.waitForFunction(() => document.body.style.getPropertyValue('--dsh-terminal-font-size') === '15px')
  // 界面字号 is removed; Appearance shares whole-window 界面缩放 with the account menu and onboarding.
  expect(await dialog.getByRole('spinbutton', { name: '界面字号' }).count()).toBe(0)
  const zoomBtn = dialog.getByTestId('appearance-zoom-selector')
  expect(await zoomBtn.innerText()).toBe('标准 · 100%')
  await zoomBtn.click()
  await page.getByRole('menuitem', { name: '小 · 91%', exact: true }).click()
  await expect.poll(() => page.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--tpcowork-zoom')))).toBeCloseTo(1.1 ** -1)
  expect(await zoomBtn.innerText()).toBe('小 · 91%')
  await zoomBtn.click()
  await page.getByRole('menuitem', { name: '标准 · 100%', exact: true }).click()
  await expect.poll(() => page.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--tpcowork-zoom')))).toBeCloseTo(1)
  expect(await page.evaluate(() => document.body.style.getPropertyValue('--dsh-code-font-size'))).toBe('14px')
  await dialog.getByRole('button', { name: '界面主题', exact: true }).click()
  await page.getByRole('menuitem', { name: '浅色', exact: true }).click()
  await page.waitForFunction(() => !document.body.hasAttribute('data-ds-dark-theme'))
  await mkdir(artifacts, { recursive: true })
  const footer = dialog.locator('.tpcowork-settings-footer')
  expect(await footer.getByRole('button', { name: '设置', exact: true }).isVisible()).toBe(true)
  expect(await footer.innerText()).toContain('fixture')
  const settingsFooter = await footer.evaluate(node => {
    const avatar = node.querySelector('.tpcowork-profile-avatar').getBoundingClientRect()
    const gear = node.querySelector('.tpcowork-settings-button').getBoundingClientRect()
    return { avatarX: avatar.x, avatarY: avatar.y, gearX: gear.x, gearY: gear.y }
  })
  expect(settingsFooter).toEqual(homeFooter)

  expect(await dialog.getByRole('heading', { name: '基础设置', exact: true }).isVisible()).toBe(true)
  const back = dialog.getByRole('button', { name: '返回工作区', exact: true })
  await back.hover()
  await page.getByRole('tooltip', { name: '返回工作区', exact: true }).waitFor()
  await page.screenshot({ path: join(artifacts, 'settings-sidebar.png'), fullPage: true })
  await page.mouse.move(900, 500)
  const appearanceNavigation = dialog.getByRole('button', { name: '外观', exact: true })
  await appearanceNavigation.hover()
  const navigationHint = page.getByRole('tooltip', { name: '外观', exact: true })
  await navigationHint.waitFor()
  const hintBox = await navigationHint.boundingBox()
  const navigationBox = await appearanceNavigation.boundingBox()
  expect(hintBox.x).toBeGreaterThanOrEqual(navigationBox.x + navigationBox.width)
  await page.mouse.move(900, 500)
  await navigationHint.waitFor({ state: 'hidden' })

  await page.screenshot({ path: join(artifacts, 'light.png'), fullPage: true })
  await page.reload()
  await open()
  expect(await dialog.getByRole('spinbutton', { name: '代码字号', exact: true }).inputValue()).toBe('14')
  expect(await dialog.getByRole('spinbutton', { name: '终端字号', exact: true }).inputValue()).toBe('15')
  expect(await dialog.getByRole('button', { name: '界面主题', exact: true }).innerText()).toBe('浅色')
  const icon = dialog.getByRole('button', { name: '外观', exact: true }).locator('svg')
  expect(await icon.getAttribute('data-tpcowork-nav-icon')).toBe('appearance')
  await footer.getByRole('button', { name: '设置', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await open()
  await page.setViewportSize({ width: 600, height: 900 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
  await page.screenshot({ path: join(artifacts, 'narrow.png'), fullPage: true })
  expect(errors).toEqual([])
})
