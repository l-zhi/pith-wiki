import type { QueueJobDTO } from '../../shared/protocol';
import { taskStatusOptions } from './taskFilters';

/** Queue projections only: file counts are distinct queued source paths, not a library inventory. */
export function summarizeTasks(jobs: QueueJobDTO[]) {
  const files = (items: QueueJobDTO[]) => new Set(items.filter(j => !j.scheduled && j.file).map(j => j.file)).size;
  const statuses = taskStatusOptions.map(([key, label]) => {
    const items = jobs.filter(j => (j.status === 'cancelled' && j.ignoredAt ? 'ignored' : j.status) === key);
    return { key, label, count: items.length, files: files(items) };
  });
  const collections = [...new Set(jobs.map(j => j.collection))].map(name => {
    const items = jobs.filter(j => j.collection === name);
    return { name, count: items.length, files: files(items) };
  }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
  return { statuses, collections, total: jobs.length, files: files(jobs) };
}
