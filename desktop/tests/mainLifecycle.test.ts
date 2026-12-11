import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const state = vi.hoisted(() => ({
  app: null as any, ipc: null as any, children: [] as any[], windows: [] as any[], notifications: [] as any[],
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Child extends EventEmitter {
    postMessage = vi.fn();
    kill = vi.fn(() => true);
  }
  class Notification extends EventEmitter {
    static isSupported = () => true;
    show = vi.fn(); close = vi.fn();
    constructor(public options: unknown) { super(); state.notifications.push(this); }
  }
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => false, setWindowOpenHandler: vi.fn(), mainFrame: {},
      session: { setPermissionRequestHandler: vi.fn(), webRequest: { onBeforeRequest: vi.fn() } } });
    isDestroyed = () => false;
    isFocused = vi.fn(() => false);
    isMinimized = vi.fn(() => true);
    restore = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    loadFile = vi.fn(async () => {});
    loadURL = vi.fn(async () => {});
    destroy = vi.fn(() => { this.emit('closed'); });
    constructor(public options?: unknown) { super(); state.windows.push(this); }
    static getAllWindows() { return state.windows; }
  }
  const app = new EventEmitter() as any;
  app.whenReady = async () => {};
  app.getAppPath = () => '/nonexistent-pith-test-app';
  app.getVersion = () => '0.6.1';
  app.getLocale = () => 'en-US';
  app.getPath = () => '/fixture/existing-browser-data';
  app.setPath = vi.fn();
  app.setName = vi.fn();
  app.quit = vi.fn();
  app.isPackaged = false;
  app.requestSingleInstanceLock = vi.fn(() => true);
  state.app = app;
  state.ipc = new EventEmitter();
  state.ipc.handle = vi.fn();
  return {
    app, BrowserWindow: Window, Notification, ipcMain: state.ipc,
    safeStorage: { isEncryptionAvailable: () => false },
    utilityProcess: { fork: vi.fn(() => { const child = new Child(); state.children.push(child); return child; }) },
    dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
    shell: { openExternal: vi.fn(async () => {}), openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() },
    Menu: {}, clipboard: {},
  };
});
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

async function loadMain(packaged = false, lockAcquired = true) {
  vi.resetModules();
  state.children = [];
  state.windows = [];
  state.notifications = [];
  const electron = await import('electron');
  electron.app.removeAllListeners();
  electron.ipcMain.removeAllListeners();
  vi.mocked(electron.ipcMain.handle).mockClear();
  vi.mocked(electron.app.quit).mockClear();
  Object.defineProperty(electron.app, 'isPackaged', { value: packaged, configurable: true });
  vi.mocked(electron.app.requestSingleInstanceLock).mockReset().mockReturnValue(lockAcquired);
  await import('../src/main/index.js');
  await flush();
}
const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
beforeEach(async () => {
  Object.defineProperty(process, 'resourcesPath', { value: '/fixture/pith.app/Contents/Resources', configurable: true });
  await loadMain();
});
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
  if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
  else Reflect.deleteProperty(process, 'resourcesPath');
});

