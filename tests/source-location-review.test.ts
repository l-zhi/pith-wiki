import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';
import { controlJob, reuseConfirmedSourceJobs } from '../src/wiki/queue/control.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { observeSourceLocations, sourceFileObservation, findSourceLocationCandidates, previewSourceLocation, confirmSourceLocation } from '../src/wiki/sourceLocations.js';
import { ConverterRegistry } from '../src/wiki/converters/registry.js';
import type { HydrationService } from '../src/wiki/hydration.js';
import { readTaskDigest } from '../desktop/src/engine/taskDashboard.js';
import { wikiIngestTool } from '../src/tools/wiki_ingest.js';
import type { ToolContext } from '../src/tools/index.js';

let dir: string, root: string, old: string, target: string, wiki: string, original: Buffer, library: LibraryService, store: QueueStore;
let hydrate: ReturnType<typeof vi.fn>;
const safety = () => ({ workspaceRoot: dir, wikiRoot: root, readOnly: false, maxPayloadBytes: 1024 });
const current = () => Object.values(store.load().jobs).find(job => job.file === target)!;
const run = (registry?: ConverterRegistry) => runQueue({ store, library: new LibraryService(root, { persist: false }),
  hydrator: { hydrate } as unknown as HydrationService, converterRegistry: registry, concurrency: 1, maxAttempts: 1,
  backoffMs: [1], logDir: path.join(dir, 'logs'), signal: new AbortController().signal, log: () => {} });
const enqueue = () => enqueueFromWatch(store, target, 'new', 'add');
const ingest = (signal?: AbortSignal) => wikiIngestTool.handler({ collection: 'new', source_type: 'file',
  source_value: target, raw_content: 'original content', auto_link: false }, {
  library, hydrator: { hydrate }, config: { ...safety(), queueStatePath: path.join(dir, 'queue.json'), maxToolPayloadBytes: 1024 }, signal,
} as unknown as ToolContext);
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-review-')));
  root = path.join(dir, 'wiki'); old = path.join(dir, 'original.md'); target = path.join(dir, 'renamed.md');
  wiki = path.join(root, 'work/legacy.md'); fs.mkdirSync(path.dirname(wiki), { recursive: true });
  fs.writeFileSync(old, 'original content');
  fs.writeFileSync(wiki, `---\nid: old\ntitle: 旧文章\ncustom: keep\nsource:\n  type: file\n  value: ${JSON.stringify(old)}\n---\nPreserved Wiki\n`);
  original = fs.readFileSync(wiki); library = new LibraryService(root, { persist: false }); store = new QueueStore(path.join(dir, 'queue.json'));
  hydrate = vi.fn(async input => ({ id: 'independent', collection: input.collectionId, title: 'Independent', content: input.rawContent,
    source: input.source, summary: '', tags: [], links: [], updated: new Date().toISOString() }));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
async function holdRename() {
  observeSourceLocations(library, safety()); fs.renameSync(old, target); enqueue(); await run();
  expect(current().status).toBe('needs_attention');
}

it('blocks direct chat ingestion of an observed rename and reuses the explicitly confirmed Wiki', async () => {
  observeSourceLocations(library, safety()); fs.renameSync(old, target);
  await expect(ingest()).rejects.toThrow('核对'); expect(hydrate).not.toHaveBeenCalled();
  const preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  confirmSourceLocation(library, { wikiPath: preview.wikiPath, target, revision: preview.revision }, safety());
  expect(await ingest()).toMatchObject({ ok: true, reused: true, id: 'old' });
  expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(wiki)).toEqual(original);
});

it('blocks direct chat ingestion when the queue has a hash-based source review without identity observations', async () => {
  fs.copyFileSync(old, target); fs.unlinkSync(old);
  store.mutate(state => { state.jobs.review = { id: 'review', file: target, collection: 'new', force: false,
    status: 'needs_attention', attempts: 0, enqueuedAt: '2026-11-11',
    sourceLocationReview: { wikiPaths: ['work/legacy.md'], revision: sourceFileObservation(target)!.revision } }; });
  await expect(ingest()).rejects.toThrow('核对'); expect(hydrate).not.toHaveBeenCalled();
  expect(fs.readFileSync(wiki)).toEqual(original);
});

it('does not commit a late direct-ingest model response after cancellation', async () => {
  fs.writeFileSync(target, 'independent'); const abort = new AbortController();
  const originalHydrate = hydrate.getMockImplementation()!;
  hydrate.mockImplementation(async input => { abort.abort(); return originalHydrate(input); });
  await expect(ingest(abort.signal)).rejects.toThrow();
  expect(hydrate).toHaveBeenCalledOnce(); expect(library.list()).toHaveLength(1);
  expect(fs.readFileSync(wiki)).toEqual(original);
});

