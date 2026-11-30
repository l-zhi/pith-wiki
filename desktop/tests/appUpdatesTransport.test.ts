import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppUpdater, CancellationToken, MacUpdater } from 'electron-updater';
import type { DownloadUpdateOptions } from 'electron-updater/out/AppUpdater.js';
import type { AppAdapter } from 'electron-updater/out/AppAdapter.js';
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js';
import { AppUpdates } from '../src/main/appUpdates.js';
import { installUpdate } from '../src/main/installUpdate.js';

/** Exercise the installed SDK's provider, HTTP download, cache and checksum pipeline.
 * Only Electron's socket creation and platform installer are replaced; no fake downloader. */
class LoopbackExecutor extends ElectronHttpExecutor {
  createRequest(options: any, callback: any): any {
    if (options.hostname !== '127.0.0.1') throw new Error('Fixture must never access a public server');
    return http.request(options, callback);
  }
}
class TransportUpdater extends AppUpdater {
  constructor(app: AppAdapter) { super(undefined, app); }
  quitAndInstall = vi.fn();
  protected doDownloadUpdate(options: DownloadUpdateOptions) {
    const file = options.updateInfoAndProvider.provider.resolveFiles(options.updateInfoAndProvider.info)[0];
    return this.executeDownload({ fileExtension: 'zip', fileInfo: file, downloadUpdateOptions: options,
      task: (destination, downloadOptions) => (this as any).httpExecutor.download(file.url, destination, downloadOptions),
      done: async event => { this.dispatchUpdateDownloaded(event); },
    });
  }
}
let dir: string, server: http.Server, host: AppUpdates, updater: TransportUpdater;
let bytes: Buffer, received: string[], corrupt: boolean, missing: boolean, slow: boolean, version: string;
const digest = (b: Buffer) => createHash('sha512').update(b).digest('base64');
function startHost() {
  updater = new TransportUpdater({ version: '0.6.1', name: 'pith-test', isPackaged: true, appUpdateConfigPath: path.join(dir, 'app-update.yml'),
    userDataPath: dir, baseCachePath: dir, whenReady: async () => {}, quit: vi.fn(), relaunch: vi.fn(), onQuit: vi.fn() });
  (updater as any).httpExecutor = new LoopbackExecutor();
  host = new AppUpdates({ version: '0.6.1', load: async () => ({ updater, cancellation: () => new CancellationToken() }), changed() {} });
}
beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-updater-transport-')));
  bytes = Buffer.from('test update package bytes'); received = []; corrupt = false; missing = false; slow = false; version = '0.6.2';
  server = http.createServer((req, res) => {
    received.push(req.url!);
    if (missing) { res.writeHead(404).end('missing'); return; }
    if (req.url!.split('?')[0].endsWith('.yml')) {
      res.end(`version: ${version}\nfiles:\n  - url: pith-0.6.2.zip\n    sha512: ${digest(bytes)}\n    size: ${bytes.length}\npath: pith-0.6.2.zip\nsha512: ${digest(bytes)}\nreleaseDate: '2026-11-11T00:00:00Z'\n`);
    } else if (req.url === '/pith-0.6.2.zip') {
      const body = corrupt ? Buffer.alloc(bytes.length, 0) : bytes;
      res.writeHead(200, { 'Content-Length': body.length, 'Content-Type': 'application/zip' });
      if (slow) { res.write(body.subarray(0, 1)); return; }
      res.end(body);
    } else res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const config = path.join(dir, 'app-update.yml');
  fs.writeFileSync(config, `provider: generic\nurl: http://127.0.0.1:${port}/\nupdaterCacheDirName: test-cache\n`);
  startHost();
});
afterEach(async () => {
  host.close(); server.closeAllConnections(); await host.settled();
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});
const check = async () => { host.action('check'); await host.settled(); };
const download = async () => { host.action('download'); await host.settled(); };
const cached = () => path.join(dir, 'test-cache/pending/pith-0.6.2.zip');

it('uses real SDK metadata and file download, writes only its cache and never calls the installer', async () => {
  await check(); expect(host.status().phase).toBe('available'); expect(received.some(url => url.endsWith('.zip'))).toBe(false);
  await download(); expect(host.status().phase).toBe('downloaded'); expect(fs.readFileSync(cached())).toEqual(bytes);
  expect(updater.quitAndInstall).not.toHaveBeenCalled();
});

it('rejects corrupted response bytes using the SDK checksum pipeline and succeeds on explicit retry', async () => {
  await check(); corrupt = true; await download();
  expect(host.status()).toMatchObject({ phase: 'error', error: 'checksum_failed' }); expect(fs.existsSync(cached())).toBe(false);
  corrupt = false; await download(); expect(host.status().phase).toBe('downloaded'); expect(fs.readFileSync(cached())).toEqual(bytes);
});

it('cancels an open HTTP transfer without publishing a package, then downloads on explicit retry', async () => {
  await check(); slow = true; host.action('download');
  await vi.waitFor(() => expect(received).toContain('/pith-0.6.2.zip'));
  host.action('cancel'); await host.settled(); expect(host.status().phase).toBe('available');
  expect(fs.existsSync(cached())).toBe(false); slow = false; await download(); expect(host.status().phase).toBe('downloaded');
});

it('reuses the on-disk SDK cache with a fresh driver without downloading the package twice', async () => {
  await check(); await download(); host.close();
  startHost();
  await check(); await download(); expect(host.status().phase).toBe('downloaded');
  expect(received.filter(url => url === '/pith-0.6.2.zip')).toHaveLength(1);
});

