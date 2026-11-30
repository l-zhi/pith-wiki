import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { importWeReadNotes, importWeReadSelection, renderWeReadSource } from '../src/skills/wereadImport.js';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';
import { parseFrontmatter } from '../src/frontmatter.js';
import { WeReadClient, type WeReadNotebook, type WeReadNotes } from '../src/skills/weread.js';
import { createBackup, verifyBackup, restoreBackupCopy } from '../src/maintenance/backup.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';

let dir: string, library: LibraryService, queue: QueueStore, accountId: string;
let notebook: WeReadNotebook, notes: WeReadNotes;
let hydrate: ReturnType<typeof vi.fn>;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-weread-import-')));
  fs.mkdirSync(path.join(dir, 'wiki')); fs.mkdirSync(path.join(dir, 'logs'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false });
  queue = new QueueStore(path.join(dir, 'queue.json')); accountId = randomUUID();
  notebook = { bookId: 'book/remote-1', book: { title: '一本书', author: '作者', readerLink: 'https://weread.qq.com/web/reader/fixture' },
    noteCount: 1, reviewCount: 1, bookmarkCount: 2, totalNotes: 4 };
  notes = { bookId: notebook.bookId, chapters: [{ chapterUid: 1, title: '第一章' }],
    highlights: [{ bookId: notebook.bookId, bookmarkId: 'highlight-1', type: 1, markText: '原文内容', chapterUid: 1, createTime: 1700000000 }],
    reviews: [{ reviewId: 'review-1', content: '自己的想法', abstract: '原文内容', createTime: 1700000200 }] };
  hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'book-notes', collection: input.collectionId, title: '一本书 · 读书笔记', summary: '摘要',
    tags: ['阅读'], links: [], content: '整理后的 Wiki', source: input.source, updated: '2026-11-11T00:00:00Z' }));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const commit = (extra: Partial<Parameters<typeof importWeReadNotes>[0]> = {}) => importWeReadNotes({
  accountId, notebook, notes, collection: '微信读书', library, queue, assertCurrent: () => {}, ...extra,
});
const run = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService,
  concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });
const fileFor = (jobId: string) => queue.load().jobs[jobId].file!;

it('collects selected notes without a model and retains that decision on reimport before explicit Wiki generation', async () => {
  const { client } = gateway();
  const repeat = (processing: 'source' | 'wiki') => batch(client, { selected: [notebook.bookId], processing });
  const result = await repeat('source');
  const id = result.items[0].jobId!; expect(queue.load().jobs[id].processing).toBe('source');
  await run(); const collected = queue.load().jobs[id]; const raw = fs.readFileSync(fileFor(id));
  expect(collected).toMatchObject({ status: 'completed', processing: 'source' });
  expect(collected.finalEntryId).toBeUndefined(); expect(hydrate).not.toHaveBeenCalled();
  expect((await repeat('wiki')).items[0]).toMatchObject({ status: 'reused', jobId: id });
  expect(queue.load().jobs[id]).toEqual(collected);
  notes.reviews[0].content = '远端变化';
  expect((await repeat('wiki')).items[0]).toMatchObject({ status: 'source_changed', jobId: id });
  await run(); expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(fileFor(id))).toEqual(raw);
  controlJob(queue, id, 'generateWiki', new Map()); await run();
  expect(hydrate).toHaveBeenCalledTimes(1); expect(hydrate.mock.calls[0][0].rawContent).toBe(raw.toString());
  expect((await repeat('source')).items[0]).toMatchObject({ status: 'source_changed', jobId: id, wikiPath: library.list()[0].wikiPath });
  await run(); expect(hydrate).toHaveBeenCalledTimes(1); client.close();
});
function oldWiki(source = { type: 'url' as const, value: notebook.book.readerLink! }, id = 'old-notes') {
  return library.put({ id, collection: '原有收藏', title: '一本书 · 读书笔记', summary: '以前整理', tags: ['旧标签'], links: ['other'],
    content: '# 不能重新生成\n\n旧内容', source, updated: '2020-01-01T00:00:00Z' });
}

it('imports a complete source into the existing queue and produces one Wiki through the existing worker', async () => {
  const result = commit(); expect(result.status).toBe('queued');
  const source = fileFor(result.jobId!);
  expect(source).toMatch(/\.sources\/weread\/[0-9a-f-]+\/[0-9a-f]{64}\.md$/);
  const raw = fs.readFileSync(source, 'utf8');
  expect(parseFrontmatter(raw).data).toMatchObject({ format: 'pith-weread-notes', version: 1, accountId, bookId: notebook.bookId });
  expect(raw).toContain('原文内容'); expect(raw).toContain('自己的想法'); expect(raw).toContain('2023-11-14');
  expect(fs.statSync(source).mode & 0o777).toBe(0o600);
  expect(library.list()).toEqual([]); // Originals aren't accidentally indexed as Wiki.
  expect(await run()).toEqual({ ok: 1, dead: 0, cancelled: 0 });
  expect(hydrate).toHaveBeenCalledTimes(1);
  expect(library.list()).toHaveLength(1);
  expect(library.list()[0]).toMatchObject({ source: { type: 'file', value: source }, content: '整理后的 Wiki' });
});

