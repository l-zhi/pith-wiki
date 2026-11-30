import { expect, it } from 'vitest';
import type { QueueJobDTO } from '../src/shared/protocol';
import { sortTasks, taskStatusLabel } from '../src/renderer/src/taskSort';

const job = (id: string, fields: Partial<QueueJobDTO> = {}): QueueJobDTO => ({ id, collection: '工作', status: 'dead', ...fields });
const ids = (jobs: QueueJobDTO[]) => jobs.map(j => j.id);
it('sorts dates chronologically across the full dataset before pagination without mutating it', () => {
  const jobs = Array.from({ length: 100 }, (_, i) => job(String(i), { enqueuedAt: new Date(2026, 0, i + 1).toISOString() }));
  expect(ids(sortTasks(jobs, { key: 'enqueuedAt', direction: 'desc' }).slice(0, 2))).toEqual(['99', '98']);
  expect(jobs[0].id).toBe('0');
});
it('sorts numbers numerically and leaves missing legacy values at the end in both directions', () => {
  const jobs = [job('missing'), job('ten', { attemptCount: 10 }), job('two', { attemptCount: 2 }), job('zero', { attemptCount: 0 })];
  expect(ids(sortTasks(jobs, { key: 'attemptCount', direction: 'asc' }))).toEqual(['zero', 'two', 'ten', 'missing']);
  expect(ids(sortTasks(jobs, { key: 'attemptCount', direction: 'desc' }))).toEqual(['ten', 'two', 'zero', 'missing']);
  for (const direction of ['asc', 'desc'] as const) {
    expect(ids(sortTasks([job('bad', { enqueuedAt: 'bad' }), job('ok', { enqueuedAt: '2026-11-13' }), job('absent')], { key: 'enqueuedAt', direction }))).toEqual(['ok', 'bad', 'absent']);
  }
});
it('uses natural name ordering, displayed source names and stable equal values', () => {
  const jobs = [job('ten', { title: '文件10' }), job('two', { file: '/tmp/文件2' }), job('one', { title: '文件1' })];
  expect(ids(sortTasks(jobs, { key: 'name', direction: 'asc' }))).toEqual(['one', 'two', 'ten']);
  expect(ids(sortTasks([job('b', { collection: 'B' }), job('a', { collection: 'A' })], { key: 'collection', direction: 'asc' }))).toEqual(['a', 'b']);
  expect(ids(sortTasks(jobs, { key: 'collection', direction: 'desc' }))).toEqual(['ten', 'two', 'one']);
});
it('sorts actual stage/status labels including ignored tasks and source-only records', () => {
  const jobs = [job('ignored', { status: 'cancelled', ignoredAt: '2026-11-13' }), job('cancelled', { status: 'cancelled' }), job('source', { sourceReady: true })];
  expect(taskStatusLabel(jobs[0])).toBe('已忽略');
  expect(taskStatusLabel(jobs[2])).toBe('原文已保存');
  expect(ids(sortTasks(jobs, { key: 'stage', direction: 'asc' }))).toEqual(ids(sortTasks(jobs, { key: 'status', direction: 'asc' })));
  expect(ids(sortTasks([job('z', { stage: 'Z' }), job('a', { stage: 'A' })], { key: 'stage', direction: 'asc' }))).toEqual(['a', 'z']);
});
