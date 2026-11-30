/**
 * 持久化队列 runner 集成测试。
 *
 * 用真 LibraryService + 真 QueueStore + 真 fs；只 stub hydrator 来避免 LLM 调用。
 *
 * 关注：
 *   - 队列状态机（pending → running → completed / dead / pending+backoff）
 *   - 崩溃恢复（先核对已有 Wiki，结果不明不自动重跑；attempts 不动）
 *   - linkCandidates 在每次成功 put 后刷新
 *   - id 冲突避让（两文件同 id → 第二个走 -2）
 *   - AbortSignal 触发后等在飞的完成、写 cancelled event
 *   - backoff 闸门：失败后 nextEarliestRunAt 之前不会被拉起
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';
import type { Entry } from '../src/wiki/types.js';
import {
  deriveJobId,
  pushEvent,
  type QueueJob,
} from '../src/wiki/queue/state.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { controlJob } from '../src/wiki/queue/control.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { listSourceDocuments, readSourceDocument, searchSourceDocuments } from '../src/wiki/sourceDocuments.js';
import { ConverterRegistry } from '../src/wiki/converters/registry.js';

let tmpRoot: string;
let wikiRoot: string;
let logDir: string;
let statePath: string;
let library: LibraryService;
let store: QueueStore;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-wiki-queue-runner-'));
  wikiRoot = path.join(tmpRoot, 'wiki');
  logDir = path.join(tmpRoot, 'logs');
  statePath = path.join(tmpRoot, 'state.json');
  fs.mkdirSync(wikiRoot, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  library = new LibraryService(wikiRoot);
  store = new QueueStore(statePath);
});

afterEach(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function makeFile(name: string, content = `content of ${name}`): string {
  const p = path.join(tmpRoot, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

interface FakeHydrator {
  hydrator: HydrationService;
  calls: HydrateInput[];
}

interface FakeOpts {
  idFor?: (input: HydrateInput, callIndex: number) => string;
  errorFor?: (input: HydrateInput, callIndex: number) => unknown | null;
  delayMs?: number;
}

function makeFakeHydrator(opts: FakeOpts = {}): FakeHydrator {
  const calls: HydrateInput[] = [];
  let callIndex = 0;
  const hydrator = {
    hydrate: async (input: HydrateInput): Promise<Entry> => {
      const idx = callIndex++;
      calls.push(input);
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const err = opts.errorFor?.(input, idx);
      if (err) throw err;
      const id =
        opts.idFor?.(input, idx) ??
        path.basename(input.source.value ?? `entry-${idx}`, '.md');
      return {
        id,
        collection: input.collectionId,
        title: id,
        summary: '',
        tags: [],
        links: [],
        content: `# ${id}\n\nfake`,
        source: input.source,
        updated: new Date().toISOString(),
      };
    },
  } as unknown as HydrationService;
  return { hydrator, calls };
}

/** 帮 runQueue 造一个永不 abort 的 signal（测试用）。 */
function neverAbort(): AbortSignal {
  return new AbortController().signal;
}

/** 工厂：把一个 file 入队成 pending job。 */
function enqueue(file: string, collection: string, force = false): string {
  const id = deriveJobId(file, collection);
  store.mutate((s) => {
    const job: QueueJob = {
      id,
      file,
      collection,
      force,
      status: 'pending',
      attempts: 0,
      enqueuedAt: new Date().toISOString(),
    };
    s.jobs[id] = job;
    pushEvent(s, { ts: job.enqueuedAt, jobId: id, kind: 'enqueued' });
  });
  return id;
}

const FAST_BACKOFF = [10, 20, 40]; // ms — 测试用，几乎瞬时

