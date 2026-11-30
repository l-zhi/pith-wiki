import type { QueueJobDTO } from '../../shared/protocol';

export const canBatchIgnore = (job: QueueJobDTO) =>
  ['dead', 'needs_attention'].includes(job.status) && !job.scheduled && !job.accessRestricted;
export const canBatchRetry = (job: QueueJobDTO) =>
  canBatchIgnore(job) && job.status === 'dead' && !job.sourceLocationReview;

/** Re-evaluate against the visible live rows; never submit hidden or stale selections. */
export function taskSelection(tasks: QueueJobDTO[], ids: ReadonlySet<string>) {
  const selectable = tasks.filter(canBatchIgnore);
  const selected = selectable.filter(job => ids.has(job.id));
  return { selectable, selected, retryable: selected.filter(canBatchRetry), ignorable: selected };
}