describe('main lifecycle wiring', () => {
  it('uses the Pith display name without changing existing browser storage', () => {
    expect(state.app.setName).toHaveBeenCalledWith('Pith');
    expect(state.app.setPath).toHaveBeenCalledWith('userData', '/fixture/existing-browser-data');
    expect(state.windows[0].options.title).toBe('Pith');
    expect(state.windows[0].options.titleBarStyle).toBe(process.platform === 'darwin' ? 'hiddenInset' : undefined);
  });

  it('guards in-window navigation, external opens, and source IPC against arbitrary URI schemes', async () => {
    const electron = await import('electron');
    const openExternal = vi.mocked(electron.shell.openExternal).mockClear();
    const openPath = vi.mocked(electron.shell.openPath).mockClear();
    const showItemInFolder = vi.mocked(electron.shell.showItemInFolder).mockClear();
    const owner = state.windows[0];
    const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const handler = (name: string) => vi.mocked(electron.ipcMain.handle).mock.calls.find(([kind]) => kind === name)![1];

    const appFileUrl = pathToFileURL(owner.loadFile.mock.calls[0][0]).href;
    const allowNav = { preventDefault: vi.fn() };
    owner.webContents.emit('will-navigate', allowNav, appFileUrl + '#section');
    expect(allowNav.preventDefault).not.toHaveBeenCalled();

    for (const blocked of ['https://example.test/', 'javascript:alert(1)', 'file:///etc/passwd', 'not a url']) {
      const nav = { preventDefault: vi.fn() };
      owner.webContents.emit('will-navigate', nav, blocked);
      expect(nav.preventDefault).toHaveBeenCalledTimes(1);
    }

    const windowOpen = owner.webContents.setWindowOpenHandler.mock.calls[0][0];
    expect(windowOpen({ url: 'https://example.test/docs' })).toEqual({ action: 'deny' });
    expect(windowOpen({ url: 'http://example.test/' })).toEqual({ action: 'deny' });
    expect(openExternal).toHaveBeenCalledTimes(2);

    openExternal.mockClear();
    for (const bad of ['file:///Applications/Calculator.app', 'javascript:alert(1)', 'smb://host/share', 'mailto:a@b.c', '::invalid']) {
      expect(windowOpen({ url: bad })).toEqual({ action: 'deny' });
    }
    expect(openExternal).not.toHaveBeenCalled();

    const openSource = handler('os.openSource');
    const revealSource = handler('os.revealSource');
    expect(await openSource(event as never, 'https://example.test/a')).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledWith('https://example.test/a');
    expect(await openSource(event as never, '/tmp/report.pdf')).toEqual({ ok: true });
    expect(await openSource(event as never, 'C:\\Users\\demo\\note.md')).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledWith('/tmp/report.pdf');
    expect(openPath).toHaveBeenCalledWith('C:\\Users\\demo\\note.md');

    openPath.mockClear();
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'smb://server/share/a.exe', 'ms-msdt:/id']) {
      expect(await openSource(event as never, bad)).toEqual({ ok: false, error: 'unsupported scheme' });
      expect(await revealSource(event as never, bad)).toEqual({ ok: false, error: 'unsupported scheme' });
    }
    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();

    expect(await revealSource(event as never, 'C:\\Users\\demo\\note.md')).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith('C:\\Users\\demo\\note.md');
  });
  it('restricts account requests to the expected document of the main window', async () => {
    const electron = await import('electron');
    const handler = () => vi.mocked(electron.ipcMain.handle).mock.calls.find(([channel]) => channel === 'account.request')![1];
    vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5273');
    await loadMain();
    const web = state.windows[0].webContents;
    web.mainFrame.url = 'http://localhost:5273/';
    const event = { sender: web, senderFrame: web.mainFrame };
    const outgoing = vi.fn(async () => Response.json({ expires_in: 300 }, { status: 202 }));
    vi.stubGlobal('fetch', outgoing);
    expect(await handler()({ ...event, senderFrame: { url: web.mainFrame.url } } as never, 'sendCode', 'user@example.com'))
      .toMatchObject({ ok: false, error: 'account_unavailable' });
    web.mainFrame.url = 'https://example.test/';
    expect(await handler()(event as never, 'logout')).toMatchObject({ ok: false, error: 'account_unavailable' });
    web.mainFrame.url = 'http://localhost:5273/';
    expect(await handler()(event as never, 'login', 'user@example.com', 123456)).toMatchObject({ ok: false, error: 'invalid_code_format' });
    expect(outgoing).not.toHaveBeenCalled();
    expect(await handler()(event as never, 'sendCode', 'user@example.com')).toEqual({ ok: true, data: { expiresIn: 300 } });
    expect(outgoing).toHaveBeenCalledTimes(1);
    await loadMain(true);
    const releaseWindow = state.windows[0];
    expect(releaseWindow.loadURL).not.toHaveBeenCalled();
    const releaseFrame = releaseWindow.webContents.mainFrame;
    const releaseEvent = { sender: releaseWindow.webContents, senderFrame: releaseFrame };
    releaseFrame.url = 'http://localhost:5273/';
    expect(await handler()(releaseEvent as never, 'sendCode', 'user@example.com'))
      .toMatchObject({ ok: false, error: 'account_unavailable' });
    expect(outgoing).toHaveBeenCalledTimes(1);
    releaseFrame.url = pathToFileURL(releaseWindow.loadFile.mock.calls[0][0]).href + '#profile';
    expect(await handler()(releaseEvent as never, 'sendCode', 'user@example.com')).toEqual({ ok: true, data: { expiresIn: 300 } });
    expect(outgoing).toHaveBeenLastCalledWith('https://cloudbase-4gb36ptu13ae704a-1255367299.ap-shanghai.app.tcloudbase.com/v1/auth/code',
      expect.objectContaining({ body: JSON.stringify({ tenant_id: 'pith', email: 'user@example.com' }) }));
  });

  it('resolves large output paths through Engine and exports the prepared snapshot without leaking the path receipt', async () => {
    const electron = await import('electron');
    const handler = vi.mocked(electron.ipcMain.handle).mock.calls.find(([name]) => name === 'os.exportFile')![1];
    const owner = state.windows[0], event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, child = state.children[0];
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-large-export-ipc-')));
    const file = path.join(root, 'large.bin'), target = path.join(root, 'copy.bin'), bytes = Buffer.alloc(9 * 1024 * 1024, 0xab);
    fs.writeFileSync(file, bytes);
    const { fileRevision } = await import('../../src/wiki/export.js');
    const revision = fileRevision(fs.statSync(file, { bigint: true }));
    child.postMessage.mockImplementation((msg: any) => {
      expect(msg.req).toEqual({ kind: 'library.outputExportSource', wikiPath: 'output/large.bin', revision });
      child.emit('message', { t: 'res', id: msg.id, clientId: msg.clientId, ok: true,
        data: { file, fileName: 'large.bin', bytes: bytes.length, revision } });
    });
    const show = vi.mocked(electron.dialog.showSaveDialog).mockReset().mockImplementation(async () => {
      fs.writeFileSync(file, 'changed after snapshot'); return { canceled: false, filePath: target };
    });
    try {
      expect(await handler(event as never, { wikiPath: 'output/large.bin', revision, file: '/ignored-renderer-path' })).toMatchObject({ status: 'saved', bytes: bytes.length });
      expect(fs.readFileSync(target).equals(bytes)).toBe(true);
      expect(show).toHaveBeenCalledOnce();
      expect(owner.webContents.send.mock.calls.some((args: unknown[]) => JSON.stringify(args).includes(file))).toBe(false);
      const calls = child.postMessage.mock.calls.length;
      state.ipc.emit('bridge', event, { t: 'req', id: 55, clientId: 'renderer', req: { kind: 'library.outputExportSource', wikiPath: 'output/large.bin', revision } });
      state.ipc.emit('bridge', event, { t: 'req', id: -3, clientId: 'main-export-forged', req: { kind: 'app.bootstrap' } });
      expect(child.postMessage).toHaveBeenCalledTimes(calls);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('shares native export ownership across Markdown and binary formats and preserves selected output bytes', async () => {
    const electron = await import('electron');
    const binary = vi.mocked(electron.ipcMain.handle).mock.calls.find(([name]) => name === 'os.exportFile')![1];
    const markdown = vi.mocked(electron.ipcMain.handle).mock.calls.find(([name]) => name === 'os.exportMarkdown')![1];
    const owner = state.windows[0], event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-binary-export-ipc-')));
    const bytes = Buffer.from([0, 0xff, 0x80, 3]), input = { fileName: 'archive.bin', base64: bytes.toString('base64') };
    const show = vi.mocked(electron.dialog.showSaveDialog).mockReset();
    try {
      expect(await binary({ ...event, senderFrame: {} } as never, input)).toMatchObject({ status: 'error' });
      expect(show).not.toHaveBeenCalled();
      let choose!: (value: Electron.SaveDialogReturnValue) => void;
      show.mockReturnValueOnce(new Promise(resolve => { choose = resolve; }));
      const pending = binary(event as never, input);
      expect(await markdown(event as never, { fileName: 'other.md', content: 'other' })).toMatchObject({ status: 'error' });
      expect(show.mock.calls[0].at(-1)).toMatchObject({ defaultPath: 'archive.bin', filters: [{ name: 'BIN', extensions: ['bin'] }] });
      const target = path.join(root, 'chosen.bin'); choose({ canceled: false, filePath: target });
      expect(await pending).toMatchObject({ status: 'saved', path: target }); expect(fs.readFileSync(target)).toEqual(bytes);
      show.mockResolvedValueOnce({ canceled: true, filePath: '' });
      expect(await binary(event as never, input)).toEqual({ status: 'cancelled' });
      expect(fs.readdirSync(root)).toEqual(['chosen.bin']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('cancels an owned export and rejects a late native save choice without accepting cancellation from another frame', async () => {
    const electron = await import('electron');
    const handler = (name: string) => vi.mocked(electron.ipcMain.handle).mock.calls.find(([kind]) => kind === name)![1];
    const owner = state.windows[0], event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-cancel-export-ipc-')));
    let choose!: (value: Electron.SaveDialogReturnValue) => void;
    const show = vi.mocked(electron.dialog.showSaveDialog).mockReset().mockImplementation(() => new Promise(resolve => { choose = resolve; }));
    const input = { fileName: 'file.bin', base64: 'YWJj' };
    try {
      const first = handler('os.exportFile')(event as never, input);
      await handler('os.cancelExport')({ ...event, senderFrame: {} } as never);
      choose({ canceled: false, filePath: path.join(root, 'first.bin') });
      expect(await first).toMatchObject({ status: 'saved' });
      const second = handler('os.exportFile')(event as never, input);
      await handler('os.cancelExport')(event as never);
      choose({ canceled: false, filePath: path.join(root, 'late.bin') });
      expect(await second).toEqual({ status: 'cancelled' });
      expect(fs.readdirSync(root)).toEqual(['first.bin']); expect(show).toHaveBeenCalledTimes(2);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('selects a source file only for the main frame and discards cancel or a late closed-window selection', async () => {
    const electron = await import('electron'); const handler = vi.mocked(electron.ipcMain.handle).mock.calls.find(([name]) => name === 'os.pickSourceFile')![1];
    const owner = state.windows[0], event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const show = vi.mocked(electron.dialog.showOpenDialog).mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await handler({ ...event, senderFrame: {} } as never)).toBeNull(); expect(show).not.toHaveBeenCalled();
    expect(await handler(event as never)).toBeNull();
    show.mockResolvedValue({ canceled: false, filePaths: ['/fixture/new.md'] });
    expect(await handler(event as never)).toBe('/fixture/new.md');
    expect(show).toHaveBeenLastCalledWith(owner, { title: '选择原文的新位置', properties: ['openFile'] });
    let finish!: (value: Electron.OpenDialogReturnValue) => void;
    show.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = handler(event as never); owner.isDestroyed = () => true;
    finish({ canceled: false, filePaths: ['/fixture/late.md'] }); expect(await pending).toBeNull();
  });

  it('only accepts exports from the main frame and treats native dialog cancellation as no write', async () => {
    const electron = await import('electron'); const handler = vi.mocked(electron.ipcMain.handle).mock.calls.find(([name]) => name === 'os.exportMarkdown')![1];
    const owner = state.windows[0]; const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const show = vi.mocked(electron.dialog.showSaveDialog).mockReset().mockResolvedValue({ canceled: true, filePath: '' });
    expect(await handler({ ...event, senderFrame: {} } as never, { fileName: 'x.md', content: 'x' })).toMatchObject({ status: 'error' });
    expect(show).not.toHaveBeenCalled();
    expect(await handler(event as never, { fileName: 'x.md', content: 'x' })).toEqual({ status: 'cancelled' });
    expect(show).toHaveBeenCalledOnce();
  });

  it('uses the native-selected path to export a new copy and refuses concurrent dialogs', async () => {
    const electron = await import('electron'); const handler = vi.mocked(electron.ipcMain.handle).mock.calls.find(([name]) => name === 'os.exportMarkdown')![1];
    const owner = state.windows[0]; const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-export-ipc-'))), target = path.join(root, 'selected.md');
    let choose!: (value: Electron.SaveDialogReturnValue) => void;
    vi.mocked(electron.dialog.showSaveDialog).mockReset().mockReturnValue(new Promise(resolve => { choose = resolve; }));
    try {
      const pending = handler(event as never, { fileName: 'suggested.md', content: 'exact copy' });
      expect(await handler(event as never, { fileName: 'second.md', content: 'second' })).toMatchObject({ status: 'error' });
      choose({ canceled: false, filePath: target });
      expect(await pending).toMatchObject({ status: 'saved', path: target });
      expect(fs.readFileSync(target, 'utf8')).toBe('exact copy');
      expect(fs.readdirSync(root)).toEqual(['selected.md']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('does not write a late native selection after the owning window closes', async () => {
    const electron = await import('electron'); const handler = vi.mocked(electron.ipcMain.handle).mock.calls.find(([name]) => name === 'os.exportMarkdown')![1];
    const owner = state.windows[0]; const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-export-closed-')));
    let choose!: (value: Electron.SaveDialogReturnValue) => void;
    vi.mocked(electron.dialog.showSaveDialog).mockReset().mockReturnValue(new Promise(resolve => { choose = resolve; }));
    try {
      const pending = handler(event as never, { fileName: 'x.md', content: 'late' });
      owner.emit('closed'); choose({ canceled: false, filePath: path.join(root, 'late.md') });
      expect(await pending).toEqual({ status: 'cancelled' }); expect(fs.readdirSync(root)).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('passes an app-owned OCR helper location instead of an inherited executable override', async () => {
    vi.stubEnv('PITH_IMAGE_TEXT_HELPER', '/untrusted/helper');
    await loadMain(true, true);
    const electron = await import('electron');
    const options = vi.mocked(electron.utilityProcess.fork).mock.calls.at(-1)![2]!;
    if (process.platform === 'darwin') expect(options.env).toMatchObject({ PITH_IMAGE_TEXT_HELPER: '/fixture/pith.app/Contents/Resources/native/image-text' });
    else expect(options.env).not.toHaveProperty('PITH_IMAGE_TEXT_HELPER');
  });
  it('quits a second installed process before starting a window, Engine or update IPC', async () => {
    await loadMain(true, false);
    expect(state.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(state.app.quit).toHaveBeenCalledTimes(1);
    expect(state.children).toHaveLength(0); expect(state.windows).toHaveLength(0);
    expect(state.ipc.handle).not.toHaveBeenCalled();
  });
  it('focuses the existing installed window without spawning a second Engine', async () => {
    await loadMain(true, true);
    const window = state.windows[0];
    state.app.emit('second-instance');
    expect(window.restore).toHaveBeenCalledTimes(1);
    expect(window.show).toHaveBeenCalledTimes(1); expect(window.focus).toHaveBeenCalledTimes(1);
    expect(state.children).toHaveLength(1);
    state.app.emit('before-quit', { preventDefault: vi.fn() });
    const child = state.children[0]; const request = child.postMessage.mock.calls[0][0];
    state.app.emit('second-instance'); expect(window.focus).toHaveBeenCalledTimes(1);
    child.emit('message', { t: 'res', id: request.id, clientId: request.clientId, ok: true, data: { ok: true } });
    await flush();
  });
  it('keeps development launches independent of the installed app lock', () => {
    expect(state.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(state.children).toHaveLength(1);
  });
  it.each(['app.shutdown', 'app.prepareUpdate', 'app.resumeUpdate', 'app.updateStatus'])('rejects renderer attempts to own %s', kind => {
    const request = { t: 'req', id: 70, clientId: 'renderer', req: { kind, operationId: crypto.randomUUID(), destination: '/unused', targetVersion: '0.7.0' } };
    state.ipc.emit('bridge', { sender: state.windows[0].webContents, senderFrame: state.windows[0].webContents.mainFrame }, request);
    expect(state.children[0].postMessage).not.toHaveBeenCalled();
    expect(state.windows[0].webContents.send).toHaveBeenCalledWith('bridge', {
      t: 'res', id: 70, clientId: 'renderer', ok: false, error: 'engine is unavailable',
    });
  });
  it('exposes updater status only to the app main frame and never forwards update actions to the Engine', () => {
    const handler = state.ipc.handle.mock.calls.find((call: any[]) => call[0] === 'updates.action')[1];
    const sender = state.windows[0].webContents;
    const event = { sender, senderFrame: sender.mainFrame };
    expect(handler(event, 'check')).toMatchObject({ phase: 'unsupported', unavailableReason: 'development', currentVersion: '0.6.1' });
    expect(state.children[0].postMessage).not.toHaveBeenCalled();
    expect(() => handler({ sender: {}, senderFrame: {} }, 'status')).toThrow('unavailable');
    expect(() => handler({ sender, senderFrame: {} }, 'status')).toThrow('unavailable');
    expect(handler(event, 'install')).toMatchObject({ phase: 'unsupported' });
    expect(() => handler(event, 'install-from-url')).toThrow('Invalid');
  });
  it('Cmd+Q requests drain before killing the utility process and exits only after acknowledgement', async () => {
    const event = { preventDefault: vi.fn() };
    const child = state.children[0];
    state.app.emit('before-quit', event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(state.app.quit).not.toHaveBeenCalled();
    const message = child.postMessage.mock.calls[0][0];
    expect(message.req.kind).toBe('app.shutdown');
    child.emit('message', { t: 'res', id: message.id, clientId: message.clientId, ok: true, data: { ok: true } });
    await flush();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(state.app.quit).toHaveBeenCalledTimes(1);
    const again = { preventDefault: vi.fn() };
    state.app.emit('before-quit', again);
    expect(again.preventDefault).not.toHaveBeenCalled();
  });

  it('announces disconnect, ignores dead-host messages and does not replay writes to the replacement', () => {
    const first = state.children[0];
    const request = { t: 'req', id: 7, clientId: 'renderer', req: { kind: 'schedule.runNow', id: 'daily' } };
    state.ipc.emit('bridge', { sender: state.windows[0].webContents, senderFrame: state.windows[0].webContents.mainFrame }, request);
    expect(first.postMessage).toHaveBeenCalledWith(request);
    first.emit('exit', 1);
    const second = state.children[1];
    expect(second.postMessage).not.toHaveBeenCalled();
    const send = state.windows[0].webContents.send;
    expect(send.mock.calls.some((args: any[]) => args[1]?.evt?.kind === 'engine.disconnected')).toBe(true);
    send.mockClear();
    first.emit('message', { t: 'evt', evt: { kind: 'session.assistantText', sessionId: 'old', text: 'late', final: true } });
    first.emit('exit', 1);
    expect(send).not.toHaveBeenCalled();
    expect(state.children).toHaveLength(2);
    second.emit('message', { t: 'evt', evt: { kind: 'engine.ready' } });
    expect(send).toHaveBeenCalledWith('bridge', { t: 'evt', evt: { kind: 'engine.ready' } });
  });

  it('bounds repeated crash restarts and rejects unavailable requests immediately', () => {
    for (let i = 0; i < 4; i++) state.children[i].emit('exit', 1);
    expect(state.children).toHaveLength(4);
    const request = { t: 'req', id: 8, clientId: 'renderer', req: { kind: 'session.list' } };
    state.ipc.emit('bridge', { sender: state.windows[0].webContents, senderFrame: state.windows[0].webContents.mainFrame }, request);
    expect(state.windows[0].webContents.send).toHaveBeenCalledWith('bridge', {
      t: 'res', id: 8, clientId: 'renderer', ok: false, error: 'engine is unavailable',
    });
  });
});

it('isolates the recovery window routing, native actions, network and shutdown from the live Engine', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-recovery-main-')));
  try {
    const owner = state.windows[0], live = state.children[0];
    const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const handler = (name: string) => state.ipc.handle.mock.calls.find((call: any[]) => call[0] === name)[1];
    const opening = handler('recovery.open')(event, home);
    const copyEngine = state.children[1];
    expect(copyEngine).toBeDefined();
    expect(state.windows).toHaveLength(1); // A reader is not shown until verification succeeds.
    copyEngine.emit('message', { t: 'evt', evt: { kind: 'engine.ready' } });
    const bootstrap = copyEngine.postMessage.mock.calls[0][0];
    copyEngine.emit('message', { t: 'res', id: bootstrap.id, clientId: bootstrap.clientId, ok: true, data: { recoveryCopy: home } });
    await expect(opening).resolves.toEqual({ ok: true });
    const reader = state.windows[1], readerEvent = { sender: reader.webContents, senderFrame: reader.webContents.mainFrame };
    const electron = await import('electron');
    const env = vi.mocked(electron.utilityProcess.fork).mock.calls.at(-1)![2]!.env;
    expect(env).toHaveProperty('PITH_WIKI_RECOVERY_COPY', home);
    expect(env).not.toHaveProperty('PITH_WIKI_HOME'); expect(env).not.toHaveProperty('DEEPSEEK_API_KEY');
    expect(reader.options.webPreferences.partition).not.toContain('persist:');
    expect(reader.options.webPreferences.additionalArguments).toContain('--pith-recovery-window');
    reader.webContents.mainFrame.url = pathToFileURL(reader.loadFile.mock.calls[0][0]).href;
    expect(await handler('account.request')(readerEvent, 'status')).toEqual({ ok: false, error: 'account_unavailable' });
    live.postMessage.mockClear(); copyEngine.postMessage.mockClear();
    const request = { t: 'req', id: 99, clientId: 'reader', req: { kind: 'library.collections' } };
    state.ipc.emit('bridge', readerEvent, request);
    expect(copyEngine.postMessage).toHaveBeenCalledWith(request); expect(live.postMessage).not.toHaveBeenCalled();
    copyEngine.emit('message', { t: 'res', id: 99, clientId: 'reader', ok: true, data: [] });
    expect(reader.webContents.send).toHaveBeenCalledWith('bridge', expect.objectContaining({ id: 99 }));
    expect(owner.webContents.send).not.toHaveBeenCalledWith('bridge', expect.objectContaining({ id: 99 }));
    copyEngine.postMessage.mockClear();
    state.ipc.emit('bridge', { ...readerEvent, senderFrame: {} }, request);
    state.ipc.emit('bridge', readerEvent, { ...request, req: { kind: 'session.create' } });
    state.ipc.emit('bridge', readerEvent, { ...request, clientId: 'main-shutdown' });
    expect(copyEngine.postMessage).not.toHaveBeenCalled(); expect(live.postMessage).not.toHaveBeenCalled();
    expect(await handler('os.openSource')(readerEvent, 'https://example.test')).toMatchObject({ ok: false });
    expect(await handler('os.openSourceWith')(readerEvent, '/original')).toMatchObject({ ok: false });
    expect(await handler('os.revealSource')(readerEvent, '/original')).toMatchObject({ ok: false });
    expect(await handler('os.folderContextMenu')(readerEvent, ['/original'], 'zh')).toMatchObject({ ok: false });
    expect(await handler('os.pickFolder')(readerEvent)).toBeNull();
    expect(await handler('os.exportMarkdown')(readerEvent, { fileName: 'x.md', content: 'x' })).toMatchObject({ status: 'error' });
    expect(() => handler('updates.action')(readerEvent, 'check')).toThrow();
    expect(() => handler('updates.action')(event, 'install')).toThrow('关闭副本');
    const openingLink = reader.webContents.setWindowOpenHandler.mock.calls[0][0]; expect(openingLink({ url: 'https://example.test' })).toEqual({ action: 'deny' });
    const network = reader.webContents.session.webRequest.onBeforeRequest.mock.calls[0][0];
    const blocked = vi.fn(); network({ url: 'https://example.test/pixel' }, blocked); expect(blocked).toHaveBeenCalledWith({ cancel: true });
    const oldFile = vi.fn(); network({ url: 'file:///original/secret.txt' }, oldFile); expect(oldFile).toHaveBeenCalledWith({ cancel: true });
    const local = vi.fn(); network({ url: new URL('assets/test.js', `file://${reader.loadFile.mock.calls[0][0]}`).href }, local); expect(local).toHaveBeenCalledWith({ cancel: false });
    const navigate = { preventDefault: vi.fn() }; reader.webContents.emit('will-navigate', navigate); expect(navigate.preventDefault).toHaveBeenCalled();
    state.ipc.emit('bridge', event, { ...request, clientId: 'live' }); expect(live.postMessage).toHaveBeenCalledOnce();
    const close = { preventDefault: vi.fn() }; reader.emit('close', close); await flush();
    expect(close.preventDefault).toHaveBeenCalled();
    const shutdown = copyEngine.postMessage.mock.calls.at(-1)[0]; expect(shutdown.req.kind).toBe('app.shutdown');
    copyEngine.emit('message', { t: 'res', id: shutdown.id, clientId: shutdown.clientId, ok: true, data: { ok: true } });
    await flush(); expect(copyEngine.kill).toHaveBeenCalledOnce(); expect(reader.destroy).toHaveBeenCalledOnce();
    expect(live.kill).not.toHaveBeenCalled(); expect(state.children).toHaveLength(2);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it('rejects a failed recovery verification without opening a window or replacing the live Engine', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-recovery-invalid-')));
  try {
    const owner = state.windows[0];
    const handler = state.ipc.handle.mock.calls.find((call: any[]) => call[0] === 'recovery.open')[1];
    const opening = handler({ sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, home);
    const rejection = expect(opening).rejects.toThrow('verification failed');
    const child = state.children[1];
    child.emit('message', { t: 'evt', evt: { kind: 'engine.notice', level: 'error', text: 'verification failed' } });
    await flush(); const shutdown = child.postMessage.mock.calls.at(-1)[0];
    child.emit('message', { t: 'res', id: shutdown.id, clientId: shutdown.clientId, ok: true }); await rejection;
    expect(state.windows).toHaveLength(1); expect(state.children[0].kill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledOnce();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it('bounds an unresponsive recovery startup and never restarts it against the live profile', async () => {
  vi.useFakeTimers();
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-recovery-timeout-')));
  try {
    const owner = state.windows[0];
    const handler = state.ipc.handle.mock.calls.find((call: any[]) => call[0] === 'recovery.open')[1];
    const opening = handler({ sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, home);
    const rejected = expect(opening).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.children[1].postMessage.mock.calls.at(-1)[0].req.kind).toBe('app.shutdown');
    await vi.advanceTimersByTimeAsync(3000); await rejected;
    expect(state.children[1].kill).toHaveBeenCalledOnce(); expect(state.children[0].kill).not.toHaveBeenCalled();
    expect(state.windows).toHaveLength(1); expect(state.children).toHaveLength(2);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it('shows only a generic completion count in the background and opens the existing dashboard on click', () => {
  const child = state.children[0], window = state.windows[0];
  child.emit('message', { t: 'evt', evt: { kind: 'tasks.completed', count: 2, sound: false } });
  expect(state.notifications).toHaveLength(1);
  const notice = state.notifications[0];
  expect(notice.options).toEqual({ title: 'Pith', body: '2 tasks completed. Open the dashboard to review.', silent: true });
  expect(notice.show).toHaveBeenCalledOnce();
  notice.emit('click');
  expect(window.show).toHaveBeenCalled(); expect(window.focus).toHaveBeenCalled();
  expect(window.webContents.send).toHaveBeenCalledWith('bridge', { t: 'evt', evt: { kind: 'app.showDashboard' } });
  expect(notice.close).toHaveBeenCalledOnce();
});
it('keeps foreground completion in the app and closes a replaced OS notification', () => {
  const child = state.children[0], window = state.windows[0];
  window.isFocused.mockReturnValue(true);
  const completion = { t: 'evt', evt: { kind: 'tasks.completed', count: 1, sound: true } };
  child.emit('message', completion); expect(state.notifications).toHaveLength(0);
  expect(window.webContents.send).toHaveBeenCalledWith('bridge', completion);
  window.isFocused.mockReturnValue(false);
  child.emit('message', completion); child.emit('message', completion);
  expect(state.notifications[0].close).toHaveBeenCalledOnce();
  expect(state.notifications[1].options.silent).toBe(false);
  const calls = window.show.mock.calls.length;
  state.notifications[0].emit('click'); expect(window.show).toHaveBeenCalledTimes(calls);
});
it('reports notification delivery failure without exposing the OS error', () => {
  state.children[0].emit('message', { t: 'evt', evt: { kind: 'tasks.completed', count: 1, sound: false } });
  state.notifications[0].emit('failed', {}, 'private OS detail');
  expect(state.notifications[0].close).toHaveBeenCalledOnce();
  expect(state.windows[0].webContents.send).toHaveBeenCalledWith('bridge', { t: 'evt', evt: expect.objectContaining({ kind: 'engine.notice', level: 'warning' }) });
  expect(JSON.stringify(state.windows[0].webContents.send.mock.calls)).not.toContain('private OS detail');
});

it('closes the current notification on quit and ignores late completion and click events', async () => {
  const child = state.children[0], window = state.windows[0];
  child.emit('message', { t: 'evt', evt: { kind: 'tasks.completed', count: 1, sound: false } });
  const notice = state.notifications[0];
  child.postMessage.mockImplementation((msg: any) => child.emit('message', { t: 'res', id: msg.id, clientId: msg.clientId, ok: true, data: { ok: true } }));
  state.app.emit('before-quit', { preventDefault: vi.fn() }); await flush();
  expect(notice.close).toHaveBeenCalledOnce();
  const calls = window.show.mock.calls.length;
  notice.emit('click'); child.emit('message', { t: 'evt', evt: { kind: 'tasks.completed', count: 2, sound: true } });
  expect(window.show).toHaveBeenCalledTimes(calls); expect(state.notifications).toHaveLength(1);
});
