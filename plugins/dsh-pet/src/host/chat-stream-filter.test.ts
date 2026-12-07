/**
 * 流式输出防闪烁过滤器测试（Issue #24 B）：
 * 过滤完整 `[动作:...]` / `[图:...]` 标记并暂扣尾部未闭合前缀，同时绝不延迟普通 `[...]` 文本。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { sanitizeStreamingChatText } from './chat-stream-filter.ts';

describe('sanitizeStreamingChatText —— 流式标记过滤与防闪烁', () => {
  test('逐字吐出 `[动作:开心]` 与 `[图:可爱]` 时全程不泄露半截控制标记', () => {
    const full = '好的主人！[动作:开心] 马上帮你办妥[图:可爱]';
    const snapshots: string[] = [];
    let raw = '';
    for (const ch of full) {
      raw += ch;
      const visible = sanitizeStreamingChatText(raw, { stripAction: true, stripImage: true });
      assert.equal(visible.includes('[动作'), false, `不应泄露 [动作 前缀: ${visible}`);
      assert.equal(visible.includes('[图'), false, `不应泄露 [图 前缀: ${visible}`);
      assert.equal(visible.endsWith('['), false, `尾部孤立 '[' 应暂扣: ${visible}`);
      snapshots.push(visible);
    }
    assert.equal(snapshots[snapshots.length - 1], '好的主人！ 马上帮你办妥');
  });

  test('普通方括号文本（如 `[重点]`、`[1]`）在判定非标记后立即透传，不误吞', () => {
    assert.equal(sanitizeStreamingChatText('注意[重', { stripAction: true, stripImage: true }), '注意[重');
    assert.equal(
      sanitizeStreamingChatText('注意[重点]来了', { stripAction: true, stripImage: true }),
      '注意[重点]来了',
    );
    assert.equal(sanitizeStreamingChatText('选项[1]', { stripAction: true, stripImage: true }), '选项[1]');
  });

  test('只开启单项过滤时，另一项标记原样保留', () => {
    assert.equal(
      sanitizeStreamingChatText('你好[动作:跳舞][图:卖萌]', { stripAction: true, stripImage: false }),
      '你好[图:卖萌]',
    );
    assert.equal(
      sanitizeStreamingChatText('你好[动作:跳舞][图:卖萌]', { stripAction: false, stripImage: true }),
      '你好[动作:跳舞]',
    );
  });

  test('支持全角冒号与未闭合前缀暂扣', () => {
    assert.equal(sanitizeStreamingChatText('收到[动作：转', { stripAction: true, stripImage: false }), '收到');
    assert.equal(sanitizeStreamingChatText('收到[动作：转圈]', { stripAction: true, stripImage: false }), '收到');
  });
});
