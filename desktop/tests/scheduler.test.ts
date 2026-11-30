import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScheduleService } from '../../src/schedule/service.js';
import { ScheduleStore } from '../../src/schedule/store.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { LibraryService } from '../../src/wiki/library.js';
import { runQueue, type RunQueueOptions } from '../../src/wiki/queue/runner.js';
import type { QueueJob } from '../../src/wiki/queue/state.js';
import { controlJob } from '../../src/wiki/queue/control.js';
import type { HydrationService } from '../../src/wiki/hydration.js';
import { Scheduler } from '../src/engine/scheduler.js';

let dir: string;
let svc: ScheduleService;
let queue: QueueStore;
let library: LibraryService;
let scheduler: Scheduler;
let errors: string[];
const fireTime = '2026-06-20T09:00:00.000Z';
const tickAt = new Date('2026-06-20T09:01:00Z');
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-eng-'));
  svc = new ScheduleService(new ScheduleStore(path.join(dir, 'schedule.json')));
  queue = new QueueStore(path.join(dir, 'queue.json'));
  library = new LibraryService(path.join(dir, 'wiki'));
  errors = [];
  scheduler = new Scheduler(svc, queue, () => {}, message => errors.push(message));
});
afterEach(() => { scheduler.stop(); library.flushIndex(); fs.rmSync(dir, { recursive: true, force: true }); });
const create = () => svc.create({ input: 'Read ${yyyy-mm-dd}', title: 'Daily', schedule: { kind: 'once', at: fireTime } });
const jobs = () => Object.values(queue.load().jobs);
function execute(executeScheduled?: RunQueueOptions['executeScheduled']) {
  return runQueue({ store: queue, library, hydrator: { hydrate: () => { throw new Error('unexpected hydration'); } } as unknown as HydrationService,
    executeScheduled, onJobSettled: job => scheduler.reconcile(job), concurrency: 2, maxAttempts: 3, backoffMs: [1],
    logDir: path.join(dir, 'logs'), signal: new AbortController().signal, log: () => {} });
}

