/**
 * Electron main —— 哑壳（ADR-0006）：窗口管理 + spawn Engine + envelope 转发。
 * 不解析任何 EngineBridge payload；renderer ↔ Engine 的消息原样穿透。
 */
import { app, autoUpdater as nativeUpdater, BrowserWindow, dialog, ipcMain, nativeTheme, Notification, safeStorage, shell, utilityProcess, type UtilityProcess } from 'electron';
import { createEmailAccount } from './emailAccount.js';
import { TaskNotifications } from './taskNotifications.js';
import { RecoveryWindow } from './recoveryWindow.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { showFolderContextMenu } from './folderContextMenu.js';
import { openSourceWith } from './openSourceWith.js';
import { shutdownEngine } from './engineShutdown.js';
import { isBridgeMessage } from '../shared/protocol.js';
import { AppUpdates } from './appUpdates.js';
import type { AppUpdateAction } from '../shared/updates.js';
import { installUpdate, UpdateInstallError } from './installUpdate.js';
import { validateMarkdownExport, writeMarkdownExport, validateFileExport, writeFileExport, validateOutputReference, requestOutputExport, prepareOutputExport } from './exportMarkdown.js';
import type { MarkdownExportResult } from '../shared/export.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rendererFile = path.join(__dirname, '../renderer/index.html');
const devRendererUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
const rendererDocument = new URL(devRendererUrl || pathToFileURL(rendererFile)).href.split('#')[0];
const accountTenant = 'pith';
/** URI scheme 前缀（如 `file:`、`javascript:`、`smb:`）；排除 Windows 盘符 `C:\` / `C:/`。 */
const HAS_URI_SCHEME = /^(?![a-z]:[\\/])[a-z][a-z0-9+.-]*:/i;

function isAllowedExternalUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function isAppNavigation(raw: string): boolean {
  try {
    const next = new URL(raw);
    if (devRendererUrl) return next.origin === new URL(devRendererUrl).origin;
    return (
      next.protocol === 'file:' &&
      path.resolve(fileURLToPath(next)) === path.resolve(rendererFile)
    );
  } catch {
    return false;
  }
}

// Keep the existing browser storage location when changing the display name.
// The OS/Dock name is supplied separately by the native application bundle.
const accountErrorCodes = new Set(['invalid_email', 'invalid_code_format', 'invalid_code', 'rate_limited',
  'account_disabled', 'mail_unavailable', 'unknown_tenant', 'service_unavailable', 'network_error',
  'session_storage_error', 'account_busy']);
const userDataPath = app.getPath('userData');
app.setName('Pith');
app.setPath('userData', userDataPath);

