import { registerHooks } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold } from '../../../deepseek-harness/apps/web/tests/scaffold.ts'
import { finishFirstRunGuide } from '../installed-ui-checks.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const artifacts = join(root, 'artifacts/first-run-guide')

async function waitForPassSettled(page) {
  await page.waitForFunction(() => {
    const card = document.querySelector('[data-testid="guide-card"]')
    if (!card) return false
    const current = card.style.transform
    const prev = card.dataset.lastObservedTransform
    card.dataset.lastObservedTransform = current
    return Boolean(current) && current === prev
  }, undefined, { polling: 180, timeout: 6000 })
}

it('walks through the 3D partner pass onboarding, tests drag/flip/preferences/persistence/reopen/legacy states, and captures screenshots', async () => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
  } })
  onTestFinished(() => hooks.deregister())
  const scaffold = await launchWebScaffold({
    profile: { hmr: false, packages: [{ dir: join(root, 'plugins/tpcowork-ui'), enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch({ executablePath: process.env.TPCOWORK_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  onTestFinished(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, locale: 'zh-CN' })
  onTestFinished(() => context.close())
  await context.addInitScript(() => {
    window.dshDesktop = { tpcoworkHub: {
      state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'setup-fixture', username: 'fixture' } }),
      subscribe: () => () => {},
    } }
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const errors = []
  const externalRequests = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', req => {
    const url = req.url()
    if (/^https?:\/\//i.test(url) && !url.startsWith(new URL(scaffold.authenticatedUrl).origin)) {
      externalRequests.push(url)
    }
  })
  await mkdir(artifacts, { recursive: true })
  await page.goto(scaffold.authenticatedUrl)

  const assertStartButtonLayout = async (expectedLabel) => {
    const metrics = await guide.evaluate((el, label) => {
      const btn = el.querySelector('[data-testid="guide-start"]')
      const span = btn?.querySelector('span')
      if (!btn || !span) return null
      const btnRect = btn.getBoundingClientRect()
      const elRect = el.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(span)
      const textRects = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0)
      return {
        text: span.textContent?.trim(),
        expectedLabel: label,
        singleLine: textRects.length === 1,
        noClip: btn.scrollWidth <= btn.clientWidth + 1 && span.scrollWidth <= span.clientWidth + 1,
        withinViewport: btnRect.left >= elRect.left - 1 && btnRect.right <= elRect.right + 1,
        centered: Math.abs((btnRect.left + btnRect.right) / 2 - (elRect.left + elRect.right) / 2) <= 2,
      }
    }, expectedLabel)
    expect(metrics).toEqual({
      text: expectedLabel,
      expectedLabel,
      singleLine: true,
      noClip: true,
      withinViewport: true,
      centered: true,
    })
  }

  const guide = page.locator('.tpcowork-guide[role="dialog"]')
  await guide.waitFor()
  expect(await guide.getAttribute('aria-label')).toBe('设置 TP Cowork')
  expect(await guide.getAttribute('data-guide-side')).toBe('front')

  // Verify bundled portrait image loads locally with full dimensions and no broken images.
  const portraitMetrics = await guide.getByTestId('guide-portrait').evaluate(img => ({
    src: img.getAttribute('src') ?? '',
    complete: img.complete,
    naturalWidth: img.naturalWidth,
    naturalHeight: img.naturalHeight,
  }))
  expect(portraitMetrics.src.startsWith('data:image/webp;base64,')).toBe(true)
  expect(portraitMetrics.complete).toBe(true)
  expect(portraitMetrics.naturalWidth).toBe(1254)
  expect(portraitMetrics.naturalHeight).toBe(1254)

  // Verify lanyard hardware and card rim canvases drew visible pixels and settled to idle.
  await waitForPassSettled(page)
  const canvasPixels = await guide.evaluate(el => {
    const countAlpha = selector => {
      const canvas = el.querySelector(selector)
      const ctx = canvas?.getContext('2d')
      if (!canvas || !ctx) return 0
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let nonZero = 0
      for (let i = 3; i < data.length; i += 16) if (data[i] > 0) nonZero++
      return nonZero
    }
    return { hardware: countAlpha('[data-testid="guide-hardware"]'), rim: countAlpha('[data-testid="guide-rim"]') }
  })
  expect(canvasPixels.hardware).toBeGreaterThan(200)
  expect(canvasPixels.rim).toBeGreaterThan(50)

  const shot = async name => {
    await waitForPassSettled(page)
    await page.screenshot({ path: join(artifacts, `${name}.png`) })
  }

  // Front face content check, offline backdrop verification, & light screenshot.
  expect(await guide.getByTestId('guide-card-front').innerText()).toContain('TP Cowork')
  expect(await guide.getByTestId('guide-card-front').innerText()).toContain('你的 AI 办公搭档')
  expect(await guide.getByTestId('guide-card-front').innerText()).not.toContain('工作过程')
  expect(await guide.locator('.tpcowork-pass-fluke, #tpcowork-pass-foil, #tpcowork-pass-foiledge').count()).toBe(0)
  expect(await guide.getByTestId('guide-watermark').innerText()).toBe('TP Cowork')
  expect(await guide.evaluate(el => el.textContent ?? '')).not.toMatch(/gemini/i)
  await assertStartButtonLayout('和 TP Cowork 开工')
  await shot('1-front-light-zh')

  // Drag the badge horizontally and verify transform moves during drag and settles back afterward.
  const frontBox = await guide.getByTestId('guide-card-front').boundingBox()
  expect(frontBox).toBeTruthy()
  const restTransform = await guide.getByTestId('guide-card').evaluate(el => el.style.transform)
  await page.mouse.move(frontBox.x + frontBox.width * 0.5, frontBox.y + frontBox.height * 0.5)
  await page.mouse.down()
  await page.mouse.move(frontBox.x + frontBox.width * 0.5 + 110, frontBox.y + frontBox.height * 0.5 - 24, { steps: 10 })
  await page.waitForTimeout(80)
  const draggedTransform = await guide.getByTestId('guide-card').evaluate(el => el.style.transform)
  expect(draggedTransform).not.toBe(restTransform)
  await page.mouse.up()
  await waitForPassSettled(page)
  expect(await guide.getAttribute('data-guide-side')).toBe('front')

  // Edge drag across center flips the badge to the back face.
  const postDragBox = await guide.getByTestId('guide-card-front').boundingBox()
  await page.mouse.move(postDragBox.x + postDragBox.width * 0.9, postDragBox.y + postDragBox.height * 0.52)
  await page.mouse.down()
  await page.mouse.move(postDragBox.x + postDragBox.width * 0.08, postDragBox.y + postDragBox.height * 0.52, { steps: 14 })
  await page.mouse.up()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await waitForPassSettled(page)

  // Back face has only Language, Theme, and Text size; work process is untouched.
  const saved = ns => scaffold.ctx.settings.describe().find(row => row.ns === ns)?.value ?? {}
  const initialTranscriptView = saved('ui-chat').transcriptView
  expect(await guide.locator('.tpcowork-pass-prefs fieldset').count()).toBe(3)
  expect(await guide.getByRole('heading', { name: '搭档偏好' }).isVisible()).toBe(true)
  expect(await guide.locator('[data-testid="guide-font-size-value"], .tpcowork-pass-pts, .tpcowork-pass-sizes').count()).toBe(0)
  expect(await guide.getByTestId('guide-card-back').innerText()).not.toMatch(/\b\d+\s*px\b/i)
  const optionFontSizes = await guide.evaluate(el => {
    const read = selector => [...el.querySelectorAll(selector)].map(node => getComputedStyle(node).fontSize)
    return {
      language: read('input[name="tpcowork-guide-language"] + span'),
      theme: read('input[name="tpcowork-guide-theme"] + span'),
      font: read('input[name="tpcowork-guide-font"] + span'),
    }
  })
  expect(optionFontSizes.font).toHaveLength(3)
  expect(new Set(optionFontSizes.font).size).toBe(1)
  expect(optionFontSizes.font[0]).toBe(optionFontSizes.theme[0])
  expect(optionFontSizes.font[0]).toBe(optionFontSizes.language[0])
  await shot('2-back-light-zh')

  // Switch language to English while staying on the back face.
  const languages = await guide.locator('input[name="tpcowork-guide-language"]').evaluateAll(inputs => inputs.map(input => input.value))
  const english = languages.find(id => id.startsWith('en'))
  const chinese = languages.find(id => id.startsWith('zh'))
  expect(languages).toContain('system')
  await guide.locator(`input[name="tpcowork-guide-language"][value="${english}"]`).check()
  await expect.poll(() => guide.getByRole('heading', { level: 2 }).textContent()).toBe('Preferences')
  expect(await guide.getAttribute('data-guide-side')).toBe('back')
  await shot('3-back-light-en')

  // Flip to front in English to verify copy & capture screenshot, then flip back.
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  expect(await guide.getByTestId('guide-card-front').innerText()).toContain('Your AI coworker')
  await assertStartButtonLayout('Start with TP Cowork')
  await shot('4-front-light-en')

  // Flip to back via keyboard on the front card button.
  await guide.getByTestId('guide-card-front').focus()
  await page.keyboard.press('Enter')
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await waitForPassSettled(page)

  // Switch back to Chinese, select Dark theme and 16px max text size, staying on the back face.
  await guide.locator(`input[name="tpcowork-guide-language"][value="${chinese}"]`).check()
  await expect.poll(() => guide.getByRole('heading', { level: 2 }).textContent()).toBe('搭档偏好')
  expect(await guide.getAttribute('data-guide-side')).toBe('back')

  await guide.locator('input[name="tpcowork-guide-theme"][value="dark"]').check()
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  expect(await guide.getAttribute('data-theme-resolved')).toBe('dark')
  expect(await guide.getAttribute('data-guide-side')).toBe('back')

  const startSizeBefore = await guide.getByTestId('guide-start').evaluate(el => parseFloat(getComputedStyle(el).fontSize))
  await guide.locator('input[name="tpcowork-guide-font"][value="16"]').check()
  await page.waitForFunction(() => document.body.style.getPropertyValue('--dsh-content-font-size') === '16px')
  expect(await guide.getByTestId('guide-card-back').innerText()).not.toMatch(/\b\d+\s*px\b/i)
  const fontSizesAt16 = await guide.locator('input[name="tpcowork-guide-font"] + span').evaluateAll(
    nodes => nodes.map(node => getComputedStyle(node).fontSize),
  )
  expect(new Set(fontSizesAt16).size).toBe(1)
  const startSizeAfter = await guide.getByTestId('guide-start').evaluate(el => parseFloat(getComputedStyle(el).fontSize))
  expect(startSizeAfter).toBeGreaterThan(startSizeBefore)
  expect(await guide.getAttribute('data-guide-side')).toBe('back')
  await shot('5-back-dark-zh-16px')

  // Flip to front via Escape key in dark 16px mode.
  await page.keyboard.press('Escape')
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  await assertStartButtonLayout('和 TP Cowork 开工')
  await shot('6-front-dark-zh-16px')

  // Also verify English at max 16px text size on both back and front without clipping.
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await guide.locator(`input[name="tpcowork-guide-language"][value="${english}"]`).check()
  await expect.poll(() => guide.getByRole('heading', { level: 2 }).textContent()).toBe('Preferences')
  await shot('6b-back-dark-en-16px')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  await assertStartButtonLayout('Start with TP Cowork')
  await shot('6c-front-dark-en-16px')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await guide.locator(`input[name="tpcowork-guide-language"][value="${chinese}"]`).check()
  await expect.poll(() => guide.getByRole('heading', { level: 2 }).textContent()).toBe('搭档偏好')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')

  // Verify small/narrow window fits cleanly without horizontal overflow or clipped primary actions.
  await page.setViewportSize({ width: 720, height: 600 })
  await waitForPassSettled(page)
  const smallMetrics = await guide.evaluate(el => {
    const startRect = el.querySelector('[data-testid="guide-start"]')?.getBoundingClientRect()
    const flipRect = el.querySelector('[data-testid="guide-flip"]')?.getBoundingClientRect()
    return {
      noHorizontalOverflow: el.scrollWidth <= el.clientWidth,
      startVisible: Boolean(startRect && startRect.bottom <= window.innerHeight + 2),
      flipVisible: Boolean(flipRect && flipRect.bottom <= window.innerHeight + 2),
    }
  })
  expect(smallMetrics).toEqual({ noHorizontalOverflow: true, startVisible: true, flipVisible: true })
  await assertStartButtonLayout('和 TP Cowork 开工')
  await shot('7-front-dark-small-720x600')

  await page.setViewportSize({ width: 420, height: 680 })
  await waitForPassSettled(page)
  expect(await guide.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await assertStartButtonLayout('和 TP Cowork 开工')
  await shot('8a-front-dark-narrow-420x680')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await shot('8-back-dark-narrow-420x680')

  // Restore standard viewport, ensure work process & developer mode were untouched, then finish.
  await page.setViewportSize({ width: 1280, height: 820 })
  expect(saved('ui-chat').transcriptView).toBe(initialTranscriptView)
  expect(saved('ui-settings').enabled).toBe(false)
  await guide.getByTestId('guide-start').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v1'))).toBe('done')

  // Reload goes straight into the real workspace with persisted dark theme and 16px font size.
  await page.reload()
  await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  expect(await guide.count()).toBe(0)
  expect(await page.evaluate(() => [
    document.body.hasAttribute('data-ds-dark-theme'),
    document.body.style.getPropertyValue('--dsh-content-font-size'),
  ])).toEqual([true, '16px'])

  // Reopen from General settings, verify front face resets and saved choices remain on back, then Skip.
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('button', { name: '通用设置', exact: true }).click()
  await settings.getByRole('button', { name: '重新打开', exact: true }).click()
  await guide.waitFor()
  expect(await guide.getAttribute('data-guide-side')).toBe('front')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  expect(await guide.locator('input[name="tpcowork-guide-theme"][value="dark"]').isChecked()).toBe(true)
  expect(await guide.locator('input[name="tpcowork-guide-font"][value="16"]').isChecked()).toBe(true)
  // Switch language to follow system and verify it persists after Skip.
  await guide.locator('input[name="tpcowork-guide-language"][value="system"]').check()
  expect(await guide.getAttribute('data-guide-side')).toBe('back')
  await guide.getByTestId('guide-skip').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => [
    localStorage.getItem('tpcowork.first-run-guide.v1'),
    localStorage.getItem('tpcowork-locale-system'),
  ])).toEqual(['skipped', 'true'])

  // Legacy incomplete storage state safely opens the partner pass and supports reduced motion.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.evaluate(() => localStorage.setItem('tpcowork.first-run-guide.v1', 'purpose'))
  await page.reload()
  await guide.waitFor()
  await guide.getByTestId('guide-flip').click()
  expect(await guide.getAttribute('data-guide-side')).toBe('back')
  await guide.getByTestId('guide-start').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v1'))).toBe('done')

  expect(externalRequests).toEqual([])
  expect(errors).toEqual([])
})

