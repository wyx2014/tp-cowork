import { registerHooks } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, seedSession } from '../../../deepseek-harness/apps/web/tests/scaffold.ts'
import { artifactPeers } from '../../plugins/tpcowork-toolbox/tests/artifact-peers.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const artifacts = join(root, 'artifacts/session-search')

/** Build a valid v4 session JSONL fixture with multi-turn user/assistant content. */
function buildSessionFixture(title, turns) {
  const lines = [
    JSON.stringify({
      type: 'session', version: 4, id: '{{session:1}}', createdAt: 1790168901572,
      cwd: '{{cwd}}', isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
    }),
    JSON.stringify({ type: 'permission/preset', data: { preset: 'danger-full-access' } }),
    JSON.stringify({ type: 'sandbox/mode', data: { mode: 'danger-full-access' } }),
    JSON.stringify({ type: 'approval/policy', data: { policy: 'never' } }),
  ]
  let messageSeq = 1
  let rpcSeq = 1
  let ts = 1790389440000
  turns.forEach((turn, idx) => {
    const turnNum = idx + 1
    const userMsgId = `{{message:${messageSeq++}}}`
    const rpcId = `{{rpc:${rpcSeq++}}}`
    const assistantMsgId = `{{message:${messageSeq++}}}`
    lines.push(JSON.stringify({ type: 'turn/start', data: { turn: turnNum } }))
    lines.push(JSON.stringify({ type: 'step/start', data: { turn: turnNum, step: 1 } }))
    if (turnNum === 1) {
      const sysId = `{{message:${messageSeq++}}}`
      lines.push(JSON.stringify({
        type: 'system/message',
        data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '{{system}}' }], source: { kind: 'system-prompt' }, id: sysId } },
        surfaceOp: 'append',
      }))
    }
    lines.push(JSON.stringify({
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: turn.user }],
        source: { kind: 'user', rpcId, clientTimeZone: '{{clientTimeZone}}' },
        role: 'user', id: userMsgId,
      },
      surfaceOp: 'append',
    }))
    if (turnNum === 1) {
      lines.push(JSON.stringify({
        type: 'request/header',
        data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, tools: '{{tools}}' }, reason: 'initial' },
      }))
      lines.push(JSON.stringify({
        type: 'request/context',
        data: { provider: 'deepseek-official', model: 'deepseek-v4-flash', contextWindow: 128000 },
      }))
      lines.push(JSON.stringify({
        type: 'session/title',
        data: { title, messageSeqs: [6], source: { kind: 'fallback' } },
      }))
    }
    const content = []
    const stream = []
    let blockIdx = 0
    if (turn.reasoning) {
      content.push({ type: 'reasoning', text: turn.reasoning })
      stream.push({ type: 'chunk', time: ts++, chunk: { type: 'block-start', index: blockIdx, blockType: 'reasoning' } })
      stream.push({ type: 'chunk', time: ts++, chunk: { type: 'block-end', index: blockIdx, block: { type: 'reasoning', text: turn.reasoning } } })
      blockIdx += 1
    }
    content.push({ type: 'text', text: turn.assistant })
    stream.push({ type: 'chunk', time: ts++, chunk: { type: 'block-start', index: blockIdx, blockType: 'text' } })
    stream.push({ type: 'text-chunks', time0: ts++, index: blockIdx, dt: [], texts: [turn.assistant] })
    stream.push({ type: 'chunk', time: ts++, chunk: { type: 'block-end', index: blockIdx, block: { type: 'text', text: turn.assistant } } })
    stream.push({ type: 'chunk', time: ts++, chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150 } } })
    stream.push({ type: 'chunk', time: ts++, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    lines.push(JSON.stringify({
      type: 'assistant/message',
      data: {
        turn: turnNum, step: 1,
        message: { role: 'assistant', content, source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' }, id: assistantMsgId },
        usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150 },
        stream,
      },
      surfaceOp: 'append',
    }))
    lines.push(JSON.stringify({ type: 'step/end', data: { turn: turnNum, step: 1 } }))
    lines.push(JSON.stringify({ type: 'turn/end', data: { turn: turnNum, reason: { kind: 'completed' } } }))
  })
  return lines.join('\n') + '\n'
}

