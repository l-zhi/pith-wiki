/** Exercise the built main process and both real windows with synthetic profiles. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, utilityProcess } from 'electron';
import type { BridgeMessage } from '../src/shared/protocol.js';
import { checkMcpSetup } from './mcp-setup-native.js';
import { checkLarkCancellation } from './lark-setup-native.js';
import { checkWeReadCancellation } from './weread-setup-native.js';
import { checkLarkDocuments } from './lark-documents-native.js';
import { checkUpdates } from './updates-native.js';
import { checkProviderDiagnostics } from './provider-probe-native.js';
import { checkSessions } from './sessions-native.js';
import { checkSettings } from './settings-native.js';
import { installAccountFixture, signInWithAccountFixture } from './email-account-native.js';
import { checkVisualLayout } from './visual-native.js';

const [copy, root, temp] = process.argv.slice(2);
const writeSchedules = process.argv.includes('--write-schedules');
const verifySchedules = process.argv.includes('--verify-schedules');
const writeTasks = process.argv.includes('--write-tasks');
const verifyTasks = process.argv.includes('--verify-tasks');
const writeWiki = process.argv.includes('--write-wiki');
const verifyWiki = process.argv.includes('--verify-wiki');
const writeConnections = process.argv.includes('--write-connections');
const verifyConnections = process.argv.includes('--verify-connections');
const writeSessions = process.argv.includes('--write-sessions');
const verifySessions = process.argv.includes('--verify-sessions');
const writeSettings = process.argv.includes('--write-settings');
const verifySettings = process.argv.includes('--verify-settings');
assert(copy && root && temp);
app.setPath('userData', path.join(temp, 'desktop-profile'));
app.setPath('sessionData', path.join(temp, 'desktop-session'));
app.commandLine.appendSwitch('lang', 'en-US');
app.on('browser-window-created', (_event, window) => window.hide());
const errors: string[] = [];
app.on('web-contents-created', (_event, contents) => {
  contents.on('console-message', (_e, level, message) => { if (level >= 3) errors.push(message); });
  contents.on('preload-error', (_e, _file, error) => errors.push(String(error)));
});
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, name: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) { if (await check()) return; await delay(50); }
  throw new Error(`Timed out: ${name}; renderer errors: ${errors.join('; ')}`);
}
async function main() {
  try {
    let updateHandler: Parameters<typeof ipcMain.handle>[1] | undefined;
    const register = ipcMain.handle;
    ipcMain.handle = (channel, listener) => {
      if (channel === 'updates.action') updateHandler = listener;
      register.call(ipcMain, channel, listener);
    };
    const needsAccountFixture = writeSettings || verifySchedules || writeConnections || verifyConnections
      || process.argv.includes('--visual-output')
      || !(writeTasks || verifyTasks || writeWiki || verifyWiki || writeSessions || verifySessions || verifySettings);
    if (needsAccountFixture) installAccountFixture({ failFirstSend: writeSettings });
    nativeTheme.themeSource = 'light';
    await import(pathToFileURL(path.join(root, 'desktop/out/main/index.js')).href);
    await app.whenReady();
    await until(async () => BrowserWindow.getAllWindows().length === 1, 'Main window');
    ipcMain.handle = register;
    const window = BrowserWindow.getAllWindows()[0], contents = window.webContents;
    window.setSize(980, 600);
    contents.debugger.attach('1.3');
    const press = async (key: string, code: number, modifiers = 0) => {
      await contents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code, modifiers,
        ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}) });
      await contents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code, modifiers });
    };
    const js = async (code: string) => {
      try { return await contents.executeJavaScript(code); }
      catch (error) { throw new Error(`Renderer probe failed: ${code}; ${errors.join('; ')}`, { cause: error }); }
    };
    const has = (selector: string, text: string) => js(`!!document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`);
    const finish = (message: string) => {
      assert.deepEqual(errors, []);
      const enginePids = app.getAppMetrics().filter(item => item.name === 'pith-engine').map(item => item.pid);
      assert.equal(enginePids.length, 1);
      app.on('will-quit', () => {
        assert(!app.getAppMetrics().some(item => enginePids.includes(item.pid)), 'Main Engine must exit before the app');
        const home = fs.realpathSync(process.env.PITH_WIKI_HOME!);
        for (const suffix of ['.write-lock', '.write-lock.candidates'])
          assert(!fs.existsSync(`${home}.desktop-host${suffix}`), 'Normal shutdown releases profile ownership');
        console.log(`Native desktop: ${message}`);
      });
      app.quit();
    };
    const taskCard = (title: string) => `Array.from(document.querySelectorAll('.pith-schedule span')).find(e=>e.textContent===${JSON.stringify(title)}).parentElement.parentElement.parentElement.parentElement`;
    const visualAt = process.argv.indexOf('--visual-output');
    if (visualAt >= 0 || writeConnections) {
      // These fixtures exercise both palettes by changing the system setting.
      await until(() => js("!!document.querySelector('aside')"), 'Renderer ready for appearance fixture');
      await js("localStorage.setItem('pith-theme', 'auto')");
      const loaded = new Promise<void>(resolve => contents.once('did-finish-load', () => resolve()));
      contents.reload();
      await loaded;
      await until(async () => nativeTheme.themeSource === 'system', 'Automatic appearance fixture applied');
    }
    if (visualAt >= 0) {
      await checkVisualLayout({ directory: process.argv[visualAt + 1], window, js, press, until });
      finish('production layout captures and viewport checks completed with read-only fixtures.'); return;
    }
    if (writeSessions || verifySessions) {
      await checkSessions({ verify: verifySessions, js, press, until });
      finish('session keyboard actions, filesystem failures, canonical titles and restart persistence verified.'); return;
    }
    if (writeSettings || verifySettings) {
      await checkSettings({ root, verify: verifySettings, contents, js, press, until });
      finish('general appearance settings, model configuration and separate chat/Wiki choices persist across app restarts.'); return;
    }
    if (writeConnections || verifyConnections) {
      await checkMcpSetup({ temp, verify: verifyConnections, contents, js, press, until, has });
      if (writeConnections) await checkLarkCancellation({ temp, contents, js, press, until });
      if (writeConnections) await checkLarkDocuments({ temp, contents, js, press, until });
      if (writeConnections) await checkWeReadCancellation({ temp, contents, js, press, until });
      finish('OAuth form, cancellation, explicit save, reconnect and credential privacy passed.'); return;
    }
    if (writeWiki || verifyWiki) {
      if (writeWiki) {
        await until(() => js("!!document.querySelector('#onboarding-title')"), 'Optional model setup'); await press('Escape', 27);
      }
      await until(() => has('aside', 'work'), 'Writable Wiki profile');
      const receiptPath = path.join(temp, 'wiki-edit-receipt.json');
      const field = (label: string) => `Array.from(document.querySelectorAll('dialog[open] label')).find(e=>e.textContent.startsWith(${JSON.stringify(label)})).querySelector('input,textarea')`;
      const fill = async (label: string, value: string) => js(`(()=>{const e=(${field(label)});Object.getOwnPropertyDescriptor(e.tagName==='INPUT'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      const button = async (text: string) => {
        await until(() => js(`Array.from(document.querySelectorAll('dialog[open] button')).some(e=>e.textContent===${JSON.stringify(text)}&&!e.disabled)`), `Ready action: ${text}`);
        await js(`Array.from(document.querySelectorAll('dialog[open] button')).find(e=>e.textContent===${JSON.stringify(text)}).focus()`);
        await press('Enter', 13);
      };
      const editor = async (action: string) => {
        await js("document.querySelector('.ar-more summary').click()");
        await js(`Array.from(document.querySelectorAll('.ar-actions button')).find(e=>e.textContent===${JSON.stringify(action)}).click()`);
        await until(() => js("!!document.querySelector('#wiki-editor-title')&&!document.querySelector('button[aria-label=关闭编辑]').disabled"), 'Editor finishes reading');
      };
      const verifyFields = async () => {
        assert.equal(await js(`(${field('标题')}).value`), 'Desktop final note');
        assert.equal(await js(`(${field('标签')}).value`), 'edited\n保留');
        assert.equal((await js(`(${field('正文')}).value`)).trim(), 'Final body after conflict review.');
        await js("document.querySelector('.ar-tag-decisions summary').click()");
        assert.equal(await js("document.querySelector('[data-tag=initial]')?.dataset.tagOrigin"), 'rejected');
        assert.equal(await js("document.querySelector('[data-tag=edited]')?.dataset.tagOrigin"), 'manual');
      };
      if (verifyWiki) {
        assert.equal(await js("!!document.querySelector('#onboarding-title')"), false);
        await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent.startsWith('work')).click()");
        await until(() => has('.lb-items', 'notes'), 'Reopened document folder');
        await js("Array.from(document.querySelectorAll('.lb-folder')).find(e=>e.textContent.includes('notes')).click()");
        await until(() => has('.lb-items', 'Desktop final note'), 'Reopened document title');
        await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('Desktop final note')).click()");
        await until(() => has('.ar-body', 'Final body after conflict review.'), 'Reopened saved content');
        await editor('编辑文章'); await verifyFields();
        await button('历史版本（2）');
        assert.equal(await js("document.querySelectorAll('.ar-history-list button').length"), 2);
        await press('Escape', 27);
        finish('created Wiki, explicit edits and complete history survive a full application restart.'); return;
      }
      await js("document.querySelector('button[aria-label=新建文档]').click()");
      await until(() => js("!!document.querySelector('#create-wiki-title')"), 'New document form');
      await fill('保存到集合', 'output'); await fill('标题', 'Desktop initial note');
      await fill('标签', 'initial\n原始'); await fill('正文', 'Original locally authored body.');
      await button('保存文档');
      await until(() => has('dialog[open] [role=alert]', '输出集合'), 'Rejected output destination keeps the draft');
      assert.equal(await js(`(${field('正文')}).value`), 'Original locally authored body.');
      await fill('保存到集合', 'work');
      await js("document.querySelector('dialog[open] details summary').click()"); await fill('集合内的路径', 'notes');
      await button('保存文档');
      await until(() => has('.ar-body', 'Original locally authored body.'), 'New document opens after real persistence');
      assert.equal(await js("!!document.querySelector('#create-wiki-title')"), false);
      const folder = path.join(temp, 'active/wiki/work/notes'), names = fs.readdirSync(folder);
      assert.equal(names.length, 1, 'A rejected creation must not publish a file');
      const wikiPath = `work/notes/${names[0]}`, file = path.join(folder, names[0]), original = fs.readFileSync(file, 'utf8');
      await editor('编辑文章');
      await js("document.querySelector('.ar-tag-decisions summary').click()");
      assert.equal(await js("document.querySelector('[data-tag=initial]')?.dataset.tagOrigin"), 'manual');
      await js("Array.from(document.querySelectorAll('[data-tag=initial] button')).find(e=>e.textContent==='移除').focus()");
      await press('Enter', 13);
      assert.equal(fs.readFileSync(file, 'utf8'), original, 'Staged rejection must not write before save');
      assert.equal(await js("document.querySelector('[data-tag=initial]')?.dataset.tagOrigin"), 'rejected');
      await fill('标题', 'Desktop edited note'); await fill('标签', 'edited\n保留'); await fill('正文', 'Explicitly edited body.');
      await button('保存'); await until(() => has('dialog[open]', '已保存，旧版本已保留'), 'Explicit edit acknowledged');
      await until(() => has('.ar-body', 'Explicitly edited body.'), 'Reader reflects the saved body');
      await button('历史版本（1）'); await js("document.querySelector('.ar-history-list button').click()");
      await until(() => has('dialog[open] .ar-original', 'Original locally authored body.'), 'Complete prior file visible in history');
      assert.equal(await js("document.querySelector('dialog[open] .ar-original').textContent"), original);
      const edited = fs.readFileSync(file, 'utf8');
      await button('载入此标题、标签和正文为草稿');
      assert.equal((await js(`(${field('正文')}).value`)).trim(), 'Original locally authored body.');
      assert.equal(fs.readFileSync(file, 'utf8'), edited, 'Loading history must not write');
      await press('Escape', 27);
      await until(() => has('dialog[open]', '还有未保存的修改'), 'Dirty-history draft requires an explicit choice');
      await button('继续编辑'); assert.equal(await js("!!document.querySelector('dialog[open]')"), true);
      await press('Escape', 27); await button('放弃草稿并关闭');
      assert.equal(fs.readFileSync(file, 'utf8'), edited);
      await editor('编辑文章'); await fill('正文', 'Unsaved conflict draft.');
      const external = edited.replace('title:', 'customExternal: retained\ntitle:') + '\nExternal change.\n'; fs.writeFileSync(file, external);
      await button('保存'); await until(() => has('dialog[open] [role=alert]', '文件已被其他编辑修改'), 'External change is a real save conflict');
      assert.equal(await js(`(${field('正文')}).value`), 'Unsaved conflict draft.');
      assert.equal(fs.readFileSync(file, 'utf8'), external, 'Failed save preserves the other writer');
      await button('重新载入'); await button('放弃草稿并重新载入');
      await until(() => js(`(${field('正文')}).value.includes('External change.')`), 'Explicit reload reads the competing version');
      await fill('标题', 'Desktop final note'); await fill('正文', 'Final body after conflict review.'); await button('保存');
      await until(() => has('dialog[open]', '已保存，旧版本已保留'), 'Reviewed edit acknowledged');
      await until(() => js("Array.from(document.querySelectorAll('dialog[open] button')).some(e=>e.textContent==='历史版本（2）'&&!e.disabled)"), 'Two complete history snapshots');
      await verifyFields();
      const saved = fs.readFileSync(file, 'utf8'); assert(saved.includes('customExternal: retained')); assert(saved.includes('creationRequest:'));
      fs.writeFileSync(receiptPath, JSON.stringify({ wikiPath, original, external, saved }));
      assert.deepEqual(fs.readdirSync(folder), names, 'Edits must not create duplicate documents');
      await press('Escape', 27);
      finish('document creation, explicit editing, history viewing and conflict drafts use real persistence.'); return;
    }
    if (writeTasks || verifyTasks) {
      if (writeTasks) {
        await until(() => js("!!document.querySelector('#onboarding-title')"), 'Optional model setup');
        await press('Escape', 27);
      }
      await until(() => has('aside', 'work'), 'Writable task profile');
      const openDashboard = async () => {
        await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(仪表盘|Dashboard)/.test(e.textContent)).click()");
        await until(() => js("document.querySelectorAll('.td-task-row').length===6"), 'Six persisted tasks');
      };
      await openDashboard();
      const row = (id: string) => `Array.from(document.querySelectorAll('.td-task')).find(e=>e.querySelector('strong').textContent==='Control ${id}')`;
      const status = (id: string, text: string) => until(() => js(`(${row(id)}).querySelector('.td-status').textContent===${JSON.stringify(text)}`), `${id}: ${text}`);
      const detailAction = async (id: string, text: string) => {
        await js(`(${row(id)}).querySelector('.td-task-title').click()`);
        await js(`Array.from((${row(id)}).querySelectorAll('.td-detail button')).find(e=>e.textContent===${JSON.stringify(text)}).click()`);
      };
      if (writeTasks) {
        await detailAction('pause', '暂停任务'); await status('pause', '已暂停');
        await detailAction('cancel', '取消任务'); await status('cancel', '已取消');
        await js(`(${row('retry')}).querySelector('.td-row-action').click()`);
        await js(`(${row('pause')}).querySelector('.td-row-action').click()`);
      }
      await status('pause', '已完成'); await status('retry', '已完成'); await status('cancel', '已取消');
      await status('recovered', '已完成'); await status('uncertain', '待核对');
      for (const id of ['recovered', 'uncertain']) {
        await js(`(${row(id)}).querySelector('.td-task-title').click()`);
        assert.equal(await js(`(${row(id)}).querySelector('.td-detail').textContent.includes('Retained ${id} error')`), true, 'Previous error survives recovery in the actual detail');
      }
      assert.equal(await js(`(${row('uncertain')}).querySelector('.td-detail').textContent.includes('不会自动重新生成')`), true);
      assert.equal(await js(`(${row('uncertain')}).querySelector('.td-row-action').textContent`), '核对结果');
      await js(`window.__priorConfirm=window.confirm; window.confirm=message=>{window.__reviewPrompt=message;return false}; true`);
      try {
        await js(`(${row('uncertain')}).querySelector('.td-row-action').click()`);
        assert.equal(await js(`typeof window.__reviewPrompt`), 'undefined', 'Review action only opens existing details');
        await js(`Array.from((${row('uncertain')}).querySelectorAll('.td-detail-actions button')).find(e=>e.textContent==='重新执行').click()`);
        assert.equal(await js(`window.__reviewPrompt.includes('请先核对已有资料与运行日志')`), true);
        await status('uncertain', '待核对');
      } finally { await js(`window.confirm=window.__priorConfirm; delete window.__priorConfirm; delete window.__reviewPrompt`); }
      assert.equal(await has('.td-storage-heading', '6 项'), true);
      assert.deepEqual(await js("Array.from(document.querySelectorAll('.td-storage-legend button span')).map(e=>Number(e.textContent))"), [0, 1, 4, 1]);
      await js(`(${row('retry')}).querySelector('.td-row-action').click()`);
      await until(() => has('.ar-body', 'Main-only body'), 'Retry opens the preserved old Wiki');
      finish(verifyTasks ? 'task controls, recovered results and unresolved diagnostics survive a full restart.' : 'task controls and recovery review use the live worker, preserving Wiki and previous diagnostics.');
      return;
    }
    const editTask = async (title: string) => {
      await js(`Array.from((${taskCard(title)}).querySelectorAll('button')).find(e=>e.textContent==='Edit').click()`);
      await until(() => js("!!document.querySelector('.schedule-dialog[open]')"), 'Open task for editing');
    };
    const verifyEditedTask = async () => {
      await until(() => has('.pith-schedule', 'Desktop edited task'), 'Persisted edited task');
      assert.equal(await js(`(${taskCard('Desktop edited task')}).querySelector('[role=switch]').getAttribute('aria-checked')`), 'false');
      await editTask('Desktop edited task');
      assert.equal(await js("document.querySelector('.schedule-dialog textarea').value"), 'Edited preserved input');
      assert.equal(await js("document.querySelector('.schedule-dialog input[type=datetime-local]').value"), '2099-02-03T10:20');
      assert.deepEqual(await js("Array.from(document.querySelectorAll('.schedule-dialog [role=switch]')).map(e=>e.getAttribute('aria-checked'))"), ['false']);
      await press('Escape', 27);
      await until(() => js("!document.querySelector('.schedule-dialog')"), 'Close verified task');
    };
    if (verifySchedules) {
      await until(() => has('aside', 'work'), 'Reopened desktop library');
      assert.equal(await js("!!document.querySelector('#onboarding-title')"), false);
      await signInWithAccountFixture({ js, until });
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent==='Schedule').click()");
      await verifyEditedTask();
      assert.equal(await has('.pith-schedule', 'Calendar task'), true);
      finish('scheduled form edits and pause settings survive a full application restart.');
      return;
    }
    const openSourceFolder = async () => {
      await until(() => has('aside', 'work'), 'Work collection');
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent.startsWith('work')).click()");
      // A single watched root is omitted from collection browsing.
      await until(() => has('.lb-items', 'Direct source'), 'Direct source alongside folder');
      assert.equal(await has('.lb-items', 'Projects'), true);
      await js("document.querySelector('.lb-folder').focus()"); await press('Enter', 13);
      await until(() => has('.lb-items', 'Main library'), 'Nested source file');
      assert.equal(await has('.lb-breadcrumbs', 'Projects'), true);
      assert.equal(await has('.lb-file-type', 'PDF'), true);
      assert.equal(await js("document.activeElement===document.querySelector('[aria-label=当前文件夹内容] button')"), true, 'Folder navigation keeps keyboard focus in contents');
    };
    await until(() => js("!!document.querySelector('#onboarding-title')"), 'Optional model setup');
    assert.equal(await js("localStorage.getItem('pith-theme')"), null, 'Fresh profile has no saved theme');
    assert.equal(await js("document.documentElement.dataset.theme"), 'dark', 'Fresh profile defaults to dark on a light system');
    await until(async () => nativeTheme.themeSource === 'dark' && nativeTheme.shouldUseDarkColors, 'Fresh dark profile uses the native dark window frame');
    assert.equal(await js("getComputedStyle(document.body).backgroundColor"), 'rgb(24, 24, 24)', 'Charcoal canvas');
    assert.equal(await js("getComputedStyle(document.querySelector('aside')).backgroundColor"), 'rgb(30, 30, 30)', 'Charcoal sidebar');
    // A second actual Engine must fail before loading services, even though the
    // first host has automatic processing disabled and no model credentials.
    const competingEnv = { ...process.env };
    delete competingEnv.PITH_WIKI_RECOVERY_COPY;
    const competing = utilityProcess.fork(path.join(root, 'desktop/out/main/engine.js'), [], {
      env: competingEnv, serviceName: 'pith-contention-probe', stdio: 'inherit',
    });
    const competingMessages: BridgeMessage[] = [];
    let competingExited = false;
    competing.on('message', (message: BridgeMessage) => competingMessages.push(message));
    competing.on('exit', () => { competingExited = true; });
    try {
      await until(async () => competingMessages.some(message => message.t === 'evt' && message.evt.kind === 'engine.notice'
        && message.evt.text.includes('独占资料目录')), 'Second Engine refuses occupied profile');
      competing.postMessage({ t: 'req', id: 1, req: { kind: 'app.bootstrap' } });
      await until(async () => competingMessages.some(message => message.t === 'res' && message.id === 1), 'Second Engine error response');
      assert(competingMessages.some(message => message.t === 'res' && message.id === 1 && !message.ok));
      assert(!competingMessages.some(message => message.t === 'evt' && message.evt.kind === 'engine.ready'));
    } finally {
      competing.kill();
      await until(async () => competingExited, 'Contention probe exited');
    }
    assert.equal(await js("document.querySelector('[role=dialog] button[aria-pressed=true]')?.textContent"), 'DeepSeek');
    assert.equal(await js("(()=>{const r=document.querySelector('[role=dialog]').firstElementChild.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth})()"), true, 'Setup fits the smallest supported window');
    await js("Array.from(document.querySelectorAll('[role=dialog] button')).at(-1).focus()");
    await press('Tab', 9);
    assert.equal(await js("!!document.activeElement?.closest('[role=dialog]')"), true, 'Setup Tab must stay inside the dialog');
    // Programmatic focus on an underlying control is also rejected by native modality.
    await js("document.querySelector('button[aria-label=搜索全部资料]').focus()");
    assert.equal(await js("!!document.activeElement?.closest('[role=dialog]')"), true);
    await press('Escape', 27);
    await until(() => has('.sidebar-settings', 'Local library'), 'Keyless sidebar identifies local browsing');
    assert.deepEqual(await js("Array.from(document.querySelectorAll('aside > div:nth-child(2) > button')).slice(0,5).map(e=>e.querySelector('span:nth-child(2)')?.textContent)"),
      ['Chat', 'Dashboard', 'Graph', 'Skills & connections', 'Schedule'], 'Unsigned-in sidebar keeps skills and schedule visible');
    assert.deepEqual(await js("Array.from(document.querySelectorAll('aside > div:nth-child(2) > button')).slice(3,5).map(e=>e.getAttribute('data-account-locked'))"),
      ['true', 'true'], 'Unsigned-in skills and schedule entries are marked locked');
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(定时任务|Schedule)$/.test(e.textContent.trim())).click()");
    await until(() => js("!!document.querySelector('.account-gate-dialog[open]')"), 'Clicking locked Schedule opens sign-in guide dialog');
    assert.equal(await js("!!document.querySelector('.pith-schedule')"), false, 'Schedule view stays blocked before sign-in');
    await press('Escape', 27);
    await until(() => js("!document.querySelector('.account-gate-dialog[open]')"), 'Escape closes sign-in guide dialog');
    assert.equal(await js("Array.from(document.querySelectorAll('aside button')).some(e=>/^(Memory|All documents|Inbox|任务中心|记忆|全部资料)$/.test(e.textContent))"), false);
    assert.equal(await js("(()=>{const divider=document.querySelector('aside [role=separator]');return !!divider&&divider.previousElementSibling.textContent.startsWith('Output')&&divider.nextElementSibling.tagName==='BUTTON'&&!divider.nextElementSibling.textContent.startsWith('Output')})()"), true,
      'Output remains in collections and is separated from ordinary files');
    assert.equal(await has('.sidebar-settings', 'deepseek-chat'), false, 'Default model is not presented as configured');
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent==='Chat').click()");
    await until(() => js("!!document.querySelector('.pith-composer')"), 'Keyless chat');
    assert.equal(await js("document.querySelector('.pith-composer').disabled"), true);
    assert.equal(await js("Array.from(document.querySelectorAll('main button')).find(e=>e.textContent==='Send').disabled"), true);
    await js("Array.from(document.querySelectorAll('main button')).find(e=>e.textContent==='Configure chat model').focus()");
    await press('Enter', 13);
    await until(() => js("!!document.querySelector('select[aria-label=\"Chat provider\"]')"), 'Chat configuration action opens actual settings');
    assert.equal(await js("document.querySelector('.settings-categories [data-section=models]').getAttribute('aria-current')"), 'page');
    assert.equal(await js("document.querySelector('select[aria-label=\"Chat provider\"]').closest('.settings-panel').hidden"), false);
    await js("document.querySelector('.settings-categories [data-section=general]').click()");
    const themeButton = (name: string) => `Array.from(document.querySelectorAll('.settings-panel:not([hidden]) button[aria-pressed]')).find(e=>e.textContent===${JSON.stringify(name)})`;
    await until(() => js(`(${themeButton('Dark')})?.getAttribute('aria-pressed')==='true'`), 'Dark is selected by default');
    await js(`(${themeButton('Light')}).click()`);
    await until(() => js("document.documentElement.dataset.theme==='light'"), 'Manual light theme');
    await until(async () => nativeTheme.themeSource === 'light', 'Manual light theme changes the native frame');
    assert.equal(await js("localStorage.getItem('pith-theme')"), 'light');
    await js(`(${themeButton('Auto')}).click()`);
    await until(() => js("localStorage.getItem('pith-theme')==='auto'"), 'Automatic theme is saved');
    await until(async () => nativeTheme.themeSource === 'system', 'Auto releases the native theme override');
    await openSourceFolder();
    assert.equal(await js("!!document.querySelector('#onboarding-title')"), false);
    await js("document.querySelector('.lb-items button').click()");
    await until(() => has('.ar-body', 'Main-only body'), 'Read local Wiki');
    assert.equal(await js("document.querySelector('.ar-source-link').title"), '用系统默认应用打开原文');
    await js("document.querySelector('.ar-more summary').focus()"); await press('Enter', 13);
    await js("Array.from(document.querySelectorAll('.ar-actions button')).find(e=>e.textContent==='预览原文').focus()");
    await press('Enter', 13);
    await until(() => js("!!document.querySelector('dialog[open] #source-preview-title')"), 'Keyboard source open');
    await press('Escape', 27);
    await until(() => js("!document.querySelector('dialog[open]')"), 'Keyboard source close');
    assert.equal(await js("document.activeElement === document.querySelector('.ar-more summary')"), true, 'Source preview restores visible actions trigger');
    for (const action of ['编辑文章', '历史版本', '导出 Markdown']) {
      await js("document.querySelector('.ar-more summary').focus()"); await press('Enter', 13);
      await until(() => js("document.querySelector('.ar-more').open"), 'Reader actions open');
      await js(`Array.from(document.querySelectorAll('.ar-actions button')).find(button=>button.textContent===${JSON.stringify(action)}).focus()`);
      await press('Enter', 13);
      await until(() => js("!!document.querySelector('dialog[open]')"), `${action} opens`);
      assert.equal(await js("document.querySelector('.ar-more').open"), false);
      await until(() => js("!!document.querySelector('dialog[open] header button:not(:disabled)')"), `${action} finishes loading`);
      if (action === '导出 Markdown') {
        await until(() => has('dialog[open] .ar-original', 'Main-only body.'), 'Wiki export previews existing bytes');
        const nativeSave = dialog.showSaveDialog, exported = path.join(temp, 'exported-wiki.md');
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath: exported })) as typeof dialog.showSaveDialog;
        try {
          await js("Array.from(document.querySelectorAll('dialog[open] button')).find(button=>button.textContent.includes('选择位置并导出')).focus()");
          await press('Enter', 13);
          await until(() => has('dialog[open]', '已导出到'), 'Wiki export uses real host');
          assert(fs.readFileSync(exported).equals(fs.readFileSync(path.join(temp, 'active/wiki/work/main.md'))), 'Wiki export preserves all original bytes');
        } finally { dialog.showSaveDialog = nativeSave; }
      }
      await press('Escape', 27);
      await until(() => js("!document.querySelector('dialog[open]')"), `${action} closes`);
      assert.equal(await js("document.activeElement===document.querySelector('.ar-more summary')"), true, `${action} returns focus to visible actions trigger`);
    }
    await press('Enter', 13);
    await until(() => js("document.querySelector('.ar-more').open"), 'Reopen reader actions');
    await press('Tab', 9); await press('Escape', 27);
    assert.equal(await js("document.querySelector('.ar-more').open"), false, 'Escape closes reader actions');
    assert.equal(await js("document.activeElement===document.querySelector('.ar-more summary')"), true);
    await press('Enter', 13);
    await until(() => js("document.querySelector('.ar-more').open"), 'Reader actions before leaving by keyboard');
    await js("document.querySelector('.ar-actions button:last-child').focus()"); await press('Tab', 9);
    assert.equal(await js("document.querySelector('.ar-more').open"), false, 'Tab leaving reader actions closes them');
    await js("document.querySelector('button[aria-label=搜索全部资料]').focus()");
    assert.equal(await js("document.querySelector('.global-search-trigger').getAttribute('aria-expanded')"), 'false');
    await press('Enter', 13);
    await until(() => js("!!document.querySelector('dialog[open]')"), 'Global search');
    assert.equal(await js("document.querySelector('.global-search-trigger').getAttribute('aria-expanded')"), 'true');
    assert.equal(await js("document.activeElement === document.querySelector('.library-search-input')"), true);
    await press('Escape', 27);
    await until(() => js("!document.querySelector('dialog[open]')"), 'Search Escape');
    assert.equal(await js("document.querySelector('.global-search-trigger').getAttribute('aria-expanded')"), 'false');
    assert.equal(await js("document.activeElement === document.querySelector('button[aria-label=搜索全部资料]')"), true, 'Search restores opener focus');
    // Delay/fail only real IPC responses. No replacement corpus or renderer test API.
    const originalSend = contents.send;
    let responseProbe: { kind: string; mode: 'hold' | 'fail'; query?: string } | undefined;
    const pendingResponses = new Map<string, 'hold' | 'fail'>();
    const heldResponses: (() => void)[] = [];
    const responseKey = (msg: { id: number; clientId?: string }) => `${msg.clientId}:${msg.id}`;
    const observeRequest = (event: Electron.IpcMainEvent, msg: BridgeMessage) => {
      if (event.sender !== contents || msg.t !== 'req' || !responseProbe || msg.req.kind !== responseProbe.kind) return;
      if (responseProbe.query !== undefined && (msg.req.kind !== 'library.search' || msg.req.query !== responseProbe.query)) return;
      pendingResponses.set(responseKey(msg), responseProbe.mode); responseProbe = undefined;
    };
    ipcMain.on('bridge', observeRequest);
    contents.send = (channel: string, ...args: unknown[]) => {
      const msg = args[0] as BridgeMessage;
      const mode = channel === 'bridge' && msg?.t === 'res' ? pendingResponses.get(responseKey(msg)) : undefined;
      if (mode && msg.t === 'res') {
        pendingResponses.delete(responseKey(msg));
        if (mode === 'hold') { heldResponses.push(() => originalSend.call(contents, channel, ...args)); return; }
        originalSend.call(contents, channel, { ...msg, ok: false, error: 'Synthetic transport failure; private backend detail' }); return;
      }
      originalSend.call(contents, channel, ...args);
    };
    const searchInput = (value: string) => js(`(()=>{const e=document.querySelector('.library-search-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    const renderFrames = () => js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    try {
      await press('Enter', 13);
      await until(() => js("!!document.querySelector('dialog[open]')"), 'Search error probe');
      assert.equal(await js("document.querySelector('.lb-search-scope select').value"), '', 'Search defaults to all collections');
      responseProbe = { kind: 'library.search', mode: 'fail', query: 'Main-only' };
      await searchInput('Main-only');
      await until(() => has('.global-library-search [role=alert]', '搜索暂时不可用'), 'Search failure shown');
      assert.equal(await js("document.querySelector('.library-search-input').value"), 'Main-only', 'Failed search preserves query');
      assert.equal(await has('.global-library-search', 'private backend detail'), false);
      await js("document.querySelector('.lb-search-retry').focus()"); await press('Enter', 13);
      await until(() => has('[aria-label=搜索结果]', 'Main library'), 'Search retry uses real engine');
      const searchField = (selector: string, value: string, select = false) => js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(${select ? 'HTMLSelectElement' : 'HTMLInputElement'}.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('${select ? 'change' : 'input'}',{bubbles:true}));})()`);
      assert.equal(await has('.lb-search-scope', '路径'), true);
      assert.equal(await js("!!document.querySelector('.lb-filters')"), false, 'Search keeps only path and tags controls');
      await js("document.querySelector('.global-library-search .lb-tag-more').focus()"); await press('Enter', 13);
      await until(() => js("!!document.querySelector('.lb-tag-popover')"), 'All tags picker opens');
      await searchField('.lb-tag-search input', 'not-a-fixture-tag');
      await until(() => has('.lb-tag-no-match', '没有找到这个标签'), 'Unknown tag has an explicit empty state');
      await searchField('.lb-tag-search input', '');
      await js("document.querySelector('.lb-tag-untagged button').click()");
      await until(() => has('[aria-label=搜索结果]', 'Main library'), 'Untagged filter returns matching document');
      assert.equal(await js("document.querySelector('.global-library-search .lb-tag-more').getAttribute('aria-label')"), '全部标签，已筛选无标签资料');
      await js("document.querySelector('.global-library-search .lb-tag-clear').click()");
      await until(() => has('[aria-label=搜索结果]', 'Main library'), 'Cleared tag filter restores results');
      await press('Escape', 27);
      assert.equal(await js("!!document.querySelector('dialog[open]')&&!document.querySelector('.lb-tag-popover')"), true, 'Escape closes tags without closing search');
      await searchField('.lb-search-scope select', 'graph-samples', true);
      await until(() => has('[aria-label=搜索结果]', '没有找到匹配资料'), 'Collection filter applies');
      await searchField('.lb-search-scope select', '', true);
      await until(() => has('[aria-label=搜索结果]', 'Main library'), 'All collections restored');
      responseProbe = { kind: 'library.search', mode: 'hold', query: 'Main-only ' };
      await searchInput('Main-only ');
      await until(async () => heldResponses.length === 1, 'Older search response held');
      await searchInput('Distinct second');
      await until(() => has('[aria-label=搜索结果]', 'Duplicate second'), 'Newer query results');
      heldResponses.shift()!(); await renderFrames();
      assert.equal(await has('[aria-label=搜索结果]', 'Main library'), false, 'Older response does not replace latest results');
      const beforeReader = await js("document.querySelector('.ar-reader')?.textContent || ''");
      responseProbe = { kind: 'library.entry', mode: 'hold' };
      await js("document.querySelector('[aria-label=搜索结果] button').focus()"); await press('Enter', 13);
      await until(async () => heldResponses.length === 1, 'Selected entry response held');
      await press('Escape', 27);
      await until(() => js("!document.querySelector('dialog[open]')"), 'Cancel while opening search result');
      assert.equal(await js("document.activeElement === document.querySelector('button[aria-label=搜索全部资料]')"), true, 'Cancelled opening restores search focus');
      heldResponses.shift()!(); await renderFrames();
      assert.equal(await js("document.querySelector('.ar-reader')?.textContent || ''"), beforeReader, 'Late entry does not navigate after Escape');
      await press('Enter', 13);
      await until(() => js("!!document.querySelector('dialog[open]')"), 'Fresh search after cancellation');
      await searchInput('Distinct second');
      await until(() => has('[aria-label=搜索结果]', 'Duplicate second'), 'Cross-collection exact result');
      await js("document.querySelector('[aria-label=搜索结果] button').focus()"); await press('Enter', 13);
      await until(() => js("!document.querySelector('dialog[open]')"), 'Search selection finishes');
      assert.equal(await has('.ar-body', 'Distinct second graph document.'), true, 'Search opens the correct physical duplicate');
      assert.equal(await has('.ar-body', 'Distinct first graph document.'), false);
      assert.equal(await has('.lb-header h2', 'graph-samples'), true, 'Search locates the result collection');
      assert.equal(await has('[aria-label=当前文件夹内容] .lb-item.selected', 'Duplicate second'), true, 'Search selects the exact result row');
      await openSourceFolder();
      await press('Enter', 13);
      await until(() => has('.ar-body', 'Main-only body'), 'Selected reader for refresh recovery');
      const folderBeforeRefresh = await js("document.querySelector('.lb-breadcrumbs').textContent");
      const readerBeforeRefresh = await js("document.querySelector('.ar-reader').textContent");
      responseProbe = { kind: 'library.entries', mode: 'fail' };
      contents.send('bridge', { t: 'evt', evt: { kind: 'library.changed', wikiPath: 'work/main.md' } });
      await until(() => js("!!document.querySelector('.lb-browser [role=alert]')"), 'Folder refresh failure shown');
      assert.equal(await has('[aria-label=当前文件夹内容]', 'Main library'), true, 'Failed refresh retains rows');
      assert.equal(await js("document.querySelector('.ar-reader').textContent"), readerBeforeRefresh, 'Failed refresh retains reader');
      responseProbe = { kind: 'library.entries', mode: 'hold' };
      await js("document.querySelector('.lb-browser [role=alert] button').focus()"); await press('Enter', 13);
      await until(async () => heldResponses.length === 1, 'Folder retry response held');
      assert.equal(await js("document.activeElement === document.querySelector('[aria-label=当前文件夹内容]')"), true, 'Pending retry keeps focus in the folder');
      heldResponses.shift()!(); await renderFrames();
      await until(() => js("!document.querySelector('.lb-browser [role=alert]')&&document.querySelector('[aria-label=当前文件夹内容]').getAttribute('aria-busy')==='false'"), 'Folder retry completes');
      assert.equal(await js("document.querySelector('.lb-breadcrumbs').textContent"), folderBeforeRefresh, 'Retry keeps nested folder');
      assert.equal(await js("document.activeElement === document.querySelector('[aria-label=当前文件夹内容] button[aria-current=true]')"), true, 'Folder retry returns keyboard focus to the selected document');
      assert.equal(await has('[aria-label=当前文件夹内容] button[aria-current=true]', 'Main library'), true, 'Current document has accessible selection');
      responseProbe = { kind: 'library.entries', mode: 'fail' };
      contents.send('bridge', { t: 'evt', evt: { kind: 'library.changed', wikiPath: 'work/main.md' } });
      await until(() => js("!!document.querySelector('.lb-browser [role=alert]')"), 'Second folder refresh failure shown');
      responseProbe = { kind: 'library.entries', mode: 'hold' };
      await js("document.querySelector('.lb-browser [role=alert] button').focus()"); await press('Enter', 13);
      await until(async () => heldResponses.length === 1, 'Second folder retry response held');
      await js("document.querySelector('button[aria-label=搜索全部资料]').focus()");
      heldResponses.shift()!(); await renderFrames();
      assert.equal(await js("document.activeElement === document.querySelector('button[aria-label=搜索全部资料]')"), true, 'Retry does not steal focus after user moves away');
      responseProbe = { kind: 'library.collections', mode: 'fail' };
      contents.send('bridge', { t: 'evt', evt: { kind: 'library.changed', wikiPath: 'work/main.md' } });
      await until(() => js("!!document.querySelector('.sidebar-collections-error')"), 'Sidebar collection failure shown');
      assert.equal(await has('aside button[aria-current=page]', 'work'), true, 'Known selected collection remains accessible');
      await js("document.querySelector('.sidebar-collections-error button').focus()"); await press('Enter', 13);
      await until(() => js("!document.querySelector('.sidebar-collections-error')"), 'Sidebar retry completes');
      await js("document.querySelector('button[aria-label=搜索全部资料]').focus()");
    } finally {
      contents.send = originalSend; ipcMain.removeListener('bridge', observeRequest);
      for (const deliver of heldResponses) deliver();
    }
    await press('Enter', 13);
    await until(() => js("!!document.querySelector('dialog[open]')"), 'Search reopen');
    await js(`(()=>{const e=document.querySelector('.library-search-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'Main-only');e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await until(() => has('[aria-label=搜索结果]', 'Main library'), 'Local search result');
    await js("document.querySelector('[aria-label=搜索结果] button').click()");
    await until(() => js("!document.querySelector('dialog[open]')"), 'Open search result');
    assert.equal(await has('.lb-breadcrumbs', 'Projects'), true);
    contents.reload();
    await openSourceFolder();
    assert.equal(await js("!!document.querySelector('#onboarding-title')"), false);
    const mentionReply = await js(`new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Mention tree response timed out')),15000);window.pith.onMessage(m=>{if(m.t==='res'&&m.clientId==='mention-probe'){clearTimeout(timer);resolve(m)}});window.pith.post({t:'req',id:992,clientId:'mention-probe',req:{kind:'library.mentionTree'}})})`);
    assert.equal(mentionReply.ok, true);
    assert.deepEqual(mentionReply.data.root.dirs['graph-samples'].entries.filter((entry: { id: string }) => entry.id === 'duplicate')
      .map((entry: { wikiPath: string }) => entry.wikiPath).sort(), ['graph-samples/z-first.md', 'graph-samples/z-second.md']);
    await until(async () => nativeTheme.themeSource === 'system', 'Automatic native theme restored after reload');
    nativeTheme.themeSource = 'light';
    // The normal graph has no persistent controls or instruction overlay.
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(图谱|Graph)/.test(e.textContent)).click()");
    await until(() => js("!!document.querySelector('.pith-graph .graph-canvas,.pith-graph .graph-list')"), 'Graph view');
    assert.equal(await js("document.querySelectorAll('.pith-graph .pith-toolbar button,.pith-graph .pith-toolbar input').length"), 0, 'Graph toolbar only contains title and counts');
    assert.equal(await js("!!document.querySelector('.graph-interaction-hint')"), false, 'No persistent interaction hint');
    // OS preference changes must update a mounted graph, including its legend.
    assert.equal(await js("localStorage.getItem('pith-theme')"), 'auto');
    const graphColor = () => js("(()=>{const b=Array.from(document.querySelectorAll('.graph-legend-item')).find(e=>e.textContent.startsWith('graph-samples'));return b ? getComputedStyle(b.querySelector('.graph-legend-dot')).backgroundColor : ''})()");
    await until(async () => await graphColor() === 'rgb(234, 160, 166)', 'Light graph palette');
    nativeTheme.themeSource = 'dark';
    await until(() => js("document.documentElement.dataset.theme==='dark'"), 'Automatic dark theme');
    await until(async () => await graphColor() === 'rgb(216, 138, 145)', 'Dark graph palette follows OS');
    nativeTheme.themeSource = 'light';
    await until(() => js("document.documentElement.dataset.theme==='light'"), 'Automatic light theme');
    await until(async () => await graphColor() === 'rgb(234, 160, 166)', 'Light graph palette restored');
    // Force only this fixture's graph WebGL initialization to fail. The production
    // error boundary must automatically expose the same readable projection.
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent.startsWith('work')).click()");
    await until(() => js("!document.querySelector('.pith-graph')"), 'Leave graph before WebGL failure');
    await js(`(()=>{window.__graphProbeGetContext=HTMLCanvasElement.prototype.getContext;window.__graphProbeFailures=0;
      HTMLCanvasElement.prototype.getContext=function(type,...args){
        if (/^(webgl2?|experimental-webgl)$/.test(type)&&this.closest('.graph-canvas')) { window.__graphProbeFailures++; return null; }
        return window.__graphProbeGetContext.call(this,type,...args);
      };})()`);
    try {
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(图谱|Graph)/.test(e.textContent)).click()");
      await until(() => js("document.querySelectorAll('.graph-open-entry').length===50"), 'WebGL failure automatically shows first list page');
      assert.equal(await js("window.__graphProbeFailures>0"), true, 'The real canvas attempted WebGL initialization');
      assert.equal(await js("document.documentElement.scrollWidth<=innerWidth"), true, 'Graph fallback stays within small window');
      await js("document.querySelector('.graph-open-entry').focus()");
      const focusedGraphEntry = await js("document.activeElement.textContent");
      nativeTheme.themeSource = 'dark';
      await until(async () => await graphColor() === 'rgb(216, 138, 145)', 'Fallback palette follows OS');
      assert.equal(await js("document.activeElement.textContent"), focusedGraphEntry, 'Theme preserves keyboard focus');
      assert.equal(await js("document.querySelectorAll('.graph-open-entry').length"), 50, 'Theme preserves graph page');
      nativeTheme.themeSource = 'light';
      await until(async () => await graphColor() === 'rgb(234, 160, 166)', 'Fallback palette restored');
      await js("Array.from(document.querySelectorAll('.graph-list button')).find(e=>/^(下一页|Next)$/.test(e.textContent)).focus()");
      await press('Enter', 13);
      await until(() => has('.graph-list', 'Duplicate second'), 'Graph fallback second page');
      assert.equal(await has('.graph-list', 'graph-samples/z-second.md'), true, 'Duplicate file paths visible');
      nativeTheme.themeSource = 'dark';
      await until(async () => await graphColor() === 'rgb(216, 138, 145)', 'Second-page dark palette');
      assert.equal(await has('.graph-list', 'Duplicate second'), true, 'Theme keeps second page');
      assert.equal(await js("document.querySelectorAll('.graph-open-entry').length"), 7, 'Theme does not reset pagination');
      nativeTheme.themeSource = 'light';
      await until(async () => await graphColor() === 'rgb(234, 160, 166)', 'Second-page light palette');
      await js("Array.from(document.querySelectorAll('.graph-open-entry')).find(e=>e.textContent==='Duplicate second').focus()");
      await press('Enter', 13);
      await until(() => has('.ar-body', 'Distinct second graph document.'), 'Keyboard opens exact duplicate file');
      assert.equal(await has('.ar-body', 'Distinct first graph document.'), false);
      await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(图谱|Graph)/.test(e.textContent)).click()");
      await until(() => js("document.querySelectorAll('.graph-open-entry').length===50"), 'Graph fallback reopened');
      await js("Array.from(document.querySelectorAll('.graph-legend-item')).find(e=>e.textContent.startsWith('graph-samples')).focus()");
      await press('Enter', 13);
      await until(() => js("document.querySelectorAll('.graph-open-entry').length===2"), 'Collection filter applies to fallback');
      nativeTheme.themeSource = 'dark';
      await until(() => js("document.documentElement.dataset.theme==='dark'"), 'Filtered fallback dark theme');
      assert.equal(await js("document.querySelectorAll('.graph-open-entry').length"), 2, 'Theme preserves collection filter');
      nativeTheme.themeSource = 'system';
      await js("document.querySelectorAll('.graph-legend-item[aria-pressed=true]').forEach(e=>e.click())");
      await until(() => js("/没有符合筛选条件的资料|No matching documents/.test(document.querySelector('.graph-list')?.textContent)"), 'Collection filter empty state');
    } finally {
      await js("HTMLCanvasElement.prototype.getContext=window.__graphProbeGetContext;delete window.__graphProbeGetContext;delete window.__graphProbeFailures;true");
      nativeTheme.themeSource = 'system';
    }
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(仪表盘|Dashboard)/.test(e.textContent)).click()");
    await until(() => js("document.querySelectorAll('.td-task-row').length===8"), 'Actual queue rows');
    assert.equal(await has('.td-storage-heading', '8 项'), true);
    assert.deepEqual(await js("Array.from(document.querySelectorAll('.td-storage-legend button span')).map(e=>Number(e.textContent))"), [1, 1, 1, 1, 1, 1, 1, 1]);
    const sidebarTasks = () => js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(仪表盘|Dashboard)/.test(e.textContent))?.title");
    assert.equal(await sidebarTasks(), 'Unfinished tasks: 6', 'Includes pending, running, approval, paused, failed and uncertain; excludes completed and cancelled');
    assert.equal(await js("document.querySelectorAll('.td-list-labels > span').length"), 7);
    assert.equal(await js("Array.from(document.querySelectorAll('.td-task-row')).every(e=>{const h=e.getBoundingClientRect().height;return h>=44&&h<=45})"), true, 'Compact task rows');
    assert.equal(await js("document.querySelector('.td-storage-track').getBoundingClientRect().height"), 18, 'Compact task distribution bar');
    assert.equal(await js("document.documentElement.scrollWidth<=innerWidth"), true, 'Table overflow stays within dashboard');
    assert.equal(await js("(()=>{const e=document.querySelector('.td-table-scroll');return e.scrollWidth>e.clientWidth})()"), true);
    await js("document.querySelector('.td-table-scroll').focus()");
    await press('End', 35);
    // Expand by keyboard, then exercise the same state/source filters as a user.
    await js("Array.from(document.querySelectorAll('.td-task-title')).find(e=>e.textContent.includes('Long task')).focus()");
    await press('Enter', 13);
    await until(() => js("document.querySelector('.td-task-title[aria-expanded=true]')?.textContent.includes('Long task')"), 'Keyboard task detail');
    assert.equal(await has('.td-detail', 'Step pending'), true);
    await press('Enter', 13);
    await until(() => js("!document.querySelector('.td-detail')"), 'Task collapse');
    await js("Array.from(document.querySelectorAll('.td-storage-legend button')).find(e=>e.textContent.startsWith('处理失败')).click()");
    await until(() => js("document.querySelectorAll('.td-task-row').length===1"), 'Failed task filter');
    assert.equal(await has('.td-list', 'Task dead'), true);
    assert.equal(await has('.td-list', 'Task cancelled'), false);
    await js("Array.from(document.querySelectorAll('.td-source-cards button')).find(e=>e.textContent.startsWith('reference')).click()");
    await until(() => has('.td-empty', '没有符合条件的任务'), 'Source and status filters combine');
    await js("Array.from(document.querySelectorAll('.td-storage-legend button')).find(e=>e.textContent==='全部状态').click()");
    await until(() => js("document.querySelectorAll('.td-task-row').length===4"), 'Source filter keeps reference tasks');
    assert.equal(await has('.td-storage-heading', '8 项'), true, 'Distribution remains global while the list is filtered');
    assert.equal(await sidebarTasks(), 'Unfinished tasks: 6', 'Sidebar remains global while dashboard filters one source');
    await js("Array.from(document.querySelectorAll('.td-storage-legend button')).find(e=>e.textContent.startsWith('处理中')).click()");
    await until(() => has('.td-empty', '没有符合条件的任务'), 'Empty task filter');
    await js("document.querySelector('.td-empty button').click()");
    await until(() => js("document.querySelectorAll('.td-task-row').length===8"), 'Reset all task filters');
    assert.equal(await js("Array.from(document.querySelectorAll('.td-row-action')).filter(e=>['重试','继续','核对结果'].includes(e.textContent)).every(e=>e.disabled)"), true, 'Read-only queue controls disabled');
    // Fail delivery of one real digest, retaining the previously loaded queue.
    // The sidebar must not present its stale count as a current result.
    const queueSend = contents.send;
    let queueResponse: string | undefined;
    const observeQueue = (event: Electron.IpcMainEvent, msg: BridgeMessage) => {
      if (event.sender === contents && msg.t === 'req' && msg.req.kind === 'queue.digest') queueResponse = responseKey(msg);
    };
    ipcMain.on('bridge', observeQueue);
    contents.send = (channel, ...args) => {
      const msg = args[0] as BridgeMessage;
      if (channel === 'bridge' && msg?.t === 'res' && responseKey(msg) === queueResponse) {
        queueResponse = undefined;
        queueSend.call(contents, channel, { ...msg, ok: false, error: 'Synthetic queue delivery failure' }); return;
      }
      queueSend.call(contents, channel, ...args);
    };
    try {
      await js("document.querySelector('.td-toolbar button').click()");
      await until(() => has('.td-error', 'Synthetic queue delivery failure'), 'Queue refresh failure is visible');
      assert.equal(await sidebarTasks(), '', 'Unknown current count is hidden');
      assert.equal(await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(仪表盘|Dashboard)/.test(e.textContent)).textContent"), 'Dashboard');
    } finally { contents.send = queueSend; ipcMain.removeListener('bridge', observeQueue); }
    await js("document.querySelector('.td-toolbar button').click()");
    await until(() => js("document.querySelectorAll('.td-task-row').length===8"), 'Real digest refresh recovers task list');
    assert.equal(await sidebarTasks(), 'Unfinished tasks: 6', 'Recovered count follows the current digest');
    await signInWithAccountFixture({ js, until });
    assert.deepEqual(await js("Array.from(document.querySelectorAll('aside > div:nth-child(2) > button')).slice(0,5).map(e=>e.querySelector('span:nth-child(2)')?.textContent)"),
      ['Chat', 'Dashboard', 'Graph', 'Skills & connections', 'Schedule'], 'Signed-in sidebar unlocks skills and schedule entries');
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(定时任务|Schedule)/.test(e.textContent)).click()");
    await until(() => has('.pith-schedule', 'Calendar task'), 'Persisted scheduled task');
    assert.equal(await js("getComputedStyle(document.querySelector('.pith-schedule [aria-current=date] span')).fontSize"), '16px');
    assert.equal(await js("getComputedStyle(document.querySelector('.pith-schedule')).getPropertyValue('--text-caption').trim()"), '14px');
    const monthLabel = () => js("document.querySelector('[aria-label=\"Next month\"]').parentElement.previousElementSibling.textContent");
    const originalMonth = await monthLabel();
    await js("document.querySelector('[aria-label=\"Next month\"]').click()");
    assert.notEqual(await monthLabel(), originalMonth);
    await js("document.querySelector('[aria-label=\"Previous month\"]').click()");
    assert.equal(await monthLabel(), originalMonth);
    await js("document.querySelector('.pith-schedule [aria-current=date]').focus()");
    await press('Enter', 13);
    await until(() => js("document.querySelector('.pith-schedule [aria-current=date]').getAttribute('aria-pressed')==='true'"), 'Calendar keyboard selects today');
    assert.equal(await js("!!document.querySelector('.schedule-dialog')"), false, 'Selecting a day opens its agenda');
    await js("document.querySelector('.sc-agenda > button').focus()"); await press('Enter', 13);
    await until(() => js("!!document.querySelector('.schedule-dialog[open]')"), 'Agenda keyboard action opens task form');
    assert.equal(await js("document.activeElement===document.querySelector('.schedule-dialog textarea')"), true);
    assert.equal(await js("(()=>{const d=new Date(),p=n=>String(n).padStart(2,'0');return document.querySelector('.schedule-dialog input[type=datetime-local]').value===`${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}T09:00`})()"), true);
    await js("Array.from(document.querySelectorAll('.schedule-dialog button')).at(-2).focus()");
    await press('Tab', 9);
    assert.equal(await js("!!document.activeElement.closest('.schedule-dialog')"), true, 'Task dialog contains keyboard focus');
    await js("document.querySelector('button[aria-label=搜索全部资料]').focus()");
    assert.equal(await js("!!document.activeElement.closest('.schedule-dialog')"), true, 'Underlying navigation is inert');
    await press('Escape', 27);
    await until(() => js("!document.querySelector('.schedule-dialog')"), 'Cancel task form');
    assert.equal(await js("document.activeElement===document.querySelector('.sc-agenda > button')"), true);
    await js("Array.from(document.querySelectorAll('.pith-schedule button')).find(e=>e.textContent.startsWith('Run history')).click()");
    await until(() => has('.pith-schedule', 'Retained run failure'), 'Saved run history');
    await js("Array.from(document.querySelectorAll('.pith-schedule button')).find(e=>e.textContent==='Run now').click()");
    await until(() => has('.pith-schedule [role=alert]', '当前任务执行器不可用'), 'Run now failure is visible');
    await js("Array.from(document.querySelectorAll('.pith-schedule button')).find(e=>e.textContent==='Edit').focus()");
    await press('Enter', 13);
    await until(() => js("!!document.querySelector('.schedule-dialog[open]')"), 'Edit saved task');
    assert.equal(await js("document.querySelector('.schedule-dialog textarea').value"), 'Preserve this task input');
    await js("Array.from(document.querySelectorAll('.schedule-dialog button')).find(e=>e.textContent==='Custom').click()");
    await js("(()=>{const e=document.querySelector('.schedule-dialog input[aria-label=\"Cron expression\"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'99 9 * * *');e.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await js("Array.from(document.querySelectorAll('.schedule-dialog button')).find(e=>e.textContent==='Save').click()");
    // Read-only profiles reject the write before validating its payload.
    await until(() => has('.schedule-dialog [role=alert]', writeSchedules ? 'invalid 5-field cron expression' : 'Scheduled task read_only'), 'Rejected save preserves editable draft');
    assert.equal(await js("document.querySelector('.schedule-dialog textarea').value"), 'Preserve this task input');
    assert.equal(await js("(()=>{const r=document.querySelector('.schedule-dialog>div>div').getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight})()"), true, 'Task form fits small window');
    await press('Escape', 27);
    await until(() => js("!document.querySelector('.schedule-dialog')"), 'Failed draft closes explicitly');
    for (let i = 0; i < 5; i++) await js("document.querySelector('[aria-label=\"Next month\"]').click()");
    await until(() => js("document.querySelectorAll('.sc-day[title*=\"Frequent task\"]').length===document.querySelectorAll('.sc-day').length"), 'Minute task covers each rendered day five months ahead');
    assert.equal(await js("Array.from(document.querySelectorAll('.sc-day')).every(e=>e.title.includes('Upcoming'))"), true);
    if (writeSchedules) {
      const fill = async (selector: string, value: string) => js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      const save = async () => {
        await js("document.querySelector('.schedule-dialog textarea').focus()");
        let reached = false;
        for (let i = 0; i < 40; i++) {
          await press('Tab', 9);
          assert.equal(await js("!!document.activeElement.closest('.schedule-dialog')"), true, 'Tab stays inside the schedule form');
          if (await js("document.activeElement.textContent==='Save'&&!document.activeElement.disabled")) { reached = true; break; }
        }
        assert(reached, 'Keyboard reaches enabled Save from the first field');
        assert.equal(await js("(()=>{const e=document.activeElement,r=e.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()"), true, 'Focused Save scrolls into view and is not covered');
        await press('Enter', 13);
        await until(() => js("!document.querySelector('.schedule-dialog')"), 'Persist schedule from actual keyboard submission');
      };
      await js("Array.from(document.querySelectorAll('.pith-schedule button')).find(e=>e.textContent==='New task').click()");
      await until(() => js("!!document.querySelector('.schedule-dialog[open]')"), 'New scheduled task');
      await fill('.schedule-dialog textarea', 'Original desktop input');
      await fill('.schedule-dialog input[aria-label="Title (optional)"]', 'Desktop saved task');
      await fill('.schedule-dialog input[type=datetime-local]', '2099-01-02T09:15');
      // Keep the future synthetic rule disabled. Hidden defaults remain intact.
      await js("document.querySelector('.schedule-dialog [role=switch]').click()");
      await save();
      await until(() => has('.pith-schedule', 'Desktop saved task'), 'Created task appears');
      const schedulePath = path.join(process.env.PITH_WIKI_HOME!, 'schedule/state.json');
      const originalTask = Object.values(JSON.parse(fs.readFileSync(schedulePath, 'utf8')).tasks).find((task: any) => task.title === 'Desktop saved task') as { id: string };
      assert(originalTask);
      await editTask('Desktop saved task');
      await fill('.schedule-dialog textarea', 'Edited preserved input');
      await fill('.schedule-dialog input[aria-label="Title (optional)"]', 'Desktop edited task');
      await fill('.schedule-dialog input[type=datetime-local]', '2099-02-03T10:20');
      await save();
      await until(() => has('.pith-schedule', 'Desktop edited task'), 'Edited task appears');
      for (const expected of ['true', 'false']) {
        await js(`(${taskCard('Desktop edited task')}).querySelector('[role=switch]').click()`);
        await until(() => js(`(${taskCard('Desktop edited task')}).querySelector('[role=switch]').getAttribute('aria-checked')===${JSON.stringify(expected)}`), 'Persist enable/pause');
      }
      await verifyEditedTask();
      const saved = JSON.parse(fs.readFileSync(schedulePath, 'utf8')).tasks;
      assert.equal(Object.keys(saved).length, 3, 'Editing must not create duplicate schedules');
      assert.equal(saved[originalTask.id].title, 'Desktop edited task');
      assert.equal(saved[originalTask.id].enabled, false);
    }
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(输出|Output)/.test(e.textContent)).click()");
    await until(() => has('.lb-items', 'chart.png'), 'Historical raster output is listed');
    await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('chart.png')).click()");
    await until(() => js("(()=>{const e=document.querySelector('.ar-output-image');return !!e?.complete&&e.naturalWidth>0})()"), 'Raster output decodes in actual renderer');
    assert.equal(await has('.ar-toolbar', '导出副本'), true);
    assert.equal(await js("document.querySelector('.ar-output-image').getBoundingClientRect().width<=document.querySelector('.ar-article').clientWidth"), true);
    await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('large.bin')).click()");
    await until(() => has('.ar-article h1', 'large.bin'), 'Large output metadata is open');
    assert.equal(await has('.ar-toolbar', '导出副本'), true, 'Large output keeps its export action');
    await js("Array.from(document.querySelectorAll('.ar-toolbar button')).find(e=>e.textContent.includes('导出副本')).click()");
    await until(() => has('dialog[open]', '文件超过预览大小限制'), 'Large export metadata is ready without reading the whole file into renderer');
    const nativeSave = dialog.showSaveDialog, exported = path.join(temp, 'exported-large.bin');
    // Replace only the OS chooser; renderer, preload, main, Engine and file IO remain real.
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: exported })) as typeof dialog.showSaveDialog;
    try {
      await js("Array.from(document.querySelectorAll('dialog[open] button')).find(e=>e.textContent.includes('选择位置并导出')).click()");
      await until(() => has('dialog[open]', '已导出到'), 'Large output exports through the real host');
      assert(fs.readFileSync(exported).equals(fs.readFileSync(path.join(temp, 'active/wiki/output/large.bin'))), 'All large output bytes are preserved');
    } finally { dialog.showSaveDialog = nativeSave; }
    await js("document.querySelector('button[aria-label=关闭导出]').click()");
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(技能与接入|Skills & connections)/.test(e.textContent)).click()");
    await until(() => js("document.querySelectorAll('.ig-toolbar .ig-tabs button').length===3"), 'Connections hub');
    await js("document.querySelectorAll('.ig-toolbar .ig-tabs button')[2].click()");
    const localUrl = 'http://127.0.0.1:17321/mcp';
    await until(() => has('.wiki-mcp', 'codex mcp add pith --url ' + localUrl), 'Desktop Wiki MCP ready');
    await js("document.querySelectorAll('.wiki-mcp .ig-tabs button')[1].click()");
    await until(() => has('.wiki-mcp', 'claude mcp add --transport http --scope user pith ' + localUrl), 'Claude Code example');
    await js("document.querySelectorAll('.wiki-mcp .ig-tabs button')[2].click()");
    await until(() => has('.wiki-mcp', 'mcpServers'), 'Cursor example');
    assert.deepEqual(JSON.parse(await js("document.querySelectorAll('.wiki-mcp code')[1].textContent")), { mcpServers: { pith: { url: localUrl } } });
    const skillPath = path.join(temp, 'SKILL.md');
    contents.session.once('will-download', (_event, item) => { item.setSavePath(skillPath); });
    await js("document.querySelector('.wiki-mcp .ig-inline button').click()");
    await until(async () => fs.existsSync(skillPath) && fs.readFileSync(skillPath, 'utf8').includes('wiki_read_source'), 'Packaged Pith Skill download');
    await js("document.querySelectorAll('.ig-toolbar .ig-tabs button')[0].click()");
    await until(() => js("!!document.querySelector('.ig-add-mcp')"), 'Back to connections');
    // Hold actual MCP responses to exercise cancellation and delayed test completion.
    // The service, transport, cleanup and request handling all remain real.
    const mcpNodeFlag = process.argv.indexOf('--node-executable');
    assert(mcpNodeFlag >= 0 && process.argv[mcpNodeFlag + 1]);
    const setupRequests = new Map<string, string>();
    const setupResponses = new Map<string, () => void>();
    let expectedSetupSuccess = true;
    let setupTestRequests = 0;
    const observeSetup = (event: Electron.IpcMainEvent, msg: BridgeMessage) => {
      if (event.sender === contents && msg.t === 'req' && ['mcp.test', 'mcp.cancelTest'].includes(msg.req.kind)) {
        if (msg.req.kind === 'mcp.test') setupTestRequests++;
        setupRequests.set(responseKey(msg), msg.req.kind);
      }
    };
    ipcMain.on('bridge', observeSetup);
    const sendSetupResponse = (channel: string, ...args: unknown[]) => {
      const msg = args[0] as BridgeMessage;
      const kind = channel === 'bridge' && msg?.t === 'res' ? setupRequests.get(responseKey(msg)) : undefined;
      if (kind && msg.t === 'res') {
        setupRequests.delete(responseKey(msg));
        assert.equal(msg.ok, kind === 'mcp.test' ? expectedSetupSuccess : true, `Real ${kind} result before delayed delivery`);
        setupResponses.set(kind, () => originalSend.call(contents, channel, ...args)); return;
      }
      originalSend.call(contents, channel, ...args);
    };
    contents.send = sendSetupResponse;
    const setupButton = (text: string) => js(`Array.from(document.querySelectorAll('dialog[open] button')).find(e=>e.textContent===${JSON.stringify(text)}).click()`);
    const setupDraft = async (mode: string, extra: Record<string, unknown> = {}) => {
      const json = JSON.stringify({ mcpServers: { 'Setup fixture': { command: process.argv[mcpNodeFlag + 1],
        args: [path.join(root, 'tests/fixtures/mcp-large-stdio.mjs'), mode, path.join(temp, 'mcp-setup.pid')],
        env: { HOME: path.join(temp, 'isolated-home') }, ...extra } } });
      await js(`(()=>{const e=document.querySelector('.ig-field textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(json)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await setupButton('Check configuration');
      await until(() => js("document.querySelectorAll('.ig-batch-list button').length===1"), 'Imported service checked');
      await js("document.querySelector('.ig-checkbox input')?.click()");
      return json;
    };
    try {
      await until(() => js("!!Array.from(document.querySelectorAll('.ig-add-mcp')).find(e=>e.textContent==='Add MCP'&&!e.disabled)"), 'MCP list is ready');
      await js("document.querySelector('.ig-add-mcp').focus()"); await press('Enter', 13);
      await until(() => js("!!document.querySelector('.ig-dialog[open]')"), 'MCP setup opens');
      expectedSetupSuccess = false;
      const invalidDraft = await setupDraft('fragmented', { 'private-field-name': 'private-field-value' });
      await until(() => has('dialog[open] [role=alert]', 'Unsupported fields.'), 'JSON error offers a specific correction');
      await until(() => js("!document.querySelector('.ig-fieldset').disabled"), 'Invalid draft is editable');
      assert.equal(await js("document.querySelector('.ig-field textarea').value"), invalidDraft, 'Invalid JSON draft is retained for correction');
      assert.equal(await has('dialog[open] [role=alert]', 'private-field'), false, 'Feedback cannot echo private field names or values');
      assert.equal(fs.existsSync(path.join(temp, 'mcp-setup.pid')), false, 'Invalid import cannot start its local program');
      expectedSetupSuccess = true;
      await setupDraft('fragmented');
      await setupButton('Test connection');
      await until(async () => setupResponses.has('mcp.test'), 'Real MCP test response is held');
      await setupButton('Cancel');
      await until(async () => setupResponses.has('mcp.cancelTest'), 'Real MCP cancellation response is held');
      setupResponses.get('mcp.test')!(); setupResponses.delete('mcp.test');
      await renderFrames();
      assert.equal(await js("document.querySelector('.ig-fieldset').disabled"), true, 'Late test completion cannot unlock setup before cancellation acknowledgement');
      assert.equal(await js("document.querySelector('.ig-form-footer .primary').disabled"), true, 'Cancelled test cannot advance to capabilities');
      setupResponses.get('mcp.cancelTest')!(); setupResponses.delete('mcp.cancelTest');
      await until(() => has('dialog[open] [role=alert]', 'Operation cancelled.'), 'Cancellation finishes');
      assert.equal(await js("document.querySelector('.ig-fieldset').disabled"), false);
    } finally {
      contents.send = originalSend; ipcMain.removeListener('bridge', observeSetup);
      for (const deliver of setupResponses.values()) deliver();
    }
    // A failed, cancelled test may arrive after its replacement has succeeded.
    // It must not clear the replacement preview or cancel its live connection.
    await setupDraft('malformed');
    expectedSetupSuccess = false;
    ipcMain.on('bridge', observeSetup); contents.send = sendSetupResponse;
    try {
      await setupButton('Test connection');
      await until(async () => setupResponses.has('mcp.test'), 'Malformed MCP test failure is held');
      await setupButton('Cancel');
      await until(async () => setupResponses.has('mcp.cancelTest'), 'Failed test cancellation acknowledgement is held');
      setupResponses.get('mcp.cancelTest')!(); setupResponses.delete('mcp.cancelTest');
      await until(() => has('dialog[open] [role=alert]', 'Operation cancelled.'), 'Cancellation can finish before the old failure');
      contents.send = originalSend; ipcMain.removeListener('bridge', observeSetup);
      await setupDraft('fragmented');
      await setupButton('Test connection');
      await until(() => has('.ig-tools h3', '1 tools'), 'Replacement test succeeds');
      setupResponses.get('mcp.test')!(); setupResponses.delete('mcp.test');
      await renderFrames();
      assert.equal(await has('.ig-tools h3', '1 tools'), true, 'Old failure preserves the replacement result');
      assert.equal(await js("!!document.querySelector('dialog[open] [role=alert]')"), false, 'Old failure cannot replace current feedback');
    } finally {
      contents.send = originalSend; ipcMain.removeListener('bridge', observeSetup);
      for (const deliver of setupResponses.values()) deliver();
    }
    await until(() => js("document.querySelectorAll('.ig-permissions input').length===1"), 'Real MCP capability preview');
    assert.equal(await js("document.querySelector('.ig-permissions input').checked"), false, 'No capability is silently authorized');
    const beforeClosedRetest = setupTestRequests;
    ipcMain.on('bridge', observeSetup); contents.send = sendSetupResponse;
    try {
      await setupButton('Test connection');
      await until(async () => setupResponses.has('mcp.cancelTest'), 'Retest first cleans up its previous connection');
      await setupButton('Cancel'); await renderFrames();
      assert.equal(await js("document.querySelector('.ig-fieldset').disabled"), true, 'Cancelling a retest still waits for the existing cleanup');
      await press('Escape', 27);
      await until(() => js("!document.querySelector('.ig-dialog[open]')"), 'Unsaved MCP setup closes while cleanup is pending');
      setupResponses.get('mcp.cancelTest')!(); setupResponses.delete('mcp.cancelTest');
      await renderFrames();
      assert.equal(setupTestRequests, beforeClosedRetest, 'Closed setup cannot launch another MCP test after cleanup');
    } finally {
      contents.send = originalSend; ipcMain.removeListener('bridge', observeSetup);
      for (const deliver of setupResponses.values()) deliver();
    }
    assert.equal(await js("document.activeElement===document.querySelector('.ig-add-mcp')"), true, 'Setup returns focus to its opener');
    const setupPid = Number(fs.readFileSync(path.join(temp, 'mcp-setup.pid'), 'utf8'));
    await until(async () => { try { process.kill(setupPid, 0); return false; } catch { return true; } }, 'Closing unsaved MCP setup stops its service');
    await js("document.querySelectorAll('.ig-tabs button')[1].click()");
    await until(() => has('.ig-content', 'local-review'), 'Installed custom skill is visible');
    assert.equal(await has('.ig-content', 'Review the local notes'), true);
    const keyInput = 'input[aria-label=PITH_FIXTURE_SKILL_KEY]';
    await until(() => js(`!!document.querySelector('${keyInput}')&&!document.querySelector('${keyInput}').disabled`), 'Custom skill credential control');
    assert.equal(await js(`document.querySelector('${keyInput}').type`), 'password');
    assert.equal(await js(`document.querySelector('${keyInput}').value`), '');
    const skillConfigPath = path.join(temp, 'active/config.json'), skillConfig = fs.readFileSync(skillConfigPath);
    try {
      // A real failed config write, not a mocked bridge response. Only this synthetic profile is touched.
      fs.writeFileSync(skillConfigPath, '{invalid fixture configuration');
      await js(`(()=>{const e=document.querySelector('${keyInput}');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'synthetic-key-draft');e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await js("Array.from(document.querySelectorAll('.ig-content button')).find(e=>e.textContent==='Save').click()");
      await until(() => has('.ig-content [role=alert]', 'The key was not saved'), 'Credential write failure is visible');
      assert.equal(await js(`document.querySelector('${keyInput}').value==='synthetic-key-draft'`), true, 'Failed save retains the input');
      assert.equal(await has('.ig-content', 'synthetic-key-draft'), false, 'The key is not echoed in feedback');
    } finally { fs.writeFileSync(skillConfigPath, skillConfig); }
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^(输出|Output)/.test(e.textContent)).click()");
    await until(() => has('.lb-items', 'chart.png'), 'Return from skill management');
    await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('broken.png')).click()");
    await until(() => has('.ar-article [role=alert]', '图片无法解码'), 'Corrupt image has readable fallback');
    await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('page.html')).click()");
    await until(() => has('.ar-original', '<script>window.__outputExecuted=true</script>'), 'HTML output remains inert text');
    assert.equal(await js("window.__outputExecuted"), undefined);
    assert.equal(await js("document.querySelectorAll('.ar-article script').length"), 0);
    await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('report.pdf')).click()");
    const pdfReady = (page: number) => js(`!!document.querySelector('.ar-output-pdf-page[aria-busy=false] canvas[aria-label="PDF 第 ${page} 页"]')`);
    const inkPixels = () => js(`(()=>{const c=document.querySelector('.ar-output-pdf-page canvas');
      const p=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;
      for(let i=0;i<p.length;i+=4)if(p[i+3]>0&&(p[i]<240||p[i+1]<240||p[i+2]<240))n++;return n})()`);
    const pdfNext = () => js("Array.from(document.querySelectorAll('section[aria-label=\"PDF 预览\"] button')).find(e=>/^(下一页|Next)$/.test(e.textContent)).click()");
    await until(() => pdfReady(1), 'PDF first page renders through the bundled worker');
    assert((await inkPixels()) > 30, 'PDF text is visible');
    assert.equal(await has('section[aria-label="PDF 预览"]', '第 1 / 3 页'), true);
    const pdfSurface = () => js(`(()=>{const c=document.querySelector('.ar-output-pdf-page canvas'),r=c.getBoundingClientRect();
      return {width:c.width,height:c.height,displayWidth:r.width,displayHeight:r.height,density:devicePixelRatio,
        available:document.querySelector('.ar-article').clientWidth}})()`);
    const fitSurface = await pdfSurface();
    assert(fitSurface.displayWidth <= fitSurface.available, 'Fit uses CSS width, not backing pixels');
    assert(Math.abs(fitSurface.width - fitSurface.displayWidth * fitSurface.density) < 2,
      'Small PDF page uses the display density without enlarging its layout');
    const fitWidth = fitSurface.displayWidth;
    await js("(()=>{const e=document.querySelector('section[aria-label=\"PDF 预览\"] select');e.value='2';e.dispatchEvent(new Event('change',{bubbles:true}))})()");
    await until(() => js(`document.querySelector('.ar-output-pdf-page[aria-busy=false] canvas')?.getBoundingClientRect().width > ${fitWidth}`), 'PDF zoom redraws the canvas');
    const zoomSurface = await pdfSurface();
    assert(Math.abs(zoomSurface.displayWidth / fitWidth - 2) < .01, '200% zoom doubles the displayed page');
    assert(zoomSurface.width * zoomSurface.height <= 4_000_000 && Math.max(zoomSurface.width, zoomSurface.height) <= 4096,
      'Retina zoom stays within the existing backing surface budget');
    // Exercise resolution changes without changing the CSS viewport; stress the surface ceiling.
    await contents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 980, height: 600, deviceScaleFactor: 8, mobile: false });
    await until(async () => {
      if (!await pdfReady(1)) return false;
      const surface = await pdfSurface();
      return surface.density === 8 && surface.width > zoomSurface.width;
    }, 'Display density change redraws PDF without a CSS resize');
    const denseSurface = await pdfSurface();
    assert(Math.abs(denseSurface.displayWidth - zoomSurface.displayWidth) < 1, 'Density change preserves displayed size');
    assert(denseSurface.width * denseSurface.height <= 4_000_000 && Math.max(denseSurface.width, denseSurface.height) <= 4096,
      'High-density display cannot exceed the surface ceiling');
    assert(denseSurface.width * denseSurface.height > 3_990_000 || Math.max(denseSurface.width, denseSurface.height) >= 4095,
      'Stress sample actually reaches a surface limit');
    await contents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    await until(async () => await pdfReady(1) && (await pdfSurface()).width === zoomSurface.width, 'Returning to native density redraws PDF');
    await pdfNext(); await until(() => pdfReady(2), 'Blank physical PDF page is retained');
    assert.equal(await inkPixels(), 0);
    await pdfNext(); await until(() => pdfReady(3), 'PDF third page renders');
    assert((await inkPixels()) > 30);
    assert.equal(await js("Array.from(document.querySelectorAll('section[aria-label=\"PDF 预览\"] button')).find(e=>/^(下一页|Next)$/.test(e.textContent)).disabled"), true);
    await js("Array.from(document.querySelectorAll('.lb-items button')).find(e=>e.textContent.includes('broken.pdf')).click()");
    await until(() => has('.ar-article [role=alert]', 'PDF 无法预览'), 'Corrupt PDF has an export fallback');
    assert.equal(await has('.ar-toolbar', '导出副本'), true);
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^work\\d*$/.test(e.textContent)).click()");
    await openSourceFolder();
    // Invoke the actual preload/native IPC entry, with no injected host routing.
    const opened = await js(`window.pith.openRecovery(${JSON.stringify(copy)})`);
    assert.equal(opened.ok, true);
    const recovery = BrowserWindow.getAllWindows().find(item => item !== window)!;
    assert(recovery);
    const recoveryJs = (code: string) => recovery.webContents.executeJavaScript(code);
    await until(() => recoveryJs("!!document.querySelector('aside')?.textContent.includes('Legacy note')"), 'Recovery data');
    nativeTheme.themeSource = 'light';
    await until(() => recoveryJs("document.documentElement.dataset.theme==='light'"), 'Recovery uses native light appearance');
    nativeTheme.themeSource = 'dark';
    await until(() => recoveryJs("document.documentElement.dataset.theme==='dark'"), 'Recovery uses native dark appearance');
    nativeTheme.themeSource = 'system';
    assert.equal(await recoveryJs("document.querySelectorAll('nav button[aria-pressed=true]').length"), 1);
    assert.equal(await has('.lb-items', 'Main library'), true);
    assert.equal(await recoveryJs("document.body.textContent.includes('Main library')"), false);
    assert.equal((await recoveryJs("window.pith.openSource('https://example.invalid')")).ok, false);
    const request = (kind: string) => js(`new Promise(resolve=>{window.pith.onMessage(m=>{if(m.t==='res'&&m.clientId==='desktop-probe')resolve(m)});window.pith.post({t:'req',id:991,clientId:'desktop-probe',req:{kind:${JSON.stringify(kind)}}})})`);
    const boot = await request('app.bootstrap');
    assert.equal(boot.data.ready, false); assert.equal(boot.data.needsOnboarding, true);
    assert.equal(boot.data.recoveryCopy, undefined);
    assert.deepEqual((await request('session.list')).data, [], 'Browsing must not create a conversation');
    await recoveryJs("document.querySelector('header button').click()");
    await until(async () => BrowserWindow.getAllWindows().length === 1 && !app.getAppMetrics().some(item => item.name === 'pith-recovery'), 'Independent recovery close');
    assert.equal((await request('app.bootstrap')).ok, true, 'Main Engine remains live');
    assert(updateHandler);
    await checkProviderDiagnostics({ js, press, until });
    await checkUpdates({ contents, original: updateHandler, js, press, until });
    const mcpRequest = (req: unknown) => {
      const clientId = randomUUID();
      return js(`new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('MCP host response timed out')),15000);
        window.pith.onMessage(m=>{if(m.t==='res'&&m.clientId===${JSON.stringify(clientId)}){clearTimeout(timer);resolve(m)}});
        window.pith.post({t:'req',id:993,clientId:${JSON.stringify(clientId)},req:${JSON.stringify(req)}})})`);
    };
    const connections = await mcpRequest({ kind: 'mcp.list' }); assert.equal(connections.ok, true);
    const nodeFlag = process.argv.indexOf('--node-executable'); assert(nodeFlag >= 0);
    const tested = await mcpRequest({ kind: 'mcp.test', operationId: randomUUID(), trusted: true,
      expectedRevision: connections.data.revision, draft: { name: 'Local shutdown fixture', transport: 'stdio',
        command: process.argv[nodeFlag + 1], args: [path.join(root, 'tests/fixtures/mcp-process-tree.mjs'), 'normal',
          path.join(temp, 'mcp-parent.pid'), path.join(temp, 'mcp-helper.pid')], env: { HOME: path.join(temp, 'isolated-home') } } });
    assert.equal(tested.ok, true, tested.error);
    const mcpPids = ['mcp-parent.pid', 'mcp-helper.pid'].map(name => Number(fs.readFileSync(path.join(temp, name), 'utf8')));
    const live = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    assert(mcpPids.every(live), 'MCP server and helper are actually running before quit');
    app.on('will-quit', () => assert(mcpPids.every(pid => !live(pid)), 'App shutdown must reap MCP server and helper before exit'));
    finish('exclusive profile ownership, keyless reading/search, keyboard dialogs and focus, API diagnostics, update controls, remembered setup choice, real dual-window routing and MCP process-group shutdown passed.');
  } catch (error) { console.error(error); app.exit(1); }
}
void main();
