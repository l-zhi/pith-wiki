import { TagStateSchema } from '../tags.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { SubpathSchema, WikiVersionParentSchema, OriginalSourceSchema } from '../types.js';

/**
 * 持久化队列的 schema、序列化和原子 IO。
 *
 * 设计要点：
 *   - 整个队列状态存为一个 JSON 文件（默认 ~/.pith-wiki/queue/state.json）。
 *     体量不大（~10k jobs ~几 MB）的场景下，整文件原子写法（`.tmp + rename`）
 *     比 SQLite 之类简单太多，且与 LibraryService.put 同源。
 *   - jobId 是稳定确定性 hash（path + collection），让 `queue add` 天然幂等。
 *   - events 是定长环形缓冲，避免 state.json 无界增长。
 */

export const QUEUE_STATE_VERSION = 2 as const;
const EVENT_RING_CAP = 200;

export const JobStatusSchema = z.enum(['pending', 'running', 'completed', 'dead', 'paused', 'cancelled', 'needs_attention']);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const WikiVersionInputSchema = z.object({
  requestId: z.string().uuid(), parent: WikiVersionParentSchema,
  sourceMode: z.enum(['source', 'cache', 'wiki']), sourceRevision: z.string().regex(/^[a-f0-9]{64}$/),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/), title: z.string(), tags: z.array(z.string()),
  collection: z.string().min(1), subpath: SubpathSchema.optional(),
  truncated: z.boolean(), strippedImages: z.boolean(), allowTruncation: z.boolean(),
  textFormat: z.literal('pdf-pages-v2').optional(),
  tagState: TagStateSchema.optional(),
}).strict();
export const WikiVersionJobSchema = WikiVersionInputSchema.extend({ snapshotHash: z.string().regex(/^[a-f0-9]{64}$/) });
export type WikiVersionJob = z.infer<typeof WikiVersionJobSchema>;

export const QueueJobSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1).optional(),
  processing: z.enum(['source', 'wiki']).optional(),
  wikiRequestedAt: z.string().optional(),
  wikiVersion: WikiVersionJobSchema.optional(),
  scheduled: z.object({
    taskId: z.string(), taskCreatedAt: z.string(), scheduleKey: z.string(),
    fireTime: z.string(), input: z.string().min(1), title: z.string(),
    outputSubpath: SubpathSchema, requireApproval: z.boolean(), review: z.boolean(),
    advance: z.boolean(), resultStatus: z.enum(['ok', 'catchUp']),
  }).passthrough().optional(),
  approvalPending: z.boolean().optional(),
  scheduleRecorded: z.boolean().optional(),
  sessionId: z.string().optional(),
  preview: z.string().optional(),
  collection: z.string().min(1),
  force: z.boolean(),
  status: JobStatusSchema,
  attempts: z.number().int().min(0),
  attemptCount: z.number().int().min(0).optional(),
  cancelRequestedAt: z.string().optional(),
  cancelledAt: z.string().optional(),
  /** User dismissed a failed/review source task; retained as cancelled work. */
  ignoredAt: z.string().optional(),
  stage: z.string().optional(),
  lastError: z.string().optional(),
  enqueuedAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  /** Explicit user verification; distinct from automatic execution success. */
  verifiedAt: z.string().optional(),
  finalEntryId: z.string().optional(),
  /** Physical result identity; legacy slug-only jobs remain readable. */
  finalWikiPath: z.string().optional(),
  /** Source changed after observation; informational, never authorization to rehydrate. */
  sourceChangedAt: z.string().optional(),
  sourceLocationReview: z.object({ wikiPaths: z.array(SubpathSchema).min(1), revision: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  sourceLocationAcceptedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  sourceLocationAcceptedHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Waiting is still pending work, not a failed parsing attempt. */
  sourceAvailability: z.object({ state: z.enum(['waiting_download', 'downloading', 'unavailable']), checkedAt: z.string() }).optional(),
  /** Durable readable source, committed before Wiki generation. Not a Wiki result. */
  parsedSource: z.object({ cachePath: z.string().min(1), convertedBy: z.string().min(1), convertedVersion: z.string().optional(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/), contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), parsedAt: z.string() }).optional(),
  sourceTitle: z.string().optional(),
  /** Received image bytes; this receipt does not claim successful decoding or OCR. */
  originalSource: OriginalSourceSchema.optional(),
  /** ISO 时间戳：在此之前不允许被 worker 拉起。退避闸门。 */
  nextEarliestRunAt: z.string().optional(),
  /**
   * 强制使用的 converter 名（绕过扩展名解析）。
   * 用户在 enqueue 时如果传了 --converter 就写入这里；watcher 总是不写，
   * 让 worker 按 ConverterRegistry 默认规则解析。
   */
  converter: z.string().optional(),
  /**
   * Entry 在 collection 内的相对子路径（POSIX 形式）。watcher 派生于
   * `<watch>/<collection>/<...>/<file>` 的中间段；缺省 = 落 collection 根。
   * 也决定 sidecar 位置：`<wikiRoot>/<collection>/<subpath?>/.cache/<basename>.md`。
   */
  subpath: z.string().optional(),
}).passthrough().refine(job => Boolean(job.file) !== Boolean(job.scheduled), { message: 'job must have exactly one file or scheduled payload' });
export type QueueJob = z.infer<typeof QueueJobSchema>;

