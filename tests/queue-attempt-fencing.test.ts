import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { HydrationService } from '../src/wiki/hydration.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue, type RunQueueOptions } from '../src/wiki/queue/runner.js';
import { ConverterRegistry } from '../src/wiki/converters/registry.js';
import { controlJob } from '../src/wiki/queue/control.js';
import type { QueueJob } from '../src/wiki/queue/state.js';

let dir: string, store: QueueStore, library: LibraryService, options: RunQueueOptions;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-attempt-fencing-'));
  store = new QueueStore(path.join(dir, 'queue.json'));
  library = new LibraryService(path.join(dir, 'wiki'));
  const hydrator = new HydrationService({ chat: { completions: { create: async () => { throw new Error('No model allowed'); } } } }, 'unused', library);
  options = { store, library, hydrator, concurrency: 1, maxAttempts: 1, backoffMs: [],
    signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: vi.fn(), onJobSettled: vi.fn() };
  const file = path.join(dir, 'source.txt'); fs.writeFileSync(file, 'Keep the source.');
  store.mutate(s => { s.jobs.one = { id: 'one', file, collection: 'work', force: false,
    attempts: 0, status: 'pending', enqueuedAt: '2026-01-01' }; });
});
afterEach(() => { library.flushIndex(); fs.rmSync(dir, { recursive: true, force: true }); });

function supersede(status: 'running' | 'completed') {
  // Same start timestamp deliberately: attemptCount must distinguish the attempts.
  store.mutate(s => { Object.assign(s.jobs.one, { status, attemptCount: s.jobs.one.attemptCount! + 1,
    stage: 'New owner', sessionId: 'new-session', preview: 'Keep new result', lastError: 'Keep diagnostic',
    finalEntryId: 'new-result', finalWikiPath: 'work/new-result.md' }); });
  return store.load();
}

it.each(['ok', 'failed', 'aborted'] as const)('does not publish a stale scheduled %s result over a new attempt', async outcome => {
  store.mutate(s => {
    delete s.jobs.one.file;
    s.jobs.one.scheduled = { taskId: 'daily', taskCreatedAt: '2026-01-01', scheduleKey: 'once', fireTime: '2026-01-02',
      input: 'Read notes', title: 'Daily', outputSubpath: 'daily', requireApproval: false, review: false, advance: false, resultStatus: 'ok' };
  });
  let expected: ReturnType<QueueStore['load']>;
  options.runningControllers = new Map();
  const replacementController = new AbortController();
  options.executeScheduled = async () => {
    await Promise.resolve();
    expected = supersede(outcome === 'failed' ? 'completed' : 'running');
    if (outcome === 'aborted') options.runningControllers!.get('one')!.abort();
    options.runningControllers!.set('one', replacementController);
    return { status: outcome === 'failed' ? 'failed' : 'ok', sessionId: 'stale-session', preview: 'Stale result' };
  };
  expect(await runQueue(options)).toEqual({ ok: 0, dead: 0, cancelled: 0 });
  expect(store.load()).toEqual(expected!);
  expect(options.onJobSettled).not.toHaveBeenCalled();
  expect(options.runningControllers.get('one')).toBe(replacementController);
});

it.each(['waiting', 'blocked'] as const)('does not replace a confirmed result with a late %s source check', async result => {
  let expected: ReturnType<QueueStore['load']>;
  options.checkSourceAvailability = async () => {
    expected = supersede('completed');
    return { state: result === 'waiting' ? 'waiting_download' : 'unavailable', reason: 'Late file check' };
  };
  expect(await runQueue(options)).toEqual({ ok: 0, dead: 0, cancelled: 0 });
  expect(store.load()).toEqual(expected!);
  expect(options.onJobSettled).not.toHaveBeenCalled();
});

it('refuses to save a late Wiki or overwrite the next attempt after hydration', async () => {
  let expected: ReturnType<QueueStore['load']>;
  vi.spyOn(options.hydrator, 'hydrate').mockImplementation(async input => {
    expected = supersede('running');
    return { id: 'stale-wiki', collection: input.collectionId, title: 'Stale Wiki', summary: '', tags: [], links: [],
      content: 'Do not publish', source: input.source, updated: '2026-01-01' };
  });
  expect(await runQueue(options)).toEqual({ ok: 0, dead: 0, cancelled: 0 });
  expect(store.load()).toEqual(expected!);
  expect(library.list('work')).toEqual([]);
  expect(options.onJobSettled).not.toHaveBeenCalled();
});

it('does not reset a replacement attempt when the old source execution is cancelled', async () => {
  let expected: ReturnType<QueueStore['load']>;
  options.runningControllers = new Map();
  let calls = 0;
  options.checkSourceAvailability = async () => {
    if (++calls > 1) throw new Error('Cancelled stale execution must not be replayed');
    expected = supersede('completed');
    options.runningControllers!.get('one')!.abort();
    return { state: 'waiting_download' };
  };
  expect(await runQueue(options)).toEqual({ ok: 0, dead: 0, cancelled: 0 });
  expect(store.load()).toEqual(expected!);
  expect(options.onJobSettled).not.toHaveBeenCalled();
});

it('rejects every retry control for a completed Wiki without changing its receipt', () => {
  store.mutate(s => { Object.assign(s.jobs.one, { status: 'completed', attempts: 2, attemptCount: 3,
    finalEntryId: 'old', finalWikiPath: 'work/old.md', completedAt: '2026-01-02', legacyReceipt: { preserve: true } } satisfies Partial<QueueJob>); });
  const before = fs.readFileSync(store.path);
  for (const action of ['retry', 'confirmRetry', 'resume', 'cancel'] as const) {
    expect(() => controlJob(store, 'one', action, new Map())).toThrow(/状态/);
    expect(fs.readFileSync(store.path)).toEqual(before);
  }
});


it('discards late converter progress and parsed receipts after the task has been superseded', async () => {
  let expected: ReturnType<QueueStore['load']>;
  const registry = new ConverterRegistry();
  registry.register({ name: 'delayed-parser', extensions: ['.txt'], async convert(_input, context) {
    expected = supersede('running');
    context.onProgress?.({ phase: 'stale-progress', cur: 1, total: 2 });
    return { content: 'Late converted text' };
  } });
  options.converterRegistry = registry;
  const hydrate = vi.spyOn(options.hydrator, 'hydrate');
  expect(await runQueue(options)).toEqual({ ok: 0, dead: 0, cancelled: 0 });
  expect(store.load()).toEqual(expected!);
  expect(hydrate).not.toHaveBeenCalled();
  expect(options.onJobSettled).not.toHaveBeenCalled();
});
