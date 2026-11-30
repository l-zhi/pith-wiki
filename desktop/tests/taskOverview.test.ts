import { expect, it } from 'vitest';
import type { QueueJobDTO } from '../src/shared/protocol';
import { summarizeTasks } from '../src/renderer/src/taskOverview';
import { filterTasks } from '../src/renderer/src/taskFilters';

it('partitions all tasks and matches each segment to the same status filter, including ignored', () => {
  const statuses = ['pending', 'running', 'dead', 'needs_attention', 'waiting_approval', 'completed', 'paused', 'cancelled'] as const;
  const jobs: QueueJobDTO[] = statuses.map((status, i) => ({ id: String(i), collection: '工作', status, file: `/file/${i}.png` }));
  jobs.push({ id: 'ignored', collection: '工作', status: 'cancelled', ignoredAt: '2026-11-13' });
  const summary = summarizeTasks(jobs);
  expect(summary.statuses.reduce((sum, s) => sum + s.count, 0)).toBe(jobs.length);
  for (const segment of summary.statuses) expect(segment.count).toBe(filterTasks(jobs, { keyword: '', source: '', status: segment.key, from: '', to: '' }).length);
});

it('counts distinct source paths rather than repeated runs or same basenames; schedules are tasks only', () => {
  const jobs: QueueJobDTO[] = [
    { id: '1', collection: '工作', status: 'dead', file: '/one/a.png' },
    { id: '2', collection: '工作', status: 'completed', file: '/one/a.png' },
    { id: '3', collection: '工作', status: 'completed', file: '/two/a.png' },
    { id: '4', collection: 'output', status: 'completed', scheduled: true, file: '/output/a.md' },
  ];
  const summary = summarizeTasks(jobs);
  expect(summary.total).toBe(4);
  expect(summary.files).toBe(2);
  expect(summary.collections).toEqual([{ name: '工作', count: 3, files: 2 }, { name: 'output', count: 1, files: 0 }]);
  expect(summarizeTasks([]).files).toBe(0);
});
