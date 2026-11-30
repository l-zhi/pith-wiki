import type { QueueJobDTO } from '../../shared/protocol';

export const taskStatusOptions = [
  ['pending', '排队中'], ['running', '处理中'], ['dead', '处理失败'],
  ['needs_attention', '待核对'], ['waiting_approval', '待确认'], ['completed', '已完成'],
  ['paused', '已暂停'], ['cancelled', '已取消'], ['ignored', '已忽略'],
] as const;
export type TaskStatusFilter = '' | typeof taskStatusOptions[number][0];
export interface TaskFilters {
  keyword: string;
  source: string;
  status: TaskStatusFilter;
  from: string;
  to: string;
}

/** Calendar days use the same local timezone as the displayed task timestamp. */
export function taskDateKey(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function filterTasks(jobs: QueueJobDTO[], filters: TaskFilters): QueueJobDTO[] {
  const words = filters.keyword.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return jobs.filter(job => {
    if (filters.source && job.collection !== filters.source) return false;
    const status = job.status === 'cancelled' && job.ignoredAt ? 'ignored' : job.status;
    if (filters.status && status !== filters.status) return false;
    if (filters.from || filters.to) {
      const day = taskDateKey(job.enqueuedAt);
      if (!day || (filters.from && day < filters.from) || (filters.to && day > filters.to)) return false;
    }
    const text = [job.title, job.file, job.id, job.collection, job.stage].filter(Boolean).join(' ').toLocaleLowerCase();
    return words.every(word => text.includes(word));
  });
}
