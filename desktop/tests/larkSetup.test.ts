import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LarkSetup } from '../src/engine/larkSetup.js';
import { LibraryService } from '../../src/wiki/library.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { runQueue } from '../../src/wiki/queue/runner.js';
import type { HydrationService, HydrateInput } from '../../src/wiki/hydration.js';
import { readEntrySource, searchLibrary } from '../src/engine/libraryRead.js';

let dir: string, host: LarkSetup;
let notify: ReturnType<typeof vi.fn>;
let library: LibraryService, queue: QueueStore, writable: boolean;
const makeHost = () => new LarkSetup(dir, notify, { PATH: dir, HOME: dir, PITH_LARK_FIXTURE: 'auth', PITH_LARK_STATE_DIR: dir }, undefined, path.join(dir, 'config.json'), {
  library, queue, assertWritable: () => { if (!writable) throw new Error('read_only'); },
});
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-setup-'));
  const fixture = fileURLToPath(new URL('../../tests/fixtures/lark-cli.mjs', import.meta.url));
  fs.writeFileSync(path.join(dir, 'lark-cli'), `#!${process.execPath}\nimport(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
  notify = vi.fn();
  fs.mkdirSync(path.join(dir, 'wiki')); fs.mkdirSync(path.join(dir, 'logs'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false }); queue = new QueueStore(path.join(dir, 'queue.json')); writable = true;
  host = makeHost();
});
afterEach(async () => { await host.close(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const test = (id = randomUUID()) => host.test({ kind: 'lark.test', operationId: id, profile: 'pith-fixture', capabilities: ['documents'] });
async function connect() { fs.writeFileSync(path.join(dir, 'authorized'), 'yes'); const result = await test(); return host.save(randomUUID(), result.token); }
const importDoc = () => host.import({ kind: 'lark.import', operationId: randomUUID(), expectedRevision: host.status().revision, selected: ['doc1'] });

it('persists only the verified identity and capabilities, preserving unrelated settings', async () => {
  const file = path.join(dir, 'config.json'); fs.writeFileSync(file, JSON.stringify({ futureSetting: 'keep' }));
  expect(await connect()).toMatchObject({ status: 'ready', openId: 'ou_fixture', profile: 'pith-fixture', capabilities: ['documents'] });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')); expect(saved.futureSetting).toBe('keep');
  expect(saved.larkConnection).toMatchObject({ enabled: true, appId: 'cli_fixture', openId: 'ou_fixture' });
  expect(JSON.stringify(saved)).not.toMatch(/device_code|access_token|appSecret/);
  await host.close(); host = makeHost(); expect(host.status().status).toBe('ready');
  expect(await host.readData({ kind: 'lark.read', operationId: randomUUID(), expectedRevision: host.status().revision, input: { action: 'search' } })).toMatchObject({ items: [{ title: '飞书文档' }] });
});
it('rechecks CLI user identity before saving a previously verified connection', async () => {
  fs.writeFileSync(path.join(dir, 'authorized'), 'yes'); const verified = await test();
  fs.writeFileSync(path.join(dir, 'user-id'), 'ou_changed');
  await expect(host.save(randomUUID(), verified.token)).rejects.toThrow('identity_changed');
  expect(host.status().status).toBe('unconfigured');
});
it('does not overwrite config edits made after verification', async () => {
  fs.writeFileSync(path.join(dir, 'authorized'), 'yes'); const verified = await test();
  const file = path.join(dir, 'config.json'); fs.writeFileSync(file, JSON.stringify({ changed: true }));
  await expect(host.save(randomUUID(), verified.token)).rejects.toThrow('config_changed');
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ changed: true });
});
it('invalidates tested receipts on cancel and expiry', async () => {
  fs.writeFileSync(path.join(dir, 'authorized'), 'yes'); const id = randomUUID(); const verified = await test(id);
  await host.cancel(id); await expect(host.save(randomUUID(), verified.token)).rejects.toThrow('test_expired');
  const fresh = await test(); const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 301_000);
  await expect(host.save(randomUUID(), fresh.token)).rejects.toThrow('test_expired');
});
it('disconnect stops an active import before source publication and preserves CLI login', async () => {
  await connect(); fs.writeFileSync(path.join(dir, 'hold-read'), 'yes');
  const work = importDoc(); await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'reading'))).toBe(true));
  expect((await host.disconnect(host.status().revision)).status).toBe('disabled');
  expect(await work).toMatchObject({ items: [], remaining: ['doc1'], error: 'cancelled' });
  expect(fs.readdirSync(library.getWikiRoot())).toEqual([]); expect(fs.existsSync(queue.path)).toBe(false);
  expect(fs.existsSync(path.join(dir, 'authorized'))).toBe(true);
});
it('retains searchable source and Wiki after disconnect, restart and reconnect without a second model call', async () => {
  await connect(); const first = await importDoc(); const job = queue.load().jobs[first.items[0].jobId!];
  const source = fs.readFileSync(job.file!);
  const hydrate = vi.fn(async (input: HydrateInput) => ({ id: '飞书条目', title: '已有飞书条目', collection: input.collectionId, source: input.source,
    summary: '摘要', tags: ['保留'], links: [], content: '旧 Wiki 的内容', updated: '2026-11-11T00:00:00Z' }));
  const worker = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService, concurrency: 1, maxAttempts: 1,
    backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });
  await worker(); const entry = library.list()[0]; const file = path.join(library.getWikiRoot(), entry.wikiPath!); const wiki = fs.readFileSync(file);
  await host.disconnect(host.status().revision); await host.close(); host = makeHost();
  expect(host.status().status).toBe('disabled');
  expect((await importDoc()).error).toBe('disabled');
  expect(fs.readFileSync(job.file!)).toEqual(source); expect(fs.readFileSync(file)).toEqual(wiki);
  expect(library.get(entry.id)?.content).toBe('旧 Wiki 的内容');
  const safety = { wikiRoot: library.getWikiRoot(), workspaceRoot: dir, maxPayloadBytes: 100000, readOnly: true };
  expect(searchLibrary(library, { query: '旧 Wiki' }, safety).total).toBe(1);
  expect(searchLibrary(library, { query: '原始正文' }, safety).total).toBe(1);
  expect(readEntrySource(entry, safety)).toMatchObject({ available: true, text: expect.stringContaining('原始正文') });
  await connect(); expect((await importDoc()).items[0]).toMatchObject({ status: 'reused', jobId: job.id });
  await worker(); expect(hydrate).toHaveBeenCalledTimes(1); expect(fs.readFileSync(file)).toEqual(wiki);
});
it('refuses imports while processing is unavailable before contacting a document endpoint', async () => {
  await connect(); writable = false;
  await expect(importDoc()).rejects.toThrow('read_only'); expect(fs.existsSync(path.join(dir, 'reading'))).toBe(false);
});

it('streams application setup, returns sanitized profiles, then verifies a user after explicit completion', async () => {
  expect(await host.profiles(randomUUID())).toEqual([]);
  const setupId = randomUUID();
  const app = host.configure({ kind: 'lark.configure', operationId: setupId, profile: 'pith-fixture', brand: 'feishu' });
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  expect(notify.mock.calls[0][0]).toBe(setupId);
  expect(notify.mock.calls[0][1].qrData).toMatch(/^data:image\/png;base64,/);
  fs.writeFileSync(path.join(dir, 'finish-app'), 'yes'); await app;
  expect((await host.profiles(randomUUID()))[0].name).toBe('pith-fixture');
  const operationId = randomUUID();
  const auth = await host.begin({ kind: 'lark.beginLogin', operationId, profile: 'pith-fixture', capabilities: ['documents'] });
  expect(JSON.stringify(auth)).not.toContain('fixture-device');
  const user = host.complete(operationId);
  await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'polling'))).toBe(true));
  fs.writeFileSync(path.join(dir, 'finish-login'), 'yes');
  expect(await user).toMatchObject({ verified: true, openId: 'ou_fixture' });
  await expect(host.complete(operationId)).rejects.toThrow('authorization_expired');
  expect(JSON.stringify(notify.mock.calls)).not.toContain('fixture-secret');
});
it('real subprocess receives a manual application secret on stdin only', async () => {
  const result = await host.configure({ kind: 'lark.configure', operationId: randomUUID(), profile: 'pith-fixture', brand: 'feishu',
    credentials: { appId: 'cli_fixture', secret: 'synthetic-app-secret' } });
  expect(fs.readFileSync(path.join(dir, 'stdin-received'), 'utf8')).toBe('synthetic-app-secret\n');
  expect(JSON.stringify(result)).not.toContain('secret'); expect(notify).not.toHaveBeenCalled();
});
it.each(['cancel', 'close'] as const)('waits for polling to stop on %s and rejects late authorization', async action => {
  const id = randomUUID();
  await host.begin({ kind: 'lark.beginLogin', operationId: id, profile: 'pith-fixture', capabilities: ['documents'] });
  const work = host.complete(id); const failed = expect(work).rejects.toThrow('cancelled');
  await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'polling'))).toBe(true));
  if (action === 'cancel') await host.cancel(id); else await host.close();
  await failed; fs.writeFileSync(path.join(dir, 'finish-login'), 'yes');
  expect(fs.existsSync(path.join(dir, 'authorized'))).toBe(false);
  await expect(host.complete(id)).rejects.toThrow('authorization_expired');
});
it('revokes a pending device receipt when a dialog closes, without logging out existing CLI users', async () => {
  const id = randomUUID();
  await host.begin({ kind: 'lark.beginLogin', operationId: id, profile: 'pith-fixture', capabilities: ['documents'] });
  fs.writeFileSync(path.join(dir, 'authorized'), 'yes');
  await host.cancel(id);
  await expect(host.complete(id)).rejects.toThrow('authorization_expired');
  expect(await host.test({ kind: 'lark.test', operationId: randomUUID(), profile: 'pith-fixture', capabilities: ['documents'] })).toMatchObject({ verified: true });
});
it('validates selected permissions even when the existing user is verified', async () => {
  fs.writeFileSync(path.join(dir, 'authorized'), 'yes');
  await expect(host.test({ kind: 'lark.test', operationId: randomUUID(), profile: 'pith-fixture', capabilities: ['wiki'] })).rejects.toMatchObject({ code: 'missing_scope' });
});
it('rejects overlapping operations and remembers cancellation before admission', async () => {
  const id = randomUUID(); await host.cancel(id);
  await expect(host.profiles(id)).rejects.toThrow('cancelled');
  const setupId = randomUUID();
  const work = host.configure({ kind: 'lark.configure', operationId: setupId, profile: 'pith-fixture', brand: 'feishu' });
  const failed = expect(work).rejects.toThrow('cancelled');
  try {
    // Real child-process startup can exceed the default one-second polling budget under a full suite.
    await vi.waitFor(() => expect(notify).toHaveBeenCalled(), { timeout: 5000 });
    await expect(host.profiles(randomUUID())).rejects.toThrow('busy');
  } finally { await host.cancel(setupId); await failed; }
}, 10_000);