describe('readable originals survive Wiki failures', () => {
  it('retains converted binary text before a failed model request', async () => {
    const file = makeFile('report.pdf', '%PDF fixture'); const id = enqueue(file, 'tech');
    const registry = new ConverterRegistry(); registry.register({ name: 'fixture-pdf', extensions: ['.pdf'], convert: async () => ({ content: '解析后的中文原文' }) });
    const { hydrator } = makeFakeHydrator({ errorFor: () => new Error('offline') });
    await runQueue({ store, library, hydrator, converterRegistry: registry, concurrency: 1, maxAttempts: 1, logDir, signal: neverAbort(), log: () => {} });
    expect(store.load().jobs[id]).toMatchObject({ status: 'dead', parsedSource: { convertedBy: 'fixture-pdf' } });
    const safety = { workspaceRoot: tmpRoot, wikiRoot, readOnly: true, maxPayloadBytes: 10000 };
    const docs = listSourceDocuments(library, store, safety);
    expect(readSourceDocument(docs[0], safety)).toMatchObject({ available: true, from: 'cache', text: '解析后的中文原文' });
  });

  it('does not publish a late conversion after cancellation', async () => {
    const file = makeFile('late.pdf'); const id = enqueue(file, 'tech'); const controller = new AbortController();
    const registry = new ConverterRegistry(); registry.register({ name: 'late-pdf', extensions: ['.pdf'], convert: async () => {
      controller.abort(); return { content: 'late result' };
    } });
    const { hydrator, calls } = makeFakeHydrator();
    await runQueue({ store, library, hydrator, converterRegistry: registry, concurrency: 1, maxAttempts: 1, logDir, signal: controller.signal, log: () => {} });
    expect(store.load().jobs[id].parsedSource).toBeUndefined(); expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(wikiRoot, 'tech/.cache/late.md'))).toBe(false);
  });

  it('reuses an old Wiki before parsing and leaves its bytes and old source cache untouched', async () => {
    const file = makeFile('old.md', 'changed original'); const id = enqueue(file, 'tech', true);
    const cache = path.join(wikiRoot, 'tech/.cache/old.md'); fs.mkdirSync(path.dirname(cache), { recursive: true }); fs.writeFileSync(cache, 'historic original');
    library.put({ id: 'old', collection: 'tech', title: 'old', summary: '', tags: [], links: [], content: 'manually edited',
      source: { type: 'file', value: file, cachePath: cache }, updated: '2020-01-01' });
    const bytes = fs.readFileSync(path.join(wikiRoot, 'tech/old.md'));
    const { hydrator, calls } = makeFakeHydrator();
    await runQueue({ store, library, hydrator, concurrency: 1, maxAttempts: 1, logDir, signal: neverAbort(), log: () => {} });
    expect(calls).toEqual([]); expect(store.load().jobs[id].status).toBe('completed'); expect(store.load().jobs[id].parsedSource).toBeUndefined();
    expect(fs.readFileSync(cache, 'utf8')).toBe('historic original'); expect(fs.readFileSync(path.join(wikiRoot, 'tech/old.md'))).toEqual(bytes);
  });
  it('commits parsed text before calling the model and can read/search it after restart with a missing original', async () => {
    const file = makeFile('failed.md', '失败后仍能找到独有的鹿鸣台'); const jobId = enqueue(file, 'tech');
    const { hydrator, calls } = makeFakeHydrator({ errorFor: () => {
      const parsed = new QueueStore(statePath).load().jobs[jobId].parsedSource!;
      expect(parsed.sourceHash).toMatch(/^[a-f0-9]{64}$/);
      expect(fs.readFileSync(parsed.cachePath, 'utf8')).toBe('失败后仍能找到独有的鹿鸣台');
      return new Error('model unavailable');
    } });
    await runQueue({ store, library, hydrator, concurrency: 1, maxAttempts: 1, logDir, signal: neverAbort(), log: () => {} });
    expect(calls).toHaveLength(1); expect(store.load().jobs[jobId].status).toBe('dead'); expect(library.list()).toEqual([]);
    fs.unlinkSync(file);
    const safety = { workspaceRoot: tmpRoot, wikiRoot, readOnly: true, maxPayloadBytes: 10000 };
    const docs = listSourceDocuments(new LibraryService(wikiRoot), new QueueStore(statePath), safety);
    expect(readSourceDocument(docs[0], safety)).toMatchObject({ available: true, from: 'cache', text: '失败后仍能找到独有的鹿鸣台' });
    expect(searchSourceDocuments(docs, '鹿鸣台', safety).total).toBe(1);
  });

  it('does not call the model if the preserved source cannot be published', async () => {
    const file = makeFile('blocked.md'); const id = enqueue(file, 'tech');
    fs.mkdirSync(path.join(wikiRoot, 'tech'), { recursive: true }); fs.writeFileSync(path.join(wikiRoot, 'tech/.cache'), 'keep');
    const { hydrator, calls } = makeFakeHydrator();
    await runQueue({ store, library, hydrator, concurrency: 1, maxAttempts: 1, logDir, signal: neverAbort(), log: () => {} });
    expect(calls).toHaveLength(0); expect(store.load().jobs[id]).toMatchObject({ status: 'dead' });
    expect(store.load().jobs[id].parsedSource).toBeUndefined();
    expect(fs.readFileSync(path.join(wikiRoot, 'tech/.cache'), 'utf8')).toBe('keep');
  });

  it('refuses to generate a Wiki if the parsed-source receipt cannot be committed', async () => {
    const file = makeFile('receipt.md'); const id = enqueue(file, 'tech');
    const mutate = store.mutate.bind(store);
    vi.spyOn(store, 'mutate').mockImplementation(fn => mutate(state => {
      fn(state);
      if (state.jobs[id]?.parsedSource) throw new Error('receipt disk full');
    }));
    const { hydrator, calls } = makeFakeHydrator();
    await runQueue({ store, library, hydrator, concurrency: 1, maxAttempts: 1, logDir, signal: neverAbort(), log: () => {} });
    expect(calls).toHaveLength(0); expect(store.load().jobs[id].parsedSource).toBeUndefined();
    expect(fs.readFileSync(path.join(wikiRoot, 'tech/.cache/receipt.md'), 'utf8')).toBe('content of receipt.md');
    expect(library.list()).toEqual([]);
  });

  it('preserves text on cancellation while refusing the late model result', async () => {
    const file = makeFile('cancelled.md', '已保存原文'); const id = enqueue(file, 'tech');
    const controller = new AbortController();
    const { hydrator } = makeFakeHydrator({ errorFor: () => { controller.abort(); return null; } });
    await runQueue({ store, library, hydrator, concurrency: 1, maxAttempts: 1, logDir, signal: controller.signal, log: () => {} });
    expect(store.load().jobs[id].status).not.toBe('completed'); expect(library.list()).toEqual([]);
    expect(fs.readFileSync(store.load().jobs[id].parsedSource!.cachePath, 'utf8')).toBe('已保存原文');
  });
});