it('observes metadata only, keeps a stable identity without history growth, and respects read authorization', () => {
  const read = fs.readFileSync.bind(fs);
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === old) throw new Error('must not read original body');
    return (read as (...args: unknown[]) => unknown)(file, ...args);
  }) as typeof fs.readFileSync);
  observeSourceLocations(library, { ...safety(), workspaceRoot: root });
  expect(fs.existsSync(path.join(root, '.source-locations.json'))).toBe(false);
  observeSourceLocations(library, safety()); const ledger = path.join(root, '.source-locations.json'), before = fs.readFileSync(ledger);
  fs.writeFileSync(old, 'changed contents, same file'); observeSourceLocations(library, safety());
  expect(fs.readFileSync(ledger)).toEqual(before); expect(fs.existsSync(ledger + '.history')).toBe(false);
  expect(fs.readFileSync(wiki)).toEqual(original);
});

it('holds a real rename before conversion/model calls, survives restart, and prevents generic retry bypass', async () => {
  await holdRename();
  const job = current();
  expect(job).toMatchObject({ attempts: 0, attemptCount: 0, sourceLocationReview: { wikiPaths: ['work/legacy.md'] } });
  expect(job.parsedSource).toBeUndefined(); expect(job.sourceAvailability).toBeUndefined();
  expect(() => controlJob(store, job.id, 'confirmRetry', new Map())).toThrow('先核对');
  await run(); expect(current().status).toBe('needs_attention'); expect(hydrate).not.toHaveBeenCalled();
  const digest = readTaskDigest(store, library, 'self');
  expect(digest.jobs?.[0].sourceLocationReview?.candidates).toEqual([{ id: 'old', title: '旧文章', collection: 'work', wikiPath: 'work/legacy.md' }]);
  expect(fs.readFileSync(wiki)).toEqual(original);
});

it('recovers a confirmed location after an interrupted queue update and preserves the explicitly chosen legacy version', async () => {
  const second = path.join(root, 'archive/other.md'); fs.mkdirSync(path.dirname(second)); fs.copyFileSync(wiki, second);
  await holdRename();
  const preview = previewSourceLocation(library, 'archive/other.md', target, safety());
  confirmSourceLocation(library, { wikiPath: preview.wikiPath, target, revision: preview.revision }, safety());
  // Simulate exiting after location commit but before the separate queue mutation.
  expect(current().status).toBe('needs_attention'); await run();
  expect(current()).toMatchObject({ status: 'completed', finalEntryId: 'old', finalWikiPath: 'archive/other.md', attempts: 0 });
  expect(current().sourceLocationReview).toBeUndefined(); expect(hydrate).not.toHaveBeenCalled();
  expect(fs.readFileSync(wiki)).toEqual(original); expect(fs.readFileSync(second)).toEqual(original);
});

it('treats an identical copy with an existing original as independent, without merging or changing old Wiki', async () => {
  observeSourceLocations(library, safety()); fs.copyFileSync(old, target); enqueue(); await run();
  expect(current()).toMatchObject({ status: 'completed', finalEntryId: 'independent' }); expect(hydrate).toHaveBeenCalledOnce();
  expect(fs.readFileSync(wiki)).toEqual(original); expect(library.findBySource({ type: 'file', value: old })!.id).toBe('old');
});

it('uses an existing raw-byte receipt to hold a different-inode candidate, without claiming it is a move', async () => {
  const sourceHash = createHash('sha256').update(fs.readFileSync(old)).digest('hex');
  store.mutate(state => { state.jobs.legacy = { id: 'legacy', file: old, collection: 'work', force: false, status: 'completed', attempts: 0,
    enqueuedAt: '2020-01-01', finalEntryId: 'old', finalWikiPath: 'work/legacy.md',
    parsedSource: { sourceHash, contentHash: sourceHash, cachePath: path.join(root, 'work/.cache/missing.md'), convertedBy: 'markdown-passthrough', parsedAt: '2020-01-01' } }; });
  fs.copyFileSync(old, target); expect(fs.statSync(target).ino).not.toBe(fs.statSync(old).ino); fs.unlinkSync(old);
  enqueue(); await run();
  expect(current()).toMatchObject({ status: 'needs_attention', sourceLocationReview: { wikiPaths: ['work/legacy.md'] } });
  expect(current().parsedSource).toBeUndefined(); expect(hydrate).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(root, '.source-locations.json'))).toBe(false);
});

it('continues as an independent source only after explicit confirmation, preserving both results', async () => {
  await holdRename(); const job = current();
  controlJob(store, job.id, 'confirmIndependent', new Map(), job.sourceLocationReview!.revision); await run();
  expect(hydrate).toHaveBeenCalledOnce(); expect(current()).toMatchObject({ status: 'completed', finalEntryId: 'independent' });
  expect(current().sourceLocationReview).toBeUndefined(); expect(fs.readFileSync(wiki)).toEqual(original);
  expect(new LibraryService(root, { persist: false }).list()).toHaveLength(2);
});

