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
  startMockImapServer,
  startMockSmtpServer,
} from '../../plugins/tpcowork-toolbox/tests/mock-mail-servers.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const screenshotDir = process.env.TPCOWORK_EMAIL_SCREENSHOT_DIR || join(root, 'artifacts/mail-phone-settings')

it('hosts unified Mail & Phone in Settings, jumps cleanly from Skills cards, and preserves hard send confirmation', async () => {
  const requireUrls = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
    },
  })
  onTestFinished(() => requireUrls.deregister())
  const peers = await artifactPeers()
  onTestFinished(() => peers.deregister())

  const envKeys = [
    'TPCOWORK_EMAIL_PROTOCOL',
    'TPCOWORK_EMAIL_IMAP_HOST',
    'TPCOWORK_EMAIL_IMAP_PORT',
    'TPCOWORK_EMAIL_IMAP_SECURITY',
    'TPCOWORK_EMAIL_POP3_HOST',
    'TPCOWORK_EMAIL_POP3_PORT',
    'TPCOWORK_EMAIL_POP3_SECURITY',
    'TPCOWORK_EMAIL_SMTP_HOST',
    'TPCOWORK_EMAIL_SMTP_PORT',
    'TPCOWORK_EMAIL_SMTP_SECURITY',
    'TPCOWORK_EMAIL_ALLOW_SELF_SIGNED',
    'TPCOWORK_EMAIL_DOMAIN_HINT',
    'TPCOWORK_CISCO_QUERY_URL',
    'TPCOWORK_CISCO_DIAL_URL',
  ]
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))
  for (const key of envKeys) delete process.env[key]
  onTestFinished(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  const secretPass = 'CorpMailPass#2026'
  const imap = await startMockImapServer({
    security: 'none',
    username: 'zhangsan@cntaiping.com',
    password: secretPass,
    messages: [
      {
        uid: 101,
        raw: [
          'From: wangwu@cntaiping.com',
          'To: zhangsan@cntaiping.com',
          `Subject: =?UTF-8?B?${Buffer.from('2026 Q1 研发进度复盘会议纪要', 'utf8').toString('base64')}?=`,
          'Date: Mon, 13 Apr 2026 09:30:00 +0800',
          'Message-ID: <demo-1@cntaiping.com>',
          'Content-Type: text/plain; charset="utf-8"',
          '',
          '各位同事好，请查阅本周进度汇总并确认下周里程碑安排。',
        ].join('\r\n'),
      },
      {
        uid: 102,
        raw: [
          'From: hr@cntaiping.com',
          'To: zhangsan@cntaiping.com',
          `Subject: =?UTF-8?B?${Buffer.from('五一假期值班与放假通知', 'utf8').toString('base64')}?=`,
          'Date: Tue, 14 Apr 2026 10:00:00 +0800',
          'Message-ID: <demo-2@cntaiping.com>',
          'Content-Type: text/plain; charset="utf-8"',
          '',
          '请各部门提前安排好节前工作交接。',
        ].join('\r\n'),
      },
    ],
  })
  onTestFinished(() => imap.close())

  const smtp = await startMockSmtpServer({
    security: 'none',
    username: 'zhangsan@cntaiping.com',
    password: secretPass,
  })
  onTestFinished(() => smtp.close())

  const personalSandbox = await mkdtemp(join(tmpdir(), 'tp-mail-phone-settings-'))
  onTestFinished(() => rm(personalSandbox, { recursive: true, force: true }))
  await writeFile(join(personalSandbox, 'package.json'), JSON.stringify({
    name: 'mail-phone-settings-fixture',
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

  await expect.poll(() => {
    if (!scaffold.ctx.get('toolboxEmail')) return null
    return scaffold.ctx.get('toolboxInitialization')?.describe().state ?? null
  }, { timeout: 30000 }).toBe('ready')

  const emailService = scaffold.ctx.get('toolboxEmail')

  // Verify built-in corporate defaults on Host before injecting local mock overrides
  const defaultSnapshot = await emailService.getConfig()
  expect(defaultSnapshot.incoming).toEqual({ protocol: 'imap', host: 'imap.intra.cntaiping.com', port: 143, security: 'none' })
  expect(defaultSnapshot.smtp).toEqual({ host: 'smtp.intra.cntaiping.com', port: 25, security: 'none' })
  expect(defaultSnapshot.allowSelfSigned).toBe(false)

  // Inject local mock IMAP/SMTP overrides and Cisco endpoints for live E2E verification
  process.env.TPCOWORK_EMAIL_IMAP_HOST = '127.0.0.1'
  process.env.TPCOWORK_EMAIL_IMAP_PORT = String(imap.port)
  process.env.TPCOWORK_EMAIL_IMAP_SECURITY = 'none'
  process.env.TPCOWORK_EMAIL_SMTP_HOST = '127.0.0.1'
  process.env.TPCOWORK_EMAIL_SMTP_PORT = String(smtp.port)
  process.env.TPCOWORK_EMAIL_SMTP_SECURITY = 'none'
  process.env.TPCOWORK_CISCO_QUERY_URL = 'https://cisco-query.intra.test/mcp'
  process.env.TPCOWORK_CISCO_DIAL_URL = 'https://cisco-dial.intra.test/mcp'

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

  // 1. Settings → 基础设置 MUST contain 「邮箱电话」 between 「模型」 and 「键盘快捷键」 with custom icon
  const settingsBtn = page.getByRole('button', { name: '设置', exact: true })
  await settingsBtn.waitFor()
  await settingsBtn.click()
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true })
  await settingsDialog.waitFor()

  const modelsNav = settingsDialog.getByRole('button', { name: '模型', exact: true })
  const mailPhoneNav = settingsDialog.getByRole('button', { name: '邮箱电话', exact: true })
  const shortcutsNav = settingsDialog.getByRole('button', { name: '键盘快捷键', exact: true })
  await modelsNav.waitFor()
  await mailPhoneNav.waitFor()
  await shortcutsNav.waitFor()
  await page.waitForFunction(() => document.querySelector('svg[data-tpcowork-nav-icon="mail-phone"]'))

  const modelsBox = await modelsNav.boundingBox()
  const mailPhoneBox = await mailPhoneNav.boundingBox()
  const shortcutsBox = await shortcutsNav.boundingBox()
  expect(mailPhoneBox.y).toBeGreaterThan(modelsBox.y)
  expect(shortcutsBox.y).toBeGreaterThan(mailPhoneBox.y)

  const iconMask = await mailPhoneNav.locator('svg').evaluate(node => getComputedStyle(node).maskImage)
  expect(iconMask).not.toBe('none')

  await mailPhoneNav.click()
  const mailPhonePage = page.getByTestId('mail-phone-settings-page')
  await mailPhonePage.waitFor()

  const mailCard = page.getByTestId('mail-settings-card')
  const phoneCard = page.getByTestId('phone-settings-card')
  await mailCard.waitFor()
  await phoneCard.waitFor()

  // Strictly assert ZERO legacy server/port/encryption/protocol controls or jargon on email card
  expect(await mailCard.locator('select, [role="switch"]').count()).toBe(0)
  expect(await mailCard.locator('input').count()).toBe(2)
  expect(await mailCard.textContent()).not.toMatch(/登录账号|服务器地址|端口|加密方式|无加密|自签名证书|IMAP|POP3|SMTP/)

  // Verify initial phone state is Cisco · 已就绪
  const ciscoRadio = page.getByTestId('phone-type-cisco')
  const yealinkRadio = page.getByTestId('phone-type-yealink')
  await ciscoRadio.waitFor()
  expect(await ciscoRadio.getAttribute('aria-checked')).toBe('true')
  expect(await page.getByTestId('phone-status-pill').textContent()).toContain('Cisco · 已就绪')

  // Configure & save email -> password cleared, pill turns 已配置, clear button enabled
  const addressInput = page.getByTestId('email-address')
  const passwordInput = page.getByTestId('email-password')
  const saveBtn = page.getByTestId('email-save-btn')
  const testBtn = page.getByTestId('email-test-btn')
  const clearBtn = page.getByTestId('email-clear-btn')
  expect(await clearBtn.isDisabled()).toBe(true)

  await addressInput.fill('zhangsan@cntaiping.com')
  await passwordInput.fill(secretPass)
  await saveBtn.click()
  await expect.poll(async () => page.getByTestId('email-status-pill').textContent(), { timeout: 10000 }).toContain('已配置')
  await expect.poll(async () => clearBtn.isDisabled(), { timeout: 10000 }).toBe(false)
  expect(await passwordInput.inputValue()).toBe('')
  await page.mouse.move(0, 0)
  await page.waitForTimeout(250)

  // Screenshot 1: Light daytime mode — full Settings page with 「邮箱电话」 sidebar item, configured Email + Cisco card
  await page.screenshot({ path: join(screenshotDir, '01-settings-mail-phone-light.png') })

  // 2. Test connection (reusing encrypted saved password) + switch Phone to Yealink form
  await testBtn.click()
  const testResult = page.getByTestId('email-test-result')
  await testResult.waitFor()
  const testResultText = await testResult.textContent()
  expect(testResultText).toContain('收信测试')
  expect(testResultText).toContain('连接成功（收件箱共 2 封邮件）')
  expect(testResultText).toContain('发信测试')
  expect(testResultText).toContain('连接与认证成功')

  await yealinkRadio.click()
  const callerInput = page.getByTestId('call-caller')
  await callerInput.waitFor()
  expect(await yealinkRadio.getAttribute('aria-checked')).toBe('true')
  expect(await phoneCard.getByRole('button', { name: /清除/ }).count()).toBe(0)
  await callerInput.fill('1234')
  // Use a taller desktop viewport for Screenshot 2 so both the expanded email test panel and full Yealink form are visible without clipping
  await page.setViewportSize({ width: 1360, height: 1180 })
  await page.mouse.move(0, 0)
  await page.waitForTimeout(250)

  // Screenshot 2: Light mode — email connection test expanded + Yealink form state
  await page.screenshot({ path: join(screenshotDir, '02-settings-mail-phone-yealink-test-light.png') })

  // Verify narrow viewport has zero horizontal overflow
  await page.setViewportSize({ width: 600, height: 900 })
  await page.waitForTimeout(150)
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
  await page.setViewportSize({ width: 1360, height: 900 })
  await page.waitForTimeout(150)

  // 3. Switch to Dark theme via Appearance settings and verify contrast/colors
  await settingsDialog.getByRole('button', { name: '外观', exact: true }).click()
  await settingsDialog.getByRole('button', { name: '界面主题', exact: true }).click()
  await page.getByRole('menuitem', { name: '深色', exact: true }).click()
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  await mailPhoneNav.click()
  await mailPhonePage.waitFor()
  await page.mouse.move(0, 0)
  await page.waitForTimeout(250)

  // Screenshot 3: Dark mode — verify card surface, borders, pills, inputs, and buttons
  await page.screenshot({ path: join(screenshotDir, '03-settings-mail-phone-dark.png') })

  // Restore Light mode
  await settingsDialog.getByRole('button', { name: '外观', exact: true }).click()
  await settingsDialog.getByRole('button', { name: '界面主题', exact: true }).click()
  await page.getByRole('menuitem', { name: '浅色', exact: true }).click()
  await page.waitForFunction(() => !document.body.hasAttribute('data-ds-dark-theme'))
  await mailPhoneNav.click()
  await mailPhonePage.waitFor()

  // Clear email configuration -> confirm modal -> status returns to 未配置
  await clearBtn.click()
  const clearConfirmBtn = page.getByTestId('email-clear-confirm-btn')
  await clearConfirmBtn.waitFor()
  await clearConfirmBtn.click()
  await expect.poll(async () => page.getByTestId('email-status-pill').textContent(), { timeout: 10000 }).toContain('未配置')
  expect(await addressInput.inputValue()).toBe('')
  expect(await passwordInput.inputValue()).toBe('')
  expect(await clearBtn.isDisabled()).toBe(true)

  await page.keyboard.press('Escape')
  await settingsDialog.waitFor({ state: 'hidden' })

  // 4. Toolbox → 技能 → 「办公邮箱」「办公电话」 shortcut buttons jump straight into Settings → 邮箱电话
  const toolboxNav = page.locator('[data-testid="toolbox-navigation"]').locator('xpath=ancestor::button[1]')
  await toolboxNav.click()
  const skillsTab = page.getByTestId('toolbox-tab-skills')
  await skillsTab.waitFor()
  await skillsTab.click()

  const searchInput = page.getByPlaceholder('搜索名称或描述')
  await searchInput.waitFor()
  await searchInput.fill('办公')
  const callSetupBtn = page.getByTestId('call-setup')
  const emailSetupBtn = page.getByTestId('email-setup')
  await callSetupBtn.waitFor()
  await emailSetupBtn.waitFor()
  expect(await callSetupBtn.textContent()).toBe('设置电话')
  expect(await emailSetupBtn.textContent()).toBe('设置邮箱')
  expect(await page.getByTestId('toolbox-initialization-failed').count()).toBe(0)
  await page.mouse.move(0, 0)
  await page.waitForTimeout(250)

  // Screenshot 4: Skills list showing 「办公邮箱」 and 「办公电话」 shortcut buttons
  await page.screenshot({ path: join(screenshotDir, '04-skills-card-jump.png') })

  // Click 「设置邮箱」 -> opens Settings → 邮箱电话 and highlights mail-settings-card
  await emailSetupBtn.click()
  await settingsDialog.waitFor()
  await mailPhonePage.waitFor()
  expect(await mailCard.getAttribute('data-highlighted')).toBe('true')
  expect(await page.getByTestId('email-setup-page').count()).toBe(0)
  await page.keyboard.press('Escape')
  await settingsDialog.waitFor({ state: 'hidden' })

  // Click 「设置电话」 -> opens Settings → 邮箱电话 and highlights phone-settings-card
  await callSetupBtn.click()
  await settingsDialog.waitFor()
  await mailPhonePage.waitFor()
  expect(await phoneCard.getAttribute('data-highlighted')).toBe('true')
  await page.keyboard.press('Escape')
  await settingsDialog.waitFor({ state: 'hidden' })

  // 5. Real Client hard-confirmation modal triggered from live Host EmailSendConfirmQueue (zero regression)
  const confirmPromise = emailService.confirmQueue.request({
    sessionId: 'sess-e2e-demo',
    from: 'zhangsan@cntaiping.com',
    to: ['liming@cntaiping.com', 'wangwu@cntaiping.com'],
    cc: ['pmo@cntaiping.com'],
    bcc: [],
    subject: 'Re: 2026 Q1 研发进度复盘会议纪要',
    bodyPreview: [
      '李明、王五，你们好：',
      '',
      '附件为整理后的《2026 Q1 研发进度复盘报告》与下周关键里程碑清单，请查收。',
      '重点确认事项：',
      '1. 内置办公邮箱与办公电话已整合至「设置 → 邮箱电话」；',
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
  await expect.poll(async () => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('email-send-cancel')
  expect(await page.locator('[data-testid="email-send-confirm-modal"] input[type="checkbox"]').count()).toBe(0)
  await page.waitForTimeout(200)

  // Screenshot 5: Client hard-confirmation modal (zero regression)
  await page.screenshot({ path: join(screenshotDir, '05-email-send-confirm-modal.png') })

  await page.getByTestId('email-send-approve').click()
  expect(await confirmPromise).toEqual({ approved: true })
  await modal.waitFor({ state: 'hidden' })

  const escPromise = emailService.confirmQueue.request({
    sessionId: 'sess-e2e-demo',
    from: 'zhangsan@cntaiping.com',
    to: ['liming@cntaiping.com'],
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
