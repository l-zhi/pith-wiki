import crypto from 'node:crypto';
import { scheduleTimeZone } from '@core/schedule/types.js';
import type { ScheduleService } from '@core/schedule/service.js';
import type { QueueStore } from '@core/wiki/queue/store.js';
import { settleLegacyScheduledFailures } from '@core/wiki/queue/control.js';
import { pushEvent, type QueueJob } from '@core/wiki/queue/state.js';
import type { EngineEvent } from '../shared/protocol.js';
import { resolveDatePlaceholders } from '../shared/placeholders.js';

/** Timer only admits durable work. The existing queue worker owns execution. */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(
    private readonly service: ScheduleService,
    private readonly store: QueueStore,
    private readonly emit: (event: EngineEvent) => void,
    private readonly onError: (message: string) => void,
    private readonly outputCollection = 'output',
  ) {}

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), 30_000);
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  runNow(taskId: string): string {
    settleLegacyScheduledFailures(this.store);
    const id = this.admit(taskId, new Date().toISOString(), 'ok', false);
    this.emit({ kind: 'schedule.update' });
    return id;
  }

  tick(now = new Date()): void {
    try {
      settleLegacyScheduledFailures(this.store);
      // Repair a crash between queue commit and schedule acknowledgement/history commit.
      for (const job of Object.values(this.store.load().jobs)) this.reconcile(job);
      const active = new Set(Object.values(this.store.load().jobs)
        .filter(job => job.scheduled && ['pending', 'paused', 'running'].includes(job.status))
        .map(job => `${job.scheduled!.taskId}:${job.scheduled!.taskCreatedAt}`));
      for (const due of this.service.computeDue(now)) {
        // Only live work blocks overlap; a failed occurrence does not block the next date.
        const dueTask = this.service.get(due.taskId);
        if (!dueTask || active.has(`${due.taskId}:${dueTask.createdAt}`)) continue;
        if (due.action === 'skip') {
          const task = this.service.get(due.taskId)!;
          this.service.recordRun(due.taskId, {
            runId: occurrenceId(task.id, task.createdAt, JSON.stringify(task.schedule), due.fireTime),
            sessionId: '', firedAt: due.fireTime, status: 'skipped',
          }, due.fireTime);
        } else {
          this.admit(due.taskId, due.fireTime, due.status === 'catchUp' ? 'catchUp' : 'ok', true);
        }
      }
      // Do not consume the catch-up window before durable admission succeeds.
      this.service.markTick(now);
      this.emit({ kind: 'schedule.update' });
    } catch (error) { this.onError(`schedule tick failed: ${(error as Error).message}`); }
  }

  /** Idempotent history projection; called after a job settles and on every startup. */
  reconcile(job: QueueJob): void {
    const payload = job.scheduled;
    if (!payload) return;
    if (payload.advance) this.service.markEnqueued(payload.taskId, payload.fireTime, payload.taskCreatedAt, payload.scheduleKey);
    if (!['completed', 'dead', 'needs_attention', 'cancelled'].includes(job.status) || job.scheduleRecorded) return;
    const task = this.service.get(payload.taskId);
    if (task?.createdAt === payload.taskCreatedAt) {
      const runId = `${job.id}-${job.attemptCount ?? 0}`;
      const verifiedRun = job.verifiedAt ? task.runs.find(run => run.runId === runId) : undefined;
      this.service.recordRun(payload.taskId, {
        runId, sessionId: job.sessionId ?? '', firedAt: payload.fireTime,
        status: job.verifiedAt ? 'failed' : job.status === 'completed' ? payload.resultStatus : job.status === 'cancelled' ? 'skipped' : 'failed',
        preview: job.preview, error: job.lastError,
        ...verifiedRun, verifiedAt: job.verifiedAt,
      });
    }
    this.store.mutate(state => { if (state.jobs[job.id]) state.jobs[job.id].scheduleRecorded = true; });
    this.emit({ kind: 'schedule.update' });
  }

  private admit(taskId: string, fireTime: string, status: 'ok' | 'catchUp', advance: boolean): string {
    const task = this.service.get(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    const scheduleKey = JSON.stringify(task.schedule);
    const id = advance ? occurrenceId(taskId, task.createdAt, scheduleKey, fireTime) : `manual-${crypto.randomUUID()}`;
    const existing = Object.values(this.store.load().jobs).find(job => job.scheduled?.taskId === taskId && job.scheduled.taskCreatedAt === task.createdAt &&
      ['pending', 'paused', 'running'].includes(job.status));
    if (existing && existing.id !== id) throw new Error('此定时任务已有排队、执行或暂停记录，请等待完成或取消后再执行。');
    const subpath = this.service.ensureOutputSubpath(taskId);
    this.store.mutate(state => {
      if (state.jobs[id]) return;
      state.jobs[id] = {
        id, collection: this.outputCollection, force: false, status: 'pending', attempts: 0,
        enqueuedAt: new Date().toISOString(), stage: '等待执行',
        scheduled: {
          taskId, taskCreatedAt: task.createdAt, scheduleKey, fireTime, advance, resultStatus: status,
          input: resolveDatePlaceholders(task.input, new Date(fireTime), scheduleTimeZone(task.schedule)),
          title: resolveDatePlaceholders(task.title ?? task.input.split('\n')[0].slice(0, 48), new Date(fireTime), scheduleTimeZone(task.schedule)),
          outputSubpath: subpath, requireApproval: task.requireApproval, review: task.review,
        },
      };
      pushEvent(state, { jobId: id, ts: state.jobs[id].enqueuedAt, kind: 'enqueued' });
    });
    if (advance) this.service.markEnqueued(taskId, fireTime, task.createdAt, scheduleKey);
    return id;
  }
}

function occurrenceId(taskId: string, createdAt: string, schedule: string, fireTime: string): string {
  return 'scheduled-' + crypto.createHash('sha256').update(JSON.stringify([taskId, createdAt, schedule, fireTime])).digest('hex').slice(0, 24);
}
