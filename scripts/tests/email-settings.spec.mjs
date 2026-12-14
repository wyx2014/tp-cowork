import { registerHooks } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold } from '../../../deepseek-harness/apps/web/tests/scaffold.ts'
import { artifactPeers } from '../../plugins/tpcowork-toolbox/tests/artifact-peers.mjs'
import {
  getEphemeralSelfSignedCert,
  startMockPop3Server,
  startMockSmtpServer,
} from '../../plugins/tpcowork-toolbox/tests/mock-mail-servers.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const screenshotDir = process.env.TPCOWORK_EMAIL_SCREENSHOT_DIR || join(root, 'artifacts/email-settings')

it('renders Settings Email config, Toolbox Email skill card, and Client hard-confirmation modal in real TP Cowork UI', async () => {
  const requireUrls = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
    },
  })
  onTestFinished(() => requireUrls.deregister())
  const peers = await artifactPeers()
  onTestFinished(() => peers.deregister())

  const cert = getEphemeralSelfSignedCert()
  const secretPass = 'CorpMailPass#2026'
  const pop3 = await startMockPop3Server({
    security: 'ssl',
    username: 'zhangsan@tparuyi.com',
    password: secretPass,
    cert,
    messages: [
      {
        uidl: 'uidl-demo-1',
        raw: [
          'From: wangwu@tparuyi.com',
          'To: zhangsan@tparuyi.com',
          `Subject: =?UTF-8?B?${Buffer.from('2026 Q1 研发进度复盘会议纪要', 'utf8').toString('base64')}?=`,
          'Date: Mon, 13 Apr 2026 09:30:00 +0800',
          'Message-ID: <demo-1@tparuyi.com>',
          'Content-Type: text/plain; charset="utf-8"',
          '',
          '各位同事好，请查阅本周进度汇总并确认下周里程碑安排。',
        ].join('\r\n'),
      },
      {
        uidl: 'uidl-demo-2',
        raw: [
          'From: hr@tparuyi.com',
          'To: zhangsan@tparuyi.com',
          `Subject: =?UTF-8?B?${Buffer.from('五一假期值班与放假通知', 'utf8').toString('base64')}?=`,
          'Date: Tue, 14 Apr 2026 10:00:00 +0800',
          'Message-ID: <demo-2@tparuyi.com>',
          'Content-Type: text/plain; charset="utf-8"',
          '',
          '请各部门提前安排好节前工作交接。',
        ].join('\r\n'),
      },
    ],
  })
  onTestFinished(() => pop3.close())

  const smtp = await startMockSmtpServer({
    security: 'ssl',
    username: 'zhangsan@tparuyi.com',
    password: secretPass,
    cert,
  })
  onTestFinished(() => smtp.close())

  const personalSandbox = await mkdtemp(join(tmpdir(), 'tp-email-ui-skills-'))
  onTestFinished(() => rm(personalSandbox, { recursive: true, force: true }))
  await writeFile(join(personalSandbox, 'package.json'), JSON.stringify({
    name: 'email-ui-skills-fixture',
    version: '1.0.0',
    dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  await writeFile(join(personalSandbox, 'cordis.patch.yml'), JSON.stringify([
    { id: 'tpcowork-toolbox', config: { skills: { userRoot: join(personalSandbox, 'skills') } } },
  ]))

  const scaffold = await launchWebScaffold({
    extraOverlayPath: [join(root, '../deepseek-harness/apps/web/tests/pin-browse-picker.overlay.yml')],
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

  await expect.poll(async () => {
    for (const runtime of scaffold.ctx.registry.values()) {
      for (const fiber of runtime.fibers) await fiber.await()
    }
    return Boolean(scaffold.ctx.get('toolboxEmail'))
  }, { timeout: 30000 }).toBe(true)

  const browser = await chromium.launch({
    executablePath: process.env.TPCOWORK_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  })
  onTestFinished(() => browser.close())

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, locale: 'zh-CN' })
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

  await mkdir(screenshotDir, { recursive: true })
  await page.goto(scaffold.authenticatedUrl)

  // 1. Settings → 基础设置 → 办公邮箱
  const settingsBtn = page.getByRole('button', { name: '设置', exact: true })
  await settingsBtn.waitFor()
  await settingsBtn.click()
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true })
  await settingsDialog.waitFor()

  const emailNavBtn = settingsDialog.getByRole('button', { name: '办公邮箱', exact: true })
  await emailNavBtn.waitFor()
  await emailNavBtn.click()

  // Verify mail icon is wired in settings sidebar and positioned under 基础设置
  await page.waitForFunction(() => Boolean(document.querySelector('svg[data-tpcowork-nav-icon="email"]')))
  const navCheck = await emailNavBtn.evaluate(btn => {
    const basicHeading = [...btn.parentElement.children].find(node => node.textContent === '基础设置')
    const svg = btn.querySelector('svg')
    return {
      icon: svg?.dataset.tpcoworkNavIcon,
      mask: svg ? getComputedStyle(svg).maskImage : '',
      rowOrder: Number(btn.style.order),
      headingOrder: Number(basicHeading?.style.order),
    }
  })
  expect(navCheck.icon).toBe('email')
  expect(navCheck.mask).not.toBe('none')
  expect(navCheck.rowOrder).toBeGreaterThan(navCheck.headingOrder)

  // Fill form against live Mock POP3 + SMTP (SSL + self-signed cert)
  await page.getByTestId('email-address').fill('zhangsan@tparuyi.com')
  await page.getByTestId('email-password').fill(secretPass)
  await page.getByTestId('email-pop3-host').fill('127.0.0.1')
  await page.getByTestId('email-pop3-port').fill(String(pop3.port))
  await page.getByTestId('email-smtp-host').fill('127.0.0.1')
  await page.getByTestId('email-smtp-port').fill(String(smtp.port))
  await settingsDialog.getByRole('switch', { name: '允许内网自签名证书' }).click()

  // Test connection -> verify green POP3 & SMTP feedback
  await page.getByTestId('email-test-btn').click()
  const testResult = page.getByTestId('email-test-result')
  await testResult.waitFor()
  expect(await testResult.textContent()).toContain('连接成功（收件箱共 2 封邮件）')
  expect(await testResult.textContent()).toContain('连接与认证成功')

  // Save configuration -> verify password cleared and pill displays 已加密保存
  await page.getByTestId('email-save-btn').click()
  await expect.poll(async () => page.getByTestId('email-status-pill').textContent(), { timeout: 10000 }).toContain('已加密保存')
  expect(await page.getByTestId('email-password').inputValue()).toBe('')
  // Reset scroll to top so Settings title, form, test results, and bottom action bar are all visible cleanly
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="email-settings"]')?.parentElement
    if (scroller) scroller.scrollTop = 0
  })
  await page.waitForTimeout(200)

  // Screenshot 1: Settings → 办公邮箱 (with nav mail icon, test success, and encrypted saved state)
  await page.screenshot({ path: join(screenshotDir, '01-email-settings.png') })

  // Close Settings
  await page.keyboard.press('Escape')
  await settingsDialog.waitFor({ state: 'hidden' })

  // 2. Toolbox → 技能 → Built-in 「办公邮箱」 skill card (paired alongside 「办公电话」)
  const toolboxNav = page.locator('[data-testid="toolbox-navigation"]').locator('xpath=ancestor::button[1]')
  await toolboxNav.click()
  const skillsTab = page.getByTestId('toolbox-tab-skills')
  await skillsTab.waitFor()
  await skillsTab.click()

  // Search for 办公 so both 「办公电话」 and 「办公邮箱」 appear side by side for visual symmetry check
  const searchInput = page.getByPlaceholder('搜索名称或描述')
  await searchInput.waitFor()
  await searchInput.fill('办公')
  const emailSetupBtn = page.getByTestId('email-setup')
  await emailSetupBtn.waitFor()
  expect(await emailSetupBtn.textContent()).toBe('设置邮箱')
  await page.waitForTimeout(250)

  // Screenshot 3: Toolbox → 技能 built-in 「办公邮箱」 skill card alongside 「办公电话」
  await page.screenshot({ path: join(screenshotDir, '03-email-skill-card.png') })

  // Verify clicking 「设置邮箱」 on the skill card jumps straight to Settings → 办公邮箱
  await emailSetupBtn.click()
  await settingsDialog.waitFor()
  await page.getByTestId('email-settings').waitFor()
  await page.keyboard.press('Escape')
  await settingsDialog.waitFor({ state: 'hidden' })

  // 3. Real Client hard-confirmation modal triggered from live Host EmailSendConfirmQueue
  const emailService = scaffold.ctx.get('toolboxEmail')
  const confirmPromise = emailService.confirmQueue.request({
    sessionId: 'sess-e2e-demo',
    from: 'zhangsan@tparuyi.com',
    to: ['liming@tparuyi.com', 'wangwu@tparuyi.com'],
    cc: ['pmo@tparuyi.com'],
    bcc: [],
    subject: 'Re: 2026 Q1 研发进度复盘会议纪要',
    bodyPreview: [
      '李明、王五，你们好：',
      '',
      '附件为整理后的《2026 Q1 研发进度复盘报告》与下周关键里程碑清单，请查收。',
      '重点确认事项：',
      '1. 内置办公邮箱（POP3 只读 + SMTP 强确认）已完成联调与安全验收；',
      '2. 下周二 14:00 评审最终交付清单与内网打包计划。',
      '',
      '祝工作顺利！',
      '张三',
    ].join('\n'),
    bodyLength: 142,
    bodyTruncated: false,
    isReply: true,
    inReplyToSubject: '2026 Q1 研发进度复盘会议纪要',
    attachments: [
      {
        filename: '2026-Q1研发进度复盘报告.pdf',
        path: 'reports/2026-Q1研发进度复盘报告.pdf',
        size: 1_845_200,
        contentType: 'application/pdf',
      },
      {
        filename: '下周里程碑清单.xlsx',
        path: 'reports/下周里程碑清单.xlsx',
        size: 128_512,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    ],
    totalAttachmentBytes: 1_973_712,
  })

  const modal = page.getByTestId('email-send-confirm-modal')
  await modal.waitFor()
  // Wait for modal autofocus to land on Cancel button
  await expect.poll(async () => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('email-send-cancel')
  expect(await page.locator('[data-testid="email-send-confirm-modal"] input[type="checkbox"]').count()).toBe(0)
  await page.waitForTimeout(200)

  // Screenshot 2: Client hard-confirmation modal (focus on Cancel, full recipients, attachments + sizes, countdown)
  await page.screenshot({ path: join(screenshotDir, '02-email-send-confirm-modal.png') })

  // Clicking Approve resolves Host promise with { approved: true }
  await page.getByTestId('email-send-approve').click()
  expect(await confirmPromise).toEqual({ approved: true })
  await modal.waitFor({ state: 'hidden' })

  // Pressing Escape on a second request resolves Host promise with { approved: false, reason: 'user_cancelled' }
  const escPromise = emailService.confirmQueue.request({
    sessionId: 'sess-e2e-demo',
    from: 'zhangsan@tparuyi.com',
    to: ['liming@tparuyi.com'],
    cc: [],
    bcc: [],
    subject: '测试取消发送',
    bodyPreview: '验证 Esc 键安全取消发信。',
    bodyLength: 14,
    bodyTruncated: false,
    isReply: false,
    attachments: [],
    totalAttachmentBytes: 0,
  })
  await modal.waitFor()
  await page.keyboard.press('Escape')
  expect(await escPromise).toEqual({ approved: false, reason: 'user_cancelled' })
  await modal.waitFor({ state: 'hidden' })

  expect(pageErrors).toEqual([])
})
