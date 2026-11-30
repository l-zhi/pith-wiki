/** Production renderer lifecycle checks with explicit IPC fixtures, not remote service acceptance. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, type WebContents } from 'electron';
import type { BridgeMessage, LarkConnectionDTO } from '../src/shared/protocol.js';

export async function checkLarkDocuments(probe: {
  temp: string; contents: WebContents; js: (code: string) => Promise<any>;
  press: (key: string, code: number) => Promise<void>;
  until: (check: () => Promise<boolean>, name: string) => Promise<void>;
}) {
  const { temp, contents, js, press, until } = probe;
  const config = path.join(temp, 'active/config.json'), before = fs.readFileSync(config);
  const emit = ipcMain.emit;
  const held: { kind: string; send: (data: unknown) => void; fail: () => void }[] = [];
  const state: LarkConnectionDTO = { revision: 'renderer-fixture', status: 'ready', profile: 'fixture',
    brand: 'feishu', appId: 'cli_fixture', openId: 'fixture_user', userName: 'Lark documents IPC fixture', capabilities: ['documents', 'wiki'] };
  const references = ['first', 'remaining'].map(id => `https://fixture.feishu.cn/docx/${id}`);
  const page = { items: references.map((url, i) => ({ title: ['first', 'remaining'][i], result_meta: { url } })), hasMore: false };
  const button = (text: string) => js(`Array.from(document.querySelectorAll('.lk-documents button')).find(e=>e.textContent===${JSON.stringify(text)}).click()`);
  const frames = () => js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  const release = (kind: string, data: unknown) => {
    const index = held.findIndex(item => item.kind === kind); assert(index >= 0, `Pending ${kind}`);
    held.splice(index, 1)[0].send(data);
  };
  ipcMain.emit = function (eventName, ...args) {
    const event = args[0] as Electron.IpcMainEvent, msg = args[1] as BridgeMessage;
    if (eventName === 'bridge' && event?.sender === contents && msg?.t === 'req' && msg.req.kind.startsWith('lark.')) {
      const send = (data: unknown) => contents.send('bridge', { t: 'res', id: msg.id, clientId: msg.clientId, ok: true, data });
      const fail = () => contents.send('bridge', { t: 'res', id: msg.id, clientId: msg.clientId, ok: false, error: 'Lark cancelled' });
      if (msg.req.kind === 'lark.status') queueMicrotask(() => send(state));
      else if (msg.req.kind === 'lark.profiles') queueMicrotask(() => send([{ name: 'fixture', appId: 'cli_fixture', brand: 'feishu' }]));
      else if (msg.req.kind === 'lark.test') queueMicrotask(() => send({ token: 'fixture', appId: state.appId, openId: state.openId, brand: state.brand }));
      else if (['lark.read', 'lark.cancel', 'lark.import'].includes(msg.req.kind)) held.push({ kind: msg.req.kind, send, fail });
      else throw new Error(`Unexpected Lark documents fixture request: ${msg.req.kind}`);
      return true;
    }
    return emit.call(this, eventName, ...args);
  };
  try {
    await js("Array.from(document.querySelectorAll('.ig-service')).find(e=>e.querySelector('strong')?.textContent==='Feishu').querySelector('button').click()");
    await until(() => js("document.querySelector('.lk-account')?.textContent.includes('Authorization verified')"), 'Existing authorization checked automatically');
    assert.equal(await js("!!document.querySelector('.lk-documents')"), false, 'Import stays hidden after automatic verification');
    await js("document.querySelector('.lk-account button').click()");
    await until(() => js("!!document.querySelector('.lk-documents')&&!document.querySelector('.lk-documents fieldset').disabled"), 'Fixture documents available');
    await js("(()=>{const e=document.querySelector('.lk-documents input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'fixture');e.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await button('Search'); await until(async () => held.some(item => item.kind === 'lark.read'), 'Search pending');
    await button('Stop'); await until(async () => held.some(item => item.kind === 'lark.cancel'), 'Search cancellation pending');
    release('lark.read', page); await frames();
    assert.equal(await js("document.querySelectorAll('.lk-choices label').length"), 0, 'Cancelled search must not publish a late page');
    assert.equal(await js("document.querySelector('.lk-documents fieldset').disabled"), true, 'Search completion must await cancellation cleanup');
    await button('Stop'); await frames();
    assert.equal(held.filter(item => item.kind === 'lark.cancel').length, 1, 'Repeated stop shares cleanup');
    release('lark.cancel', { ok: true });
    await until(() => js("!document.querySelector('.lk-documents fieldset').disabled"), 'Search cancellation completes');
    await button('Search'); await until(async () => held.some(item => item.kind === 'lark.read'), 'Explicit search retry');
    release('lark.read', page);
    await until(() => js("document.querySelectorAll('.lk-choices input').length===2&&!document.querySelector('.lk-documents fieldset').disabled"), 'Retry publishes page');
    await js("document.querySelectorAll('.lk-choices input').forEach(e=>e.click())");
    await button('Import selected (2)'); await until(async () => held.some(item => item.kind === 'lark.import'), 'Import pending');
    await button('Stop'); await until(async () => held.some(item => item.kind === 'lark.cancel'), 'Import cancellation pending');
    release('lark.import', { items: [{ reference: references[0], documentId: 'first', status: 'queued' }], remaining: [references[1]], error: 'cancelled' });
    await frames();
    assert.equal(await js("document.querySelector('.lk-documents .wr-results')?.textContent.includes('Queued.')"), true, 'Committed import receipt survives cancellation');
    assert.deepEqual(await js("Array.from(document.querySelectorAll('.lk-choices label')).filter(e=>e.querySelector('input').checked).map(e=>e.querySelector('span').textContent)"), ['remaining']);
    assert.equal(await js("document.querySelector('.lk-documents fieldset').disabled"), true, 'Partial import waits for cleanup');
    release('lark.cancel', { ok: true });
    await until(() => js("!document.querySelector('.lk-documents fieldset').disabled"), 'Import cleanup completes');
    await js("document.querySelector('.lk-import-view > button').click()");
    await until(() => js("!!document.querySelector('.lk-account')&&!document.querySelector('.lk-documents')"), 'Back to compact account settings');
    await press('Escape', 27); await until(() => js("!document.querySelector('dialog[open]')"), 'Close fixture');
    assert(fs.readFileSync(config).equals(before), 'No fixture connection or document is persisted');
  } finally {
    try {
      await press('Escape', 27); await frames();
      for (const item of held.splice(0)) item.fail();
      await frames();
    } finally { ipcMain.emit = emit; }
  }
}
