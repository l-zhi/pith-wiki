import { expect, it } from 'vitest';
import { observeTaskCompletions } from '../src/engine/taskCompletion.js';
import type { QueueDigestDTO, QueueJobDTO } from '../src/shared/protocol.js';
const digest = (jobs: QueueJobDTO[], readError?: string): QueueDigestDTO => ({ jobs, readError, counts: { pending: 0, running: 0, completed: 0, dead: 0 }, dead: [], workerMode: 'self' });
const job = (id: string, status: QueueJobDTO['status'] = 'completed', completedAt = 'old'): QueueJobDTO => ({ id, collection: 'work', status, completedAt });

it('seeds historical completions without alerts and aggregates newly completed tasks once', () => {
  const observe = observeTaskCompletions(digest([job('old'), job('pending', 'pending')]));
  expect(observe(digest([job('old')]))).toBe(0);
  const current = digest([job('old'), job('pending', 'completed', 'now'), job('new', 'completed', 'now')]);
  expect(observe(current)).toBe(2); expect(observe(current)).toBe(0);
  const restarted = observeTaskCompletions(current); expect(restarted(current)).toBe(0);
});
it('does not count failures, cancellation, pauses or requests for review as success', () => {
  const observe = observeTaskCompletions(digest([]));
  expect(observe(digest(['dead', 'cancelled', 'paused', 'needs_attention', 'running', 'waiting_approval'].map(status => job(status, status as QueueJobDTO['status']))))).toBe(0);
});
it('counts a distinct completed attempt but ignores source availability and result projection changes', () => {
  const completed = job('same');
  const observe = observeTaskCompletions(digest([completed]));
  expect(observe(digest([{ ...completed, sourceReady: true, result: { id: 'wiki', collection: 'work', wikiPath: 'work/wiki.md' } }]))).toBe(0);
  expect(observe(digest([{ ...completed, completedAt: 'later', attemptCount: 2 }]))).toBe(1);
});
it('preserves the baseline across read errors and safely seeds the first successful read after an initial failure', () => {
  const observe = observeTaskCompletions(digest([job('old')]));
  expect(observe(digest([], 'broken'))).toBe(0);
  expect(observe(digest([job('old'), job('new')]))).toBe(1);
  const unseeded = observeTaskCompletions(digest([], 'broken'));
  expect(unseeded(digest([job('old')]))).toBe(0);
});
