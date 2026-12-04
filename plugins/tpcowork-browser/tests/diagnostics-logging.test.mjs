import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DesktopTransport } from '../src/host-transport.js';
import { trackBrowserNavigation } from '../src/navigation.js';

test('DesktopTransport emits structured logs on IPC timeout, disconnect and protocol error', async () => {
  const logs = [];
  const carrier = new EventEmitter();
  carrier.connected = true;
  carrier.send = (_message, done) => { done?.(); };

  const transport = new DesktopTransport(carrier, 25, entry => logs.push(entry));
  await assert.rejects(
    transport.call('command', { sessionId: 'sess_browser_1', command: { method: 'navigate' } }),
    /timed out/,
  );
  assert.ok(logs.some(entry => entry.event === 'browser.ipc.timeout' && entry.sessionId === 'sess_browser_1' && entry.data?.op === 'command'));

  const pending = transport.call('command', { sessionId: 'sess_browser_2' });
  carrier.connected = false;
  carrier.emit('disconnect');
  await assert.rejects(pending, /disconnected/);
  assert.ok(logs.some(entry => entry.event === 'browser.ipc.disconnected'));
});

test('trackBrowserNavigation logs did-fail-load with query/credentials stripped from URL', () => {
  const logs = [];
  const guest = new EventEmitter();
  guest.isDestroyed = () => false;
  guest.getURL = () => 'https://example.com/start';
  guest.getTitle = () => 'Example';
  guest.isLoading = () => false;
  guest.navigationHistory = { canGoBack: () => false, canGoForward: () => false };

  const row = { id: 'tab-1', sessionId: 'sess_nav_1' };
  trackBrowserNavigation(row, guest, () => true, () => {}, entry => logs.push(entry));
  guest.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://user:pass@secret.example/path?token=abc123', true);

  assert.equal(row.loadErrorCode, -105);
  assert.equal(row.error, 'ERR_NAME_NOT_RESOLVED');
  const failLog = logs.find(entry => entry.event === 'browser.navigation.did_fail_load');
  assert.ok(failLog);
  assert.equal(failLog.sessionId, 'sess_nav_1');
  assert.equal(failLog.data?.errorCode, -105);
  assert.equal(failLog.data?.url, 'https://secret.example/path');
  assert.ok(!JSON.stringify(failLog).includes('abc123'));
  assert.ok(!JSON.stringify(failLog).includes('pass'));
});
