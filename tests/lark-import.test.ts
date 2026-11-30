import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { importLarkDocument, importLarkSelection, renderLarkSource } from '../src/skills/larkImport.js';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';
import { parseFrontmatter } from '../src/frontmatter.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';
import type { LarkCommand } from '../src/skills/lark.js';

let dir: string, library: LibraryService, queue: QueueStore;
const identity = { appId: 'cli_fixture', brand: 'feishu' as const, openId: 'ou_fixture' };
const doc = () => ({ document_id: 'doc1', revision_id: 1, content: '# 原始飞书文档\n\n正文保持完整', reference_map: { comments: { c1: { data: '评论内容' } } } });
let hydrate: ReturnType<typeof vi.fn>;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-import-')));
  fs.mkdirSync(path.join(dir, 'wiki')); fs.mkdirSync(path.join(dir, 'logs'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false }); queue = new QueueStore(path.join(dir, 'queue.json'));
  hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'lark-doc', collection: input.collectionId, title: '整理后的文档', summary: '摘要', tags: [], links: [],
    content: '已有 Wiki 内容', source: input.source, updated: '2026-11-11T00:00:00Z' }));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const commit = (extra: Partial<Parameters<typeof importLarkDocument>[0]> = {}) => importLarkDocument({ identity, document: doc(), reference: 'https://tenant.feishu.cn/docx/doc1',
  collection: '飞书', library, queue, assertCurrent: () => {}, ...extra });
const run = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService, concurrency: 1,
  maxAttempts: 1, backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });

it('preserves a collect-first document on repeat import and uses its retained content only after a manual Wiki request', async () => {
  const result = commit({ processing: 'source' }); const id = result.jobId!; await run();
  const collected = queue.load().jobs[id]; const raw = fs.readFileSync(collected.file!);
  expect(collected).toMatchObject({ status: 'completed', processing: 'source' }); expect(hydrate).not.toHaveBeenCalled();
  expect(commit({ processing: 'wiki' })).toMatchObject({ status: 'reused', jobId: id });
  expect(queue.load().jobs[id]).toEqual(collected);
  expect(commit({ processing: 'wiki', document: { ...doc(), revision_id: 2, content: '# 新原文' } })).toMatchObject({ status: 'source_changed' });
  await run(); expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(collected.file!)).toEqual(raw);
  controlJob(queue, id, 'generateWiki', new Map()); await run();
  expect(hydrate).toHaveBeenCalledTimes(1); expect(hydrate.mock.calls[0][0].rawContent).toBe(raw.toString());
  expect(commit({ processing: 'source' })).toMatchObject({ status: 'reused', wikiPath: library.list()[0].wikiPath });
  expect(fs.readFileSync(collected.file!)).toEqual(raw);
});