let win: BrowserWindow | null = null;
let engine: UtilityProcess | null = null;
/** 退出流程标记：置位后不再向 renderer 转发、不再自动重启 Engine（避免 kill 后的 exit 触发重启/向已销毁窗口 send）。 */
let isQuitting = false;
let quitAllowed = false;
let quitPromise: Promise<void> | null = null;
const recentRestarts: number[] = [];
let updates: AppUpdates | null = null;
let updateOwnsEngine = false;
let recovery: RecoveryWindow | null = null;
let openingRecovery = false;
let exporting = false;
let choosingSourceApp = false;
let exportCancelled = false;
let exportWrite: Promise<MarkdownExportResult> | null = null;
const taskNotifications = new TaskNotifications({
  create: options => new Notification(options), supported: () => Notification.isSupported(),
  focused: () => Boolean(win && !win.isDestroyed() && win.isFocused()), chinese: () => app.getLocale().startsWith('zh'),
  openDashboard: () => {
    if (isQuitting || !win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore(); win.show(); win.focus();
    sendToRenderer({ t: 'evt', evt: { kind: 'app.showDashboard' } });
  },
  failed: () => sendToRenderer({ t: 'evt', evt: { kind: 'engine.notice', level: 'warning', text: '系统提醒未能显示，请在仪表盘查看已完成任务。' } }),
});

// The installed application owns one desktop host. Keep development launches
// independent: they use the separate development data directory by default.
const ownsInstance = !app.isPackaged || app.requestSingleInstanceLock();
if (!ownsInstance) {
  quitAllowed = true;
  app.quit();
} else {
  app.on('second-instance', () => {
    if (isQuitting || !win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

/** 安全地把 envelope 发给 renderer：窗口/webContents 已销毁时静默丢弃（退出竞态下 send 会抛 "Object has been destroyed"）。 */
function sendToRenderer(msg: unknown): void {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('bridge', msg);
  }
}

/**
 * 品牌图标（脉络/橘络）。dev（未打包）下 dock 默认是 Electron 图标，必须运行时
 * app.dock.setIcon 才会变；打包后由 extraResources 落到 process.resourcesPath。
 * 母版见 src/renderer/icon.svg，PNG 由它栅格化。
 */
function resolveIconPath(): string | null {
  const candidates = [
    path.join(process.resourcesPath ?? '', 'icon.png'), // 打包：extraResources
    path.join(app.getAppPath(), 'resources', 'icon.png'), // dev：app 根 = desktop/
    path.join(__dirname, '../../resources/icon.png'), // out/main → desktop/resources
  ];
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return null;
}

let iconPath: string | null = null;

function spawnEngine(): void {
  // dev/prod 数据隔离：`electron-vite dev`（仅它会设 ELECTRON_RENDERER_URL）走
  // ~/.pith-wiki-dev，与 CLI 的 tsx dev 入口同语义（见根 src/paths.ts）。Engine 是
  // 打包后的 .js 入口，核心层的 isDevEntrypoint 判不出来，只能在 spawn 处注入。
  // 用户显式设置的 PITH_WIKI_HOME 永远优先。
  const isDev = Boolean(devRendererUrl);
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  delete env.PITH_WIKI_RECOVERY_COPY; // Recovery is owned by its separate window.
  // App-owned executable path; never resolve an OCR command from a user skill or PATH.
  if (process.platform === 'darwin') env.PITH_IMAGE_TEXT_HELPER = app.isPackaged
    ? path.join(process.resourcesPath, 'native/image-text') : path.resolve(__dirname, '../../.cache/native/image-text');
  else delete env.PITH_IMAGE_TEXT_HELPER;
  if (isDev && !env.PITH_WIKI_HOME) {
    env.PITH_WIKI_HOME = path.join(os.homedir(), '.pith-wiki-dev');
  }
  const child = utilityProcess.fork(path.join(__dirname, 'engine.js'), [], {
    serviceName: 'pith-engine',
    stdio: 'inherit',
    env,
  });
  engine = child;
  child.on('message', (msg: unknown) => {
    if (isQuitting || engine !== child) return;
    if (isBridgeMessage(msg) && msg.t === 'evt' && msg.evt.kind === 'tasks.completed')
      taskNotifications.show(msg.evt.count, msg.evt.sound);
    if (isBridgeMessage(msg) && msg.t === 'res' && (msg.clientId?.startsWith('main-update-') || msg.clientId?.startsWith('main-export-'))) return;
    sendToRenderer(msg);
  });
  child.on('exit', (code) => {
    if (engine !== child) return;
    engine = null;
    // 退出流程里 Engine 被 kill 属正常收尾——别通知、更别重启（否则退出时又拉起一个 Engine）。
    if (isQuitting) return;
    // Reject pending requests immediately; the new host never replays them.
    sendToRenderer({ t: 'evt', evt: { kind: 'engine.disconnected', reason: `engine exited (code=${code}); unfinished operations require review` } });
    // A preparation/install failure is not permission to start a writer while
    // native staging or a held backup may still be in flight.
    if (updateOwnsEngine) { updates?.engineLost(); return; }
    const now = Date.now();
    while (recentRestarts.length && recentRestarts[0] < now - 60_000) recentRestarts.shift();
    const restart = recentRestarts.length < 3;
    sendToRenderer({
      t: 'evt',
      evt: { kind: 'engine.notice', level: 'error', text: restart ? `engine exited (code=${code}), restarting…` : `engine repeatedly failed to start; reopen the app after checking its configuration` },
    });
    if (restart) { recentRestarts.push(now); spawnEngine(); }
  });
}

function createWindow(): void {
  win = new BrowserWindow({
    title: 'Pith',
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 600,
    // macOS：隐藏标题栏，红绿灯悬浮在玻璃侧边栏上；Windows / Linux 保持原生标题栏
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 19 } }
      : {}),
    backgroundColor: '#181818',
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // 窗口内导航只允许留在应用页面自身，防止 Markdown 链接或脚本把窗口带走。
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAppNavigation(url)) event.preventDefault();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url); // 仅允许 http(s) 外链交给系统浏览器
    return { action: 'deny' };
  });

  win.on('closed', () => {
    win = null; // 释放引用，避免退出竞态下向已销毁窗口 send
    void recovery?.close();
  });

  if (devRendererUrl) {
    void win.loadURL(devRendererUrl);
  } else {
    void win.loadFile(rendererFile);
  }
}