describe('durable scheduled admission and execution', () => {
  it('freezes zoned date placeholders with the admitted occurrence', () => {
    const task = svc.create({ input: 'Read ${yyyy-mm-dd -1}', title: '${yyyy-mm-dd}',
      schedule: { kind: 'cron', expr: '0 0 * * *', tz: 'Asia/Shanghai' } }, new Date('2026-11-10T15:00:00Z'));
    scheduler.tick(new Date('2026-11-10T16:00:00Z'));
    expect(jobs()[0].scheduled).toMatchObject({ fireTime: '2026-11-10T16:00:00.000Z', title: '2026-11-11', input: 'Read 2026-11-10' });
    svc.update(task.id, { schedule: { kind: 'cron', expr: '0 0 * * *', tz: 'America/New_York' } });
    expect(jobs()[0].scheduled).toMatchObject({ title: '2026-11-11', input: 'Read 2026-11-10' });
    expect(errors).toEqual([]);
  });
  it('tick only queues a snapshot; the worker executes once and records history', async () => {
    const task = create();
    scheduler.tick(tickAt);
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({ status: 'pending', scheduled: { input: 'Read 2026-06-20', outputSubpath: 'daily' } });
    expect(svc.get(task.id)?.lastFiredAt).toBe(fireTime);
    expect(svc.get(task.id)?.runs).toHaveLength(0);
    const handler = vi.fn(async () => ({ sessionId: 'sess1', status: 'ok' as const, preview: 'done' }));
    await execute(handler);
    expect(svc.get(task.id)?.runs[0]).toMatchObject({ sessionId: 'sess1', status: 'ok', preview: 'done' });
    scheduler = new Scheduler(svc, queue, () => {}, message => errors.push(message));
    scheduler.tick(tickAt);
    await execute(handler);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(jobs()).toHaveLength(1);
    expect(errors).toEqual([]);
  });
  it('reconciles a crash after queue commit but before schedule acknowledgement', () => {
    const task = create();
    const original = svc.markEnqueued.bind(svc);
    vi.spyOn(svc, 'markEnqueued').mockImplementationOnce(() => { throw new Error('crash'); });
    scheduler.tick(tickAt);
    expect(jobs()).toHaveLength(1);
    expect(svc.get(task.id)?.lastFiredAt).toBeUndefined();
    svc.markEnqueued = original;
    scheduler.tick(tickAt);
    expect(jobs()).toHaveLength(1);
    expect(svc.get(task.id)?.lastFiredAt).toBe(fireTime);
  });
  it('settles interrupted external work as failed without silently replaying it', async () => {
    const task = create();
    scheduler.tick(tickAt);
    queue.mutate(s => { s.jobs[jobs()[0].id].status = 'running'; s.jobs[jobs()[0].id].sessionId = 'prior-session'; });
    const handler = vi.fn(async () => ({ sessionId: 'new', status: 'ok' as const }));
    await execute(handler);
    scheduler.tick(tickAt);
    expect(handler).not.toHaveBeenCalled();
    expect(jobs()[0]).toMatchObject({ status: 'dead', sessionId: 'prior-session' });
    expect(svc.get(task.id)?.runs[0]).toMatchObject({ status: 'failed', sessionId: 'prior-session' });
    expect(jobs()).toHaveLength(1);
  });
  it('failed scheduled work has no automatic retries; an explicit retry preserves both histories', async () => {
    const task = create(); scheduler.tick(tickAt);
    const fail = vi.fn(async () => ({ sessionId: 'first', status: 'failed' as const, error: 'network result unknown' }));
    await execute(fail);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(jobs()[0].status).toBe('dead');
    controlJob(queue, jobs()[0].id, 'retry', new Map());
    await execute(async () => ({ sessionId: 'second', status: 'ok' }));
    expect(svc.get(task.id)?.runs.map(run => run.sessionId)).toEqual(['first', 'second']);
    expect(jobs()[0].attemptCount).toBe(2);
  });
  it('preserves an admitted snapshot after editing the task and restart', async () => {
    const task = create(); scheduler.tick(tickAt);
    svc.update(task.id, { input: 'new input', title: 'Changed' });
    const handler = vi.fn(async (_job: QueueJob) => ({ sessionId: 's', status: 'ok' as const }));
    await execute(handler);
    expect(handler.mock.calls[0][0].scheduled).toMatchObject({ input: 'Read 2026-06-20', title: 'Daily' });
  });
  it('run-now admissions do not consume the scheduled occurrence', async () => {
    const task = create();
    scheduler.runNow(task.id);
    expect(svc.get(task.id)?.lastFiredAt).toBeUndefined();
    await execute(async () => ({ sessionId: 'manual', status: 'ok' }));
    scheduler.tick(tickAt);
    expect(jobs()).toHaveLength(2);
    await execute(async () => ({ sessionId: 'automatic', status: 'ok' }));
    expect(svc.get(task.id)?.runs.map(run => run.sessionId)).toEqual(['manual', 'automatic']);
  });
  it('retains paused admissions and blocks overlapping manual requests', async () => {
    const task = create(); scheduler.tick(tickAt);
    controlJob(queue, jobs()[0].id, 'pause', new Map());
    scheduler.tick(tickAt);
    const handler = vi.fn(async (_job: QueueJob) => ({ sessionId: 's', status: 'ok' as const }));
    await execute(handler);
    expect(handler).not.toHaveBeenCalled();
    expect(() => scheduler.runNow(task.id)).toThrow(/已有/);
    controlJob(queue, jobs()[0].id, 'resume', new Map());
    await execute(handler);
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it('a CLI file-only worker never consumes or resets scheduled jobs', async () => {
    create(); scheduler.tick(tickAt);
    queue.mutate(state => { state.jobs[jobs()[0].id].status = 'running'; });
    await execute();
    expect(jobs()[0].status).toBe('running');
  });
  it('records catch-up-disabled skips without executing or admitting a job', () => {
    const task = create(); svc.update(task.id, { catchUp: false });
    svc.markTick(new Date('2026-06-19T00:00:00Z'));
    scheduler.tick(tickAt);
    expect(jobs()).toHaveLength(0);
    expect(svc.get(task.id)?.runs[0].status).toBe('skipped');
  });
  it('reconciles a completed queue record after a crash without rerunning or duplicating history', async () => {
    const task = create(); scheduler.tick(tickAt);
    queue.mutate(state => { const job = state.jobs[jobs()[0].id]; job.status = 'completed'; job.sessionId = 'already-done'; job.attemptCount = 1; });
    scheduler.tick(tickAt); scheduler.tick(tickAt);
    expect(svc.get(task.id)?.runs).toHaveLength(1);
    const handler = vi.fn(async () => ({ sessionId: 'not-called', status: 'ok' as const }));
    await execute(handler);
    expect(handler).not.toHaveBeenCalled();
  });
  it('runs scheduled tasks serially even when the shared worker has multiple slots', async () => {
    create(); create(); scheduler.tick(tickAt);
    let active = 0;
    let maximum = 0;
    await execute(async () => {
      maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return { sessionId: 's', status: 'ok' };
    });
    expect(jobs()).toHaveLength(2);
    expect(jobs().every(job => job.status === 'completed')).toBe(true);
    expect(maximum).toBe(1);
  });
  it('can close uncertain work without replaying it or deleting its session history', async () => {
    const task = create(); scheduler.tick(tickAt);
    await execute(async () => ({ sessionId: 'old-result', status: 'failed', error: 'uncertain' }));
    controlJob(queue, jobs()[0].id, 'cancel', new Map());
    scheduler.tick(tickAt);
    expect(jobs()[0]).toMatchObject({ status: 'cancelled', sessionId: 'old-result' });
    expect(svc.get(task.id)?.runs[0]).toMatchObject({ status: 'failed', sessionId: 'old-result' });
    expect(scheduler.runNow(task.id)).toMatch(/^manual-/);
  });

});
