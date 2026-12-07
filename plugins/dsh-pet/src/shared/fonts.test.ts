/**
 * 字体缩放与气泡留白测试（Issue #24 A）：
 * 1. 默认配置在 300px 宠物宽度下对话气泡实得字号 >= 13.5px；
 * 2. 老用户持久化 `{ size: 21, followPet: true }` 在 300/256/200px 窄宠物宽度下仍 >= 13.5px；
 * 3. `bubbleTopMarginPx()` 与 CSS 下限一致，不截断气泡顶边。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FontConfig } from './types.ts';
import {
  BUBBLE_METRICS,
  BUBBLE_OVERLAP_RATIO,
  bubbleMaxHeightPx,
  bubbleTopMarginPx,
  DEFAULT_FONT,
  FONT_FOLLOW_MIN_SIZE,
  resolveFontPx,
  WHISPER_FONT_MIN_PX,
  WHISPER_FONT_SCALE,
} from './fonts.ts';

/** 还原 CSS `font-size: max(13.5px, calc(var(--f) * 0.7473))` 的实得字号。 */
function whisperFontPx(bubbleVarPx: number): number {
  return Math.max(WHISPER_FONT_MIN_PX, bubbleVarPx * WHISPER_FONT_SCALE);
}

describe('resolveFontPx —— 默认字号与升级用户可读下限（Issue #24）', () => {
  test('默认配置为 19px 固定字号，300px 宠物下对话气泡实得 >= 14px', () => {
    assert.equal(DEFAULT_FONT.size, 19);
    assert.equal(DEFAULT_FONT.followPet, false);
    const px = resolveFontPx(DEFAULT_FONT, 300);
    const actual = whisperFontPx(px.bubble);
    assert.ok(actual >= 14, `期望 >= 14px，实际 ${actual.toFixed(2)}px`);
  });

  test('老配置 `{ size: 21, followPet: true }` 在 300 / 256 / 200px 下受最小跟随宽度夹紧，实得 >= 13.5px', () => {
    for (const width of [300, 256, 200]) {
      const px = resolveFontPx({ family: 'noto', size: 21, followPet: true }, width);
      const unfloored = px.bubble * WHISPER_FONT_SCALE;
      assert.ok(
        unfloored >= WHISPER_FONT_MIN_PX,
        `width=${width}px 时 unfloored=${unfloored.toFixed(2)}px 应 >= ${WHISPER_FONT_MIN_PX}px`,
      );
      assert.ok(whisperFontPx(px.bubble) >= WHISPER_FONT_MIN_PX);
    }
    const atMin = resolveFontPx({ family: 'noto', size: 21, followPet: true }, FONT_FOLLOW_MIN_SIZE);
    const at300 = resolveFontPx({ family: 'noto', size: 21, followPet: true }, 300);
    assert.equal(at300.bubble, atMin.bubble, '小于最小跟随宽度时按最小跟随宽度夹紧');
  });

  test('`followPet: true` 在大宠物（600px）上仍随宽度等比放大', () => {
    const at300 = resolveFontPx({ family: 'noto', size: 21, followPet: true }, 300);
    const at600 = resolveFontPx({ family: 'noto', size: 21, followPet: true }, 600);
    assert.ok(at600.bubble > at300.bubble, '大宠物应继续随宽度放大');
  });

  test('缺省 followPet 继承 DEFAULT_FONT.followPet（false）', () => {
    const px = resolveFontPx({ family: 'noto', size: 19 } as FontConfig, 200);
    const expected = resolveFontPx({ family: 'noto', size: 19, followPet: false }, 200);
    assert.deepEqual(px, expected);
  });

  test('`bubbleMaxHeightPx` 与 `bubbleTopMarginPx` 覆盖可读字号下限，小字号配置也不会切顶', () => {
    const tiny = bubbleMaxHeightPx({ family: 'noto', size: 12, followPet: true }, 200);
    const floorBubble = WHISPER_FONT_MIN_PX / WHISPER_FONT_SCALE;
    const m = BUBBLE_METRICS;
    const minExpected =
      m.padY * 2 * floorBubble +
      m.lineHeight * floorBubble +
      m.lineHeight * m.subScale * floorBubble +
      m.imgWidth * m.imgMaxRatio * floorBubble +
      m.imgMargin * floorBubble;
    assert.ok(tiny >= minExpected - 1e-6, `tiny=${tiny} 应 >= ${minExpected}`);
    const margin = bubbleTopMarginPx(DEFAULT_FONT, 300);
    const maxH = bubbleMaxHeightPx(DEFAULT_FONT, 300);
    assert.ok(margin + 300 * BUBBLE_OVERLAP_RATIO >= maxH, '窗口顶部留白加探出重叠量必须容纳整个气泡高度');
  });
});