app.whenReady().then(() => {
  if (!ownsInstance || isQuitting) return;
  // Only signed-release packaging opts in. Development and ordinary unsigned
  // builds never query a feed or download another application's installer.
  let release = false;
  try { release = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')).pithReleaseChannel === 'stable'; } catch { /* Unsupported build. */ }
  updates = new AppUpdates({ version: app.getVersion(),
    unavailableReason: !app.isPackaged ? 'development' : process.platform !== 'darwin' ? 'platform' : !release ? 'unsigned_build' : undefined,
    load: async () => {
      const sdk = await import('electron-updater');
      // electron-updater is CommonJS; use its documented ESM default export.
      const { autoUpdater, CancellationToken } = sdk.default;
      return { updater: autoUpdater, cancellation: () => new CancellationToken() };
    },
    changed: state => {
      if (!isQuitting && win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('updates.changed', state);
    },
    install: async options => {
      if (isQuitting || !engine) throw new UpdateInstallError(false);
      const child = engine;
      const backupRoot = path.join(app.getPath('userData'), 'upgrade-backups');
      fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
      updateOwnsEngine = true;
      try {
        const result = await installUpdate({ ...options, child, native: nativeUpdater,
          destination: path.join(backupRoot, `${options.version}-${randomUUID()}`),
          beforeQuit: () => { quitAllowed = true; },
        });
        if (result !== 'installing') updateOwnsEngine = false;
        return result;
      } catch (error) {
        quitAllowed = false;
        if (!(error instanceof UpdateInstallError) || !error.recoveryRequired) updateOwnsEngine = false;
        throw error;
      }
    },
    quit: () => app.quit(),
  });
  ipcMain.handle('updates.action', (event, action: unknown) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || isQuitting)
      throw new Error('Update request is unavailable');
    if (typeof action !== 'string' || !['status', 'check', 'download', 'cancel', 'install', 'exit'].includes(action)) throw new Error('Invalid update action');
    if (action === 'install' && recovery) throw new Error('请先关闭副本核对窗口。');
    if (action === 'install' && exporting) throw new Error('请先完成或取消文件导出。');
    return updates!.action(action as AppUpdateAction);
  });
  // dock 图标（macOS，未打包时必须运行时设置）
  iconPath = resolveIconPath();
  if (iconPath && process.platform === 'darwin') {
    try {
      app.dock?.setIcon(iconPath);
    } catch {
      /* 图标设置失败不影响启动 */
    }
  }
  const mainFrame = (event: { sender: Electron.WebContents; senderFrame: Electron.WebFrameMain | null }) =>
    !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame && !isQuitting;
  ipcMain.on('appearance.setNativeTheme', (event, source: unknown) => {
    if (!mainFrame(event) || event.senderFrame?.url.split('#')[0] !== rendererDocument) return;
    if (source === 'dark' || source === 'light' || source === 'system') nativeTheme.themeSource = source;
  });
  let emailAccount: ReturnType<typeof createEmailAccount> | undefined;
  ipcMain.handle('account.request', async (event, action: unknown, ...args: unknown[]) => {
    if (!mainFrame(event) || !event.senderFrame || event.senderFrame.url.split('#')[0] !== rendererDocument) {
      return { ok: false, error: 'account_unavailable' };
    }
    try {
      emailAccount ??= createEmailAccount({
        tenantId: accountTenant,
        baseUrl: 'https://cloudbase-4gb36ptu13ae704a-1255367299.ap-shanghai.app.tcloudbase.com/v1/auth',
        storePath: path.join(userDataPath, 'accounts', accountTenant + '.session'),
        safeStorage,
      });
      if (action === 'status' && !args.length) return { ok: true, data: emailAccount.status() };
      if (action === 'logout' && !args.length) return { ok: true, data: await emailAccount.logout() };
      const [email, code] = args;
      if (typeof email !== 'string' || email.length > 254) return { ok: false, error: 'invalid_email' };
      if (action === 'sendCode' && args.length === 1) return { ok: true, data: await emailAccount.sendCode(email) };
      if (action === 'login' && args.length === 2) {
        if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return { ok: false, error: 'invalid_code_format' };
        return { ok: true, data: await emailAccount.login(email, code) };
      }
      return { ok: false, error: 'invalid_request' };
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      return { ok: false, error: accountErrorCodes.has(code) ? code : 'service_unavailable' };
    }
  });
  ipcMain.handle('recovery.open', async (event, directory: unknown) => {
    if (!mainFrame(event) || updateOwnsEngine || openingRecovery || typeof directory !== 'string') throw new Error('当前无法打开副本窗口。');
    if (recovery) { recovery.focus(); throw new Error('请先关闭当前副本窗口，再选择另一个副本。'); }
    openingRecovery = true;
    try {
      const reader = new RecoveryWindow(directory, { engine: path.join(__dirname, 'engine.js'), preload: path.join(__dirname, '../preload/index.mjs'),
        renderer: rendererFile, devUrl: devRendererUrl }, () => { if (recovery === reader) recovery = null; });
      recovery = reader; await reader.open(); return { ok: true };
    } finally { openingRecovery = false; }
  });
  for (const channel of ['bridge', 'bridge.importFiles']) ipcMain.on(channel, (event, msg: unknown) => {
    if (!isBridgeMessage(msg) || msg.t !== 'req') return;
    if (recovery?.owns(event)) { recovery.forward(msg); return; }
    if (!mainFrame(event)) return;
    // Lifecycle receipts belong to main; renderer requests cannot freeze/resume
    // the host or impersonate the upgrade owner's operation.
    const importing = channel === 'bridge.importFiles';
    // Only preload can supply native Files on the dedicated channel.
    const unavailable = importing !== (msg.req.kind === 'library.importFiles') ||
      (importing && event.senderFrame?.url.split('#')[0] !== rendererDocument) ||
      isQuitting || updateOwnsEngine || !engine || msg.clientId?.startsWith('main-') ||
      ['app.shutdown', 'app.prepareUpdate', 'app.resumeUpdate', 'app.updateStatus', 'library.outputExportSource'].includes(msg.req.kind);
    try {
      if (unavailable) throw new Error('engine is unavailable');
      engine!.postMessage(msg);
    } catch (error) {
      sendToRenderer({ t: 'res', id: msg.id, clientId: msg.clientId, ok: false, error: (error as Error).message });
    }
  });
  // Reader「查看源文件」：URL 交给浏览器，本地路径用系统默认应用打开。
  // shell 是 main-only API（Engine 是纯 Node utilityProcess 拿不到），所以走独立 IPC。
  ipcMain.handle('os.openSource', async (event, target: unknown) => {
    if (!mainFrame(event)) return { ok: false, error: '副本窗口不能打开外部文件或网页。' };
    if (typeof target !== 'string' || !target.trim()) return { ok: false, error: 'empty target' };
    const trimmed = target.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      if (!isAllowedExternalUrl(trimmed)) return { ok: false, error: 'unsupported scheme' };
      await shell.openExternal(trimmed);
      return { ok: true };
    }
    if (HAS_URI_SCHEME.test(trimmed)) return { ok: false, error: 'unsupported scheme' };
    const err = await shell.openPath(trimmed);
    return err ? { ok: false, error: err } : { ok: true };
  });
  ipcMain.handle('os.openSourceWith', async (event, target: unknown) => {
    const owner = win;
    if (!mainFrame(event) || !owner || updateOwnsEngine) return { ok: false, error: '当前窗口不能打开外部文件。' };
    if (choosingSourceApp) return { ok: false, error: '请先完成或取消应用选择。' };
    choosingSourceApp = true;
    try {
      return await openSourceWith(owner, target, () => win === owner && mainFrame(event) && !updateOwnsEngine);
    } finally { choosingSourceApp = false; }
  });
  // 「在 Finder 显示」：把文件在系统文件管理器里定位高亮（区别于 openSource 的直接打开）。
  ipcMain.handle('os.revealSource', (event, target: unknown) => {
    if (!mainFrame(event)) return { ok: false, error: '副本窗口不能打开外部位置。' };
    if (typeof target !== 'string' || !target.trim()) return { ok: false, error: 'empty target' };
    const trimmed = target.trim();
    if (HAS_URI_SCHEME.test(trimmed)) return { ok: false, error: 'unsupported scheme' };
    shell.showItemInFolder(trimmed);
    return { ok: true };
  });
  ipcMain.handle('os.folderContextMenu', (event, targets, language) => mainFrame(event)
    ? showFolderContextMenu(event, targets, language) : { ok: false, error: '副本窗口不能打开外部位置。' });
  ipcMain.handle('os.cancelExport', event => { if (mainFrame(event)) exportCancelled = true; });
  for (const binary of [false, true]) ipcMain.handle(binary ? 'os.exportFile' : 'os.exportMarkdown', async (event, input: unknown): Promise<MarkdownExportResult> => {
    const owner = win;
    if (!owner || owner.isDestroyed() || event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame
      || isQuitting || updateOwnsEngine) return { status: 'error', message: '当前无法导出，请稍后重试。' };
    if (exporting) return { status: 'error', message: '请先完成或取消当前导出。' };
    exporting = true; exportCancelled = false;
    const active = () => !exportCancelled && !isQuitting && !updateOwnsEngine && win === owner && !owner.isDestroyed();
    try {
      if (binary && input && typeof input === 'object' && 'wikiPath' in input) {
        const reference = validateOutputReference(input), child = engine;
        if (!child) throw new Error('引擎不可用，请稍后重试。');
        const live = () => active() && engine === child;
        exportWrite = (async () => {
          const source = await requestOutputExport(child, reference);
          const snapshot = await prepareOutputExport(source, live);
          try {
            if (!live()) return { status: 'cancelled' } as const;
            const extension = path.extname(snapshot.fileName).slice(1);
            const result = await dialog.showSaveDialog(owner, { title: '导出输出文件副本', defaultPath: snapshot.fileName,
              buttonLabel: '导出', filters: extension ? [{ name: extension.toUpperCase(), extensions: [extension] }] : undefined, properties: ['createDirectory'] });
            if (result.canceled || !result.filePath || !live()) return { status: 'cancelled' } as const;
            return await snapshot.save(result.filePath);
          } finally { await snapshot.dispose(); }
        })();
        return await exportWrite;
      }
      let fileName: string, save: (target: string, active: () => boolean) => Promise<MarkdownExportResult>;
      if (binary) {
        const value = validateFileExport(input); fileName = value.fileName;
        save = (target, active) => writeFileExport(value, target, active);
      } else {
        const value = validateMarkdownExport(input); fileName = value.fileName;
        save = (target, active) => writeMarkdownExport(value, target, active);
      }
      const extension = path.extname(fileName).slice(1);
      const result = await dialog.showSaveDialog(owner, { title: binary ? '导出输出文件副本' : '导出 Markdown 副本', defaultPath: fileName,
        buttonLabel: '导出', filters: extension ? [{ name: extension.toUpperCase(), extensions: [extension] }] : undefined, properties: ['createDirectory'] });
      if (result.canceled || !result.filePath || !active()) return { status: 'cancelled' };
      exportWrite = save(result.filePath, active);
      return await exportWrite;
    } catch (error) { return !active() ? { status: 'cancelled' } : { status: 'error', message: (error as Error).message || '文件未能导出，请重新选择保存位置。' }; }
    finally { exportWrite = null; exporting = false; }
  });
  // 设置界面「添加 watch 目录」：系统文件夹选择器（dialog 是 main-only API）。
  ipcMain.handle('os.pickSourceFile', async event => {
    const owner = win;
    if (!owner || owner.isDestroyed() || isQuitting || updateOwnsEngine ||
      event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame) return null;
    const result = await dialog.showOpenDialog(owner, { title: '选择原文的新位置', properties: ['openFile'] });
    if (isQuitting || updateOwnsEngine || win !== owner || owner.isDestroyed() || result.canceled) return null;
    return result.filePaths[0] ?? null;
  });
  ipcMain.handle('os.pickFolder', async (event, title?: unknown) => {
    if (!mainFrame(event) || !win) return null;
    const r = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      title: typeof title === 'string' ? title.slice(0, 200) : undefined,
    });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  spawnEngine();
  createWindow();

  app.on('activate', () => {
    if (!isQuitting && BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Cmd+Q and closing the final window share the same bounded shutdown handshake.
app.on('before-quit', (event) => {
  if (quitAllowed) return;
  event.preventDefault();
  if (quitPromise) return;
  isQuitting = true;
  taskNotifications.stop();
  updates?.close();
  sendToRenderer({ t: 'evt', evt: { kind: 'engine.disconnected', reason: 'Application is closing; current work is being saved.' } });
  const child = engine;
  quitPromise = (async () => {
    const closingRecovery = recovery?.close();
    if (child) {
      const outcome = await shutdownEngine(child);
      if (outcome === 'forced') console.warn('Engine did not acknowledge a clean shutdown; unfinished work will require recovery on launch.');
    }
    await closingRecovery;
    if (exportWrite) {
      // A disconnected external volume must not keep application shutdown open forever.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([exportWrite.catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); })]); }
      finally { clearTimeout(timer); }
    }
  })().finally(() => {
    quitAllowed = true;
    app.quit();
  });
});

app.on('window-all-closed', () => app.quit());
