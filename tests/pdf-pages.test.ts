import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pdfParseConverter } from '../src/wiki/converters/builtin/pdf.js';
import { ConverterRegistry } from '../src/wiki/converters/index.js';
import { textPdf } from './fixtures/pdf.js';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';
import { listSourceDocuments, readSourceDocument } from '../src/wiki/sourceDocuments.js';
import { readEntrySource } from '../src/wiki/sourceRead.js';
import { locateSourceQuote, resolveSourceAnchor, sourcePdfPages } from '../src/wiki/sourceAnchor.js';
import { previewWikiVersion, enqueueWikiVersion } from '../src/wiki/versions.js';
import type { HydrateInput, HydrationService } from '../src/wiki/hydration.js';

let root: string, file: string, library: LibraryService, queue: QueueStore;
const hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'pdf-wiki', collection: input.collectionId, title: 'PDF Wiki',
  content: 'Kept Wiki', summary: '', tags: [], links: [], source: input.source, updated: '2026-11-11T00:00:00Z' }));
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-pdf-pages-')));
  library = new LibraryService(path.join(root, 'wiki'), { persist: false }); queue = new QueueStore(path.join(root, 'queue.json'));
  file = path.join(root, 'source.pdf'); fs.mkdirSync(path.join(root, 'logs')); hydrate.mockClear();
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
const safety = () => ({ workspaceRoot: root, wikiRoot: library.getWikiRoot(), maxPayloadBytes: 10000 });
const run = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService,
  concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal,
  logDir: path.join(root, 'logs'), log: () => {} });

it('extracts real physical pages with blank leading/middle/trailing pages intact', async () => {
  const result = await pdfParseConverter.convert({ filePath: file, bytes: textPdf(['', 'Page two', '', 'Page four', '']) }, {});
  expect(result.meta?.pages).toBe(5);
  const pages = sourcePdfPages(result.content);
  expect(pages).toHaveLength(5);
  expect(result.content.slice(pages[1].start, pages[1].end)).toContain('Page two');
  expect(result.content.slice(pages[3].start, pages[3].end)).toContain('Page four');
  for (const index of [0, 2, 4]) expect(result.content.slice(pages[index].start, pages[index].end).trim()).toBe('');
});

it('collects, restarts, searches an exact page, and explicitly generates Wiki after the PDF disappears', async () => {
  fs.writeFileSync(file, textPdf(['Repeated heading', '', 'Repeated heading and third page']));
  enqueueFromWatch(queue, file, 'work', 'add', undefined, 'source');
  await run(); const job = Object.values(queue.load().jobs)[0];
  expect(job).toMatchObject({ status: 'completed', parsedSource: { convertedBy: 'pdf-parse', convertedVersion: '2' } });
  expect(hydrate).not.toHaveBeenCalled(); const preserved = fs.readFileSync(job.parsedSource!.cachePath);
  fs.unlinkSync(file); queue = new QueueStore(queue.path);
  const document = listSourceDocuments(library, queue, safety())[0];
  const preview = readSourceDocument(document, safety());
  expect(preview.pages).toHaveLength(3);
  expect(locateSourceQuote(preview, 'Repeated heading')).toBeUndefined();
  const anchor = locateSourceQuote(preview, 'Repeated heading', 3)!;
  expect(anchor.page).toBe(3); expect(resolveSourceAnchor(preview, anchor)).toBe('matched');
  controlJob(queue, job.id, 'generateWiki', new Map()); await run();
  const wiki = library.list()[0]; expect(hydrate).toHaveBeenCalledTimes(1);
  expect(wiki.source.convertedVersion).toBe('2');
  expect(resolveSourceAnchor(readEntrySource(wiki, safety()), anchor)).toBe('matched');
  expect(fs.readFileSync(job.parsedSource!.cachePath)).toEqual(preserved);
});

