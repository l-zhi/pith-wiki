import { describe, expect, it } from 'vitest';
import type { QueueJobDTO } from '../src/shared/protocol';
import { filterTasks, taskDateKey, type TaskFilters } from '../src/renderer/src/taskFilters';

const defaults: TaskFilters = { keyword: '', source: '', status: '', from: '', to: '' };
const job = (id: string, values: Partial<QueueJobDTO> = {}): QueueJobDTO => ({ id, collection: '工作', status: 'dead', ...values });
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).toISOString();

describe('dashboard filtering', () => {
  it('combines keywords, source, status and inclusive local dates across the whole dataset', () => {
    const jobs = [job('before', { title: '日报 PNG', enqueuedAt: at(11, 23, 59) }),
      job('start', { title: '日报', file: '/archive/report.PNG', enqueuedAt: at(12, 0) }),
      job('end', { title: '日报', file: '/archive/report.png', enqueuedAt: at(12, 23, 59) }),
      job('after', { title: '日报 PNG', enqueuedAt: at(13, 0) }),
      job('done', { title: '日报 PNG', status: 'completed', enqueuedAt: at(12, 12) }),
      job('other', { title: '日报 PNG', collection: '读书', enqueuedAt: at(12, 12) })];
    expect(filterTasks(jobs, { keyword: ' 日报 png ', source: '工作', status: 'dead', from: '2026-11-12', to: '2026-11-12' }).map(j => j.id)).toEqual(['start', 'end']);
    expect(jobs).toHaveLength(6);
  });

  it('separates ignored tasks from cancelled tasks without changing persisted states', () => {
    const jobs = [job('ignored', { status: 'cancelled', ignoredAt: at(12, 12) }), job('cancelled', { status: 'cancelled' }), job('failed')];
    expect(filterTasks(jobs, { ...defaults, status: 'ignored' }).map(j => j.id)).toEqual(['ignored']);
    expect(filterTasks(jobs, { ...defaults, status: 'cancelled' }).map(j => j.id)).toEqual(['cancelled']);
    expect(filterTasks(jobs, defaults)).toHaveLength(3);
  });

  it('keeps undated legacy tasks unless dates are filtered and supports open-ended ranges', () => {
    const jobs = [job('legacy'), job('invalid', { enqueuedAt: 'bad' }), job('early', { enqueuedAt: at(11, 12) }), job('late', { enqueuedAt: at(13, 12) })];
    expect(filterTasks(jobs, defaults)).toHaveLength(4);
    expect(filterTasks(jobs, { ...defaults, from: '2026-11-12' }).map(j => j.id)).toEqual(['late']);
    expect(filterTasks(jobs, { ...defaults, to: '2026-11-12' }).map(j => j.id)).toEqual(['early']);
    expect(filterTasks(jobs, { ...defaults, from: '2026-11-13', to: '2026-11-11' })).toEqual([]);
    expect(taskDateKey(at(12, 23, 59))).toBe('2026-11-12');
    expect(taskDateKey('bad')).toBe('');
  });
});
