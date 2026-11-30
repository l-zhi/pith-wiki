import type { QueueStore } from './store.js';
import { pushEvent, type QueueJob, type QueueState } from './state.js';
import type { LibraryService } from '../library.js';
import { sourceFileObservation, confirmedSourceCandidate } from '../sourceLocations.js';

export type QueueAction = 'pause' | 'resume' | 'retry' | 'confirmRetry' | 'markCompleted' | 'cancel' | 'generateWiki' | 'confirmIndependent' | 'refreshLocation';

/** Owner-only compatibility update: retain failed attempts without requiring review or replaying them. */
export function settleLegacyScheduledFailures(store: QueueStore): void {
  const ids = Object.values(store.load().jobs).filter(job => job.scheduled && job.status === 'needs_attention').map(job => job.id);
  if (!ids.length) return;
  store.mutate(state => {
    for (const id of ids) {
      const job = state.jobs[id];
      if (!job?.scheduled || job.status !== 'needs_attention') continue;
      job.status = 'dead'; job.stage = '执行失败'; job.approvalPending = false;
      delete job.nextEarliestRunAt;
      pushEvent(state, { jobId: id, ts: new Date().toISOString(), kind: 'dead', msg: 'scheduled failure settled; no work replayed' });
    }
  });
}

function resetForRetry(state: QueueState, job: QueueJob, now: string): void {
  job.status = 'pending'; job.stage = '等待处理'; job.attempts = 0;
  delete job.scheduleRecorded; delete job.lastError; delete job.cancelRequestedAt;
  delete job.verifiedAt; delete job.cancelledAt; delete job.completedAt; delete job.nextEarliestRunAt;
  pushEvent(state, { jobId: job.id, ts: now, kind: 'reset', msg: 'manual retry' });
}

/** Commit a visible batch once, rechecking eligibility under the existing queue lock. */
export function retryDeadJobs(store: QueueStore, ids?: string[], assertAccess?: (job: QueueJob) => void) {
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 10000 || ids.some(id => typeof id !== 'string' || !id)))
    throw new Error('重试任务列表无效，请刷新后重试。');
  let retried = 0, skipped = 0;
  store.mutate(state => {
    const selected = ids === undefined ? Object.values(state.jobs).filter(job => job.status === 'dead').map(job => job.id) : [...new Set(ids)];
    const candidates = selected.flatMap(id => {
      const job = state.jobs[id];
      if (!job || job.status !== 'dead' || job.scheduled || job.sourceLocationReview) { skipped++; return []; }
      return [job];
    });
    for (const job of candidates) assertAccess?.(job);
    const now = new Date().toISOString();
    for (const job of candidates) resetForRetry(state, job, now);
    retried = candidates.length;
  });
  return { retried, skipped };
}

/** Dismiss source failures without deleting records, accepting a review or replaying work. */
export function ignoreJobs(store: QueueStore, ids: string[], assertAccess?: (job: QueueJob) => void) {
  if (!Array.isArray(ids) || ids.length > 10000 || ids.some(id => typeof id !== 'string' || !id))
    throw new Error('忽略任务列表无效，请刷新后重试。');
  let ignored = 0, skipped = 0;
  store.mutate(state => {
    const candidates = [...new Set(ids)].flatMap(id => {
      const job = state.jobs[id];
      if (!job || !['dead', 'needs_attention'].includes(job.status) || job.scheduled) { skipped++; return []; }
      return [job];
    });
    for (const job of candidates) assertAccess?.(job);
    const now = new Date().toISOString();
    for (const job of candidates) {
      job.status = 'cancelled'; job.stage = '已忽略';
      job.ignoredAt = now; job.cancelledAt = now; job.cancelRequestedAt = now;
      delete job.nextEarliestRunAt;
      pushEvent(state, { jobId: job.id, ts: now, kind: 'cancelled', msg: 'user ignored task; existing files and review evidence retained' });
    }
    ignored = candidates.length;
  });
  return { ignored, skipped };
}

