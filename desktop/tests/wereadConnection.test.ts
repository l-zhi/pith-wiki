import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WeReadConnection } from '../src/engine/wereadConnection.js';
import { LibraryService } from '../../src/wiki/library.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { readWeReadConnection } from '../../src/skills/wereadAccess.js';
import { runQueue } from '../../src/wiki/queue/runner.js';
import type { HydrationService, HydrateInput } from '../../src/wiki/hydration.js';
import { readEntrySource, searchLibrary } from '../src/engine/libraryRead.js';
let dir: string, file: string, library: LibraryService, queue: QueueStore, service: WeReadConnection;
let transport: ReturnType<typeof vi.fn>, writable: boolean;
const book = { bookId: 'b1', book: { title: '读书笔记', author: '作者' }, noteCount: 1, reviewCount: 0, bookmarkCount: 0, sort: 10 };
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-weread-connection-'))); file = path.join(dir, 'config.json');
  fs.mkdirSync(path.join(dir, 'wiki')); fs.writeFileSync(file, JSON.stringify({ workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki') }));
  vi.stubEnv('PITH_WIKI_CONFIG_PATH', file); vi.stubEnv('PITH_WIKI_HOME', dir); vi.stubEnv('WEREAD_API_KEY', undefined);
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false }); queue = new QueueStore(path.join(dir, 'queue.json')); writable = true;
  transport = vi.fn(async (_url, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.api_name === '/user/notebooks') return Response.json({ books: [book], hasMore: 0 });
    if (body.api_name === '/book/bookmarklist') return Response.json({ updated: [{ bookId: 'b1', bookmarkId: 'h1', type: 1, markText: '原文' }] });
    if (body.api_name === '/review/list/mine') return Response.json({ reviews: [], hasMore: 0 });
    if (body.api_name === '/shelf/sync') return Response.json({ books: [{ bookId: 'b1', title: '书' }], albums: [] });
    return Response.json({ totalReadTime: 3600, readDays: 2 });
  });
  service = new WeReadConnection(file, library, queue, () => { if (!writable) throw new Error('WeRead import read_only'); }, transport);
});
afterEach(async () => { await service.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });
const test = (extra: Record<string, unknown> = {}) => service.test({ kind: 'weread.test', operationId: randomUUID(), expectedRevision: service.status().revision,
  key: 'wrk-account-one', accountId: 'new', label: '账号一', ...extra });
async function connect() { const result = await test(); return service.save(result.token, ['notes', 'shelf', 'stats']); }
const importBooks = (operationId = randomUUID()) => service.import({ kind: 'weread.import', operationId, expectedRevision: service.status().revision, selected: ['b1'] });

it('validates and saves a connection with an advisory update without exposing remote instructions', async () => {
  const before = fs.readFileSync(file);
  transport.mockImplementation(async () => Response.json({ books: [book], hasMore: 0,
    upgrade_info: { message: 'Download https://untrusted.example/wrk-account-one' } }));
  const tested = await test();
  expect(tested).toEqual({ token: expect.any(String), notice: 'update_available' });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(file)).toEqual(before);
  expect(service.save(tested.token, ['notes'])).toMatchObject({ status: 'ready', capabilities: ['notes'] });
  expect(fs.readFileSync(file, 'utf8')).not.toContain('untrusted.example');
});

