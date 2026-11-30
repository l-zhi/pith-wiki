import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';
import { ignoreJobs, retryDeadJobs } from '../src/wiki/queue/control.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';

let dir: string, store: QueueStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-ignore-'));
  store = new QueueStore(path.join(dir, 'queue.json'));
  store.mutate(s => {
    for (const status of ['dead', 'needs_attention', 'running', 'pending', 'completed', 'paused'] as const) {
      s.jobs[status] = { id: status, status, file: path.join(dir, `${status}.png`), collection: 'work', processing: 'source',
        attempts: 3, attemptCount: 4, enqueuedAt: '2026-11-12', force: false, lastError: 'retained error' };
    }
  });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('ignores only selected failures/reviews in one commit and keeps records and files', () => {
  const original = path.join(dir, 'dead.png'), wiki = path.join(dir, 'old-wiki.md');
  fs.writeFileSync(original, 'retained original'); fs.writeFileSync(wiki, 'unchanged Wiki');
  store.mutate(s => { s.jobs.needs_attention.sourceLocationReview = { revision: 'a'.repeat(64), wikiPaths: ['work/old-wiki.md'] }; });
  const before = store.load().jobs, changed = vi.fn(); store.onChange(changed);
  expect(ignoreJobs(store, ['dead', 'dead', 'needs_attention', 'running', 'completed', 'missing']))
    .toEqual({ ignored: 2, skipped: 3 });
  const jobs = new QueueStore(store.path).load().jobs;
  expect(changed).toHaveBeenCalledOnce();
  for (const id of ['dead', 'needs_attention']) expect(jobs[id]).toMatchObject({ status: 'cancelled', stage: '已忽略', ignoredAt: expect.any(String), attempts: 3, attemptCount: 4, lastError: 'retained error' });
  expect(jobs.needs_attention.sourceLocationReview).toEqual(before.needs_attention.sourceLocationReview);
  for (const id of ['pending', 'running', 'completed', 'paused']) expect(jobs[id]).toEqual(before[id]);
  expect(fs.readFileSync(original, 'utf8')).toBe('retained original'); expect(fs.readFileSync(wiki, 'utf8')).toBe('unchanged Wiki');
  expect(enqueueFromWatch(store, original, 'work', 'add')).toBe('skipped');
  expect(enqueueFromWatch(store, original, 'work', 'change')).toBe('skipped');
  expect(store.load().jobs.dead.status).toBe('cancelled');
  expect(retryDeadJobs(store)).toEqual({ retried: 0, skipped: 0 });
  expect(ignoreJobs(store, ['dead'])).toEqual({ ignored: 0, skipped: 1 });
});

it('leaves scheduled tasks intact and refuses denied or invalid batches without partial changes', () => {
  store.mutate(s => {
    delete s.jobs.dead.file;
    s.jobs.dead.scheduled = { taskId: 'one', taskCreatedAt: '2026-01-01', scheduleKey: 'once', fireTime: '2026-01-01',
      input: 'External write', title: '', outputSubpath: '', requireApproval: true, review: false, advance: false, resultStatus: 'ok' };
  });
  const before = fs.readFileSync(store.path);
  expect(() => ignoreJobs(store, ['dead', 'needs_attention'], () => { throw new Error('denied'); })).toThrow('denied');
  expect(() => ignoreJobs(store, [''])).toThrow('忽略任务列表无效');
  expect(fs.readFileSync(store.path)).toEqual(before);
  expect(ignoreJobs(store, ['dead'])).toEqual({ ignored: 0, skipped: 1 });
  expect(store.load().jobs.dead.status).toBe('dead');
});
