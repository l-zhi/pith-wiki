import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';
import { retryDeadJobs } from '../src/wiki/queue/control.js';

let dir: string, store: QueueStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-batch-retry-'));
  store = new QueueStore(path.join(dir, 'queue.json'));
  store.mutate(s => {
    for (const [id, status] of Object.entries({ a: 'dead', b: 'dead', done: 'completed', running: 'running', pending: 'pending', uncertain: 'needs_attention' }) as [string, 'dead' | 'completed' | 'running' | 'pending' | 'needs_attention'][]) {
      s.jobs[id] = { id, file: path.join(dir, `${id}.png`), collection: 'work', status, processing: 'source', force: false,
        attempts: 3, attemptCount: 7, enqueuedAt: '2026-11-01', lastError: 'old failure', nextEarliestRunAt: '2999-01-01' };
    }
  });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('retries selected failures once in one commit, preserving other jobs and retained originals', () => {
  const original = path.join(dir, 'a.png'); fs.writeFileSync(original, 'retained bytes');
  const before = store.load(); const changed = vi.fn(); store.onChange(changed);
  expect(retryDeadJobs(store, ['a', 'a', 'done', 'running', 'pending', 'uncertain', 'missing']))
    .toEqual({ retried: 1, skipped: 5 });
  const after = store.load();
  expect(after.jobs.a).toMatchObject({ status: 'pending', attempts: 0, attemptCount: 7, processing: 'source', force: false });
  expect(after.jobs.a.lastError).toBeUndefined(); expect(after.jobs.a.nextEarliestRunAt).toBeUndefined();
  for (const id of ['b', 'done', 'running', 'pending', 'uncertain']) expect(after.jobs[id]).toEqual(before.jobs[id]);
  expect(fs.readFileSync(original, 'utf8')).toBe('retained bytes'); expect(changed).toHaveBeenCalledOnce();
  expect(retryDeadJobs(store, ['a'])).toEqual({ retried: 0, skipped: 1 });
});

it('excludes scheduled writes and source-location decisions even when a failure is marked dead', () => {
  store.mutate(s => {
    delete s.jobs.a.file;
    s.jobs.a.scheduled = { taskId: 'one', taskCreatedAt: '2026-01-01', scheduleKey: 'once', fireTime: '2026-01-01',
      input: 'External write', title: '', outputSubpath: '', requireApproval: true, review: false, advance: false, resultStatus: 'ok' };
    s.jobs.b.sourceLocationReview = { revision: 'a'.repeat(64), wikiPaths: ['work/old.md'] };
  });
  const before = store.load().jobs;
  expect(retryDeadJobs(store)).toEqual({ retried: 0, skipped: 2 });
  expect(store.load().jobs).toEqual(before);
});

it('rechecks access before any batch mutation, without partially requeuing a denied batch', () => {
  const before = fs.readFileSync(store.path);
  expect(() => retryDeadJobs(store, ['a', 'b'], job => { if (job.id === 'b') throw new Error('access denied'); })).toThrow('access denied');
  expect(fs.readFileSync(store.path)).toEqual(before);
});
