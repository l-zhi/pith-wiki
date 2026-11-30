/** Lifecycle checks against a real, offline fixture CLI; never an installed account. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, type WebContents } from 'electron';
import type { BridgeMessage } from '../src/shared/protocol.js';

export async function checkLarkCancellation(probe: {
  temp: string; contents: WebContents; js: (code: string) => Promise<any>;
  press: (key: string, code: number) => Promise<void>;
  until: (check: () => Promise<boolean>, name: string) => Promise<void>;
}) {
  const { temp, contents, js, press, until } = probe;
  const config = path.join(temp, 'active/config.json'), before = fs.readFileSync(config);
  const send = contents.send;
  let holdKind = '', profileRequests = 0;
  const held = new Map<string, () => void>();
  const requests = new Map<string, string>();
  const key = (msg: { id: number; clientId?: string }) => `${msg.clientId}:${msg.id}`;
  const observe = (event: Electron.IpcMainEvent, msg: BridgeMessage) => {
    if (event.sender !== contents || msg.t !== 'req') return;
    if (msg.req.kind === 'lark.profiles') profileRequests++;
    if (msg.req.kind === holdKind) { requests.set(key(msg), msg.req.kind); holdKind = ''; }
  };
  const button = (text: string) => js(`Array.from(document.querySelectorAll('dialog[open] button')).find(e=>e.textContent===${JSON.stringify(text)}).click()`);
  const open = async () => {
    await js("Array.from(document.querySelectorAll('.ig-service')).find(e=>e.querySelector('strong')?.textContent==='Feishu').querySelector('button').click()");
    await until(() => js("!!document.querySelector('.ig-dialog[open]')"), 'Feishu configuration opens');
  };
  const frames = () => js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  ipcMain.on('bridge', observe);
  contents.send = (channel, ...args) => {
    const msg = args[0] as BridgeMessage;
    const kind = channel === 'bridge' && msg?.t === 'res' ? requests.get(key(msg)) : undefined;
    if (kind && msg.t === 'res') {
      requests.delete(key(msg)); assert.equal(msg.ok, true, `Real ${kind} response`);
      held.set(kind, () => send.call(contents, channel, ...args)); return;
    }
    send.call(contents, channel, ...args);
  };
  try {
    await open();
    await until(() => js("!!document.querySelector('.lk-advanced-toggle')&&!document.querySelector('.lk-account button').disabled"), 'Account ready');
    assert.equal(await js("!!document.querySelector('.ig-fieldset')"), false, 'Configuration is collapsed by default');
    assert.equal(await js("!!document.querySelector('.lk-documents')"), false, 'Import is not in connection settings');
    await js("document.querySelector('.lk-advanced-toggle').click()");
    await until(() => js("!!document.querySelector('.ig-fieldset')&&!document.querySelector('.ig-fieldset').disabled"), 'Offline CLI profile list');
    assert.equal(await js("document.querySelector('.ig-fieldset select').value"), 'pith-fixture');
    await button('Connect Feishu');
    await until(() => js("!!document.querySelector('.ig-qr')"), 'User authorization from fixture CLI');
    holdKind = 'lark.cancel';
    await button('Stop'); await until(async () => held.has('lark.cancel'), 'Cancellation response is held');
    await button('Stop'); await frames();
    assert.equal(await js("document.querySelector('.ig-fieldset').disabled"), true, 'Repeated Stop must await the first cancellation');
    held.get('lark.cancel')!(); held.delete('lark.cancel'); holdKind = '';
    await until(() => js("!document.querySelector('.ig-fieldset').disabled&&!document.querySelector('.ig-qr')"), 'Cancellation completes');
    await button('Verify existing authorization');
    await until(() => js("document.querySelector('dialog[open]').textContent.includes('Verified Fixture')"), 'Retry uses actual CLI authorization');
    await press('Escape', 27); await until(() => js("!document.querySelector('dialog[open]')"), 'Unsaved verified connection closes');

    // Only the modal's status request is delayed: the hub has finished refreshing.
    await until(() => js("!Array.from(document.querySelectorAll('.ig-section-title button')).some(e=>e.disabled)"), 'Hub refresh completes');
    holdKind = 'lark.status'; const profilesBefore = profileRequests;
    await open(); await until(async () => held.has('lark.status'), 'Modal status response is held');
    await press('Escape', 27); await until(() => js("!document.querySelector('dialog[open]')"), 'Close while status is pending');
    holdKind = ''; held.get('lark.status')!(); held.delete('lark.status');
    await frames();
    assert.equal(profileRequests, profilesBefore, 'Closed configuration must not dispatch a later CLI profile request');
    assert(fs.readFileSync(config).equals(before), 'Verification and cancellation never save connection configuration');
  } finally {
    contents.send = send; ipcMain.removeListener('bridge', observe);
    for (const deliver of held.values()) deliver();
  }
}