it('rejects a stale independent decision and permits a new explicit decision after refreshing the review', async () => {
  await holdRename(); const job = current(), revision = job.sourceLocationReview!.revision;
  fs.appendFileSync(target, ' changed');
  expect(() => controlJob(store, job.id, 'confirmIndependent', new Map(), revision)).toThrow('已变化');
  controlJob(store, job.id, 'refreshLocation', new Map());
  expect(current().sourceLocationReview!.revision).not.toBe(revision);
  controlJob(store, job.id, 'confirmIndependent', new Map(), current().sourceLocationReview!.revision); await run();
  expect(current().status).toBe('completed'); expect(hydrate).toHaveBeenCalledOnce();
});

it('retains an independence decision with collected text for later explicit Wiki generation while the original is offline', async () => {
  observeSourceLocations(library, safety()); fs.renameSync(old, target);
  enqueueFromWatch(store, target, 'new', 'add', undefined, 'source'); await run();
  let job = current(); expect(job.status).toBe('needs_attention');
  controlJob(store, job.id, 'confirmIndependent', new Map(), job.sourceLocationReview!.revision); await run();
  job = current(); expect(job.status).toBe('completed'); expect(job.finalEntryId).toBeUndefined(); expect(hydrate).not.toHaveBeenCalled();
  expect(job.sourceLocationAcceptedHash).toBe(job.parsedSource!.sourceHash);
  fs.unlinkSync(target);
  controlJob(store, job.id, 'generateWiki', new Map()); await run();
  expect(current()).toMatchObject({ status: 'completed', finalEntryId: 'independent' });
  expect(hydrate).toHaveBeenCalledOnce(); expect(hydrate.mock.calls[0][0].rawContent).toBe('original content');
  expect(fs.readFileSync(wiki)).toEqual(original);
});

it('holds again if an accepted file changes before processing, even when the original candidate hash no longer matches', async () => {
  await holdRename(); const job = current();
  controlJob(store, job.id, 'confirmIndependent', new Map(), job.sourceLocationReview!.revision);
  fs.appendFileSync(target, ' changed after approval'); await run();
  expect(current().status).toBe('needs_attention'); expect(hydrate).not.toHaveBeenCalled();
  expect(() => controlJob(store, job.id, 'confirmRetry', new Map())).toThrow('先核对');
  expect(current().sourceLocationReview!.revision).not.toBe(job.sourceLocationReview!.revision);
});

it('does not infer identity from an inode alone when birth time differs', () => {
  observeSourceLocations(library, safety());
  const ledger = path.join(root, '.source-locations.json'), data = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  data.observations[old].birthtimeNs = (BigInt(data.observations[old].birthtimeNs) + 1n).toString(); fs.writeFileSync(ledger, JSON.stringify(data));
  fs.renameSync(old, target); expect(findSourceLocationCandidates(library, target)).toBeUndefined();
  expect(sourceFileObservation(target)).toBeDefined();
});

it('discards a late model result if the user confirms the source location while hydration is running', async () => {
  fs.copyFileSync(old, target); enqueue();
  const originalHydrate = hydrate.getMockImplementation()!;
  let finish!: () => void;
  hydrate.mockImplementation(input => new Promise(resolve => { finish = async () => resolve(await originalHydrate(input)); }));
  const work = run();
  await vi.waitFor(() => expect(hydrate).toHaveBeenCalledOnce());
  fs.unlinkSync(old);
  const preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  confirmSourceLocation(library, { wikiPath: preview.wikiPath, target, revision: preview.revision }, safety());
  finish(); await work;
  expect(current()).toMatchObject({ status: 'completed', finalWikiPath: 'work/legacy.md' });
  expect(new LibraryService(root, { persist: false }).list()).toHaveLength(1);
  expect(fs.readFileSync(wiki)).toEqual(original);
});

it('rechecks a newly confirmed mapping after an asynchronous converter before calling a model', async () => {
  fs.copyFileSync(old, target); enqueue();
  let finish!: () => void;
  const convert = vi.fn(() => new Promise<{ content: string }>(resolve => { finish = () => resolve({ content: 'original content' }); }));
  const registry = new ConverterRegistry(); registry.register({ name: 'held', version: '1', extensions: ['.md'], convert });
  const work = run(registry);
  await vi.waitFor(() => expect(convert).toHaveBeenCalledOnce());
  fs.unlinkSync(old);
  const preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  confirmSourceLocation(library, { wikiPath: preview.wikiPath, target, revision: preview.revision }, safety());
  expect(reuseConfirmedSourceJobs(store, library).size).toBe(0); // Running attempts settle themselves.
  finish(); await work;
  expect(current()).toMatchObject({ status: 'completed', finalWikiPath: 'work/legacy.md' });
  expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(wiki)).toEqual(original);
});
