import { registerHooks } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold } from '../../../deepseek-harness/apps/web/tests/scaffold.ts'
import { finishFirstRunGuide } from '../installed-ui-checks.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const artifacts = process.env.TPCOWORK_GUIDE_SCREENSHOT_DIR || join(root, 'artifacts/first-run-guide')

async function waitForPassSettled(page) {
  await page.waitForFunction(() => {
    if (document.getElementById('dsh-startup') && !document.body.classList.contains('dsh-startup-ready')) {
      return false
    }
    const card = document.querySelector('[data-testid="guide-card"]')
    if (!card) return false
    const current = card.style.transform
    const prev = card.dataset.lastObservedTransform
    card.dataset.lastObservedTransform = current
    return Boolean(current) && current === prev
  }, undefined, { polling: 180, timeout: 12000 })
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
    const readZoom = () => {
      const saved = Number(localStorage.getItem('__tpcowork_test_zoom_level'))
      return Number.isFinite(saved) ? saved : 0
    }
    const writeZoom = level => localStorage.setItem('__tpcowork_test_zoom_level', String(level))
    window.dshDesktop = {
      tpcoworkHub: {
        state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'setup-fixture', username: 'fixture' } }),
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

  const assertStartButtonLayout = async (expectedLabel, expectedCta, targetGuide = guide) => {
    const metrics = await targetGuide.evaluate((el, args) => {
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
        expectedLabel: args.label,
        cta: btn.getAttribute('data-guide-cta'),
        expectedCta: args.cta,
        singleLine: textRects.length === 1,
        noClip: btn.scrollWidth <= btn.clientWidth + 1 && span.scrollWidth <= span.clientWidth + 1,
        withinViewport: btnRect.left >= elRect.left - 1 && btnRect.right <= elRect.right + 1,
        centered: Math.abs((btnRect.left + btnRect.right) / 2 - (elRect.left + elRect.right) / 2) <= 2,
      }
    }, { label: expectedLabel, cta: expectedCta })
    expect(metrics).toEqual({
      text: expectedLabel,
      expectedLabel,
      cta: expectedCta,
      expectedCta,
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

  const assertBackLayout = async expectedRole => {
    await waitForPassSettled(page)
    const metrics = await guide.evaluate((el, role) => {
      const back = el.querySelector('[data-testid="guide-card-back"]')
      if (!back) return null
      const backRect = back.getBoundingClientRect()
      const eyeRect = back.querySelector('.tpcowork-pass-eye')?.getBoundingClientRect()
      const brandRect = back.querySelector('.tpcowork-pass-back-brand')?.getBoundingClientRect()
      const editionRect = back.querySelector('.tpcowork-pass-back-edition')?.getBoundingClientRect()
      const footer = back.querySelector('.tpcowork-pass-back-footer')
      const footerRect = footer?.getBoundingClientRect()
      const lastFs = back.querySelector('.tpcowork-pass-prefs fieldset:last-of-type')
      const lastFsRect = lastFs?.getBoundingClientRect()
      const decorSelectors = [
        '.tpcowork-pass-back-prism',
        '.tpcowork-pass-back-art',
        '.tpcowork-pass-back-top',
        '.tpcowork-pass-back-footer',
        '.tpcowork-pass-back-gloss',
      ]
      const decorAudit = decorSelectors.map(sel => {
        const node = back.querySelector(sel)
        return {
          sel,
          exists: Boolean(node),
          ariaHidden: node?.getAttribute('aria-hidden') === 'true',
          pointerNone: node ? getComputedStyle(node).pointerEvents === 'none' : false,
        }
      })
      const truncatedOptions = [...back.querySelectorAll('.tpcowork-pass-options span')]
        .filter(span => span.scrollWidth > span.clientWidth + 1)
        .map(span => span.textContent?.trim())
      const roleEl = back.querySelector('.tpcowork-pass-back-role')
      const serialEl = back.querySelector('.tpcowork-pass-back-serial')
      return {
        decorValid: decorAudit.every(item => item.exists && item.ariaHidden && item.pointerNone),
        noLegacyOceanSilk: back.querySelector('.tpcowork-pass-back-dash, .tpcowork-pass-back-chip, .tpcowork-pass-back-star, .tpcowork-pass-back-watermark') === null,
        hasWaterlineArtwork: Boolean(
          back.querySelectorAll('.tpcowork-pass-back-orbit').length === 2
          && back.querySelectorAll('.tpcowork-pass-back-wave').length === 6
          && back.querySelector('.tpcowork-pass-back-edition i')
          && back.querySelector('.tpcowork-pass-back-barcode')
          && back.querySelector('.tpcowork-pass-back-stamp-ring'),
        ),
        role: roleEl?.textContent?.trim(),
        expectedRole: role,
        serial: serialEl?.textContent?.trim(),
        clearOfSlot: Boolean(eyeRect && brandRect && editionRect && brandRect.right < eyeRect.left - 4 && editionRect.left > eyeRect.right + 4),
        noCardOverflow: back.scrollHeight <= back.clientHeight + 1 && back.scrollWidth <= back.clientWidth + 1,
        noOptionTruncate: truncatedOptions.length === 0,
        noFooterOverlap: Boolean(lastFsRect && footerRect && lastFsRect.bottom <= footerRect.top - 4),
        footerInside: Boolean(footerRect && footerRect.bottom <= backRect.bottom + 1 && footerRect.right <= backRect.right + 1),
        noFooterClip: Boolean(roleEl && serialEl && roleEl.scrollWidth <= roleEl.clientWidth + 1 && serialEl.scrollWidth <= serialEl.clientWidth + 1),
      }
    }, expectedRole)
    expect(metrics).toEqual({
      decorValid: true,
      noLegacyOceanSilk: true,
      hasWaterlineArtwork: true,
      role: expectedRole,
      expectedRole,
      serial: 'CREW PASS · TP—001',
      clearOfSlot: true,
      noCardOverflow: true,
      noOptionTruncate: true,
      noFooterOverlap: true,
      footerInside: true,
      noFooterClip: true,
    })
  }

  const shot = async name => {
    await waitForPassSettled(page)
    await page.screenshot({ path: join(artifacts, `${name}.png`) })
  }

  // Front face content check, offline backdrop verification, initial customize CTA, & light screenshots.
  expect(await guide.getByTestId('guide-card-front').innerText()).toContain('TP Cowork')
  expect(await guide.getByTestId('guide-card-front').innerText()).toContain('你的 AI 办公搭档')
  expect(await guide.getByTestId('guide-card-front').innerText()).not.toContain('工作过程')
  expect(await guide.locator('.tpcowork-pass-fluke, #tpcowork-pass-foil, #tpcowork-pass-foiledge').count()).toBe(0)
  expect(await guide.getByTestId('guide-watermark').innerText()).toBe('TP Cowork')
  expect(await guide.evaluate(el => el.textContent ?? '')).not.toMatch(/gemini/i)
  await assertStartButtonLayout('配置 TP Cowork 偏好', 'customize')
  const initialBtnWidth = (await guide.getByTestId('guide-start').boundingBox())?.width ?? 0
  await shot('1-front-light-zh-initial')

  // Verify narrow viewport (420x680) on initial front keeps "配置 TP Cowork 偏好" single-line, centered, unclipped.
  await page.setViewportSize({ width: 420, height: 680 })
  await waitForPassSettled(page)
  expect(await guide.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await assertStartButtonLayout('配置 TP Cowork 偏好', 'customize')
  await shot('narrow-420x680-front-light-zh-initial')
  await page.setViewportSize({ width: 1280, height: 820 })
  await waitForPassSettled(page)

  // Verify darwin -webkit-app-region drag/no-drag split, no native dragstart, and hit-testing across card, portrait, slot ring, and lanyard.
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-platform', 'darwin')
    window.__passDragEvents = []
    document.querySelector('[data-testid="guide-stage"]')?.addEventListener('dragstart', e => {
      window.__passDragEvents.push({ defaultPrevented: e.defaultPrevented })
    })
  })
  const hitAudit = await guide.evaluate(el => {
    const front = el.querySelector('[data-testid="guide-card-front"]').getBoundingClientRect()
    const grip = el.querySelector('[data-testid="guide-grip"]').getBoundingClientRect()
    const dragEl = el.querySelector('.tpcowork-guide-drag')
    const dragStrip = dragEl.getBoundingClientRect()
    const stage = el.querySelector('[data-testid="guide-stage"]')
    const actions = el.querySelector('.tpcowork-pass-actions')
    const header = el.querySelector('.tpcowork-pass-header')
    const intro = el.querySelector('.tpcowork-pass-intro')
    const check = (name, x, y) => {
      const hit = document.elementFromPoint(x, y)
      const cs = hit ? getComputedStyle(hit) : null
      return {
        name,
        isGrip: hit?.getAttribute('data-testid') === 'guide-grip',
        isFront: hit?.getAttribute('data-testid') === 'guide-card-front',
        noDrag: cs?.getPropertyValue('-webkit-app-region') === 'no-drag',
      }
    }
    return {
      portaledToBody: el.parentElement === document.body,
      guideZIndex: Number(getComputedStyle(el).zIndex),
      stageNoDrag: getComputedStyle(stage).getPropertyValue('-webkit-app-region') === 'no-drag',
      actionsNoDrag: getComputedStyle(actions).getPropertyValue('-webkit-app-region') === 'no-drag',
      dragRegion: getComputedStyle(dragEl).getPropertyValue('-webkit-app-region'),
      dragZIndex: Number(getComputedStyle(dragEl).zIndex),
      introZIndex: Number(getComputedStyle(intro).zIndex),
      headerZIndex: Number(getComputedStyle(header).zIndex),
      headerTop: header.getBoundingClientRect().top,
      hwPointerNone: getComputedStyle(el.querySelector('[data-testid="guide-hardware"]')).pointerEvents === 'none',
      rimPointerNone: getComputedStyle(el.querySelector('[data-testid="guide-rim"]')).pointerEvents === 'none',
      dragStripTop: dragStrip.top,
      checks: [
        check('lanyard', grip.left + grip.width / 2, 60),
        check('slot-hole', front.left + front.width / 2, front.top + 20),
        check('portrait-center', front.left + front.width / 2, front.top + front.height * 0.36),
        check('lower-text', front.left + front.width / 2, front.top + front.height * 0.8),
      ],
    }
  })
  expect(hitAudit.portaledToBody).toBe(true)
  expect(hitAudit.guideZIndex).toBe(1150)
  expect(hitAudit.actionsNoDrag).toBe(true)
  expect(hitAudit.dragRegion).toBe('drag')
  expect(hitAudit.dragZIndex).toBe(3)
  expect(hitAudit.introZIndex).toBe(2)
  expect(hitAudit.headerZIndex).toBe(4)
  expect(hitAudit.headerTop).toBe(16)
  expect(hitAudit.dragStripTop).toBe(0)
  expect(hitAudit.hwPointerNone).toBe(true)
  expect(hitAudit.rimPointerNone).toBe(true)
  expect(hitAudit.checks).toEqual([
    { name: 'lanyard', isGrip: true, isFront: false, noDrag: true },
    { name: 'slot-hole', isGrip: true, isFront: false, noDrag: true },
    { name: 'portrait-center', isGrip: false, isFront: true, noDrag: true },
    { name: 'lower-text', isGrip: false, isFront: true, noDrag: true },
  ])
  await page.evaluate(() => { document.documentElement.removeAttribute('data-platform') })

  // Drag the badge downward from the pet portrait center to stretch the elastic lanyard, hold, then release and verify real upward rebound overshoot.
  const frontBox = await guide.getByTestId('guide-card-front').boundingBox()
  expect(frontBox).toBeTruthy()
  const stage = guide.getByTestId('guide-stage')
  const restTransform = await guide.getByTestId('guide-card').evaluate(el => el.style.transform)
  const restHangY = Number(await stage.getAttribute('data-pass-hang-y'))
  await page.mouse.move(frontBox.x + frontBox.width * 0.5, frontBox.y + frontBox.height * 0.36)
  await page.mouse.down()
  await page.mouse.move(frontBox.x + frontBox.width * 0.5, frontBox.y + frontBox.height * 0.36 + 165, { steps: 12 })
  await expect.poll(async () => Number(await stage.getAttribute('data-pass-hang-y')) - restHangY, { timeout: 2500 }).toBeGreaterThan(75)
  const stretchedTransform = await guide.getByTestId('guide-card').evaluate(el => el.style.transform)
  expect(stretchedTransform).not.toBe(restTransform)
  await page.mouse.up()
  // Track minimum hangY across the next ~650ms to assert real upward spring bounce past rest.
  const reboundMetrics = await page.evaluate(async () => {
    const stageEl = document.querySelector('[data-testid="guide-stage"]')
    const start = performance.now()
    let minY = Infinity
    let maxAfterBounce = -Infinity
    let sawPeak = false
    while (performance.now() - start < 700) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const y = Number(stageEl?.getAttribute('data-pass-hang-y'))
      if (Number.isFinite(y)) {
        if (y < minY) minY = y
        if (y < 90) sawPeak = true
        if (sawPeak && y > maxAfterBounce) maxAfterBounce = y
      }
    }
    return { minY, maxAfterBounce }
  })
  expect(reboundMetrics.minY).toBeLessThan(restHangY - 25)
  await waitForPassSettled(page)
  expect(await guide.getAttribute('data-guide-side')).toBe('front')

  // Drag from the lower text area, the cutout slot ring, and the lanyard strap body.
  const textBox = await guide.getByTestId('guide-card-front').boundingBox()
  await page.mouse.move(textBox.x + textBox.width * 0.5, textBox.y + textBox.height * 0.8)
  await page.mouse.down()
  await page.mouse.move(textBox.x + textBox.width * 0.5, textBox.y + textBox.height * 0.8 + 140, { steps: 10 })
  await expect.poll(async () => Number(await stage.getAttribute('data-pass-hang-y')) - restHangY, { timeout: 2500 }).toBeGreaterThan(60)
  await page.mouse.up()
  await waitForPassSettled(page)
  expect(await guide.getAttribute('data-guide-side')).toBe('front')

  const slotBox = await guide.getByTestId('guide-card-front').boundingBox()
  await page.mouse.move(slotBox.x + slotBox.width * 0.5, slotBox.y + 20)
  await page.mouse.down()
  await page.mouse.move(slotBox.x + slotBox.width * 0.5 + 90, slotBox.y + 110, { steps: 10 })
  await expect.poll(async () => Math.hypot(
    Number(await stage.getAttribute('data-pass-hang-x')),
    Number(await stage.getAttribute('data-pass-hang-y')) - restHangY,
  ), { timeout: 2500 }).toBeGreaterThan(50)
  await page.mouse.up()
  await waitForPassSettled(page)
  expect(await guide.getAttribute('data-guide-side')).toBe('front')

  const gripBox = await guide.getByTestId('guide-grip').boundingBox()
  await page.mouse.move(gripBox.x + gripBox.width * 0.5, gripBox.y + 60)
  await page.mouse.down()
  await page.mouse.move(gripBox.x + gripBox.width * 0.5 + 90, gripBox.y + 150, { steps: 10 })
  await expect.poll(async () => Math.hypot(
    Number(await stage.getAttribute('data-pass-hang-x')),
    Number(await stage.getAttribute('data-pass-hang-y')) - restHangY,
  ), { timeout: 2500 }).toBeGreaterThan(50)
  await page.mouse.up()
  await waitForPassSettled(page)
  expect(await guide.getAttribute('data-guide-side')).toBe('front')
  expect(await page.evaluate(() => window.__passDragEvents)).toEqual([])

  // Drag the badge diagonally sideways and verify transform moves and settles cleanly.
  const sideBox = await guide.getByTestId('guide-card-front').boundingBox()
  expect(sideBox).toBeTruthy()
  await page.mouse.move(sideBox.x + sideBox.width * 0.5, sideBox.y + sideBox.height * 0.5)
  await page.mouse.down()
  await page.mouse.move(sideBox.x + sideBox.width * 0.5 + 150, sideBox.y + sideBox.height * 0.5 + 32, { steps: 10 })
  await expect.poll(async () => Math.abs(Number(await stage.getAttribute('data-pass-hang-x'))), { timeout: 2500 }).toBeGreaterThan(60)
  const draggedTransform = await guide.getByTestId('guide-card').evaluate(el => el.style.transform)
  expect(draggedTransform).not.toBe(restTransform)
  await page.mouse.up()
  await waitForPassSettled(page)
  expect(await guide.getAttribute('data-guide-side')).toBe('front')

  // Clicking primary "配置 TP Cowork 偏好" CTA does NOT close guide, injects torque & twists the lanyard
  // through 65°-115° with visible strap width pinch, settles near 180° on back, and switches CTA to "和 TP Cowork 开工".
  const measureStrapMidWidth = async () => guide.evaluate(el => {
    const canvas = el.querySelector('[data-testid="guide-hardware"]')
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return 0
    const rowY = Math.round(62 * (canvas.height / 360))
    const data = ctx.getImageData(0, rowY, canvas.width, 1).data
    let first = -1
    let last = -1
    for (let x = 0; x < canvas.width; x++) {
      if (data[x * 4 + 3] > 200) {
        if (first < 0) first = x
        last = x
      }
    }
    return first < 0 ? 0 : (last - first) / (canvas.width / 680)
  })
  const restStrapWidth = await measureStrapMidWidth()
  expect(restStrapWidth).toBeGreaterThan(36)
  await guide.getByTestId('guide-start').click()
  const flipSample = await page.evaluate(async () => {
    const stageEl = document.querySelector('[data-testid="guide-stage"]')
    const canvas = document.querySelector('[data-testid="guide-hardware"]')
    const ctx = canvas?.getContext('2d')
    const start = performance.now()
    let sawMid = false
    let minWidthAtMid = Infinity
    let midTwist = 0
    while (performance.now() - start < 900) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const deg = Math.abs(Number(stageEl?.getAttribute('data-pass-twist-deg')))
      if (deg >= 65 && deg <= 115 && canvas && ctx) {
        sawMid = true
        midTwist = deg
        // Sample the middle region of the strap to find the narrowest twisted pinch point.
        for (const cssY of [48, 56, 64, 72, 80, 88]) {
          const rowY = Math.round(cssY * (canvas.height / 360))
          const data = ctx.getImageData(0, rowY, canvas.width, 1).data
          let first = -1
          let last = -1
          for (let x = 0; x < canvas.width; x++) {
            if (data[x * 4 + 3] > 200) {
              if (first < 0) first = x
              last = x
            }
          }
          if (first >= 0) {
            const w = (last - first) / (canvas.width / 680)
            if (w < minWidthAtMid) minWidthAtMid = w
          }
        }
      }
    }
    return { sawMid, midTwist, minWidthAtMid }
  })
  expect(flipSample.sawMid).toBe(true)
  expect(flipSample.minWidthAtMid).toBeLessThan(restStrapWidth * 0.65)
  expect(await guide.isVisible()).toBe(true)
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2'))).toBeNull()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await waitForPassSettled(page)
  expect(Math.abs(Number(await stage.getAttribute('data-pass-twist-deg')))).toBeGreaterThan(175)
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  const flippedBtnWidth = (await guide.getByTestId('guide-start').boundingBox())?.width ?? 0
  expect(Math.abs(flippedBtnWidth - initialBtnWidth)).toBeLessThanOrEqual(16)
  await shot('2-back-light-zh-flipped')

  // Flip back to front: primary CTA MUST stay "和 TP Cowork 开工" (never reverts to customize).
  await guide.getByTestId('guide-flip').click()
  await page.mouse.move(10, 10)
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  await waitForPassSettled(page)
  expect(Math.abs(Number(await stage.getAttribute('data-pass-twist-deg')))).toBeLessThan(5)
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  await shot('2b-front-light-zh-return')

  // Edge drag across center flips the badge to the back face.
  const postDragBox = await guide.getByTestId('guide-card-front').boundingBox()
  await page.mouse.move(postDragBox.x + postDragBox.width * 0.9, postDragBox.y + postDragBox.height * 0.52)
  await page.mouse.down()
  await page.mouse.move(postDragBox.x + postDragBox.width * 0.08, postDragBox.y + postDragBox.height * 0.52, { steps: 16 })
  await page.waitForTimeout(160)
  await page.mouse.up()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await waitForPassSettled(page)

  // Back face has only Language, Theme, and Interface zoom; work process is untouched.
  const saved = ns => scaffold.ctx.settings.describe().find(row => row.ns === ns)?.value ?? {}
  const initialTranscriptView = saved('ui-chat').transcriptView
  expect(await guide.locator('.tpcowork-pass-prefs fieldset').count()).toBe(3)
  expect(await guide.getByRole('heading', { name: '搭档偏好' }).isVisible()).toBe(true)
  expect(await guide.getByTestId('guide-zoom-value').textContent()).toBe('100%')
  expect(await guide.getByTestId('guide-card-back').innerText()).not.toMatch(/\b\d+\s*px\b/i)
  const optionFontSizes = await guide.evaluate(el => {
    const read = selector => [...el.querySelectorAll(selector)].map(node => getComputedStyle(node).fontSize)
    return {
      language: read('input[name="tpcowork-guide-language"] + span'),
      theme: read('input[name="tpcowork-guide-theme"] + span'),
      zoom: read('input[name="tpcowork-guide-zoom"] + span'),
    }
  })
  expect(optionFontSizes.zoom).toHaveLength(3)
  expect(new Set(optionFontSizes.zoom).size).toBe(1)
  expect(optionFontSizes.zoom[0]).toBe(optionFontSizes.theme[0])
  expect(optionFontSizes.zoom[0]).toBe(optionFontSizes.language[0])
  await assertBackLayout('AI 办公搭档')
  await shot('2-back-light-zh')

  // Switch language to English while staying on the back face.
  const languages = await guide.locator('input[name="tpcowork-guide-language"]').evaluateAll(inputs => inputs.map(input => input.value))
  const english = languages.find(id => id.startsWith('en'))
  const chinese = languages.find(id => id.startsWith('zh'))
  expect(languages).toContain('system')
  await guide.locator(`input[name="tpcowork-guide-language"][value="${english}"]`).check()
  await expect.poll(() => guide.getByRole('heading', { level: 2 }).textContent()).toBe('Preferences')
  expect(await guide.getAttribute('data-guide-side')).toBe('back')
  await assertBackLayout('Your AI coworker')
  await shot('3-back-light-en')

  // Flip to front in English to verify copy & capture screenshot, then flip back.
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  expect(await guide.getByTestId('guide-card-front').innerText()).toContain('Your AI coworker')
  await assertStartButtonLayout('Start with TP Cowork', 'start')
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

  await guide.locator('input[name="tpcowork-guide-zoom"][value="1"]').check()
  await expect.poll(() => page.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--tpcowork-zoom')))).toBeCloseTo(1.1)
  expect(await guide.getByTestId('guide-zoom-value').textContent()).toBe('110%')
  expect(await guide.getByTestId('guide-card-back').innerText()).not.toMatch(/\b\d+\s*px\b/i)
  const zoomOptionSizes = await guide.locator('input[name="tpcowork-guide-zoom"] + span').evaluateAll(
    nodes => nodes.map(node => getComputedStyle(node).fontSize),
  )
  expect(new Set(zoomOptionSizes).size).toBe(1)
  expect(await guide.getAttribute('data-guide-side')).toBe('back')
  await assertBackLayout('AI 办公搭档')
  await shot('5-back-dark-zh-zoom-large')

  // Flip to front via Escape key in dark 16px mode.
  await page.keyboard.press('Escape')
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  await shot('6-front-dark-zh-16px')

  // Also verify English at max 16px text size on both back and front without clipping.
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await guide.locator(`input[name="tpcowork-guide-language"][value="${english}"]`).check()
  await expect.poll(() => guide.getByRole('heading', { level: 2 }).textContent()).toBe('Preferences')
  await assertBackLayout('Your AI coworker')
  await shot('6b-back-dark-en-16px')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  await assertStartButtonLayout('Start with TP Cowork', 'start')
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
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  await shot('7-front-dark-small-720x600')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await assertBackLayout('AI 办公搭档')
  await shot('7b-back-dark-small-720x600')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')

  await page.setViewportSize({ width: 420, height: 680 })
  await waitForPassSettled(page)
  expect(await guide.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  await shot('8a-front-dark-narrow-420x680')
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await assertBackLayout('AI 办公搭档')
  await shot('8-back-dark-narrow-420x680')

  // Restore standard viewport, ensure work process & developer mode were untouched, then finish from front.
  await page.setViewportSize({ width: 1280, height: 820 })
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  expect(saved('ui-chat').transcriptView).toBe(initialTranscriptView)
  expect(saved('ui-settings').enabled).toBe(false)
  await guide.getByTestId('guide-start').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2'))).toBe('done')

  // Reload goes straight into the real workspace with persisted dark theme and 110% window zoom.
  await page.reload()
  await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  expect(await guide.count()).toBe(0)
  await expect.poll(() => page.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--tpcowork-zoom')))).toBeCloseTo(1.1)
  expect(await page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)

  // Verify bottom-left account menu immediately displays "大 · 110%" in sync with onboarding.
  await page.getByRole('button', { name: /账号菜单/ }).click()
  expect(await page.getByTestId('account-zoom-summary').textContent()).toBe('大 · 110%')
  await page.keyboard.press('Escape')

  // Reopen from General settings: verify front face & primary CTA reset to "配置 TP Cowork 偏好" in dark mode,
  // then directly tap the 3D badge to flip to back and verify CTA automatically switches to "和 TP Cowork 开工".
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('button', { name: '通用设置', exact: true }).click()
  await settings.getByRole('button', { name: '重新打开', exact: true }).click()
  await guide.waitFor()
  expect(await guide.getAttribute('data-guide-side')).toBe('front')
  expect(await guide.getAttribute('data-theme-resolved')).toBe('dark')
  await assertStartButtonLayout('配置 TP Cowork 偏好', 'customize')
  await shot('9-front-dark-zh-initial')
  const darkFrontBox = await guide.getByTestId('guide-card-front').boundingBox()
  expect(darkFrontBox).toBeTruthy()
  await page.mouse.click(darkFrontBox.x + darkFrontBox.width * 0.5, darkFrontBox.y + darkFrontBox.height * 0.5)
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await waitForPassSettled(page)
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  await shot('10-back-dark-zh-flipped')
  expect(await guide.locator('input[name="tpcowork-guide-theme"][value="dark"]').isChecked()).toBe(true)
  expect(await guide.locator('input[name="tpcowork-guide-zoom"][value="1"]').isChecked()).toBe(true)
  // Switch language to follow system and verify it clears locale.preference in sync with bottom-left account menu.
  await guide.locator('input[name="tpcowork-guide-language"][value="system"]').check()
  await expect.poll(() => saved('locale').preference).toBeUndefined()
  expect(await guide.getAttribute('data-guide-side')).toBe('back')
  await guide.getByTestId('guide-skip').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2'))).toBe('skipped')
  await page.getByRole('button', { name: /账号菜单/ }).click()
  await page.getByRole('menuitem', { name: '界面语言' }).hover()
  await page.getByRole('menuitem', { name: '系统默认' }).waitFor()
  expect(await page.getByRole('menuitem', { name: '系统默认' }).locator('[data-selected="true"]').count()).toBe(1)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')

  // Under reduced motion: (a) initial open skips automatic entry drop with zero rAF,
  // (b) drag-down release rebounds past rest then settles with zero rAF,
  // (c) clicking primary "配置 TP Cowork 偏好" CTA twists through 65°-115° to back (~180°), switches CTA, and stops rAF,
  // (d) flipping back unwinds to front (< 5°), stops rAF, and keeps "和 TP Cowork 开工".
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.evaluate(() => localStorage.setItem('tpcowork.first-run-guide.v2', 'purpose'))
  await page.reload()
  await guide.waitFor()
  const countIdleFrames = async (ms = 300) => page.evaluate(async duration => {
    let count = 0
    const orig = window.requestAnimationFrame
    window.requestAnimationFrame = cb => { count++; return orig.call(window, cb) }
    await new Promise(resolve => setTimeout(resolve, duration))
    window.requestAnimationFrame = orig
    return count
  }, ms)
  const rmStage = guide.getByTestId('guide-stage')
  const rmRestY = Number(await rmStage.getAttribute('data-pass-hang-y'))
  expect(rmRestY).toBeCloseTo(116, 0)
  expect(await countIdleFrames(300)).toBe(0)
  await assertStartButtonLayout('配置 TP Cowork 偏好', 'customize')

  const rmFrontBox = await guide.getByTestId('guide-card-front').boundingBox()
  await page.mouse.move(rmFrontBox.x + rmFrontBox.width * 0.5, rmFrontBox.y + rmFrontBox.height * 0.36)
  await page.mouse.down()
  await page.mouse.move(rmFrontBox.x + rmFrontBox.width * 0.5, rmFrontBox.y + rmFrontBox.height * 0.36 + 165, { steps: 12 })
  await expect.poll(async () => Number(await rmStage.getAttribute('data-pass-hang-y')) - rmRestY, { timeout: 2500 }).toBeGreaterThan(75)
  expect(await guide.evaluate(el => el.classList.contains('tpcowork-guide-dragging'))).toBe(true)
  await page.mouse.up()
  const rmReboundMinY = await page.evaluate(async () => {
    const stageEl = document.querySelector('[data-testid="guide-stage"]')
    const start = performance.now()
    let minY = Infinity
    while (performance.now() - start < 750) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const y = Number(stageEl?.getAttribute('data-pass-hang-y'))
      if (Number.isFinite(y) && y < minY) minY = y
    }
    return minY
  })
  expect(rmReboundMinY).toBeLessThan(rmRestY - 25)
  await waitForPassSettled(page)
  expect(await guide.getAttribute('data-guide-side')).toBe('front')
  expect(Number(await rmStage.getAttribute('data-pass-hang-y'))).toBeCloseTo(116, 0)
  expect(await countIdleFrames(300)).toBe(0)

  await guide.getByTestId('guide-start').click()
  const rmFlipToBackMid = await page.evaluate(async () => {
    const stageEl = document.querySelector('[data-testid="guide-stage"]')
    const start = performance.now()
    let sawMid = false
    while (performance.now() - start < 900) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const deg = Math.abs(Number(stageEl?.getAttribute('data-pass-twist-deg')))
      if (deg >= 65 && deg <= 115) sawMid = true
    }
    return sawMid
  })
  expect(rmFlipToBackMid).toBe(true)
  expect(await guide.isVisible()).toBe(true)
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await waitForPassSettled(page)
  expect(Math.abs(Number(await rmStage.getAttribute('data-pass-twist-deg')))).toBeGreaterThan(175)
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  expect(await countIdleFrames(300)).toBe(0)

  await guide.getByTestId('guide-flip').click()
  const rmFlipToFrontMid = await page.evaluate(async () => {
    const stageEl = document.querySelector('[data-testid="guide-stage"]')
    const start = performance.now()
    let sawMid = false
    while (performance.now() - start < 900) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const deg = Math.abs(Number(stageEl?.getAttribute('data-pass-twist-deg')))
      if (deg >= 65 && deg <= 115) sawMid = true
    }
    return sawMid
  })
  expect(rmFlipToFrontMid).toBe(true)
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  await waitForPassSettled(page)
  expect(Math.abs(Number(await rmStage.getAttribute('data-pass-twist-deg')))).toBeLessThan(5)
  await assertStartButtonLayout('和 TP Cowork 开工', 'start')
  expect(await countIdleFrames(300)).toBe(0)

  await guide.getByTestId('guide-start').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2'))).toBe('done')

  expect(externalRequests).toEqual([])
  expect(errors).toEqual([])
})

