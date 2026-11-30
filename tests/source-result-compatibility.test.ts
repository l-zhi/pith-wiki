import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { QueueJobSchema, type QueueJob } from '../src/wiki/queue/state.js';
import { listSourceDocuments, readSourceDocument, resolveSourceWiki } from '../src/wiki/sourceDocuments.js';

let root: string, library: LibraryService, queue: QueueStore, job: QueueJob;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-result-')));
  fs.mkdirSync(path.join(root, 'wiki/work'), { recursive: true });
  library = new LibraryService(path.join(root, 'wiki'), { persist: false });
  queue = new QueueStore(path.join(root, 'queue.json'));
  const file = path.join(root, 'source.md'); fs.writeFileSync(file, 'Retained original');
  job = { id: 'source', file, collection: 'work', status: 'completed', processing: 'wiki',
    force: false, attempts: 1, enqueuedAt: '2026-01-01' };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function wiki(name: string, source = job.file!, collection = 'work') {
  const relative = `${collection}/${name}.md`, file = path.join(library.getWikiRoot(), relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nid: duplicate\ntitle: ${name}\nunknown: keep\nsource:\n  type: file\n  value: ${JSON.stringify(source)}\n---\nOriginal Wiki ${name}\n`);
  library.invalidate(); return relative;
}
const list = () => listSourceDocuments(library, queue, { workspaceRoot: root, wikiRoot: library.getWikiRoot(), maxPayloadBytes: 10000 }, { outputCollection: 'output' });

it('resolves exact completed receipts among same-source, same-ID files after restart without writing old bytes', () => {
  wiki('first'); job.finalWikiPath = wiki('second'); job.finalEntryId = 'duplicate';
  queue.mutate(state => { state.jobs[job.id] = job; });
  const bytes = fs.readFileSync(path.join(library.getWikiRoot(), job.finalWikiPath)); const queueBytes = fs.readFileSync(queue.path);
  fs.unlinkSync(job.file!); // Existing Wikis remain meaningful with a lost original.
  library = new LibraryService(library.getWikiRoot(), { persist: false }); queue = new QueueStore(queue.path);
  expect(resolveSourceWiki(library, queue.load().jobs.source, 'output')?.wikiPath).toBe(job.finalWikiPath);
  expect(list()).toEqual([]);
  expect(fs.readFileSync(queue.path)).toEqual(queueBytes);
  expect(fs.readFileSync(path.join(library.getWikiRoot(), job.finalWikiPath))).toEqual(bytes);
});

it('uses unique legacy source matches but never a guessed version or a different receipt target', () => {
  const first = wiki('first'); expect(resolveSourceWiki(library, job)?.wikiPath).toBe(first);
  wiki('second'); expect(resolveSourceWiki(library, job)).toBeUndefined();
  expect(resolveSourceWiki(library, { ...job, finalEntryId: 'duplicate' })).toBeUndefined();
  expect(resolveSourceWiki(library, { ...job, finalWikiPath: first, finalEntryId: 'wrong' })).toBeUndefined();
  expect(resolveSourceWiki(library, { ...job, finalWikiPath: 'work/missing.md' })).toBeUndefined();
  const unrelated = path.join(root, 'unrelated.md'); fs.writeFileSync(unrelated, 'Other source');
  const target = wiki('other', unrelated);
  expect(resolveSourceWiki(library, { ...job, finalWikiPath: target })).toBeUndefined();
});

it('keeps an unrepresented original visible when its old receipt incorrectly points to an unrelated existing Wiki', () => {
  const other = path.join(root, 'other.md'); fs.writeFileSync(other, 'Other original');
  job.finalWikiPath = wiki('wrong-target', other); job.finalEntryId = 'duplicate';
  queue.mutate(state => { state.jobs[job.id] = job; });
  const queueBytes = fs.readFileSync(queue.path);
  const docs = list(); expect(docs).toHaveLength(1); expect(docs[0].jobId).toBe(job.id);
  expect(readSourceDocument(docs[0], { workspaceRoot: root, wikiRoot: library.getWikiRoot(), maxPayloadBytes: 10000 }))
    .toMatchObject({ available: true, text: 'Retained original' });
  expect(resolveSourceWiki(library, job)).toBeUndefined();
  expect(fs.readFileSync(queue.path)).toEqual(queueBytes);
});

it('recognizes path aliases while keeping output and non-source task identities separate', () => {
  const target = wiki('actual'); const alias = path.join(root, 'alias.md'); fs.symlinkSync(job.file!, alias);
  expect(resolveSourceWiki(library, { ...job, file: alias, finalWikiPath: target })?.wikiPath).toBe(target);
  expect(resolveSourceWiki(library, undefined)).toBeUndefined();
  expect(resolveSourceWiki(library, { ...job, file: undefined })).toBeUndefined();
  expect(resolveSourceWiki(library, { ...job, collection: 'output' }, 'output')).toBeUndefined();
  const scheduled = { taskId: 'schedule', taskCreatedAt: '2026-01-01', scheduleKey: 'once', fireTime: '2026-01-01',
    input: 'Scheduled question', title: 'Schedule', outputSubpath: 'reports', requireApproval: false, review: false, advance: true, resultStatus: 'ok' as const };
  expect(resolveSourceWiki(library, QueueJobSchema.parse({ ...job, file: undefined, scheduled }))).toBeUndefined();
  const wikiVersion = { requestId: '12345678-1234-1234-1234-123456789abc', parent: { wikiPath: target, revision: 'a'.repeat(64) },
    sourceMode: 'wiki' as const, sourceRevision: 'a'.repeat(64), contentHash: 'b'.repeat(64), snapshotHash: 'c'.repeat(64),
    title: 'Version', tags: [], collection: 'work', truncated: false, strippedImages: false, allowTruncation: false };
  expect(resolveSourceWiki(library, QueueJobSchema.parse({ ...job, wikiVersion }))).toBeUndefined();
});
