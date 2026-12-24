/** Installed product interactions shared by the Windows smoke and browser regressions. */
import assert from 'node:assert/strict'

/** Observe before navigation; Electron's custom protocol does not publish resource performance entries. */
export function observeInstalledStartup(page) {
  const startup = page.waitForResponse(response => new URL(response.url()).pathname === '/api/session/list',
    { timeout: 60_000 }).then(async response => {
    assert.equal(response.status(), 200, 'Initial session list request must succeed')
    assert.equal(await response.finished(), null, 'Initial session list response must finish')
  })
  // A window can fail before the caller reaches the settings check; its evidence owner reports that failure.
  void startup.catch(() => {})
  return startup
}

/** Open settings after the initial session baseline and its onboarding effects have settled. */
export async function openInstalledSettings(page, startup) {
  assert.ok(startup, 'Observe the initial session list before opening the application')
  await startup
  // An already-dismissed guide returns immediately on upgrades. The session baseline can still
  // select a hidden onboarding step, which closes a settings panel opened before that first commit.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.getByRole('button', { name: /^(设置|Settings)$/u }).click()
  const settings = page.getByRole('dialog', { name: /^(设置|Settings)$/u })
  await settings.waitFor({ state: 'visible' })
  return settings
}

/** Dismiss first-run partner pass onboarding; saved profiles go straight to the workspace. */
export async function finishFirstRunGuide(page) {
  await page.waitForFunction(() => localStorage.getItem('tpcowork.first-run-guide.v2') !== null
    || document.querySelector('.tpcowork-guide[role="dialog"]') !== null
    || document.querySelector('.tpcowork-login-modal') !== null)
  if (await page.locator('.tpcowork-login-modal').isVisible()) return
  const guide = page.locator('.tpcowork-guide[role="dialog"]')
  if (!await guide.isVisible()) return
  await guide.getByRole('button', { name: /^(跳过|Skip|跳过设置|Skip setup)$/u }).click()
  const confirmation = page.getByRole('dialog', { name: /^(跳过设置？|Skip setup\?)$/u })
  if (await confirmation.isVisible().catch(() => false)) {
    await confirmation.getByRole('button', { name: /^(跳过设置|Skip setup)$/u }).click()
  }
  await guide.waitFor({ state: 'detached' })
  assert.equal(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2')), 'skipped', 'Setup dismissal must persist for the next launch')
}

const defaultClientModules = ['ui', 'browser', 'toolbox', 'automation', 'experts', 'memory', 'archives', 'usage']
  .map(name => `@tpcowork/dsh-${name}`)

/** Product modules include plugins that retain their original npm package identity. */
export function productClientModules(ids) {
  return ids.filter(id => id.startsWith('@tpcowork/') || id === 'dsh-pet')
}

/** Require the shipped Client modules and verify either the login barrier or an authenticated workspace. */
export async function checkInstalledProductUi(page, { capture = async () => {}, startup,
  clientModules = defaultClientModules } = {}) {
  const graph = await page.evaluate(() => window.__DSH_BOOT__?.entries?.map(entry => entry.id) ?? [])
  for (const id of clientModules) {
    assert.ok(graph.includes(id), `Installed Client graph omits ${id}`)
  }
  console.log('Installed product Client modules:', productClientModules(graph))
  assert.ok(startup, 'Observe the initial session list before checking the application')
  await startup
  const account = await page.evaluate(async () => {
    const bridge = window.dshDesktop?.tpcoworkHub
    if (!bridge?.state) return null
    return bridge.state()
  })
  assert.ok(account, 'Installed product must expose its native account state')
  assert.equal(account.phase, 'idle', 'Startup must settle before checking account access')
  if (account.status !== 'signed_in') {
    assert.ok(['signed_out', 'expired'].includes(account.status), 'Fresh account must be signed out, not unavailable or unconfigured')
    const login = page.getByRole('dialog', { name: /^(欢迎来到 TP Cowork|Welcome to TP Cowork)$/u })
    await login.waitFor({ state: 'visible' })
    assert.equal(await login.getByRole('button', { name: /^(扫码登录|Sign in with QR code)$/u }).isEnabled(), true, 'The login action must be available')
    assert.equal(await page.getByRole('button', { name: /^(设置|Settings)$/u }).count(), 0, 'Settings must be inaccessible before login')
    assert.equal(await page.locator('[data-tpcowork-model-trigger]:visible').count(), 0, 'Model controls must be inaccessible before login')
    assert.equal(await page.getByTestId('toolbox-navigation').isVisible(), false, 'Toolbox navigation must be inaccessible before login')
    assert.equal(await page.evaluate(() => Boolean(document.querySelector('#root')?.closest('[hidden][inert]'))), true,
      'The workbench must be hidden and inert before login')
    await page.keyboard.press('Escape')
    assert.equal(await login.isVisible(), true, 'Escape must not bypass required login')
    await capture('login-required')
    console.log('Installed product requires sign-in; anonymous workspace access is blocked')
    return { authenticated: false }
  }
  assert.equal(await page.locator('.tpcowork-login-modal').count(), 0, 'Successful login must release the workbench')
  const settings = await openInstalledSettings(page, startup)
  const developerMode = settings.getByRole('switch', { name: /^(开发者模式|Developer mode)$/u })
  await settings.getByRole('button', { name: /^(通用设置|General)$/u }).click()
  assert.equal(await developerMode.count(), 0, 'Settings must not offer a Developer mode switch')
  assert.equal(await settings.getByRole('button', { name: /^(Agent 预设|Agent presets)$/u }).count(), 0, 'Developer preset management must be hidden')
  for (const name of [/^(记忆|Memory)$/u, /^(归档管理|Archive management)$/u, /^(使用统计|Usage stats)$/u]) {
    await settings.getByRole('button', { name }).waitFor({ state: 'visible' })
  }
  await capture('settings-general')

  await settings.getByRole('button', { name: /^(记忆|Memory)$/u }).click()
  const memory = settings.getByRole('switch', { name: /^(工作区记忆|Workspace Memory)$/u })
  await memory.waitFor()
  await page.waitForFunction(() => document.querySelector('.tpm-page [role="switch"]')?.disabled === false)
  assert.equal(await memory.getAttribute('aria-checked'), 'true', 'Fresh profiles must enable workspace memory')
  await settings.getByText(/^(暂无已保存的工作区记忆|No saved workspace memories)$/u).waitFor()
  await capture('settings-memory')
  await memory.click()
  await page.waitForFunction(() => {
    const control = document.querySelector('.tpm-page [role="switch"]')
    return control?.disabled === false && control.getAttribute('aria-checked') === 'false'
  })
  await memory.click()
  await settings.getByText(/^(暂无已保存的工作区记忆|No saved workspace memories)$/u).waitFor()
  await page.waitForFunction(() => {
    const control = document.querySelector('.tpm-page [role="switch"]')
    return control?.disabled === false && control.getAttribute('aria-checked') === 'true'
  })

  await settings.getByRole('button', { name: /^(归档管理|Archive management)$/u }).click()
  const archives = settings.getByTestId('archive-management')
  await archives.getByText(/^(暂无已归档会话|No archived sessions)$/u).waitFor()
  assert.equal(await archives.getByRole('alert').count(), 0, 'Archive list must load without an error')
  await capture('settings-archives')

  await settings.getByRole('button', { name: /^(使用统计|Usage stats)$/u }).click()
  const usage = settings.locator('[data-tpcowork-usage]')
  await usage.getByRole('button', { name: /^(刷新|Refresh)$/u }).waitFor()
  await page.waitForFunction(() => {
    const values = [...document.querySelectorAll('.tpu-summary-value')]
    return values.length === 5 && values.every(value => value.textContent !== '--')
  })
  assert.equal(await usage.getByRole('alert').count(), 0, 'Usage requests must finish without an error')
  await capture('settings-usage')
  await settings.getByRole('button', { name: /^(返回工作区|Back to workspace)$/u }).click()
  await settings.waitFor({ state: 'hidden' })
  return { authenticated: true }
}
