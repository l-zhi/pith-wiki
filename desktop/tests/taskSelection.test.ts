import { expect, it } from 'vitest';
import type { QueueJobDTO } from '../src/shared/protocol';
import { taskSelection } from '../src/renderer/src/taskSelection';

const job = (id: string, patch: Partial<QueueJobDTO> = {}): QueueJobDTO => ({ id, collection: 'work', status: 'dead', ...patch });
const ids = (jobs: QueueJobDTO[]) => jobs.map(j => j.id);

it('only submits explicitly selected tasks in the visible list', () => {
  const rows = [job('a'), job('b'), job('c')];
  expect(taskSelection(rows, new Set()).retryable).toEqual([]);
  const selection = taskSelection(rows, new Set(['b', 'hidden']));
  expect(ids(selection.retryable)).toEqual(['b']);
  expect(ids(selection.ignorable)).toEqual(['b']);
});

it('keeps uncertain or protected work out of bulk retries', () => {
  const rows = [job('failed'), job('review', { status: 'needs_attention' }),
    job('moved', { sourceLocationReview: { revision: 'r', candidates: [] } }),
    job('scheduled', { scheduled: true }), job('restricted', { accessRestricted: true }),
    job('running', { status: 'running' }), job('done', { status: 'completed' }),
    job('approval', { status: 'waiting_approval' }), job('ignored', { status: 'cancelled' })];
  const selection = taskSelection(rows, new Set(ids(rows)));
  expect(ids(selection.selectable)).toEqual(['failed', 'review', 'moved']);
  expect(ids(selection.retryable)).toEqual(['failed']);
  expect(ids(selection.ignorable)).toEqual(['failed', 'review', 'moved']);
});

it('re-evaluates selections after live status changes or filtering', () => {
  const selected = new Set(['a', 'b']);
  expect(ids(taskSelection([job('a'), job('b')], selected).retryable)).toEqual(['a', 'b']);
  expect(ids(taskSelection([job('a', { status: 'running' }), job('b')], selected).retryable)).toEqual(['b']);
  expect(taskSelection([job('c')], selected).selected).toEqual([]);
});