/** Same-process controls; the host must hold the worker lock before exposing this operation. */
export function controlJob(store: QueueStore, id: string, action: QueueAction, running: Map<string, AbortController>, sourceRevision?: string) {
  const state = store.mutate(state => {
    const job = state.jobs[id];
    if (!job) throw new Error('任务不存在，请刷新列表。');
    const now = new Date().toISOString();
    if (job.sourceLocationReview && job.sourceLocationAcceptedRevision !== job.sourceLocationReview.revision && (action === 'retry' || action === 'confirmRetry'))
      throw new Error('请先核对原文位置，或明确将此文件作为独立资料处理。');
    if (action === 'generateWiki' && job.wikiRequestedAt && !job.scheduled && !job.wikiVersion) return;
    if (action === 'refreshLocation' && job.status === 'needs_attention' && job.file && job.sourceLocationReview) {
      const observed = sourceFileObservation(job.file);
      if (!observed) throw new Error('原文件暂不可读，无法核对位置。');
      job.sourceLocationReview.revision = observed.revision;
      job.stage = '核对原文位置'; job.lastError = '已重新核对当前文件，请确认移动关系或将其作为独立资料处理。';
    } else if (action === 'confirmIndependent' && job.status === 'needs_attention' && job.file && job.sourceLocationReview) {
      if (!sourceRevision || sourceRevision !== job.sourceLocationReview.revision || sourceFileObservation(job.file)?.revision !== sourceRevision)
        throw new Error('原文件已变化，请重新核对来源位置。');
      job.sourceLocationAcceptedRevision = sourceRevision;
      delete job.sourceLocationAcceptedHash;
      delete job.lastError; delete job.nextEarliestRunAt; delete job.completedAt;
      job.status = 'pending'; job.stage = '已确认独立资料，等待处理';
      pushEvent(state, { jobId: id, ts: now, kind: 'enqueued', msg: 'user confirmed this source revision as independent' });
    } else if (action === 'generateWiki' && !job.scheduled && !job.wikiVersion && job.processing === 'source' &&
        job.status === 'completed' && job.parsedSource?.contentHash && !job.finalEntryId && !job.finalWikiPath) {
      job.processing = 'wiki'; job.wikiRequestedAt = now; job.status = 'pending'; job.stage = '等待生成 Wiki'; job.attempts = 0;
      delete job.completedAt; delete job.lastError; delete job.nextEarliestRunAt;
      pushEvent(state, { jobId: id, ts: now, kind: 'enqueued', msg: 'user requested Wiki from retained source' });
    } else if (action === 'pause' && job.status === 'pending') {
      job.status = 'paused';
      job.stage = '已暂停';
      pushEvent(state, { jobId: id, ts: now, kind: 'paused' });
    } else if (action === 'resume' && job.status === 'paused') {
      job.status = 'pending';
      job.stage = '等待处理';
      delete job.nextEarliestRunAt;
      pushEvent(state, { jobId: id, ts: now, kind: 'resumed' });
    } else if (action === 'markCompleted' && job.status === 'needs_attention' && !job.sourceLocationReview && !job.scheduled) {
      job.status = 'completed'; job.stage = '验证通过，已标记完成'; job.verifiedAt = now;
      job.completedAt ??= now;
      delete job.nextEarliestRunAt; delete job.cancelRequestedAt; delete job.approvalPending;
      // Re-project manual verification without rewriting the original execution outcome.
      delete job.scheduleRecorded;
      pushEvent(state, { jobId: id, ts: now, kind: 'ok', msg: 'user verified existing results and marked complete; no work replayed' });
    } else if ((action === 'retry' && job.status === 'dead') ||
      (action === 'confirmRetry' && job.status === 'needs_attention')) {
      if (job.scheduled && Object.values(state.jobs).some(other => other.id !== id &&
        other.scheduled?.taskId === job.scheduled!.taskId && other.scheduled.taskCreatedAt === job.scheduled!.taskCreatedAt &&
        ['pending', 'running', 'paused'].includes(other.status)))
        throw new Error('此定时任务已有执行中的记录，请等待完成后再重试。');
      resetForRetry(state, job, now);
    } else if (action === 'cancel' && ['pending', 'paused', 'dead', 'running', 'needs_attention'].includes(job.status)) {
      job.cancelRequestedAt = now;
      job.stage = job.status === 'running' ? '正在取消' : '已停止执行';
      if (job.status !== 'running') { job.status = 'cancelled'; job.cancelledAt = now; }
      pushEvent(state, { jobId: id, ts: now, kind: job.status === 'running' ? 'cancel_requested' : 'cancelled' });
    } else throw new Error('任务状态已变化，此操作不再适用，请刷新。');
  });
  if (action === 'cancel') running.get(id)?.abort();
  return state.jobs[id];
}

/** Recover a completed position confirmation even if its subsequent queue update was interrupted. */
export function reuseConfirmedSourceJobs(store: QueueStore, library: LibraryService, onlyId?: string): Set<string> {
  const matches = new Map<string, NonNullable<ReturnType<typeof confirmedSourceCandidate>>>();
  for (const job of Object.values(store.load().jobs)) {
    if (onlyId && job.id !== onlyId || job.status !== 'needs_attention' || !job.file || !job.sourceLocationReview) continue;
    const entry = confirmedSourceCandidate(library, job.file, job.sourceLocationReview.wikiPaths);
    if (entry) matches.set(job.id, entry);
  }
  if (!matches.size) return new Set();
  const reused = new Set<string>();
  store.mutate(state => {
    for (const [id, entry] of matches) {
      const job = state.jobs[id];
      if (!job || job.status !== 'needs_attention' || !job.sourceLocationReview?.wikiPaths.includes(entry.wikiPath!)) continue;
      job.status = 'completed'; job.finalEntryId = entry.id; job.finalWikiPath = entry.wikiPath;
      job.completedAt = new Date().toISOString(); job.stage = '已确认原文位置，复用已有 Wiki';
      delete job.sourceLocationReview; delete job.lastError; delete job.sourceAvailability; delete job.nextEarliestRunAt;
      delete job.sourceLocationAcceptedRevision;
      delete job.sourceLocationAcceptedHash;
      pushEvent(state, { ts: job.completedAt, jobId: id, kind: 'skipped', msg: 'confirmed source location; existing Wiki reused' });
      reused.add(id);
    }
  });
  return reused;
}
