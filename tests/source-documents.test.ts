import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { deriveJobId, type QueueJob } from '../src/wiki/queue/state.js';
import { listSourceDocuments, readSourceDocument, searchSourceDocuments } from '../src/wiki/sourceDocuments.js';

let root: string, wikiRoot: string, library: LibraryService, queue: QueueStore;
const safety = () => ({ workspaceRoot: root, wikiRoot, maxPayloadBytes: 10000, readOnly: true });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-documents-'));
  wikiRoot = path.join(root, 'wiki'); fs.mkdirSync(wikiRoot);
  library = new LibraryService(wikiRoot); queue = new QueueStore(path.join(root, 'queue.json'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function admit(name: string, text: string, extra: Partial<QueueJob> = {}) {
  const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
  const job: QueueJob = { id: deriveJobId(file, 'work'), file, collection: 'work', status: 'pending', force: false,
    attempts: 0, enqueuedAt: '2026-11-11T00:00:00Z', ...extra };
  queue.mutate(s => { s.jobs[job.id] = job; }); return job;
}
const list = () => listSourceDocuments(library, queue, safety(), { outputCollection: 'reports', excludedPaths: [path.join(root, 'transcripts')] });

it('reads and searches admitted text without creating a Wiki or changing queue bytes', () => {
  const job = admit('notes/deep/source.md', '# 原始材料\n只有原文出现的花溪桥', { subpath: '项目/方案', sourceTitle: '调研记录' });
  const before = fs.readFileSync(path.join(root, 'queue.json'));
  const docs = list(); expect(docs).toMatchObject([{ jobId: job.id, collection: 'work', subpath: '项目/方案', title: '调研记录' }]);
  expect(searchSourceDocuments(docs, '花溪桥', safety())).toMatchObject({ total: 1, hits: [{ document: { jobId: job.id } }] });
  expect(readSourceDocument(docs[0], safety())).toMatchObject({ available: true, from: 'source', text: '# 原始材料\n只有原文出现的花溪桥' });
  expect(library.list()).toEqual([]); expect(fs.readFileSync(path.join(root, 'queue.json'))).toEqual(before);
});

it('previews both long-form extensions supported by the text converters before any worker runs', () => {
  admit('draft.markdown', '# 保留 Markdown'); admit('draft.text', '保留纯文本');
  expect(list().map(doc => readSourceDocument(doc, safety()).available)).toEqual([true, true]);
  expect(searchSourceDocuments(list(), '保留', safety()).total).toBe(2);
});

it('retains a failed source after restart and original removal, then replaces its row with the real Wiki', () => {
  const cachePath = path.join(wikiRoot, 'work/.cache/report.md'); fs.mkdirSync(path.dirname(cachePath), { recursive: true }); fs.writeFileSync(cachePath, '保留的荔枝记录');
  const job = admit('report.pdf', '%PDF', { status: 'dead', parsedSource: { cachePath, convertedBy: 'pdf', sourceHash: 'a'.repeat(64), parsedAt: '2026-11-11T01:00:00Z' } });
  fs.unlinkSync(job.file!); queue = new QueueStore(path.join(root, 'queue.json'));
  expect(searchSourceDocuments(list(), '荔枝', safety())).toMatchObject({ total: 1 });
  expect(readSourceDocument(list()[0], safety())).toMatchObject({ from: 'cache', available: true });
  library.put({ id: 'report', title: '真实结果', collection: 'work', summary: '', tags: [], links: [], content: '真实 Wiki',
    source: { type: 'file', value: job.file, cachePath }, updated: '2026-11-11T02:00:00Z' });
  const before = fs.readFileSync(path.join(wikiRoot, 'work/report.md'));
  expect(list()).toEqual([]); expect(fs.readFileSync(path.join(wikiRoot, 'work/report.md'))).toEqual(before);
});

it('deduplicates physical sources but does not merge unrelated same-content files', () => {
  const job = admit('one.md', '相同内容'); admit('two.md', '相同内容');
  const alias = path.join(root, 'alias.md'); fs.symlinkSync(job.file!, alias);
  queue.mutate(s => { s.jobs.duplicate = { ...job, id: 'duplicate', file: alias }; });
  expect(list()).toHaveLength(2);
});

it('excludes output, transcripts, hidden destinations, traversal and unauthorized symlinks', () => {
  admit('output.md', 'excluded', { collection: 'reports' });
  admit('transcripts/session.md', 'excluded');
  admit('hidden.md', 'excluded', { subpath: '.hidden' });
  admit('escape.md', 'excluded', { collection: '../escape' });
  const cacheJob = admit('cache.md', 'excluded');
  const excludedCache = path.join(root, 'transcripts/session.md');
  queue.mutate(s => { s.jobs[cacheJob.id].parsedSource = { cachePath: excludedCache, sourceHash: 'b'.repeat(64), convertedBy: 'text', parsedAt: cacheJob.enqueuedAt }; });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-outside-'));
  try {
    const target = path.join(outside, 'secret.md'); fs.writeFileSync(target, 'secret');
    const linked = admit('linked.md', 'replace'); fs.unlinkSync(linked.file!); fs.symlinkSync(target, linked.file!);
    expect(list()).toEqual([]);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

it('keeps cancelled or missing sources visible without claiming successful Wiki generation', () => {
  admit('cancelled.md', '保留取消前的原文', { status: 'cancelled' });
  const missing = admit('missing.md', 'gone', { status: 'dead' }); fs.unlinkSync(missing.file!);
  const docs = list(); expect(docs.map(d => d.status).sort()).toEqual(['cancelled', 'dead']);
  expect(searchSourceDocuments(docs, '不存在的词', safety())).toMatchObject({ total: 0, sourceUnavailable: 1 });
  expect(readSourceDocument(docs.find(d => d.jobId === missing.id)!, safety())).toMatchObject({ available: false });
});

it('shows managed service content without internal identity metadata or duplicate raw JSON', () => {
  for (const [service, format] of [['weread', 'pith-weread-notes'], ['lark', 'pith-lark-document']]) {
    const job = admit(`wiki/.sources/${service}/source.md`, `---\nformat: ${format}\naccountId: private-account\noriginal: {internal: secret}\n---\n\n# 阅读笔记\n保留正文`);
    queue.mutate(s => { s.jobs[job.id].file = fs.realpathSync(job.file!); });
  }
  for (const doc of list()) expect(readSourceDocument(doc, safety())).toMatchObject({ available: true, text: '\n# 阅读笔记\n保留正文' });
  expect(searchSourceDocuments(list(), 'private-account', safety()).total).toBe(0);
  expect(searchSourceDocuments(list(), '保留正文', safety()).total).toBe(2);
});

it('reports bounded text coverage and does not search unadmitted files', () => {
  admit('large.md', 'a'.repeat(2 * 1024 * 1024 + 10) + '隐藏尾部');
  fs.writeFileSync(path.join(root, 'unadmitted.md'), '隐藏尾部');
  expect(searchSourceDocuments(list(), '隐藏尾部', safety())).toMatchObject({ total: 0, sourceTruncated: 1 });
  expect(readSourceDocument(list()[0], safety(), 7)).toMatchObject({ text: 'aaaaaaa', bytesRead: 7, truncated: true });
});
