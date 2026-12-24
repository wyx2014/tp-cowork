import { afterEach, expect, it } from 'vitest'
import {
  IMMERSIVE_OVERLAY_BG,
  IMMERSIVE_OVERLAY_BG_VAR,
  IMMERSIVE_OVERLAY_FG,
  IMMERSIVE_OVERLAY_FG_VAR,
  IMMERSIVE_TITLEBAR_ATTR,
  acquireOverlayAriaHidden,
  createImmersiveTitlebar,
} from '../src/immersive-titlebar.js'

afterEach(() => {
  const root = document.documentElement
  root.removeAttribute(IMMERSIVE_TITLEBAR_ATTR)
  root.removeAttribute('data-ds-theme-source')
  root.style.removeProperty(IMMERSIVE_OVERLAY_BG_VAR)
  root.style.removeProperty(IMMERSIVE_OVERLAY_FG_VAR)
  document.body.removeAttribute('data-ds-dark-theme')
})

it('ref-counts overlapping login and guide surfaces without flicker and cleans up when the last closes', async () => {
  const manager = createImmersiveTitlebar()
  const root = document.documentElement
  let removals = 0
  const observer = new MutationObserver(() => {
    if (!root.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)) removals += 1
  })
  observer.observe(root, { attributes: true, attributeFilter: [IMMERSIVE_TITLEBAR_ATTR] })

  try {
    const guide = manager.acquire(document, { source: 'guide', dark: false })
    expect(manager.activeCount(document)).toBe(1)
    expect(root.getAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe('')
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR)).toBe(IMMERSIVE_OVERLAY_BG)
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.light)

    // Login mounts above guide with dark body theme; login takes stack precedence.
    document.body.setAttribute('data-ds-dark-theme', '')
    const login = manager.acquire(document, { source: 'login' })
    expect(manager.activeCount(document)).toBe(2)
    expect(root.getAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe('')
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.dark)

    // Releasing login hands off seamlessly to guide with zero removal of the immersive attribute.
    login.release()
    login.release() // idempotent
    await Promise.resolve()
    expect(manager.activeCount(document)).toBe(1)
    expect(removals).toBe(0)
    expect(root.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(true)
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.light)

    // Updating guide theme updates overlay-fg immediately.
    guide.update({ dark: true })
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.dark)
    guide.update({ dark: false })
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.light)

    // Releasing the last holder restores <html> completely.
    guide.release()
    expect(manager.activeCount(document)).toBe(0)
    expect(root.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(false)
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR)).toBe('')
    expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe('')
  } finally {
    observer.disconnect()
    manager.dispose()
  }
})

it('reactively tracks body[data-ds-dark-theme] while login is active and cleans up on dispose', async () => {
  const manager = createImmersiveTitlebar()
  const root = document.documentElement
  manager.acquire(document, { source: 'login' })
  expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.light)

  document.body.setAttribute('data-ds-dark-theme', '')
  await Promise.resolve()
  expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.dark)

  document.body.removeAttribute('data-ds-dark-theme')
  await Promise.resolve()
  expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe(IMMERSIVE_OVERLAY_FG.light)

  manager.dispose()
  expect(manager.activeCount(document)).toBe(0)
  expect(root.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)).toBe(false)
  expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR)).toBe('')
  expect(root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR)).toBe('')
})

it('ref-counts aria-hidden on shared background elements across arbitrary release orders', () => {
  const target = document.createElement('div')
  target.setAttribute('aria-hidden', 'false')

  const first = acquireOverlayAriaHidden(target)
  expect(target.getAttribute('aria-hidden')).toBe('true')
  const second = acquireOverlayAriaHidden(target)
  expect(target.getAttribute('aria-hidden')).toBe('true')

  first()
  first() // idempotent
  expect(target.getAttribute('aria-hidden')).toBe('true')
  second()
  expect(target.getAttribute('aria-hidden')).toBe('false')

  const plain = document.createElement('div')
  const holdA = acquireOverlayAriaHidden(plain)
  const holdB = acquireOverlayAriaHidden(plain)
  holdB()
  expect(plain.getAttribute('aria-hidden')).toBe('true')
  holdA()
  expect(plain.hasAttribute('aria-hidden')).toBe(false)
})