it('reimports across a collection change and process reload without rewriting source or Wiki or calling a model', async () => {
  const first = commit(); await run();
  const source = fileFor(first.jobId!); const sourceBefore = fs.readFileSync(source);
  const entry = library.list()[0]; const wikiFile = path.join(library.getWikiRoot(), entry.wikiPath!);
  const wikiBefore = fs.readFileSync(wikiFile); const jobBefore = queue.load().jobs[first.jobId!];
  library = new LibraryService(library.getWikiRoot(), { persist: false }); queue = new QueueStore(queue.path);
  expect(commit({ collection: '另一个集合' })).toMatchObject({ status: 'reused', jobId: first.jobId, wikiPath: entry.wikiPath });
  expect(Object.keys(queue.load().jobs)).toHaveLength(1);
  expect(queue.load().jobs[first.jobId!]).toEqual(jobBefore);
  expect(await run()).toEqual({ ok: 0, dead: 0, cancelled: 0 });
  expect(hydrate).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(source)).toEqual(sourceBefore); expect(fs.readFileSync(wikiFile)).toEqual(wikiBefore);
});

it('marks changed remote content without overwriting the original, resetting work, or rehydrating Wiki', async () => {
  const first = commit(); await run();
  const source = fileFor(first.jobId!); const raw = fs.readFileSync(source);
  const entry = library.list()[0]; const before = fs.readFileSync(path.join(library.getWikiRoot(), entry.wikiPath!));
  notes.reviews[0].content = '远端新想法';
  expect(commit()).toMatchObject({ status: 'source_changed', jobId: first.jobId });
  expect(queue.load().jobs[first.jobId!]).toMatchObject({ status: 'completed', finalWikiPath: entry.wikiPath, sourceChangedAt: expect.any(String) });
  expect(fs.readFileSync(source)).toEqual(raw);
  await run(); expect(hydrate).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(path.join(library.getWikiRoot(), entry.wikiPath!))).toEqual(before);
});

it.each(['pending', 'running', 'paused', 'cancelled', 'dead', 'needs_attention'] as const)('reimport preserves %s task state and its details', status => {
  const first = commit(); queue.mutate(s => { Object.assign(s.jobs[first.jobId!], { status, force: true, attempts: 3, lastError: 'keep' }); });
  const before = queue.load().jobs[first.jobId!]; expect(commit().status).toBe('reused');
  expect(queue.load().jobs[first.jobId!]).toEqual(before);
});

it('requires explicit matching for legacy Wiki and reuses the selected physical file without rewriting it', async () => {
  const old = oldWiki(); const physical = library.list()[0].wikiPath!;
  const bytes = fs.readFileSync(path.join(library.getWikiRoot(), physical));
  expect(commit()).toEqual({ status: 'needs_review', candidates: [{ wikiPath: physical, title: old.title }] });
  expect(Object.keys(queue.load().jobs)).toHaveLength(0);
  const chosen = commit({ reuseWikiPath: physical });
  expect(chosen).toMatchObject({ status: 'reused', wikiPath: physical });
  expect(queue.load().jobs[chosen.jobId!]).toMatchObject({ status: 'completed', finalEntryId: old.id, finalWikiPath: physical });
  await run(); expect(hydrate).not.toHaveBeenCalled();
  expect(commit().wikiPath).toBe(physical); expect(fs.readFileSync(path.join(library.getWikiRoot(), physical))).toEqual(bytes);
});

it('rejects forged legacy matches and keeps unrelated Wiki unchanged', () => {
  oldWiki(); expect(() => commit({ reuseWikiPath: 'elsewhere/nonexistent.md' })).toThrow('invalid_match');
  expect(library.list()).toHaveLength(1);
  expect(fs.existsSync(queue.path)).toBe(false);
});

it('separates two confirmed accounts even when both have private notes for the same book', async () => {
  const first = commit(); await run();
  const second = commit({ accountId: randomUUID() });
  expect(second.status).toBe('queued'); expect(second.jobId).not.toBe(first.jobId);
  expect(fileFor(second.jobId!)).not.toBe(fileFor(first.jobId!));
  await run(); expect(library.list()).toHaveLength(2); expect(hydrate).toHaveBeenCalledTimes(2);
});

