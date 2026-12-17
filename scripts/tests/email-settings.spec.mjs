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
const screenshotDir = process.env.TPCOWORK_EMAIL_SCREENSHOT_DIR || join(root, 'artifacts/email-skill-config')

it('removes Office Email from Settings, configures it inside Skills like Office Phone with built-in corporate defaults, and preserves hard send confirmation', async () => {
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

  const emailService = scaffold.ctx.get('toolboxEmail')

  // Verify built-in corporate defaults on Host when NO test overrides are set
  const defaultSnapshot = await emailService.getConfig()
  expect(defaultSnapshot.incoming).toEqual({ protocol: 'imap', host: 'imap.intra.cntaiping.com', port: 143, security: 'none' })
  expect(defaultSnapshot.smtp).toEqual({ host: 'smtp.intra.cntaiping.com', port: 25, security: 'none' })
  expect(defaultSnapshot.allowSelfSigned).toBe(false)

  // Inject local mock IMAP/SMTP overrides via environment variables for live E2E connection test & save
  process.env.TPCOWORK_EMAIL_IMAP_HOST = '127.0.0.1'
  process.env.TPCOWORK_EMAIL_IMAP_PORT = String(imap.port)
  process.env.TPCOWORK_EMAIL_IMAP_SECURITY = 'none'
  process.env.TPCOWORK_EMAIL_SMTP_HOST = '127.0.0.1'
  process.env.TPCOWORK_EMAIL_SMTP_PORT = String(smtp.port)
  process.env.TPCOWORK_EMAIL_SMTP_SECURITY = 'none'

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

  // 1. Settings → 基础设置 MUST NOT contain 「办公邮箱」
  const settingsBtn = page.getByRole('button', { name: '设置', exact: true })
  await settingsBtn.waitFor()
  await settingsBtn.click()
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true })
  await settingsDialog.waitFor()
  await page.waitForTimeout(250)

  expect(await settingsDialog.getByRole('button', { name: '办公邮箱', exact: true }).count()).toBe(0)
  expect(await settingsDialog.locator('svg[data-tpcowork-nav-icon="email"]').count()).toBe(0)

  // Screenshot 1: Settings page proving 基础设置 has no 办公邮箱
  await page.screenshot({ path: join(screenshotDir, '01-settings-no-email.png') })

  await page.keyboard.press('Escape')
  await settingsDialog.waitFor({ state: 'hidden' })

  // 2. Toolbox → 技能 → Built-in 「办公电话」 and 「办公邮箱」 cards aligned symmetrically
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
  await page.waitForTimeout(250)

  // Screenshot 2: Skills list showing 「办公电话」 and 「办公邮箱」 aligned cleanly
  await page.screenshot({ path: join(screenshotDir, '02-skills-list-call-and-email.png') })

  // Reference screenshot of 「办公电话」 setup page for side-by-side visual parity check
  await callSetupBtn.click()
  await page.getByRole('heading', { name: '设置电话', exact: true }).waitFor()
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(screenshotDir, '04-call-skill-setup-reference.png') })
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await emailSetupBtn.waitFor()

  // 3. Clicking 「设置邮箱」 opens 「办公邮箱」 skill configuration page (NOT System Settings)
  await emailSetupBtn.click()
  const emailSetupPage = page.getByTestId('email-setup-page')
  await emailSetupPage.waitFor()
  expect(await settingsDialog.count()).toBe(0)

  const addressInput = page.getByTestId('email-address')
  const passwordInput = page.getByTestId('email-password')
  const testBtn = page.getByTestId('email-test-btn')
  const saveBtn = page.getByTestId('email-save-btn')
  const clearBtn = page.getByTestId('email-clear-btn')
  await addressInput.waitFor()
  await passwordInput.waitFor()
  await testBtn.waitFor()
  await saveBtn.waitFor()
  await clearBtn.waitFor()
  expect(await clearBtn.isDisabled()).toBe(true)

  // Strictly assert ZERO legacy server / login username / encryption / self-signed controls exist
  expect(await emailSetupPage.locator('[data-testid="email-username"], [data-testid="email-pop3-host"], [data-testid="email-pop3-port"], [data-testid="email-pop3-security"], [data-testid="email-smtp-host"], [data-testid="email-smtp-port"], [data-testid="email-smtp-security"]').count()).toBe(0)
  expect(await emailSetupPage.locator('select, [role="switch"]').count()).toBe(0)
  expect(await emailSetupPage.locator('input').count()).toBe(2)
  const pageText = await emailSetupPage.textContent()
  expect(pageText).not.toMatch(/登录账号|服务器地址|端口|加密方式|无加密|自签名证书/)

  // Fill email + password -> Test connection -> verify IMAP & SMTP green results
  await addressInput.fill('zhangsan@cntaiping.com')
  await passwordInput.fill(secretPass)
  await testBtn.click()
  const testResult = page.getByTestId('email-test-result')
  await testResult.waitFor()
  expect(await testResult.textContent()).toContain('IMAP 收信')
  expect(await testResult.textContent()).toContain('连接成功（收件箱共 2 封邮件）')
  expect(await testResult.textContent()).toContain('连接与认证成功')

  // Save configuration -> password cleared (never echoed), pill shows 已加密保存, clear button enabled
  await saveBtn.click()
  await expect.poll(async () => page.getByTestId('email-status-pill').textContent(), { timeout: 10000 }).toContain('已加密保存')
  await expect.poll(async () => clearBtn.isDisabled(), { timeout: 10000 }).toBe(false)
  expect(await passwordInput.inputValue()).toBe('')
  await page.mouse.move(0, 0)
  await page.waitForTimeout(200)

  // Screenshot 3: 「办公邮箱」 skill configuration page (mirroring CallSetup, test success & saved state)
  await page.screenshot({ path: join(screenshotDir, '03-email-skill-setup.png') })

  // Clear configuration -> confirm modal -> status returns to 未配置 and inputs cleared
  await clearBtn.click()
  const clearConfirmBtn = page.getByTestId('email-clear-confirm-btn')
  await clearConfirmBtn.waitFor()
  await clearConfirmBtn.click()
  await expect.poll(async () => page.getByTestId('email-status-pill').textContent(), { timeout: 10000 }).toContain('未配置')
  expect(await addressInput.inputValue()).toBe('')
  expect(await passwordInput.inputValue()).toBe('')
  expect(await clearBtn.isDisabled()).toBe(true)

  // Return to skills list via Cancel button
  await emailSetupPage.getByRole('button', { name: '取消', exact: true }).click()
  await emailSetupBtn.waitFor()

  // 4. Real Client hard-confirmation modal triggered from live Host EmailSendConfirmQueue (zero regression)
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
