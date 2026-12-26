import { describe, expect, it } from 'vitest'
import { ZOOM_PRESETS, createWindowZoom, formatZoomSummary, zoomAction, zoomPercent, zoomPresetForLevel } from '../src/window-zoom.js'

const key = (code: string, modifiers: Partial<KeyboardEvent> = {}) => ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 0, ...modifiers }) as KeyboardEvent

describe('interface zoom', () => {
  it('exposes named presets aligned to integer windowZoom levels and exact rounded percentages', () => {
    expect(ZOOM_PRESETS.map(p => [p.id, p.level])).toEqual([['small', -1], ['standard', 0], ['large', 1]])
    expect(zoomPercent(-2)).toBe(83)
    expect(zoomPercent(-1)).toBe(91)
    expect(zoomPercent(0)).toBe(100)
    expect(zoomPercent(1)).toBe(110)
    expect(zoomPercent(2)).toBe(121)
    expect(zoomPresetForLevel(-1)?.id).toBe('small')
    expect(zoomPresetForLevel(0)?.id).toBe('standard')
    expect(zoomPresetForLevel(1)?.id).toBe('large')
    expect(zoomPresetForLevel(-2)).toBeUndefined()
    expect(zoomPresetForLevel(2)).toBeUndefined()
    const t = (k: string) => ({ zoomPreset_small: '小', zoomPreset_standard: '标准', zoomPreset_large: '大' }[k] ?? k)
    expect(formatZoomSummary(-1, t)).toBe('小 · 91%')
    expect(formatZoomSummary(0, t)).toBe('标准 · 100%')
    expect(formatZoomSummary(1, t)).toBe('大 · 110%')
    expect(formatZoomSummary(-2, t)).toBe('83%')
    expect(formatZoomSummary(2, t)).toBe('121%')
  })

  it('takes Command +, - and 0 on macOS and Control on other systems', () => {
    expect(zoomAction(key('Equal', { metaKey: true }), true)).toBe('in')
    expect(zoomAction(key('Equal', { metaKey: true, shiftKey: true }), true)).toBe('in')
    expect(zoomAction(key('NumpadAdd', { metaKey: true }), true)).toBe('in')
    expect(zoomAction(key('Minus', { metaKey: true }), true)).toBe('out')
    expect(zoomAction(key('Digit0', { metaKey: true }), true)).toBe('reset')
    expect(zoomAction(key('Minus', { ctrlKey: true }), false)).toBe('out')
    // Wrong primary, extra modifiers and composition leave the key alone.
    expect(zoomAction(key('Equal', { ctrlKey: true }), true)).toBeNull()
    expect(zoomAction(key('Equal', { metaKey: true }), false)).toBeNull()
    expect(zoomAction(key('Minus', { metaKey: true, shiftKey: true }), true)).toBeNull()
    expect(zoomAction(key('Digit0', { metaKey: true, altKey: true }), true)).toBeNull()
    expect(zoomAction(key('Equal', { metaKey: true, isComposing: true }), true)).toBeNull()
  })

  it('applies steps and direct set levels in order through the desktop bridge, publishes the factor, and consumes the keys', async () => {
    let level = 1
    const calls: string[] = []
    const bridge = { request: async (op: string, payload: { action: string; level?: number }) => {
      calls.push(payload.action === 'set' ? `${op}:set:${payload.level}` : `${op}:${payload.action}`)
      if (payload.action === 'reset') level = 0
      else if (payload.action === 'set') level = Math.max(-3, Math.min(5, Math.round(payload.level ?? 0)))
      else level = Math.max(-3, Math.min(5, level + (payload.action === 'in' ? 1 : payload.action === 'out' ? -1 : 0)))
      return { level, min: -3, max: 5 }
    } }
    const root = document.createElement('div')
    const zoom = createWindowZoom(bridge, root)
    await zoom.run('in')
    expect(zoom.source.getSnapshot()).toEqual({ available: true, level: 2, min: -3, max: 5 })
    expect(Number(root.style.getPropertyValue('--tpcowork-zoom'))).toBeCloseTo(1.21)

    await zoom.set(-1)
    expect(zoom.source.getSnapshot()).toEqual({ available: true, level: -1, min: -3, max: 5 })
    expect(Number(root.style.getPropertyValue('--tpcowork-zoom'))).toBeCloseTo(1.1 ** -1)

    const target = new EventTarget()
    const off = zoom.listen(target, true)
    const event = new KeyboardEvent('keydown', { code: 'Minus', metaKey: true, cancelable: true })
    target.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    // While the shortcuts page records a key, the zoom keys stand down.
    root.dataset.tpcoworkShortcutRecording = ''
    const recorded = new KeyboardEvent('keydown', { code: 'Digit0', metaKey: true, cancelable: true })
    target.dispatchEvent(recorded)
    expect(recorded.defaultPrevented).toBe(false)
    off()
    await zoom.run('get')
    expect(calls).toEqual(['windowZoom:get', 'windowZoom:in', 'windowZoom:set:-1', 'windowZoom:out', 'windowZoom:get'])
    expect(zoom.source.getSnapshot().level).toBe(-2)
  })

  it('stays unavailable without the desktop bridge', async () => {
    const zoom = createWindowZoom(undefined, document.createElement('div'))
    expect((await zoom.run('in')).available).toBe(false)
    expect((await zoom.set(-1)).available).toBe(false)
    expect(zoom.listen(new EventTarget(), true)).toBeTypeOf('function')
  })
})
