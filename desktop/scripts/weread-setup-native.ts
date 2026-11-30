/** Renderer lifecycle probe with explicit IPC fixtures, not a WeRead API test. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, type WebContents } from 'electron';
import type { BridgeMessage, WeReadStatusDTO } from '../src/shared/protocol.js';

export async function checkWeReadCancellation(probe: {
  temp: string; contents: WebContents; js: (code: string) => Promise<any>;
  press: (key: string, code: number) => Promise<void>;
  until: (check: () => Promise<boolean>, name: string) => Promise<void>;
}) {
  const { temp, contents, js, press, until } = probe;
  const config = path.join(temp, 'active/config.json'), before = fs.readFileSync(config);
  const emit = ipcMain.emit;
  const held: { kind: string; send: (data: unknown) => void; fail: () => void }[] = [];
  const state: WeReadStatusDTO = { revision: 'renderer-fixture', label: 'WeRead IPC fixture', status: 'unconfigured',
    keyConfigured: false, capabilities: [], accounts: [] };
  let intercepted = 0;
  const button = (text: string) => js(`Array.from(document.querySelectorAll('dialog[open] button')).find(e=>e.textContent===${JSON.stringify(text)}).click()`);
  const frames = () => js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  const release = (kind: string, data: unknown) => {
    const index = held.findIndex(item => item.kind === kind); assert(index >= 0, `Pending ${kind}`);
    held.splice(index, 1)[0].send(data);
  };
  // Intercept all weread.* before the production IPC listener. Other messages
  // keep their normal route; no synthetic key can reach a real HTTP client.
  ipcMain.emit = function (eventName, ...args) {
    const event = args[0] as Electron.IpcMainEvent, msg = args[1] as BridgeMessage;
    if (eventName === 'bridge' && event?.sender === contents && msg?.t === 'req' && msg.req.kind.startsWith('weread.')) {
      intercepted++;
      const send = (data: unknown) => contents.send('bridge', { t: 'res', id: msg.id, clientId: msg.clientId, ok: true, data });
      const fail = () => contents.send('bridge', { t: 'res', id: msg.id, clientId: msg.clientId, ok: false, error: 'WeRead cancelled' });
      if (msg.req.kind === 'weread.status') queueMicrotask(() => send(state));
      else if (msg.req.kind === 'weread.save') {
        state.status = 'ready'; state.keyConfigured = true; state.capabilities = msg.req.capabilities;
        state.accountId = 'fixture-account'; state.accounts = [{ accountId: state.accountId, label: state.label! }];
        queueMicrotask(() => send(state));
      } else if (msg.req.kind === 'weread.capabilities') {
        state.status = msg.req.capabilities.length ? 'ready' : 'disabled';
        state.capabilities = msg.req.capabilities;
        queueMicrotask(() => send(state));
      } else if (['weread.test', 'weread.cancel', 'weread.import'].includes(msg.req.kind)) held.push({ kind: msg.req.kind, send, fail });
      else if (msg.req.kind === 'weread.read') queueMicrotask(() => send(['first', 'remaining'].map(bookId => ({
        bookId, title: bookId, noteCount: 1, reviewCount: 0, bookmarkCount: 0, totalNotes: 1,
      }))));
      else throw new Error(`Unexpected fixture request: ${msg.req.kind}`);
      return true;
    }
    return emit.call(this, eventName, ...args);
  };
  try {
    await js("Array.from(document.querySelectorAll('.ig-service')).find(e=>e.querySelector('strong')?.textContent==='WeRead').querySelector('button').click()");
    await until(() => js("document.querySelector('dialog[open]')?.textContent.includes('WeRead IPC fixture')"), 'Explicit WeRead IPC fixture is active');
    assert(intercepted > 0, 'No key is entered before the fixture route is verified');
    await js("(()=>{const e=document.querySelector('dialog[open] input[type=password]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'wrk-ui-fixture-not-a-real-key');e.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await button('Verify and connect'); await until(async () => held.some(item => item.kind === 'weread.test'), 'Test is pending');
    await button('Stop this operation'); await until(async () => held.some(item => item.kind === 'weread.cancel'), 'Test cancellation pending');
    await button('Stop this operation'); await frames();
    assert.equal(held.filter(item => item.kind === 'weread.cancel').length, 1, 'Repeated stop shares pending cleanup');
    release('weread.test', { token: 'cancelled-receipt' }); await frames();
    assert.equal(await js("document.querySelector('dialog[open]').textContent.includes('Test passed')"), false, 'Cancelled test success cannot restore a save receipt');
    assert.equal(await js("document.querySelector('.ig-fieldset').disabled"), true, 'Test completion cannot unlock fields before cancellation finishes');
    release('weread.cancel', { ok: true });
    await until(() => js("!document.querySelector('.ig-fieldset').disabled"), 'Cancellation acknowledgement unlocks setup');
    await button('Verify and connect'); await until(async () => held.some(item => item.kind === 'weread.test'), 'Explicit retry');
    release('weread.test', { token: 'fresh-receipt' });
    await until(() => js("document.querySelector('.wr-settings')?.open===false&&!document.querySelector('.wr-permissions').disabled"), 'Verified connection saves automatically');
    assert.equal(await js("!!document.querySelector('.wr-books')"), false, 'Notebook list is hidden by default');
    await js("document.querySelectorAll('.wr-permissions input')[0].click()");
    await until(async () => state.capabilities.includes('shelf') && await js("!document.querySelector('.wr-permissions').disabled"), 'Shelf permission applies without save');
    await js("document.querySelectorAll('.wr-permissions input')[0].click()");
    await until(async () => !state.capabilities.includes('shelf') && await js("!document.querySelector('.wr-permissions').disabled"), 'Permission is revoked immediately');
    await js("document.querySelectorAll('.wr-permissions input')[1].click()");
    await until(async () => state.status === 'disabled' && await js("!document.querySelector('.wr-permissions').disabled"), 'All unchecked disables access');
    await js("document.querySelectorAll('.wr-permissions input')[1].click()");
    await until(async () => state.status === 'ready' && await js("!document.querySelector('.wr-permissions').disabled"), 'Rechecking enables access');
    await js("document.querySelector('.wr-import > summary').click()"); await until(() => js("document.querySelectorAll('.wr-books input').length===2"), 'Fixture notebooks');
    await js("document.querySelectorAll('.wr-books input').forEach(e=>e.click())");
    await button('Import and organize (2)'); await until(async () => held.some(item => item.kind === 'weread.import'), 'Import pending');
    await button('Stop this operation'); await until(async () => held.some(item => item.kind === 'weread.cancel'), 'Import cancellation pending');
    release('weread.import', { items: [{ bookId: 'first', status: 'queued', jobId: 'fixture-job' }], remaining: ['remaining'], error: 'cancelled' });
    await frames();
    assert.equal(await js("document.querySelector('.wr-results')?.textContent.includes('Source saved and queued')"), true, 'Cancelled import retains its committed-item receipt');
    assert.deepEqual(await js("Array.from(document.querySelectorAll('.wr-books label')).filter(e=>e.querySelector('input').checked).map(e=>e.querySelector('strong').textContent)"), ['remaining']);
    assert.equal(await js("document.querySelector('.wr-books input').disabled"), true, 'Partial import result still waits for cleanup');
    release('weread.cancel', { ok: true });
    await until(() => js("!document.querySelector('.wr-books input').disabled"), 'Import cancellation completes');
    await press('Escape', 27); await until(() => js("!document.querySelector('dialog[open]')"), 'Close WeRead fixture');
    assert(fs.readFileSync(config).equals(before), 'IPC fixture never writes real connection configuration');
  } finally {
    // Pending fixture calls settle while still intercepted, before production routing resumes.
    try {
      await press('Escape', 27); await frames();
      for (const item of held.splice(0)) item.fail();
      await frames();
    } finally { ipcMain.emit = emit; }
  }
}
