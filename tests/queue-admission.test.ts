import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewConfigFile, type Config } from '../src/config.js';
import { controlJob } from '../src/wiki/queue/control.js';
import { readTaskDigest } from '../desktop/src/engine/taskDashboard.js';
import { LibraryService } from '../src/wiki/library.js';
import { wikiQueueAddTool } from '../src/tools/wiki_queue_add.js';
import type { ToolContext } from '../src/tools/index.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { deriveJobId, type JobStatus } from '../src/wiki/queue/state.js';

let dir: string, config: Config, store: QueueStore;
const statuses: JobStatus[] = ['pending', 'running', 'completed', 'paused', 'cancelled', 'needs_attention', 'dead'];
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-queue-admission-')));
  vi.stubEnv('PITH_WIKI_HOME', dir);
  vi.stubEnv('PITH_WIKI_CONFIG_PATH', path.join(dir, 'config.json'));
  config = previewConfigFile({}, { workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki'),
    queueStatePath: path.join(dir, 'queue.json'), queueLogDir: path.join(dir, 'logs') });
  store = new QueueStore(config.queueStatePath);
  store.mutate(s => {
    for (const status of statuses) {
      const file = path.join(dir, `${status}.md`); fs.writeFileSync(file, 'source');
      const id = deriveJobId(file, 'work');
      s.jobs[id] = { id, file, collection: 'work', force: true, status, attempts: 2, attemptCount: 4,
        enqueuedAt: '2026-01-01', finalEntryId: 'keep', finalWikiPath: 'old/keep.md',
        custom: { preserved: true }, lastError: 'old details' };
    }
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

it.each(['tool-force', 'dashboard-retry'])('%s cannot bypass interrupted-task review or reset completed/active jobs', async entrypoint => {
  const before = store.load().jobs;
  const files = Object.values(before).map(job => job.file!);
  if (entrypoint === 'tool-force') {
    const result = await wikiQueueAddTool.handler({ files, collection: 'work', force: true }, { config } as ToolContext);
    expect(result).toMatchObject({ ok: true, reset: 1, skipped: 6 });
  } else {
    for (const job of Object.values(before)) {
      if (job.status === 'dead') controlJob(store, job.id, 'retry', new Map());
      else expect(() => controlJob(store, job.id, 'retry', new Map())).toThrow('任务状态已变化');
    }
  }
  const after = store.load().jobs;
  for (const job of Object.values(before)) {
    if (job.status !== 'dead') expect(after[job.id]).toEqual(job);
    else expect(after[job.id]).toMatchObject({ status: 'pending', attempts: 0, attemptCount: 4,
      finalEntryId: 'keep', finalWikiPath: 'old/keep.md', custom: { preserved: true } });
  }
});

it('makes interrupted jobs visible in the dashboard without changing old task metadata', () => {
  const bytes = fs.readFileSync(store.path);
  const library = new LibraryService(config.wikiRoot);
  const digest = readTaskDigest(store, library, 'self');
  expect(digest.jobs).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'needs_attention', error: 'old details' })]));
  expect(digest.dead).toHaveLength(2);
  expect(fs.readFileSync(store.path)).toEqual(bytes);
});


it.each(['existing', 'absent'] as const)('read-only admission preserves the %s queue and creates no directories', async mode => {
  const before = fs.readFileSync(store.path);
  const unavailable = path.join(dir, 'must-not-create');
  const targetConfig = { ...config, readOnly: true, ...(mode === 'absent' ? {
    queueStatePath: path.join(unavailable, 'state.json'), queueLogDir: path.join(unavailable, 'logs'),
  } : {}) };
  const result = await wikiQueueAddTool.handler({ files: [path.join(dir, 'dead.md')], collection: 'work', force: true },
    { config: targetConfig } as ToolContext);
  expect(result).toMatchObject({ ok: false, error: expect.stringContaining('read-only') });
  expect(fs.readFileSync(store.path)).toEqual(before);
  expect(fs.existsSync(unavailable)).toBe(false);
  expect(fs.existsSync(config.queueLogDir)).toBe(false);
});

it('an already-cancelled enqueue creates no directories and does not reset a failed task', async () => {
  const before = fs.readFileSync(store.path);
  const controller = new AbortController(); controller.abort();
  await expect(wikiQueueAddTool.handler({ files: [path.join(dir, 'dead.md')], collection: 'work', force: true },
    { config, signal: controller.signal } as ToolContext)).rejects.toThrow();
  expect(fs.readFileSync(store.path)).toEqual(before);
  expect(fs.existsSync(config.queueLogDir)).toBe(false);
});