it('verifies English two-step primary CTA flow and one-step Skip dismissal from initial front', async () => {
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
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, locale: 'en-US' })
  onTestFinished(() => context.close())
  await context.addInitScript(() => {
    window.dshDesktop = { tpcoworkHub: {
      state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'setup-fixture-en', username: 'fixture-en' } }),
      subscribe: () => () => {},
    } }
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await mkdir(artifacts, { recursive: true })
  await page.goto(scaffold.authenticatedUrl)

  const guide = page.locator('.tpcowork-guide[role="dialog"]')
  await guide.waitFor()
  await waitForPassSettled(page)
  const assertCta = async (expectedLabel, expectedCta) => {
    const metrics = await guide.evaluate((el, args) => {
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
        expectedLabel: args.label,
        cta: btn.getAttribute('data-guide-cta'),
        expectedCta: args.cta,
        singleLine: textRects.length === 1,
        noClip: btn.scrollWidth <= btn.clientWidth + 1 && span.scrollWidth <= span.clientWidth + 1,
        withinViewport: btnRect.left >= elRect.left - 1 && btnRect.right <= elRect.right + 1,
        centered: Math.abs((btnRect.left + btnRect.right) / 2 - (elRect.left + elRect.right) / 2) <= 2,
      }
    }, { label: expectedLabel, cta: expectedCta })
    expect(metrics).toEqual({
      text: expectedLabel,
      expectedLabel,
      cta: expectedCta,
      expectedCta,
      singleLine: true,
      noClip: true,
      withinViewport: true,
      centered: true,
    })
  }

  expect(await guide.getAttribute('data-guide-side')).toBe('front')
  expect(await guide.getAttribute('data-theme-resolved')).toBe('light')
  await assertCta('Customize TP Cowork', 'customize')
  await page.screenshot({ path: join(artifacts, '11-front-light-en-initial.png') })

  // Click "Customize TP Cowork" -> flips to back without closing and switches CTA to "Start with TP Cowork".
  await guide.getByTestId('guide-start').click()
  await page.mouse.move(10, 10)
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await waitForPassSettled(page)
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2'))).toBeNull()
  await assertCta('Start with TP Cowork', 'start')
  await page.screenshot({ path: join(artifacts, '12-back-light-en-flipped.png') })

  // Flip back to front -> CTA stays "Start with TP Cowork".
  await guide.getByTestId('guide-flip').click()
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')
  await waitForPassSettled(page)
  await assertCta('Start with TP Cowork', 'start')

  // Fresh reload -> top-right Skip closes in one step directly from initial front.
  await page.evaluate(() => localStorage.removeItem('tpcowork.first-run-guide.v2'))
  await page.reload()
  await guide.waitFor()
  await waitForPassSettled(page)
  await assertCta('Customize TP Cowork', 'customize')
  await guide.getByTestId('guide-skip').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2'))).toBe('skipped')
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

    // LoginGate blocks workspace and Partner Pass until authenticated, and activates immersive titlebar.
    await page.getByRole('dialog', { name: locale === 'en-US' ? 'Welcome to TP Cowork' : '欢迎来到 TP Cowork' }).waitFor()
    await finishFirstRunGuide(page)
    expect(await page.evaluate(() => Boolean(document.querySelector('#root')?.closest('[hidden][inert]')))).toBe(true)

    // Enable Windows/Linux caption overlay and watch for any immersive attribute drop across login -> guide handoff.
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-windows-titlebar', '')
      document.documentElement.style.setProperty('--dsh-windows-titlebar-height', '40px')
      document.documentElement.style.setProperty('--dsh-frame-chrome-top', '40px')
      const menuHost = document.createElement('div')
      menuHost.setAttribute('data-windows-menu', '')
      const shadow = menuHost.attachShadow({ mode: 'open' })
      const shadowStyle = document.createElement('style')
      shadowStyle.textContent = ':host { position:fixed; top:0; left:48px; height:40px; z-index:1100; display:flex; align-items:center; }'
      const btn = document.createElement('button')
      btn.textContent = 'Application'
      shadow.append(shadowStyle, btn)
      document.body.append(menuHost)
      window.__immersiveDropped = false
      window.__immersiveObserver = new MutationObserver(() => {
        if (!document.documentElement.hasAttribute('data-windows-titlebar-immersive')) {
          window.__immersiveDropped = true
        }
      })
      window.__immersiveObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-windows-titlebar-immersive'],
      })
    })
    expect(await page.evaluate(() => ({
      immersive: document.documentElement.getAttribute('data-windows-titlebar-immersive'),
      bg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-bg'),
      fg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg'),
      menuHidden: getComputedStyle(document.querySelector('[data-windows-menu]')).display === 'none',
    }))).toEqual({
      immersive: '',
      bg: 'rgba(0, 0, 0, 0)',
      fg: '#1c2028',
      menuHidden: true,
    })

    // After sign-in, Partner Pass appears seamlessly (zero immersive drop), settles, and stops scheduling rAF while idle.
    await page.evaluate(() => window.__signInForGuideTest())
    const guide = page.locator('.tpcowork-guide[role="dialog"]')
    await guide.waitFor()
    expect(await guide.getAttribute('aria-label')).toBe(locale === 'en-US' ? 'Set up TP Cowork' : '设置 TP Cowork')
    await waitForPassSettled(page)
    expect(await page.evaluate(() => {
      window.__immersiveObserver?.disconnect()
      return window.__immersiveDropped
    })).toBe(false)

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

    // Verify full-screen immersive Windows/Linux geometry: y === 0, menu & nav hidden, skip clears - □ × (y >= 48), #root locked,
    // and narrowed no-drag regions let the top 40px drag strip coexist cleanly with 3D lanyard/card interactions.
    const winGuideMetrics = await guide.evaluate(el => {
      const guideRect = el.getBoundingClientRect()
      const backdropRect = el.querySelector('[data-testid="guide-backdrop"]').getBoundingClientRect()
      const dragEl = el.querySelector('.tpcowork-guide-drag')
      const dragRect = dragEl.getBoundingClientRect()
      const stageEl = el.querySelector('[data-testid="guide-stage"]')
      const gripEl = el.querySelector('[data-testid="guide-grip"]')
      const frontEl = el.querySelector('[data-testid="guide-card-front"]')
      const actionsEl = el.querySelector('.tpcowork-pass-actions')
      const skipEl = el.querySelector('[data-testid="guide-skip"]')
      const skipRect = skipEl.getBoundingClientRect()
      const menu = document.querySelector('[data-windows-menu]')
      const nav = document.querySelector('.tpcowork-navigation')
      const appRoot = document.getElementById('root')
      return {
        portaledToBody: el.parentElement === document.body,
        zIndex: Number(getComputedStyle(el).zIndex),
        guideY: guideRect.y,
        backdropY: backdropRect.y,
        dragY: dragRect.y,
        dragHeight: dragRect.height,
        dragZIndex: Number(getComputedStyle(dragEl).zIndex),
        dragRegion: getComputedStyle(dragEl).getPropertyValue('-webkit-app-region'),
        stageRegion: getComputedStyle(stageEl).getPropertyValue('-webkit-app-region'),
        gripRegion: getComputedStyle(gripEl).getPropertyValue('-webkit-app-region'),
        frontRegion: getComputedStyle(frontEl).getPropertyValue('-webkit-app-region'),
        actionsRegion: getComputedStyle(actionsEl).getPropertyValue('-webkit-app-region'),
        skipRegion: getComputedStyle(skipEl).getPropertyValue('-webkit-app-region'),
        skipY: skipRect.y,
        immersive: document.documentElement.getAttribute('data-windows-titlebar-immersive'),
        overlayBg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-bg'),
        overlayFg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg'),
        menuDisplay: menu ? getComputedStyle(menu).display : null,
        navDisplay: nav ? getComputedStyle(nav).display : null,
        rootInert: Boolean(appRoot?.inert),
        rootAriaHidden: appRoot?.getAttribute('aria-hidden') ?? null,
      }
    })
    expect(winGuideMetrics).toMatchObject({
      portaledToBody: true,
      zIndex: 1150,
      guideY: 0,
      backdropY: 0,
      dragY: 0,
      dragHeight: 40,
      dragZIndex: 3,
      dragRegion: 'drag',
      stageRegion: 'none',
      gripRegion: 'no-drag',
      frontRegion: 'no-drag',
      actionsRegion: 'no-drag',
      skipRegion: 'no-drag',
      immersive: '',
      overlayBg: 'rgba(0, 0, 0, 0)',
      overlayFg: '#1c2028',
      menuDisplay: 'none',
      rootInert: true,
      rootAriaHidden: 'true',
    })
    expect(winGuideMetrics.skipY).toBeGreaterThanOrEqual(48)
    if (winGuideMetrics.navDisplay !== null) expect(winGuideMetrics.navDisplay).toBe('none')

    // Native fullscreen returns Skip to top: 16px, exiting fullscreen restores y >= 48.
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-fullscreen', '')
      document.documentElement.style.setProperty('--dsh-frame-chrome-top', '0px')
    })
    expect((await guide.getByTestId('guide-skip').boundingBox())?.y).toBe(16)
    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-fullscreen')
      document.documentElement.style.setProperty('--dsh-frame-chrome-top', '40px')
    })
    expect((await guide.getByTestId('guide-skip').boundingBox())?.y).toBeGreaterThanOrEqual(48)

    // Toggling theme on the back face updates --dsh-windows-titlebar-overlay-fg live.
    await guide.getByTestId('guide-flip').click()
    await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
    await guide.locator('input[name="tpcowork-guide-theme"][value="dark"]').check()
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg'))).toBe('#e6eefc')
    await guide.locator('input[name="tpcowork-guide-theme"][value="light"]').check()
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg'))).toBe('#1c2028')
    await guide.getByTestId('guide-flip').click()
    await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('front')

    // Dismiss via the shared installer helper and verify full workbench titlebar restoration.
    await finishFirstRunGuide(page)
    expect(await guide.count()).toBe(0)
    expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2'))).toBe('skipped')
    expect(await page.evaluate(() => {
      const menu = document.querySelector('[data-windows-menu]')
      const nav = document.querySelector('.tpcowork-navigation')
      const appRoot = document.getElementById('root')
      return {
        immersive: document.documentElement.hasAttribute('data-windows-titlebar-immersive'),
        overlayBg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-bg'),
        overlayFg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg'),
        menuDisplay: menu ? getComputedStyle(menu).display : null,
        navDisplay: nav ? getComputedStyle(nav).display : null,
        rootInert: Boolean(appRoot?.inert),
        rootAriaHidden: appRoot?.getAttribute('aria-hidden') ?? null,
      }
    })).toMatchObject({
      immersive: false,
      overlayBg: '',
      overlayFg: '',
      menuDisplay: 'flex',
      rootInert: false,
      rootAriaHidden: null,
    })
    await page.evaluate(() => {
      document.querySelector('[data-windows-menu]')?.remove()
      document.documentElement.removeAttribute('data-windows-titlebar')
      document.documentElement.style.removeProperty('--dsh-windows-titlebar-height')
      document.documentElement.style.removeProperty('--dsh-frame-chrome-top')
    })
    expect(errors).toEqual([])
    await context.close()
  }
})

