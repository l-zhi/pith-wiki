import { tagDecisionKey } from '../tags.js';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readParsedSource } from './parsedSource.js';
import { HydrationJsonError, type HydrationService } from '../hydration.js';
import type { LibraryService } from '../library.js';
import type { Entry } from '../types.js';
import { ConverterRegistry } from '../converters/registry.js';
import type { ConverterCache, CacheKey } from '../converters/cache.js';
import { cacheKey, cacheKeyString, NullConverterCache } from '../converters/cache.js';
import { EmptyConversionError, type ConvertOutput, type ConvertProgress, type Converter } from '../converters/types.js';
import { defaultConverters } from '../converters/index.js';
import { writeCacheSidecar, writeImageSidecar } from '../converters/sidecar.js';
import { isImageSource, readImageBytes, readRetainedImage } from '../imageSource.js';
import { readWikiVersionSnapshot } from '../versions.js';
import { readWikiDraft } from '../edit.js';
import type { WikiVersionJob, QueueJob } from './state.js';
import { findSourceLocationCandidates, sourceFileObservation, type SourceLocationReview } from '../sourceLocations.js';
import { SourceAccessDeniedError } from '../sourceAccess.js';

/**
 * 独立 batch 的纯文本沿用原路径；持久队列通过 onParsed 保存可核验的文本副本，
 * 供收集后阅读、失败恢复和用户主动生成 Wiki 复用。
 */
const PASSTHROUGH_CONVERTERS = new Set(['markdown-passthrough', 'text-passthrough']);

let _defaultRegistrySingleton: ConverterRegistry | null = null;
/**
 * 缺省共享的转换器注册表（用于 ProcessJobCtx.converterRegistry 不显式传时）。
 * 懒构造 + 单例：避免每次 processJob 调用都重新注册一遍内置。
 */
function defaultRegistry(): ConverterRegistry {
  if (_defaultRegistrySingleton) return _defaultRegistrySingleton;
  const r = new ConverterRegistry();
  for (const c of defaultConverters()) r.register(c);
  _defaultRegistrySingleton = r;
  return r;
}

/**
 * 单文件 ingest 的核心处理：
 *   - 去重（基于 source.value 绝对路径）
 *   - 读字节 → 转换器（按扩展名 / 强指定）→ 命中 sha256 缓存就直接复用
 *   - hydrate（含 429 指数退避，单次 attempt 内）
 *   - id 冲突避让（claimUniqueId 自动加 -2 / -3 后缀）
 *   - LibraryService.put 落盘
 *
 * 同时被 `batch.runBatch`（一次性批量）和 `queue.runner`（持久化队列）复用。
 * 这里只负责"把一个文件变成 entry"——批次/队列管理（计数、去重 jobId、状态机）
 * 在调用方完成。
 */

export interface FileResult {
  /** 绝对路径。 */
  file: string;
  status: 'ok' | 'parsed' | 'skipped' | 'failed' | 'waiting' | 'blocked' | 'location_review';
  locationReview?: SourceLocationReview;
  sourceAvailability?: SourceAvailability;
  /** ok 时存在；如果发生 id 冲突，这是去重后的最终 id（可能带 -N 后缀）。 */
  id?: string;
  wikiPath?: string;
  /** 跳过 / 失败时的原因。 */
  reason?: string;
  /**
   * hydrate 实际尝试次数（含成功的那次）。429 重试后这里会大于 1。
   * 注意：这是单次 processJob 调用内的 attempt 数，与队列级 attempts 不同。
   */
  attempts: number;
  /** 走过的 converter 名字（命中缓存也会填）；纯失败时可能为空。 */
  convertedBy?: string;
  /** 该次 processJob 是否命中转换器缓存。 */
  cacheHit?: boolean;
  /**
   * 这次失败应该被永久标记吗？processJob 在 EmptyConversion / 缺缓存的转换器
   * 等"重试也无意义"的情况下设 true，调用方（runner）据此把 job 直接打 dead。
   */
  permanent?: boolean;
  /**
   * Hydration 返回非 JSON 时捎出来的 LLM 原始输出。仅在 HydrationJsonError 路径
   * 上填，让 runner 把它落到 job log——这是用户排查"为什么 minimax/xxx 返回了
   * 一坨 HTML / markdown"的唯一线索。可能很长（数千字符），调用方自行决定截断。
   */
  rawResponse?: string;
}

