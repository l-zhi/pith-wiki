import PQueue from 'p-queue';
import { noTelemetry, type Telemetry } from '../../telemetry.js';
import { readParsedSource } from './parsedSource.js';
import type { HydrationService } from '../hydration.js';
import type { LibraryService } from '../library.js';
import type { Entry } from '../types.js';
import type { ConverterRegistry } from '../converters/registry.js';
import type { ConverterCache } from '../converters/cache.js';
import { processJob, resolveSourcePath, formatResultLine, type CheckSourceAvailability, type ReadSourceBytes } from './processJob.js';
import {
  pushEvent,
  type QueueJob,
  type QueueState,
} from './state.js';
import { QueueStore } from './store.js';
import { openJobLog, type JobLogger } from './jobLogger.js';
import { reuseConfirmedSourceJobs, settleLegacyScheduledFailures } from './control.js';

/**
 * 持久化队列 worker。
 *
 * 主循环：
 *   1. 启动时核对 running 的已有产物；定时中断进入 dead，资料结果不明进入 needs_attention，不自动重跑
 *   2. 反复从 state 拉 status='pending' 且过了退避闸门的 job 喂进 p-queue
 *   3. 每个 job：mutate 标 running → 调 processJob → mutate 写最终态
 *      - ok / skipped → completed
 *      - failed 且 attempts+1 < maxAttempts → pending + nextEarliestRunAt
 *      - failed 且达到上限 → dead
 *   4. 当没有 in-flight、也没有未来调度（所有 backoff 都过期）时退出
 *   5. AbortSignal 触发后停止拉新 job，等在飞的完成，写 cancelled event
 *
 * attempts 语义：表示"已经失败的次数"。
 *   - 成功 job 的最终 attempts 等于失败重试过的次数（≥ 0）
 *   - 普通资料 dead job 的 attempts == maxAttempts；定时任务失败不自动重试
 *   - 起手 status=running 时不递增 attempts，避免崩溃凭空消耗用户重试预算
 */

export interface RunQueueOptions {
  telemetry?: Telemetry;
  checkSourceAvailability?: CheckSourceAvailability;
  readSourceBytes?: ReadSourceBytes;
  store: QueueStore;
  runningControllers?: Map<string, AbortController>;
  executeScheduled?: (job: QueueJob, signal: AbortSignal, waitForApproval: <T>(wait: () => Promise<T>, signal?: AbortSignal) => Promise<T>) => Promise<{ sessionId: string; status: 'ok' | 'failed'; preview?: string; error?: string }>;
  onJobSettled?: (job: QueueJob) => void;
  hydrator: HydrationService;
  library: LibraryService;
  /**
   * 转换器注册表。可选——缺省由 processJob 用内置默认转换器单例兜底。
   * REPL / 库消费者一般会传一份共享的实例。
   */
  converterRegistry?: ConverterRegistry;
  /** 转换结果缓存。可选；缺省走 processJob 内的 NullConverterCache。 */
  cache?: ConverterCache;
  /** p-queue 并发数。 */
  concurrency: number;
  /** 队列级最大尝试次数。第 N 次失败后归档为 dead。 */
  maxAttempts: number;
  /** 失败之后到下次可拉起之间的等待 ms。第 i 次失败后查 backoffMs[i-1]。 */
  backoffMs: number[];
  /** 每个 job 一份独立 log 的目录。 */
  logDir: string;
  signal: AbortSignal;
  /** 控制台进度回调（一行一条，仿 batch.ts 的 [N/Total] 格式）。 */
  log: (line: string) => void;
  /**
   * 队列空闲时的行为：
   *   - 'exit'（默认）：没活就退出。`queue run` 用这个，符合"跑完拉到完整 summary"。
   *   - 'wait'：没活就 sleep（默认 5s）后重读 state；让 REPL 内的 wiki_queue_add
   *     能被同进程 worker 在不重启的情况下自动拾起。退出靠 signal.aborted。
   */
  idleBehavior?: 'exit' | 'wait';
  /** 'wait' 模式下，空闲轮询的 sleep 间隔（ms）。默认 5000。 */
  idlePollMs?: number;
}

export interface RunQueueSummary {
  ok: number;
  dead: number;
  cancelled: number;
}