describe('runQueue — 单 job 基础流程', () => {
  it('pending → running → completed，落 entry，attempts=0', async () => {
    const file = makeFile('alpha.md');
    const jobId = enqueue(file, 'tech');

    const { hydrator } = makeFakeHydrator();
    const summary = await runQueue({
      store,
      hydrator,
      library,
      concurrency: 1,
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: neverAbort(),
      log: () => {},
    });

    expect(summary).toEqual({ ok: 1, dead: 0, cancelled: 0 });
    const final = store.load();
    expect(final.jobs[jobId].status).toBe('completed');
    expect(final.jobs[jobId].attempts).toBe(0);
    expect(final.jobs[jobId].finalEntryId).toBe('alpha');
    expect(library.get('alpha')).not.toBeNull();
    // 写了 log 文件
    expect(fs.existsSync(path.join(logDir, `${jobId}.log`))).toBe(true);
  });
});

describe('runQueue — 失败重试与 dead', () => {
  it('持续失败 → 重试 maxAttempts 次后归档为 dead', async () => {
    const file = makeFile('flaky.md');
    const jobId = enqueue(file, 'tech');

    const { hydrator, calls } = makeFakeHydrator({
      errorFor: () => new Error('network down'),
    });

    const summary = await runQueue({
      store,
      hydrator,
      library,
      concurrency: 1,
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: neverAbort(),
      log: () => {},
    });

    expect(summary.dead).toBe(1);
    expect(summary.ok).toBe(0);

    const final = store.load();
    expect(final.jobs[jobId].status).toBe('dead');
    expect(final.jobs[jobId].attempts).toBe(3);
    expect(final.jobs[jobId].lastError).toContain('network down');
    // hydrator 实际被调用 3 次（每次 queue attempt 一次；非 429 不在内部重试）
    expect(calls).toHaveLength(3);
    // 最后一条 event 是 dead
    const evs = final.events.filter((e) => e.jobId === jobId);
    expect(evs[evs.length - 1].kind).toBe('dead');
  });

  it('暂时失败后恢复：第一次失败 → 第二次成功', async () => {
    const file = makeFile('eventually-ok.md');
    const jobId = enqueue(file, 'tech');

    let count = 0;
    const { hydrator } = makeFakeHydrator({
      errorFor: () => {
        count += 1;
        return count <= 1 ? new Error('one-time fault') : null;
      },
    });

    const summary = await runQueue({
      store,
      hydrator,
      library,
      concurrency: 1,
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: neverAbort(),
      log: () => {},
    });

    expect(summary.ok).toBe(1);
    const final = store.load();
    expect(final.jobs[jobId].status).toBe('completed');
    expect(final.jobs[jobId].attempts).toBe(1); // 一次失败留下来
    expect(library.get('eventually-ok')).not.toBeNull();
  });
});