/** Host metadata only: checking a source must not read its body or invoke a model. */
export type SourceAvailability =
  | { state: 'ready' }
  | { state: 'waiting_download' | 'downloading' }
  | { state: 'unavailable'; reason: string };
export type CheckSourceAvailability = (file: string, signal?: AbortSignal) => Promise<SourceAvailability>;
export type SourceReadResult = { state: 'ready'; bytes: Buffer } | Exclude<SourceAvailability, { state: 'ready' }>;
export type ReadSourceBytes = (file: string, signal?: AbortSignal) => Promise<SourceReadResult>;

function deferSource(file: string, availability: Exclude<SourceAvailability, { state: 'ready' }>): FileResult {
  return { file, attempts: 0, status: availability.state === 'unavailable' ? 'blocked' : 'waiting', sourceAvailability: availability,
    reason: availability.state === 'unavailable' ? availability.reason :
      availability.state === 'downloading' ? 'iCloud 正在下载原文' : '等待 iCloud 下载原文' };
}

export interface ProcessJobCtx {
  knownSourceHashes?: readonly { wikiPath: string; hash: string }[];
  sourceLocationAcceptedRevision?: string;
  sourceLocationAcceptedHash?: string;
  sourceLocationPriorReview?: SourceLocationReview;
  checkSourceAvailability?: CheckSourceAvailability;
  /** Host-controlled, cancellable content read; no partial bytes may be returned. */
  readSourceBytes?: ReadSourceBytes;
  processing?: 'source' | 'wiki';
  parsedSource?: QueueJob['parsedSource'];
  originalSource?: QueueJob['originalSource'];
  wikiRequestedAt?: string;
  wikiVersion?: WikiVersionJob;
  collection: string;
  force: boolean;
  hydrator: HydrationService;
  library: LibraryService;
  /** 调用方持有的当前 collection entry 快照；hydrator 用于 linkCandidates。 */
  existingEntries: Entry[];
  /** 与 existingEntries 同步：源路径已存在则跳过（non-force）。 */
  existingPaths: Set<string>;
  /** id 命名空间；冲突时自动追加 -2 / -3 后缀，并把最终 id 写回。 */
  claimedIds: Set<string>;
  /**
   * 转换器注册表。可选——缺省走内置默认（markdown / text / pdf / docx / html）。
   * REPL / 库消费者一般会传一份共享的实例（方便宿主注册自定义转换器）。
   */
  converterRegistry?: ConverterRegistry;
  /**
   * 转换器结果缓存。可选，缺省走 NullConverterCache（每次都重跑转换）。
   * 库消费者在 buildContext 时根据 config.cacheConverted 决定塞 FS 还是 Null。
   */
  cache?: ConverterCache;
  /** 强指定转换器名（绕过 ConverterRegistry 的扩展名解析）。 */
  converter?: string;
  /**
   * Entry 在 collection 内的相对子路径（POSIX 形式）。watcher 派生于源目录结构；
   * 缺省 = entry 落 collection 根。该 subpath 同时决定 sidecar 位置：
   * sidecar 永远在 `<wikiRoot>/<collection>/<subpath?>/.cache/<basename>.md`。
   */
  subpath?: string;
  /** 长转换器进度回调，runner 桥到 queue events。 */
  onConvertProgress?(p: ConvertProgress): void;
  onStage?(stage: string): void;
  /** Persist source availability before asking a model; failure prevents hydration. */
  onParsed?(source: NonNullable<QueueJob['parsedSource']>): void;
  onOriginal?(source: NonNullable<QueueJob['originalSource']>): void;
  /** 用户取消（Ctrl+C / Electron 关页）。 */
  signal?: AbortSignal;
}

/**
 * 把 entry.source.value 解析成绝对路径——兼容 v0.1 时代以相对路径写入的旧条目。
 * 对相对路径用 cwd 兜底，反正比对的是 candidate 自己的绝对路径，能匹配上即可。
 */
export function resolveSourcePath(value: string | undefined): string | null {
  if (!value) return null;
  return path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
}

