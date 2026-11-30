/** Native smoke harness: actual recovery host, preload, renderer and utility process. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { RecoveryWindow } from '../src/main/recoveryWindow.js';
import { isBridgeMessage } from '../src/shared/protocol.js';

const [copy, root, temp] = process.argv.slice(2);
assert(copy && root && temp);
app.setPath('userData', path.join(temp, 'electron-profile'));
app.setPath('sessionData', path.join(temp, 'electron-session'));
app.commandLine.appendSwitch('lang', 'en-US');
app.on('window-all-closed', () => { /* The harness exits after byte checks in its parent. */ });
app.on('browser-window-created', (_event, window) => window.hide());
const requests: string[] = [], errors: string[] = [];
let closed = 0;
const reader = new RecoveryWindow(copy, {
  engine: path.join(root, 'desktop/out/main/engine.js'),
  preload: path.join(root, 'desktop/out/preload/index.mjs'),
  renderer: path.join(root, 'desktop/out/renderer/index.html'),
}, () => { closed++; });
ipcMain.on('bridge', (event, message) => {
  assert(reader.owns(event), 'Only the reader main frame may request data');
  assert(isBridgeMessage(message) && message.t === 'req');
  requests.push(message.req.kind);
  reader.forward(message);
});
app.on('web-contents-created', (_event, contents) => {
  contents.on('console-message', (_e, level, message) => { if (level >= 3) errors.push(message); });
  contents.on('preload-error', (_e, _file, error) => errors.push(String(error)));
  contents.on('render-process-gone', (_e, details) => errors.push(`Renderer exited: ${details.reason}`));
});
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) { if (await check()) return; await delay(50); }
  throw new Error(`Timed out: ${description}; renderer errors: ${errors.join('; ')}`);
}
async function main() {
try {
  await app.whenReady();
  await reader.open();
  const windows = BrowserWindow.getAllWindows(); assert.equal(windows.length, 1);
  const window = windows[0], contents = window.webContents;
  const js = (code: string) => contents.executeJavaScript(code);
  const includes = (selector: string, text: string) => js(`!!document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`);
  const clickRow = (title: string) => js(`Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent.includes(${JSON.stringify(title)}))?.click()`);
  const search = (query: string) => js(`(()=>{const e=document.querySelector('aside input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(query)}); e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await until(() => includes('aside', 'Legacy note'), 'Wiki list');
  assert.equal(await js('window.pith.recoveryWindow'), true);
  assert.equal(await js('typeof window.require'), 'undefined');
  assert.equal(contents.session.isPersistent(), false);
  await clickRow('Legacy note');
  await until(() => includes('main', 'Original Wiki body.'), 'Wiki body');
  await js("document.querySelector('article button').click()");
  await until(() => includes('main', 'retained-source-token'), 'Original source');
  // Search exercises the actual React input handler, then switches to raw outputs.
  await search('no-such-recovery-result-92831');
  await until(() => js("document.querySelectorAll('aside button').length === 0"), 'Empty search result');
  await search('retained-source-token');
  await until(async () => requests.includes('library.search'), 'Search IPC');
  await until(() => includes('aside', 'Legacy note'), 'Search result');
  await js(`(()=>{const e=document.querySelector('aside input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,''); e.dispatchEvent(new Event('input',{bubbles:true})); const s=document.querySelector('aside select');s.value='output';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => includes('aside', 'Report With Spaces'), 'Outputs');
  await clickRow('Report With Spaces');
  await until(() => includes('main', '# Original output'), 'Raw output preview');
  await js("document.querySelectorAll('nav button')[1].click()");
  await until(() => includes('aside', 'Old conversation'), 'History list');
  await clickRow('Old conversation');
  await until(() => includes('main', 'Old question'), 'History messages');
  await js("document.querySelectorAll('nav button')[2].click()");
  await until(() => includes('aside', 'queued.txt'), 'Pending task');
  await js("document.querySelectorAll('nav button')[3].click()");
  await until(() => includes('aside', 'Must not run during recovery'), 'Schedule list');
  await clickRow('Must not run during recovery');
  await until(() => includes('main', 'Must not run during recovery'), 'Schedule details');
  const denied = await js(`new Promise(resolve=>{window.pith.onMessage(m=>{if(m.t==='res'&&m.id===999)resolve(m)});window.pith.post({t:'req',id:999,clientId:'native-smoke',req:{kind:'session.create'}})})`);
  assert.equal(denied.ok, false);
  assert(!requests.includes('library.mentionTree'));
  assert.equal(requests.filter(kind => kind === 'session.create').length, 1, 'Only the explicit denial probe may create a session');
  assert.deepEqual(errors, []);
  const utilityPids = app.getAppMetrics().filter(item => item.name === 'pith-recovery').map(item => item.pid);
  assert(utilityPids.length > 0, 'A real utility process must exist');
  await js("document.querySelector('header button').click()");
  await until(async () => closed === 1 && BrowserWindow.getAllWindows().length === 0, 'Window close');
  await until(async () => !app.getAppMetrics().some(item => utilityPids.includes(item.pid)), 'Utility process exit');
  console.log('Native recovery: actual Wiki/source/search/output/history/tasks/schedules UI, isolated preload, denied writes and process shutdown passed.');
  app.exit(0);
} catch (error) {
  console.error(error);
  await reader.close();
  app.exit(1);
}
}
// Electron waits for ESM evaluation before ready; never await ready at module scope.
void main();
