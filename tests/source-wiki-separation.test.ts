import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';
import { listSourceDocuments, readSourceDocument, searchSourceDocuments } from '../src/wiki/sourceDocuments.js';
import { readEntrySource } from '../src/wiki/sourceRead.js';
import { readWikiDraft, saveWikiDraft } from '../src/wiki/edit.js';
import type { HydrateInput, HydrationService } from '../src/wiki/hydration.js';

it('keeps the original readable/searchable across failed Wiki generation, restart, retry and user editing', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-wiki-separation-')));
  try {
    const wikiRoot = path.join(root, 'wiki'), file = path.join(root, 'external.txt');
    const original = Buffer.from('保留原始资料\r\n只在原文出现的碧玉桥\r\n'); fs.writeFileSync(file, original);
    let library = new LibraryService(wikiRoot, { persist: false });
    let store = new QueueStore(path.join(root, 'queue.json'));
    const safety = { workspaceRoot: root, wikiRoot, maxPayloadBytes: 10000 };
    const hydrate = vi.fn(async (input: HydrateInput) => {
      const job = Object.values(store.load().jobs)[0];
      // These are persisted before the model is allowed to run, not just callbacks.
      expect(fs.readFileSync(job.parsedSource!.cachePath)).toEqual(original);
      expect(job.parsedSource!.contentHash).toBe(createHash('sha256').update(original).digest('hex'));
      expect(input.rawContent).toBe(original.toString());
      if (hydrate.mock.calls.length === 1) throw new Error('Synthetic model unavailable');
      return { id: 'derived', title: '整理结果', collection: input.collectionId, content: '整理后的摘要',
        summary: '', tags: [], links: [], source: input.source, updated: '2026-11-11' };
    });
    const run = () => runQueue({ store, library, hydrator: { hydrate } as unknown as HydrationService,
      concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal,
      logDir: path.join(root, 'logs'), log: () => {} });
    enqueueFromWatch(store, file, 'work', 'add', undefined, 'wiki'); await run();
    const failed = Object.values(store.load().jobs)[0]; expect(failed.status).toBe('dead');
    const queueBefore = fs.readFileSync(store.path);
    store = new QueueStore(store.path); library = new LibraryService(wikiRoot, { persist: false });
    const docs = listSourceDocuments(library, store, safety);
    expect(docs).toHaveLength(1); expect(library.list()).toEqual([]);
    expect(readSourceDocument(docs[0], safety).text).toBe(original.toString());
    expect(searchSourceDocuments(docs, '碧玉桥', safety).total).toBe(1);
    expect(fs.readFileSync(store.path)).toEqual(queueBefore);
    await run(); expect(hydrate).toHaveBeenCalledOnce();

    controlJob(store, failed.id, 'retry', new Map()); await run();
    expect(hydrate).toHaveBeenCalledTimes(2);
    const result = library.list()[0]; expect(listSourceDocuments(library, store, safety)).toEqual([]);
    const draft = readWikiDraft(library, result.wikiPath!);
    saveWikiDraft(library, { ...draft, content: '人工修改，只改 Wiki' });
    expect(readEntrySource(library.list()[0], safety).text).toBe(original.toString());
    expect(fs.readFileSync(file)).toEqual(original);
    expect(fs.readFileSync(failed.parsedSource!.cachePath)).toEqual(original);
    expect(library.list()).toHaveLength(1); expect(Object.keys(store.load().jobs)).toHaveLength(1);
    expect(hydrate).toHaveBeenCalledTimes(2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