/** 在 claimedIds 里给 base 找一个空闲的派生 id：base、base-2、base-3、…… */
export function claimUniqueId(base: string, claimedIds: Set<string>): string {
  if (!claimedIds.has(base)) return base;
  let suffix = 2;
  while (claimedIds.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/**
 * 处理单个文件：去重 → convert（可缓存）→ hydrate（带 429 重试）→ 解决 id 冲突 → 落盘。
 *
 * 重试 + 冲突避让的关键不变量：
 *   - attempts 永远反映真实尝试次数（含 429 重试），即使最终失败
 *   - --force 重新入库时，如果 hydrator 返回的 id 与"该文件之前对应的旧 entry id"相同，
 *     仍分配新 ID，原 Wiki 及其原文 sidecar 不覆盖
 *
 * permanent 失败标识：转换器空输出（EmptyConversionError）和 UnknownConverterError
 * 不应该被退避重试——它们的根因是配置 / 内容问题，重跑结果不会变。runner 会据此
 * 直接打 dead 状态。
 */
export async function processJob(absFile: string, ctx: ProcessJobCtx): Promise<FileResult> {
  const access = {
    attempts: 0,
    check() {
      ctx.signal?.throwIfAborted();
      try {
        ctx.library.assertReadableSource({ type: 'file', value: absFile,
          cachePath: ctx.parsedSource?.cachePath, original: ctx.originalSource });
        if (ctx.wikiVersion) ctx.library.assertReadablePath(path.join(ctx.library.getWikiRoot(), ctx.wikiVersion.parent.wikiPath));
      } catch (error) {
        throw new ProcessingAccessError(error instanceof SourceAccessDeniedError ? error.message : '无法核验来源访问权限，请核对后继续；原文件已保留。');
      }
    },
  };
  try { return await processReadableJob(absFile, ctx, access); }
  catch (error) {
    ctx.signal?.throwIfAborted();
    if (!(error instanceof ProcessingAccessError || error instanceof SourceAccessDeniedError)) throw error;
    return { file: absFile, status: 'blocked', attempts: access.attempts, reason: error.message };
  }
}

class ProcessingAccessError extends Error {}

async function processReadableJob(absFile: string, ctx: ProcessJobCtx, access: { attempts: number; check(): void }): Promise<FileResult> {
  ctx.signal?.throwIfAborted();
  let version: ReturnType<typeof readWikiVersionSnapshot> | undefined;
  if (ctx.wikiVersion) {
    access.check();
    try {
      version = readWikiVersionSnapshot(ctx.library.getWikiRoot(), absFile, ctx.wikiVersion);
      if (ctx.collection !== version.metadata.collection || (ctx.subpath || '') !== (version.metadata.subpath || ''))
        throw new Error('Wiki version destination changed');
    } catch (e) {
      return { file: absFile, status: 'failed', attempts: 0, permanent: true, reason: (e as Error).message };
    }
  }
  // A changed collection or a stale per-collection snapshot is not a new source.
  const priorEntries = ctx.library.findAllBySource({ type: 'file', value: absFile });
  if (version && priorEntries.length > 1) return { file: absFile, status: 'failed', attempts: 0, permanent: true, reason: 'Wiki version ambiguous_result' };
  const priorEntry = priorEntries[0];

  // 去重：non-force 模式下，源路径已存在的文件直接跳过。
  if ((!ctx.force || version) && priorEntry) {
    return {
      file: absFile,
      status: 'skipped',
      reason: `already ingested as ${priorEntry.id}`,
      id: priorEntry.id,
      wikiPath: priorEntry.wikiPath,
      attempts: 0,
    };
  }

  access.check();

  // The content snapshot stays immutable, but later human tag decisions cannot
  // be resurrected by a queued/in-flight result. Completed output above remains
  // reusable even when its parent has since been edited.
  const reviewVersionTags = (attempts: number): FileResult | undefined => {
    if (!version) return;
    let reason: string | undefined;
    try {
      const draft = readWikiDraft(ctx.library, version.metadata.parent.wikiPath);
      const current = draft.tags;
      const key = (tags: string[]) => JSON.stringify([...new Set(tags)].sort());
      if (key(current) !== key(version.metadata.tags) || version.metadata.tagState && draft.tagReview &&
          tagDecisionKey(version.metadata.tagState) !== tagDecisionKey(draft.tagReview.state)) reason = '父文章的标签已变化，请重新打开文章并预览“生成新版本”；本任务不会自动重试。';
    } catch { reason = '父文章暂不可读取，请核对后重新预览“生成新版本”；本任务不会自动重试。'; }
    if (reason) return { file: absFile, status: 'failed', permanent: true, attempts, reason };
  };
  const initialTagReview = reviewVersionTags(0); if (initialTagReview) return initialTagReview;

  let sourceContentHash: string | undefined;
  const reviewLocation = (): FileResult | undefined => {
    if (version) return;
    // Explicit first-time Wiki generation reads the verified retained snapshot,
    // not a later external file. Keep the user's independence decision with it.
    if (ctx.wikiRequestedAt && ctx.sourceLocationAcceptedHash && ctx.parsedSource?.sourceHash === ctx.sourceLocationAcceptedHash) return;
    const current = ctx.sourceLocationAcceptedRevision ? sourceFileObservation(absFile) : undefined;
    if (ctx.sourceLocationAcceptedRevision && !current) return deferSource(absFile, { state: 'unavailable', reason: '已确认的独立原文暂不可读，请核对文件后继续。' });
    const changedDecision = current && ctx.sourceLocationPriorReview && current.revision !== ctx.sourceLocationAcceptedRevision;
    const review = changedDecision ? { wikiPaths: ctx.sourceLocationPriorReview!.wikiPaths, revision: current.revision }
      : findSourceLocationCandidates(ctx.library, absFile, ctx.knownSourceHashes, sourceContentHash);
    if (review && review.revision !== ctx.sourceLocationAcceptedRevision) return {
      file: absFile, status: 'location_review', attempts: 0, locationReview: review,
      reason: changedDecision ? '原文件在核对后发生变化，请重新确认来源；未生成新的 Wiki。'
        : '可能是已有资料移动或改名后的原文，请先核对位置；已暂停处理，未生成新的 Wiki。',
    };
  };
  const initialReview = reviewLocation(); if (initialReview) return initialReview;

  ctx.onStage?.('读取与解析原文');
  // 读字节
  let bytes: Buffer;
  let retained: string | undefined;
  let original = ctx.originalSource;
  const useRetained = !version && Boolean(ctx.wikiRequestedAt || ctx.processing === 'source' && ctx.parsedSource);
  // Retained versions and existing Wiki never depend on the remote source being online.
  if (!useRetained && !version && !original && ctx.checkSourceAvailability) {
    ctx.onStage?.('检查原文是否已下载');
    let availability: SourceAvailability;
    try { availability = await ctx.checkSourceAvailability(absFile, ctx.signal); }
    catch {
      ctx.signal?.throwIfAborted();
      availability = { state: 'unavailable', reason: '无法检查原文下载状态，请检查文件访问权限后重试。' };
    }
    access.check();
    if (availability.state !== 'ready') return deferSource(absFile, availability);
  }
  try {
    access.check();
    if (useRetained) {
      if (!ctx.parsedSource) throw new Error('没有保留的原文文本，不能生成 Wiki。');
      retained = readParsedSource(ctx.library.getWikiRoot(), ctx.parsedSource);
    }
    if (retained === undefined && !version && !original && ctx.readSourceBytes) {
      ctx.onStage?.('读取完整原文');
      const read = await ctx.readSourceBytes(absFile, ctx.signal);
      access.check();
      if (read.state !== 'ready') return deferSource(absFile, read);
      bytes = read.bytes;
    } else {
      bytes = retained !== undefined ? Buffer.from(retained) : version ? Buffer.from(version.raw) :
        original ? readRetainedImage(ctx.library.getWikiRoot(), original) : isImageSource(absFile) ? readImageBytes(absFile) : await fs.promises.readFile(absFile);
    }
    access.check();
  } catch (err) {
    access.check();
    if (err instanceof ProcessingAccessError) throw err;
    // 文件不存在（被删 / 移走 / watcher 抓到时还在但 worker 起跑时已不在）：
    // 未产生结果的 skipped 由持久 runner 标为需关注，不能冒充完成。
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        file: absFile,
        status: 'skipped',
        reason: 'source file no longer exists',
        attempts: 0,
      };
    }
    return {
      file: absFile,
      status: 'failed',
      reason: `read error: ${(err as Error).message}`,
      attempts: 0,
      permanent: useRetained || Boolean(original),
    };
  }

  if (!version && retained === undefined && ctx.knownSourceHashes?.length)
    sourceContentHash = createHash('sha256').update(bytes).digest('hex');
  const readReview = reviewLocation(); if (readReview) return readReview;

  // 解析转换器
  let converter: Converter;
  const registry = ctx.converterRegistry ?? defaultRegistry();
  try {
    converter = retained !== undefined ? { name: ctx.parsedSource!.convertedBy, version: 'retained',
      convert: async () => ({ content: retained! }) } : version ? { name: 'wiki-version-snapshot', version: '1',
      convert: async () => ({ content: version!.content }) } : registry.resolve(absFile, { force: ctx.converter });
  } catch (err) {
    return {
      file: absFile,
      status: 'failed',
      reason: `converter resolution failed: ${(err as Error).message}`,
      attempts: 0,
      permanent: true,
    };
  }

  // A forced converter must not opt an unrelated file type into image uploads.
  const variant = ctx.processing !== 'source' && !version && retained === undefined &&
    converter.wikiVariant?.extensions?.includes(path.extname(absFile).toLowerCase()) ? converter.wikiVariant : undefined;
  if (variant) converter = variant;
  // A diagram may have no literal labels. Its interpretation is never source text.
  const usable = (out: ConvertOutput) => typeof out.content === 'string' && Boolean(
    out.content.trim() || (variant && typeof out.meta?.visualNotes === 'string' && out.meta.visualNotes.trim()),
  );

  // 转换：先查缓存，miss 再调 convert()
  const cache = version || retained !== undefined ? new NullConverterCache() : ctx.cache ?? new NullConverterCache();
  const key: CacheKey = cacheKey(bytes, converter.name, converter.version);
  const convertedVersion = retained !== undefined ? ctx.parsedSource?.convertedVersion : converter.version ?? '1';
  let convOut: ConvertOutput;
  let cacheHit = false;
  try {
    if (!version && retained === undefined && isImageSource(absFile)) {
      if (!converter.validateInput) throw new Error('图片转换器必须先完整解码校验原图。');
      await converter.validateInput({ filePath: absFile, bytes }, { signal: ctx.signal });
      access.check();
      if (!original) {
        const cachePath = writeImageSidecar({ wikiRoot: ctx.library.getWikiRoot(), collection: ctx.collection,
          subpath: ctx.subpath, absFile, bytes });
        original = { cachePath, contentHash: createHash('sha256').update(bytes).digest('hex') };
        ctx.signal?.throwIfAborted();
        ctx.onOriginal?.(original);
      }
    }
    access.check();
    const stored = await cache.get(key);
    access.check();
    // Empty derived data is a cache miss, not evidence that the original is empty.
    const cached = stored && usable(stored) ? stored : null;
    if (cached) {
      convOut = { content: cached.content, meta: cached.meta };
      cacheHit = true;
    } else {
      convOut = await converter.convert(
        { filePath: absFile, bytes },
        { signal: ctx.signal, onProgress: ctx.onConvertProgress, assertCurrent: () => access.check() },
      );
    }
    // Cached text is subject to the same body and cancellation checks as a new
    // conversion. A delayed parser must not publish its result after cancellation.
    access.check();
    if (!usable(convOut)) {
      throw new EmptyConversionError(
        `${converter.name} produced empty output for ${path.basename(absFile)}`,
      );
    }
    if (!cached) {
      // 不阻塞主路径：缓存写失败不算转换失败
      await cache.put(key, { content: convOut.content, meta: convOut.meta }).catch(() => undefined);
    }
  } catch (err) {
    access.check();
    if (err instanceof ProcessingAccessError) throw err;
    const isEmpty = err instanceof EmptyConversionError;
    return {
      file: absFile,
      status: 'failed',
      reason: isEmpty
        ? (err as Error).message
        : `convert (${converter.name}) failed: ${(err as Error).message}`,
      attempts: 0,
      convertedBy: converter.name,
      permanent: isEmpty,
    };
  }

  access.check();
  // sidecar：把转换后的 markdown 落地到 entry 旁边的 .cache/ 子目录。
  //   <wikiRoot>/<collection>/<subpath?>/.cache/<basename>.md
  // 持久队列也保留 passthrough 文本，确保 Wiki 失败后原文仍可独立阅读。
  // 同内容复用已有 sidecar；转换结果变化时另存，旧引用保持有效。
  // 持久队列要求副本和解析回执都保存成功才调用 Wiki 整理模型；独立 batch 沿用原有回退。
  let cachePath: string | undefined = retained !== undefined ? ctx.parsedSource!.cachePath : undefined;
  if (!version && retained === undefined && (!PASSTHROUGH_CONVERTERS.has(converter.name) || ctx.onParsed)) {
    try {
      cachePath = writeCacheSidecar({
        wikiRoot: ctx.library.getWikiRoot(),
        collection: ctx.collection,
        subpath: ctx.subpath,
        absFile,
        content: convOut.content,
      });
    } catch (error) {
      if (ctx.onParsed) throw error;
      cachePath = undefined;
    }
  }

  access.check();
  if (!version && ctx.onParsed) {
    if (!cachePath) throw new Error('Readable source was not saved; Wiki generation was not started');
    ctx.onParsed(retained !== undefined ? ctx.parsedSource! : { cachePath, convertedBy: converter.name, convertedVersion: converter.version ?? '1', sourceHash: key.sha,
      contentHash: createHash('sha256').update(convOut.content).digest('hex'), parsedAt: new Date().toISOString() });
  }

  access.check();

  if (ctx.processing === 'source' && !version) {
    if (!ctx.onParsed || !cachePath) throw new Error('原文保存尚未登记。');
    return { file: absFile, status: 'parsed', attempts: 0, convertedBy: converter.name };
  }

  // A location may have been confirmed while the async converter was running.
  // Recheck before a model call so the newly confirmed old Wiki wins.
  if (!ctx.force && !version) {
    const confirmed = ctx.library.findBySource({ type: 'file', value: absFile });
    if (confirmed) return { file: absFile, status: 'skipped', id: confirmed.id, wikiPath: confirmed.wikiPath, attempts: 0,
      reason: `already ingested as ${confirmed.id}` };
  }
  const finalReview = reviewLocation(); if (finalReview) return finalReview;
  ctx.onStage?.('整理 Wiki');
  // hydrate（带 429 退避）。把重试逻辑内联是为了让 attempts 在失败路径也能正确传出。
  const filename = version?.metadata.title ?? path.basename(absFile);
  const maxRetries = 3;
  let attempts = 0;
  let entry: Entry | null = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    access.check();
    const tagReview = reviewVersionTags(attempts); if (tagReview) return tagReview;
    attempts = attempt;
    access.attempts = attempts;
    try {
      entry = await ctx.hydrator.hydrate({
        signal: ctx.signal,
        rawContent: convOut.content,
        ...(variant && convOut.meta?.visualNotes ? { visualNotes: convOut.meta.visualNotes } : {}),
        collectionId: ctx.collection,
        source: {
          type: 'file',
          value: absFile,
          convertedBy: converter.name,
          ...(convertedVersion ? { convertedVersion } : {}),
          ...(cachePath ? { cachePath } : {}),
          ...(original ? { original } : {}),
        },
        linkCandidates: ctx.existingEntries,
        filenameHint: filename,
      });
      break;
    } catch (err) {
      access.check();
      if (err instanceof SourceAccessDeniedError) throw err;
      const status = (err as { status?: number })?.status;
      if (status === 429 && attempt <= maxRetries) {
        // 1s, 2s, 4s ...
        await delay(2 ** (attempt - 1) * 1000, undefined, { signal: ctx.signal });
        continue;
      }
      const reason = status
        ? `hydration failed (status ${status}): ${(err as Error).message}`
        : `hydration failed: ${(err as Error).message}`;
      // JSON 解析失败把 LLM 原始输出捎给 runner —— 它是唯一能排查"provider 不
      // 认 json_object / 模型偷偷包 markdown fence"这类问题的物证。
      const rawResponse = err instanceof HydrationJsonError ? err.rawResponse : undefined;
      return {
        file: absFile,
        status: 'failed',
        reason,
        attempts,
        convertedBy: converter.name,
        cacheHit,
        ...(rawResponse !== undefined ? { rawResponse } : {}),
      };
    }
  }
  if (!entry) {
    // 类型守卫：循环要么 break（entry 被赋值）要么 return，永远走不到这里。
    throw new Error('processJob: unreachable hydrate fallthrough');
  }

  access.check();
  // A user can confirm a location while hydration is in flight. The already
  // incurred request cannot be undone, but its result must not create a duplicate.
  if (!ctx.force && !version) {
    const confirmed = ctx.library.findBySource({ type: 'file', value: absFile });
    if (confirmed) return { file: absFile, status: 'skipped', id: confirmed.id, wikiPath: confirmed.wikiPath, attempts,
      reason: `already ingested as ${confirmed.id}; model result not saved` };
  }
  // subpath 由调用方（watcher / batch）决定。hydrator 不感知文件系统布局，所以
  // 在 hydrate 返回后把 subpath 钉到 entry 上；老路径（ctx.subpath 缺省）entry
  // 落 collection 根，保持向后兼容。
  if (ctx.subpath !== undefined) {
    entry = { ...entry, subpath: ctx.subpath };
  }
  if (version) {
    entry = { ...entry, id: `version-${version.metadata.requestId}`, collection: ctx.collection, subpath: ctx.subpath,
      tags: [...version.metadata.tags], pithTags: version.metadata.tagState, versionOf: version.metadata.parent,
      source: { type: 'file', value: absFile, convertedBy: 'wiki-version-snapshot' } };
  }

  // Explicit reprocessing creates another version; never overwrite a prior Wiki.
  const finalId = claimUniqueId(entry.id, ctx.claimedIds);
  if (finalId !== entry.id) {
    entry = { ...entry, id: finalId };
  }
  ctx.claimedIds.add(finalId);

  try {
    ctx.onStage?.('保存 Wiki');
    access.check();
    if (ctx.wikiVersion) readWikiVersionSnapshot(ctx.library.getWikiRoot(), absFile, ctx.wikiVersion);
    const tagReview = reviewVersionTags(attempts); if (tagReview) return tagReview;
    if (retained !== undefined && ctx.parsedSource) readParsedSource(ctx.library.getWikiRoot(), ctx.parsedSource);
    entry = ctx.library.putNew(entry);
    ctx.claimedIds.add(entry.id);
  } catch (err) {
    access.check();
    if (err instanceof SourceAccessDeniedError || err instanceof ProcessingAccessError) throw err;
    return {
      file: absFile,
      status: 'failed',
      reason: `library.put failed: ${(err as Error).message}`,
      attempts,
      convertedBy: converter.name,
      cacheHit,
    };
  }

  return {
    file: absFile,
    status: 'ok',
    id: entry.id,
    wikiPath: entry.wikiPath,
    attempts,
    convertedBy: converter.name,
    cacheHit,
  };
}

