import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { HydrationService } from '../src/wiki/hydration.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { executeNext, runQueue, type RunQueueOptions } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';

let dir: string, store: QueueStore, library: LibraryService, options: RunQueueOptions;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-execute-next-')));
  store = new QueueStore(path.join(dir, 'queue.json'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false });
  const hydrator = new HydrationService({ chat: { completions: { create: async () => { throw new Error('No model allowed'); } } } }, 'unused', library);
  options = { store, library, hydrator, concurrency: 2, maxAttempts: 3, backoffMs: [0],
    runningControllers: new Map(), signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} };
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
function admit(id: string, extra: Record<string, unknown> = {}) {
  const file = path.join(dir, `${id}.txt`); fs.writeFileSync(file, `Original ${id}`);
  store.mutate(s => { s.jobs[id] = { id, file, collection: 'work', processing: 'source', status: 'pending', force: false,
    attempts: 0, enqueuedAt: id === 'first' ? '2026-01-01' : '2026-01-02', ...extra }; });
}

it('runs exactly one due attempt and leaves all other tasks intact until the next call', async () => {
  admit('second'); admit('first'); admit('old', { status: 'completed', finalEntryId: 'legacy', legacy: { keep: true } });
  const before = store.load().jobs;
  expect(await executeNext(options)).toMatchObject({ kind: 'executed', job: { id: 'first', status: 'completed', attemptCount: 1 } });
  expect(store.load().jobs.second).toEqual(before.second);
  expect(store.load().jobs.old).toEqual(before.old);
  expect(await executeNext(options)).toMatchObject({ kind: 'executed', job: { id: 'second', status: 'completed', attemptCount: 1 } });
  const complete = fs.readFileSync(store.path);
  expect(await executeNext(options)).toEqual({ kind: 'idle' });
  expect(fs.readFileSync(store.path)).toEqual(complete);
  expect(fs.existsSync(`${store.path}.lock`)).toBe(false);
  expect(library.list()).toEqual([]);
});

it('returns after a failed attempt even when retry is immediately due', async () => {
  admit('first', { processing: 'wiki' });
  const hydrate = vi.spyOn(options.hydrator, 'hydrate').mockRejectedValue(new Error('synthetic model failure'));
  expect(await executeNext(options)).toMatchObject({ kind: 'executed', job: { status: 'pending', attempts: 1, attemptCount: 1 } });
  expect(hydrate).toHaveBeenCalledTimes(1);
  expect(await executeNext(options)).toMatchObject({ kind: 'executed', job: { status: 'pending', attempts: 2, attemptCount: 2 } });
  expect(hydrate).toHaveBeenCalledTimes(2);
  expect(await executeNext(options)).toMatchObject({ kind: 'executed', job: { status: 'dead', attempts: 3, attemptCount: 3 } });
  expect(hydrate).toHaveBeenCalledTimes(3);
});

it('returns idle without timers for deferred, paused and unsupported scheduled jobs', async () => {
  admit('first', { nextEarliestRunAt: '2999-01-01T00:00:00Z' });
  admit('second', { status: 'paused' });
  store.mutate(s => { s.jobs.scheduled = { id: 'scheduled', collection: 'output', status: 'pending', force: false, attempts: 0,
    enqueuedAt: '2026-01-01', scheduled: { taskId: 'one', taskCreatedAt: '2026-01-01', scheduleKey: 'once', fireTime: '2026-01-01',
      input: 'Keep pending', title: '', outputSubpath: '', requireApproval: true, review: false, advance: false, resultStatus: 'ok' } }; });
  const before = fs.readFileSync(store.path);
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => { throw new Error('Single step must not poll'); });
  expect(await executeNext(options)).toEqual({ kind: 'idle' });
  expect(timer).not.toHaveBeenCalled();
  expect(fs.readFileSync(store.path)).toEqual(before);
});

it('refuses a live worker owner and an already-cancelled request before doing work', async () => {
  admit('first');
  const release = store.acquireLock(), before = fs.readFileSync(store.path);
  try { await expect(executeNext(options)).rejects.toThrow('already running'); }
  finally { release(); }
  expect(fs.readFileSync(store.path)).toEqual(before);
  const stop = new AbortController(); stop.abort();
  const absent = path.join(dir, 'must-not-create/state.json');
  await expect(executeNext({ ...options, store: new QueueStore(absent), signal: stop.signal })).rejects.toThrow();
  expect(fs.existsSync(path.dirname(absent))).toBe(false);
});