it('a fresh SDK driver rejects a changed cached package and downloads the correct bytes again', async () => {
  await check(); await download(); host.close(); fs.writeFileSync(cached(), 'corrupted cache');
  startHost(); await check(); await download();
  expect(host.status().phase).toBe('downloaded'); expect(fs.readFileSync(cached())).toEqual(bytes);
  expect(received.filter(url => url === '/pith-0.6.2.zip')).toHaveLength(2);
});

it('reports a missing release feed and does not offer a downgrade', async () => {
  missing = true; await check(); expect(host.status()).toMatchObject({ phase: 'error', error: 'check_failed' });
  missing = false; version = '0.5.0'; await check(); expect(host.status().phase).toBe('current');
  host.action('download'); expect(received.filter(url => url.endsWith('.zip'))).toHaveLength(0);
});

it('the pinned MacUpdater downloads without starting native staging or quitting when automatic installation is disabled', async () => {
  const require = createRequire(import.meta.url);
  require('electron'); const electronModule = require.cache[require.resolve('electron')]!;
  const original = electronModule.exports;
  const native = Object.assign(new EventEmitter(), { setFeedURL: vi.fn(), checkForUpdates: vi.fn(), quitAndInstall: vi.fn() });
  electronModule.exports = { autoUpdater: native };
  let mac: MacUpdater | undefined;
  try {
    host.close();
    mac = new MacUpdater(undefined, { version: '0.6.1', name: 'pith-test', isPackaged: true, appUpdateConfigPath: path.join(dir, 'app-update.yml'),
      userDataPath: dir, baseCachePath: dir, whenReady: async () => {}, quit: vi.fn(), relaunch: vi.fn(), onQuit: vi.fn() });
    (mac as any).httpExecutor = new LoopbackExecutor();
    const driver = mac;
    host = new AppUpdates({ version: '0.6.1', load: async () => ({ updater: driver, cancellation: () => new CancellationToken() }), changed() {} });
    await check(); await download(); expect(host.status().phase).toBe('downloaded');
    expect(native.setFeedURL).toHaveBeenCalledTimes(1); expect(native.checkForUpdates).not.toHaveBeenCalled();
    expect(native.quitAndInstall).not.toHaveBeenCalled(); expect(fs.readFileSync(cached())).toEqual(bytes);
  } finally {
    // The SDK keeps a loopback proxy until process exit; close it in this Node fixture.
    (mac as any)?.closeServerIfExists(); electronModule.exports = original;
  }
});

it.each([false, true])('connects the actual MacUpdater cache and loopback proxy to installation (tampered=%s)', async tampered => {
  const require = createRequire(import.meta.url); require('electron');
  const electronModule = require.cache[require.resolve('electron')]!; const original = electronModule.exports;
  const native = Object.assign(new EventEmitter(), { setFeedURL: vi.fn(), checkForUpdates: vi.fn(), quitAndInstall: vi.fn() });
  electronModule.exports = { autoUpdater: native };
  let mac: MacUpdater | undefined;
  try {
    host.close();
    mac = new MacUpdater(undefined, { version: '0.6.1', name: 'pith-test', isPackaged: true, appUpdateConfigPath: path.join(dir, 'app-update.yml'),
      userDataPath: dir, baseCachePath: dir, whenReady: async () => {}, quit: vi.fn(), relaunch: vi.fn(), onQuit: vi.fn() });
    (mac as any).httpExecutor = new LoopbackExecutor();
    const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn(() => true) });
    child.postMessage.mockImplementation(message => queueMicrotask(() => child.emit('message', { t: 'res', id: message.id, clientId: message.clientId,
      ok: true, data: message.req.kind === 'app.prepareUpdate'
        ? { status: 'prepared', targetVersion: version, backup: { directory: '/verified-backup', warnings: [] } } : { ok: true },
    })));
    native.checkForUpdates.mockImplementation(() => {
      // Exercise the SDK's actual authenticated loopback feed and ZIP stream.
      // This stand-in does not perform native signature validation.
      void (async () => {
        const feed = native.setFeedURL.mock.calls[0][0];
        const response = await fetch(feed.url, { headers: feed.headers }); expect(response.ok).toBe(true);
        const { url } = await response.json() as { url: string };
        expect(Buffer.from(await (await fetch(url)).arrayBuffer())).toEqual(bytes);
        native.emit('update-downloaded');
      })().catch(error => native.emit('error', error));
    });
    const driver = mac;
    host = new AppUpdates({ version: '0.6.1', load: async () => ({ updater: driver, cancellation: () => new CancellationToken() }), changed() {},
      install: options => installUpdate({ ...options, child, native, destination: '/verified-backup', beforeQuit() {} }),
    });
    await check(); await download(); expect(host.status().phase).toBe('downloaded');
    if (tampered) fs.writeFileSync(cached(), 'modified after download');
    host.action('install'); await host.settled();
    if (tampered) {
      expect(host.status()).toMatchObject({ phase: 'downloaded', error: 'prepare_failed' });
      expect(native.checkForUpdates).not.toHaveBeenCalled(); expect(native.quitAndInstall).not.toHaveBeenCalled();
      expect(child.postMessage.mock.calls.some(([m]) => m.req.kind === 'app.resumeUpdate')).toBe(true);
    } else {
      expect(host.status().phase).toBe('installing'); expect(native.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenCalledTimes(1); expect(native.quitAndInstall).toHaveBeenCalledTimes(1);
    }
  } finally { (mac as any)?.closeServerIfExists(); electronModule.exports = original; }
});