export function formatResultLine(n: number, total: number, r: FileResult): string {
  const file = r.file;
  const counter = `[${n}/${total}]`;
  const retryNote =
    r.attempts > 1 ? `, ${r.attempts - 1} retr${r.attempts > 2 ? 'ies' : 'y'}` : '';
  const cacheNote = r.cacheHit ? ' (cache hit)' : '';
  switch (r.status) {
    case 'waiting':
    case 'blocked':
    case 'location_review':
      return `${counter} ${file} … ${r.reason}`;
    case 'parsed':
      return `${counter} ${file} ✓ source text saved (Wiki not requested)`;
    case 'ok':
      return `${counter} ${file} ✓ ingested as ${r.id}${cacheNote}${retryNote}`;
    case 'skipped':
      return `${counter} ${file} ⊘ skipped (${r.reason ?? 'duplicate'})`;
    case 'failed': {
      const permTag = r.permanent ? ' [permanent]' : '';
      return `${counter} ${file} ✗ failed: ${r.reason ?? 'unknown'}${permTag}${retryNote}`;
    }
  }
}

/** 用记忆 cacheKey 字符串便于日志/调试。 */
export function describeCacheKey(bytes: Buffer, converterName: string, version?: string): string {
  return cacheKeyString(cacheKey(bytes, converterName, version));
}
