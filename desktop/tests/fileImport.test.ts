import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../../src/wiki/library.js';
import { ConverterRegistry } from '../../src/wiki/converters/registry.js';
import { textPassthrough } from '../../src/wiki/converters/builtin/text.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { runQueue } from '../../src/wiki/queue/runner.js';
import { listSourceDocuments } from '../../src/wiki/sourceDocuments.js';
import type { HydrateInput, HydrationService } from '../../src/wiki/hydration.js';
import { visualConverters } from '../src/engine/visualImport.js';
import { importFiles } from '../src/engine/fileImport.js';
import { sourceDirectory } from '../src/engine/libraryRead.js';
import { readTaskDigest } from '../src/engine/taskDashboard.js';
import { isRecoveryReadRequest } from '../src/shared/protocol.js';

let tmp: string, root: string, ctx: Parameters<typeof importFiles>[0];
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-import-')));
  root = path.join(tmp, 'wiki');
  fs.mkdirSync(root);
  const registry = new ConverterRegistry();
  registry.register(textPassthrough);
  ctx = { library: new LibraryService(root), store: new QueueStore(path.join(tmp, 'queue.json')),
    output: 'reports', outputDir: path.join(tmp, 'transcripts'), registry,
    signal: new AbortController().signal, writable: () => true };
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function source(name = '阅读清单.txt', content: string | Buffer = 'test one') {
  const file = path.join(tmp, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const stat = fs.statSync(file);
  return { name: path.basename(file), path: file, size: stat.size, lastModified: Math.trunc(stat.mtimeMs) };
}
const jobs = () => Object.values(ctx.store.load().jobs);
const safety = () => ({ workspaceRoot: root, wikiRoot: root, readOnly: true, maxPayloadBytes: 1024 });
const run = (hydrate: unknown) => runQueue({ ...ctx, converterRegistry: ctx.registry, hydrator: { hydrate } as HydrationService,
  logDir: path.join(tmp, 'logs'), concurrency: 1, maxAttempts: 1, backoffMs: [], log: () => {} });

it('queues retained files, resolves real Wiki paths and never regenerates on repeat or change', async () => {
  const item = source();
  const result = await importFiles(ctx, '读书笔记', [item, item]);
  const job = jobs()[0];
  expect(result).toEqual([{ status: 'queued', jobId: job.id }, { status: 'reused', jobId: job.id }]);
  expect(job).toMatchObject({ status: 'pending', processing: 'wiki', force: false, sourceTitle: item.name });
  expect(fs.readFileSync(job.file!, 'utf8')).toBe('test one');
  const documents = listSourceDocuments(ctx.library, ctx.store, safety());
  expect(documents).toHaveLength(1);
  expect(sourceDirectory(documents[0], { ...safety(), watchDirs: [], additionalReadPaths: [], digestCollection: 'reports' }))
    .toEqual({ browsePath: [], sourceExtension: 'TXT' });
  fs.unlinkSync(item.path);
  const hydrate = vi.fn(async (input: HydrateInput) => ({
    id: 'reading', collection: input.collectionId, title: '已整理', content: input.rawContent, source: input.source,
    tags: [], links: [], summary: '', updated: new Date().toISOString(),
  }));
  expect(await run(hydrate)).toMatchObject({ ok: 1 });
  const wiki = path.join(root, '读书笔记', 'reading.md');
  const bytes = fs.readFileSync(wiki);
  expect(readTaskDigest(ctx.store, ctx.library, 'self').jobs?.[0].result?.wikiPath).toBe('读书笔记/reading.md');
  expect(await importFiles(ctx, '读书笔记', [source()])).toEqual([{ status: 'reused', jobId: job.id }]);
  expect(await importFiles(ctx, '读书笔记', [source(item.name, 'changed')])).toMatchObject([{ status: 'skipped' }]);
  expect(jobs()[0].sourceChangedAt).toBeTruthy();
  await run(hydrate);
  expect(hydrate).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(item.path, 'utf8')).toBe('changed');
  expect(fs.readFileSync(job.file!, 'utf8')).toBe('test one');
  expect(fs.readFileSync(wiki)).toEqual(bytes);
});

it('uses approved vision for a manually imported image without native OCR, only once', async () => {
  const image = createCanvas(96, 80);
  image.getContext('2d').fillRect(12, 10, 60, 40);
  const item = source('chart.png', image.toBuffer('image/png'));
  const read = vi.fn(async () => ({ text: '2026', description: 'Sales trend' }));
  for (const converter of visualConverters(undefined, { mode: 'auto', version: 'test', read }))
    ctx.registry.register(converter);
  const hydrate = vi.fn(async (input: HydrateInput) => ({
    id: 'chart', collection: input.collectionId, title: 'Chart', content: 'Sales trend', source: input.source,
    tags: [], links: [], summary: '', updated: new Date().toISOString(),
  }));
  expect(await importFiles(ctx, 'work', [item])).toMatchObject([{ status: 'queued' }]);
  expect(read).not.toHaveBeenCalled();
  expect(await run(hydrate)).toMatchObject({ ok: 1 });
  expect(hydrate).toHaveBeenCalledWith(expect.objectContaining({ rawContent: '2026', visualNotes: 'Sales trend' }));
  expect(fs.readFileSync(jobs()[0].parsedSource!.cachePath, 'utf8')).toBe('2026');
  expect(fs.readFileSync(jobs()[0].file!)).toEqual(fs.readFileSync(item.path));
  expect(await importFiles(ctx, 'work', [item])).toMatchObject([{ status: 'reused' }]);
  await run(hydrate);
  expect(read).toHaveBeenCalledTimes(1);
  expect(hydrate).toHaveBeenCalledTimes(1);
});