it('queues the original Markdown with full reference metadata and generates Wiki only once', async () => {
  const first = commit(); const job = queue.load().jobs[first.jobId!];
  const bytes = fs.readFileSync(job.file!); expect(library.list()).toEqual([]);
  expect(parseFrontmatter(bytes.toString()).data).toMatchObject({ format: 'pith-lark-document', identity, documentId: 'doc1', original: doc() });
  await run(); const wiki = library.list()[0]; const wikiBytes = fs.readFileSync(path.join(library.getWikiRoot(), wiki.wikiPath!));
  library = new LibraryService(library.getWikiRoot(), { persist: false }); queue = new QueueStore(queue.path);
  expect(commit({ reference: 'https://tenant.feishu.cn/wiki/wiki-alias', collection: '新集合' })).toMatchObject({ status: 'reused', jobId: first.jobId });
  await run(); expect(hydrate).toHaveBeenCalledTimes(1); expect(Object.keys(queue.load().jobs)).toHaveLength(1);
  expect(fs.readFileSync(job.file!)).toEqual(bytes); expect(fs.readFileSync(path.join(library.getWikiRoot(), wiki.wikiPath!))).toEqual(wikiBytes);
});
it('source revision changes only mark the job without rewriting original or completed Wiki', async () => {
  const first = commit(); await run(); const job = queue.load().jobs[first.jobId!]; const original = fs.readFileSync(job.file!);
  const wiki = library.list()[0]; const raw = fs.readFileSync(path.join(library.getWikiRoot(), wiki.wikiPath!));
  expect(commit({ document: { ...doc(), revision_id: 2, content: '# 更新后的原文' } })).toMatchObject({ status: 'source_changed', jobId: first.jobId });
  expect(queue.load().jobs[first.jobId!]).toMatchObject({ status: 'completed', attempts: job.attempts, sourceChangedAt: expect.any(String) });
  await run(); expect(hydrate).toHaveBeenCalledTimes(1); expect(fs.readFileSync(job.file!)).toEqual(original);
  expect(fs.readFileSync(path.join(library.getWikiRoot(), wiki.wikiPath!))).toEqual(raw);
});
it('requires an explicit old Wiki match and preserves its exact bytes', async () => {
  const old = library.put({ id: '旧文档', collection: '收藏', title: '旧标题', content: '手工编辑内容', tags: ['保留'], summary: '已有摘要', links: [],
    source: { type: 'url', value: 'https://tenant.feishu.cn/docx/doc1#section' }, updated: '2020-01-01T00:00:00Z' });
  const original = fs.readFileSync(path.join(library.getWikiRoot(), old.wikiPath!));
  expect(commit()).toMatchObject({ status: 'needs_review', candidates: [{ wikiPath: old.wikiPath }] });
  expect(Object.keys(queue.load().jobs)).toHaveLength(0);
  expect(commit({ reuseWikiPath: old.wikiPath })).toMatchObject({ status: 'reused', wikiPath: old.wikiPath });
  await run(); expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(path.join(library.getWikiRoot(), old.wikiPath!))).toEqual(original);
});
it('keeps the same document isolated across users and does not infer account identity from title', async () => {
  const first = commit(); await run();
  const other = commit({ identity: { ...identity, openId: 'ou_other' } });
  expect(other.status).toBe('queued'); expect(other.jobId).not.toBe(first.jobId);
  expect(Object.values(queue.load().jobs).map(j => j.file)).toHaveLength(2);
});
it('stable remote object ordering and URL aliases do not create false content changes', () => {
  expect(renderLarkSource(identity, { content: doc().content, reference_map: doc().reference_map, document_id: 'doc1', revision_id: 1 })).toBe(renderLarkSource(identity, doc()));
});
it.each(['missing', 'foreign', 'symlink'])('refuses a %s source without rewriting or requeuing it', async mode => {
  const first = commit(); await run(); const job = queue.load().jobs[first.jobId!]; const state = fs.readFileSync(queue.path);
  if (mode === 'missing') fs.unlinkSync(job.file!);
  if (mode === 'foreign') fs.writeFileSync(job.file!, 'unrelated content');
  if (mode === 'symlink') { fs.unlinkSync(job.file!); fs.writeFileSync(path.join(dir, 'other'), 'unrelated'); fs.symlinkSync(path.join(dir, 'other'), job.file!); }
  expect(() => commit()).toThrow(); expect(fs.readFileSync(queue.path)).toEqual(state); expect(hydrate).toHaveBeenCalledTimes(1);
});
it('refuses cancellation at the commit boundary without creating a source or queue entry', () => {
  expect(() => commit({ assertCurrent: () => { throw new Error('cancelled'); } })).toThrow('cancelled');
  expect(fs.readdirSync(library.getWikiRoot())).toEqual([]); expect(fs.existsSync(queue.path)).toBe(false);
});
it('a stopped batch reports committed work and retryable remainder without advancing a separate cursor', async () => {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ larkConnection: { ...identity, profile: 'pith', enabled: true, capabilities: ['documents'], testedAt: new Date().toISOString() } }));
  fs.writeFileSync(path.join(dir, 'lark-cli'), '', { mode: 0o700 });
  const execute = vi.fn(async (req: LarkCommand) => {
    if (req.args.includes('status')) return { code: 0, stderr: '', stdout: JSON.stringify({ ...identity, identity: 'user', identities: { user: { available: true, status: 'ready', openId: identity.openId } } }) };
    if (req.args.includes('--doc=doc2')) return { code: 1, stdout: '', stderr: JSON.stringify({ ok: false, error: { type: 'network' } }) };
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'user', data: { document: doc() } }) };
  });
  const options = { cwd: dir, file, env: { PATH: dir }, execute, selected: ['doc1', 'doc2'], collection: '飞书', library, queue, assertCurrent: () => {} };
  const result = await importLarkSelection(options);
  expect(result).toMatchObject({ items: [{ reference: 'doc1', status: 'queued' }], remaining: ['doc2'], error: 'network' });
  const retry = await importLarkSelection(options); expect(retry.items[0].status).toBe('reused');
  expect(Object.keys(queue.load().jobs)).toHaveLength(1); expect(hydrate).not.toHaveBeenCalled();
});