it('supports current-session search button, Ctrl+F/Cmd+F/Esc, highlights, navigation, themes, narrow layout, and i18n', async () => {
  const requireUrls = registerHooks({ resolve(specifier, context, next) {
    return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
  } })
  onTestFinished(() => requireUrls.deregister())
  const hook = await artifactPeers()
  onTestFinished(() => hook.deregister())
  await mkdir(artifacts, { recursive: true })

  const scaffold = await launchWebScaffold({
    extraOverlayPath: [join(root, '../deepseek-harness/apps/web/tests/pin-browse-picker.overlay.yml')],
    profile: { hmr: false, packages: [{ dir: join(root, 'plugins/tpcowork-ui'), enabled: true }] },
  })
  onTestFinished(() => scaffold.close())

  // Create a workspace file sharing the search keyword to prove right file explorer is strictly excluded.
  await writeFile(join(scaffold.workspaceCwd, 'alphaConfig.ts'), 'export const alphaConfig = true;\n')
  await writeFile(join(scaffold.workspaceCwd, 'quarterly-report.md'), '# 季度报表\n')

  const sessionOneFixture = buildSessionFixture('季度报表与 alphaConfig 巡检', [
    {
      user: '请检查季度报表中的 alphaConfig 参数和正则 [a-z]+(foo)*\\bar 的匹配规则。',
      assistant: [
        '已完成 **季度报表** 的核心配置核对，关键结论如下：',
        '',
        '1. 主配置项 `alphaConfig` 在生产环境已启用，并区分大小写校验。',
        '2. 特殊字面量规则 `[a-z]+(foo)*\\bar` 需按字面量转义，避免正则解析异常。',
        '',
        '```ts',
        'export const alphaConfig = {',
        '  channel: "enterprise",',
        '  reportName: "季度报表-Q4",',
        '  retryLimit: 3,',
        '};',
        '```',
      ].join('\n'),
    },
    {
      user: '继续展开第二轮排查，列出长文档滚动测试说明。',
      assistant: [
        '以下是用于验证滚动定位与高亮区分的补充说明：',
        '',
        ...Array.from({ length: 10 }, (_, idx) => `- 检查条目 ${idx + 1}：常规运行指标正常，延迟与吞吐均在目标阈值之内。`),
        '',
        '核对完成后，请复查 `ALPHACONFIG` 汇总值与最终的季度报表归档状态。',
      ].join('\n'),
    },
    {
      user: '最后确认一次末尾摘要。',
      assistant: [
        '最终摘要已生成：',
        '',
        ...Array.from({ length: 8 }, (_, idx) => `- 末尾检查 ${idx + 1}：所有节点已同步并通过一致性校验。`),
        '',
        '全部检查通过，末尾标记为 `alphaConfig` 完成态。',
      ].join('\n'),
    },
  ])
  const sessionTwoFixture = buildSessionFixture('第二会话 Beta 核对', [
    {
      user: '这里只讨论 BetaToken 方案。',
      assistant: '已确认 BetaToken 独立会话内容，不包含其他会话的关键词。',
    },
  ])

  const now = Date.now()
  const registry = scaffold.ctx.workspaceRegistry
  const workspace = await registry.create(scaffold.workspaceCwd)
  await seedSession(scaffold, sessionTwoFixture, 'search-session-2', 'standard', { createdAt: now - 120_000 })
  await seedSession(scaffold, sessionOneFixture, 'search-session-1', 'standard', { createdAt: now - 60_000 })
  await workspace.attachSession('search-session-2')
  await workspace.attachSession('search-session-1')
  await scaffold.ctx.sessionController.rename({ sessionId: 'search-session-2', title: '第二会话 Beta 核对' })
  await scaffold.ctx.sessionController.rename({ sessionId: 'search-session-1', title: '季度报表与 alphaConfig 巡检' })

  const browser = await chromium.launch({
    executablePath: process.env.TPCOWORK_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  })
  onTestFinished(() => browser.close())

  // ── 1. Chinese locale full E2E & visual acceptance screenshots ───────────
  const zhContext = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' })
  onTestFinished(() => zhContext.close())
  await zhContext.addInitScript(() => {
    localStorage.setItem('tpcowork.first-run-guide.v1', 'done')
    window.dshDesktop = { tpcoworkHub: {
      state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'search-fixture', username: 'fixture', name: '测试账号' } }),
      subscribe: () => () => {},
    } }
  })
  const page = await zhContext.newPage()
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))

  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.locator('body[data-tpcowork-ui]').waitFor()

  // On Home / hero screen before selecting an active conversation, search button must NOT show and Ctrl+F must NOT open bar.
  expect(await page.getByTestId('session-search-trigger').count()).toBe(0)
  await page.keyboard.press('Control+f')
  expect(await page.getByTestId('session-search-bar').count()).toBe(0)

  // Open Session 1 from workspace tree
  const sessionOneRow = page.getByRole('treeitem').filter({ has: page.getByText('季度报表与 alphaConfig 巡检', { exact: true }) }).first()
  await sessionOneRow.waitFor({ state: 'visible' })
  await sessionOneRow.click()
  const trigger = page.getByTestId('session-search-trigger')
  await trigger.waitFor()
  await page.locator('[data-chat-flow]').first().waitFor()
  await page.getByText('全部检查通过').waitFor()

  // Verify search button is immediately left of the right-sidebar / file-explorer expand button with matching geometry & styling.
  const expandBtn = page.locator('[data-sidebar-right-expand]').first()
  await expandBtn.waitFor()
  const buttonParity = await page.evaluate(() => {
    const search = document.querySelector('[data-testid="session-search-trigger"]')
    const expand = document.querySelector('[data-sidebar-right-expand]')
    const sRect = search.getBoundingClientRect()
    const eRect = expand.getBoundingClientRect()
    const sStyle = getComputedStyle(search)
    const eStyle = getComputedStyle(expand)
    const sSvg = search.querySelector('svg').getBoundingClientRect()
    const eSvg = expand.querySelector('svg').getBoundingClientRect()
    return {
      searchRight: sRect.right,
      expandLeft: eRect.left,
      gap: Math.round(eRect.left - sRect.right),
      deltaY: Math.abs(sRect.top - eRect.top),
      sWidth: Math.round(sRect.width),
      eWidth: Math.round(eRect.width),
      sHeight: Math.round(sRect.height),
      eHeight: Math.round(eRect.height),
      sRadius: sStyle.borderRadius,
      eRadius: eStyle.borderRadius,
      sColor: sStyle.color,
      eColor: eStyle.color,
      sSvgWidth: Math.round(sSvg.width),
      eSvgWidth: Math.round(eSvg.width),
    }
  })
  expect(buttonParity.searchRight).toBeLessThan(buttonParity.expandLeft)
  expect(buttonParity.gap).toBeGreaterThanOrEqual(6)
  expect(buttonParity.gap).toBeLessThanOrEqual(10)
  expect(buttonParity.deltaY).toBeLessThan(1)
  expect(buttonParity.sWidth).toBe(buttonParity.eWidth)
  expect(buttonParity.sHeight).toBe(buttonParity.eHeight)
  expect(buttonParity.sRadius).toBe(buttonParity.eRadius)
  expect(buttonParity.sColor).toBe(buttonParity.eColor)
  expect(buttonParity.sSvgWidth).toBe(buttonParity.eSvgWidth)

  // Screenshot 1 & 2: Light & dark default header button placement (move cursor off sidebar to avoid stray hover card)
  await page.mouse.move(720, 40)
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(artifacts, '01-header-button-light.png') })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(artifacts, '02-header-button-dark.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.waitForFunction(() => !document.body.hasAttribute('data-ds-dark-theme'))

  // Hover shows native tooltip
  await trigger.hover()
  await page.getByRole('tooltip', { name: /搜索当前会话/ }).waitFor()
  await page.mouse.move(10, 10)

  // Modal boundary guard: when Settings dialog is open, Ctrl+F must NOT open session search
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true })
  await settingsDialog.waitFor()
  await page.keyboard.press('Control+f')
  expect(await page.getByTestId('session-search-bar').count()).toBe(0)
  await settingsDialog.getByRole('button', { name: '返回工作区', exact: true }).click()
  await settingsDialog.waitFor({ state: 'hidden' })

  // Type keyword into bottom composer (must NOT be matched by session search!), then press Ctrl+F
  const composerInput = page.locator('[data-composer-input]').first()
  await composerInput.click()
  await page.keyboard.type('alphaConfig 草稿')
  await page.keyboard.press('Control+f')
  const searchBar = page.getByTestId('session-search-bar')
  const searchInput = page.getByTestId('session-search-input')
  await searchBar.waitFor()
  expect(await searchInput.evaluate(el => document.activeElement === el)).toBe(true)

  // Search "alphaConfig": 5 matches in Session 1 transcript (user1, assistant1 prose, assistant1 code, assistant2 ALPHACONFIG, assistant3)
  // Strictly excludes sidebar title, header title, composer draft, and search input itself!
  await searchInput.fill('alphaConfig')
  const count = page.getByTestId('session-search-count')
  await expect.poll(() => count.textContent()).toBe('1 / 5')
  const highlightState = await page.evaluate(() => ({
    passive: CSS.highlights.get('tpcowork-session-search')?.size ?? 0,
    active: CSS.highlights.get('tpcowork-session-search-active')?.size ?? 0,
    marks: document.querySelectorAll('[data-chat-flow] mark').length,
  }))
  expect(highlightState).toEqual({ passive: 4, active: 1, marks: 0 })

  // Screenshot 3 & 4: Search bar open + active/all match highlights in light and dark themes
  // Wait for smooth scroll + Shiki lazy syntax highlighting + debounced highlight refresh to settle
  await page.waitForTimeout(550)
  const unobstructed = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="session-search-bar"]').getBoundingClientRect()
    const active = [...(CSS.highlights.get('tpcowork-session-search-active') ?? [])][0]
    const matchRect = active?.getBoundingClientRect()
    return { barBottom: bar.bottom, matchTop: matchRect?.top ?? 0 }
  })
  expect(unobstructed.matchTop).toBeGreaterThanOrEqual(unobstructed.barBottom - 1)
  await page.screenshot({ path: join(artifacts, '03-search-matches-light.png') })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(artifacts, '04-search-matches-dark.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.waitForFunction(() => !document.body.hasAttribute('data-ds-dark-theme'))

  // Enter navigates forward cyclically and scrolls active match into view; Shift+Enter navigates backward
  const scroller = page.locator('[data-conversation-scroll]').first()
  await searchInput.press('Enter')
  expect(await count.textContent()).toBe('2 / 5')
  await searchInput.press('Enter')
  expect(await count.textContent()).toBe('3 / 5')
  await searchInput.press('Enter')
  expect(await count.textContent()).toBe('4 / 5')
  await searchInput.press('Enter')
  expect(await count.textContent()).toBe('5 / 5')
  await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  await searchInput.press('Enter')
  expect(await count.textContent()).toBe('1 / 5')
  await searchInput.press('Shift+Enter')
  expect(await count.textContent()).toBe('5 / 5')

  // Pressing Ctrl+F / Meta+F while open refocuses search input and selects all existing text
  await page.getByTestId('session-search-next').focus()
  await page.keyboard.press('Control+f')
  expect(await searchInput.evaluate(el => document.activeElement === el && el.selectionStart === 0 && el.selectionEnd === el.value.length)).toBe(true)
  await page.evaluate(() => { document.documentElement.dataset.platform = 'darwin' })
  await page.getByTestId('session-search-prev').focus()
  await page.keyboard.press('Meta+f')
  expect(await searchInput.evaluate(el => document.activeElement === el && el.selectionStart === 0 && el.selectionEnd === el.value.length)).toBe(true)
  await page.evaluate(() => { delete document.documentElement.dataset.platform })

  // Regex special characters match safely as literal text
  await searchInput.fill('[a-z]+(foo)*\\bar')
  await expect.poll(() => count.textContent()).toBe('1 / 2')

  // Chinese search
  await searchInput.fill('季度报表')
  await expect.poll(() => count.textContent()).toBe('1 / 4')

  // No-match state
  await searchInput.fill('绝不存在的测试关键词XYZ')
  await expect.poll(() => count.textContent()).toBe('0 / 0')
  expect(await page.getByTestId('session-search-empty').textContent()).toBe('未找到匹配内容')
  expect(await page.getByTestId('session-search-prev').isDisabled()).toBe(true)
  expect(await page.getByTestId('session-search-next').isDisabled()).toBe(true)
  expect(await page.evaluate(() => CSS.highlights.size)).toBe(0)

  // Expand right sidebar (file explorer) & verify coexistence + non-matching of file explorer entries
  await expandBtn.click()
  const rightPanel = page.locator('[data-sidebar-right-panel][data-sidebar-right-open]').first()
  await rightPanel.waitFor()
  // Open Workspace Files tab if guide page is showing
  const filesGuideBtn = rightPanel.getByText('工作区文件').first()
  if (await filesGuideBtn.count() > 0) {
    await filesGuideBtn.click()
    await rightPanel.getByText('alphaConfig.ts').waitFor()
  }
  expect(await trigger.isVisible()).toBe(true)
  await searchInput.fill('alphaConfig')
  await expect.poll(() => count.textContent()).toBe('1 / 5')
  const coexistence = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="session-search-bar"]').getBoundingClientRect()
    const content = document.querySelector('[data-conversation-content]').getBoundingClientRect()
    const right = document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]').getBoundingClientRect()
    const active = [...(CSS.highlights.get('tpcowork-session-search-active') ?? [])][0]
    const matchRect = active?.getBoundingClientRect()
    return {
      barRight: bar.right,
      barBottom: bar.bottom,
      matchTop: matchRect?.top ?? 0,
      contentRight: content.right,
      rightLeft: right.left,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    }
  })
  expect(coexistence.barRight).toBeLessThanOrEqual(coexistence.contentRight + 1)
  expect(coexistence.barRight).toBeLessThanOrEqual(coexistence.rightLeft + 1)
  expect(coexistence.matchTop).toBeGreaterThanOrEqual(coexistence.barBottom - 1)
  expect(coexistence.overflowX).toBe(false)
  await page.waitForTimeout(350)
  // Screenshot 5: Right file explorer expanded + search open + highlights
  await page.screenshot({ path: join(artifacts, '05-right-explorer-expanded.png') })

  // Collapse right sidebar and test narrow viewport coexistence with zero horizontal overflow
  await page.locator('[data-sidebar-right-toggle]').first().click()
  await page.setViewportSize({ width: 520, height: 820 })
  await page.waitForTimeout(250)
  const narrow = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="session-search-bar"]').getBoundingClientRect()
    const closeBtn = document.querySelector('[data-testid="session-search-close"]').getBoundingClientRect()
    const active = [...(CSS.highlights.get('tpcowork-session-search-active') ?? [])][0]
    const matchRect = active?.getBoundingClientRect()
    return {
      barLeft: bar.left,
      barRight: bar.right,
      barBottom: bar.bottom,
      matchTop: matchRect?.top ?? 0,
      closeRight: closeBtn.right,
      viewportWidth: window.innerWidth,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    }
  })
  expect(narrow.barLeft).toBeGreaterThanOrEqual(0)
  expect(narrow.barRight).toBeLessThanOrEqual(narrow.viewportWidth + 1)
  expect(narrow.matchTop).toBeGreaterThanOrEqual(narrow.barBottom - 1)
  expect(narrow.closeRight).toBeLessThanOrEqual(narrow.barRight + 1)
  expect(narrow.overflowX).toBe(false)
  // Screenshot 6: Narrow viewport with search open
  await page.screenshot({ path: join(artifacts, '06-narrow-viewport.png') })

  // Verify UI font size adaptation (20px large & 12px compact) without clipping or overflow
  for (const fontSize of [20, 12]) {
    await page.evaluate((size) => {
      document.body.style.setProperty('--dsh-content-font-size', `${size}px`)
      document.body.style.setProperty('--dsh-content-font-delta', `${size - 14}px`)
    }, fontSize)
    await page.waitForTimeout(100)
    const fontLayout = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="session-search-bar"]').getBoundingClientRect()
      const input = document.querySelector('[data-testid="session-search-input"]')
      const inputRect = input.getBoundingClientRect()
      return {
        barRight: bar.right,
        viewportWidth: window.innerWidth,
        inputHeight: inputRect.height,
        inputFontSize: parseFloat(getComputedStyle(input).fontSize),
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
      }
    })
    expect(fontLayout.barRight).toBeLessThanOrEqual(fontLayout.viewportWidth + 1)
    expect(fontLayout.inputHeight).toBeGreaterThanOrEqual(fontLayout.inputFontSize)
    expect(fontLayout.overflowX).toBe(false)
  }
  await page.evaluate(() => {
    document.body.style.removeProperty('--dsh-content-font-size')
    document.body.style.removeProperty('--dsh-content-font-delta')
  })
  await page.setViewportSize({ width: 1440, height: 960 })

  // Session switch clears highlights and resets search state cleanly
  await page.getByText('第二会话 Beta 核对').first().click()
  await page.getByText('已确认 BetaToken').waitFor()
  expect(await page.getByTestId('session-search-bar').count()).toBe(0)
  expect(await page.evaluate(() => CSS.highlights.size)).toBe(0)

  // Open search in Session 2: must NOT match Session 1's keyword in sidebar
  await trigger.click()
  await page.getByTestId('session-search-input').fill('alphaConfig')
  await expect.poll(() => page.getByTestId('session-search-count').textContent()).toBe('0 / 0')
  await page.getByTestId('session-search-input').fill('BetaToken')
  await expect.poll(() => page.getByTestId('session-search-count').textContent()).toBe('1 / 2')

  // Esc closes bar and clears highlights
  await page.keyboard.press('Escape')
  expect(await page.getByTestId('session-search-bar').count()).toBe(0)
  expect(await page.evaluate(() => CSS.highlights.size)).toBe(0)

  expect(errors).toEqual([])
  await zhContext.close()

  // ── 2. English locale i18n verification ──────────────────────────────────
  const enContext = await browser.newContext({ viewport: { width: 1280, height: 840 }, locale: 'en-US' })
  onTestFinished(() => enContext.close())
  await enContext.addInitScript(() => {
    localStorage.setItem('tpcowork.first-run-guide.v1', 'done')
    window.dshDesktop = { tpcoworkHub: {
      state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'search-fixture', username: 'fixture', name: 'Test User' } }),
      subscribe: () => () => {},
    } }
  })
  const enPage = await enContext.newPage()
  enPage.setDefaultTimeout(20000)
  const enErrors = []
  enPage.on('pageerror', error => enErrors.push(error.message))

  await enPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await enPage.locator('body[data-tpcowork-ui]').waitFor()
  await enPage.getByText('季度报表与 alphaConfig 巡检').first().click()
  const enTrigger = enPage.getByTestId('session-search-trigger')
  await enTrigger.waitFor()
  expect(await enTrigger.getAttribute('aria-label')).toBe('Search in session')
  await enTrigger.click()
  const enInput = enPage.getByTestId('session-search-input')
  expect(await enInput.getAttribute('placeholder')).toBe('Search in session…')
  expect(await enPage.getByTestId('session-search-prev').getAttribute('aria-label')).toBe('Previous match')
  expect(await enPage.getByTestId('session-search-next').getAttribute('aria-label')).toBe('Next match')
  expect(await enPage.getByTestId('session-search-close').getAttribute('aria-label')).toBe('Close search')
  await enInput.fill('missing-en-term')
  await expect.poll(() => enPage.getByTestId('session-search-empty').textContent()).toBe('No matches found')
  expect(enErrors).toEqual([])
  await enContext.close()
})
