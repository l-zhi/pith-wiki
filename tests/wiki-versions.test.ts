import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { processJob } from '../src/wiki/queue/processJob.js';
import { buildConverterPipeline } from '../src/wiki/converters/index.js';
import { enqueueWikiVersion, previewWikiVersion, readWikiVersionSnapshot, type WikiVersionRequest } from '../src/wiki/versions.js';
import { readWikiDraft, saveWikiDraft } from '../src/wiki/edit.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';
import { readEntrySource } from '../desktop/src/engine/libraryRead.js';

let dir: string, library: LibraryService, queue: QueueStore, source: string, wikiPath: string;
let hydrate: ReturnType<typeof vi.fn>;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-wiki-versions-')));
  fs.mkdirSync(path.join(dir, 'wiki')); fs.mkdirSync(path.join(dir, 'logs'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false }); queue = new QueueStore(path.join(dir, 'queue.json'));
  source = path.join(dir, 'source.md'); fs.writeFileSync(source, '---\noriginal: keep\n---\n原文正文');
  const entry = library.putNew({ id: 'existing', collection: '旧集合', subpath: '专题', title: '旧文章', tags: ['手工标签'],
    links: ['other'], content: '不能覆盖的旧内容', summary: '旧摘要', source: { type: 'file', value: source }, updated: '2020-01-01T00:00:00Z' });
  wikiPath = entry.wikiPath!;
  hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'existing', collection: input.collectionId, title: '新的整理', tags: ['模型标签'], links: [],
    content: '新正文', summary: '新摘要', source: input.source, updated: new Date().toISOString() }));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const ctx = () => ({ library, queue, converters: buildConverterPipeline({ wikiRoot: library.getWikiRoot(), cacheConverted: false }).registry,
  safety: { workspaceRoot: dir, wikiRoot: library.getWikiRoot(), maxPayloadBytes: 10_000, readOnly: false } });
const request = async (sourceMode: WikiVersionRequest['sourceMode'] = 'source'): Promise<WikiVersionRequest> => {
  const preview = await previewWikiVersion(ctx(), wikiPath, sourceMode);
  return { requestId: randomUUID(), wikiPath, wikiRevision: preview.wikiRevision, sourceMode, sourceRevision: preview.sourceRevision, allowTruncation: false };
};
const run = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService, concurrency: 1,
  maxAttempts: 1, backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });

it('generates a separate version from exact captured source and retains old Wiki bytes, links and tags', async () => {
  const before = fs.readFileSync(path.join(library.getWikiRoot(), wikiPath)); const original = fs.readFileSync(source);
  const input = await request(); const result = await enqueueWikiVersion(ctx(), input);
  expect(result.status).toBe('queued'); expect(library.list()).toHaveLength(1);
  const job = queue.load().jobs[result.jobId!];
  expect(readWikiVersionSnapshot(library.getWikiRoot(), job.file!, job.wikiVersion!).content).toBe(original.toString());
  fs.writeFileSync(source, '后续原文变化不影响已提交请求');
  expect(await run()).toEqual({ ok: 1, dead: 0, cancelled: 0 });
  expect(hydrate).toHaveBeenCalledTimes(1);
  expect(hydrate.mock.calls[0][0]).toMatchObject({ rawContent: original.toString(), filenameHint: '旧文章' });
  const entry = library.list().find(e => e.wikiPath !== wikiPath)!;
  expect(entry).toMatchObject({ id: `version-${input.requestId}`, collection: '旧集合', subpath: '专题', tags: ['手工标签'],
    content: '新正文', versionOf: { wikiPath, revision: input.wikiRevision }, source: { value: job.file } });
  expect(fs.readFileSync(path.join(library.getWikiRoot(), wikiPath))).toEqual(before);
  expect(readEntrySource(entry, ctx().safety)).toMatchObject({ available: true, text: original.toString(), truncated: false });
  library = new LibraryService(library.getWikiRoot(), { persist: false });
  expect(library.list().find(e => e.id === entry.id)?.versionOf).toEqual(entry.versionOf);
});

it('previews the captured original again when generating a successor of an earlier version', async () => {
  const first = await enqueueWikiVersion(ctx(), await request()); await run();
  const nextPath = queue.load().jobs[first.jobId!].finalWikiPath!;
  const preview = await previewWikiVersion(ctx(), nextPath, 'source');
  expect(preview.excerpt).toBe(fs.readFileSync(source, 'utf8'));
  expect(preview.sourceLabel).toBe('上次整理所用的原文快照');
});

