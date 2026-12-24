import { registerHooks } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold } from '../../../deepseek-harness/apps/web/tests/scaffold.ts'
import { connectFreshWorkspaceZh } from '../../../deepseek-harness/apps/web/tests/support.ts'
import { artifactPeers } from '../../plugins/tpcowork-toolbox/tests/artifact-peers.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const harnessDir = process.env.TPCOWORK_HARNESS_DIR || join(root, '../deepseek-harness')
const screenshotDir = process.env.TPCOWORK_EMAIL_DIGEST_SCREENSHOT_DIR || ''

it('replaces Daily News with Email Digest Assistant, guides unconfigured/disabled states via centered popover, and auto-attaches Office Email chip on return', async () => {
  const requireUrls = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
    },
  })
  onTestFinished(() => requireUrls.deregister())
  const peers = await artifactPeers()
  onTestFinished(() => peers.deregister())

  const personalSandbox = await mkdtemp(join(tmpdir(), 'tp-email-digest-suggestion-'))
  onTestFinished(() => rm(personalSandbox, { recursive: true, force: true }))
  await writeFile(join(personalSandbox, 'package.json'), JSON.stringify({
    name: 'email-digest-suggestion-fixture',
    version: '1.0.0',
    dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  await writeFile(join(personalSandbox, 'cordis.patch.yml'), JSON.stringify([
    { id: 'tpcowork-toolbox', config: { skills: { userRoot: join(personalSandbox, 'skills') } } },
  ]))

  const scaffold = await launchWebScaffold({
    extraOverlayPath: [join(harnessDir, 'apps/web/tests/pin-browse-picker.overlay.yml')],
    profile: {
      hmr: false,
      packages: [
        { dir: join(root, 'plugins/tpcowork-ui'), enabled: true },
        { dir: join(root, 'plugins/tpcowork-experts'), enabled: true },
        { dir: join(root, 'plugins/tpcowork-toolbox'), enabled: true },
        { dir: personalSandbox, enabled: true },
      ],
    },
  })
  onTestFinished(() => scaffold.close())

  await expect.poll(() => {
    if (!scaffold.ctx.get('toolboxEmail')) return null
    return scaffold.ctx.get('toolboxInitialization')?.describe().state ?? null
  }, { timeout: 30000 }).toBe('ready')

  const browser = await chromium.launch({
    executablePath: process.env.TPCOWORK_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  })
  onTestFinished(() => browser.close())

  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' })
  await page.addInitScript(() => {
    localStorage.setItem('tpcowork.first-run-guide.v1', 'done')
    window.dshDesktop = {
      tpcoworkHub: {
        state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'emp-1001', username: 'zhangsan', name: '张三' } }),
        subscribe: () => () => {},
      },
    }
  })
  page.setDefaultTimeout(25000)
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.stack || err.message))

  if (screenshotDir) await mkdir(screenshotDir, { recursive: true })
  await page.goto(scaffold.authenticatedUrl)
  await connectFreshWorkspaceZh(page, scaffold.workspaceCwd)

  // 1. First batch renders 清理磁盘空间 / 邮件速览助手 / 制作演示文稿
  const suggestionsSection = page.getByTestId('task-suggestions')
  await suggestionsSection.waitFor()
  await page.evaluate(() => Promise.all(document.getAnimations({ subtree: true }).map(animation => animation.finished)))
  const cardIds = await page.locator('[data-suggested-task]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-suggested-task')))
  expect(cardIds).toEqual(['disk', 'email-digest', 'presentation'])

  const emailCard = page.locator('[data-suggested-task="email-digest"]')
  expect(await emailCard.locator('strong').textContent()).toBe('邮件速览助手')
  expect(await emailCard.locator('.tp-suggestion-copy > span').textContent()).toBe('一键梳理近期邮件与待办')
  await page.mouse.move(0, 0)
  await page.waitForTimeout(200)
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'verify-mail-card-light.png') })

  // 2. Unconfigured email -> writes plain prompt & opens centered anchored popover below the card
  await emailCard.click()
  const popover = page.getByTestId('suggestion-popover')
  await popover.waitFor()
  expect(await popover.getAttribute('data-popover-kind')).toBe('needs-email-config')
  expect(await popover.textContent()).toContain('需先配置办公邮箱，才能一键梳理近期邮件')
  expect(await page.getByTestId('suggestion-popover-action').textContent()).toBe('去配置邮箱')

  const composerText = await page.locator('[data-composer-input]').first().textContent()
  expect(composerText).toContain('办公邮箱')
  expect(composerText).toContain('近期的新邮件')
  expect(await page.locator('[data-composer-chip="toolbox-capabilities"]').count()).toBe(0)

  await page.waitForTimeout(250)
  const cardBox = await emailCard.boundingBox()
  const popoverBox = await popover.boundingBox()
  expect(cardBox).not.toBeNull()
  expect(popoverBox).not.toBeNull()
  expect(popoverBox.y).toBeGreaterThanOrEqual(cardBox.y + cardBox.height + 4)
  expect(Math.abs((popoverBox.x + popoverBox.width / 2) - (cardBox.x + cardBox.width / 2))).toBeLessThan(6)
  expect(popoverBox.x).toBeGreaterThanOrEqual(8)
  expect(popoverBox.x + popoverBox.width).toBeLessThanOrEqual(1440 - 8)
  expect(popoverBox.y + popoverBox.height).toBeLessThanOrEqual(960 - 8)
  await page.mouse.move(0, 0)
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'verify-mail-popover-light.png') })

  // 3. Dark mode visual check while popover is anchored
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForTimeout(350)
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'verify-mail-popover-dark.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.waitForTimeout(300)

  // Outside click dismisses popover silently while keeping the plain prompt
  await page.locator('.tpcowork-greeting').first().click()
  await popover.waitFor({ state: 'hidden' })
  expect(await page.locator('[data-composer-input]').first().textContent()).toContain('近期的新邮件')

  // 4. Click card again -> click 「去配置邮箱」 -> Settings → 邮箱电话 -> save -> 「返回并继续」
  await emailCard.click()
  await popover.waitFor()
  await page.getByTestId('suggestion-popover-action').click()
  await popover.waitFor({ state: 'hidden' })

  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true })
  await settingsDialog.waitFor()
  await page.getByTestId('mail-phone-settings-page').waitFor()
  expect(await page.getByTestId('mail-settings-card').getAttribute('data-highlighted')).toBe('true')

  await page.getByTestId('email-address').fill('zhangsan@cntaiping.com')
  await page.getByTestId('email-password').fill('CorpMailPass#2026')
  await page.getByTestId('email-save-btn').click()

  const returnBtn = page.getByTestId('email-return-continue-btn')
  await returnBtn.waitFor()
  expect(await returnBtn.textContent()).toBe('返回并继续')
  await page.mouse.move(0, 0)
  await page.waitForTimeout(250)
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'verify-mail-settings-return.png') })

  // 5. Click 「返回并继续」 -> Settings closes -> chip auto-attaches -> 2s ready toast appears & auto-dismisses
  await returnBtn.click()
  await settingsDialog.waitFor({ state: 'hidden' })

  const readyPopover = page.getByTestId('suggestion-popover')
  await readyPopover.waitFor()
  expect(await readyPopover.getAttribute('data-popover-kind')).toBe('ready')
  expect(await readyPopover.textContent()).toContain('办公邮箱已就绪，可直接发送')

  const chip = page.locator('[data-composer-chip="toolbox-capabilities"]').first()
  await chip.waitFor()
  expect(await chip.textContent()).toContain('办公邮箱')
  await page.mouse.move(0, 0)
  await page.waitForTimeout(150)
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'verify-mail-ready-chip.png') })

  await readyPopover.waitFor({ state: 'hidden', timeout: 5000 })

  // 6. State 1 (already ready): clicking card attaches chip with NO popover
  await page.locator('[data-suggested-task="disk"]').click()
  await expect.poll(async () => page.locator('[data-composer-chip="toolbox-capabilities"]').count()).toBe(0)
  await emailCard.click()
  await chip.waitFor()
  expect(await chip.textContent()).toContain('办公邮箱')
  await page.waitForTimeout(300)
  expect(await page.getByTestId('suggestion-popover').count()).toBe(0)

  // 7. State 3 (disabled email skill): inline enable -> upgrades to chip + ready toast
  const skillsService = scaffold.ctx.get('toolboxSkills')
  const inv = await skillsService.inventory({})
  const emailSkill = inv.items.find(item => item.name === 'email')
  expect(emailSkill).toBeTruthy()
  await skillsService.setEnabled({ id: emailSkill.id, enabled: false, expectedRevision: inv.revision })

  await page.locator('[data-suggested-task="disk"]').click()
  await expect.poll(async () => page.locator('[data-composer-chip="toolbox-capabilities"]').count()).toBe(0)
  await emailCard.click()
  await popover.waitFor()
  expect(await popover.getAttribute('data-popover-kind')).toBe('skill-disabled')
  expect(await popover.textContent()).toContain('「办公邮箱」技能已停用')
  expect(await page.getByTestId('suggestion-popover-action').textContent()).toBe('启用并继续')

  await page.getByTestId('suggestion-popover-action').click()
  await expect.poll(async () => page.getByTestId('suggestion-popover').getAttribute('data-popover-kind'), { timeout: 10000 }).toBe('ready')
  await chip.waitFor()
  expect(await chip.textContent()).toContain('办公邮箱')
  await readyPopover.waitFor({ state: 'hidden', timeout: 5000 })

  expect(pageErrors).toEqual([])
})
