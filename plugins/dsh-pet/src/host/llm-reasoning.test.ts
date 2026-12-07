/**
 * 快速推理档位解析测试（Issue #24 B）：
 * 验证 `resolveFastReasoningEffort` 按 `off > disabled > none > minimal > low` 优先级选取最低延迟档位，
 * 避免仅识别 `'off'` 时把 `none`/`minimal`/`low` 推理模型放任到默认深度思考。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resolveFastReasoningEffort, supportsReasoningOff } from './llm-reasoning.ts';

function fakeCtx(levels: readonly string[] | undefined) {
  return {
    llm: {
      resolveModelInfo: async (provider: string, model: string) => {
        if (provider !== 'p1' || model !== 'm1' || levels === undefined) return {};
        return { reasoning: { efforts: levels.map((id) => ({ id })) } };
      },
    },
  };
}

describe('resolveFastReasoningEffort —— 快速推理档位优先级', () => {
  test('按 off > disabled > none > minimal > low 选取最快的合法档位', async () => {
    assert.equal(await resolveFastReasoningEffort(fakeCtx(['off', 'low', 'high']), 'p1', 'm1'), 'off');
    assert.equal(await resolveFastReasoningEffort(fakeCtx(['disabled', 'medium']), 'p1', 'm1'), 'disabled');
    assert.equal(await resolveFastReasoningEffort(fakeCtx(['none', 'low', 'medium']), 'p1', 'm1'), 'none');
    assert.equal(await resolveFastReasoningEffort(fakeCtx(['minimal', 'low', 'high']), 'p1', 'm1'), 'minimal');
    assert.equal(await resolveFastReasoningEffort(fakeCtx(['low', 'medium', 'high']), 'p1', 'm1'), 'low');
  });

  test('大小写不敏感匹配并保留 provider 原样档位名', async () => {
    assert.equal(await resolveFastReasoningEffort(fakeCtx(['NONE', 'HIGH']), 'p1', 'm1'), 'NONE');
  });

  test('只支持中高档位或未声明 reasoningLevels → 返回 undefined（不传无效档位）', async () => {
    assert.equal(await resolveFastReasoningEffort(fakeCtx(['medium', 'high']), 'p1', 'm1'), undefined);
    assert.equal(await resolveFastReasoningEffort(fakeCtx([]), 'p1', 'm1'), undefined);
    assert.equal(await resolveFastReasoningEffort(fakeCtx(undefined), 'p1', 'm1'), undefined);
    assert.equal(await resolveFastReasoningEffort(fakeCtx(['off']), 'other', 'm1'), undefined);
  });

  test('兼容旧接口 supportsReasoningOff：能选出任意快速档位即返回 true', async () => {
    assert.equal(await supportsReasoningOff(fakeCtx(['none', 'high']), 'p1', 'm1'), true);
    assert.equal(await supportsReasoningOff(fakeCtx(['medium', 'high']), 'p1', 'm1'), false);
  });
});
