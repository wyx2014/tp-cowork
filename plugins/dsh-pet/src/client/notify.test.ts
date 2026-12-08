/**
 * 通知引擎的单元测试：会话名注入与「前台要不要提醒」这条判定。
 *
 * 会话名那组：四种取不到的情形都必须退成 undefined，交给 shared 侧回落固定文案；
 * 抛错也要在这里收住，否则一条取名失败会把弹窗本身带下水。
 * 提醒那组钉住 #357 的四组合：聚焦 / 失焦 × 开关开 / 关。系统通知与工作状态播报共用这条判定。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BUILTIN_NOTIFY_ICON_VERSION, ROUTE_PATH } from '../shared/constants.ts';
import { NOTIFY_ICON_NAME, NOTIFY_ICONS as ICON_NAMES, notifyIconUrl } from '../shared/notify.ts';
import { NOTIFY_ICON_URL, NOTIFY_ICONS, sessionTitleFrom, shouldRemind, type SessionNavigator } from './notify.ts';

/** 只实现命名能力的替身；跳转不参与本测试。 */
const namedBy = (title: string): SessionNavigator => ({ openSession: () => {}, sessionTitle: () => title });

describe('sessionTitleFrom', () => {
  test('服务给出了名字时原样返回', () => {
    assert.equal(sessionTitleFrom(namedBy('修复通知标题'), 's1'), '修复通知标题');
  });

  test('帧没带 sessionId 时返回 undefined，不拿空 id 去查', () => {
    assert.equal(sessionTitleFrom(namedBy('任何名字'), undefined), undefined);
  });

  test('没有注入器（旧版宿主）时返回 undefined', () => {
    assert.equal(sessionTitleFrom(undefined, 's1'), undefined);
  });

  test('服务没有命名能力时返回 undefined', () => {
    assert.equal(sessionTitleFrom({ openSession: () => {} }, 's1'), undefined);
  });

  test('服务抛错时收住，不波及弹窗', () => {
    const navigator: SessionNavigator = {
      openSession: () => {},
      sessionTitle: () => {
        throw new Error('会话列表还没加载');
      },
    };
    assert.equal(sessionTitleFrom(navigator, 's1'), undefined);
  });
});

describe('shouldRemind —— 前台聚焦时要不要提醒', () => {
  test('开关关闭 + 页面活跃 → 不提醒（维持原行为）', () => {
    assert.equal(shouldRemind(false, true), false);
  });

  test('开关关闭 + 页面不活跃 → 提醒', () => {
    assert.equal(shouldRemind(false, false), true);
  });

  test('开关打开 + 页面活跃 → 照常提醒', () => {
    assert.equal(shouldRemind(true, true), true);
  });

  test('开关打开 + 页面不活跃 → 照常提醒', () => {
    assert.equal(shouldRemind(true, false), true);
  });
});

describe('NOTIFY_ICONS —— 通知图标地址与内置素材', () => {
  test('所有图标 URL 都指向统一 3D 图标并携带缓存刷新版本', () => {
    const expected = `${ROUTE_PATH}/pic/${NOTIFY_ICON_NAME}.png?assets=${BUILTIN_NOTIFY_ICON_VERSION}`;
    assert.equal(NOTIFY_ICON_URL, expected);
    assert.equal(notifyIconUrl(ROUTE_PATH), expected);
    for (const [kind, name] of Object.entries(ICON_NAMES)) {
      assert.equal(name, NOTIFY_ICON_NAME);
      const url = NOTIFY_ICONS[kind as keyof typeof NOTIFY_ICONS];
      assert.equal(url, expected);
    }
  });

  test('内置 3D 通知图标存在且为 512×512 PNG', () => {
    const bytes = readFileSync(new URL(`../../assets/pic/${NOTIFY_ICON_NAME}.png`, import.meta.url));
    assert.equal(bytes.readUInt32BE(0), 0x89504e47, `${NOTIFY_ICON_NAME}.png 必须是有效 PNG`);
    assert.equal(bytes.readUInt32BE(16), 512, `${NOTIFY_ICON_NAME}.png 宽度应为 512`);
    assert.equal(bytes.readUInt32BE(20), 512, `${NOTIFY_ICON_NAME}.png 高度应为 512`);
  });
});
