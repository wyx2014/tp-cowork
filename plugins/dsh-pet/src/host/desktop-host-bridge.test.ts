/**
 * 宿主侧桌面桥接（DesktopHostBridge）与 createDesktopSpawn 内网免下载行为测试。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDesktopPetHost,
  type DesktopPetElectronApi,
  type PetBrowserWindowLike,
  type PetNativeImageLike,
  type PetTrayLike,
  type PetWebContentsLike,
} from '../desktop/host.ts';
import {
  DESKTOP_BRIDGE_CHANNEL,
  DESKTOP_BRIDGE_VERSION,
  PET_EVENT_BRIDGE_REQUEST,
  PET_OP_BRIDGE_RESPONSE,
  PET_OP_START,
  PET_OP_STOP,
  isDesktopPetRequestMessage,
} from '../desktop/protocol.ts';
import { flattenPetList, readAllConfig } from './config.ts';
import {
  canUseDesktopHostBridge,
  createDesktopHostBridge,
  isUnsupportedDesktopBridgeError,
  type DesktopIpcCarrier,
} from './helper/desktop-host-bridge.ts';
import { createDesktopPets } from './plugin/desktop/pets.ts';
import { createDesktopSpawn } from './plugin/desktop/spawn.ts';
import { createDesktopSync } from './plugin/desktop/sync.ts';
import { setPetDisplay } from './routes/config/display.ts';
import type { PetRouteDeps } from './routes/types.ts';
import type { HostContext } from './plugin/context.ts';
import type { FileLogger } from './log-file.ts';

function makeFakeLogger(logs: string[]): FileLogger {
  return {
    file: '',
    isFileLogger: false,
    info: (m: unknown) => logs.push(String(m)),
    warn: (m: unknown) => logs.push(String(m)),
    error: (m: unknown) => logs.push(String(m)),
    debug: (m: unknown) => logs.push(String(m)),
    flush: () => {},
    dispose: () => {},
  } as unknown as FileLogger;
}

class FakeIpcCarrier extends EventEmitter implements DesktopIpcCarrier {
  connected = true;
  readonly sent: unknown[] = [];
  onSend: ((message: unknown) => void) | undefined;

  send = (message: unknown): boolean => {
    if (!this.connected) return false;
    this.sent.push(message);
    this.onSend?.(message);
    return true;
  };
}

function makeFakeContext(port = 4321): HostContext {
  return {
    webServer: {
      port,
      getOrigin: () => `http://127.0.0.1:${port}`,
    },
    emit: () => {},
  } as unknown as HostContext;
}

describe('canUseDesktopHostBridge — 桥接启用门控', () => {
  test('IPC 已连接且未显式覆盖外部 Electron 时启用', () => {
    const carrier = new FakeIpcCarrier();
    assert.equal(canUseDesktopHostBridge(carrier, {}), true);
    assert.equal(canUseDesktopHostBridge(carrier, { DSH_PET_ELECTRON_PATH: '/custom/electron' }), false);
    assert.equal(canUseDesktopHostBridge(carrier, { DSH_PET_DISABLE_HOST_BRIDGE: '1' }), false);
    carrier.connected = false;
    assert.equal(canUseDesktopHostBridge(carrier, {}), false);
  });
});

describe('createDesktopHostBridge — 请求配对与业务转发', () => {
  test('关联 pet:start/pet:stop 并处理主进程发来的 pet:bridge-request 事件', async () => {
    const carrier = new FakeIpcCarrier();
    const responses: Array<Record<string, unknown>> = [];

    carrier.onSend = (message) => {
      if (!isDesktopPetRequestMessage(message)) return;
      if (message.op === PET_OP_START) {
        queueMicrotask(() => {
          carrier.emit('message', {
            type: DESKTOP_BRIDGE_CHANNEL,
            version: DESKTOP_BRIDGE_VERSION,
            kind: 'event',
            id: 'ev-1',
            event: PET_EVENT_BRIDGE_REQUEST,
            payload: { id: 7, method: 'GET', url: '/dsh-pet-7340/config' },
          });
          carrier.emit('message', {
            type: DESKTOP_BRIDGE_CHANNEL,
            version: DESKTOP_BRIDGE_VERSION,
            kind: 'result',
            id: message.id,
            value: { ok: true, windows: 2 },
          });
        });
      } else if (message.op === PET_OP_BRIDGE_RESPONSE) {
        responses.push(message.payload as Record<string, unknown>);
      } else if (message.op === PET_OP_STOP) {
        queueMicrotask(() => {
          carrier.emit('message', {
            type: DESKTOP_BRIDGE_CHANNEL,
            version: DESKTOP_BRIDGE_VERSION,
            kind: 'result',
            id: message.id,
            value: { ok: true },
          });
        });
      }
    };

    const bridge = createDesktopHostBridge({
      carrier,
      bridgeHandler: async (req) => ({
        id: req.id,
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ url: req.url }),
      }),
      log: {},
    });

    const started = await bridge.start({
      pets: [{ id: 'a', size: 280 }],
      trayEnabled: true,
      helperDir: '/tmp/runtime/electron-helper',
      openTarget: 'desktop',
      siteUrl: 'http://127.0.0.1:4321',
    });
    assert.deepEqual(started, { ok: true, windows: 2 });

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(responses.length, 1);
    assert.equal(responses[0].id, 7);
    assert.equal(responses[0].status, 200);
    assert.equal(responses[0].body, JSON.stringify({ url: '/dsh-pet-7340/config' }));

    await bridge.stop('test-done');
    assert.equal(carrier.listenerCount('message'), 0);
    assert.equal(carrier.listenerCount('disconnect'), 0);
  });

  test('错误码判定区分可回退的桥接不可用与真实执行错误', () => {
    const unsupported = Object.assign(new Error('not supported'), { code: 'invalid_operation' });
    const nativeMissing = Object.assign(new Error('unavailable'), { code: 'native_unavailable' });
    const execErr = Object.assign(new Error('bad dir'), { code: 'execution_error' });
    assert.equal(isUnsupportedDesktopBridgeError(unsupported), true);
    assert.equal(isUnsupportedDesktopBridgeError(nativeMissing), true);
    assert.equal(isUnsupportedDesktopBridgeError(execErr), false);
  });
});

describe('createDesktopSpawn — 优先主进程桥接，内网不下载外部 Electron', () => {
  test('存在 IPC 主进程时直接走 pet:start 并在配置变更时先 pet:stop 再重启', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-pet-intranet-'));
    const savedHome = process.env.DSH_HOME;
    const savedElectronPath = process.env.DSH_PET_ELECTRON_PATH;
    const savedDisplay = process.env.DISPLAY;
    t.after(() => {
      if (savedHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = savedHome;
      if (savedElectronPath === undefined) delete process.env.DSH_PET_ELECTRON_PATH;
      else process.env.DSH_PET_ELECTRON_PATH = savedElectronPath;
      if (savedDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = savedDisplay;
      rmSync(home, { recursive: true, force: true });
    });
    // 模拟完全空白的内网环境：无 $DSH_HOME/electron，无 DSH_PET_ELECTRON_PATH
    process.env.DSH_HOME = home;
    delete process.env.DSH_PET_ELECTRON_PATH;
    if (process.platform === 'linux') process.env.DISPLAY = ':0';

    const helperDir = join(home, 'runtime', 'electron-helper');
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(join(helperDir, 'index.html'), '<html></html>');
    writeFileSync(join(helperDir, 'preload.js'), '');

    const carrier = new FakeIpcCarrier();
    const ops: string[] = [];
    carrier.onSend = (message) => {
      if (!isDesktopPetRequestMessage(message)) return;
      ops.push(message.op);
      queueMicrotask(() => {
        carrier.emit('message', {
          type: DESKTOP_BRIDGE_CHANNEL,
          version: DESKTOP_BRIDGE_VERSION,
          kind: 'result',
          id: message.id,
          value: message.op === PET_OP_START ? { ok: true, windows: 1 } : { ok: true },
        });
      });
    };

    const logs: string[] = [];
    const reports: string[] = [];
    const spawn = createDesktopSpawn({
      ctx: makeFakeContext(4321),
      getHandlePetRoute: () => async () => ({ kind: 'json', status: 200, obj: { ok: true } }),
      log: makeFakeLogger(logs),
      reportDownload: (text) => reports.push(text),
      thumbUserRoot: home,
      getHasDesktopPet: () => true,
      desktopPetList: () => [{ id: 'main', size: 320 }],
      getTrayOn: () => true,
      desktopBridge: { carrier, env: {}, helperDir },
    });

    spawn.startHelper();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(ops, [PET_OP_START]);
    assert.ok(logs.some((line) => line.includes('desktop host bridge')));
    assert.equal(
      logs.some((line) => line.includes('开始下载 Electron')),
      false,
      '内网经主进程桥接启动时绝不应触发外部 Electron 下载',
    );
    assert.equal(reports.length, 0);

    await spawn.stopHelperAndWait('desktop-config-change');
    assert.deepEqual(ops, [PET_OP_START, PET_OP_STOP]);

    spawn.startHelper();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(ops, [PET_OP_START, PET_OP_STOP, PET_OP_START]);

    await spawn.stopHelperAndWait('dispose');
    spawn.markDisposed();
  });

  test('主进程返回 execution_error 时报告失败且不回退到公网下载 Electron', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-pet-intranet-err-'));
    const savedHome = process.env.DSH_HOME;
    const savedDisplay = process.env.DISPLAY;
    t.after(() => {
      if (savedHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = savedHome;
      if (savedDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = savedDisplay;
      rmSync(home, { recursive: true, force: true });
    });
    process.env.DSH_HOME = home;
    if (process.platform === 'linux') process.env.DISPLAY = ':0';

    const carrier = new FakeIpcCarrier();
    carrier.onSend = (message) => {
      if (!isDesktopPetRequestMessage(message)) return;
      queueMicrotask(() => {
        carrier.emit('message', {
          type: DESKTOP_BRIDGE_CHANNEL,
          version: DESKTOP_BRIDGE_VERSION,
          kind: 'result',
          id: message.id,
          error: { code: 'execution_error', message: 'helperDir missing' },
        });
      });
    };

    const logs: string[] = [];
    const reports: string[] = [];
    const spawn = createDesktopSpawn({
      ctx: makeFakeContext(4321),
      getHandlePetRoute: () => async () => ({ kind: 'json', status: 200, obj: { ok: true } }),
      log: makeFakeLogger(logs),
      reportDownload: (text) => reports.push(text),
      thumbUserRoot: home,
      getHasDesktopPet: () => true,
      desktopPetList: () => [{ id: 'main', size: 320 }],
      getTrayOn: () => true,
      desktopBridge: { carrier, env: {}, helperDir: join(home, 'runtime', 'electron-helper') },
    });

    spawn.startHelper();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(reports.some((text) => text.includes('helperDir missing')));
    assert.equal(
      logs.some((line) => line.includes('开始下载 Electron')),
      false,
      '主进程执行报错不应回退下载公网 Electron',
    );
    spawn.markDisposed();
  });
});

interface TrackedTrayMenuItem {
  readonly label: string;
  readonly checked?: boolean;
  readonly click?: () => void;
}

interface TrackedTrayRecord {
  tooltip: string;
  menuUpdates: number;
  menu: TrackedTrayMenuItem[];
  destroyed: boolean;
}

class FakePetWebContents extends EventEmitter implements PetWebContentsLike {
  readonly id: number;
  destroyed = false;

  constructor(id: number) {
    super();
    this.id = id;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  send(): void {}
  setBackgroundThrottling(): void {}
  setZoomFactor(): void {}
  focus(): void {}
  setWindowOpenHandler(): void {}
}

class FakePetBrowserWindow extends EventEmitter implements PetBrowserWindowLike {
  readonly id: number;
  readonly webContents: FakePetWebContents;
  destroyed = false;
  visible = false;
  focused = false;
  bounds = { x: 0, y: 0, width: 400, height: 400 };

  constructor(id: number, wcId: number) {
    super();
    this.id = id;
    this.webContents = new FakePetWebContents(wcId);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible;
  }

  isFocused(): boolean {
    return this.focused;
  }

  showInactive(): void {
    this.visible = true;
    this.emit('show');
  }

  focus(): void {
    this.focused = true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.webContents.destroyed = true;
    this.emit('closed');
  }

  getBounds() {
    return { ...this.bounds };
  }

  getContentBounds() {
    return { ...this.bounds };
  }

  setContentBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds };
  }

  setAlwaysOnTop(): void {}
  setVisibleOnAllWorkspaces(): void {}
  setIgnoreMouseEvents(): void {}
  setSkipTaskbar(): void {}
  async loadURL(): Promise<void> {}
}

function createLinuxTrayEnv() {
  let nextWinId = 10;
  let nextWcId = 100;
  const windows: FakePetBrowserWindow[] = [];
  const trays: TrackedTrayRecord[] = [];
  const screenEmitter = new EventEmitter();
  const powerEmitter = new EventEmitter();

  class TrackedBrowserWindow extends FakePetBrowserWindow {
    constructor() {
      super(++nextWinId, ++nextWcId);
      windows.push(this);
    }

    static fromWebContents(wc: PetWebContentsLike): PetBrowserWindowLike | null {
      return windows.find((win) => win.webContents === wc) ?? null;
    }
  }

  class TrackedTray implements PetTrayLike {
    readonly record: TrackedTrayRecord = { tooltip: '', menuUpdates: 0, menu: [], destroyed: false };

    constructor() {
      trays.push(this.record);
    }

    setToolTip(toolTip: string): void {
      this.record.tooltip = toolTip;
    }

    setContextMenu(menu: unknown): void {
      this.record.menuUpdates += 1;
      this.record.menu = menu as TrackedTrayMenuItem[];
    }

    popUpContextMenu(): void {}
    on(): void {}

    destroy(): void {
      this.record.destroyed = true;
    }
  }

  const display = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    size: { width: 1920, height: 1080 },
    scaleFactor: 1,
  };

  const makeImage = (): PetNativeImageLike => {
    const img: PetNativeImageLike = {
      isEmpty: () => false,
      resize: () => img,
      setTemplateImage: () => {},
      getSize: () => ({ width: 16, height: 16 }),
      toJPEG: () => Buffer.from(''),
    };
    return img;
  };

  const api: DesktopPetElectronApi = {
    BrowserWindow: TrackedBrowserWindow,
    ipcMain: { on() {}, off() {}, handle() {}, removeHandler() {} },
    screen: {
      getAllDisplays: () => [display],
      getPrimaryDisplay: () => display,
      getCursorScreenPoint: () => ({ x: 500, y: 500 }),
      getDisplayMatching: () => display,
      on: (event, listener) => {
        screenEmitter.on(event, listener);
      },
      off: (event, listener) => {
        screenEmitter.off(event, listener);
      },
    },
    session: {
      fromPartition: () => ({ webRequest: { onBeforeSendHeaders() {} } }),
    },
    shell: { openExternal: async () => {} },
    Tray: TrackedTray,
    Menu: { buildFromTemplate: (template) => template },
    nativeImage: { createFromPath: () => makeImage() },
    powerMonitor: {
      on: (event, listener) => {
        powerEmitter.on(event, listener);
      },
      off: (event, listener) => {
        powerEmitter.off(event, listener);
      },
    },
    desktopCapturer: { getSources: async () => [] },
  };

  return {
    api,
    trays,
    activeWindowCount: () => windows.filter((win) => !win.destroyed).length,
  };
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitUntil timed out: ${label}`);
}

const PET_PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('createDesktopSync + createDesktopSpawn — Linux 托盘原地刷新回归', () => {
  function setupLinuxBridgeChain(t: { after: (fn: () => void | Promise<void>) => void }) {
    const savedDisplay = process.env.DISPLAY;
    if (process.platform === 'linux') process.env.DISPLAY = ':0';
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-pet-linux-tray-'));
    const userRoot = join(workDir, 'dsh-pet');
    const petConfigDir = join(userRoot, 'pet');
    const userConfigPath = join(userRoot, 'main-config.jsonc');
    mkdirSync(petConfigDir, { recursive: true });

    const configPaths = {
      defaultFile: join(PET_PACKAGE_ROOT, 'assets', 'config.jsonc'),
      userFile: userConfigPath,
      petDir: petConfigDir,
    };
    const defaultMainPet = (readAllConfig(configPaths).main.pets as Array<Record<string, unknown>>)[0];
    writeFileSync(
      userConfigPath,
      JSON.stringify({ trayEnabled: true, pets: [{ ...defaultMainPet, display: 'desktop' }] }, null, 2),
      'utf8',
    );

    const linux = createLinuxTrayEnv();
    const mainWindow = new FakePetBrowserWindow(1, 1);
    const petHost = createDesktopPetHost(linux.api, { window: () => mainWindow, platform: 'linux' });

    const carrier = new FakeIpcCarrier();
    const ops: string[] = [];
    carrier.onSend = (message) => {
      if (isDesktopPetRequestMessage(message) && message.op !== PET_OP_BRIDGE_RESPONSE) {
        ops.push(message.op);
      }
      queueMicrotask(() => {
        void petHost.handleHost(message, (replyMsg) => {
          queueMicrotask(() => carrier.emit('message', replyMsg));
        });
      });
    };

    const logs: string[] = [];
    const helperDir = join(PET_PACKAGE_ROOT, 'runtime', 'electron-helper');
    const effectivePetList = () => flattenPetList(readAllConfig(configPaths));
    let requestRestart = (): Promise<void> => Promise.resolve();

    const handlePetRoute = async (rawUrl: string, method: string, body?: string) => {
      const parsed = new URL(rawUrl, 'http://127.0.0.1:4321');
      const rest = parsed.pathname.replace(/^\/dsh-pet-7340\/?/, '');
      if (rest === 'config' && method === 'GET') {
        return { kind: 'json' as const, status: 200, obj: readAllConfig(configPaths) };
      }
      if (rest === 'pet-display' && method === 'POST') {
        return setPetDisplay(
          {
            configPaths,
            userConfigPath,
            userRoot,
            petConfigDir,
            state: { writeSection() {} },
            lock: { release() {} },
            requestRestart: () => requestRestart(),
          } as unknown as PetRouteDeps,
          { method, rest, body, url: parsed },
        );
      }
      return { kind: 'json' as const, status: 404, obj: { error: 'not-found' } };
    };

    const pets = createDesktopPets({ configPaths, effectivePetList, log: makeFakeLogger(logs) });
    const spawn = createDesktopSpawn({
      ctx: makeFakeContext(4321),
      getHandlePetRoute: () => handlePetRoute,
      log: makeFakeLogger(logs),
      reportDownload: () => {},
      thumbUserRoot: userRoot,
      ...pets,
      desktopBridge: { carrier, env: {}, helperDir },
    });
    const sync = createDesktopSync({ log: makeFakeLogger(logs), ...pets, ...spawn });
    requestRestart = sync.requestRestart;

    t.after(async () => {
      await spawn.stopHelperAndWait('test-cleanup');
      spawn.markDisposed();
      await petHost.dispose();
      rmSync(workDir, { recursive: true, force: true });
      if (savedDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = savedDisplay;
    });

    return { linux, ops, logs, spawn, sync, configPaths, userConfigPath, defaultMainPet };
  }

  test('Linux 下连续点击托盘 TPCowork 5 次：0 次 pet:stop、始终仅 1 个 Tray 且原地更新菜单无误报', async (t) => {
    const { linux, ops, spawn, configPaths } = setupLinuxBridgeChain(t);
    const consoleErrors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map((arg) => String(arg)).join(' '));
    };
    t.after(() => {
      console.error = origError;
    });

    spawn.startHelper();
    await waitUntil(() => linux.trays.length === 1 && linux.trays[0].menuUpdates === 1, 'initial tray ready');

    const singletonTray = linux.trays[0];
    assert.equal(singletonTray.tooltip, 'TPCowork 桌面宠物');
    assert.equal(singletonTray.menu.length, 1);
    assert.equal(singletonTray.menu[0].label, 'TPCowork');
    assert.equal(singletonTray.menu[0].checked, true);
    assert.equal(linux.activeWindowCount(), 1);

    const clicks = 5;
    for (let i = 1; i <= clicks; i += 1) {
      const item = singletonTray.menu.find((entry) => entry.label === 'TPCowork');
      assert.ok(item?.click, `第 ${i} 次点击前应存在 TPCowork 菜单项`);
      item.click();
      await waitUntil(() => singletonTray.menuUpdates === i + 1, `click #${i} menu refreshed`);

      const expectVisible = i % 2 === 0;
      assert.equal(singletonTray.menu[0].checked, expectVisible);
      assert.equal(linux.activeWindowCount(), expectVisible ? 1 : 0);
      assert.equal(
        (readAllConfig(configPaths).main.pets as Array<{ display: string }>)[0].display,
        expectVisible ? 'desktop' : 'none',
      );
    }

    assert.equal(ops.filter((op) => op === PET_OP_STOP).length, 0, '托盘点击切换显示不应触发 pet:stop');
    assert.equal(ops.filter((op) => op === PET_OP_START).length, clicks + 1);
    assert.equal(linux.trays.length, 1, '全过程只能创建 1 个单例 Tray，禁止销毁重建');
    assert.equal(linux.trays.filter((tray) => tray.destroyed).length, 0);
    assert.equal(singletonTray.menuUpdates, clicks + 1);
    assert.equal(
      consoleErrors.some((line) => line.includes('desktop pet stopped')),
      false,
      '原地刷新不应取消挂起请求或打出 desktop pet stopped 报错',
    );
  });

  test('仍有桌面宠时显式设置 trayEnabled=false：原地 pet:start 正常销毁托盘并保留桌面窗口', async (t) => {
    const { linux, ops, spawn, sync, userConfigPath, defaultMainPet } = setupLinuxBridgeChain(t);

    spawn.startHelper();
    await waitUntil(() => linux.trays.length === 1 && linux.trays[0].menuUpdates === 1, 'initial tray ready');
    assert.equal(linux.trays[0].destroyed, false);
    assert.equal(linux.activeWindowCount(), 1);

    writeFileSync(
      userConfigPath,
      JSON.stringify({ trayEnabled: false, pets: [{ ...defaultMainPet, display: 'desktop' }] }, null, 2),
      'utf8',
    );
    await sync.requestRestart();
    await waitUntil(() => linux.trays[0].destroyed === true, 'tray destroyed after trayEnabled=false');

    assert.equal(ops.filter((op) => op === PET_OP_STOP).length, 0);
    assert.equal(ops.filter((op) => op === PET_OP_START).length, 2);
    assert.equal(linux.trays.length, 1);
    assert.equal(linux.trays[0].destroyed, true);
    assert.equal(linux.activeWindowCount(), 1);
  });

  test('桌面显示与托盘同时关闭时：reloadDesktopBridge 返回 false 并走 stopHelperAndWait 发送 pet:stop 彻底清理', async (t) => {
    const { linux, ops, spawn, sync, userConfigPath, defaultMainPet } = setupLinuxBridgeChain(t);

    spawn.startHelper();
    await waitUntil(() => linux.trays.length === 1 && linux.trays[0].menuUpdates === 1, 'initial tray ready');

    writeFileSync(
      userConfigPath,
      JSON.stringify({ trayEnabled: false, pets: [{ ...defaultMainPet, display: 'none' }] }, null, 2),
      'utf8',
    );
    await sync.requestRestart();

    assert.deepEqual(ops, [PET_OP_START, PET_OP_STOP]);
    assert.equal(linux.activeWindowCount(), 0);
    assert.equal(linux.trays.length, 1);
    assert.equal(linux.trays[0].destroyed, true);
  });

  test('activeBridge.start() 抛错时清理旧桥接并 detach，随后自动回退到重建路径', async (t) => {
    const savedDisplay = process.env.DISPLAY;
    if (process.platform === 'linux') process.env.DISPLAY = ':0';
    const home = mkdtempSync(join(tmpdir(), 'dsh-pet-reload-err-'));
    t.after(() => {
      rmSync(home, { recursive: true, force: true });
      if (savedDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = savedDisplay;
    });

    const carrier = new FakeIpcCarrier();
    const ops: string[] = [];
    let startCalls = 0;
    carrier.onSend = (message) => {
      if (!isDesktopPetRequestMessage(message)) return;
      ops.push(message.op);
      if (message.op === PET_OP_START) {
        startCalls += 1;
        const callIndex = startCalls;
        queueMicrotask(() => {
          if (callIndex === 2) {
            carrier.emit('message', {
              type: DESKTOP_BRIDGE_CHANNEL,
              version: DESKTOP_BRIDGE_VERSION,
              kind: 'result',
              id: message.id,
              error: { code: 'bridge_error', message: 'simulated ipc glitch' },
            });
            return;
          }
          carrier.emit('message', {
            type: DESKTOP_BRIDGE_CHANNEL,
            version: DESKTOP_BRIDGE_VERSION,
            kind: 'result',
            id: message.id,
            value: { ok: true, windows: 1 },
          });
        });
      } else if (message.op === PET_OP_STOP) {
        queueMicrotask(() => {
          carrier.emit('message', {
            type: DESKTOP_BRIDGE_CHANNEL,
            version: DESKTOP_BRIDGE_VERSION,
            kind: 'result',
            id: message.id,
            value: { ok: true },
          });
        });
      }
    };

    const logs: string[] = [];
    const spawn = createDesktopSpawn({
      ctx: makeFakeContext(4321),
      getHandlePetRoute: () => async () => ({ kind: 'json', status: 200, obj: { ok: true } }),
      log: makeFakeLogger(logs),
      reportDownload: () => {},
      thumbUserRoot: home,
      getHasDesktopPet: () => true,
      desktopPetList: () => [{ id: 'main', size: 320 }],
      getTrayOn: () => true,
      desktopBridge: { carrier, env: {}, helperDir: join(PET_PACKAGE_ROOT, 'runtime', 'electron-helper') },
    });
    const sync = createDesktopSync({
      log: makeFakeLogger(logs),
      logDesktopDecision: () => {},
      desktopPetList: () => [{ id: 'main', size: 320 }],
      ...spawn,
    });
    t.after(async () => {
      await spawn.stopHelperAndWait('cleanup');
      spawn.markDisposed();
    });

    spawn.startHelper();
    await waitUntil(() => ops.length === 1, 'initial start');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(carrier.listenerCount('message'), 1);

    await sync.requestRestart();
    await waitUntil(() => ops.length === 3, 'fallback start after reload error');
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(ops, [PET_OP_START, PET_OP_START, PET_OP_START]);
    assert.equal(carrier.listenerCount('message'), 1, '旧桥接必须已 detach，不得泄漏监听');
    assert.equal(carrier.listenerCount('disconnect'), 1);
    assert.ok(logs.some((line) => line.includes('桌面主进程原地重载桌宠失败，回退重启')));
  });

  test('pendingHostBridge 首次启动未完成时触发 requestRestart：复用同一桥接且不被旧请求覆盖或 detach', async (t) => {
    const savedDisplay = process.env.DISPLAY;
    if (process.platform === 'linux') process.env.DISPLAY = ':0';
    const home = mkdtempSync(join(tmpdir(), 'dsh-pet-pending-race-'));
    t.after(() => {
      rmSync(home, { recursive: true, force: true });
      if (savedDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = savedDisplay;
    });

    const carrier = new FakeIpcCarrier();
    const sentStarts: Array<{ id: string; size: number }> = [];
    const pendingReplies: Array<(ok: boolean) => void> = [];
    carrier.onSend = (message) => {
      if (!isDesktopPetRequestMessage(message)) return;
      if (message.op === PET_OP_START) {
        const payload = message.payload as { pets: Array<{ size: number }> };
        sentStarts.push({ id: message.id, size: payload.pets[0]?.size ?? 0 });
        pendingReplies.push((ok) => {
          carrier.emit('message', {
            type: DESKTOP_BRIDGE_CHANNEL,
            version: DESKTOP_BRIDGE_VERSION,
            kind: 'result',
            id: message.id,
            ...(ok ? { value: { ok: true, windows: 1 } } : { error: { code: 'bridge_error', message: 'stale fail' } }),
          });
        });
      } else if (message.op === PET_OP_STOP) {
        queueMicrotask(() => {
          carrier.emit('message', {
            type: DESKTOP_BRIDGE_CHANNEL,
            version: DESKTOP_BRIDGE_VERSION,
            kind: 'result',
            id: message.id,
            value: { ok: true },
          });
        });
      }
    };

    let currentSize = 300;
    const logs: string[] = [];
    const spawn = createDesktopSpawn({
      ctx: makeFakeContext(4321),
      getHandlePetRoute: () => async () => ({ kind: 'json', status: 200, obj: { ok: true } }),
      log: makeFakeLogger(logs),
      reportDownload: () => {},
      thumbUserRoot: home,
      getHasDesktopPet: () => true,
      desktopPetList: () => [{ id: 'main', size: currentSize }],
      getTrayOn: () => true,
      desktopBridge: { carrier, env: {}, helperDir: join(PET_PACKAGE_ROOT, 'runtime', 'electron-helper') },
    });
    const sync = createDesktopSync({
      log: makeFakeLogger(logs),
      logDesktopDecision: () => {},
      desktopPetList: () => [{ id: 'main', size: currentSize }],
      ...spawn,
    });
    t.after(async () => {
      await spawn.stopHelperAndWait('cleanup');
      spawn.markDisposed();
    });

    // 首次 start 仍在 pending 中（未回包）
    spawn.startHelper();
    assert.equal(sentStarts.length, 1);
    assert.equal(sentStarts[0].size, 300);

    // 立刻变更配置并触发 requestRestart：应复用同一 pendingHostBridge 发送新配置，不另建第二套桥接
    currentSize = 420;
    const restartPromise = sync.requestRestart();
    await waitUntil(() => sentStarts.length === 2, 'second start sent on pending bridge');
    assert.equal(sentStarts[1].size, 420);
    assert.equal(carrier.listenerCount('message'), 1, '只能存在 1 套 DesktopHostBridge');

    // 先让旧的首次 start 失败返回（模拟乱序/陈旧失败），不应把正在生效的桥接 detach 掉
    pendingReplies[0](false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(carrier.listenerCount('message'), 1);

    // 再让新配置的 start 成功返回
    pendingReplies[1](true);
    await restartPromise;
    assert.equal(carrier.listenerCount('message'), 1);

    // 后续再次 requestRestart 仍直接复用该桥接
    currentSize = 480;
    const nextRestart = sync.requestRestart();
    await waitUntil(() => sentStarts.length === 3, 'third start reuses promoted hostBridge');
    assert.equal(sentStarts[2].size, 480);
    pendingReplies[2](true);
    await nextRestart;
    assert.equal(carrier.listenerCount('message'), 1);
  });
});
