import path from 'node:path';
import { z } from 'zod';
import { resolveSafePath, SafetyError } from './safety.js';
import {
  deriveJobId,
  pushEvent,
  type QueueJob,
} from '../wiki/queue/state.js';
import { QueueStore } from '../wiki/queue/store.js';
import { ensureQueueDirs } from '../config.js';
import type { ToolDef } from './index.js';

const params = z.object({
  collection: z.string().describe('Wiki collection (folder name).'),
  files: z
    .array(z.string())
    .describe('Absolute file paths to enqueue. All must lie inside the read sandbox.'),
  force: z
    .boolean()
    .default(false)
    .describe('If true, retry failed file jobs. Completed, active, paused, cancelled and uncertain jobs are preserved; review uncertain jobs in the dashboard.'),
  converter: z
    .string()
    .optional()
    .describe(
      'Use a specific registered converter instead of extension-based resolution. Omit to select automatically; an unknown name returns the available names.',
    ),
});

export const wikiQueueAddTool: ToolDef<typeof params> = {
  name: 'wiki_queue_add',
  description:
    'Enqueue files for background processing in the desktop app. Returns counts and task IDs for added, retried or preserved jobs. Existing Wiki is reused; force only retries failed jobs and never authorizes regeneration.',
  parameters: params,
  handler: async (args, ctx) => {
    ctx.signal?.throwIfAborted();
    if (ctx.config.readOnly) return { ok: false, error: 'Writes are disabled (read-only mode).' };
    if (args.files.length === 0) {
      return { ok: false, error: 'files array is empty' };
    }

    const sandbox = {
      workspaceRoot: ctx.config.workspaceRoot,
      wikiRoot: ctx.config.wikiRoot,
      maxPayloadBytes: ctx.config.maxToolPayloadBytes,
      readOnly: ctx.config.readOnly,
      additionalReadPaths: ctx.config.additionalReadPaths,
    };

    const accepted: string[] = [];
    const outOfSandbox: string[] = [];
    for (const f of args.files) {
      const abs = path.resolve(f);
      try {
        resolveSafePath(abs, 'read', sandbox);
        accepted.push(abs);
      } catch (err) {
        if (err instanceof SafetyError) outOfSandbox.push(abs);
        else throw err;
      }
    }
    if (accepted.length === 0) {
      return {
        ok: false,
        error: 'no files passed sandbox check',
        outOfSandbox,
      };
    }

    // 如果用户显式给了 converter 名，先校验它存在于 ToolContext 注册表里——
    // 让错误尽早暴露，而不是等 worker 起来再 dead 掉所有 job。
    if (args.converter && !ctx.converterRegistry.has(args.converter)) {
      return {
        ok: false,
        error: `unknown converter "${args.converter}"`,
        registered: ctx.converterRegistry.names(),
      };
    }

    ensureQueueDirs(ctx.config);
    const store = new QueueStore(ctx.config.queueStatePath);

    let added = 0;
    let reset = 0;
    let skipped = 0;
    const enqueuedIds: string[] = [];
    store.mutate((s) => {
      for (const file of accepted) {
        const id = deriveJobId(file, args.collection);
        const existing = s.jobs[id];
        if (!existing) {
          const job: QueueJob = {
            id,
            file,
            collection: args.collection,
            force: args.force,
            status: 'pending',
            attempts: 0,
            enqueuedAt: new Date().toISOString(),
            converter: args.converter,
          };
          s.jobs[id] = job;
          pushEvent(s, { ts: job.enqueuedAt, jobId: id, kind: 'enqueued' });
          enqueuedIds.push(id);
          added += 1;
          continue;
        }
        if (args.force && existing.status === 'dead' && !existing.scheduled) {
          existing.status = 'pending';
          existing.attempts = 0;
          existing.lastError = undefined;
          existing.startedAt = undefined;
          existing.completedAt = undefined;
          existing.nextEarliestRunAt = undefined;
          existing.force = true;
          if (args.converter) existing.converter = args.converter;
          pushEvent(s, {
            ts: new Date().toISOString(),
            jobId: id,
            kind: 'enqueued',
            msg: 'failed file job retried via force=true',
          });
          enqueuedIds.push(id);
          reset += 1;
        } else {
          skipped += 1;
        }
      }
    });

    return {
      ok: true,
      collection: args.collection,
      added,
      reset,
      skipped,
      outOfSandbox,
      enqueuedIds,
      hint:
        'Tasks run while the desktop app is open and background processing is enabled. Check progress in Dashboard or with wiki_queue_status.',
    };
  },
};