it('shows the 3D partner pass once to upgraded signed-in v1 users, preserves existing dark/custom-zoom preferences, and restores workspace cleanly', async () => {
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
    const readZoom = () => {
      const saved = Number(localStorage.getItem('__tpcowork_test_zoom_level'))
      return Number.isFinite(saved) ? saved : 0
    }
    const writeZoom = level => localStorage.setItem('__tpcowork_test_zoom_level', String(level))
    window.dshDesktop = {
      tpcoworkHub: {
        state: async () => ({ status: 'signed_in', phase: 'idle', user: { id: 'legacy-upgrade-fixture', username: 'fixture' } }),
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
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await mkdir(artifacts, { recursive: true })

  // Step 1: Establish an existing profile with Dark theme and a non-preset +2 (121%) zoom level.
  await page.goto(scaffold.authenticatedUrl)
  const guide = page.locator('.tpcowork-guide[role="dialog"]')
  await guide.waitFor()
  await guide.getByTestId('guide-skip').click()
  await guide.waitFor({ state: 'detached' })

  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('button', { name: '外观', exact: true }).click()
  await settings.getByRole('button', { name: '界面主题', exact: true }).click()
  await page.getByRole('menuitem', { name: '深色', exact: true }).click()
  await page.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  await settings.getByRole('button', { name: '返回工作区', exact: true }).click()
  await settings.waitFor({ state: 'hidden' })
  await page.keyboard.press('Meta+Equal')
  await page.keyboard.press('Meta+Equal')
  await expect.poll(() => page.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--tpcowork-zoom')))).toBeCloseTo(1.21)

  // Step 2: Simulate upgrading from a legacy v1 release (only v1='done', no v2) on Windows/Linux titlebar.
  await page.evaluate(() => {
    localStorage.removeItem('tpcowork.first-run-guide.v2')
    localStorage.setItem('tpcowork.first-run-guide.v1', 'done')
  })
  await page.addInitScript(() => {
    const applyTitlebar = () => {
      document.documentElement?.setAttribute('data-windows-titlebar', '')
      document.documentElement?.style.setProperty('--dsh-windows-titlebar-height', '40px')
      document.documentElement?.style.setProperty('--dsh-frame-chrome-top', '40px')
    }
    if (document.documentElement) applyTitlebar()
    else document.addEventListener('DOMContentLoaded', applyTitlebar, { once: true })
  })
  await page.reload()
  await guide.waitFor()
  await waitForPassSettled(page)
  expect(await guide.getAttribute('data-theme-resolved')).toBe('dark')
  expect(await guide.getAttribute('data-guide-side')).toBe('front')
  expect(await guide.getByTestId('guide-start').innerText()).toBe('配置 TP Cowork 偏好')
  expect(await guide.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('customize')
  expect(await page.evaluate(() => ({
    immersive: document.documentElement.getAttribute('data-windows-titlebar-immersive'),
    overlayBg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-bg'),
    overlayFg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg'),
  }))).toEqual({
    immersive: '',
    overlayBg: 'rgba(0, 0, 0, 0)',
    overlayFg: '#e6eefc',
  })
  await page.screenshot({ path: join(artifacts, 'upgrade-1-front-dark.png') })

  // Step 2b: Click primary "配置 TP Cowork 偏好" CTA to flip to back without closing, verify CTA switches to
  // "和 TP Cowork 开工", and verify existing dark theme & non-preset +2 (121%) zoom are reflected untouched.
  await guide.getByTestId('guide-start').click()
  await page.mouse.move(10, 10)
  await expect.poll(() => guide.getAttribute('data-guide-side')).toBe('back')
  await waitForPassSettled(page)
  expect(await page.evaluate(() => localStorage.getItem('tpcowork.first-run-guide.v2'))).toBeNull()
  expect(await guide.getByTestId('guide-start').innerText()).toBe('和 TP Cowork 开工')
  expect(await guide.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('start')
  expect(await guide.locator('input[name="tpcowork-guide-theme"][value="dark"]').isChecked()).toBe(true)
  expect(await guide.getByTestId('guide-zoom-value').textContent()).toBe('121%')
  expect(await guide.locator('input[name="tpcowork-guide-zoom"]').evaluateAll(
    inputs => inputs.every(input => !input.checked),
  )).toBe(true)
  await page.screenshot({ path: join(artifacts, 'upgrade-2-back-dark-zoom-121.png') })

  // Complete without touching any radio; verify v2 persists, immersive titlebar restores, and dark + 121% remain intact.
  await guide.getByTestId('guide-start').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => ({
    v2: localStorage.getItem('tpcowork.first-run-guide.v2'),
    dark: document.body.hasAttribute('data-ds-dark-theme'),
    zoomLevel: localStorage.getItem('__tpcowork_test_zoom_level'),
    immersive: document.documentElement.hasAttribute('data-windows-titlebar-immersive'),
    overlayBg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-bg'),
    overlayFg: document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-overlay-fg'),
  }))).toEqual({
    v2: 'done',
    dark: true,
    zoomLevel: '2',
    immersive: false,
    overlayBg: '',
    overlayFg: '',
  })
  await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  await page.screenshot({ path: join(artifacts, 'upgrade-3-home-restored-dark-zoom-121.png') })

  // Reloading again must NOT re-open the guide and must retain dark theme + 121% zoom.
  await page.reload()
  await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  expect(await guide.count()).toBe(0)
  await expect.poll(() => page.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--tpcowork-zoom')))).toBeCloseTo(1.21)
  expect(await page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)

  // Also verify v1='skipped' -> one-step Skip from initial front shows once, preserves preferences, and never auto-opens again.
  await page.evaluate(() => {
    localStorage.removeItem('tpcowork.first-run-guide.v2')
    localStorage.setItem('tpcowork.first-run-guide.v1', 'skipped')
  })
  await page.reload()
  await guide.waitFor()
  await waitForPassSettled(page)
  expect(await guide.getByTestId('guide-start').innerText()).toBe('配置 TP Cowork 偏好')
  expect(await guide.getByTestId('guide-start').getAttribute('data-guide-cta')).toBe('customize')
  await guide.getByTestId('guide-skip').click()
  await guide.waitFor({ state: 'detached' })
  expect(await page.evaluate(() => [
    localStorage.getItem('tpcowork.first-run-guide.v2'),
    document.body.hasAttribute('data-ds-dark-theme'),
    localStorage.getItem('__tpcowork_test_zoom_level'),
  ])).toEqual(['skipped', true, '2'])
  await page.reload()
  await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  expect(await guide.count()).toBe(0)

  expect(errors).toEqual([])
})
