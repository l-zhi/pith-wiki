import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { LibraryService } from '../../src/wiki/library.js';
import { HydrationService } from '../../src/wiki/hydration.js';
import { runQueue } from '../../src/wiki/queue/runner.js';
import { controlJob } from '../../src/wiki/queue/control.js';
import { SessionManager } from '../src/engine/sessionManager.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import type { EngineEvent } from '../src/shared/protocol.js';

it.each(['approve', 'cancel-wait', 'cancel-resume', 'shutdown-resume', 'superseded', 'approval-error'] as const)('releases approval capacity and safely handles %s with one worker slot', async mode => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-approval-capacity-'));
  const library = new LibraryService(path.join(dir, 'wiki'));
  const queue = new QueueStore(path.join(dir, 'queue.json'));
  const stop = new AbortController(), controllers = new Map<string, AbortController>();
  const events: EngineEvent[] = [];
  let releaseFile!: () => void;
  const fileGate = new Promise<void>(resolve => { releaseFile = resolve; });
  let fileStarted = false, fileEnded = false, resumed = false, chatCompleted = false;
  const sessions = new SessionManager(new SessionStore(path.join(dir, 'sessions')), (_id, approvals, origin) => {
    const history: unknown[] = [];
    return { model: 'fixture', agent: { exportHistory: () => history, restoreHistory: () => {}, send: async (text, opts) => {
      history.push({ role: 'user', content: text });
      if (origin === 'scheduled') {
        let answer: string;
        try { answer = await approvals.request('exec', 'fixture', 'read only', opts.signal); }
        catch (error) {
          if (mode !== 'approval-error' || (error as Error).message !== 'Approval channel failed') throw error;
          answer = 'yes'; // An Agent may handle the error and continue its turn.
        }
        opts.signal?.throwIfAborted();
        expect(answer).toBe('yes');
        expect(fileEnded).toBe(true);
        resumed = true;
      } else chatCompleted = true;
      history.push({ role: 'assistant', content: 'Done' });
      return 'Done';
    } } };
  }, event => {
    events.push(event);
    if (mode === 'approval-error' && event.kind === 'session.approvalRequest') throw new Error('Approval channel failed');
  });
  let running: ReturnType<typeof runQueue> | undefined;
  try {
    const file = path.join(dir, 'source.txt'); fs.writeFileSync(file, 'Read this source');
    queue.mutate(s => {
      s.jobs.scheduled = { id: 'scheduled', collection: 'output', force: false, attempts: 0, status: 'pending', enqueuedAt: '2026-01-01',
        scheduled: { taskId: 'one', taskCreatedAt: '2026-01-01', scheduleKey: 'once', fireTime: '2026-01-01', input: 'Ask approval',
          title: 'Scheduled', outputSubpath: 'daily', requireApproval: true, review: false, advance: false, resultStatus: 'ok' } };
      s.jobs.file = { id: 'file', file, collection: 'work', processing: 'source', force: false, attempts: 0, status: 'pending', enqueuedAt: '2026-01-02' };
    });
    const hydrator = new HydrationService({ chat: { completions: { create: async () => { throw new Error('No model call'); } } } }, 'unused', library);
    running = runQueue({ store: queue, library, hydrator, runningControllers: controllers, signal: stop.signal,
      concurrency: 1, maxAttempts: 1, backoffMs: [], logDir: path.join(dir, 'logs'), log: () => {},
      checkSourceAvailability: async () => { fileStarted = true; await fileGate; fileEnded = true; return { state: 'ready' }; },
      executeScheduled: (job, signal, waitForApproval) => sessions.runScheduled(job.scheduled!.input, 'Scheduled', { signal, requireApproval: true, waitForApproval }),
    });
    await vi.waitFor(() => expect(events.some(e => e.kind === 'session.approvalRequest')).toBe(true));
    await vi.waitFor(() => expect(fileStarted).toBe(true), { timeout: 1000 });
    const chat = sessions.create(); await sessions.send(chat.id, 'Interactive question');
    expect(chatCompleted).toBe(true);
    const approval = events.find(e => e.kind === 'session.approvalRequest')! as Extract<EngineEvent, { kind: 'session.approvalRequest' }>;
    if (mode === 'superseded') queue.mutate(s => { s.jobs.scheduled.status = 'completed'; s.jobs.scheduled.attemptCount = 10; s.jobs.scheduled.stage = 'Keep replacement'; });
    if (mode !== 'cancel-wait' && mode !== 'approval-error') sessions.answerApproval(approval.approvalId, 'yes');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resumed).toBe(false); // Approval must reacquire capacity before continuing.
    if (mode === 'shutdown-resume') stop.abort();
    else if (mode === 'cancel-wait' || mode === 'cancel-resume') controlJob(queue, 'scheduled', 'cancel', controllers);
    if (mode !== 'approve' && mode !== 'superseded' && mode !== 'approval-error') await vi.waitFor(() => expect(queue.load().jobs.scheduled.status).toBe('dead'));
    releaseFile(); await running;
    expect(queue.load().jobs.file.status).toBe(mode === 'shutdown-resume' ? 'pending' : 'completed');
    expect(queue.load().jobs.scheduled.status).toBe(mode === 'approve' || mode === 'superseded' || mode === 'approval-error' ? 'completed' : 'dead');
    expect(resumed).toBe(mode === 'approve' || mode === 'approval-error');
    if (mode === 'superseded') expect(queue.load().jobs.scheduled).toMatchObject({ attemptCount: 10, stage: 'Keep replacement' });
    expect(controllers.size).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe('Read this source');
  } finally {
    stop.abort(); releaseFile(); await running; await sessions.drain(); library.flushIndex(); fs.rmSync(dir, { recursive: true, force: true });
  }
});
