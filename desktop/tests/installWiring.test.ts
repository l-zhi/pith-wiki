import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AppUpdates } from '../src/main/appUpdates.js';
const state = vi.hoisted(() => ({
  options: null as unknown as ConstructorParameters<typeof AppUpdates>[0], home: '',
  app: null as any, ipc: null as any, native: null as any, children: [] as any[], windows: [] as any[],
}));
vi.mock('../src/main/appUpdates.js', () => ({ AppUpdates: class {
  constructor(options: ConstructorParameters<typeof AppUpdates>[0]) { state.options = options; }
  close() {}
  engineLost() {}
  action() { return { phase: 'downloaded' }; }
} }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Child extends EventEmitter {
    postMessage = vi.fn((m: any) => queueMicrotask(() => this.emit('message', { t: 'res', id: m.id, clientId: m.clientId, ok: true,
      data: m.req.kind === 'app.prepareUpdate' ? { status: 'prepared', targetVersion: m.req.targetVersion, backup: { directory: m.req.destination, warnings: [] } } : { ok: true },
    })));
    kill = vi.fn(() => { this.emit('exit', 0); return true; });
  }
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => false, setWindowOpenHandler: vi.fn(), mainFrame: {} });
    isDestroyed = () => false; loadFile = vi.fn(); loadURL = vi.fn();
    constructor() { super(); state.windows.push(this); }
    static getAllWindows() { return state.windows; }
  }
  const app = Object.assign(new EventEmitter(), { whenReady: async () => {}, getAppPath: () => '/nonexistent-test-app', getVersion: () => '0.6.1',
    getPath: () => state.home, setPath: vi.fn(), setName: vi.fn(), quit: vi.fn(), isPackaged: true, requestSingleInstanceLock: () => true });
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn() });
  const native = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(), quitAndInstall: vi.fn() });
  state.app = app; state.ipc = ipc; state.native = native;
  return { app, ipcMain: ipc, autoUpdater: native, BrowserWindow: Window,
    utilityProcess: { fork: () => { const child = new Child(); state.children.push(child); return child; } }, dialog: {}, shell: {}, Menu: {}, clipboard: {} };
});
const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
beforeEach(async () => {
  Object.defineProperty(process, 'resourcesPath', { value: '/fixture/pith.app/Contents/Resources', configurable: true });
  vi.resetModules(); state.children = []; state.windows = [];
  state.home = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-install-wiring-'));
  const electron = await import('electron');
  electron.app.removeAllListeners(); electron.ipcMain.removeAllListeners(); electron.autoUpdater.removeAllListeners();
  vi.mocked(electron.autoUpdater.checkForUpdates).mockClear(); vi.mocked(electron.autoUpdater.quitAndInstall).mockClear();
  await import('../src/main/index.js'); await Promise.resolve();
});
afterEach(() => {
  fs.rmSync(state.home, { recursive: true, force: true });
  if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
  else Reflect.deleteProperty(process, 'resourcesPath');
});
const run = (verifyPackage = async () => {}) => state.options.install!({ version: '0.7.0', signal: new AbortController().signal, verifyPackage, reviewBackup: async () => false, phase: vi.fn() });

it('wires private receipts, default backup storage, frozen renderer and native installation without restarting the Engine', async () => {
  const pending = run(); await vi.waitFor(() => expect(state.native.checkForUpdates).toHaveBeenCalledTimes(1));
  const child = state.children[0];
  expect(child.postMessage.mock.calls[0][0].req.destination.startsWith(path.join(state.home, 'upgrade-backups'))).toBe(true);
  const renderer = state.windows[0].webContents;
  expect(renderer.send.mock.calls.some(([, msg]: any[]) => msg.t === 'res' && msg.clientId?.startsWith('main-update-'))).toBe(false);
  const request = { t: 'req', id: 10, clientId: 'renderer', req: { kind: 'session.create' } };
  state.ipc.emit('bridge', { sender: state.windows[0].webContents, senderFrame: state.windows[0].webContents.mainFrame }, request);
  expect(renderer.send).toHaveBeenCalledWith('bridge', { t: 'res', id: 10, clientId: 'renderer', ok: false, error: 'engine is unavailable' });
  expect(child.postMessage).not.toHaveBeenCalledWith(request);
  state.native.emit('update-downloaded'); expect(await pending).toBe('installing');
  expect(state.native.quitAndInstall).toHaveBeenCalledTimes(1); expect(state.children).toHaveLength(1);
  const quitting = { preventDefault: vi.fn() }; state.app.emit('before-quit', quitting); expect(quitting.preventDefault).not.toHaveBeenCalled();
});

it('does not automatically spawn a writer when the owned Engine exits during preparation', async () => {
  state.children[0].postMessage.mockImplementation(() => {});
  const pending = expect(run()).rejects.toMatchObject({ recoveryRequired: true });
  state.children[0].emit('exit', 1); await pending;
  expect(state.children).toHaveLength(1); expect(state.native.checkForUpdates).not.toHaveBeenCalled();
});

it('reopens renderer admission after preparation fails and the Engine confirms recovery', async () => {
  await expect(run(async () => { throw new Error('invalid package'); })).rejects.toMatchObject({ recoveryRequired: false });
  const request = { t: 'req', id: 11, clientId: 'renderer', req: { kind: 'session.list' } };
  state.ipc.emit('bridge', { sender: state.windows[0].webContents, senderFrame: state.windows[0].webContents.mainFrame }, request); expect(state.children[0].postMessage).toHaveBeenCalledWith(request);
  expect(state.native.checkForUpdates).not.toHaveBeenCalled();
});
