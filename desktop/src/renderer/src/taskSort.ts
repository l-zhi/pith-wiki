import type { QueueJobDTO } from '../../shared/protocol';

export const taskSortColumns = [
  ['name', '任务名称'], ['collection', '来源集合'], ['enqueuedAt', '加入时间'],
  ['stage', '当前步骤'], ['status', '状态 / 进度'], ['attemptCount', '尝试次数'],
] as const;
export type TaskSortKey = typeof taskSortColumns[number][0];
export interface TaskSort { key: TaskSortKey; direction: 'asc' | 'desc' }
const labels = { pending: '排队中', running: '处理中', dead: '处理失败', completed: '已完成', paused: '已暂停', cancelled: '已取消', needs_attention: '待核对', waiting_approval: '待确认' };
export const taskName = (job: QueueJobDTO) => job.title || job.file?.split(/[\\/]/).pop() || job.id;
export const taskCollection = (job: QueueJobDTO) => job.scheduled ? `定时任务 · ${job.collection}` : job.collection;
export const taskStatusLabel = (job: QueueJobDTO) => job.status === 'running' && job.cancelRequestedAt ? '正在取消'
  : job.status === 'cancelled' && job.ignoredAt ? '已忽略' : job.sourceReady ? '原文已保存' : labels[job.status];
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

/** Sort the whole filtered projection; missing legacy values remain last in either direction. */
export function sortTasks(jobs: QueueJobDTO[], sort: TaskSort): QueueJobDTO[] {
  const value = (job: QueueJobDTO): string | number | undefined => {
    switch (sort.key) {
      case 'name': return taskName(job);
      case 'collection': return taskCollection(job);
      case 'stage': return job.stage || taskStatusLabel(job);
      case 'status': return taskStatusLabel(job);
      case 'enqueuedAt': {
        const timestamp = job.enqueuedAt ? Date.parse(job.enqueuedAt) : NaN;
        return Number.isFinite(timestamp) ? timestamp : undefined;
      }
      case 'attemptCount': return Number.isFinite(job.attemptCount) ? job.attemptCount : undefined;
    }
  };
  return jobs.map((job, index) => ({ job, index, value: value(job) })).sort((a, b) => {
    if (a.value === undefined || b.value === undefined) {
      return a.value === b.value ? a.index - b.index : a.value === undefined ? 1 : -1;
    }
    const comparison = typeof a.value === 'number' && typeof b.value === 'number'
      ? a.value - b.value : collator.compare(String(a.value), String(b.value));
    return comparison * (sort.direction === 'asc' ? 1 : -1) || a.index - b.index;
  }).map(item => item.job);
}