it('keeps same-name sources separate and preserves parsed text after model failure', async () => {
  const a = source('one/note.txt', 'aaa'), b = source('two/note.txt', 'bbb');
  expect(await importFiles(ctx, 'work', [a, source('bad.exe'), b])).toMatchObject([
    { status: 'queued' }, { status: 'skipped' }, { status: 'queued' },
  ]);
  expect(await run(async () => { throw new Error('model unavailable'); })).toMatchObject({ dead: 2 });
  expect(jobs().map(job => fs.readFileSync(job.parsedSource!.cachePath, 'utf8')).sort()).toEqual(['aaa', 'bbb']);
  expect(listSourceDocuments(ctx.library, ctx.store, safety())).toHaveLength(2);
  await importFiles(ctx, 'work', [a]);
  expect(jobs().every(job => job.status === 'dead')).toBe(true);
});

it('refuses invalid collections, oversized or stale selections, links, internal files and synthetic paths', async () => {
  const item = source();
  for (const name of ['../foo', 'a/b', 'a\\b', '.hidden', 'reports', 'REPORTS', ' '])
    await expect(importFiles(ctx, name, [item])).rejects.toThrow();
  await expect(importFiles(ctx, 'work', Array(51).fill(item))).rejects.toThrow();
  await expect(importFiles(ctx, 'work', [{ ...item, size: 600 * 1024 * 1024 }])).rejects.toThrow();
  fs.symlinkSync(item.path, path.join(tmp, 'alias.txt'));
  const invalid = [{ ...item, path: '' }, { ...item, size: 42 }, source('zero.txt', ''), source('wiki/internal.txt'),
    source('transcripts/output.txt'), { ...item, path: path.join(tmp, 'alias.txt'), name: 'alias.txt' }];
  expect((await importFiles(ctx, 'work', invalid)).every(r => r.status === 'skipped')).toBe(true);
  expect(jobs()).toHaveLength(0);
});

it('rejects redirects of the managed copy, restricted sources, read-only, recovery and late effects', async () => {
  const item = source();
  fs.symlinkSync(tmp, path.join(root, '.sources'), 'dir');
  expect(await importFiles(ctx, 'work', [item])).toMatchObject([{ status: 'skipped' }]);
  expect(fs.existsSync(path.join(tmp, 'local'))).toBe(false);
  fs.unlinkSync(path.join(root, '.sources'));
  const deny = vi.spyOn(ctx.library, 'assertReadablePath').mockImplementation(() => { throw new Error('denied'); });
  expect(await importFiles(ctx, 'work', [item])).toMatchObject([{ status: 'skipped' }]);
  deny.mockRestore();
  expect(isRecoveryReadRequest('library.importFiles')).toBe(false);
  await expect(importFiles({ ...ctx, writable: () => false }, 'work', [item])).rejects.toThrow();
  const controller = new AbortController();
  const pending = importFiles({ ...ctx, signal: controller.signal }, 'work', [item]);
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(jobs()).toHaveLength(0);
});

it('admits concurrent copies only once and retains the original if parsing fails', async () => {
  const item = source('blank.txt', '   ');
  const requests = await Promise.all([importFiles(ctx, 'work', [item]), importFiles(ctx, 'work', [item])]);
  expect(requests.flat().filter(r => r.status === 'queued')).toHaveLength(1);
  expect(jobs()).toHaveLength(1);
  const hydrate = vi.fn();
  expect(await run(hydrate)).toMatchObject({ dead: 1 });
  expect(hydrate).not.toHaveBeenCalled();
  expect(fs.readFileSync(jobs()[0].file!, 'utf8')).toBe('   ');
  expect(listSourceDocuments(ctx.library, ctx.store, safety())).toHaveLength(1);
});

it('does not submit a watched source a second time or reopen a cancelled job', async () => {
  const item = source();
  ctx.store.mutate(state => {
    state.jobs.old = { id: 'old', file: item.path, collection: 'watched', processing: 'source', status: 'cancelled',
      enqueuedAt: new Date().toISOString(), attempts: 0, force: false };
  });
  expect(await importFiles(ctx, 'work', [item])).toMatchObject([{ status: 'skipped' }]);
  expect(jobs()).toMatchObject([{ id: 'old', status: 'cancelled', processing: 'source' }]);
});