export type ExecuteNextResult = { kind: 'idle' } | { kind: 'executed'; job: QueueJob };

/**
 * Run at most one due attempt, without polling or waiting for retry backoff.
 * Owns the same worker lock as the desktop host; cannot run beside a live worker.
 * `job` is its current persisted state, not a promise of success: it may require
 * retry/review or have been cancelled. Startup reconciliation can return idle.
 */
export async function executeNext(opts: Omit<RunQueueOptions, 'concurrency' | 'idleBehavior' | 'idlePollMs'>): Promise<ExecuteNextResult> {
  opts.signal.throwIfAborted();
  const release = opts.store.acquireLock();
  try { return (await runQueueInternal({ ...opts, concurrency: 1 }, true)).step; }
  finally { release(); }
}

type MutateAttempt = (change: (state: QueueState) => void) => QueueState | undefined;

interface CollectionSnapshot {
  entries: Entry[];
  existingPaths: Set<string>;
  claimedIds: Set<string>;
}

export function buildSnapshot(library: LibraryService, collection: string): CollectionSnapshot {
  const entries = library.list(collection);
  const existingPaths = new Set<string>();
  const claimedIds = new Set<string>();
  for (const e of entries) {
    const abs = resolveSourcePath(e.source?.value);
    if (abs) existingPaths.add(abs);
    claimedIds.add(e.id);
  }
  return { entries, existingPaths, claimedIds };
}

export async function runQueue(opts: RunQueueOptions): Promise<RunQueueSummary> {
  return (await runQueueInternal(opts, false)).summary;
}

