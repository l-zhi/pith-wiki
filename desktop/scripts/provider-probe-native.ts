/** Production renderer, preload and Engine against a real loopback API; no saved credentials. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

export async function checkProviderDiagnostics(probe: {
  js: (code: string) => Promise<any>; press: (key: string, code: number) => Promise<void>;
  until: (check: () => Promise<boolean>, name: string) => Promise<void>;
}) {
  const { js, press, until } = probe;
  const config = path.join(process.env.PITH_WIKI_HOME!, 'config.json'), before = fs.readFileSync(config);
  let mode: 'ready' | 'hold' | 'unauthorized' = 'ready';
  const requests: { url: string; key?: string; body: string }[] = [];
  let held: http.ServerResponse | undefined;
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ url: req.url!, key: req.headers.authorization, body });
    if (mode === 'hold') { held = res; return; }
    if (mode === 'unauthorized') { res.writeHead(401).end('private-fixture-server-error'); return; }
    res.setHeader('Content-Type', 'application/json').end(JSON.stringify(req.url?.endsWith('/models')
      ? { data: [{ id: 'fixture-b' }, { id: 'fixture-a' }] }
      : { id: 'fixture', object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"ok":true}' } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const area = "document.querySelector('.provider-diagnostics')";
  const field = (label: string) => `Array.from(document.querySelectorAll('label')).find(e=>e.querySelector('.pith-eyebrow')?.textContent===${JSON.stringify(label)}).querySelector('input')`;
  const fill = async (label: string, value: string) => {
    await js(`(()=>{const e=${field(label)};Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  };
  const button = async (label: string, selector = area) => {
    await until(() => js(`Array.from((${selector})?.querySelectorAll('button')??[]).some(e=>e.textContent===${JSON.stringify(label)}&&!e.disabled)`), label);
    await js(`Array.from((${selector}).querySelectorAll('button')).find(e=>e.textContent===${JSON.stringify(label)}).focus()`); await press('Enter', 13);
  };
  const text = (value: string) => js(`!!(${area})?.textContent.includes(${JSON.stringify(value)})`);
  const ready = () => js(`Array.from((${area})?.querySelectorAll('button')??[]).some(e=>e.textContent==='Read model list'&&!e.disabled)`);
  try {
    await js("Array.from(document.querySelectorAll('aside button')).at(-1).click()");
    await js(`document.querySelector('.settings-categories [data-section="models"]').focus()`); await press('Enter', 13);
    await button('Add provider', 'document');
    await fill('Base URL', base); await fill('API key', 'diagnostic-fixture-key');
    assert.equal(requests.length, 0, 'Editing a draft never calls the service');
    await button('Read model list');
    await until(() => js(`!!(${area})?.querySelector('select')`), 'Catalog from real Engine HTTP');
    assert.deepEqual(requests.map(r => r.url), ['/v1/models']);
    assert.equal(requests[0].key, 'Bearer diagnostic-fixture-key');
    await js(`(()=>{const e=(${area}).querySelector('select');e.value='fixture-b';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    assert.equal(await js(`(${field('Model')}).value`), 'fixture-b');
    await button('Test API');
    await until(() => text('The API request for this draft passed.'), 'Completion tested through shared client');
    assert.equal(requests.length, 2); assert.equal(requests[1].url, '/v1/chat/completions');
    assert.equal(JSON.parse(requests[1].body).model, 'fixture-b');
    assert.equal(JSON.parse(requests[1].body).max_tokens, 32);
    assert(fs.readFileSync(config).equals(before), 'Testing and choosing models never saves');
    mode = 'unauthorized'; await button('Test API');
    await until(() => text('Credentials are invalid or expired'), 'Safe actionable HTTP error');
    assert.equal(await js("document.body.textContent.includes('private-fixture-server-error')"), false);
    mode = 'hold'; await button('Read model list');
    await until(async () => !!held, 'Pending remote response');
    const cancelled = held!; await button('Stop');
    await until(ready, 'Cancellation drains request');
    await until(async () => cancelled.destroyed, 'Cancellation closes HTTP response');
    held = undefined; await button('Read model list');
    await until(async () => !!held, 'Pending check before draft change');
    const edited = held!; await fill('Base URL', base + '/changed');
    await until(ready, 'Editing draft cancels prior check');
    await until(async () => edited.destroyed, 'Draft change closes old response');
    assert.equal(await js(`!!(${area})?.querySelector('select')`), false, 'Old endpoint catalog is discarded');
    mode = 'ready'; await fill('Base URL', base); await button('Read model list');
    await until(() => js(`!!(${area})?.querySelector('select')`), 'Retry after cancellation');
    assert(fs.readFileSync(config).equals(before));
    assert.equal(await js("document.body.textContent.includes('diagnostic-fixture-key')"), false, 'Key remains masked');
    await js("Array.from(document.querySelectorAll('aside button')).find(e=>/^work\\d*$/.test(e.textContent)).click()");
    await until(() => js(`!(${area})`), 'Unsaved draft discarded on leaving settings');
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
