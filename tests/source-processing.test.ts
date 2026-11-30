import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';
import { enqueueFromWatch, initialScanEnqueue, resolveWatchTarget } from '../src/wiki/queue/watcher.js';
import { listSourceDocuments, readSourceDocument, searchSourceDocuments } from '../src/wiki/sourceDocuments.js';
import { ConverterRegistry } from '../src/wiki/converters/registry.js';

let dir: string, library: LibraryService, queue: QueueStore, file: string;
let hydrate: ReturnType<typeof vi.fn>;
const running = new Map<string, AbortController>();
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-processing-')));
  fs.mkdirSync(path.join(dir, 'wiki')); fs.mkdirSync(path.join(dir, 'notes')); fs.mkdirSync(path.join(dir, 'logs'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false }); queue = new QueueStore(path.join(dir, 'queue.json'));
  file = path.join(dir, 'notes/source.md'); fs.writeFileSync(file, '# 保存的原文\n\n只出现一次的碧玉桥');
  hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'generated', collection: input.collectionId, title: '整理结果',
    content: '生成的 Wiki', summary: '', tags: [], links: [], source: input.source, updated: '2026-11-11T00:00:00Z' }));
});
afterEach(() => { running.clear(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
function admit(processing: 'source' | 'wiki' = 'source') {
  enqueueFromWatch(queue, file, 'work', 'add', undefined, processing);
  return Object.values(queue.load().jobs).find(j => j.file === file)!;
}
const run = (extra: Partial<Parameters<typeof runQueue>[0]> = {}) => runQueue({ store: queue, library,
  hydrator: { hydrate } as unknown as HydrationService, runningControllers: running, concurrency: 1, maxAttempts: 1,
  backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {}, ...extra });
const control = (id: string, action: Parameters<typeof controlJob>[2]) => controlJob(queue, id, action, running);
const safety = () => ({ workspaceRoot: dir, wikiRoot: library.getWikiRoot(), readOnly: true, maxPayloadBytes: 10000 });

it('collects readable source without a model, survives restart and original loss, and remains searchable', async () => {
  const original = fs.readFileSync(file); const job = admit();
  expect(await run()).toEqual({ ok: 1, dead: 0, cancelled: 0 });
  const saved = queue.load().jobs[job.id];
  expect(saved).toMatchObject({ status: 'completed', processing: 'source', stage: '原文已保存，尚未生成 Wiki',
    parsedSource: { contentHash: hash(original), sourceHash: hash(original) } });
  expect(saved.finalEntryId).toBeUndefined(); expect(saved.finalWikiPath).toBeUndefined(); expect(hydrate).not.toHaveBeenCalled();
  const cache = saved.parsedSource!.cachePath; expect(fs.readFileSync(cache)).toEqual(original);
  fs.unlinkSync(file); queue = new QueueStore(queue.path); library = new LibraryService(library.getWikiRoot(), { persist: false });
  const documents = listSourceDocuments(library, queue, safety());
  expect(documents).toMatchObject([{ jobId: job.id, processing: 'source', status: 'completed' }]);
  expect(readSourceDocument(documents[0], safety())).toMatchObject({ available: true, from: 'cache', text: original.toString() });
  expect(searchSourceDocuments(documents, '碧玉桥', safety()).total).toBe(1);
  expect(await run()).toEqual({ ok: 0, dead: 0, cancelled: 0 }); expect(library.list()).toEqual([]);
  expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(cache)).toEqual(original);
});

it.each(['changed', 'missing'])('generates on explicit request from the complete retained text when the original is %s', async change => {
  const original = '# 完整原文\n' + '原文'.repeat(10000) + '\n最后一句'; fs.writeFileSync(file, original);
  const job = admit(); await run(); const receipt = queue.load().jobs[job.id].parsedSource!;
  if (change === 'changed') fs.writeFileSync(file, '新的内容，未经同意不能代替原文'); else fs.unlinkSync(file);
  control(job.id, 'generateWiki'); const requested = queue.load().jobs[job.id];
  expect(requested).toMatchObject({ processing: 'wiki', status: 'pending', wikiRequestedAt: expect.any(String) });
  control(job.id, 'generateWiki'); expect(queue.load().jobs[job.id]).toEqual(requested);
  queue = new QueueStore(queue.path); await run();
  expect(hydrate).toHaveBeenCalledTimes(1); expect(hydrate.mock.calls[0][0].rawContent).toBe(original);
  expect(library.list()).toHaveLength(1); expect(library.list()[0].source).toMatchObject({ value: file, cachePath: receipt.cachePath });
  expect(queue.load().jobs[job.id].parsedSource).toEqual(receipt);
  control(job.id, 'generateWiki'); await run(); expect(hydrate).toHaveBeenCalledTimes(1);
  expect(listSourceDocuments(library, queue, safety())).toEqual([]); expect(fs.readFileSync(receipt.cachePath, 'utf8')).toBe(original);
});

it('recovers interrupted source collection by checking its receipt, without replaying parsing or requesting a Wiki', async () => {
  const job = admit(); await run(); fs.unlinkSync(file);
  queue.mutate(s => { s.jobs[job.id].status = 'running'; s.jobs[job.id].attempts = 2; delete s.jobs[job.id].completedAt; });
  expect(await run()).toEqual({ ok: 1, dead: 0, cancelled: 0 });
  expect(queue.load().jobs[job.id]).toMatchObject({ status: 'completed', attempts: 2 });
  expect(hydrate).not.toHaveBeenCalled(); expect(library.list()).toEqual([]);
});

it.each(['missing', 'changed', 'unverified'])('does not recover a %s parsed receipt as completed or generate automatically', async failure => {
  const job = admit(); await run(); const parsed = queue.load().jobs[job.id].parsedSource!;
  if (failure === 'missing') fs.unlinkSync(parsed.cachePath);
  if (failure === 'changed') fs.writeFileSync(parsed.cachePath, 'unexpected change');
  queue.mutate(s => { s.jobs[job.id].status = 'running'; if (failure === 'unverified') delete s.jobs[job.id].parsedSource!.contentHash; });
  await run(); expect(queue.load().jobs[job.id].status).toBe('needs_attention'); expect(hydrate).not.toHaveBeenCalled();
});

it.each(['missing', 'changed', 'outside', 'directory'])('refuses a %s retained source before any explicit generation model call', async failure => {
  const job = admit(); await run(); const parsed = queue.load().jobs[job.id].parsedSource!;
  control(job.id, 'generateWiki');
  if (failure === 'missing') fs.unlinkSync(parsed.cachePath);
  if (failure === 'changed') fs.writeFileSync(parsed.cachePath, 'modified');
  if (failure === 'outside') queue.mutate(s => { s.jobs[job.id].parsedSource!.cachePath = file; });
  if (failure === 'directory') { fs.unlinkSync(parsed.cachePath); fs.mkdirSync(parsed.cachePath); }
  await run(); expect(queue.load().jobs[job.id].status).toBe('dead'); expect(hydrate).not.toHaveBeenCalled(); expect(library.list()).toEqual([]);
});

it('does not publish a model result if the retained input changes during generation', async () => {
  const job = admit(); await run(); const parsed = queue.load().jobs[job.id].parsedSource!;
  const originalHydrate = hydrate.getMockImplementation()!;
  hydrate.mockImplementation(async (input: HydrateInput) => { fs.writeFileSync(parsed.cachePath, 'edited during generation'); return originalHydrate(input); });
  control(job.id, 'generateWiki'); await run();
  expect(hydrate).toHaveBeenCalledTimes(1); expect(queue.load().jobs[job.id].status).toBe('dead'); expect(library.list()).toEqual([]);
});

it('keeps retained source after cancellation and rejects a late model result', async () => {
  const job = admit(); await run(); const originalHydrate = hydrate.getMockImplementation()!;
  const parsed = queue.load().jobs[job.id].parsedSource!; const bytes = fs.readFileSync(parsed.cachePath);
  hydrate.mockImplementation(async (input: HydrateInput) => { control(job.id, 'cancel'); return originalHydrate(input); });
  control(job.id, 'generateWiki'); await run();
  expect(queue.load().jobs[job.id].status).toBe('cancelled'); expect(library.list()).toEqual([]);
  expect(fs.readFileSync(parsed.cachePath)).toEqual(bytes); expect(readSourceDocument(listSourceDocuments(library, queue, safety())[0], safety()).available).toBe(true);
});

it('requires retry after generation failure and reuses the retained text, without another collection or duplicate task', async () => {
  const job = admit(); await run(); const original = fs.readFileSync(file, 'utf8');
  const parsed = queue.load().jobs[job.id].parsedSource!;
  hydrate.mockRejectedValueOnce(new Error('temporary model failure'));
  control(job.id, 'generateWiki'); await run(); expect(queue.load().jobs[job.id].status).toBe('dead');
  control(job.id, 'generateWiki'); expect(queue.load().jobs[job.id].status).toBe('dead');
  fs.writeFileSync(file, 'changed since collection'); control(job.id, 'retry'); await run();
  expect(hydrate).toHaveBeenCalledTimes(2); expect(hydrate.mock.calls[1][0].rawContent).toBe(original);
  expect(queue.load().jobs[job.id]).toMatchObject({ status: 'completed', parsedSource: parsed });
  expect(Object.keys(queue.load().jobs)).toHaveLength(1); expect(library.list()).toHaveLength(1);
});

it('does not save a late parsing receipt after source collection is cancelled', async () => {
  const job = admit(); const registry = new ConverterRegistry();
  registry.register({ name: 'fixture', version: '1', extensions: ['.md'], convert: async () => {
    control(job.id, 'cancel'); return { content: 'late parsed text' };
  } });
  await run({ converterRegistry: registry });
  expect(queue.load().jobs[job.id]).toMatchObject({ status: 'cancelled' });
  expect(queue.load().jobs[job.id].parsedSource).toBeUndefined(); expect(hydrate).not.toHaveBeenCalled();
});

it('reuses an existing Wiki before source parsing even for old force jobs or a missing source', async () => {
  const prior = library.put({ id: 'old', collection: 'archive', title: '旧内容', summary: '', tags: ['人工标签'], links: [], content: '手动整理的正文',
    source: { type: 'file', value: file }, updated: '2020-01-01T00:00:00Z' });
  const physical = path.join(library.getWikiRoot(), prior.wikiPath!); const bytes = fs.readFileSync(physical);
  const job = admit(); queue.mutate(s => { s.jobs[job.id].force = true; }); fs.unlinkSync(file); await run();
  expect(queue.load().jobs[job.id]).toMatchObject({ status: 'completed', finalEntryId: 'old', finalWikiPath: prior.wikiPath });
  expect(() => control(job.id, 'generateWiki')).toThrow(); expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(physical)).toEqual(bytes);
});

it('snapshots the selected processing mode at admission, leaving existing and legacy jobs unchanged', async () => {
  const target = resolveWatchTarget({ path: path.join(dir, 'notes'), collection: 'work', processing: 'source' }, safety());
  await initialScanEnqueue(queue, target); const first = Object.values(queue.load().jobs)[0];
  expect(first.processing).toBe('source');
  const other = path.join(dir, 'notes/automatic.md'); fs.writeFileSync(other, '自动整理');
  await initialScanEnqueue(queue, { ...target, processing: 'wiki' });
  expect(queue.load().jobs[first.id]).toEqual(first);
  expect(Object.values(queue.load().jobs).find(j => j.file === other)?.processing).toBe('wiki');
  const legacy = path.join(dir, 'notes/legacy.md'); fs.writeFileSync(legacy, '旧配置'); enqueueFromWatch(queue, legacy, 'work', 'add');
  expect(Object.values(queue.load().jobs).find(j => j.file === legacy)?.processing).toBeUndefined();
  await run(); expect(hydrate).toHaveBeenCalledTimes(2); expect(library.list()).toHaveLength(2);
  enqueueFromWatch(queue, file, 'work', 'change', undefined, 'wiki');
  expect(queue.load().jobs[first.id]).toMatchObject({ processing: 'source', status: 'completed', sourceChangedAt: expect.any(String) });
  await run(); expect(hydrate).toHaveBeenCalledTimes(2);
});