it('tests before persisting, saves only chosen capabilities, and never returns credentials or fingerprints', async () => {
  const before = fs.readFileSync(file); const tested = await test();
  expect(fs.readFileSync(file)).toEqual(before);
  const status = service.save(tested.token, ['notes']);
  expect(status).toMatchObject({ status: 'ready', capabilities: ['notes'], label: '账号一' });
  expect(JSON.stringify(status)).not.toContain('wrk-account-one'); expect(JSON.stringify(status)).not.toContain('keyHash');
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).secrets.WEREAD_API_KEY).toBe('wrk-account-one');
  await expect(service.readData(randomUUID(), status.revision, 'shelf')).rejects.toMatchObject({ code: 'scope_denied' });
  expect(await service.readData(randomUUID(), status.revision, 'notes')).toMatchObject([{ bookId: 'b1', title: '读书笔记', totalNotes: 1 }]);
});
it('retains stable account IDs on key rotation and when switching back from another account', async () => {
  const first = await connect();
  const rotated = await test({ accountId: first.accountId, key: 'wrk-rotated', label: '原账号' });
  expect(service.save(rotated.token, ['notes']).accountId).toBe(first.accountId);
  const different = await test({ accountId: 'new', key: 'wrk-account-two', label: '账号二' });
  const second = service.save(different.token, ['stats']); expect(second.accountId).not.toBe(first.accountId); expect(second.accounts).toHaveLength(2);
  const returned = await test({ accountId: first.accountId, key: 'wrk-rotated', label: '原账号' });
  expect(service.save(returned.token, ['notes']).accountId).toBe(first.accountId);
  expect(readWeReadConnection(file).records.filter(r => r.enabled)).toHaveLength(1);
});
it('imports chosen notes through the existing queue and retains local copies after disconnect and restart', async () => {
  await connect(); const result = await importBooks(); expect(result.items[0].status).toBe('queued');
  const job = Object.values(queue.load().jobs)[0]; const source = fs.readFileSync(job.file!);
  const disconnected = await service.disconnect(service.status().revision); expect(disconnected.status).toBe('disabled');
  await expect(importBooks()).rejects.toMatchObject({ code: 'disabled' });
  await service.close(); service = new WeReadConnection(file, library, queue, () => {}, transport);
  expect(service.status().status).toBe('disabled'); expect(fs.readFileSync(job.file!)).toEqual(source);
  const retested = await test({ accountId: disconnected.accountId, key: '', label: '账号一' }); service.save(retested.token, ['notes']);
  expect((await importBooks()).items[0]).toMatchObject({ status: 'reused', jobId: job.id }); expect(Object.keys(queue.load().jobs)).toHaveLength(1);
});
it('external config changes invalidate a test and cannot overwrite unrelated settings', async () => {
  const tested = await test(); const changed = { ...JSON.parse(fs.readFileSync(file, 'utf8')), future: true }; fs.writeFileSync(file, JSON.stringify(changed));
  expect(() => service.save(tested.token, ['notes'])).toThrow('config_changed'); expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(changed);
});
it('rejects unknown account IDs and shell-overridden keys without sending requests', async () => {
  await expect(test({ accountId: randomUUID() })).rejects.toMatchObject({ code: 'configuration' });
  vi.stubEnv('WEREAD_API_KEY', 'wrk-shell'); await expect(test()).rejects.toMatchObject({ code: 'env_override' }); expect(transport).not.toHaveBeenCalled();
});
it('rejects credential changes and malformed stored config instead of treating them as an empty connection', async () => {
  await connect(); vi.stubEnv('WEREAD_API_KEY', 'wrk-other'); expect(service.status().status).toBe('retest');
  await expect(service.readData(randomUUID(), service.status().revision, 'notes')).rejects.toMatchObject({ code: 'credential_changed' });
  fs.writeFileSync(file, '{broken'); expect(() => service.status()).toThrow('configuration');
});
it('cancels testing, rejects concurrent operations, and prevents cancelled receipts from being saved', async () => {
  let sent = false;
  transport.mockImplementation(async (_url, init: RequestInit) => new Promise((_resolve, reject) => {
    sent = true; init.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
  }));
  const id = randomUUID(); const work = test({ operationId: id }); const rejected = expect(work).rejects.toMatchObject({ code: 'cancelled' });
  await vi.waitFor(() => expect(sent).toBe(true)); await expect(test()).rejects.toMatchObject({ code: 'busy' });
  await service.cancel(id); await rejected;
  expect(() => service.save('fake', ['notes'])).toThrow('test_expired'); expect(readWeReadConnection(file).records).toEqual([]);
});
it('disconnects an active import before commit and waits for it to stop', async () => {
  await connect(); const original = transport.getMockImplementation()!; let waiting = false;
  transport.mockImplementation(async (url, init: RequestInit) => {
    if (JSON.parse(String(init.body)).api_name === '/book/bookmarklist') return new Promise((_resolve, reject) => {
      waiting = true; init.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    });
    return original(url, init);
  });
  const pending = importBooks(); await vi.waitFor(() => expect(waiting).toBe(true));
  await service.disconnect(service.status().revision);
  expect(await pending).toMatchObject({ items: [], remaining: ['b1'], error: 'cancelled' });
  expect(fs.existsSync(queue.path)).toBe(false); expect(fs.readdirSync(library.getWikiRoot())).toEqual([]);
});
it('read-only import is rejected before any remote request', async () => {
  await connect(); transport.mockClear(); writable = false;
  await expect(importBooks()).rejects.toThrow('read_only'); expect(transport).not.toHaveBeenCalled();
});
it('invalidates tested drafts on cancellation, including cancellation before dispatch', async () => {
  const id = randomUUID(); await service.cancel(id); await expect(test({ operationId: id })).rejects.toMatchObject({ code: 'cancelled' });
  const op = randomUUID(); const tested = await test({ operationId: op }); await service.cancel(op);
  expect(() => service.save(tested.token, ['notes'])).toThrow('test_expired');
});

it('prevents one key or ambiguous labels from creating a second source identity', async () => {
  const first = await connect(); const before = fs.readFileSync(file); transport.mockClear();
  await expect(test({ label: '另一个名字' })).rejects.toMatchObject({ code: 'key_bound' });
  await expect(test({ key: 'wrk-different' })).rejects.toMatchObject({ code: 'label_used' });
  expect(transport).not.toHaveBeenCalled(); expect(fs.readFileSync(file)).toEqual(before);
  const other = await test({ key: 'wrk-different', label: '账号二' }); service.save(other.token, ['notes']);
  transport.mockClear();
  await expect(test({ accountId: first.accountId, key: 'wrk-different' })).rejects.toMatchObject({ code: 'key_bound' });
  expect(transport).not.toHaveBeenCalled();
});

