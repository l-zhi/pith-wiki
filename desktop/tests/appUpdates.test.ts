import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { CancellationToken, type UpdateCheckResult } from 'electron-updater';
import { AppUpdates } from '../src/main/appUpdates.js';
import type { AppUpdateState } from '../src/shared/updates.js';
import { UpdateInstallError } from '../src/main/installUpdate.js';

const release = { version: '0.6.2', releaseDate: '2026-11-11T00:00:00Z', files: [], path: 'pith.zip', sha512: 'test', releaseNotes: '<script>literal notes</script>' };
function fixture(unavailableReason?: AppUpdateState['unavailableReason'], install?: ConstructorParameters<typeof AppUpdates>[0]['install']) {
  const events = new EventEmitter();
  const check = vi.fn(async (): Promise<UpdateCheckResult> => ({ isUpdateAvailable: true, updateInfo: release, versionInfo: release }));
  const download = vi.fn(async (_token?: CancellationToken) => ['/private/cache/update.zip']);
  const updater = Object.assign(events, { autoDownload: true, autoInstallOnAppQuit: true, allowPrerelease: true, allowDowngrade: true,
    logger: console, checkForUpdates: check, downloadUpdate: download });
  const changed = vi.fn(); const load = vi.fn(async () => ({ updater, cancellation: () => new CancellationToken() }));
  const quit = vi.fn();
  const host = new AppUpdates({ version: '0.6.1', unavailableReason, load, changed, install, quit });
  return { host, updater, check, download, load, changed, quit };
}

it('admits installation only after an explicit click on a completed download and coalesces duplicate clicks', async () => {
  let complete!: (result: 'busy') => void;
  const install = vi.fn(() => new Promise<'busy'>(resolve => { complete = resolve; })); const f = fixture(undefined, install);
  f.host.action('install'); expect(install).not.toHaveBeenCalled();
  f.host.action('check'); await f.host.settled(); f.host.action('download'); await f.host.settled();
  expect(install).not.toHaveBeenCalled();
  expect(f.host.action('install').phase).toBe('preparing'); f.host.action('install'); f.host.action('check');
  expect(install).toHaveBeenCalledTimes(1); expect(f.check).toHaveBeenCalledTimes(1);
  complete('busy'); await f.host.settled(); expect(f.host.status()).toMatchObject({ phase: 'downloaded', error: 'update_busy' });
});

it('allows cancellation before native staging, but leaves native uncertainty in recovery until exit', async () => {
  let installation!: Parameters<NonNullable<ConstructorParameters<typeof AppUpdates>[0]['install']>>[0];
  let fail!: (error: Error) => void;
  const f = fixture(undefined, async options => { installation = options; return new Promise((_, reject) => { fail = reject; }); });
  f.host.action('check'); await f.host.settled(); f.host.action('download'); await f.host.settled(); f.host.action('install');
  installation.phase('staging', { directory: '/safe-backup' });
  f.host.action('cancel'); expect(installation.signal.aborted).toBe(false);
  fail(new UpdateInstallError(true)); await f.host.settled();
  expect(f.host.status()).toMatchObject({ phase: 'recovery', error: 'recovery_required', backupDirectory: '/safe-backup' });
  f.host.action('install'); f.host.action('check'); expect(f.check).toHaveBeenCalledTimes(1);
  f.host.action('exit'); expect(f.quit).toHaveBeenCalledTimes(1);
});

it('passes cancellation to preparation and keeps the downloaded release after confirmed recovery', async () => {
  const f = fixture(undefined, async options => new Promise(resolve => {
    options.signal.addEventListener('abort', () => resolve('cancelled'), { once: true });
  }));
  f.host.action('check'); await f.host.settled(); f.host.action('download'); await f.host.settled(); f.host.action('install');
  f.host.action('cancel'); await f.host.settled();
  expect(f.host.status()).toMatchObject({ phase: 'downloaded', version: '0.6.2', error: undefined });
});