it('returns a waiting source without polling it or consuming the parsing retry budget', async () => {
  admit('first');
  const check = vi.fn(async () => ({ state: 'waiting_download' as const, reason: 'Waiting for original bytes' }));
  expect(await executeNext({ ...options, checkSourceAvailability: check })).toMatchObject({ kind: 'executed',
    job: { status: 'pending', attempts: 0, attemptCount: 0, sourceAvailability: { state: 'waiting_download' } } });
  expect(check).toHaveBeenCalledOnce();
  expect(await executeNext({ ...options, checkSourceAvailability: check })).toEqual({ kind: 'idle' });
  expect(check).toHaveBeenCalledOnce();
});

it('shares scheduled approval settlement and does not replay an uncertain external result', async () => {
  admit('first'); admit('second');
  store.mutate(s => {
    delete s.jobs.first.file;
    s.jobs.first.scheduled = { taskId: 'one', taskCreatedAt: '2026-01-01', scheduleKey: 'once', fireTime: '2026-01-01',
      input: 'Explicit write', title: '', outputSubpath: '', requireApproval: true, review: false, advance: false, resultStatus: 'ok' };
  });
  const handler: NonNullable<RunQueueOptions['executeScheduled']> = vi.fn(async (_job, _signal, wait) => {
    expect(await wait(() => Promise.resolve('approved'))).toBe('approved');
    return { sessionId: 'retained', status: 'failed', error: 'External result unknown' };
  });
  expect(await executeNext({ ...options, executeScheduled: handler })).toMatchObject({ kind: 'executed',
    job: { id: 'first', status: 'dead', sessionId: 'retained', attempts: 1, attemptCount: 1 } });
  expect(store.load().jobs.second.status).toBe('pending');
  expect(store.load().jobs.first.stage).toBe('执行失败');
  expect(await executeNext({ ...options, executeScheduled: handler })).toMatchObject({ kind: 'executed', job: { id: 'second' } });
  expect(handler).toHaveBeenCalledOnce();
});

it('reconciles interrupted work without counting recovery as a new execution', async () => {
  admit('first', { status: 'running', attempts: 2, attemptCount: 3, lastError: 'Keep prior error', custom: { keep: true } });
  expect(await executeNext(options)).toEqual({ kind: 'idle' });
  expect(store.load().jobs.first).toMatchObject({ status: 'needs_attention', attempts: 2, attemptCount: 3, custom: { keep: true } });
  expect(store.load().jobs.first.lastError).toContain('Keep prior error');
  const before = fs.readFileSync(store.path);
  expect(await executeNext(options)).toEqual({ kind: 'idle' });
  expect(fs.readFileSync(store.path)).toEqual(before);
});

it.each(['single', 'worker'] as const)('%s preserves cancellation, retained source and subsequent jobs through the same execution path', async mode => {
  admit('first', { processing: 'wiki' }); admit('second', { status: 'paused' });
  vi.spyOn(options.hydrator, 'hydrate').mockImplementation(async input => {
    controlJob(store, 'first', 'cancel', options.runningControllers!);
    return { id: 'late', collection: input.collectionId, title: 'Late result', summary: '', content: 'Do not save',
      tags: [], links: [], updated: '2026-01-01', source: input.source };
  });
  if (mode === 'single') expect(await executeNext(options)).toMatchObject({ kind: 'executed', job: { id: 'first', status: 'cancelled' } });
  else expect(await runQueue(options)).toEqual({ ok: 0, dead: 0, cancelled: 1 });
  const job = store.load().jobs.first;
  expect(fs.readFileSync(job.parsedSource!.cachePath, 'utf8')).toBe('Original first');
  expect(fs.readFileSync(job.file!, 'utf8')).toBe('Original first');
  expect(library.list()).toEqual([]);
  expect(store.load().jobs.second.status).toBe('paused');
  expect(options.runningControllers!.size).toBe(0);
});

it('rechecks a paused claim and releases its lock after a fatal execution error', async () => {
  admit('first');
  const mutate = store.mutate.bind(store);
  let paused = false;
  vi.spyOn(store, 'mutate').mockImplementation(fn => {
    if (!paused) { paused = true; mutate(s => { s.jobs.first.status = 'paused'; }); }
    return mutate(fn);
  });
  expect(await executeNext(options)).toEqual({ kind: 'idle' });
  expect(store.load().jobs.first.attemptCount).toBeUndefined();
  vi.restoreAllMocks();
  controlJob(store, 'first', 'resume', new Map());
  fs.writeFileSync(path.join(dir, 'not-a-directory'), 'keep');
  await expect(executeNext({ ...options, logDir: path.join(dir, 'not-a-directory/logs') })).rejects.toThrow();
  expect(fs.existsSync(`${store.path}.lock`)).toBe(false);
  expect(store.load().jobs.first.status).toBe('pending');
});
