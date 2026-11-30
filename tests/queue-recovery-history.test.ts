import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { HydrationService } from '../src/wiki/hydration.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';

it.each(['wiki', 'source', 'uncertain'] as const)('preserves previous diagnostics and receipts while recovering %s work', async kind => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-recovery-history-'));
  const library = new LibraryService(path.join(dir, 'wiki'));
  try {
    const store = new QueueStore(path.join(dir, 'queue.json'));
    const file = path.join(dir, 'source.txt'); fs.writeFileSync(file, 'Original source');
    const hydrator = new HydrationService({ chat: { completions: { create: async () => { throw new Error('No model permitted'); } } } }, 'unused', library);
    const hydrate = vi.spyOn(hydrator, 'hydrate');
    const error = 'Old conversion failed: EIO\nopaque diagnostic: keep exactly';
    const job = { id: 'old-running', file, collection: 'work', force: true, status: 'running' as const, attempts: 2, attemptCount: 3,
      enqueuedAt: '2025-01-01', startedAt: '2025-01-02', lastError: error, unknownReceipt: { preserve: [1, 'old'] } };
    const saved = kind === 'wiki' ? library.putNew({ id: 'old', collection: 'work', title: 'Retained Wiki', summary: '', content: 'Manual edits',
      tags: [], links: [], updated: '2025-01-01', source: { type: 'file', value: file } }) : undefined;
    let parsedSource;
    if (kind === 'source') {
      const cachePath = path.join(library.getWikiRoot(), 'work/.cache/original.md'); fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, 'Retained source');
      parsedSource = { cachePath, contentHash: createHash('sha256').update('Retained source').digest('hex'),
        sourceHash: createHash('sha256').update('Original source').digest('hex'), convertedBy: 'text', parsedAt: '2025-01-01' };
    }
    const completed = { ...job, id: 'old-done', status: 'completed' as const, finalEntryId: 'known', finalWikiPath: 'work/known.md', completedAt: '2025-01-03' };
    const dead = { ...job, id: 'old-dead', status: 'dead' as const };
    store.mutate(s => { s.jobs = { [job.id]: { ...job, ...(parsedSource ? { processing: 'source', parsedSource } : {}) },
      [completed.id]: completed, [dead.id]: dead }; });
    const wikiBytes = saved ? fs.readFileSync(path.join(library.getWikiRoot(), saved.wikiPath!)) : undefined;
    const run = () => runQueue({ store, library, hydrator, concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal,
      logDir: path.join(dir, 'logs'), log: () => {} });
    await run();
    const recovered = store.load().jobs[job.id];
    expect(recovered.lastError).toContain(error);
    expect(recovered).toMatchObject({ status: kind === 'uncertain' ? 'needs_attention' : 'completed', attempts: 2, attemptCount: 3,
      startedAt: job.startedAt, unknownReceipt: job.unknownReceipt });
    expect(store.load().jobs[completed.id]).toEqual(completed);
    expect(store.load().jobs[dead.id]).toEqual(dead);
    const stateBytes = fs.readFileSync(store.path);
    await run();
    expect(fs.readFileSync(store.path)).toEqual(stateBytes);
    expect(hydrate).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('Original source');
    if (saved) expect(fs.readFileSync(path.join(library.getWikiRoot(), saved.wikiPath!))).toEqual(wikiBytes);
    if (parsedSource) expect(recovered.parsedSource).toEqual(parsedSource);
  } finally { library.flushIndex(); fs.rmSync(dir, { recursive: true, force: true }); }
});
