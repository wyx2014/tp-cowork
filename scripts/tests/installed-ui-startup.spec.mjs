import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold } from '../../../deepseek-harness/apps/web/tests/scaffold.ts'
import { observeInstalledStartup, openInstalledSettings } from '../installed-ui-checks.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))

it('renders the signed-out login view full-screen immersive on Windows and Linux without caption menus', async () => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
  } })
  onTestFinished(() => hooks.deregister())
  const scaffold = await launchWebScaffold({ profile: { hmr: false,
    packages: [{ dir: join(root, 'plugins/tpcowork-ui'), enabled: true }] } })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch({ executablePath: process.env.TPCOWORK_TEST_CHROME
    ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'en-US' })
  await page.addInitScript(() => {
    window.dshDesktop = { tpcoworkHub: {
      state: async () => ({ status: 'signed_out', phase: 'idle' }),
      start: async () => ({ status: 'signed_out', phase: 'waiting' }),
      subscribe: () => () => {},
    } }
  })
  const modal = page.locator('.tpcowork-login-modal')
  const card = page.locator('.tpcowork-login-card')
  const drag = page.locator('.tpcowork-login-drag')
  const login = page.getByRole('button', { name: 'Sign in with QR code' })
  const modeToggle = page.getByTestId('login-mode-toggle')
  for (const [colorScheme, width, height] of [['light', 1280, 820], ['dark', 520, 600]]) {
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme })
    await page.goto(scaffold.authenticatedUrl)
    await login.waitFor()
    expect(await card.getByRole('radiogroup').count()).toBe(0)
    expect(await card.getByRole('button').count()).toBe(2)
    expect(await modeToggle.getAttribute('data-login-mode')).toBe('protocol')
    await modeToggle.hover()
    await page.getByRole('tooltip').filter({ hasText: 'Switch to password login' }).waitFor({ state: 'visible' })
    await modeToggle.click()
    expect(await modeToggle.getAttribute('data-login-mode')).toBe('loopback')
    await page.getByRole('button', { name: 'Sign in with password' }).waitFor()
    await page.mouse.move(0, 0)
    await modeToggle.hover()
    await page.getByRole('tooltip').filter({ hasText: 'Switch to QR code login' }).waitFor({ state: 'visible' })
    await modeToggle.click()
    expect(await modeToggle.getAttribute('data-login-mode')).toBe('protocol')
    await login.waitFor()
    await page.evaluate(() => {
      // Match the shared desktop preload's caption host and shadow DOM focus behavior.
      document.documentElement.setAttribute('data-windows-titlebar', '')
      document.documentElement.style.setProperty('--dsh-windows-titlebar-height', '40px')
      const host = document.createElement('div')
      host.setAttribute('data-windows-menu', '')
      const shadow = host.attachShadow({ mode: 'open' })
      const shadowStyle = document.createElement('style')
      shadowStyle.textContent = ':host { position:fixed; top:0; left:var(--dsh-windows-menu-start, 48px); height:40px; z-index:1100; display:flex; align-items:center; }'
      const button = document.createElement('button')
      button.textContent = 'Application'
      button.addEventListener('click', () => { host.dataset.testOpened = '' })
      shadow.append(shadowStyle, button)
      document.body.append(host)
    })
    const menu = page.getByRole('button', { name: 'Application', exact: true })
    await expect.poll(async () => (await modal.boundingBox())?.y).toBe(0)
    expect((await modal.boundingBox())?.height).toBe(height)
    const dragBox = await drag.boundingBox()
    expect(dragBox?.y).toBe(0)
    expect(dragBox?.height).toBe(40)
    expect(await drag.evaluate(el => getComputedStyle(el).getPropertyValue('-webkit-app-region'))).toBe('drag')
    const rect = await card.boundingBox()
    expect(rect.y).toBeGreaterThanOrEqual(40)
    expect(rect.y + rect.height / 2).toBeCloseTo(height / 2, 0)
    expect(await menu.isVisible()).toBe(false)
    expect(await page.evaluate(() => ({
      immersive: document.documentElement.getAttribute('data-windows-titlebar-immersive'),
      bg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-bg'),
      fg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg'),
    }))).toEqual({
      immersive: '',
      bg: 'rgba(0, 0, 0, 0)',
      fg: colorScheme === 'dark' ? '#e6eefc' : '#1c2028',
    })
    // Confirm top-right 138x40 native window controls region never collides with card or controls in either auth mode.
    const assertTopRightClear = async () => {
      const cardRect = await card.boundingBox()
      const toggleRect = await modeToggle.boundingBox()
      const controlsOverlap = (box) => box.x + box.width > width - 138 && box.y < 40
      expect(controlsOverlap(cardRect)).toBe(false)
      expect(controlsOverlap(toggleRect)).toBe(false)
    }
    await assertTopRightClear()
    await modeToggle.click()
    await page.getByRole('button', { name: 'Sign in with password' }).waitFor()
    await assertTopRightClear()
    await modeToggle.click()
    await login.waitFor()

    // Tab stays inside LoginGate and never focuses the hidden caption menu.
    await login.focus()
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => {
      const host = document.querySelector('[data-windows-menu]')
      return Boolean(host && (document.activeElement === host || host.shadowRoot?.activeElement))
    })).toBe(false)
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.tpcowork-login-modal')))).toBe(true)
    expect(await page.locator('#root[hidden][inert]').count()).toBe(1)

    await page.evaluate(() => document.documentElement.setAttribute('data-fullscreen', ''))
    await expect.poll(async () => (await modal.boundingBox())?.y).toBe(0)
    expect((await modal.boundingBox())?.height).toBe(height)
    expect(await menu.isVisible()).toBe(false)
    await page.evaluate(() => document.documentElement.removeAttribute('data-fullscreen'))
    await expect.poll(async () => (await modal.boundingBox())?.y).toBe(0)
    expect(await menu.isVisible()).toBe(false)

    await login.click()
    await expect.poll(async () => modal.locator('.tpcowork-login-primary').isDisabled()).toBe(true)
  }
})

