import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';
import { controlJob } from '../src/wiki/queue/control.js';

let dir: string, store: QueueStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-verify-task-'));
  store = new QueueStore(path.join(dir, 'queue.json'));
  store.mutate(s => { s.jobs.one = { id: 'one', file: path.join(dir, 'source.md'), collection: 'work', force: false,
    status: 'needs_attention', attempts: 1, attemptCount: 2, enqueuedAt: '2026-11-12T02:00:00Z',
    completedAt: '2026-11-12T02:01:00Z', sessionId: 'session', finalWikiPath: 'work/existing.md',
    lastError: 'interrupted', scheduleRecorded: true }; });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('persists explicit verification without re-running, rewriting outputs or erasing failure evidence', () => {
  const file = path.join(dir, 'source.md'); fs.writeFileSync(file, 'existing Wiki bytes');
  const result = controlJob(store, 'one', 'markCompleted', new Map());
  expect(result).toMatchObject({ status: 'completed', stage: '验证通过，已标记完成', verifiedAt: expect.any(String),
    completedAt: '2026-11-12T02:01:00Z', attempts: 1, attemptCount: 2, sessionId: 'session',
    finalWikiPath: 'work/existing.md', lastError: 'interrupted' });
  expect(new QueueStore(store.path).load().jobs.one).toEqual(result);
  expect(fs.readFileSync(file, 'utf8')).toBe('existing Wiki bytes');
  expect(store.load().events.at(-1)?.msg).toContain('user verified');
  expect(() => controlJob(store, 'one', 'confirmRetry', new Map())).toThrow(/状态/);
});

it.each(['running', 'pending', 'completed', 'dead', 'cancelled'] as const)('does not mark a %s task as verified', status => {
  store.mutate(s => { s.jobs.one.status = status; });
  const before = store.load();
  expect(() => controlJob(store, 'one', 'markCompleted', new Map())).toThrow(/状态/);
  expect(store.load()).toEqual(before);
});

it('cannot use completion to bypass source-location verification', () => {
  store.mutate(s => { s.jobs.one.sourceLocationReview = { revision: 'a'.repeat(64), wikiPaths: ['work/existing.md'] }; });
  expect(() => controlJob(store, 'one', 'markCompleted', new Map())).toThrow(/状态/);
  expect(store.load().jobs.one.status).toBe('needs_attention');
});

it('keeps explicit re-execution separate from completion', () => {
  const result = controlJob(store, 'one', 'confirmRetry', new Map());
  expect(result.status).toBe('pending'); expect(result.verifiedAt).toBeUndefined();
  expect(result.sessionId).toBe('session'); expect(result.finalWikiPath).toBe('work/existing.md');
});