it('uses physical Wiki identity when legacy files share the same ID', async () => {
  const old = library.list()[0];
  library.putNew({ ...old, collection: '另一个集合', title: '另一个标题', tags: ['另一个标签'], wikiPath: undefined });
  const input = await request('wiki'); const result = await enqueueWikiVersion(ctx(), input); await run();
  const output = library.list().find(e => e.wikiPath === queue.load().jobs[result.jobId!].finalWikiPath)!;
  expect(output.tags).toEqual(['手工标签']); expect(output.versionOf?.wikiPath).toBe(wikiPath);
  expect(library.list()).toHaveLength(3);
});

it('rechecks source bytes after asynchronous conversion and does not submit an obsolete preview', async () => {
  const html = path.join(dir, 'original.html'); fs.writeFileSync(html, '<p>before</p>');
  library.put({ ...library.list()[0], source: { type: 'file', value: html } });
  const context = ctx();
  context.converters.register({ name: 'fixture-html', version: '1', extensions: ['.html'], priority: 100,
    async convert() { await Promise.resolve(); fs.writeFileSync(html, '<p>changed</p>'); return { content: 'before' }; } });
  await expect(previewWikiVersion(context, wikiPath, 'source')).rejects.toThrow('source_changed');
  expect(fs.existsSync(queue.path)).toBe(false); expect(hydrate).not.toHaveBeenCalled();
});

it('rejects replacement of the hidden source directory by a symlink', async () => {
  const input = await request(); const outside = path.join(dir, 'elsewhere'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(library.getWikiRoot(), '.sources'));
  await expect(enqueueWikiVersion(ctx(), input)).rejects.toThrow('unsafe_path');
  expect(fs.readdirSync(outside)).toEqual([]); expect(fs.existsSync(queue.path)).toBe(false);
});

it('keeps legacy documents readable when unrelated metadata already used the versionOf key', () => {
  const file = path.join(library.getWikiRoot(), '旧集合', 'legacy-metadata.md');
  const raw = '---\nid: legacy-metadata\nversionOf: user-defined-value\n---\n旧正文\n'; fs.writeFileSync(file, raw);
  library.rebuildIndex();
  expect(library.get('legacy-metadata')?.content).toBe('旧正文'); expect(fs.readFileSync(file, 'utf8')).toBe(raw);
});

it('replays a completed request after restart and source removal without a second model call or changing task state', async () => {
  const input = await request(); const first = await enqueueWikiVersion(ctx(), input); await run();
  const before = queue.load().jobs[first.jobId!]; fs.unlinkSync(source);
  library = new LibraryService(library.getWikiRoot(), { persist: false }); queue = new QueueStore(queue.path);
  const draft = readWikiDraft(library, wikiPath); saveWikiDraft(library, { ...draft, content: '后来手动编辑' });
  expect(await enqueueWikiVersion(ctx(), input)).toMatchObject({ status: 'reused', jobId: first.jobId, wikiPath: before.finalWikiPath });
  expect(queue.load().jobs[first.jobId!]).toEqual(before); await run(); expect(hydrate).toHaveBeenCalledTimes(1);
  await expect(enqueueWikiVersion(ctx(), { ...input, allowTruncation: true })).rejects.toThrow('request_conflict');
});

it.each(['paused', 'cancelled', 'dead', 'needs_attention'] as const)('retrying admission preserves a %s task', async status => {
  const input = await request(); const first = await enqueueWikiVersion(ctx(), input);
  queue.mutate(s => { s.jobs[first.jobId!].status = status; s.jobs[first.jobId!].lastError = 'keep'; });
  const before = queue.load().jobs[first.jobId!];
  expect((await enqueueWikiVersion(ctx(), input)).status).toBe('reused'); expect(queue.load().jobs[first.jobId!]).toEqual(before);
});

it('rejects a changed original or Wiki after preview without staging or model calls', async () => {
  const input = await request(); fs.writeFileSync(source, 'changed');
  await expect(enqueueWikiVersion(ctx(), input)).rejects.toThrow('source_changed');
  const next = await request(); saveWikiDraft(library, { ...readWikiDraft(library, wikiPath), title: 'changed' });
  await expect(enqueueWikiVersion(ctx(), next)).rejects.toThrow('wiki_changed');
  expect(fs.existsSync(queue.path)).toBe(false); expect(fs.existsSync(path.join(library.getWikiRoot(), '.sources'))).toBe(false);
});

it('requires explicit truncation consent and keeps the entire source snapshot', async () => {
  const original = '长'.repeat(70_000); fs.writeFileSync(source, original);
  const preview = await previewWikiVersion(ctx(), wikiPath, 'source'); expect(preview).toMatchObject({ truncated: true, characters: 70_000 });
  const input = await request(); await expect(enqueueWikiVersion(ctx(), input)).rejects.toThrow('truncation_required');
  const result = await enqueueWikiVersion(ctx(), { ...input, allowTruncation: true }); const job = queue.load().jobs[result.jobId!];
  expect(readWikiVersionSnapshot(library.getWikiRoot(), job.file!, job.wikiVersion!).content).toBe(original);
});