/** Both hosts share admission, claim, execution, fencing, settlement and drain. */
async function runQueueInternal(opts: RunQueueOptions, single: boolean): Promise<{ summary: RunQueueSummary; step: ExecuteNextResult }> {
  const { store, signal } = opts;
  const summary: RunQueueSummary = { ok: 0, dead: 0, cancelled: 0 };
  let claimedJobId: string | undefined;

  // 每个 collection 一份 snapshot，处理多 collection 并存的情况。
  // 任一 collection 内成功 put 后整份 snapshot 失效重建，保持 claimedIds / linkCandidates 新鲜。
  const snapshots = new Map<string, CollectionSnapshot>();
  function getSnap(c: string): CollectionSnapshot {
    let s = snapshots.get(c);
    if (!s) {
      s = buildSnapshot(opts.library, c);
      snapshots.set(c, s);
    }
    return s;
  }

  // A crash does not authorize another model call. Resolve existing physical results
  // before admitting any work, without changing Wiki bytes or inflating attempt counts.
  signal.throwIfAborted();
  if (opts.executeScheduled) settleLegacyScheduledFailures(store);
  reuseConfirmedSourceJobs(store, opts.library);
  const interrupted = Object.values(store.load().jobs).filter(job => job.status === 'running' &&
    (!job.scheduled || opts.executeScheduled));
  if (interrupted.length) store.mutate(s => {
    for (const old of interrupted) {
      const job = s.jobs[old.id];
      if (!job || job.status !== 'running') continue;
      const now = new Date().toISOString();
      const previousError = job.lastError;
      const recoveryMessage = (message: string) => previousError ? `${message}\n上次错误：${previousError}` : message;
      job.approvalPending = false;
      delete job.nextEarliestRunAt;
      // Cancelling an arbitrary scheduled Agent cannot prove its remote actions stopped.
      if (job.cancelRequestedAt && !job.scheduled) {
        job.status = 'cancelled'; job.cancelledAt = now; job.stage = '已停止执行';
        pushEvent(s, { ts: now, jobId: job.id, kind: 'cancelled', msg: 'cancel confirmed on startup; existing files preserved' });
        continue;
      }
      let prior: Entry | undefined;
      if (!job.scheduled) {
        try {
          let candidates = opts.library.findAllBySource({ type: 'file', value: job.file! });
          if (job.finalEntryId) candidates = candidates.filter(entry => entry.id === job.finalEntryId);
          if (job.finalWikiPath) candidates = candidates.filter(entry => entry.wikiPath === job.finalWikiPath);
          if (candidates.length === 1) prior = candidates[0];
        } catch { /* Unreadable or ambiguous old data requires review, never regeneration. */ }
      }
      if (prior) {
        job.status = 'completed'; job.stage = '已复用已有 Wiki';
        job.finalEntryId = prior.id; job.finalWikiPath = prior.wikiPath;
        job.completedAt ??= now;
        job.lastError = recoveryMessage('启动时已核对并复用已有 Wiki，未重新生成。');
        pushEvent(s, { ts: now, jobId: job.id, kind: 'skipped', msg: job.lastError });
        summary.ok++;
      } else if (!job.scheduled && !job.wikiVersion && !job.finalEntryId && !job.finalWikiPath &&
          job.processing === 'source' && job.parsedSource && (() => {
        try { readParsedSource(opts.library.getWikiRoot(), job.parsedSource); return true; } catch { return false; }
      })()) {
        job.status = 'completed'; job.stage = '原文已保存，尚未生成 Wiki'; job.completedAt ??= now;
        job.lastError = previousError ? recoveryMessage('启动时已核对保留原文，未生成 Wiki。') : undefined;
        pushEvent(s, { ts: now, jobId: job.id, kind: 'ok', msg: 'verified retained source; no Wiki requested' });
        summary.ok++;
      } else {
        job.status = job.scheduled ? 'dead' : 'needs_attention';
        job.stage = job.scheduled ? '执行中断' : '执行中断，请核对已有结果';
        if (job.scheduled) job.completedAt ??= now;
        job.lastError = recoveryMessage(job.scheduled
          ? '上次执行未记录终态，可能已经产生外部结果；不会自动重跑。'
          : '上次执行未记录终态，无法唯一确认已有 Wiki；请核对资料与日志后决定是否重试，不会自动重新生成。');
        pushEvent(s, { ts: now, jobId: job.id, kind: job.status, msg: job.lastError });
      }
    }
  });

  const pqueue = new PQueue({ concurrency: opts.concurrency });
  const inFlight = new Set<string>();
  const controllers = opts.runningControllers ?? new Map<string, AbortController>();
  let fatalError: unknown;

  // 同进程提交或 job 完成唤醒等待；其他进程的写入仍由周期读取发现。
  let wakeResolve: (() => void) | null = null;
  function wake(): void {
    if (wakeResolve) {
      wakeResolve();
      wakeResolve = null;
    }
  }
  async function waitForWork(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>(resolve => {
        wakeResolve = resolve;
        timer = setTimeout(resolve, ms);
      });
    } finally {
      clearTimeout(timer);
      wakeResolve = null;
    }
  }

  const onAbort = (): void => wake();
  signal.addEventListener('abort', onAbort);
  const stopListening = store.onChange(wake);

  // 控制台进度计数器：完成顺序生成 [N/Total]。Total 取的是当下队列中 pending+running+
  // in-flight 的数量，会随 add 命令变化——足够给用户一个粗略进度感受。
  let completed = 0;
  function totalAtMoment(state: QueueState): number {
    let n = 0;
    for (const j of Object.values(state.jobs)) {
      if (j.status === 'pending' || j.status === 'running') n += 1;
    }
    return n + completed; // completed 已经离开 pending/running
  }

  async function runOneJob(job: QueueJob): Promise<void> {
    // p-queue may have held this job while the user paused/cancelled it.
    const current = store.load().jobs[job.id];
    if (signal.aborted || fatalError || current?.status !== 'pending') return;
    job = current;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    controllers.set(job.id, controller);
    let logger: JobLogger | undefined;
    let settledByThisAttempt = false;
    try {
      logger = openJobLog(opts.logDir, job.id);
      logger.info(`pickup attempt ${job.attempts + 1}/${opts.maxAttempts} (file=${job.file})`);

      // mutate: pending → running（不动 attempts；attempts 在失败结果里才递增）
      let claimed = false;
      let claimedAt: string | undefined;
      let claimedAttempt: number | undefined;
      store.mutate((s) => {
        const cur = s.jobs[job.id];
        // Another process may have paused/cancelled it after the earlier load.
        if (!cur || cur.status !== 'pending') return;
        claimed = true;
        cur.status = 'running';
        cur.attemptCount = (cur.attemptCount ?? cur.attempts) + 1;
        cur.stage = job.scheduled ? '执行定时任务' : '读取与解析原文';
        cur.startedAt = new Date().toISOString();
        claimedAt = cur.startedAt;
        claimedAttempt = cur.attemptCount;
        cur.nextEarliestRunAt = undefined;
        pushEvent(s, { ts: cur.startedAt!, jobId: job.id, kind: 'started' });
      });
      if (!claimed) return;
      if (single) claimedJobId = job.id;

      // Reuse the persisted execution identity; a late callback must not write
      // into a replacement attempt, even if both started in the same millisecond.
      const mutateAttempt: MutateAttempt = change => {
        let applied = false;
        const state = store.mutate(s => {
          const current = s.jobs[job.id];
          if (!current || current.status !== 'running' || current.startedAt !== claimedAt ||
              current.attemptCount !== claimedAttempt) return;
          change(s);
          applied = true;
        });
        return applied ? state : undefined;
      };

      if (job.scheduled) {
        let result: Awaited<ReturnType<NonNullable<RunQueueOptions['executeScheduled']>>>;
        // The outer p-queue task remains alive to preserve drain/error semantics.
        // Discount its occupied slot only while awaiting approval, then reserve a
        // slot in the same FIFO before allowing the Agent to execute again.
        const waitForApproval = async <T>(wait: () => Promise<T>, requestSignal?: AbortSignal): Promise<T> => {
          const waitingSignal = requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal;
          waitingSignal.throwIfAborted();
          let yielded = true;
          const restoreCapacity = () => {
            if (!yielded) return;
            yielded = false;
            pqueue.concurrency--;
            wake();
          };
          pqueue.concurrency++;
          wake();
          try {
            // Even a rejected approval can be handled by the Agent; restore
            // capacity before returning either outcome to that execution.
            let outcome: { ok: true; answer: T } | { ok: false; error: unknown };
            try { outcome = { ok: true, answer: await wait() }; }
            catch (error) { outcome = { ok: false, error }; }
            waitingSignal.throwIfAborted();
            if (!mutateAttempt(s => { s.jobs[job.id].stage = '等待继续执行'; }))
              throw new Error('Scheduled execution attempt is no longer active');
            let onAbort: (() => void) | undefined;
            try {
              await new Promise<void>((resolve, reject) => {
                onAbort = () => reject(waitingSignal.reason);
                waitingSignal.addEventListener('abort', onAbort, { once: true });
                // Explicit abort settlement is needed even if shutdown clears
                // this queued reservation before p-queue can start it.
                void pqueue.add(() => {
                  waitingSignal.throwIfAborted();
                  restoreCapacity();
                  resolve();
                }).catch(reject);
              });
            } finally { if (onAbort) waitingSignal.removeEventListener('abort', onAbort); }
            waitingSignal.throwIfAborted();
            if (!mutateAttempt(s => { s.jobs[job.id].stage = '执行定时任务'; }))
              throw new Error('Scheduled execution attempt is no longer active');
            if (!outcome.ok) throw outcome.error;
            return outcome.answer;
          } finally { restoreCapacity(); }
        };
        try { result = await opts.executeScheduled!(job, controller.signal, waitForApproval); }
        catch (error) { result = { sessionId: store.load().jobs[job.id]?.sessionId ?? '', status: 'failed', error: (error as Error).message }; }
        const stateAfter = mutateAttempt(s => {
          const current = s.jobs[job.id];
          if (!current) return;
          current.sessionId = result.sessionId || current.sessionId;
          current.preview = result.preview;
          current.approvalPending = false;
          // A failed/interrupted Agent may already have performed remote writes.
          current.status = result.status === 'ok' && !controller.signal.aborted ? 'completed' : 'dead';
          current.stage = current.status === 'completed' ? '执行完成' : '执行失败';
          current.lastError = current.status === 'completed' ? undefined : result.error || '执行中断，已有会话和产物已保留。';
          current.completedAt = new Date().toISOString();
          if (current.status !== 'completed') current.attempts++;
          pushEvent(s, { jobId: job.id, ts: current.completedAt, kind: current.status === 'completed' ? 'ok' : 'dead', msg: current.lastError });
        });
        if (!stateAfter) return;
        settledByThisAttempt = true;
        if (stateAfter.jobs[job.id].status === 'completed') summary.ok++;
        else summary.dead++;
        return;
      }
      const snap = getSnap(job.collection);
      const t0 = Date.now();
      let result: Awaited<ReturnType<typeof processJob>>;
      try {
        result = await processJob(job.file!, {
          knownSourceHashes: Object.values(store.load().jobs).flatMap(other => other.id !== job.id && !other.wikiVersion &&
            other.finalWikiPath && other.parsedSource ? [{ wikiPath: other.finalWikiPath, hash: other.parsedSource.sourceHash }] : []),
          sourceLocationAcceptedRevision: job.sourceLocationAcceptedRevision,
          sourceLocationAcceptedHash: job.sourceLocationAcceptedHash,
          sourceLocationPriorReview: job.sourceLocationReview,
          checkSourceAvailability: opts.checkSourceAvailability,
          readSourceBytes: opts.readSourceBytes,
          processing: job.processing, parsedSource: job.parsedSource, originalSource: job.originalSource, wikiRequestedAt: job.wikiRequestedAt,
          collection: job.collection,
          // Legacy force=true may have been set by a watcher or a crash recovery.
          // Background work only imports new sources; reprocessing is an explicit use case.
          force: false,
          hydrator: opts.hydrator,
          library: opts.library,
          existingEntries: snap.entries,
          existingPaths: snap.existingPaths,
          claimedIds: snap.claimedIds,
          converterRegistry: opts.converterRegistry,
          cache: opts.cache,
          converter: job.converter,
          subpath: job.subpath,
          wikiVersion: job.wikiVersion,
          signal: controller.signal,
          onOriginal: originalSource => {
            controller.signal.throwIfAborted();
            const stateAfter = mutateAttempt(s => {
              controller.signal.throwIfAborted();
              const current = s.jobs[job.id];
              if (!current || current.status !== 'running' || current.startedAt !== claimedAt || current.cancelRequestedAt)
                throw new Error('Image collection attempt is no longer active');
              current.originalSource = originalSource;
              current.stage = '原图已保存，正在识别';
            });
            if (!stateAfter) throw new Error('Image collection attempt is no longer active');
          },
          onParsed: parsedSource => {
            controller.signal.throwIfAborted();
            const stateAfter = mutateAttempt(s => {
              controller.signal.throwIfAborted();
              const current = s.jobs[job.id];
              if (!current || current.status !== 'running' || current.file !== job.file || current.startedAt !== claimedAt || current.cancelRequestedAt)
                throw new Error('Source parsing attempt is no longer active');
              current.parsedSource = parsedSource;
              if (job.sourceLocationAcceptedRevision && current.sourceLocationAcceptedRevision === job.sourceLocationAcceptedRevision)
                current.sourceLocationAcceptedHash = parsedSource.sourceHash;
              current.stage = '原文已保存';
            });
            if (!stateAfter) throw new Error('Source parsing attempt is no longer active');
          },
          onStage: stage => {
            controller.signal.throwIfAborted();
            const stateAfter = mutateAttempt(s => {
              const current = s.jobs[job.id];
              if (current.cancelRequestedAt) throw new Error('Source processing was cancelled');
              current.stage = stage;
            });
            if (!stateAfter) throw new Error('Source processing attempt is no longer active');
          },
          onConvertProgress: p => {
            if (controller.signal.aborted) return;
            mutateAttempt(s => {
              pushEvent(s, { ts: new Date().toISOString(), jobId: job.id,
                kind: 'progress', msg: JSON.stringify(p) });
            });
          },
        });
      } catch (err) {
        result = { file: job.file!, status: 'failed',
          reason: `unexpected error: ${(err as Error).message}`, attempts: 0 };
      }
      const elapsed = Date.now() - t0;
      if (controller.signal.aborted) {
        const stateAfter = mutateAttempt(s => {
          const cur = s.jobs[job.id];
          if (!cur) return;
          cur.status = cur.cancelRequestedAt ? 'cancelled' : 'pending';
          if (cur.cancelRequestedAt) cur.cancelledAt = new Date().toISOString();
          cur.stage = cur.cancelRequestedAt ? '已停止执行' : '等待应用恢复';
          pushEvent(s, { jobId: job.id, ts: new Date().toISOString(), kind: cur.cancelRequestedAt ? 'cancelled' : 'reset' });
        });
        if (stateAfter) { settledByThisAttempt = true; summary.cancelled++; }
      } else {
        finalizeJobResult(job, result, logger, elapsed, change => {
          const state = mutateAttempt(change);
          if (state) settledByThisAttempt = true;
          return state;
        });
      }
    } finally {
      signal.removeEventListener('abort', abort);
      if (controllers.get(job.id) === controller) controllers.delete(job.id);
      logger?.close();
      const settled = store.load().jobs[job.id];
      if (settled && settledByThisAttempt) opts.onJobSettled?.(settled);
    }
  }

  function finalizeJobResult(
    job: QueueJob,
    result: Awaited<ReturnType<typeof processJob>>,
    logger: JobLogger,
    elapsedMs: number,
    mutateAttempt: MutateAttempt,
  ): void {
    if (result.status === 'location_review') {
      mutateAttempt(s => {
        const current = s.jobs[job.id];
        if (!current || current.status !== 'running') return;
        current.status = 'needs_attention'; current.stage = '核对原文位置'; current.lastError = result.reason;
        current.sourceLocationReview = result.locationReview;
        current.attemptCount = job.attemptCount ?? job.attempts;
        delete current.nextEarliestRunAt; delete current.sourceAvailability;
        pushEvent(s, { ts: new Date().toISOString(), jobId: job.id, kind: 'needs_attention', msg: result.reason });
      });
      logger.info(result.reason ?? 'source location requires review');
      return;
    }
    if (result.status === 'waiting' || result.status === 'blocked') {
      mutateAttempt(s => {
        const cur = s.jobs[job.id];
        if (!cur || cur.status !== 'running') return;
        const checkedAt = new Date().toISOString();
        const state = result.sourceAvailability?.state;
        cur.sourceAvailability = { state: state && state !== 'ready' ? state : 'unavailable', checkedAt };
        cur.status = result.status === 'waiting' ? 'pending' : 'needs_attention';
        cur.stage = result.reason;
        cur.lastError = result.status === 'blocked' ? result.reason : undefined;
        cur.completedAt = undefined;
        // Pre-model waits/checks do not count as executions. A revoked result
        // after a model call was still an execution, but is not a retryable failure.
        if (result.attempts === 0) cur.attemptCount = job.attemptCount ?? job.attempts;
        cur.nextEarliestRunAt = result.status === 'waiting' ? new Date(Date.now() + 30_000).toISOString() : undefined;
        if (job.sourceAvailability?.state !== cur.sourceAvailability.state) pushEvent(s, {
          ts: checkedAt, jobId: job.id, kind: result.status === 'waiting' ? 'progress' : 'needs_attention', msg: result.reason,
        });
      });
      logger.info(result.reason ?? 'source unavailable');
      return;
    }
    if (result.status === 'ok' || result.status === 'parsed') {
      logger.info(`ok finalEntryId=${result.id} took=${elapsedMs}ms`);
      // 成功后刷新该 collection 的 snapshot：linkCandidates/claimedIds 保持新鲜
      snapshots.set(job.collection, buildSnapshot(opts.library, job.collection));
      const stateAfter = mutateAttempt((s) => {
        const cur = s.jobs[job.id];
        if (!cur) return;
        delete cur.sourceAvailability;
        cur.status = 'completed';
        cur.stage = result.status === 'parsed' ? '原文已保存，尚未生成 Wiki' : '处理完成';
        cur.completedAt = new Date().toISOString();
        cur.finalEntryId = result.id;
        cur.finalWikiPath = result.wikiPath;
        if (result.status === 'ok') { delete cur.sourceLocationReview; delete cur.sourceLocationAcceptedRevision; delete cur.sourceLocationAcceptedHash; }
        cur.lastError = undefined;
        pushEvent(s, {
          ts: cur.completedAt!,
          jobId: job.id,
          kind: 'ok',
          msg: result.id,
        });
      });
      if (!stateAfter) return;
      summary.ok += 1;
      completed += 1;
      opts.log(formatResultLine(completed, totalAtMoment(stateAfter), result));
      return;
    }
    if (result.status === 'skipped' && result.id) {
      logger.info(`skipped reason=${result.reason}`);
      const stateAfter = mutateAttempt((s) => {
        const cur = s.jobs[job.id];
        if (!cur) return;
        delete cur.sourceAvailability;
        cur.status = 'completed';
        cur.stage = '处理完成';
        cur.completedAt = new Date().toISOString();
        cur.finalEntryId = result.id;
        cur.finalWikiPath = result.wikiPath;
        delete cur.sourceLocationReview; delete cur.sourceLocationAcceptedRevision; delete cur.sourceLocationAcceptedHash;
        cur.lastError = result.reason;
        pushEvent(s, {
          ts: cur.completedAt!,
          jobId: job.id,
          kind: 'skipped',
          msg: result.reason,
        });
      });
      if (!stateAfter) return;
      summary.ok += 1;
      completed += 1;
      opts.log(formatResultLine(completed, totalAtMoment(stateAfter), result));
      return;
    }
    // failed 分支：attempts++、判断是否达到 max。
    // permanent 标记（EmptyConversion / UnknownConverter 等"重试也无意义"）→ 直接 dead，
    // 不消耗用户重试预算。
    logger.error(`failed reason=${result.reason}${result.permanent ? ' [permanent]' : ''}`);
    // 把 LLM 原始输出落到 job log（仅 HydrationJsonError 路径会带）。多行 dump 用
    // 边界标记包起来，方便 `grep -A` 截取或人眼定位。截断到 8KB 避免一坨 markdown
    // 把日志吹爆——更长的原文也不会比 8KB 多提供多少诊断信号。
    if (result.rawResponse !== undefined) {
      const MAX = 8 * 1024;
      const body = result.rawResponse.length > MAX
        ? result.rawResponse.slice(0, MAX) + `\n…[truncated ${result.rawResponse.length - MAX} more chars]`
        : result.rawResponse;
      logger.error(
        `---BEGIN raw LLM response (${result.rawResponse.length} chars)---\n` +
          body +
          `\n---END raw LLM response---`,
      );
    }
    const stateAfter = mutateAttempt((s) => {
      const cur = s.jobs[job.id];
      if (!cur) return;
      delete cur.sourceAvailability;
      cur.attempts += 1;
      cur.lastError = result.reason;
      cur.completedAt = undefined;
      const goDead = result.permanent || (result.status === 'skipped' && !result.id) || cur.attempts >= opts.maxAttempts;
      if (goDead) {
        cur.status = 'dead';
        cur.stage = '处理失败';
        pushEvent(s, {
          ts: new Date().toISOString(),
          jobId: job.id,
          kind: 'dead',
          msg: result.permanent ? `[permanent] ${result.reason}` : result.reason,
        });
      } else {
        const idx = Math.min(cur.attempts - 1, opts.backoffMs.length - 1);
        const wait = opts.backoffMs[idx] ?? 0;
        cur.status = 'pending';
        cur.stage = '等待重试';
        cur.nextEarliestRunAt = new Date(Date.now() + wait).toISOString();
        pushEvent(s, {
          ts: new Date().toISOString(),
          jobId: job.id,
          kind: 'retry',
          msg: `attempt ${cur.attempts} failed; waiting ${wait}ms — ${result.reason ?? ''}`,
        });
      }
    });
    if (stateAfter?.jobs[job.id]?.status === 'dead') {
      summary.dead += 1;
      completed += 1;
      opts.log(formatResultLine(completed, totalAtMoment(stateAfter), result));
    }
    // retry 分支：不计入 completed 进度，等下次循环再拉起
  }

  // 主循环
  try {
    while (!signal.aborted && !fatalError) {
      const state = store.load();
      const now = Date.now();
      const eligible: QueueJob[] = [];
      const futurePendings: QueueJob[] = [];
      for (const job of Object.values(state.jobs)) {
        if (job.status !== 'pending') continue;
        if (job.scheduled && !opts.executeScheduled) continue;
        if (inFlight.has(job.id)) continue;
        const due = !job.nextEarliestRunAt || new Date(job.nextEarliestRunAt).getTime() <= now;
        if (due) eligible.push(job);
        else futurePendings.push(job);
      }
      eligible.sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt));

      for (const job of eligible) {
        if (signal.aborted || fatalError) break;
        if (job.scheduled && [...inFlight].some(id => state.jobs[id]?.scheduled)) continue;
        if (pqueue.size + pqueue.pending >= opts.concurrency * 2) {
          // 队列已经堆得够厚（worker + 待执行各一倍），先回去等出口
          break;
        }
        inFlight.add(job.id);
        void pqueue.add(async () => {
          const span = (opts.telemetry ?? noTelemetry).start('queue.attempt', { jobId: job.id, attempt: (job.attemptCount ?? job.attempts) + 1 });
          try {
            await span.within(() => runOneJob(job));
            try {
              const settled = store.load().jobs[job.id];
              const status = settled?.status;
              span.end(status === 'completed' ? 'ok' : status === 'cancelled' || signal.aborted ? 'cancelled'
                : status === 'dead' || status === 'needs_attention' || (settled?.attempts ?? 0) > job.attempts ? 'error' : 'pending');
            } catch { span.end('error'); }
          } catch (error) {
            span.end(signal.aborted ? 'cancelled' : 'error'); throw error;
          } finally {
            inFlight.delete(job.id);
            wake();
          }
        }).catch(error => {
          fatalError = error;
          for (const controller of controllers.values()) controller.abort();
          wake();
        });
        if (single) break;
      }

      // A single step drains only the admitted attempt, even when it fails and
      // becomes immediately eligible again. Empty/future queues never poll.
      if (single) break;

      if (inFlight.size === 0 && (futurePendings.length === 0 ||
          (opts.idleBehavior ?? 'exit') === 'exit' && futurePendings.every(job => job.sourceAvailability))) {
        if ((opts.idleBehavior ?? 'exit') === 'exit') {
          // 没有正在跑的，也没有等退避到期的 → 真完事了
          break;
        }
        // 'wait' 模式：sleep 一段后回去重新 load，看有没有外部新增 pending。
        const idlePoll = opts.idlePollMs ?? 5_000;
        await waitForWork(idlePoll);
        continue;
      }

      // 计算下次唤醒：未来调度里最早的 nextEarliestRunAt，否则 30s 兜底。
      let earliest = Number.POSITIVE_INFINITY;
      for (const j of futurePendings) {
        const t = new Date(j.nextEarliestRunAt!).getTime();
        if (t < earliest) earliest = t;
      }
      const sleepMs = Math.max(50, Math.min(earliest - Date.now(), 30_000));
      await waitForWork(sleepMs);
    }

    // 取消路径：清掉 p-queue 里还没启动的任务（它们的 jobId 已经在 inFlight 集合里
    // 但没真正开 hydrate），等已经开始的完成，再写 cancelled event。
    if (signal.aborted || fatalError) {
      const queuedButNotStarted = pqueue.size; // 还在 p-queue 内部排队、没真正开始执行
      pqueue.clear();
      const cancelledIds = Array.from(inFlight);
      await pqueue.onIdle();
      // queue.clear 之后，那些被丢弃的 task 永远不会执行 finally 把 inFlight 清掉，
      // 也不会 mutate 状态——它们仍是 pending 在 state.json 上，下次 run 时会被拉起。
      // cancelled 计数只统计真正在飞的那部分。
      const interrupted = Math.max(0, cancelledIds.length - queuedButNotStarted);
      store.mutate((s) => {
        pushEvent(s, {
          ts: new Date().toISOString(),
          jobId: '*',
          kind: 'cancelled',
          msg: `abort received; in-flight=${interrupted}, dropped-from-queue=${queuedButNotStarted}`,
        });
      });
    } else {
      await pqueue.onIdle();
    }
  } catch (error) {
    // A failed state read/write must not return while already-started jobs can
    // still commit. Stop admission and drain before the host releases its lock.
    fatalError ??= error;
    pqueue.clear();
    for (const controller of controllers.values()) controller.abort();
    await pqueue.onIdle();
  } finally {
    stopListening();
    signal.removeEventListener('abort', onAbort);
  }

  if (fatalError) throw fatalError;
  const job = claimedJobId ? store.load().jobs[claimedJobId] : undefined;
  if (claimedJobId && !job) throw new Error('Executed task disappeared; reload the queue before continuing');
  return { summary, step: job ? { kind: 'executed', job } : { kind: 'idle' } };
}
