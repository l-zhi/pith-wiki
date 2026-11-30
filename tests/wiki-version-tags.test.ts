import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { buildConverterPipeline } from '../src/wiki/converters/index.js';
import { enqueueWikiVersion, previewWikiVersion } from '../src/wiki/versions.js';
import { readWikiDraft, saveWikiDraft } from '../src/wiki/edit.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';

let root: string, library: LibraryService, queue: QueueStore, wikiPath: string;
let hydrate: ReturnType<typeof vi.fn>;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-version-tags-')));
  fs.mkdirSync(path.join(root, 'wiki')); fs.mkdirSync(path.join(root, 'logs'));
  library = new LibraryService(path.join(root, 'wiki'), { persist: false }); queue = new QueueStore(path.join(root, 'queue.json'));
  wikiPath = library.putNew({ id: 'old', collection: 'work', title: 'Old note', tags: ['keep', 'remove'], links: [],
    content: 'Original body', source: { type: 'inline' }, updated: '2020-01-01' }).wikiPath!;
  hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'generated', collection: input.collectionId, title: 'Generated',
    tags: ['remove', 'model'], links: [], content: 'Generated body', source: input.source, updated: '2026-01-01' }));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
async function enqueue() {
  const ctx = { library, queue, converters: buildConverterPipeline({ wikiRoot: library.getWikiRoot(), cacheConverted: false }).registry,
    safety: { workspaceRoot: root, wikiRoot: library.getWikiRoot(), maxPayloadBytes: 10_000, readOnly: false } };
  const preview = await previewWikiVersion(ctx, wikiPath, 'wiki');
  return enqueueWikiVersion(ctx, { requestId: randomUUID(), wikiPath, sourceMode: 'wiki',
    wikiRevision: preview.wikiRevision, sourceRevision: preview.sourceRevision, allowTruncation: false });
}
const run = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService, concurrency: 1,
  maxAttempts: 3, backoffMs: [0], signal: new AbortController().signal, logDir: path.join(root, 'logs'), log: () => {} });
const editTags = () => saveWikiDraft(library, { ...readWikiDraft(library, wikiPath), tags: ['keep', 'manual'] });

it('stops a queued stale-tag request before any model call and allows a fresh explicit request', async () => {
  const job = await enqueue(); editTags(); const current = fs.readFileSync(path.join(library.getWikiRoot(), wikiPath));
  expect(await run()).toEqual({ ok: 0, dead: 1, cancelled: 0 });
  expect(hydrate).not.toHaveBeenCalled();
  expect(queue.load().jobs[job.jobId!]).toMatchObject({ status: 'dead', attempts: 1, lastError: expect.stringContaining('标签已变化') });
  expect(library.list()).toHaveLength(1);
  // A manual retry still cannot replay the outdated tags or spend model calls.
  queue.mutate(state => { state.jobs[job.jobId!].status = 'pending'; });
  await run(); expect(hydrate).not.toHaveBeenCalled();
  const fresh = await enqueue(); expect(await run()).toEqual({ ok: 1, dead: 0, cancelled: 0 });
  expect(hydrate).toHaveBeenCalledTimes(1);
  const result = library.list().find(entry => entry.wikiPath === queue.load().jobs[fresh.jobId!].finalWikiPath)!;
  expect(result.tags).toEqual(['keep', 'manual']);
  expect(result.pithTags).toMatchObject({ legacy: ['keep'], manual: ['manual'], rejected: ['remove'] });
  expect(fs.readFileSync(path.join(library.getWikiRoot(), wikiPath))).toEqual(current);
});

it('rejects a stale result when tags change during the model request without automatic model retries', async () => {
  const job = await enqueue();
  const response = hydrate.getMockImplementation()!;
  hydrate.mockImplementationOnce(async input => { editTags(); return response(input); });
  expect(await run()).toEqual({ ok: 0, dead: 1, cancelled: 0 });
  expect(hydrate).toHaveBeenCalledTimes(1); expect(library.list()).toHaveLength(1);
  expect(readWikiDraft(library, wikiPath).tags).toEqual(['keep', 'manual']);
  expect(queue.load().jobs[job.jobId!]).toMatchObject({ status: 'dead', attempts: 1, lastError: expect.stringContaining('标签已变化') });
});

it('keeps immutable content input when only parent text changes, and reuses an already published result', async () => {
  const job = await enqueue();
  saveWikiDraft(library, { ...readWikiDraft(library, wikiPath), content: 'Later parent text' });
  expect(await run()).toEqual({ ok: 1, dead: 0, cancelled: 0 });
  expect(hydrate.mock.calls[0][0].rawContent.trim()).toBe('Original body');
  const output = queue.load().jobs[job.jobId!].finalWikiPath!;
  const bytes = fs.readFileSync(path.join(library.getWikiRoot(), output));
  editTags();
  queue.mutate(state => { state.jobs[job.jobId!].status = 'pending'; delete state.jobs[job.jobId!].finalWikiPath; delete state.jobs[job.jobId!].finalEntryId; });
  expect(await run()).toEqual({ ok: 1, dead: 0, cancelled: 0 });
  expect(hydrate).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(path.join(library.getWikiRoot(), output))).toEqual(bytes);
});

it('does not guess tag decisions when the parent can no longer be read', async () => {
  const job = await enqueue(), file = path.join(library.getWikiRoot(), wikiPath);
  const original = fs.readFileSync(file), moved = path.join(root, 'retained-parent.md');
  fs.renameSync(file, moved);
  expect(await run()).toEqual({ ok: 0, dead: 1, cancelled: 0 });
  expect(hydrate).not.toHaveBeenCalled();
  expect(queue.load().jobs[job.jobId!]).toMatchObject({ status: 'dead', attempts: 1, lastError: expect.stringContaining('父文章暂不可读取') });
  expect(fs.readFileSync(moved)).toEqual(original);
});

it('invalidates a queued snapshot when only the human confirmation changes, then inherits the new decision', async () => {
  await enqueue();
  saveWikiDraft(library, { ...readWikiDraft(library, wikiPath), tagDecisions: [{ tag: 'keep', decision: 'confirm' }] });
  expect(await run()).toEqual({ ok: 0, dead: 1, cancelled: 0 }); expect(hydrate).not.toHaveBeenCalled();
  const fresh = await enqueue(); expect(await run()).toEqual({ ok: 1, dead: 0, cancelled: 0 });
  const result = library.list().find(e => e.wikiPath === queue.load().jobs[fresh.jobId!].finalWikiPath)!;
  expect(result.pithTags).toMatchObject({ manual: ['keep'], legacy: ['remove'] });
  expect(readWikiDraft(library, result.wikiPath!).tagReview?.state).toEqual(result.pithTags);
});