it('coexists with LoginGate, stops idle animation frames once settled, and dismisses via installed-ui checks in EN and ZH', async () => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, context)
  } })
  onTestFinished(() => hooks.deregister())
  const scaffold = await launchWebScaffold({
    profile: { hmr: false, packages: [{ dir: join(root, 'plugins/tpcowork-ui'), enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch({ executablePath: process.env.TPCOWORK_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  onTestFinished(() => browser.close())

  for (const locale of ['en-US', 'zh-CN']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, locale })
    onTestFinished(() => context.close())
    await context.addInitScript(() => {
      const listeners = new Set()
      let signedIn = false
      const state = () => ({
        status: signedIn ? 'signed_in' : 'signed_out',
        phase: 'idle',
        ...(signedIn ? { user: { id: 'login-coexist-fixture', username: 'fixture' } } : {}),
      })
      window.dshDesktop = { tpcoworkHub: {
        state: async () => state(),
        subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
      } }
      window.__signInForGuideTest = () => {
        signedIn = true
        for (const listener of listeners) listener(state())
      }
    })
    const page = await context.newPage()
    page.setDefaultTimeout(20000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(scaffold.authenticatedUrl)

    // LoginGate blocks workspace and Partner Pass until authenticated.
    await page.getByRole('dialog', { name: locale === 'en-US' ? 'Welcome to TP Cowork' : '欢迎来到 TP Cowork' }).waitFor()
    await finishFirstRunGuide(page)
    expect(await page.evaluate(() => Boolean(document.querySelector('#root')?.closest('[hidden][inert]')))).toBe(true)

    // After sign-in, Partner Pass appears, settles, and stops scheduling rAF while idle.
    await page.evaluate(() => window.__signInForGuideTest())
    const guide = page.locator('.tpcowork-guide[role="dialog"]')
    await guide.waitFor()
    expect(await guide.getAttribute('aria-label')).toBe(locale === 'en-US' ? 'Set up TP Cowork' : '设置 TP Cowork')
    await waitForPassSettled(page)

    // Verify zero rAF spin after settling.
    const idleFrames = await page.evaluate(async () => {
      let count = 0
      const orig = window.requestAnimationFrame
      window.requestAnimationFrame = cb => {
        count++
        return orig.call(window, cb)
      }
      await new Promise(resolve => setTimeout(resolve, 450))
      window.requestAnimationFrame = orig
      return count
    })
    expect(idleFrames).toBe(0)

    // Verify Windows titlebar offset leaves caption strip uncovered.
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-windows-titlebar', '')
      document.documentElement.style.setProperty('--dsh-frame-chrome-top', '40px')
    })
    expect((await guide.boundingBox())?.y).toBe(40)
    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-windows-titlebar')
      document.documentElement.style.removeProperty('--dsh-frame-chrome-top')
    })

    // Dismiss via the shared installer helper and verify persistence across reload.
    await finishFirstRunGuide(page)
    expect(await guide.count()).toBe(0)
    expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v1'))).toBe('skipped')
    expect(errors).toEqual([])
    await context.close()
  }
})