it('reports a preparation failure as retryable only after the installer confirms service recovery', async () => {
  const f = fixture(undefined, async () => { throw new UpdateInstallError(false); });
  f.host.action('check'); await f.host.settled(); f.host.action('download'); await f.host.settled(); f.host.action('install'); await f.host.settled();
  expect(f.host.status()).toMatchObject({ phase: 'downloaded', error: 'prepare_failed' });
  expect(f.quit).not.toHaveBeenCalled();
});

it('surfaces a native error after quit handoff instead of leaving the UI stuck installing', async () => {
  const f = fixture(undefined, async options => { options.phase('installing'); return 'installing'; });
  f.host.action('check'); await f.host.settled(); f.host.action('download'); await f.host.settled(); f.host.action('install'); await f.host.settled();
  expect(f.host.status().phase).toBe('installing');
  f.updater.emit('error', new Error('private native error'));
  expect(f.host.status()).toMatchObject({ phase: 'recovery', error: 'recovery_required' });
  expect(JSON.stringify(f.changed.mock.calls)).not.toContain('private native error');
});

it.each(['install', 'cancel'] as const)('waits for the user to review recorded backup gaps before %s', async decision => {
  const accepted = vi.fn();
  const f = fixture(undefined, async options => {
    const proceed = await options.reviewBackup({ directory: '/verified-backup', warnings: [{ path: '/old/wiki.md', message: 'Missing existing original' }] });
    accepted(proceed);
    if (proceed) { options.phase('installing'); return 'installing'; }
    expect(options.signal.aborted).toBe(true); return 'cancelled';
  });
  f.host.action('check'); await f.host.settled(); f.host.action('download'); await f.host.settled(); f.host.action('install');
  expect(f.host.status()).toMatchObject({ phase: 'review_backup', backupWarnings: ['Missing existing original'] });
  expect(accepted).not.toHaveBeenCalled();
  f.host.action(decision); await f.host.settled(); expect(accepted).toHaveBeenCalledWith(decision === 'install');
  expect(f.host.status().phase).toBe(decision === 'install' ? 'installing' : 'downloaded');
});

it('immediately leaves backup review if the Engine disappears and does not wait for a user decision', async () => {
  const f = fixture(undefined, async options => {
    await options.reviewBackup({ directory: '/backup', warnings: [{ path: '/old.md', message: 'Missing original' }] });
    expect(options.signal.aborted).toBe(true); throw new UpdateInstallError(true);
  });
  f.host.action('check'); await f.host.settled(); f.host.action('download'); await f.host.settled(); f.host.action('install');
  expect(f.host.status().phase).toBe('review_backup'); f.host.engineLost();
  expect(f.host.status().phase).toBe('recovery'); await f.host.settled();
  expect(f.host.status().error).toBe('recovery_required');
});

it.each(['development', 'platform', 'unsigned_build'] as const)('does not load the updater or contact a feed for %s builds', reason => {
  const f = fixture(reason);
  for (const action of ['status', 'check', 'download', 'cancel'] as const) expect(f.host.action(action).phase).toBe('unsupported');
  expect(f.load).not.toHaveBeenCalled();
});

it('checks only when requested, disables automatic downloads/installation and never exposes local cache paths', async () => {
  const f = fixture(); expect(f.check).not.toHaveBeenCalled();
  expect(f.host.action('download').phase).toBe('idle');
  expect(f.host.action('check').phase).toBe('checking'); await f.host.settled();
  expect(f.host.status()).toMatchObject({ phase: 'available', version: '0.6.2', releaseNotes: release.releaseNotes });
  expect(f.updater).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowDowngrade: false, allowPrerelease: false });
  expect(f.download).not.toHaveBeenCalled();
  f.host.action('download'); await f.host.settled();
  expect(f.host.status().phase).toBe('downloaded'); expect(f.download).toHaveBeenCalledTimes(1);
  f.host.action('download'); f.host.action('check'); expect(f.check).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.changed.mock.calls)).not.toContain('/private');
});

