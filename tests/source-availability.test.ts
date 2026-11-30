import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';
import { controlJob } from '../src/wiki/queue/control.js';
import type { SourceAvailability } from '../src/wiki/queue/processJob.js';

let dir: string, library: LibraryService, store: QueueStore, file: string, id: string;
let hydrate: ReturnType<typeof vi.fn>, check: ReturnType<typeof vi.fn>;
const controllers = new Map<string, AbortController>();
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-availability-')));
  fs.mkdirSync(path.join(dir, 'wiki')); library = new LibraryService(path.join(dir, 'wiki'), { persist: false });
  store = new QueueStore(path.join(dir, 'queue.json')); file = path.join(dir, 'note.md');
  fs.writeFileSync(file, '已经完整下载的原文');
  enqueueFromWatch(store, file, 'work', 'add', undefined, 'source'); id = Object.keys(store.load().jobs)[0];
  hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'generated', collection: input.collectionId, title: '整理',
    content: 'Wiki', summary: '', tags: [], links: [], source: input.source, updated: '2026-11-11' }));
  check = vi.fn(async (): Promise<SourceAvailability> => ({ state: 'waiting_download' }));
});
afterEach(() => { controllers.clear(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const run = (extra: Partial<Parameters<typeof runQueue>[0]> = {}) => runQueue({ store, library,
  hydrator: { hydrate } as unknown as HydrationService, checkSourceAvailability: check,
  runningControllers: controllers, concurrency: 1, maxAttempts: 1, backoffMs: [],
  signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {}, ...extra });
const due = () => store.mutate(s => { delete s.jobs[id].nextEarliestRunAt; });

it.each(['waiting_download', 'downloading'] as const)('defers %s without reading a body or consuming processing attempts', async state => {
  check.mockResolvedValue({ state }); fs.unlinkSync(file);
  expect(await run()).toEqual({ ok: 0, dead: 0, cancelled: 0 });
  expect(store.load().jobs[id]).toMatchObject({ status: 'pending', attempts: 0, attemptCount: 0, sourceAvailability: { state } });
  expect(new Date(store.load().jobs[id].nextEarliestRunAt!).getTime()).toBeGreaterThan(Date.now());
  expect(store.load().jobs[id].parsedSource).toBeUndefined(); expect(library.list()).toEqual([]);
  expect(fs.readdirSync(library.getWikiRoot())).toEqual([]); expect(hydrate).not.toHaveBeenCalled();
  // A finite worker exits with pending downloads, instead of waiting indefinitely.
  store = new QueueStore(store.path); await run(); expect(check).toHaveBeenCalledTimes(1);
});

it('continues the same task when ready after restart; saved text bypasses cloud checks during explicit generation', async () => {
  await run(); due(); check.mockResolvedValueOnce({ state: 'downloading' }); await run();
  store = new QueueStore(store.path); due(); check.mockResolvedValueOnce({ state: 'ready' }); await run();
  const job = store.load().jobs[id]; expect(job).toMatchObject({ status: 'completed', attempts: 0, attemptCount: 1 });
  expect(job.sourceAvailability).toBeUndefined(); expect(job.parsedSource).toBeDefined(); expect(hydrate).not.toHaveBeenCalled();
  fs.unlinkSync(file); controlJob(store, id, 'generateWiki', controllers); await run();
  expect(check).toHaveBeenCalledTimes(3); expect(hydrate).toHaveBeenCalledTimes(1);
  expect(Object.keys(store.load().jobs)).toEqual([id]); expect(library.list()).toHaveLength(1);
});

it('reuses existing Wiki before metadata checks even when the source is gone', async () => {
  const entry = library.putNew({ id: 'old', collection: 'work', title: '保留', content: '原有内容', summary: '',
    tags: ['人工标签'], links: [], source: { type: 'file', value: file }, updated: '2026-01-01' });
  const wikiFile = path.join(library.getWikiRoot(), entry.wikiPath!);
  const before = fs.readFileSync(wikiFile); fs.unlinkSync(file); await run();
  expect(store.load().jobs[id].status).toBe('completed'); expect(check).not.toHaveBeenCalled();
  expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(wikiFile)).toEqual(before);
});

it.each(['unavailable', 'throws'])('stops for review on %s metadata and preserves the retry budget', async failure => {
  if (failure === 'throws') check.mockRejectedValue(new Error('private OS details'));
  else check.mockResolvedValue({ state: 'unavailable', reason: '请检查下载权限' });
  await run(); expect(store.load().jobs[id]).toMatchObject({ status: 'needs_attention', attempts: 0, attemptCount: 0 });
  expect(store.load().jobs[id].lastError).not.toContain('private'); expect(hydrate).not.toHaveBeenCalled();
  controlJob(store, id, 'confirmRetry', controllers); check.mockResolvedValue({ state: 'ready' }); await run();
  expect(store.load().jobs[id].status).toBe('completed'); expect(store.load().jobs[id].sourceAvailability).toBeUndefined();
});

it('supports pause, resume and cancel while waiting without losing local data', async () => {
  await run(); controlJob(store, id, 'pause', controllers); await run(); expect(check).toHaveBeenCalledTimes(1);
  controlJob(store, id, 'resume', controllers); await run(); expect(check).toHaveBeenCalledTimes(2);
  controlJob(store, id, 'cancel', controllers); await run(); expect(check).toHaveBeenCalledTimes(2);
  expect(store.load().jobs[id].status).toBe('cancelled'); expect(fs.readFileSync(file, 'utf8')).toBe('已经完整下载的原文');
});

it('does not read or publish late metadata after cancellation', async () => {
  check.mockImplementation(async () => { controlJob(store, id, 'cancel', controllers); return { state: 'ready' }; });
  await run(); expect(store.load().jobs[id]).toMatchObject({ status: 'cancelled', attempts: 0 });
  expect(store.load().jobs[id].parsedSource).toBeUndefined(); expect(hydrate).not.toHaveBeenCalled();
  expect(fs.readdirSync(library.getWikiRoot())).toEqual([]);
});

it.each(['waiting_download', 'downloading', 'unavailable'] as const)('handles %s at the content read even after an earlier ready check', async state => {
  check.mockResolvedValue({ state: 'ready' }); fs.unlinkSync(file);
  const read = vi.fn(async () => state === 'unavailable' ? { state, reason: '原文已被替换' } : { state });
  await run({ readSourceBytes: read });
  expect(read).toHaveBeenCalledOnce(); expect(store.load().jobs[id]).toMatchObject({
    status: state === 'unavailable' ? 'needs_attention' : 'pending', attempts: 0, attemptCount: 0, sourceAvailability: { state } });
  expect(store.load().jobs[id].parsedSource).toBeUndefined(); expect(fs.readdirSync(library.getWikiRoot())).toEqual([]);
  expect(hydrate).not.toHaveBeenCalled();
});

it('uses the complete hosted read once and then preserves its text for explicit generation after source loss', async () => {
  check.mockResolvedValue({ state: 'ready' }); fs.unlinkSync(file);
  const bytes = Buffer.from('协调读取的完整原文，包含碧玉桥'); const read = vi.fn(async () => ({ state: 'ready' as const, bytes }));
  await run({ readSourceBytes: read });
  const parsed = store.load().jobs[id].parsedSource!;
  expect(fs.readFileSync(parsed.cachePath)).toEqual(bytes); expect(hydrate).not.toHaveBeenCalled();
  controlJob(store, id, 'generateWiki', controllers); await run({ readSourceBytes: read });
  expect(read).toHaveBeenCalledOnce(); expect(check).toHaveBeenCalledOnce();
  expect(hydrate).toHaveBeenCalledOnce(); expect(hydrate.mock.calls[0][0].rawContent).toBe(bytes.toString());
  expect(library.list()).toHaveLength(1);
});

it('rejects a late complete body after cancellation without persisting a sidecar or calling a model', async () => {
  check.mockResolvedValue({ state: 'ready' });
  await run({ readSourceBytes: async () => {
    controlJob(store, id, 'cancel', controllers); return { state: 'ready', bytes: Buffer.from('late body') };
  } });
  expect(store.load().jobs[id]).toMatchObject({ status: 'cancelled', attempts: 0 });
  expect(store.load().jobs[id].parsedSource).toBeUndefined(); expect(fs.readdirSync(library.getWikiRoot())).toEqual([]);
  expect(hydrate).not.toHaveBeenCalled();
});

it('does not invoke the hosted source reader when an old Wiki already exists', async () => {
  library.putNew({ id: 'old', collection: 'work', title: '保留', content: '原文失联时仍可读', summary: '',
    tags: [], links: [], source: { type: 'file', value: file }, updated: '2026-01-01' });
  fs.unlinkSync(file); const read = vi.fn(); await run({ readSourceBytes: read });
  expect(read).not.toHaveBeenCalled(); expect(check).not.toHaveBeenCalled(); expect(hydrate).not.toHaveBeenCalled();
  expect(store.load().jobs[id].status).toBe('completed');
});
