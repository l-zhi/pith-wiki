/** Real renderer/preload and AppUpdates; updater/installer are isolated fixtures. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ipcMain, type WebContents } from 'electron';
import { AppUpdates } from '../src/main/appUpdates.js';
import { UpdateInstallError } from '../src/main/installUpdate.js';
import type { AppUpdateAction } from '../src/shared/updates.js';

export async function checkUpdates(probe: {
  contents: WebContents; original: Parameters<typeof ipcMain.handle>[1];
  js: (code: string) => Promise<any>; press: (key: string, code: number) => Promise<void>;
  until: (check: () => Promise<boolean>, name: string) => Promise<void>;
}) {
  const { contents, original, js, press, until } = probe;
  let checks = 0, downloads = 0, cancelled = 0, quits = 0;
  let finishCheck!: (result: any) => void, failCheck!: (error: Error) => void;
  let finishDownload!: (files: string[]) => void, failDownload!: (error: Error) => void;
  let finishInstall!: (result: 'cancelled' | 'installing') => void, failInstall!: (error: Error) => void;
  let installation: Parameters<NonNullable<ConstructorParameters<typeof AppUpdates>[0]['install']>>[0] | undefined;
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: true, autoInstallOnAppQuit: true, allowDowngrade: true, allowPrerelease: true, logger: null,
    checkForUpdates: () => { checks++; return new Promise<any>((resolve, reject) => { finishCheck = resolve; failCheck = reject; }); },
    downloadUpdate: () => { downloads++; return new Promise<string[]>((resolve, reject) => { finishDownload = resolve; failDownload = reject; }); },
  });
  const host = new AppUpdates({ version: '0.6.1',
    load: async () => ({ updater, cancellation: () => Object.assign(new EventEmitter(), { cancel() { cancelled++; }, cancelled: false }) as any }),
    changed: state => contents.send('updates.changed', state),
    install: options => { installation = options; return new Promise((resolve, reject) => { finishInstall = resolve; failInstall = reject; }); },
    quit: () => { quits++; },
  });
  const section = "Array.from(document.querySelectorAll('section')).find(e=>!e.closest('dialog')&&e.querySelector(':scope > .pith-eyebrow')?.textContent==='About & updates')";
  const frames = () => js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  const text = (value: string, modal = false) => js(`!!(${modal ? "document.querySelector('dialog[open]')" : section})?.textContent.includes(${JSON.stringify(value)})`);
  const button = async (label: string, modal = false) => {
    const scope = modal ? "document.querySelector('dialog[open]')" : section;
    await until(() => js(`Array.from((${scope})?.querySelectorAll('button')??[]).some(e=>e.textContent===${JSON.stringify(label)}&&!e.disabled)`), `Update action: ${label}`);
    await js(`Array.from((${scope}).querySelectorAll('button')).find(e=>e.textContent===${JSON.stringify(label)}).focus()`);
    await press('Enter', 13);
  };
  const available = (isUpdateAvailable = true) => ({ isUpdateAvailable, updateInfo: { version: '0.6.2', files: [],
    releaseNotes: '<script>window.__updateExecuted=true</script> Notes', releaseDate: '2026-11-11T00:00:00Z' } });
  // First exercise the unmodified production handler for this development build.
  await js("Array.from(document.querySelectorAll('aside button')).at(-1).click()");
    await js(`document.querySelector('.settings-categories [data-section="updates"]').focus()`); await press('Enter', 13);
  await until(() => text('Development builds do not check for or download updates.'), 'Production development guard');
  assert.equal((await js("window.pith.updateAction('status')")).phase, 'unsupported');
  assert.equal(await js("window.pith.updateAction('unexpected-action').then(()=>false,()=>true)"), true, 'Main rejects unknown actions');
  await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^work\\d*$/.test(e.textContent)).click()");
  await until(() => js(`!(${section})`), 'Leave settings before fixture status');
  ipcMain.removeHandler('updates.action');
  ipcMain.handle('updates.action', (event, action: AppUpdateAction) => {
    assert.equal(event.sender, contents); assert.equal(event.senderFrame, contents.mainFrame);
    return host.action(action);
  });
  try {
    await js("Array.from(document.querySelectorAll('aside button')).at(-1).click()");
    await js(`document.querySelector('.settings-categories [data-section="updates"]').focus()`); await press('Enter', 13);
    await until(() => text('Updates have not been checked'), 'Updates page reads status only');
    assert.equal(checks, 0); assert.equal(downloads, 0);
    await button('Check for updates'); await until(async () => checks === 1, 'Explicit check'); failCheck(new Error('fixture network failure'));
    await until(() => text('Could not check for updates'), 'Check error can be retried');
    await button('Check for updates'); await until(async () => checks === 2, 'Check retry'); finishCheck(available(false));
    await until(() => text('No update is currently available'), 'No-update state');
    await button('Check for updates'); await until(async () => checks === 3, 'Check next release'); finishCheck(available());
    await until(() => text('A new version is available'), 'Available update'); assert.equal(downloads, 0);
    assert.equal(await js('window.__updateExecuted'), undefined, 'Release notes stay inert');
    await button('Download update'); await until(async () => downloads === 1, 'Explicit download');
    updater.emit('download-progress', { percent: 25, transferred: 1048576, total: 4194304 });
    await until(() => text('25%'), 'Download progress');
    await button('Stop download'); await until(async () => cancelled === 1, 'Download cancellation');
    await until(() => text('Stopping download'), 'Cancellation awaits terminal result');
    finishDownload(['/fixture/not-an-installer.zip']);
    await until(() => text('A new version is available'), 'Late download success is cancelled');
    assert.equal(installation, undefined);
    await button('Download update'); await until(async () => downloads === 2, 'Download retry');
    failDownload(Object.assign(new Error('fixture checksum'), { code: 'ERR_CHECKSUM_MISMATCH' }));
    await until(() => text('Download verification failed'), 'Bad package is not installable');
    await button('Download update'); await until(async () => downloads === 3, 'Explicit retry after bad package');
    finishDownload(['/fixture/not-an-installer.zip']);
    await until(() => text('Update downloaded.'), 'Download does not install'); assert.equal(installation, undefined);
    await button('Back up and restart to install');
    await until(() => text('Stopping writes', true), 'Global installation modal');
    const review = installation!.reviewBackup({ directory: '/fixture/backup', warnings: [{ path: '/missing', message: 'Fixture original missing' }] });
    await until(() => text('Fixture original missing', true), 'Backup gaps shown');
    await press('Escape', 27); assert.equal(await js("!!document.querySelector('dialog[open]')"), true, 'Escape cannot bypass frozen state');
    await press('Tab', 9); assert.equal(await js("document.querySelector('dialog[open]').contains(document.activeElement)"), true);
    await button('Cancel preparation', true); assert.equal(await review, false); assert.equal(installation!.signal.aborted, true);
    await frames(); assert.equal(await js("!!document.querySelector('dialog[open]')"), true, 'Wait for service recovery before dismissing');
    finishInstall('cancelled');
    await until(() => js("!document.querySelector('dialog[open]')"), 'Preparation cancelled and service restored');
    assert.equal(await js("document.activeElement?.textContent"), 'Back up and restart to install', 'Installation cancellation restores keyboard focus');
    await button('Back up and restart to install');
    await until(() => text('Stopping writes', true), 'Second explicit preparation');
    failInstall(new UpdateInstallError(true));
    await until(() => text('Update recovery is required', true), 'Unknown installation outcome keeps operations blocked');
    await press('Escape', 27); assert.equal(await js("!!document.querySelector('dialog[open]')"), true);
    assert.equal(quits, 0); await button('Quit application', true); await until(async () => quits === 1, 'Quit is explicit and uses fixture only');
  } finally {
    host.close();
    // Clear fixture modality before restoring the unsupported development host.
    contents.send('updates.changed', { sequence: host.status().sequence + 1, phase: 'unsupported', currentVersion: '0.6.1', unavailableReason: 'development' });
    ipcMain.removeHandler('updates.action'); ipcMain.handle('updates.action', original);
  }
}