export const QueueEventKindSchema = z.enum([
  'needs_attention',
  'paused',
  'resumed',
  'cancel_requested',
  'enqueued',
  'started',
  'ok',
  'retry',
  'dead',
  'reset',
  'cancelled',
  'skipped',
  /** 转换器进度（pdf-parse 之类长任务），msg 是 JSON.stringify(ConvertProgress)。 */
  'progress',
]);
export type QueueEventKind = z.infer<typeof QueueEventKindSchema>;

export const QueueEventSchema = z.object({
  ts: z.string(),
  jobId: z.string(),
  kind: QueueEventKindSchema,
  msg: z.string().optional(),
}).passthrough();
export type QueueEvent = z.infer<typeof QueueEventSchema>;

export const QueueStateSchema = z.object({
  version: z.literal(QUEUE_STATE_VERSION),
  jobs: z.record(z.string(), QueueJobSchema),
  events: z.array(QueueEventSchema),
}).passthrough();
export type QueueState = z.infer<typeof QueueStateSchema>;

export function emptyState(): QueueState {
  return { version: QUEUE_STATE_VERSION, jobs: {}, events: [] };
}

/**
 * 从 (绝对路径, collection) 派生稳定 jobId。
 *
 * 用 sha1 前 12 hex（~48 bit）：实际队列规模下碰撞概率可忽略，
 * 而且短，方便 CLI 输出和文件名。
 */
export function deriveJobId(absFile: string, collection: string): string {
  const h = crypto.createHash('sha1');
  h.update(absFile);
  h.update('|');
  h.update(collection);
  return h.digest('hex').slice(0, 12);
}

/**
 * 在 events 数组尾部追加，并维持 EVENT_RING_CAP 环形截断。
 * 直接 mutate 入参（与 store.mutate 的语义一致）。
 */
export function pushEvent(state: QueueState, event: QueueEvent): void {
  state.events.push(event);
  if (state.events.length > EVENT_RING_CAP) {
    state.events.splice(0, state.events.length - EVENT_RING_CAP);
  }
}

export function readState(filePath: string): QueueState {
  if (!fs.existsSync(filePath)) return emptyState();
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`failed to read queue state at ${filePath}: ${(err as Error).message}`);
  }
  if (!raw.trim()) throw new Error(`queue state file is empty (${filePath}); restore a valid backup before continuing`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`queue state file is not valid JSON (${filePath}): ${(err as Error).message}`);
  }
  // 版本不匹配时直接报错，让用户决定怎么处理（手动迁移或删档重来）。
  // v1 is upgraded in memory. The original bytes are backed up before the first v2 write.
  if (parsed && typeof parsed === 'object' && 'version' in parsed && parsed.version === 1)
    return QueueStateSchema.parse({ ...parsed, version: QUEUE_STATE_VERSION });
  return QueueStateSchema.parse(parsed);
}

/**
 * Caller owns the mutation lock across read/modify/write. Unique private temp files
 * are synced before atomic publication; a stale owner is checked before rename.
 */
export function writeStateAtomic(filePath: string, state: QueueState, assertOwned: () => void = () => {}): void {
  QueueStateSchema.parse(state);
  assertOwned();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(filePath)) {
    const old = fs.readFileSync(filePath);
    const parsed = JSON.parse(old.toString('utf8').trim() || '{}');
    if (parsed.version === 1) {
      try { fs.writeFileSync(`${filePath}.v1.bak`, old, { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!fs.readFileSync(`${filePath}.v1.bak`).equals(old))
          throw new Error('queue v1 backup differs from current state; preserve both before migration');
      }
    }
  }
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  const json = JSON.stringify(state, null, 2);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
    assertOwned();
    fs.renameSync(tmp, filePath);
  } finally {
    fs.closeSync(fd);
    // Only an unpublished temporary file from this write can be removed.
    try { fs.unlinkSync(tmp); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

export function countByStatus(
  state: QueueState,
): Record<JobStatus, number> {
  const counts = { pending: 0, running: 0, completed: 0, dead: 0, paused: 0, cancelled: 0, needs_attention: 0 };
  for (const j of Object.values(state.jobs)) counts[j.status] += 1;
  return counts;
}

export interface StatusJson {
  counts: ReturnType<typeof countByStatus>;
  running: QueueJob[];
  dead: QueueJob[];
  recentEvents: QueueState['events'];
  statePath?: string;
}

export function formatStatusJson(state: QueueState): StatusJson {
  return {
    counts: countByStatus(state),
    running: Object.values(state.jobs).filter((j) => j.status === 'running'),
    dead: Object.values(state.jobs).filter((j) => j.status === 'dead'),
    recentEvents: state.events.slice(-10),
  };
}