it('coalesces repeated checks and ignores updater success events without the matching promise receipt', async () => {
  const f = fixture(); let resolve!: (result: UpdateCheckResult) => void;
  f.check.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  f.host.action('check'); f.host.action('check'); await Promise.resolve(); await Promise.resolve();
  f.updater.emit('update-downloaded', release); expect(f.host.status().phase).toBe('checking'); expect(f.check).toHaveBeenCalledTimes(1);
  resolve({ isUpdateAvailable: false, updateInfo: release, versionInfo: release }); await f.host.settled();
  expect(f.host.status()).toMatchObject({ phase: 'current', version: undefined });
});

it('reports failed checks without leaking server errors or credentials and can retry', async () => {
  const f = fixture(); f.check.mockRejectedValueOnce(new Error('https://secret-token@example.invalid/private/path'));
  f.host.action('check'); await f.host.settled(); expect(f.host.status()).toMatchObject({ phase: 'error', error: 'check_failed' });
  expect(JSON.stringify(f.changed.mock.calls)).not.toContain('secret-token');
  f.host.action('check'); await f.host.settled(); expect(f.host.status().phase).toBe('available');
});

it('rejects malformed version metadata and bounds notes before crossing IPC', async () => {
  const f = fixture(); f.check.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { ...release, version: 'not-a-version' }, versionInfo: release });
  f.host.action('check'); await f.host.settled(); expect(f.host.status()).toMatchObject({ phase: 'error', error: 'invalid_metadata' });
  f.check.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { ...release, releaseNotes: 'x'.repeat(20_000) }, versionInfo: release });
  f.host.action('check'); await f.host.settled(); expect(f.host.status().releaseNotes?.length).toBe(8000);
});

it('stops downloads with the SDK token, ignores late success and preserves the same available version for retry', async () => {
  const f = fixture(); f.host.action('check'); await f.host.settled();
  let finish!: () => void; let token: CancellationToken | undefined;
  f.download.mockImplementationOnce(t => { token = t; return new Promise(resolve => { finish = () => resolve([]); }); });
  f.host.action('download'); await Promise.resolve();
  f.updater.emit('download-progress', { percent: 20, transferred: 20, total: 100 }); expect(f.host.status().progress?.percent).toBe(20);
  f.host.action('cancel'); expect(token?.cancelled).toBe(true); expect(f.host.status().phase).toBe('cancelling');
  f.updater.emit('download-progress', { percent: 100, transferred: 100, total: 100 });
  f.updater.emit('update-downloaded', release); f.host.action('download'); finish(); await f.host.settled();
  expect(f.host.status()).toMatchObject({ phase: 'available', version: '0.6.2', progress: undefined });
  expect(f.download).toHaveBeenCalledTimes(1);
  f.host.action('download'); await f.host.settled(); expect(f.host.status().phase).toBe('downloaded');
});

it('marks checksum mismatch as a failure and permits an explicit fresh download', async () => {
  const f = fixture(); f.host.action('check'); await f.host.settled();
  f.download.mockRejectedValueOnce(Object.assign(new Error('hash mismatch'), { code: 'ERR_CHECKSUM_MISMATCH' }));
  f.host.action('download'); await f.host.settled(); expect(f.host.status()).toMatchObject({ phase: 'error', error: 'checksum_failed' });
  f.host.action('download'); await f.host.settled(); expect(f.host.status().phase).toBe('downloaded');
});

it('closing the app cancels the active download and suppresses all late state delivery', async () => {
  const f = fixture(); f.host.action('check'); await f.host.settled();
  let finish!: () => void; let token: CancellationToken | undefined;
  f.download.mockImplementationOnce(t => { token = t; return new Promise(resolve => { finish = () => resolve([]); }); });
  f.host.action('download'); await Promise.resolve(); const count = f.changed.mock.calls.length;
  f.host.close(); expect(token?.cancelled).toBe(true); finish(); await f.host.settled();
  f.host.action('check'); expect(f.changed).toHaveBeenCalledTimes(count);
});
