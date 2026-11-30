import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ScheduleService } from '../../src/schedule/service.js';
import { ScheduleStore } from '../../src/schedule/store.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { controlJob } from '../../src/wiki/queue/control.js';
import { Scheduler } from '../src/engine/scheduler.js';

let dir: string, state: ScheduleStore, service: ScheduleService, queue: QueueStore, scheduler: Scheduler;
let errors: string[];
const now = new Date('2026-11-10T09:00:00Z');
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-scheduler-lifecycle-'));
  state = new ScheduleStore(path.join(dir, 'schedule.json')); service = new ScheduleService(state);
  queue = new QueueStore(path.join(dir, 'queue.json')); errors = [];
  scheduler = new Scheduler(service, queue, () => {}, error => errors.push(error), 'reports');
});
afterEach(() => { scheduler.stop(); vi.useRealTimers(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
function once() {
  return service.create({ input: 'Retain ${yyyy-mm-dd}', schedule: { kind: 'once', at: now.toISOString() } }, new Date('2026-11-09T00:00:00Z'));
}
function reopen() {
  scheduler.stop(); state = new ScheduleStore(state.path); service = new ScheduleService(state); queue = new QueueStore(queue.path);
  scheduler = new Scheduler(service, queue, () => {}, error => errors.push(error), 'reports');
}

it.each([true, false])('stops all timer writes and handles the next startup with catchUp=%s', async catchUp => {
  vi.useFakeTimers(); vi.setSystemTime(now);
  const task = service.create({ input: 'Daily ${yyyy-mm-dd}', catchUp,
    schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' } }, new Date('2026-11-09T10:00:00Z'));
  service.markTick(new Date('2026-11-10T08:59:30Z'));
  scheduler.start(); scheduler.start();
  expect(vi.getTimerCount()).toBe(1);
  let jobs = Object.values(queue.load().jobs);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ collection: 'reports', status: 'pending', scheduled: { fireTime: now.toISOString() } });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(Object.keys(queue.load().jobs)).toHaveLength(1);
  // Tick only admitted work. Simulate the independent worker's persisted receipt.
  queue.mutate(s => { Object.assign(s.jobs[jobs[0].id], { status: 'completed', sessionId: 'old-session', attemptCount: 1 }); });
  scheduler.stop(); scheduler.stop();
  expect(vi.getTimerCount()).toBe(0);
  const scheduleBytes = fs.readFileSync(state.path), queueBytes = fs.readFileSync(queue.path);
  await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60 * 1_000);
  expect(fs.readFileSync(state.path)).toEqual(scheduleBytes);
  expect(fs.readFileSync(queue.path)).toEqual(queueBytes);
  reopen(); scheduler.start();
  jobs = Object.values(queue.load().jobs);
  expect(jobs).toHaveLength(catchUp ? 2 : 1);
  const saved = service.get(task.id)!;
  expect(saved.runs[0]).toMatchObject({ sessionId: 'old-session', status: 'ok', firedAt: now.toISOString() });
  if (catchUp) {
    expect(jobs[1]).toMatchObject({ status: 'pending', scheduled: { fireTime: '2026-11-13T09:00:00.000Z',
      resultStatus: 'catchUp', input: 'Daily 2026-11-13' } });
    expect(saved.runs).toHaveLength(1); // Admission must not invent successful execution.
  } else expect(saved.runs[1]).toMatchObject({ sessionId: '', status: 'skipped', firedAt: '2026-11-13T09:00:00.000Z' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(Object.keys(queue.load().jobs)).toHaveLength(catchUp ? 2 : 1);
  expect(service.get(task.id)?.runs).toHaveLength(catchUp ? 1 : 2);
  expect(errors).toEqual([]);
});

it('does not advance either cursor when durable admission fails and retries once after reopen', () => {
  const task = once(); service.markTick(new Date('2026-11-10T08:59:30Z'));
  const before = fs.readFileSync(state.path);
  vi.spyOn(queue, 'mutate').mockImplementationOnce(() => { throw new Error('Queue disk unavailable'); });
  scheduler.tick(now);
  expect(errors).toEqual(['schedule tick failed: Queue disk unavailable']);
  expect(fs.readFileSync(state.path)).toEqual(before);
  expect(Object.keys(queue.load().jobs)).toHaveLength(0);
  reopen(); scheduler.tick(now); scheduler.tick(now);
  expect(Object.values(queue.load().jobs)).toHaveLength(1);
  expect(service.get(task.id)).toMatchObject({ lastFiredAt: now.toISOString(), runs: [] });
});

it('repairs history written before a failed queue acknowledgement without duplicating or rewriting legacy runs', () => {
  const task = once(); scheduler.tick(now);
  const job = Object.values(queue.load().jobs)[0];
  const legacy = { runId: 'legacy', sessionId: 'older', firedAt: '2025-01-01T00:00:00Z', status: 'ok' as const, opaque: { keep: true } };
  state.mutate(s => { s.tasks[task.id].runs.push(legacy); });
  queue.mutate(s => { Object.assign(s.jobs[job.id], { status: 'completed', sessionId: 'actual-result', attemptCount: 1, preview: 'Saved answer' }); });
  vi.spyOn(queue, 'mutate').mockImplementationOnce(() => { throw new Error('Queue acknowledgement unavailable'); });
  scheduler.tick(new Date('2026-11-10T09:00:30Z'));
  expect(errors).toEqual(['schedule tick failed: Queue acknowledgement unavailable']);
  expect(service.get(task.id)?.runs).toHaveLength(2);
  expect(queue.load().jobs[job.id].scheduleRecorded).toBeUndefined();
  const runs = service.get(task.id)!.runs;
  reopen(); scheduler.tick(new Date('2026-11-10T09:01:00Z'));
  scheduler.tick(new Date('2026-11-10T09:01:30Z'));
  expect(service.get(task.id)?.runs).toEqual(runs);
  expect(service.get(task.id)?.runs[0]).toEqual(legacy);
  expect(queue.load().jobs[job.id]).toMatchObject({ status: 'completed', sessionId: 'actual-result', scheduleRecorded: true });
  expect(Object.keys(queue.load().jobs)).toHaveLength(1);
});

it('keeps old admission identity when a rule changes or the same task name is recreated', () => {
  const task = once(); scheduler.tick(now);
  const admitted = Object.values(queue.load().jobs)[0];
  const editedAt = new Date('2026-11-10T10:00:00Z');
  service.update(task.id, { schedule: { kind: 'once', at: '2026-11-11T11:00:00Z' }, input: 'New prompt' }, editedAt);
  scheduler.tick(editedAt);
  expect(service.get(task.id)?.lastFiredAt).toBe(editedAt.toISOString());
  expect(queue.load().jobs[admitted.id]).toEqual(admitted);
  service.delete(task.id);
  const recreated = service.create({ id: task.id, input: 'New generation', enabled: false,
    schedule: { kind: 'once', at: '2026-11-11T11:00:00Z' } }, editedAt);
  queue.mutate(s => { Object.assign(s.jobs[admitted.id], { status: 'completed', sessionId: 'old-generation', attemptCount: 1 }); });
  reopen(); scheduler.tick(editedAt);
  expect(service.get(recreated.id)).toMatchObject({ createdAt: editedAt.toISOString(), runs: [] });
  expect(service.get(recreated.id)?.lastFiredAt).toBeUndefined();
  expect(queue.load().jobs[admitted.id]).toMatchObject({ status: 'completed', sessionId: 'old-generation', scheduleRecorded: true,
    scheduled: admitted.scheduled });
  expect(errors).toEqual([]);
});

it.each([false, true])('settles legacy failures and admits only the latest date without review (history recorded=%s)', recorded => {
  const task = service.create({ title: '日报', input: 'Daily ${yyyy-mm-dd -1}', catchUp: true,
    schedule: { kind: 'cron', expr: '0 10 * * *', tz: 'Asia/Shanghai' } }, new Date('2026-11-12T03:00:00Z'));
  scheduler.tick(new Date('2026-11-13T02:00:00Z'));
  const old = Object.values(queue.load().jobs)[0];
  queue.mutate(s => { Object.assign(s.jobs[old.id], { status: 'needs_attention', lastError: 'Connection error.', attemptCount: 1, scheduleRecorded: recorded, sessionId: 'old-session' }); });
  scheduler.tick(new Date('2026-11-26T02:43:00Z'));
  expect(queue.load().jobs[old.id]).toMatchObject({ status: 'dead', lastError: 'Connection error.', attemptCount: 1, sessionId: 'old-session' });
  scheduler.tick(new Date('2026-11-26T02:43:30Z'));
  expect(Object.values(queue.load().jobs)).toHaveLength(2);
  expect(Object.values(queue.load().jobs)[1]).toMatchObject({ status: 'pending', scheduled: {
    fireTime: '2026-11-26T02:00:00.000Z', input: 'Daily 2026-11-25',
  } });
  expect(errors).toEqual([]);
});

it('does not overlap a manual retry with the next queued occurrence', () => {
  const task = once(); scheduler.tick(now);
  const old = Object.values(queue.load().jobs)[0];
  queue.mutate(s => { s.jobs[old.id].status = 'dead'; });
  scheduler.runNow(task.id);
  expect(() => controlJob(queue, old.id, 'retry', new Map())).toThrow('已有执行中的记录');
  expect(queue.load().jobs[old.id].status).toBe('dead');
});
