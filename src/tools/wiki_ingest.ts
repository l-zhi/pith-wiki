import { z } from 'zod';
import type { ToolDef } from './index.js';
import { createHash } from 'node:crypto';
import { configuredOutputRoot } from '../schedule/output.js';
import { findSourceLocationCandidates } from '../wiki/sourceLocations.js';
import { QueueStore } from '../wiki/queue/store.js';
import { resolveSafePath } from './safety.js';

const params = z.object({
  collection: z.string().describe('Wiki collection (folder name).'),
  raw_content: z.string().describe('The raw text/markdown to compress into a wiki entry.'),
  source_type: z.enum(['url', 'file', 'inline', 'unknown']).default('inline'),
  source_value: z.string().optional().describe('URL or file path the content came from.'),
  date: z
    .string()
    .optional()
    .describe(
      "The content's OWN date (YYYY-MM-DD) if known — e.g. a Feishu doc's modified date, a WeChat-reading note date, an article's publish date. NOT today. Used so date-scoped digests (\"summarize what was added on D\") can match by content date, not import time.",
    ),
  auto_link: z.boolean().default(true),
});

export const wikiIngestTool: ToolDef<typeof params> = {
  name: 'wiki_ingest',
  description:
    'Hydrate raw text into a compressed wiki Entry and persist it. Returns the new Entry id and metadata.',
  parameters: params,
  handler: async (args, ctx) => {
    if (ctx.config.readOnly) return { ok: false, error: 'Writes are disabled (read-only mode).' };
    if (ctx.scheduledOutput) {
      try { configuredOutputRoot(ctx.config.wikiRoot, ctx.config.digestCollection); }
      catch (error) { return { ok: false, error: (error as Error).message }; }
    }
    const inputSource = { type: args.source_type, value: args.source_value };
    ctx.library.assertReadableSource(inputSource);
    const existing = ctx.library.findBySource(inputSource);
    if (existing) ctx.library.assertReadableEntry(existing);
    if (existing) return {
      ok: true, reused: true, id: existing.id, collection: existing.collection,
      title: existing.title, summary: existing.summary, tags: existing.tags, links: existing.links,
    };
    // File ingestion must not bypass a source review by using the chat tool
    // instead of the worker. Decisions remain explicit desktop queue actions.
    const checkSource = () => {
      ctx.library.assertReadableSource(inputSource);
      if (args.source_type !== 'file' || !args.source_value) return;
      const safety = { ...ctx.config, maxPayloadBytes: ctx.config.maxToolPayloadBytes };
      const file = resolveSafePath(args.source_value, 'read', safety);
      const review = findSourceLocationCandidates(ctx.library, file);
      const queued = ctx.config.queueStatePath && Object.values(new QueueStore(ctx.config.queueStatePath).load().jobs)
        .some(job => {
          if (!job.sourceLocationReview || !job.file) return false;
          try { return resolveSafePath(job.file, 'read', safety) === file; }
          catch { return false; } // Unrelated sources may no longer be authorized.
        });
      if (review || queued) throw new Error('这份原文可能对应已有 Wiki，请在仪表盘核对来源位置或确认作为独立资料继续，不能通过直接入库跳过核对。');
    };
    ctx.signal?.throwIfAborted();
    checkSource();
    const entry = await ctx.hydrator.hydrate({
      rawContent: args.raw_content,
      collectionId: ctx.scheduledOutput ? (ctx.config.digestCollection ?? 'output') : args.collection,
      autoLink: args.auto_link,
      source: { type: args.source_type, value: args.source_value },
      signal: ctx.signal,
    });
    ctx.signal?.throwIfAborted();
    ctx.library.assertReadableSource(inputSource);
    const confirmed = ctx.library.findBySource({ type: args.source_type, value: args.source_value });
    if (confirmed) ctx.library.assertReadableEntry(confirmed);
    if (confirmed) return {
      ok: true, reused: true, id: confirmed.id, collection: confirmed.collection,
      title: confirmed.title, summary: confirmed.summary, tags: confirmed.tags, links: confirmed.links,
    };
    checkSource();
    // 来源 tag：系统按会话来源盖戳（不靠 LLM 自觉）。scheduled = 定时任务产出，
    // manual = 用户对话里主动整理。让 output 等 collection 能按来源区分/筛选。
    const originTag = ctx.origin === 'scheduled' ? 'scheduled' : 'manual';
    const tags = entry.tags.includes(originTag) ? entry.tags : [...entry.tags, originTag];
    // 显式传入的内容日期优先于水合抽取的（调用方比 LLM 更确定数据源日期）。
    const output = ctx.scheduledOutput;
    const saved = ctx.library.putNew({
      ...entry, tags, ...(args.date ? { date: args.date } : {}),
      ...(output ? {
        id: `${entry.id}-${createHash('sha256').update(output.taskId).digest('hex').slice(0, 8)}`,
        collection: ctx.config.digestCollection ?? 'output', subpath: output.subpath, scheduledTaskId: output.taskId,
      } : {}),
    });
    return {
      ok: true,
      id: saved.id,
      collection: saved.collection,
      title: saved.title,
      summary: saved.summary,
      tags: saved.tags,
      links: saved.links,
      compressionRatio: saved.compressionRatio,
    };
  },
};