it('waits for a delayed startup baseline before opening settings on an existing profile', async () => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
  } })
  onTestFinished(() => hooks.deregister())
  const scaffold = await launchWebScaffold({ profile: { hmr: true,
    packages: [{ dir: join(root, 'plugins/tpcowork-ui'), enabled: true }] } })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch({ executablePath: process.env.TPCOWORK_TEST_CHROME
    ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'en-US' })
  page.setDefaultTimeout(10000)
  await page.addInitScript(() => {
    localStorage.setItem('tpcowork.first-run-guide.v2', 'skipped')
    globalThis.dshDesktop = { tpcoworkHub: {
      state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'startup-fixture', username: 'fixture' } }),
      subscribe: () => () => {},
    } }
    const entries = performance.getEntriesByType.bind(performance)
    performance.getEntriesByType = type => type === 'resource' ? [] : entries(type)
  })
  const intercepted = Promise.withResolvers()
  const release = Promise.withResolvers()
  onTestFinished(() => release.resolve())
  await page.route('**/api/session/list', async route => {
    const response = await route.fetch()
    intercepted.resolve()
    await release.promise
    await route.fulfill({ response })
  })
  const startup = observeInstalledStartup(page)
  await page.goto(scaffold.authenticatedUrl)
  await page.locator('body[data-tpcowork-ui]').waitFor()
  await intercepted.promise
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  let settingsClicks = 0
  await page.exposeFunction('recordSettingsClick', () => { settingsClicks++ })
  await page.getByRole('button', { name: 'Settings', exact: true })
    .evaluate(button => button.addEventListener('click', () => { void window.recordSettingsClick() }))
  const opening = openInstalledSettings(page, startup)
  // Hold the first list response while the rest of the interface is already interactive.
  await page.waitForTimeout(250)
  expect(settingsClicks).toBe(0)
  const baseline = page.waitForResponse('**/api/session/list')
  release.resolve()
  await baseline
  await opening
  await page.waitForTimeout(250)
  expect(await settings.isVisible()).toBe(true)
  expect(settingsClicks).toBe(1)
  await settings.getByRole('button', { name: 'General', exact: true }).waitFor()
  expect(await settings.getByRole('switch', { name: 'Developer mode', exact: true }).count()).toBe(0)
})