it('produces identical source bytes when API array order or reading progress changes', () => {
  notes.reviews.push({ reviewId: 'r2', content: '另一条' });
  const first = renderWeReadSource(accountId, notebook, notes);
  notes.reviews.reverse(); notebook.sort = 999; notebook.readingProgress = 99; notebook.bookmarkCount++;
  expect(renderWeReadSource(accountId, notebook, notes)).toBe(first);
});

it('does not enqueue an empty book whose only notes are non-exportable bookmarks', async () => {
  notes.highlights = []; notes.reviews = [];
  expect(commit()).toEqual({ status: 'empty' }); expect(fs.existsSync(queue.path)).toBe(false);
  expect(fs.readdirSync(library.getWikiRoot())).toEqual([]);
  await run(); expect(hydrate).not.toHaveBeenCalled();
});

it('cancels before local mutation and can resume a staged source after a failed queue commit', () => {
  const cancel = () => { throw new Error('disconnected'); };
  expect(() => commit({ assertCurrent: cancel })).toThrow('disconnected');
  expect(fs.readdirSync(library.getWikiRoot())).toEqual([]);
  let checks = 0;
  expect(() => commit({ assertCurrent: () => { if (++checks === 5) throw new Error('disconnected'); } })).toThrow('disconnected');
  expect(fs.existsSync(queue.path)).toBe(false);
  const resumed = commit(); expect(resumed.status).toBe('queued');
  expect(fs.readdirSync(path.dirname(fileFor(resumed.jobId!)))).toHaveLength(1);
});

it('refuses missing known originals rather than replacing the historic source with current remote content', () => {
  const result = commit(); fs.unlinkSync(fileFor(result.jobId!));
  const before = fs.readFileSync(queue.path);
  expect(() => commit()).toThrow('missing_source'); expect(fs.readFileSync(queue.path)).toEqual(before);
});

it('rejects source directory symlinks before writing outside the Wiki root', () => {
  const outside = path.join(dir, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(library.getWikiRoot(), '.sources'));
  expect(() => commit()).toThrow('unsafe_path'); expect(fs.readdirSync(outside)).toEqual([]);
  expect(fs.existsSync(queue.path)).toBe(false);
});

it('rejects a source file symlink and foreign/malformed original content without overwriting it', () => {
  const result = commit(); const file = fileFor(result.jobId!);
  const other = path.join(dir, 'other'); fs.writeFileSync(other, 'keep'); fs.unlinkSync(file); fs.symlinkSync(other, file);
  expect(() => commit()).toThrow('unsafe_path'); expect(fs.readFileSync(other, 'utf8')).toBe('keep');
  fs.unlinkSync(file); fs.writeFileSync(file, 'foreign file');
  expect(() => commit()).toThrow('invalid_source'); expect(fs.readFileSync(file, 'utf8')).toBe('foreign file');
});

function gateway(options: { beforeResponse?: (request: any) => void; fail?: (request: any) => boolean } = {}) {
  const requests: any[] = [];
  const transport: typeof fetch = async (_input, init) => {
    const req = JSON.parse(String(init?.body)); requests.push(req);
    options.beforeResponse?.(req);
    if (options.fail?.(req)) return new Response('', { status: 429, headers: { 'Retry-After': '30' } });
    if (req.api_name === '/user/notebooks') return Response.json({ books: [notebook,
      { ...notebook, bookId: 'book-2', book: { title: '第二本书' } }], hasMore: 0 });
    if (req.api_name === '/book/bookmarklist') return Response.json({ updated: notes.highlights.map(h => ({ ...h, bookId: req.bookId })), chapters: notes.chapters });
    if (req.api_name === '/review/list/mine') return Response.json({ reviews: notes.reviews.map(review => ({ review })), hasMore: 0 });
    throw new Error('unexpected gateway endpoint');
  };
  return { client: new WeReadClient(() => 'wrk-import-fixture', transport), requests };
}
const batch = (client: WeReadClient, extra: Partial<Parameters<typeof importWeReadSelection>[0]> = {}) => importWeReadSelection({
  client, accountId, selected: [notebook.bookId, 'book-2'], collection: '微信读书', library, queue, assertCurrent: () => {}, ...extra,
});