describe('runQueue — 并发', () => {
  it('concurrency=2，5 个 job 全部完成', async () => {
    const files = ['a', 'b', 'c', 'd', 'e'].map((n) => makeFile(`${n}.md`));
    for (const f of files) enqueue(f, 'tech');

    const { hydrator } = makeFakeHydrator({ delayMs: 5 });
    const summary = await runQueue({
      store,
      hydrator,
      library,
      concurrency: 2,
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: neverAbort(),
      log: () => {},
    });

    expect(summary).toEqual({ ok: 5, dead: 0, cancelled: 0 });
    expect(library.list('tech').map((e) => e.id).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('runQueue — 崩溃恢复', () => {
  it('leaves an interrupted job for review without another model call or changing its attempt history', async () => {
    const file = makeFile('was-running.md');
    const jobId = enqueue(file, 'tech');
    // 模拟上轮挂在 running 状态：手动 mutate
    store.mutate((s) => {
      const j = s.jobs[jobId];
      j.status = 'running';
      j.attempts = 1; // 已经失败过一次
      j.startedAt = '2026-04-29T00:00:00.000Z';
    });

    const { hydrator, calls } = makeFakeHydrator();
    const summary = await runQueue({
      store,
      hydrator,
      library,
      concurrency: 1,
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: neverAbort(),
      log: () => {},
    });

    expect(summary.ok).toBe(0);
    expect(calls).toHaveLength(0);
    const final = store.load();
    expect(final.jobs[jobId].status).toBe('needs_attention');
    expect(final.jobs[jobId].attempts).toBe(1);
    expect(final.jobs[jobId].startedAt).toBe('2026-04-29T00:00:00.000Z');
    expect(final.events.some(e => e.jobId === jobId && e.kind === 'needs_attention')).toBe(true);
  });

  const recover = (hydrator: HydrationService) => runQueue({ store, library, hydrator, concurrency: 1,
    maxAttempts: 3, backoffMs: FAST_BACKOFF, logDir, signal: neverAbort(), log: () => {} });

  it('recovers the Wiki saved before a crash without retrying, rewriting it, or adding an attempt', async () => {
    const source = makeFile('recovered.md'); const id = enqueue(source, 'new');
    const old = library.putNew({ id: 'old-wiki', collection: 'old', title: 'Preserve', summary: '', content: '手工修改',
      tags: [], links: [], source: { type: 'file', value: source }, updated: '2026-01-01' });
    const file = path.join(wikiRoot, old.wikiPath!); const bytes = fs.readFileSync(file);
    fs.unlinkSync(source);
    store.mutate(s => { Object.assign(s.jobs[id], { status: 'running', attempts: 2, attemptCount: 3, force: true, custom: { keep: true } }); });
    const base = makeFakeHydrator();
    expect((await recover(base.hydrator)).ok).toBe(1);
    expect(store.load().jobs[id]).toMatchObject({ status: 'completed', attempts: 2, attemptCount: 3,
      finalEntryId: old.id, finalWikiPath: old.wikiPath, custom: { keep: true } });
    const state = fs.readFileSync(statePath);
    await recover(base.hydrator);
    expect(fs.readFileSync(statePath)).toEqual(state);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(base.calls).toHaveLength(0);
  });

  it('does not guess which duplicate physical Wiki completed an interrupted task', async () => {
    const source = makeFile('duplicate-source.md'); const id = enqueue(source, 'work');
    const old = library.putNew({ id: 'same', collection: 'work', title: 'One', summary: '', content: 'body',
      tags: [], links: [], source: { type: 'file', value: source }, updated: '2026-01-01' });
    const first = path.join(wikiRoot, old.wikiPath!); const second = path.join(wikiRoot, 'work', 'other.md');
    fs.copyFileSync(first, second); const bytes = fs.readFileSync(second);
    store.mutate(s => { Object.assign(s.jobs[id], { status: 'running', finalEntryId: old.id }); });
    const base = makeFakeHydrator(); await recover(base.hydrator);
    expect(store.load().jobs[id].status).toBe('needs_attention');
    expect(base.calls).toHaveLength(0);
    // A previously committed physical result identity resolves the ambiguity.
    store.mutate(s => { Object.assign(s.jobs[id], { status: 'running', finalWikiPath: 'work/other.md' }); });
    await recover(base.hydrator);
    expect(store.load().jobs[id]).toMatchObject({ status: 'completed', finalWikiPath: 'work/other.md' });
    expect(fs.readFileSync(first)).toEqual(bytes); expect(fs.readFileSync(second)).toEqual(bytes);
    expect(base.calls).toHaveLength(0);
  });

  it('requires confirmed retry after interrupted ingestion and then records the actual result path', async () => {
    const source = makeFile('retry-after-review.md'); const id = enqueue(source, 'work');
    store.mutate(s => { Object.assign(s.jobs[id], { status: 'running', attemptCount: 1 }); });
    const base = makeFakeHydrator(); await recover(base.hydrator);
    expect(() => controlJob(store, id, 'retry', new Map())).toThrow();
    expect(base.calls).toHaveLength(0);
    controlJob(store, id, 'confirmRetry', new Map());
    await recover(base.hydrator);
    expect(base.calls).toHaveLength(1);
    expect(store.load().jobs[id]).toMatchObject({ status: 'completed', attemptCount: 2, finalWikiPath: 'work/retry-after-review.md' });
  });

  it('keeps a missing recorded result for review even if a different Wiki now refers to the same source', async () => {
    const source = makeFile('changed-result.md'); const id = enqueue(source, 'work');
    library.putNew({ id: 'other', collection: 'work', title: 'Other', summary: '', content: 'body',
      tags: [], links: [], source: { type: 'file', value: source }, updated: '2026-01-01' });
    store.mutate(s => { Object.assign(s.jobs[id], { status: 'running', finalEntryId: 'missing', finalWikiPath: 'work/missing.md' }); });
    const base = makeFakeHydrator(); await recover(base.hydrator);
    expect(store.load().jobs[id]).toMatchObject({ status: 'needs_attention', finalEntryId: 'missing', finalWikiPath: 'work/missing.md' });
    expect(base.calls).toHaveLength(0);
  });
});

describe('runQueue — linkCandidates 刷新', () => {
  it('第一个 job 成功后，第二个 job 的 hydrator 收到的 candidates 包含第一个', async () => {
    const fileA = makeFile('first.md');
    const fileB = makeFile('second.md');
    enqueue(fileA, 'tech');
    enqueue(fileB, 'tech');

    const { hydrator, calls } = makeFakeHydrator({ delayMs: 5 });
    // concurrency=1 强制顺序，方便断言
    await runQueue({
      store,
      hydrator,
      library,
      concurrency: 1,
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: neverAbort(),
      log: () => {},
    });

    expect(calls).toHaveLength(2);
    // 第一次调用：没人在前面，candidates 不含 first/second
    const first = calls[0].linkCandidates ?? [];
    expect(first.map((e) => e.id)).not.toContain('first');
    // 第二次调用：first 已经入库，应该出现在 candidates 里
    const second = calls[1].linkCandidates ?? [];
    expect(second.map((e) => e.id)).toContain('first');
  });
});

describe('runQueue — id 冲突避让', () => {
  it('两个不同源文件返回同一 id 时，第二个加 -2 后缀', async () => {
    const fileA = makeFile('one.md');
    const fileB = makeFile('two.md');
    const idA = enqueue(fileA, 'tech');
    const idB = enqueue(fileB, 'tech');

    const { hydrator } = makeFakeHydrator({
      idFor: () => 'agent-design',
      delayMs: 5,
    });

    await runQueue({
      store,
      hydrator,
      library,
      concurrency: 1, // 顺序处理，让冲突可预测
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: neverAbort(),
      log: () => {},
    });

    const final = store.load();
    const finalIds = [final.jobs[idA].finalEntryId, final.jobs[idB].finalEntryId].sort();
    expect(finalIds).toEqual(['agent-design', 'agent-design-2']);
    expect(library.list('tech').map((e) => e.id).sort()).toEqual([
      'agent-design',
      'agent-design-2',
    ]);
  });
});

describe('runQueue — Abort', () => {
  it('signal abort 后停止拉新 job、等在飞的完成、写 cancelled event', async () => {
    const files = ['a', 'b', 'c', 'd'].map((n) => makeFile(`${n}.md`));
    for (const f of files) enqueue(f, 'tech');

    const { hydrator } = makeFakeHydrator({ delayMs: 50 });
    const ac = new AbortController();
    // 在 30ms 时触发取消——此时第一个 job 还在 hydrate，剩下的还没拿
    setTimeout(() => ac.abort(), 30);

    const summary = await runQueue({
      store,
      hydrator,
      library,
      concurrency: 1,
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: ac.signal,
      log: () => {},
    });

    // ok 至多 1（在飞的那个完成），剩下的应该还是 pending
    expect(summary.ok).toBeLessThanOrEqual(1);
    const final = store.load();
    const stillPending = Object.values(final.jobs).filter((j) => j.status === 'pending');
    expect(stillPending.length).toBeGreaterThanOrEqual(2);
    // 写了 cancelled 事件
    expect(final.events.some((e) => e.kind === 'cancelled')).toBe(true);
  });
});

describe('runQueue — idleBehavior=wait', () => {
  it('队列空时不退出，等到外部 mutate 加 job 后继续处理', async () => {
    const file = makeFile('late-arrival.md');
    // 不预先入队——让 runner 在 wait 模式空转

    const { hydrator, calls } = makeFakeHydrator({ delayMs: 5 });
    const ac = new AbortController();

    const runner = runQueue({
      store,
      hydrator,
      library,
      concurrency: 1,
      maxAttempts: 3,
      backoffMs: FAST_BACKOFF,
      logDir,
      signal: ac.signal,
      log: () => {},
      idleBehavior: 'wait',
      idlePollMs: 30, // 测试用极短轮询
    });

    let summary: Awaited<typeof runner>;
    try {
      // Wait while empty, then observe the actual terminal state after admission.
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(calls).toHaveLength(0);
      const id = enqueue(file, 'tech');
      await vi.waitFor(() => expect(store.load().jobs[id].status).toBe('completed'), { timeout: 3000 });
      expect(calls).toHaveLength(1);
    } finally {
      // Always drain before afterEach removes the temporary log directory.
      ac.abort();
      summary = await runner;
    }
    expect(summary.ok).toBe(1);
  }, 5000);
});

describe('runQueue — backoff 闸门', () => {
  it('失败后在 nextEarliestRunAt 之前不会被立即重试', async () => {
    const file = makeFile('slow-retry.md');
    const jobId = enqueue(file, 'tech');

    let attemptCount = 0;
    const attemptTimes: number[] = [];
    const { hydrator } = makeFakeHydrator({
      errorFor: () => {
        attemptCount += 1;
        attemptTimes.push(Date.now());
        // 前两次失败，第三次成功
        return attemptCount <= 2 ? new Error('try again') : null;
      },
    });

    const t0 = Date.now();
    await runQueue({
      store,
      hydrator,
      library,
      concurrency: 1,
      maxAttempts: 5,
      backoffMs: [50, 100, 200, 400, 800],
      logDir,
      signal: neverAbort(),
      log: () => {},
    });

    expect(attemptCount).toBe(3);
    // 第二次尝试至少在 t0+50 之后（第一次失败后 backoff[0]=50ms）
    expect(attemptTimes[1] - t0).toBeGreaterThanOrEqual(40);
    // 第三次尝试至少在 attempts[1]+100 之后
    expect(attemptTimes[2] - attemptTimes[1]).toBeGreaterThanOrEqual(80);

    const final = store.load();
    expect(final.jobs[jobId].status).toBe('completed');
    expect(final.jobs[jobId].attempts).toBe(2);
  });
});

describe('task controls and restart', () => {
  async function execute(hydrator: HydrationService, controllers = new Map<string, AbortController>(), signal = neverAbort()) {
    return runQueue({ store, library, hydrator, runningControllers: controllers, signal, concurrency: 1,
      maxAttempts: 2, backoffMs: [1], logDir, log: () => {} });
  }
  it('paused jobs remain paused across worker startup, then resume once', async () => {
    const id = enqueue(makeFile('paused.md'), 'tech');
    const { hydrator, calls } = makeFakeHydrator();
    const controllers = new Map<string, AbortController>();
    controlJob(store, id, 'pause', controllers);
    await execute(hydrator, controllers);
    expect(calls).toHaveLength(0);
    expect(store.load().jobs[id].status).toBe('paused');
    controlJob(store, id, 'resume', controllers);
    await execute(hydrator, controllers);
    expect(calls).toHaveLength(1);
    expect(store.load().jobs[id].status).toBe('completed');
    expect(() => controlJob(store, id, 'retry', controllers)).toThrow();
  });
  it('cancels a running model that ignores abort, without writing its late result or stopping other tasks', async () => {
    const id = enqueue(makeFile('cancel-me.md'), 'tech');
    const next = enqueue(makeFile('keep-me.md'), 'tech');
    const controllers = new Map<string, AbortController>();
    const base = makeFakeHydrator();
    const hydrate = base.hydrator.hydrate.bind(base.hydrator);
    base.hydrator.hydrate = async input => {
      if (input.source.value?.endsWith('cancel-me.md')) {
        controlJob(store, id, 'cancel', controllers);
        expect(store.load().jobs[id].status).toBe('running');
        expect(input.signal?.aborted).toBe(true);
      }
      return hydrate(input);
    };
    await execute(base.hydrator, controllers);
    expect(store.load().jobs[id]).toMatchObject({ status: 'cancelled', attempts: 0, attemptCount: 1 });
    expect(library.get('cancel-me')).toBeNull();
    expect(store.load().jobs[next].status).toBe('completed');
    expect(controllers.size).toBe(0);
    await execute(base.hydrator, controllers);
    expect(base.calls).toHaveLength(2);
  });
  it('rechecks a queued job after the preceding task pauses it', async () => {
    enqueue(makeFile('first.md'), 'tech');
    const id = enqueue(makeFile('second.md'), 'tech');
    const controllers = new Map<string, AbortController>();
    const base = makeFakeHydrator();
    const hydrate = base.hydrator.hydrate.bind(base.hydrator);
    base.hydrator.hydrate = async input => {
      controlJob(store, id, 'pause', controllers);
      return hydrate(input);
    };
    await execute(base.hydrator, controllers);
    expect(base.calls).toHaveLength(1);
    expect(store.load().jobs[id].status).toBe('paused');
  });
  it('rechecks status inside the write lock if a pause lands between pickup and claim', async () => {
    const id = enqueue(makeFile('paused-at-claim.md'), 'tech');
    const base = makeFakeHydrator();
    const mutate = store.mutate.bind(store);
    vi.spyOn(store, 'mutate').mockImplementationOnce(fn => {
      mutate(state => { state.jobs[id].status = 'paused'; });
      return mutate(fn);
    });
    try {
      await execute(base.hydrator);
      expect(base.calls).toHaveLength(0);
      expect(store.load().jobs[id]).toMatchObject({ status: 'paused', attempts: 0 });
      expect(store.load().jobs[id].attemptCount).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
  it('shutdown preserves pending work and retry budget without committing a late result', async () => {
    const id = enqueue(makeFile('interrupted.md'), 'tech');
    const ac = new AbortController();
    const base = makeFakeHydrator();
    const hydrate = base.hydrator.hydrate.bind(base.hydrator);
    base.hydrator.hydrate = async input => { ac.abort(); return hydrate(input); };
    await execute(base.hydrator, new Map(), ac.signal);
    expect(store.load().jobs[id]).toMatchObject({ status: 'pending', attempts: 0 });
    expect(library.get('interrupted')).toBeNull();
  });
  it('confirms a persisted cancellation after a crash without running the model', async () => {
    const id = enqueue(makeFile('cancelled.md'), 'tech');
    store.mutate(s => { s.jobs[id].status = 'running'; s.jobs[id].cancelRequestedAt = new Date().toISOString(); });
    const base = makeFakeHydrator();
    await execute(base.hydrator);
    expect(store.load().jobs[id].status).toBe('cancelled');
    expect(base.calls).toHaveLength(0);
  });
  it('missing source without an existing Wiki is attention-worthy, not completed', async () => {
    const id = enqueue(path.join(tmpRoot, 'missing.md'), 'tech');
    const base = makeFakeHydrator();
    await execute(base.hydrator);
    expect(store.load().jobs[id].status).toBe('dead');
    expect(base.calls).toHaveLength(0);
  });
});


it('drains active jobs before rejecting a main-loop state read failure', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const completion = new Promise<void>(resolve => { finish = resolve; });
  let jobSignal!: AbortSignal;
  const ac = new AbortController();
  store.mutate(state => {
    state.jobs.task = { id: 'task', collection: 'output', force: false, status: 'pending', attempts: 0, enqueuedAt: '2026-01-01',
      scheduled: { taskId: 'task', taskCreatedAt: 'old', scheduleKey: 'once', fireTime: '2026-01-01', advance: false,
        resultStatus: 'ok', input: 'test', title: 'test', outputSubpath: 'test', requireApproval: false, review: false } };
  });
  const { hydrator } = makeFakeHydrator();
  const run = runQueue({ store, library, hydrator, concurrency: 1, maxAttempts: 1, backoffMs: [], logDir,
    signal: ac.signal, log: () => {}, idleBehavior: 'wait',
    executeScheduled: async (_job, signal) => { jobSignal = signal; entered(); await completion; return { sessionId: 's', status: 'ok' }; },
  });
  let ended = false;
  const outcome = run.then(() => { ended = true; return null; }, error => { ended = true; return error; });
  try {
    await started;
    vi.spyOn(store, 'load').mockImplementationOnce(() => { throw new Error('state read failed'); });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(jobSignal.aborted).toBe(true);
    expect(ended).toBe(false);
    finish();
    expect((await outcome).message).toBe('state read failed');
    expect(store.load().jobs.task.status).toBe('dead');
  } finally {
    finish(); ac.abort(); await outcome;
    vi.restoreAllMocks(); vi.useRealTimers();
  }
});