it('uses cache or Wiki only on explicit selection and fails missing original without falling back', async () => {
  const cache = path.join(dir, 'sidecar.md'); fs.writeFileSync(cache, '保留的文本');
  const old = library.list()[0]; library.put({ ...old, source: { ...old.source, cachePath: cache } }); fs.unlinkSync(source);
  await expect(previewWikiVersion(ctx(), wikiPath, 'source')).rejects.toThrow('missing_source');
  expect(await previewWikiVersion(ctx(), wikiPath, 'cache')).toMatchObject({ excerpt: '保留的文本' });
  expect(await previewWikiVersion(ctx(), wikiPath, 'wiki')).toMatchObject({ excerpt: expect.stringContaining('不能覆盖的旧内容') });
});

it('fails closed on modified snapshots before hydration and after hydration', async () => {
  const first = await enqueueWikiVersion(ctx(), await request()); const job = queue.load().jobs[first.jobId!];
  const raw = fs.readFileSync(job.file!); fs.appendFileSync(job.file!, 'tampered');
  expect((await run()).dead).toBe(1); expect(hydrate).not.toHaveBeenCalled(); expect(library.list()).toHaveLength(1);
  fs.writeFileSync(job.file!, raw);
  const next = await enqueueWikiVersion(ctx(), await request()); const nextJob = queue.load().jobs[next.jobId!];
  hydrate.mockImplementationOnce(async (input: HydrateInput) => {
    fs.appendFileSync(nextJob.file!, 'changed during model call');
    return { id: 'new', collection: input.collectionId, title: 'new', content: 'new', summary: '', tags: [], links: [], source: input.source, updated: new Date().toISOString() };
  });
  expect((await run()).dead).toBe(1); expect(library.list()).toHaveLength(1);
});

it('recovers an already-published Wiki after an interrupted queue completion without calling the model again', async () => {
  const result = await enqueueWikiVersion(ctx(), await request()); const job = queue.load().jobs[result.jobId!];
  const processed = await processJob(job.file!, { collection: job.collection, subpath: job.subpath, force: false, wikiVersion: job.wikiVersion,
    library, hydrator: { hydrate } as unknown as HydrationService, existingEntries: library.list(), existingPaths: new Set(), claimedIds: new Set() });
  expect(processed.status).toBe('ok'); expect(queue.load().jobs[job.id].status).toBe('pending');
  await run(); expect(hydrate).toHaveBeenCalledTimes(1); expect(library.list()).toHaveLength(2);
  expect(queue.load().jobs[job.id]).toMatchObject({ status: 'completed', finalWikiPath: processed.wikiPath });
});

it('recovers a source staged before a failed queue commit with original request content', async () => {
  const input = await request(); const mutate = vi.spyOn(queue, 'mutate');
  // Let the callback publish its immutable source, then fail before the state file write.
  mutate.mockImplementationOnce(fn => { fn(queue.load()); throw new Error('disk full'); });
  await expect(enqueueWikiVersion(ctx(), input)).rejects.toThrow('disk full'); mutate.mockRestore();
  fs.writeFileSync(source, 'changed after staging');
  expect((await enqueueWikiVersion(ctx(), input)).status).toBe('queued'); await run();
  expect(hydrate.mock.calls[0][0].rawContent).toContain('原文正文');
});

it('does not publish a result after cancellation while the model finishes late', async () => {
  const result = await enqueueWikiVersion(ctx(), await request()); const job = queue.load().jobs[result.jobId!]; const controller = new AbortController();
  hydrate.mockImplementationOnce(async (input: HydrateInput) => {
    controller.abort(); return { id: 'new', collection: input.collectionId, title: 'new', content: 'new', summary: '', tags: [], links: [], source: input.source, updated: new Date().toISOString() };
  });
  await expect(processJob(job.file!, { collection: job.collection, subpath: job.subpath, force: false, wikiVersion: job.wikiVersion,
    library, hydrator: { hydrate } as unknown as HydrationService, existingEntries: library.list(), existingPaths: new Set(), claimedIds: new Set(), signal: controller.signal })).rejects.toThrow();
  expect(library.list()).toHaveLength(1);
});

it('rejects read-only admission, invalid UTF-8 and paths outside authorized roots', async () => {
  const input = await request(); const context = ctx(); context.safety.readOnly = true;
  await expect(enqueueWikiVersion(context, input)).rejects.toThrow('read_only');
  fs.writeFileSync(source, Buffer.from([0xff])); await expect(previewWikiVersion(ctx(), wikiPath, 'source')).rejects.toThrow('invalid_text');
  library.put({ ...library.list()[0], source: { type: 'file', value: '/etc/passwd' } });
  await expect(previewWikiVersion(ctx(), wikiPath, 'source')).rejects.toThrow('sandbox'); expect(fs.existsSync(queue.path)).toBe(false);
});