it('expires tested drafts without persisting credentials', async () => {
  vi.useFakeTimers();
  try {
    const before = fs.readFileSync(file); const tested = await test();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(() => service.save(tested.token, ['notes'])).toThrow('test_expired');
    expect(fs.readFileSync(file)).toEqual(before);
  } finally { vi.useRealTimers(); }
});

it('closes an in-flight read and refuses new work after shutdown', async () => {
  const status = await connect(); let waiting = false;
  transport.mockImplementation(async (_url, init: RequestInit) => new Promise((_resolve, reject) => {
    waiting = true; init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
  const pending = service.readData(randomUUID(), status.revision, 'notes');
  const stopped = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await vi.waitFor(() => expect(waiting).toBe(true)); await service.close(); await stopped;
  await expect(service.readData(randomUUID(), status.revision, 'notes')).rejects.toThrow('cancelled');
});

it('keeps completed Wiki and original searchable after disconnect, restart and reconnect', async () => {
  await connect(); await importBooks();
  const hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'reader-notes', collection: input.collectionId, title: '读书笔记',
    summary: '已整理', tags: ['阅读'], links: [], content: '保留这份 Wiki', source: input.source, updated: '2026-11-11T00:00:00Z' }));
  const runWorker = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService,
    concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });
  expect(await runWorker()).toMatchObject({ ok: 1 });
  const entry = library.list()[0]; const wikiFile = path.join(library.getWikiRoot(), entry.wikiPath!); const bytes = fs.readFileSync(wikiFile);
  const stopped = await service.disconnect(service.status().revision); await service.close();
  library = new LibraryService(library.getWikiRoot(), { persist: false }); queue = new QueueStore(queue.path);
  service = new WeReadConnection(file, library, queue, () => {}, transport); transport.mockClear();
  const safety = { wikiRoot: library.getWikiRoot(), workspaceRoot: dir, maxPayloadBytes: 100000, readOnly: true };
  expect(library.list()[0].content).toBe('保留这份 Wiki');
  expect(searchLibrary(library, { query: '保留' }, safety).total).toBe(1);
  expect(searchLibrary(library, { query: '原文' }, safety).total).toBe(1);
  expect(readEntrySource(library.list()[0], safety)).toMatchObject({ available: true, text: expect.stringContaining('原文') });
  expect(transport).not.toHaveBeenCalled();
  const tested = await test({ accountId: stopped.accountId }); service.save(tested.token, ['notes']);
  expect((await importBooks()).items[0].status).toBe('reused');
  expect(await runWorker()).toMatchObject({ ok: 0 }); expect(hydrate).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(wikiFile)).toEqual(bytes);
});


it('applies permission toggles without another network test and retains the account when all are off', async () => {
  const first = await connect(); const calls = transport.mock.calls.length;
  const next = await service.setCapabilities(first.revision, ['shelf']);
  expect(next).toMatchObject({ status: 'ready', accountId: first.accountId, capabilities: ['shelf'] });
  expect(transport.mock.calls).toHaveLength(calls);
  await expect(service.readData(randomUUID(), next.revision, 'notes')).rejects.toThrow('scope_denied');
  const disabled = await service.setCapabilities(next.revision, []);
  expect(disabled).toMatchObject({ status: 'disabled', keyConfigured: true, accountId: first.accountId });
  await expect(service.readData(randomUUID(), disabled.revision, 'shelf')).rejects.toThrow('disabled');
  const enabled = await service.setCapabilities(disabled.revision, ['notes']);
  expect(enabled).toMatchObject({ status: 'ready', accountId: first.accountId, capabilities: ['notes'] });
  expect(transport.mock.calls).toHaveLength(calls);
  expect(service.status()).toEqual(enabled);
});

it('rejects stale permission updates and unverified replacement keys', async () => {
  const first = await connect();
  await service.setCapabilities(first.revision, ['notes']);
  const before = fs.readFileSync(file);
  await expect(service.setCapabilities(first.revision, ['stats'])).rejects.toThrow('config_changed');
  expect(fs.readFileSync(file)).toEqual(before);
  vi.stubEnv('WEREAD_API_KEY', 'wrk-replaced-key');
  const changed = service.status();
  await expect(service.setCapabilities(changed.revision, ['stats'])).rejects.toThrow('credential_changed');
  expect(fs.readFileSync(file)).toEqual(before);
  // Revocation remains available even if the key no longer matches.
  expect((await service.setCapabilities(changed.revision, [])).status).toBe('disabled');
});
