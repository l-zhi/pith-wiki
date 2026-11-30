import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ScheduleService } from '../../src/schedule/service.js';
import { ScheduleStore } from '../../src/schedule/store.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { Scheduler } from '../src/engine/scheduler.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-schedule-history-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

it('keeps all pre-existing runs when startup reconciles a completed queued occurrence', () => {
  const file = path.join(dir, 'schedule.json'), state = new ScheduleStore(file), service = new ScheduleService(state);
  const queue = new QueueStore(path.join(dir, 'queue.json'));
  const task = service.create({ id: 'daily', input: 'Keep old results', enabled: false,
    schedule: { kind: 'once', at: '2026-01-01T00:00:00Z' } });
  const oldRuns = Array.from({ length: 75 }, (_, i) => ({ runId: `old-${i}`, sessionId: `session-${i}`,
    firedAt: new Date(Date.UTC(2025, 0, 1 + i)).toISOString(), status: 'ok' as const,
    legacyReceipt: { path: `output/daily/${i}.md`, keep: true } }));
  state.mutate(s => { s.tasks[task.id].runs = oldRuns; });
  const errors: string[] = [];
  const scheduler = new Scheduler(service, queue, () => {}, error => errors.push(error));
  const id = scheduler.runNow(task.id);
  queue.mutate(s => { Object.assign(s.jobs[id], { status: 'completed', sessionId: 'new-session', attemptCount: 1, preview: 'New result' }); });

  // A new scheduler instance models the queue commit surviving a process restart.
  const restarted = new Scheduler(new ScheduleService(new ScheduleStore(file)), new QueueStore(queue.path), () => {}, error => errors.push(error));
  restarted.tick(new Date('2026-11-11T00:00:00Z'));
  expect(service.get(task.id)?.runs).toEqual([...oldRuns,
    expect.objectContaining({ sessionId: 'new-session', preview: 'New result', status: 'ok' })]);
  restarted.tick(new Date('2026-11-11T00:00:30Z'));
  expect(service.get(task.id)?.runs).toHaveLength(76);
  expect(service.get(task.id)?.runs.slice(0, 75)).toEqual(oldRuns);
  expect(queue.load().jobs[id]).toMatchObject({ status: 'completed', sessionId: 'new-session', scheduleRecorded: true });
  expect(Object.keys(queue.load().jobs)).toEqual([id]);
  expect(errors).toEqual([]);
});

it('preserves opaque run fields when an existing result is reconciled again', () => {
  const state = new ScheduleStore(path.join(dir, 'schedule.json')), service = new ScheduleService(state);
  const task = service.create({ input: 'Read only', schedule: { kind: 'once', at: '2026-01-01T00:00:00Z' } });
  const old = { runId: 'same-run', sessionId: 'existing-session', firedAt: '2026-01-01T00:00:00Z',
    status: 'ok' as const, preview: 'Original', legacyReceipt: { version: 3, references: ['keep-me'] } };
  state.mutate(s => { s.tasks[task.id].runs = [old]; });
  service.recordRun(task.id, { runId: old.runId, sessionId: old.sessionId, firedAt: old.firedAt, status: 'ok', preview: 'Confirmed' });
  expect(new ScheduleService(new ScheduleStore(state.path)).get(task.id)?.runs).toEqual([{ ...old, preview: 'Confirmed' }]);
});

it('preserves legacy manual verification and the original failed outcome', async () => {
  const { controlJob } = await import('../../src/wiki/queue/control.js');
  const state = new ScheduleStore(path.join(dir, 'schedule.json')), service = new ScheduleService(state);
  const queue = new QueueStore(path.join(dir, 'queue.json'));
  const task = service.create({ input: 'Daily digest', enabled: false, schedule: { kind: 'once', at: '2026-01-01T00:00:00Z' } });
  const scheduler = new Scheduler(service, queue, () => {}, () => {});
  const id = scheduler.runNow(task.id);
  queue.mutate(s => { Object.assign(s.jobs[id], { status: 'needs_attention', attemptCount: 1, attempts: 1, sessionId: 'session', lastError: 'context limit' }); });
  scheduler.reconcile(queue.load().jobs[id]);
  state.mutate(s => { s.tasks[task.id].runs[0].preview = 'Existing output summary'; });
  const original = service.get(task.id)!.runs[0];
  expect(() => controlJob(queue, id, 'markCompleted', new Map())).toThrow(/状态/);
  // Existing verified records remain valid, but new runs no longer need verification.
  queue.mutate(s => { Object.assign(s.jobs[id], { status: 'completed', verifiedAt: '2026-01-02T00:00:00Z', scheduleRecorded: false }); });
  const job = queue.load().jobs[id];
  scheduler.reconcile(job);
  scheduler.reconcile(queue.load().jobs[id]);
  const saved = new ScheduleService(new ScheduleStore(state.path)).get(task.id)!;
  expect(saved.runs).toEqual([{ ...original, verifiedAt: job.verifiedAt }]);
  expect(saved.runs[0].status).toBe('failed');
  expect(saved.runs[0].error).toBe('context limit');
  expect(queue.load().jobs[id].status).toBe('completed');
  expect(() => scheduler.runNow(task.id)).not.toThrow();
});