it('gateway → complete book → existing queue: a failed batch reports committed work, and retry reuses it', async () => {
  let fail = true;
  const { client } = gateway({ fail: req => fail && req.api_name === '/review/list/mine' && req.bookid === 'book-2' });
  const first = await batch(client);
  expect(first).toMatchObject({ error: 'rate_limited', remaining: ['book-2'], items: [{ bookId: notebook.bookId, status: 'queued' }] });
  expect(Object.keys(queue.load().jobs)).toHaveLength(1); await run(); expect(hydrate).toHaveBeenCalledTimes(1);
  fail = false;
  const retried = await batch(client);
  expect(retried.error).toBeUndefined(); expect(retried.remaining).toEqual([]);
  expect(retried.items.map(item => item.status)).toEqual(['reused', 'queued']);
  expect(retried.items[0].jobId).toBe(first.items[0].jobId);
  await run(); expect(hydrate).toHaveBeenCalledTimes(2); expect(library.list()).toHaveLength(2);
  client.close();
});

it('disconnect during a selected book read prevents late local writes, while previously committed copies stay readable', async () => {
  const abort = new AbortController();
  const { client } = gateway({ beforeResponse: req => { if (req.api_name === '/book/bookmarklist' && req.bookId === 'book-2') abort.abort(); } });
  const result = await batch(client, { signal: abort.signal });
  expect(result).toMatchObject({ error: 'cancelled', remaining: ['book-2'], items: [{ status: 'queued' }] });
  const jobs = Object.values(queue.load().jobs); expect(jobs).toHaveLength(1);
  expect(fs.readdirSync(path.dirname(jobs[0].file!))).toHaveLength(1);
  client.close(); await run();
  expect(library.list()).toHaveLength(1); expect(fs.readFileSync(jobs[0].file!, 'utf8')).toContain('原文内容');
});

it('an untrusted selection outside the refreshed catalog never requests its notes or commits files', async () => {
  const { client, requests } = gateway();
  expect(await batch(client, { selected: ['forged-book'] })).toEqual({ items: [], remaining: ['forged-book'], error: 'unknown_selection' });
  expect(requests.map(r => r.api_name)).toEqual(['/user/notebooks']);
  expect(fs.readdirSync(library.getWikiRoot())).toEqual([]); expect(fs.existsSync(queue.path)).toBe(false);
  client.close();
});

it('keeps unmatched legacy books in the remainder for explicit review, while other selected books can commit', async () => {
  oldWiki(); const { client } = gateway();
  const result = await batch(client);
  expect(result.error).toBeUndefined(); expect(result.remaining).toEqual([notebook.bookId]);
  expect(result.items.map(i => i.status)).toEqual(['needs_review', 'queued']);
  expect(Object.keys(queue.load().jobs)).toHaveLength(1); expect(hydrate).not.toHaveBeenCalled(); client.close();
});

it('includes imported original snapshots in the existing backup and verified recovery copy', async () => {
  const result = commit(); await run();
  const original = fileFor(result.jobId!); const relative = path.relative(library.getWikiRoot(), original);
  const destination = path.join(dir, 'backup'); const recovered = path.join(dir, 'recovered');
  const manifest = await createBackup([library.getWikiRoot(), queue.path], destination);
  const root = manifest.roots.findIndex(r => r.source === library.getWikiRoot());
  expect(manifest.roots[root].entries.some(e => e.path === relative)).toBe(true);
  await restoreBackupCopy(destination, recovered); await verifyBackup(recovered);
  expect(fs.readFileSync(path.join(recovered, 'data', `root-${root}`, relative))).toEqual(fs.readFileSync(original));
});

it('does not report success or regenerate when a completed import has lost its Wiki file', async () => {
  const first = commit(); await run();
  const item = library.list()[0]; fs.unlinkSync(path.join(library.getWikiRoot(), item.wikiPath!)); library.invalidate();
  const queueBefore = fs.readFileSync(queue.path); const sourceBefore = fs.readFileSync(fileFor(first.jobId!));
  expect(() => commit()).toThrow('missing_or_ambiguous_wiki');
  expect(fs.readFileSync(queue.path)).toEqual(queueBefore); expect(fs.readFileSync(fileFor(first.jobId!))).toEqual(sourceBefore);
  expect(hydrate).toHaveBeenCalledTimes(1);
});

it('requires a physical choice when multiple Wiki versions reference a known original', async () => {
  const first = commit(); await run();
  const source = fileFor(first.jobId!); const entry = library.list()[0];
  library.putNew({ ...entry, content: '手动另生成版本', id: 'another-version' });
  queue.mutate(state => { delete state.jobs[first.jobId!]; });
  const result = commit(); expect(result.status).toBe('needs_review'); expect(result.candidates).toHaveLength(2);
  const chosen = result.candidates!.find(e => e.wikiPath.includes('another-version'))!;
  expect(commit({ reuseWikiPath: chosen.wikiPath })).toMatchObject({ status: 'reused', wikiPath: chosen.wikiPath });
  expect(fileFor(Object.keys(queue.load().jobs)[0])).toBe(source);
  await run(); expect(hydrate).toHaveBeenCalledTimes(1); expect(library.list()).toHaveLength(2);
});
