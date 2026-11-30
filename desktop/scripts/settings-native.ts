import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ipcMain, type WebContents } from 'electron';
import type { BridgeMessage } from '../src/shared/protocol.js';

/** Save through the production UI and Engine, then inspect in a second app process. */
export async function checkSettings(probe: { root: string; verify: boolean; contents: WebContents; js: (code: string) => Promise<any>;
  press: (key: string, code: number) => Promise<void>; until: (check: () => Promise<boolean>, name: string) => Promise<void> }) {
  const { verify, js, press, until } = probe;
  const config = path.join(process.env.PITH_WIKI_HOME!, 'config.json');
  const saved = () => JSON.parse(fs.readFileSync(config, 'utf8'));
  if (!verify) {
    await until(() => js("!!document.querySelector('#onboarding-title')"), 'Optional model setup'); await press('Escape', 27);
  }
  await until(() => js("!!document.querySelector('aside')?.textContent.includes('work')"), 'Library loaded');
  await until(() => js(`!!document.querySelector('.sidebar-settings')?.textContent.includes(${JSON.stringify(verify ? 'native-b' : 'Local library')})`), 'Sidebar reflects persisted model configuration');
  if (!verify) {
    // Inject one failed delivery after the real Engine read; successful retries
    // still cross the production renderer, preload, main and Engine.
    const { contents } = probe;
    const send = contents.send;
    let pending: string | undefined;
    let injected = false;
    const key = (msg: { id: number; clientId?: string }) => `${msg.clientId}:${msg.id}`;
    const observe = (event: Electron.IpcMainEvent, msg: BridgeMessage) => {
      if (!injected && event.sender === contents && msg.t === 'req' && msg.req.kind === 'settings.get') pending = key(msg);
    };
    ipcMain.on('bridge', observe);
    contents.send = (channel, ...args) => {
      const msg = args[0] as BridgeMessage;
      if (!injected && channel === 'bridge' && msg?.t === 'res' && key(msg) === pending) {
        injected = true;
        send.call(contents, channel, { ...msg, ok: false, error: 'Synthetic settings read failure' }); return;
      }
      send.call(contents, channel, ...args);
    };
    try {
      await js("Array.from(document.querySelectorAll('aside button')).at(-1).click()");
      await until(() => js("!!document.querySelector('.settings-load-error')"), 'Settings read failure with retry');
      assert(injected);
      await js("document.querySelector('.settings-load-error button').focus()"); await press('Enter', 13);
      await until(() => js("!!document.querySelector('select[aria-label=\"Chat provider\"]')"), 'Settings retry succeeds');
      assert.equal(await js("!!document.querySelector('.settings-load-error')"), false);
    } finally { contents.send = send; ipcMain.removeListener('bridge', observe); }
  } else await js("Array.from(document.querySelectorAll('aside button')).at(-1).click()");
  const select = (label: string) => `document.querySelector('select[aria-label="${label}"]')`;
  const value = (label: string) => js(`(${select(label)})?.value`);
  const choose = (label: string, value: string) => js(`(()=>{const e=${select(label)};e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  const button = async (label: string) => {
    await until(() => js(`Array.from(document.querySelectorAll('button')).some(e=>e.textContent===${JSON.stringify(label)}&&!e.disabled)`), label);
    await js(`Array.from(document.querySelectorAll('button')).find(e=>e.textContent===${JSON.stringify(label)}&&!e.disabled).focus()`); await press('Enter', 13);
  };
  const category = async (id: string) => {
    await js(`document.querySelector('.settings-categories [data-section="${id}"]').focus()`); await press('Enter', 13);
    await until(() => js(`document.querySelector('.settings-categories [data-section="${id}"]').getAttribute('aria-current')==='page'`), `Settings category ${id}`);
    assert.equal(await js("document.querySelectorAll('.settings-panel:not([hidden])').length"), 1);
  };
  await until(() => js(`!!(${select('Chat provider')})`), 'Model settings');
  if (verify) {
    assert.equal(await js("document.querySelector('.sidebar-settings').textContent.includes('本地昵称 · Review')"), true);
    assert.equal(await js("document.querySelector('.local-avatar').textContent"), '📚');
    assert.equal(await js("document.documentElement.dataset.accent"), 'neutral');
    assert.equal(await js("document.documentElement.dataset.theme"), 'light');
    assert.equal(await js("document.querySelector('.local-profile-display').textContent"), '本地昵称 · Review');
    assert.equal(await js("document.querySelector('.evaluation-report').textContent.includes('No report loaded')"), true);
    assert.equal(await value('Chat provider'), 'native-b'); assert.equal(await value('Hydration provider'), 'native-a');
    assert.equal(await js("document.querySelectorAll('.provider-diagnostics').length"), 2);
    assert.equal(await js("Array.from(document.querySelectorAll('input[type=password]')).every(e=>e.value==='')"), true);
    assert.equal(await js("document.querySelector('[role=switch][aria-label=\"Task completion alerts\"]').getAttribute('aria-checked')"), 'true');
    assert.equal(await js("document.querySelector('[role=switch][aria-label=\"Notification sound\"]').getAttribute('aria-checked')"), 'true');
    return;
  }
  const beforePreferences = fs.readFileSync(config);
  const fillName = (name: string) => js(`(()=>{const e=document.querySelector('input[aria-label="Display name"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(name)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await button('Edit name');
  await until(() => js("document.activeElement?.getAttribute('aria-label')==='Display name'"), 'Name editor receives keyboard focus');
  await fillName('discarded'); await press('Escape', 27);
  await until(() => js("document.activeElement?.textContent==='Edit name'"), 'Cancel restores edit button focus');
  assert.equal(await js("document.querySelector('.sidebar-settings').textContent.includes('discarded')"), false);
  await button('Edit name'); await fillName('   ');
  assert.equal(await js("Array.from(document.querySelectorAll('button')).find(e=>e.textContent==='Save name').disabled"), true);
  await fillName('本地昵称 · Review');
  await js("window.__originalPreferenceWrite=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k==='pith-local-profile')throw new Error('Synthetic storage failure');return window.__originalPreferenceWrite.call(this,k,v)};undefined");
  try {
    await button('Save name');
    await until(() => js("!!document.querySelector('.local-profile-settings [role=alert]')"), 'Preference failure visible');
    assert.equal(await js("document.querySelector('.sidebar-settings').textContent.includes('本地昵称 · Review')"), false);
    assert.equal(await js(`document.querySelector('input[aria-label="Display name"]').value`), '本地昵称 · Review');
  } finally { await js("Storage.prototype.setItem=window.__originalPreferenceWrite;delete window.__originalPreferenceWrite"); }
  await js(`document.querySelector('input[aria-label="Display name"]').focus()`); await press('Enter', 13);
  await until(() => js("document.querySelector('.sidebar-settings').textContent.includes('本地昵称 · Review')"), 'Name saved after retry');
  await js(`document.querySelector('[aria-label="Change avatar"]').focus()`); await press('Enter', 13);
  await js(`document.querySelector('[aria-label="Choose avatar 📚"]').focus()`); await press('Enter', 13);
  assert.equal(await js("document.querySelector('.local-avatar').textContent"), '📚');
  await category('appearance');
  await button('Neutral'); await button('Dark');
  await until(() => js("document.documentElement.dataset.accent==='neutral'&&document.documentElement.dataset.theme==='dark'"), 'Dark neutral colors');
  assert.equal(await js("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()"), '#fafafa');
  assert.equal(await js("getComputedStyle(document.documentElement).getPropertyValue('--text-on-accent').trim()"), '#171717');
  await button('Light');
  await until(() => js("document.documentElement.dataset.theme==='light'"), 'Light neutral colors');
  assert.equal(await js("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()"), '#171717');
  assert.equal(await js("getComputedStyle(document.documentElement).getPropertyValue('--text-on-accent').trim()"), '#fafafa');
  await button('pith red');
  await until(() => js("document.documentElement.dataset.accent==='pith'"), 'Brand color restored');
  assert.equal(await js("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()"), '#e11d2a');
  await button('Neutral');
  assert(fs.readFileSync(config).equals(beforePreferences), 'Display preferences do not rebuild or change Engine configuration');

  await js(`document.querySelector('[aria-label="Close settings"]').focus()`); await press('Enter', 13);
  await until(() => js("!document.querySelector('.settings-shell')"), 'Settings closes to previous page');
  await until(() => js("document.activeElement===document.querySelector('.sidebar-settings')"), 'Settings close restores opener focus');
  await js("document.querySelector('.sidebar-settings').click()");
  await until(() => js("!!document.querySelector('.settings-categories')"), 'Reopen settings');
  await category('general');
  // Chromium opens the actual local JSON through the production File API.
  const reportTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-report-ui-'));
  const beforeReport = fs.readFileSync(config);
  try {
    await js("document.querySelector('.evaluation-report').parentElement.open=true");
    const upload = async (file: string) => {
      const target = await probe.contents.debugger.sendCommand('Runtime.evaluate', { expression: "document.querySelector('.evaluation-report input[type=file]')" });
      await probe.contents.debugger.sendCommand('DOM.setFileInputFiles', { objectId: target.result.objectId, files: [file] });
    };
    await upload(path.join(probe.root, 'evals/baselines/contracts-v1-macos-arm64.json'));
    await until(() => js("document.querySelector('.evaluation-report').textContent.includes('80 / 80 checks passed')"), 'Actual contract report read');
    assert.equal(await js("document.querySelector('.evaluation-report').textContent.includes('no model evaluation')"), true);
    await upload(path.join(probe.root, 'evals/baselines/model-qa-v1-offline-macos-arm64.json'));
    await until(() => js("document.querySelector('.evaluation-report').textContent.includes('Offline retrieval')"), 'Actual offline report read');
    assert.equal(await js("document.querySelector('.evaluation-report').textContent.includes('0 / 75 checks passed')"), true);
    const invalid = path.join(reportTemp, 'invalid.json'); fs.writeFileSync(invalid, '{"status":"passed"}');
    await upload(invalid);
    await until(() => js("!!document.querySelector('.evaluation-report [role=alert]')"), 'Malformed report rejected');
    assert.equal(await js("document.querySelector('.evaluation-report').textContent.includes('0 / 75')"), false);
    const oversized = path.join(reportTemp, 'oversized.json'); fs.writeFileSync(oversized, ' '.repeat(4 * 1024 * 1024 + 1));
    await upload(oversized);
    await until(() => js("!!document.querySelector('.evaluation-report [role=alert]') && !document.querySelector('.evaluation-report button').disabled"), 'Oversized report rejected');
    await upload(path.join(probe.root, 'evals/baselines/contracts-v1-macos-arm64.json'));
    await until(() => js("document.querySelector('.evaluation-report').textContent.includes('80 / 80 checks passed')"), 'Report read recovers after error');
    assert.equal(await js("!!document.querySelector('.evaluation-report [role=alert]')"), false);
    assert(fs.readFileSync(config).equals(beforeReport), 'Report selection must not change configuration');
    await js("document.querySelector('.evaluation-report').parentElement.open=false");
  } finally { fs.rmSync(reportTemp, { recursive: true, force: true }); }
  const add = async (name: string) => {
    await button('Add provider');
    const card = "Array.from(document.querySelectorAll('.provider-diagnostics')).at(-1).parentElement";
    const fill = (selector: string, text: string) => js(`(()=>{const e=${selector};Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(text)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await fill(`(${card}).querySelector('input')`, name);
    const field = (label: string) => `Array.from((${card}).querySelectorAll('label')).find(e=>e.querySelector('.pith-eyebrow')?.textContent===${JSON.stringify(label)}).querySelector('input')`;
    await fill(field('Base URL'), saved().baseURL); await fill(field('Model'), `${name}-model`);
    await fill(field('API key'), `fixture-${name}-key`);
  };
  const unchanged = fs.readFileSync(config);
  await category('models');
  await add('native-a');
  assert.equal(await js(`(${select('Chat provider')}).disabled`), false, 'A new provider can be chosen before its first save');
  await choose('Chat provider', 'native-a');
  await category('appearance'); await category('models');
  assert.equal(await value('Chat provider'), 'native-a', 'Category navigation preserves unsaved model choice');
  assert(fs.readFileSync(config).equals(unchanged), 'Draft choice is not an immediate model switch');
  await button('Save');
  await until(async () => saved().activeProvider === 'native-a', 'First API saved');
  await until(() => js("Array.from(document.querySelectorAll('button')).some(e=>e.textContent==='Saved')"), 'First save completed');
  await until(() => js("document.querySelector('.sidebar-settings')?.textContent.includes('native-a-model')"), 'First model bootstrap completed');
  // Delay a real bootstrap reply across a real settings-triggered service
  // rebuild. New reads must not join the previous generation's startup.
  const { contents } = probe;
  const send = contents.send;
  let heldBoot: (() => void) | undefined;
  let pendingBoot: string | undefined;
  let bootRequests = 0;
  const key = (msg: { id: number; clientId?: string }) => `${msg.clientId}:${msg.id}`;
  const observe = (event: Electron.IpcMainEvent, msg: BridgeMessage) => {
    if (event.sender === contents && msg.t === 'req' && msg.req.kind === 'app.bootstrap') {
      bootRequests++;
      if (bootRequests === 1) pendingBoot = key(msg);
    }
  };
  ipcMain.on('bridge', observe);
  contents.send = (channel, ...args) => {
    const msg = args[0] as BridgeMessage;
    if (!heldBoot && channel === 'bridge' && msg?.t === 'res' && key(msg) === pendingBoot) {
      assert(msg.ok, 'Delayed startup reply comes from a successful real Engine read');
      heldBoot = () => send.call(contents, channel, ...args); return;
    }
    send.call(contents, channel, ...args);
  };
  try {
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent.trim()==='Chat').click()");
    await until(async () => !!heldBoot, 'Previous model startup reply held');
    await js("Array.from(document.querySelectorAll('aside button')).at(-1).click()");
    await until(async () => await value('Chat provider') === 'native-a', 'Settings reopened while old startup waits');
    await category('models');
    await add('native-b'); await choose('Chat provider', 'native-b'); await choose('Hydration provider', 'native-a');
    await category('general');
    assert.equal(await js("document.querySelector('[role=switch][aria-label=\"Notification sound\"]').disabled"), true);
    await js("document.querySelector('[role=switch][aria-label=\"Task completion alerts\"]').click()");
    await js("document.querySelector('[role=switch][aria-label=\"Notification sound\"]').click()");
    assert.equal(saved().activeProvider, 'native-a');
    await button('Save');
    await until(() => js("Array.from(document.querySelectorAll('button')).some(e=>e.textContent==='Saved')"), 'Two providers saved');
    assert.equal(saved().activeProvider, 'native-b'); assert.equal(saved().hydrationProvider, 'native-a');
    await until(() => js("document.querySelector('.sidebar-settings')?.textContent.includes('native-b-model')"), 'Sidebar refreshes to saved chat model');
    assert(bootRequests >= 2, 'Rebuild starts a fresh bootstrap before the old reply arrives');
    await js(`window.__oldBootDelivered=false;window.pith.onMessage(m=>{if(m.t==='res'&&m.clientId+':'+m.id===${JSON.stringify(pendingBoot)})window.__oldBootDelivered=true})`);
    heldBoot!();
    await until(() => js('window.__oldBootDelivered === true'), 'Old bootstrap reply delivered');
    assert.equal(await js("document.querySelector('.sidebar-settings').textContent.includes('native-b-model')"), true, 'Old response cannot restore the previous model');
    assert.equal(await js("document.querySelector('.sidebar-settings').textContent.includes('Local library')"), false);
    assert.deepEqual(saved().notifications, { enabled: true, sound: true });
    const final = fs.readFileSync(config);
    await category('models');
    await choose('Chat provider', 'native-a');
    assert(fs.readFileSync(config).equals(final), 'Only selection is an unsaved edit');
    await button('Reload and discard edits');
    await until(async () => await value('Chat provider') === 'native-b', 'Discard restores persisted default');
    assert(fs.readFileSync(config).equals(final));
  } finally { contents.send = send; ipcMain.removeListener('bridge', observe); }
}