it('keeps old PDFs/Wiki/sidecars byte-identical and never invents page maps for legacy text', async () => {
  fs.writeFileSync(file, textPdf(['new text']));
  const cache = path.join(root, 'legacy.md'); fs.writeFileSync(cache, 'old first\n\nold second\fnot a known page');
  library.put({ id: 'legacy', collection: 'work', title: 'Legacy', summary: '', content: 'Original Wiki', tags: [], links: [],
    source: { type: 'file', value: file, cachePath: cache, convertedBy: 'pdf-parse', convertedVersion: '1' }, updated: '2026-11-11' });
  const wiki = path.join(library.getWikiRoot(), 'work/legacy.md'), before = fs.readFileSync(wiki), cacheBefore = fs.readFileSync(cache);
  enqueueFromWatch(queue, file, 'work', 'add', undefined, 'wiki'); await run();
  expect(hydrate).not.toHaveBeenCalled();
  const p = readEntrySource(library.get('legacy')!, safety()); expect(p.pages).toBeUndefined();
  expect(locateSourceQuote(p, 'old second', 2)).toBeUndefined();
  expect(locateSourceQuote(p, 'old second')).not.toHaveProperty('page');
  expect(fs.readFileSync(wiki)).toEqual(before); expect(fs.readFileSync(cache)).toEqual(cacheBefore);
});

it.each(['source', 'cache'] as const)('retains PDF pagination in explicit %s version snapshots and descendants without touching the parent', async firstMode => {
  fs.writeFileSync(file, textPdf(['page one', '', 'page three']));
  enqueueFromWatch(queue, file, 'work', 'add', undefined, 'wiki'); await run();
  let parent = library.list()[0]; const before = fs.readFileSync(path.join(library.getWikiRoot(), parent.wikiPath!));
  for (const mode of [firstMode, 'source'] as const) {
    const converters = new ConverterRegistry(); converters.register(pdfParseConverter);
    const ctx = { library, queue, safety: safety(), converters };
    const preview = await previewWikiVersion(ctx, parent.wikiPath!, mode);
    await enqueueWikiVersion(ctx, { wikiPath: preview.wikiPath, wikiRevision: preview.wikiRevision,
      sourceMode: preview.sourceMode, sourceRevision: preview.sourceRevision, requestId: randomUUID(), allowTruncation: false });
    await run();
    parent = library.list().find(e => e.versionOf?.wikiPath === parent.wikiPath)!;
    expect(parent).toBeDefined();
    const source = readEntrySource(parent, safety());
    expect(source.pages).toHaveLength(3); expect(locateSourceQuote(source, 'page three')?.page).toBe(3);
  }
  expect(fs.readFileSync(path.join(library.getWikiRoot(), 'work/pdf-wiki.md'))).toEqual(before);
});

it('rejects an all-empty PDF before any model call and honors pre-cancelled conversion', async () => {
  fs.writeFileSync(file, textPdf(['', '']));
  enqueueFromWatch(queue, file, 'work', 'add', undefined, 'wiki'); await run();
  expect(Object.values(queue.load().jobs)[0].status).toBe('dead'); expect(hydrate).not.toHaveBeenCalled();
  await expect(pdfParseConverter.convert({ filePath: file, bytes: textPdf(['cancelled']) }, { signal: AbortSignal.abort() })).rejects.toThrow();
});

it('checks page/quote consistency and does not guess unseen or forged page numbers', () => {
  const text = 'first\n\f\n\n\f\nthird';
  const preview = { available: true, text, revision: 'a'.repeat(64), pages: sourcePdfPages(text) };
  const anchor = locateSourceQuote(preview, 'third')!; expect(anchor.page).toBe(3);
  expect(resolveSourceAnchor(preview, { ...anchor, page: 1 })).toBe('invalid');
  expect(resolveSourceAnchor({ ...preview, pages: undefined }, anchor)).toBe('invalid');
  for (const page of [0, 1.5, -1, 99]) expect(locateSourceQuote(preview, 'third', page)).toBeUndefined();
  expect(locateSourceQuote({ ...preview, text: 'first', pages: sourcePdfPages('first') }, 'third', 3)).toBeUndefined();
});
