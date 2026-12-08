/**
 * 桌面气泡淡出稳定性与字号下限测试（Issue #24 A）：
 * 直接加载 `runtime/electron-helper/sprite/bubble.js`，调用真实的 `renderBubble()`，
 * 验证从 whisper/meme 切回 none 时仅移除 `is-on` / `is-clickable` 而保留
 * `is-whisper` / `dsh-pet-bubble-meme` / `is-expanded`，
 * 防止 250ms 淡出过渡期间字号从 0.7473x 跳回 1x（+34% 字号 / +41% 宽度突放）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, test } from 'node:test';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** 最小 classList 桩：记录当前激活的 class 集合。 */
function makeClassList(initial: readonly string[] = []) {
  const set = new Set(initial);
  return {
    add: (...names: string[]) => {
      for (const n of names) set.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) set.delete(n);
    },
    toggle: (name: string, force?: boolean) => {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return force;
    },
    contains: (name: string) => set.has(name),
  };
}

/** 最小 DOM 节点桩形状。 */
interface FakeNode {
  tag: string;
  className: string;
  classList: ReturnType<typeof makeClassList>;
  attrs: Record<string, string>;
  children: FakeNode[];
  innerHTML: string;
  textContent: string;
  appendChild: (child: FakeNode) => FakeNode;
  setAttribute: (name: string, value: string) => void;
}

/** 最小 DOM 节点桩，支持 innerHTML、appendChild、textContent。 */
function makeFakeNode(tag: string): FakeNode {
  const children: FakeNode[] = [];
  const attrs: Record<string, string> = {};
  let text = '';
  return {
    tag,
    className: '',
    classList: makeClassList(tag === 'bubble' ? ['pet-bubble'] : []),
    attrs,
    children,
    set innerHTML(v: string) {
      if (v === '') {
        children.length = 0;
        text = '';
      }
    },
    get textContent() {
      return text || children.map((c) => c.textContent).join('');
    },
    set textContent(v: string) {
      text = v;
    },
    appendChild(child: FakeNode) {
      children.push(child);
      return child;
    },
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
  };
}

/** 加载桌面 bubble.js 混入并返回一个挂好假 DOM 的最小 sprite 实例。 */
function loadBubbleSprite() {
  const bubbleJs = readFileSync(resolve(ROOT, 'runtime/electron-helper/sprite/bubble.js'), 'utf8');
  const debugBag: Record<string, unknown> = {};
  class FakeSprite {
    declare bubble: ReturnType<typeof makeFakeNode>;
    declare bubbleSlot: string;
    declare whisperOn: boolean;
    declare whisperView: Array<{ text: string }> | null;
    declare whisperImage: string | null;
    declare whisperUrl: string | null;
    declare workOn: boolean;
    declare workText: string;
    declare workState: string | null;
    declare bubbleOn: boolean;
    declare balanceView: unknown;
    declare balanceState: unknown;
    declare balanceWrap: boolean;
    declare balanceViewIndex: number;
    declare envOn: boolean;
    declare envState: unknown;
    declare assetRoot: string;
    declare dragging: boolean;
    declare syncingCount: number;

    constructor() {
      this.bubble = makeFakeNode('bubble');
      this.bubbleSlot = 'none';
      this.whisperOn = false;
      this.whisperView = null;
      this.whisperImage = null;
      this.whisperUrl = null;
      this.workOn = false;
      this.workText = '';
      this.workState = null;
      this.bubbleOn = false;
      this.balanceView = null;
      this.balanceState = null;
      this.balanceWrap = false;
      this.balanceViewIndex = 0;
      this.envOn = false;
      this.envState = null;
      this.assetRoot = 'main';
      this.dragging = false;
      this.syncingCount = 0;
    }

    syncInputBusy() {
      this.syncingCount += 1;
    }
    workClickable() {
      return false;
    }
    balanceClickable() {
      return false;
    }
    whisperClickable() {
      return this.whisperOn;
    }
  }

  const sandbox: Record<string, unknown> = {
    PetSprite: FakeSprite,
    BASE: 'http://127.0.0.1:7340/dsh-pet-7340',
    S: {
      MEME_BUBBLE_CLASS: 'dsh-pet-bubble-meme',
      createMemeImage: (name: string | null) => (name ? makeFakeNode('img') : null),
      createMemeImageFromUrl: (url: string | null) => (url ? makeFakeNode('img') : null),
      customViews: () => null,
      getVoiceState: () => 'idle',
      injectMemeBubbleCss: () => {},
      notifyIconUrl: (base: string) => `${base}/pic/notify-icon.png?assets=robot-3d-1`,
      workBubbleTitle: (state: string | null) => (state === 'success' ? '任务已完成' : null),
    },
    document: {
      createElement: (tag: string) => makeFakeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeNode(tag),
    },
    window: { __dshPetDebug: debugBag },
  };
  vm.runInNewContext(bubbleJs, sandbox, { filename: 'sprite/bubble.js' });
  return new FakeSprite() as FakeSprite & { renderBubble: () => void };
}

