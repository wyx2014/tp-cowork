/**
 * SSE 流式对话路由测试（`POST /dsh-pet-7340/chat/stream`，Issue #24 B）：
 * 验证 status → delta → done 帧序列、错误帧以及客户端断连 abort 信号透传。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import type { ConfigPaths } from '../config.ts';
import { handleChatRoutes } from './chat.ts';
import type { PetRouteDeps } from './types.ts';

function tempConfig(): { dir: string; configPaths: ConfigPaths } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-stream-route-'));
  const userFile = join(dir, 'config.jsonc');
  writeFileSync(userFile, JSON.stringify({ pets: [{ id: 'main', name: '鲸鲸', display: 'both' }] }), 'utf8');
  return {
    dir,
    configPaths: {
      defaultFile: fileURLToPath(new URL('../../../assets/config.jsonc', import.meta.url)),
      userFile,
      petDir: join(dir, 'pet'),
    },
  };
}

function makeDeps(configPaths: ConfigPaths, chatWithPet: PetRouteDeps['chatWithPet']): PetRouteDeps {
  return {
    configPaths,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    memoryPath: join(configPaths.userFile, '..', 'memory.json'),
    memoryRounds: () => 10,
    readMemory: async () => ({}),
    requirePet: (params: URLSearchParams) => {
      const petId = params.get('pet') ?? '';
      return petId
        ? { ok: true, petId, entry: 'main', conf: {}, pet: { id: petId } }
        : { ok: false, res: { kind: 'json', status: 200, body: { ok: false, reason: 'bad-request' } } };
    },
    chatWithPet,
    deleteHistory: async () => ({ ok: true, removed: 0 }),
    orphanHistory: async () => [],
    deleteOrphans: async () => ({ ok: true, pets: 0, messages: 0 }),
    optionalService: () => undefined,
  } as unknown as PetRouteDeps;
}

describe('POST /chat/stream —— SSE 流式对话路由', () => {
  test('按序推送 status → delta → done，done 携带 ts/text/image/action', async () => {
    const tmp = tempConfig();
    try {
      const deps = makeDeps(tmp.configPaths, async (_petId, _text, _img, opts) => {
        opts?.callbacks?.onStatus?.({ phase: 'tool', toolName: 'call', text: '正在调用 call...' });
        opts?.callbacks?.onDelta?.('你好', '你好');
        opts?.callbacks?.onDelta?.('主人', '你好主人');
        return { ok: true, text: '你好主人', ts: 123456, image: '可爱', action: '挥手' };
      });
      const res = await handleChatRoutes(deps, {
        method: 'POST',
        rest: 'chat/stream',
        url: new URL('http://127.0.0.1/dsh-pet-7340/chat/stream?pet=main&surface=any'),
        body: JSON.stringify({ text: '在吗' }),
      });
      assert.equal(res?.kind, 'sse');
      if (res?.kind === 'sse') {
        const events: Array<{ event: string; data: unknown }> = [];
        await res.run((event, data) => events.push({ event, data }), new AbortController().signal);
        assert.deepEqual(
          events.map((e) => e.event),
          ['status', 'status', 'delta', 'delta', 'done'],
        );
        assert.deepEqual(events[1]?.data, { phase: 'tool', toolName: 'call', text: '正在调用 call...' });
        assert.deepEqual(events[3]?.data, { delta: '主人', text: '你好主人' });
        assert.deepEqual(events[4]?.data, {
          ok: true,
          text: '你好主人',
          ts: 123456,
          image: '可爱',
          action: '挥手',
        });
      }
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test('生成失败时推送 error 事件，不静默结束；非 POST 回 405', async () => {
    const tmp = tempConfig();
    try {
      const deps = makeDeps(tmp.configPaths, async (_petId, _text, _img, opts) => {
        assert.ok(opts?.signal instanceof AbortSignal, '必须把连接中断信号透传给 chatWithPet');
        return { ok: false, reason: 'provider-missing', message: '未配置模型' };
      });
      const wrongMethod = await handleChatRoutes(deps, {
        method: 'GET',
        rest: 'chat/stream',
        url: new URL('http://127.0.0.1/dsh-pet-7340/chat/stream?pet=main&surface=any'),
      });
      assert.equal(wrongMethod?.kind, 'json');
      if (wrongMethod?.kind === 'json') assert.equal(wrongMethod.status, 405);

      const res = await handleChatRoutes(deps, {
        method: 'POST',
        rest: 'chat/stream',
        url: new URL('http://127.0.0.1/dsh-pet-7340/chat/stream?pet=main&surface=any'),
        body: JSON.stringify({ text: '测试' }),
      });
      assert.equal(res?.kind, 'sse');
      if (res?.kind === 'sse') {
        const events: Array<{ event: string; data: unknown }> = [];
        await res.run((event, data) => events.push({ event, data }), new AbortController().signal);
        assert.equal(events[events.length - 1]?.event, 'error');
        assert.deepEqual(events[events.length - 1]?.data, {
          ok: false,
          reason: 'provider-missing',
          message: '未配置模型',
        });
      }
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});
