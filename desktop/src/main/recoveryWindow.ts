import { BrowserWindow, utilityProcess, type IpcMainEvent, type UtilityProcess } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isBridgeMessage, isRecoveryReadRequest, type BridgeMessage } from '../shared/protocol.js';
import { shutdownEngine } from './engineShutdown.js';

/** One temporary reader and its own Engine. It never replaces the live host. */
export class RecoveryWindow {
  private window?: BrowserWindow;
  private child?: UtilityProcess;
  private closing?: Promise<void>;
  private rejectOpening?: (error: Error) => void;
  readonly directory: string;
  constructor(directory: string, private readonly paths: { engine: string; preload: string; renderer: string; devUrl?: string },
    private readonly closed: () => void) {
    if (!path.isAbsolute(directory) || directory.includes('\0') || directory.length > 4096) throw new Error('请选择完整的副本目录。');
    this.directory = fs.realpathSync(directory);
  }
  owns(event: Pick<IpcMainEvent, 'sender' | 'senderFrame'>): boolean {
    return !!this.window && !this.window.isDestroyed() && event.sender === this.window.webContents && event.senderFrame === this.window.webContents.mainFrame;
  }
  focus(): void { this.window?.show(); this.window?.focus(); }
  private send(message: unknown): void {
    if (this.window && !this.window.isDestroyed() && !this.window.webContents.isDestroyed()) this.window.webContents.send('bridge', message);
  }
  forward(message: Extract<BridgeMessage, { t: 'req' }>): void {
    try {
      if (this.closing || !this.child || message.clientId?.startsWith('main-') || !isRecoveryReadRequest(message.req.kind)) throw new Error('副本窗口仅允许本地阅读。');
      this.child.postMessage(message);
    } catch (error) { this.send({ t: 'res', id: message.id, clientId: message.clientId, ok: false, error: (error as Error).message }); }
  }
  async open(): Promise<void> {
    if (this.child || this.closing) throw new Error('副本窗口正在打开或关闭。');
    let child: UtilityProcess;
    try { child = utilityProcess.fork(this.paths.engine, [], { serviceName: 'pith-recovery', stdio: 'inherit',
      // No model credentials, user profile selection or shell environment override.
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '',
        PITH_WIKI_RECOVERY_COPY: this.directory } });
    } catch (error) { this.closed(); throw error; }
    this.child = child;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('副本校验超时，请关闭后重新校验。')), 60_000);
        const fail = (error: Error) => { clearTimeout(timer); reject(error); };
        this.rejectOpening = fail;
        child.on('message', (message: unknown) => {
          if (!isBridgeMessage(message)) return;
          if (message.t === 'evt' && message.evt.kind === 'engine.ready' && this.rejectOpening)
            child.postMessage({ t: 'req', id: -2, clientId: 'main-recovery', req: { kind: 'app.bootstrap' } });
          if (message.t === 'res' && message.clientId === 'main-recovery') {
            if (message.ok && (message.data as { recoveryCopy?: string })?.recoveryCopy === this.directory) {
              clearTimeout(timer); this.rejectOpening = undefined; resolve();
            } else fail(new Error(message.ok ? '副本未进入只读演练模式。' : message.error));
            return;
          }
          if (message.t === 'evt' && message.evt.kind === 'engine.notice' && message.evt.level === 'error' && this.rejectOpening)
            fail(new Error(message.evt.text));
          if (message.t === 'res' && message.clientId === 'main-shutdown') return;
          this.send(message);
        });
        child.on('error', error => fail(new Error(String(error))));
        child.on('exit', () => {
          this.child = undefined;
          this.rejectOpening?.(new Error('副本引擎已退出。'));
          if (!this.closing) this.send({ t: 'evt', evt: { kind: 'engine.disconnected', reason: '副本引擎已退出，请关闭此窗口后重新打开。' } });
        });
      });
      if (this.closing || this.child !== child) throw new Error('副本窗口已关闭或引擎已退出。');
      const window = new BrowserWindow({ width: 1200, height: 820, minWidth: 960, minHeight: 600, title: 'pith · 副本核对',
        backgroundColor: '#181818', webPreferences: { preload: this.paths.preload, contextIsolation: true, nodeIntegration: false, sandbox: false,
          partition: `pith-recovery-${randomUUID()}`, additionalArguments: ['--pith-recovery-window'] } });
      this.window = window;
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        let allowed = false;
        try {
          const url = new URL(details.url);
          if (url.protocol === 'file:') {
            const relative = path.relative(path.dirname(this.paths.renderer), fileURLToPath(url));
            allowed = relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
          } else if (url.protocol === 'data:') allowed = true;
          else if (this.paths.devUrl) {
            const dev = new URL(this.paths.devUrl);
            allowed = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && url.host === dev.host;
          }
        } catch { /* Reject malformed or external requests. */ }
        callback({ cancel: !allowed });
      });
      window.on('close', event => { event.preventDefault(); void this.close(); });
      window.on('closed', () => { this.window = undefined; void this.close(); });
      if (this.paths.devUrl) await window.loadURL(this.paths.devUrl);
      else await window.loadFile(this.paths.renderer);
      if (this.closing || this.child !== child) throw new Error('副本窗口已关闭或引擎已退出。');
    } catch (error) { await this.close(); throw error; }
    finally { this.rejectOpening = undefined; }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.rejectOpening?.(new Error('副本窗口已关闭。'));
    this.closing = Promise.resolve().then(async () => {
      if (this.child) await shutdownEngine(this.child, 3000);
      this.child = undefined;
      if (this.window && !this.window.isDestroyed()) this.window.destroy();
      this.window = undefined; this.closed();
    });
    return this.closing;
  }
}
