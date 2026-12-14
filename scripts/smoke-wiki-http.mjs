// Exercise the bundled utility process without launching a UI or opening a real profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-wiki-http-')));
const engine = new URL('../desktop/out/main/engine.js', import.meta.url).href;
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home,
  PITH_WIKI_HOME: home, PITH_WIKI_CONFIG_PATH: path.join(home, 'config.json') };
const shim = `process.parentPort = { on: (_, fn) => process.on('message', data => fn({ data })), postMessage: msg => process.send(msg) };
  process.on('disconnect', () => process.exit());
  globalThis.fetch = () => { throw new Error('Unexpected engine fetch'); };
  import(${JSON.stringify(engine)});`;
const client = new Client({ name: 'pith-http-smoke', version: '1' });
let child;
let id = 0;
async function read(req) {
  const current = ++id;
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout ' + req.kind)), 15000);
    function onMessage(message) {
      if (message.t !== 'res' || message.id !== current) return;
      child.off('message', onMessage);
      clearTimeout(timer);
      if (!message.ok) reject(new Error(message.error));
      else resolve(message.data);
    }
    child.on('message', onMessage);
  });
  child.send({ t: 'req', id: current, req });
  return reply;
}
async function toggle(enabled) {
  const settings = await read({ kind: 'settings.get' });
  await read({ kind: 'settings.save', payload: { expectedRevision: settings.revision, providers: [], activeProvider: '',
    hydrationProvider: '', watchDirs: [], readOnly: true, wikiMcpEnabled: enabled } });
  assert.equal(JSON.parse(fs.readFileSync(env.PITH_WIKI_CONFIG_PATH)).wikiMcpEnabled, enabled);
  return read({ kind: 'wikiMcp.status' });
}

try {
  const wikiRoot = path.join(home, 'wiki');
  const file = path.join(wikiRoot, 'work', 'sample.md');
  const raw = '---\nid: sample\ntitle: Local test\nunknown: preserved\n---\nPith fixture only.\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw);
  fs.writeFileSync(env.PITH_WIKI_CONFIG_PATH, JSON.stringify({ workspaceRoot: home, wikiRoot, readOnly: true }));
  child = spawn(process.execPath, ['-e', shim], { env, cwd: home, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const status = await read({ kind: 'wikiMcp.status' });
  assert.deepEqual(status, { state: 'running', url: 'http://127.0.0.1:17321/mcp' });
  await client.connect(new StreamableHTTPClientTransport(new URL(status.url)));
  assert.equal((await client.listTools()).tools.length, 6);
  const get = async () => {
    const result = await client.callTool({ name: 'wiki_get', arguments: { id: 'sample' } });
    assert.equal(JSON.parse(result.content[0].text).entry.content.trim(), 'Pith fixture only.');
  };
  await get();
  assert.deepEqual(await toggle(false), { state: 'disabled' });
  await assert.rejects(fetch(status.url));
  assert.deepEqual(await toggle(true), status);
  await get();
  await client.close();
  await read({ kind: 'app.shutdown' });
  await assert.rejects(fetch(status.url));
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  console.log('Desktop Wiki MCP passed with an isolated profile, settings rebuild, reconnect and shutdown.');
} finally {
  await client.close();
  if (child?.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  fs.rmSync(home, { recursive: true, force: true });
}
