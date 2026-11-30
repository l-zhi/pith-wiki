import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';
import { LibraryService } from '../src/wiki/library.js';
import { HydrationService } from '../src/wiki/hydration.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';

it.each(['idle', 'backoff'] as const)('a resumed task wakes an %s worker and reuses its old Wiki', async mode => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-queue-wake-'));
  const store = new QueueStore(path.join(dir, 'queue.json'));
  const library = new LibraryService(path.join(dir, 'wiki'));
  const controller = new AbortController();
  let running: ReturnType<typeof runQueue> | undefined;
  try {
    const file = path.join(dir, 'source.txt'); fs.writeFileSync(file, 'Original source');
    const entry = library.putNew({ id: 'old', title: 'Old saved Wiki', collection: 'work', content: 'Keep this text.', summary: '', tags: [], links: [],
      updated: '2026-01-01', source: { type: 'file', value: file } });
    const wikiFile = path.join(library.getWikiRoot(), entry.wikiPath!); const original = fs.readFileSync(wikiFile);
    store.mutate(state => {
      state.jobs.one = { id: 'one', status: 'paused', force: true, attempts: 2, file, collection: 'work', enqueuedAt: '2026-01-01' };
      if (mode === 'backoff') state.jobs.later = { ...state.jobs.one, id: 'later', status: 'pending', nextEarliestRunAt: '2099-01-01T00:00:00Z' };
    });
    const hydrator = new HydrationService({ chat: { completions: { create: async () => { throw new Error('Unexpected model request'); } } } }, 'unused', library);
    const hydrate = vi.spyOn(hydrator, 'hydrate').mockRejectedValue(new Error('Must reuse the old Wiki'));
    running = runQueue({ store, library, hydrator, logDir: path.join(dir, 'logs'), concurrency: 1, maxAttempts: 1,
      signal: controller.signal, log: () => {}, idleBehavior: 'wait', idlePollMs: 30_000 });
    // runQueue has reached its wait before the caller receives its promise.
    controlJob(store, 'one', 'resume', new Map());
    await vi.waitFor(() => expect(store.load().jobs.one.status).toBe('completed'), { timeout: 1000, interval: 10 });
    expect(store.load().jobs.one.finalWikiPath).toBe(entry.wikiPath);
    expect(hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(wikiFile)).toEqual(original);
    if (mode === 'backoff') expect(store.load().jobs.later.status).toBe('pending');
  } finally {
    controller.abort(); await running; library.flushIndex(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('notifications observe committed state outside the lock and unsubscribe without changing writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-queue-change-'));
  try {
    const store = new QueueStore(path.join(dir, 'queue.json'));
    const seen: number[] = [];
    const stop = store.onChange(() => {
      const release = store.acquireMutationLock(0); release.release();
      seen.push(store.load().events.length);
    });
    store.onChange(() => { throw new Error('observer failed'); });
    store.mutate(state => { state.events.push({ ts: '2026-01-01', jobId: '*', kind: 'enqueued' }); });
    expect(seen).toEqual([1]); stop();
    store.mutate(state => { state.events.push({ ts: '2026-01-02', jobId: '*', kind: 'enqueued' }); });
    expect(store.load().events).toHaveLength(2); expect(seen).toEqual([1]);
    expect(() => store.mutate(() => { throw new Error('write rejected'); })).toThrow('write rejected');
    expect(store.load().events).toHaveLength(2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