describe('桌面气泡淡出（runtime/electron-helper/sprite/bubble.js）', () => {
  test('whisper → none：仅移除 is-on 与 is-clickable，保留 is-whisper 与配图类，不触发布局放大', () => {
    const sprite = loadBubbleSprite();
    sprite.whisperOn = true;
    sprite.whisperView = [{ text: '你好呀～' }];
    sprite.whisperImage = '可爱';
    sprite.renderBubble();

    assert.equal(sprite.bubbleSlot, 'whisper');
    assert.equal(sprite.bubble.classList.contains('is-on'), true);
    assert.equal(sprite.bubble.classList.contains('is-whisper'), true);
    assert.equal(sprite.bubble.classList.contains('dsh-pet-bubble-meme'), true);
    assert.equal(sprite.bubble.classList.contains('is-clickable'), true);
    assert.equal(sprite.bubble.children.length, 2, '配图 + 正文两子节点');

    // 淡出瞬间：关闭 whisperOn 并重绘，进入 slot === 'none'
    sprite.whisperOn = false;
    sprite.whisperView = null;
    sprite.renderBubble();

    assert.equal(sprite.bubbleSlot, 'none');
    assert.equal(sprite.bubble.classList.contains('is-on'), false, '必须移除 is-on 触发 250ms 淡出');
    assert.equal(sprite.bubble.classList.contains('is-clickable'), false, '淡出期间不再响应点击');
    assert.equal(sprite.bubble.classList.contains('is-whisper'), true, '淡出期间必须保留 is-whisper，防止字号突放');
    assert.equal(sprite.bubble.classList.contains('dsh-pet-bubble-meme'), true, '淡出期间必须保留配图气泡样式');
    assert.equal(sprite.bubble.children.length, 2, '淡出期间保留旧 DOM 内容直到下次显示覆盖');

    // 下一次切到不含配图的普通 work 气泡时，修饰类正常刷新
    sprite.workOn = true;
    sprite.workText = '工作中';
    sprite.renderBubble();
    assert.equal(sprite.bubbleSlot, 'work');
    assert.equal(sprite.bubble.classList.contains('is-on'), true);
    assert.equal(sprite.bubble.classList.contains('is-whisper'), true);
    assert.equal(sprite.bubble.classList.contains('dsh-pet-bubble-meme'), false);
    assert.equal(sprite.bubble.textContent, '工作中');
  });

  test('终态工作气泡（success）渲染 3D 图标通知卡片与独立关闭按钮', () => {
    const sprite = loadBubbleSprite();
    sprite.workOn = true;
    sprite.workState = 'success';
    sprite.workText = '这一轮搞定啦，真棒！';
    sprite.renderBubble();

    assert.equal(sprite.bubbleSlot, 'work');
    assert.equal(sprite.bubble.classList.contains('is-notify-card'), true);
    assert.equal(sprite.bubble.classList.contains('is-clickable'), true);
    const card = sprite.bubble.children[0];
    assert.equal(card?.className, 'pet-notify-card');
    const img = card?.children[0]?.children[0];
    assert.equal(img?.tag, 'img');
    assert.equal(img?.attrs.src, 'http://127.0.0.1:7340/dsh-pet-7340/pic/notify-icon.png?assets=robot-3d-1');
    const closeBtn = card?.children[2];
    assert.equal(closeBtn?.attrs['data-pet-notify-close'], '1');
  });

  test('桌面与网页 CSS 均包含 13.5px 可读字号下限', () => {
    const html = readFileSync(resolve(ROOT, 'runtime/electron-helper/index.html'), 'utf8');
    const clientBubble = readFileSync(resolve(ROOT, 'src/client/bubble.ts'), 'utf8');
    assert.ok(html.includes('max(13.5px, calc(var(--f) * 0.7473))'), '桌面 CSS 必须包含 13.5px 下限');
    assert.ok(clientBubble.includes('WHISPER_FONT_MIN_PX'), '网页气泡 CSS 必须引用 WHISPER_FONT_MIN_PX');
  });
});
