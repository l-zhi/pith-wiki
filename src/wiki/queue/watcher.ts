import path from 'node:path';
import fs from 'node:fs';
import chokidar, { type FSWatcher } from 'chokidar';
import fastGlob from 'fast-glob';
import micromatch from 'micromatch';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveSafePath, SafetyError, type SafetyOptions } from '../../tools/safety.js';
import { deriveJobId, pushEvent, type QueueJob, type QueueState } from './state.js';
import { QueueStore } from './store.js';

/**
 * 目录监听 watcher。
 *
 * 设计要点：
 *   - 引擎用 chokidar：跨平台递归 + awaitWriteFinish 自动合并编辑器多次保存事件
 *   - 自身**不取队列锁**：只 enqueue（mutate state.json），不跑 hydrate。worker 仍由
 *     `queue run` / REPL 自动起的那个负责，watcher 与 worker 解耦
 *   - **拒绝监听 wikiRoot 子树**：否则 library.put 写完会触发 watcher → 死循环
 *   - 沙箱校验复用 resolveSafePath('read', ...)，watch 路径必须落在
 *     workspaceRoot ∪ wikiRoot ∪ additionalReadPaths（即 LLM 可读范围之内）
 *   - collection 解析支持两种模式：固定 `collection` 或 `collectionFromSubdir`
 *     （一级子目录名 → collection）。中文/英文目录名直用，subdirAlias 是可选改名工具
 *   - 内存级 1s cooldown 兜底防抖；chokidar 的 awaitWriteFinish 已经吃掉绝大部分多次事件
 */

export interface WatchTargetConfig {
  path: string;
  collection?: string;
  collectionFromSubdir?: boolean;
  fallbackCollection?: string;
  subdirAlias?: Record<string, string>;
  initialScan?: boolean;
  processing?: 'source' | 'wiki';
  enabled?: boolean;
  recursive?: boolean;
  extensions?: string[];
  ignore?: string[];
}

export interface ResolvedWatchTarget {
  /** 绝对路径（已 ~/ 展开 + path.resolve）。 */
  path: string;
  /** 经 realpathSync 后的真实路径，用于 isWithin 判断。 */
  realPath: string;
  collection?: string;
  collectionFromSubdir: boolean;
  fallbackCollection?: string;
  subdirAlias: Record<string, string>;
  initialScan: boolean;
  processing?: 'source' | 'wiki';
  recursive?: boolean;
  extensions?: string[];
  ignore: string[];
}

/** Closing failed: unlike an operational startup error, resource release is unconfirmed. */
export class WatcherCloseError extends AggregateError {
  constructor(errors: unknown[]) { super(errors, 'Failed to close file watchers'); this.name = 'WatcherCloseError'; }
}

export interface RunWatcherOptions {
  /** Native events can be lost; reconcile newly appearing paths without polling file bodies. */
  reconcileIntervalMs?: number;
  resolvePlaceholder?: ResolveWatchPlaceholder;
  store: QueueStore;
  targets: WatchTargetConfig[];
  /** 用于 wikiRoot 自写循环防御 + 沙箱校验。 */
  safety: SafetyOptions;
  signal: AbortSignal;
  /** Called after every target is ready; startup failures reject runWatcher instead. */
  onReady?: () => void;
  /** 控制台事件回调；REPL 内传 noop，CLI watch 命令打 stderr。 */
  log?: (line: string) => void;
  /** 1s 防抖窗口（重复事件去重）。测试可调短。 */
  cooldownMs?: number;
  /**
   * 监听的文件扩展名列表（小写、含点，如 '.md' / '.pdf'）。
   * 默认 `['.md']` 兼容旧行为；调用方一般传 `converterRegistry.extensions()`。
   */
  extensions?: string[];
}

/**
 * 默认 ignored 集（path 段或文件名匹配任意一条即跳过）。
 *
 * - 任意层级的 dotfile/dotdir：覆盖 `.obsidian/`, `.git/`, `.DS_Store`, `.icloud` 等
 * - 任意层级的 wiki/ outputs/ node_modules/：避免和 wikiRoot/transcripts 输出循环
 * - chokidar `ignored` 接收 (path, stats?) → boolean 函数；这套正则一起喂给它
 */
const DEFAULT_IGNORED_PATTERNS: RegExp[] = [
  /(?:^|[\\/])\.[^\\/]+/,
  /(?:^|[\\/])(?:node_modules|wiki|outputs)(?:[\\/]|$)/,
  /\.icloud$/,
];

export function isDefaultIgnored(p: string): boolean {
  return DEFAULT_IGNORED_PATTERNS.some((re) => re.test(p));
}

/** Filename is a discovery hint only. The host must verify cloud metadata. */
export function placeholderSourcePath(file: string): string | null {
  const name = path.basename(file);
  if (!name.startsWith('.') || !name.endsWith('.icloud')) return null;
  const original = name.slice(1, -7);
  if (!original || original.startsWith('.') || /[\\/\0]/.test(original) || isDefaultIgnored(path.dirname(file))) return null;
  const source = path.join(path.dirname(file), original);
  return isDefaultIgnored(source) ? null : source;
}
export type ResolveWatchPlaceholder = (file: string, signal?: AbortSignal) => Promise<string | null>;

function ignoredByUser(target: ResolvedWatchTarget, file: string): boolean {
  if (!target.ignore.length) return false;
  const patterns = fastGlob.generateTasks(['**/*'], { ignore: target.ignore }).flatMap(task => task.negative);
  const parts = path.relative(target.path, file).split(path.sep);
  const names: string[] = [];
  for (let end = 1; end <= parts.length; end++) {
    const relative = parts.slice(0, end).join('/');
    const absolute = path.resolve(target.path, ...parts.slice(0, end)).split(path.sep).join('/');
    names.push(relative, absolute);
    if (end < parts.length) names.push(relative + '/', absolute + '/');
  }
  return names.some(name => micromatch.isMatch(name, patterns, { dot: true, nonegate: true }));
}

/** Same path/scope rules for live events and inventory; never opens source bytes. */
async function resolveWatchFile(target: ResolvedWatchTarget, file: string, signal?: AbortSignal,
  resolvePlaceholder?: ResolveWatchPlaceholder): Promise<string | null> {
  signal?.throwIfAborted();
  const abs = path.resolve(file); const relative = path.relative(target.path, abs);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      target.recursive === false && relative.includes(path.sep)) return null;
  const candidate = resolvePlaceholder ? placeholderSourcePath(abs) : null;
  if (isDefaultIgnored(abs) && !candidate || ignoredByUser(target, abs) || candidate && ignoredByUser(target, candidate)) return null;
  if (fs.realpathSync(target.path) !== target.realPath) throw new Error('文件夹位置已变化，请重新选择。');
  try {
    if (!fs.lstatSync(abs).isFile()) return null;
    // No symlink traversal below the explicitly chosen root, even after a move.
    if (fs.realpathSync(path.dirname(abs)) !== path.resolve(target.realPath, path.dirname(relative))) return null;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!candidate) return abs;
  const source = await resolvePlaceholder!(abs, signal);
  signal?.throwIfAborted();
  if (source === null) return null;
  if (source !== candidate) throw new Error('云文件元数据指向了不同路径，未加入任务。');
  if (fs.realpathSync(target.path) !== target.realPath) throw new Error('文件夹位置已变化，请重新选择。');
  return source;
}

/** 子目录名是否文件系统安全：拒绝 path 分隔符、null、`.`/`..`、隐藏、首尾空白。 */
export function isFilesystemSafeName(name: string): boolean {
  if (!name) return false;
  if (name === '.' || name === '..') return false;
  if (name.startsWith('.')) return false;
  if (/[\\/\0]/.test(name)) return false;
  if (name.trim() !== name) return false;
  return true;
}

/**
 * 给定文件绝对路径，决定它该入哪个 collection。返回 null 表示跳过（无 fallback 兜底）。
 *
 * 决策树：
 *   1. 固定 collection 模式 → 直接返回
 *   2. 文件直接在 watch root 下（无子目录）→ fallbackCollection 或 null
 *   3. 一级子目录名命中 alias → 用 alias
 *   4. 一级子目录名文件系统安全 → 直用（中文/英文/混合都行）
 *   5. 兜底 → fallbackCollection 或 null
 */
export function resolveCollectionForFile(
  absFile: string,
  target: ResolvedWatchTarget,
): string | null {
  if (target.collection) return target.collection;

  const rel = path.relative(target.path, absFile);
  if (!rel || rel.startsWith('..')) {
    // absFile 不在 target.path 下；不应该发生（chokidar 不会触发），保守返回 null
    return null;
  }
  const segs = rel.split(path.sep);
  if (segs.length <= 1) {
    // 文件直接挂在 watch root：没有子目录可作为 collection
    return target.fallbackCollection ?? null;
  }
  return collectionForSubdir(segs[0], target);
}

function collectionForSubdir(firstSeg: string, target: ResolvedWatchTarget): string | null {
  if (Object.hasOwn(target.subdirAlias, firstSeg)) return target.subdirAlias[firstSeg];
  if (isFilesystemSafeName(firstSeg)) return firstSeg;
  return target.fallbackCollection ?? null;
}

/** Shallow directory metadata for the collection sidebar. Never opens source files. */
export function watchSubdirectoryFolders(targets: ResolvedWatchTarget[]): Map<string, string[]> {
  const folders = new Map<string, string[]>();
  for (const target of targets) {
    if (target.collection || !target.collectionFromSubdir || target.recursive === false) continue;
    try {
      if (fs.realpathSync(target.path) !== target.realPath) continue;
      for (const child of fs.readdirSync(target.path, { withFileTypes: true })) {
        const dir = path.join(target.path, child.name);
        if (!child.isDirectory() || isDefaultIgnored(dir) || ignoredByUser(target, dir)) continue;
        const id = collectionForSubdir(child.name, target);
        if (!id) continue;
        const paths = folders.get(id) ?? [];
        if (!paths.includes(dir)) paths.push(dir);
        folders.set(id, paths);
      }
    } catch (error) {
      // A disconnected or inaccessible root has no browsable child folders.
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return folders;
}

/**
 * 给定 (target, absFile) 返回 entry 在 collection 内的 subpath（POSIX 形式）。
 *
 * 计算方式：先确定文件物理路径相对 watch root 的中间目录段，去掉第一段（已经被
 * resolveCollectionForFile 消费成 collection）和最后一段（文件名），剩下的拼起来就是
 * subpath。
 *
 *   <watch>/人生大事/希区柯克/2024/note.pdf
 *           └─collection─┘ └────subpath────┘ filename
 *                        ↓
 *                  subpath = '希区柯克/2024'
 *
 * 边界：
 *   - 固定 collection 模式：subpath = 文件 dirname 相对 target.path（不吃任何段）。
 *     例：watch=/inbox + collection=tech + file=/inbox/sub/a.md → subpath='sub'
 *   - subdir 模式下文件直挂 watch root（走 fallbackCollection）→ 没有可派生的 subpath
 *   - 文件直接在 collection 根下：subpath = undefined（不是 ''，让落盘走旧 flat 路径）
 *   - 越界 / 含 dotdir 段 → 返回 undefined（保守落到 collection 根，避免污染 .cache 等）
 */
export function deriveSubpath(target: ResolvedWatchTarget, absFile: string): string | undefined {
  const rel = path.relative(target.path, absFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  const segs = rel.split(path.sep);
  if (segs.length < 1) return undefined;
  // 去掉最后一段（文件名）
  const dirSegs = segs.slice(0, -1);
  // subdir 模式：去掉第一段（已是 collection）
  const middleSegs = target.collectionFromSubdir ? dirSegs.slice(1) : dirSegs;
  if (middleSegs.length === 0) return undefined;
  // dotdir 防御：任一段以 `.` 开头则视为非法 subpath（与 LibraryService scan 同步）
  for (const s of middleSegs) {
    if (!s || s.startsWith('.')) return undefined;
  }
  return middleSegs.join('/');
}

/**
 * 沙箱化 + 自写循环防御后，把 WatchTargetConfig 解析成 ResolvedWatchTarget。
 * 失败抛 Error，调用方负责打印（启动期 fail-fast）。
 */
export function resolveWatchTarget(
  cfg: WatchTargetConfig,
  safety: SafetyOptions,
): ResolvedWatchTarget {
  const abs = path.resolve(cfg.path);
  if (!fs.existsSync(abs)) {
    throw new Error(`watch path does not exist: ${abs}`);
  }

  // 沙箱：必须在可读范围内
  let safe: string;
  try {
    safe = resolveSafePath(abs, 'read', safety);
  } catch (err) {
    if (err instanceof SafetyError) {
      throw new Error(
        `watch path outside read sandbox: ${abs} — add it to additionalReadPaths (PITH_WIKI_READ_PATHS)`,
      );
    }
    throw err;
  }

  // 自写循环防御：拒绝监听 wikiRoot 或其子目录
  // 用 realpath 比较，防止 symlink 绕过（macOS /var → /private/var 之类）
  let realWiki = safety.wikiRoot;
  try {
    realWiki = fs.realpathSync(safety.wikiRoot);
  } catch {
    // wikiRoot 还不存在也无所谓，下面 isWithin 用绝对路径就行
  }
  if (isWithin(realWiki, safe) || isWithin(safe, realWiki)) {
    throw new Error(
      `watch path overlaps wikiRoot (${realWiki}): refusing to watch — would cause self-write loop`,
    );
  }
  if (!fs.statSync(safe).isDirectory()) throw new Error('监听位置不是文件夹。');
  for (const name of [cfg.collection, cfg.fallbackCollection, ...Object.values(cfg.subdirAlias ?? {})])
    if (name !== undefined && !isFilesystemSafeName(name)) throw new Error('集合名称无效。');

  if (!cfg.collection && !cfg.collectionFromSubdir) {
    throw new Error(
      `watch target ${abs} must set either "collection" or "collectionFromSubdir: true"`,
    );
  }

  return {
    path: abs,
    realPath: safe,
    collection: cfg.collection,
    collectionFromSubdir: !!cfg.collectionFromSubdir,
    fallbackCollection: cfg.fallbackCollection,
    subdirAlias: cfg.subdirAlias ?? {},
    initialScan: !!cfg.initialScan,
    processing: cfg.processing ?? 'wiki',
    recursive: cfg.recursive !== false,
    extensions: cfg.extensions,
    ignore: cfg.ignore ?? [],
  };
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Physical source identity for watching; changing a collection never resets existing work. */
export function watchSourceKey(file: string): string {
  try { return fs.realpathSync(file); } catch {
    // A promised file has no inode yet; normalize its existing parent so aliases
    // keep the same identity after download and when the collection changes.
    try { return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); }
    catch { return path.resolve(file); }
  }
}

export function watchExtensions(target: Pick<WatchTargetConfig, 'extensions'>, available: string[]): string[] {
  const normalized = [...new Set(available.map(ext => (ext.startsWith('.') ? ext : `.${ext}`).toLowerCase()))];
  if (target.extensions === undefined) return normalized;
  if (!target.extensions.length || target.extensions.some(ext => !normalized.includes(ext.toLowerCase())))
    throw new Error('请选择当前转换器支持的文件类型。');
  return [...new Set(target.extensions.map(ext => ext.toLowerCase()))];
}

/** Shared discovery for preview and initial admission. Does not open file contents. */
export async function* scanWatchFiles(target: ResolvedWatchTarget, signal?: AbortSignal,
  resolvePlaceholder?: ResolveWatchPlaceholder, knownPaths?: ReadonlySet<string>): AsyncGenerator<string> {
  signal?.throwIfAborted();
  if (fs.realpathSync(target.path) !== target.realPath) throw new Error('文件夹位置已变化，请重新选择。');
  const stream = fastGlob.stream('**/*', { cwd: target.path, absolute: true, onlyFiles: true,
    dot: Boolean(resolvePlaceholder), followSymbolicLinks: false, deep: target.recursive === false ? 1 : Infinity,
    ignore: [...target.ignore, '**/.*/**', '**/node_modules/**', '**/wiki/**', '**/outputs/**'], suppressErrors: false });
  if (!(stream instanceof Readable)) throw new Error('目录扫描器不支持取消。');
  const abort = () => stream.destroy(signal!.reason instanceof Error ? signal!.reason : new Error('扫描已取消。'));
  signal?.addEventListener('abort', abort, { once: true });
  const seen = new Set<string>();
  try {
    for await (const entry of stream) {
      signal?.throwIfAborted();
      const logical = placeholderSourcePath(String(entry)) ?? String(entry);
      if (knownPaths?.has(watchSourceKey(logical))) continue;
      const file = await resolveWatchFile(target, String(entry), signal, resolvePlaceholder);
      if (file) {
        const key = watchSourceKey(file);
        if (!seen.has(key)) { seen.add(key); yield file; }
      }
    }
    signal?.throwIfAborted();
    if (fs.realpathSync(target.path) !== target.realPath) throw new Error('文件夹位置已变化，请重新选择。');
  } finally { signal?.removeEventListener('abort', abort); stream.destroy(); }
}

/**
 * 把单个文件入队（add 或 change）。已存在的 job：
 *   - change：仅登记 sourceChangedAt，保留结果/状态，等待用户主动生成新版
 *   - add（force=false）：completed 不动；dead 不动（避免无限自愈）；其他状态保持
 *
 * 返回新增/重置/跳过的标记，便于上层日志统计。
 */
export type EnqueueResult = 'added' | 'reset' | 'skipped';

export function enqueueFromWatch(
  store: QueueStore,
  absFile: string,
  collection: string,
  kind: 'add' | 'change',
  subpath?: string,
  processing?: 'source' | 'wiki',
): EnqueueResult {
  const force = false;
  const id = deriveJobId(absFile, collection);
  let outcome: EnqueueResult = 'skipped';
  store.mutate((s: QueueState) => {
    const key = watchSourceKey(absFile);
    const existing = s.jobs[id] ?? Object.values(s.jobs).find(job => job.file && watchSourceKey(job.file) === key);
    if (!existing) {
      const job: QueueJob = {
        id,
        file: absFile,
        ...(processing ? { processing } : {}),
        collection,
        force,
        status: 'pending',
        attempts: 0,
        enqueuedAt: new Date().toISOString(),
        ...(subpath ? { subpath } : {}),
      };
      s.jobs[id] = job;
      pushEvent(s, {
        ts: job.enqueuedAt,
        jobId: id,
        kind: 'enqueued',
        msg: `watcher:${kind}`,
      });
      outcome = 'added';
      return;
    }
    if (kind === 'change') {
      // Preserve the result and execution state. Observing a change is not consent
      // to rewrite an existing Wiki or to repeat a failed/uncertain operation.
      existing.sourceChangedAt = new Date().toISOString();
      pushEvent(s, {
        ts: existing.sourceChangedAt,
        jobId: existing.id,
        kind: 'progress',
        msg: 'source changed; existing Wiki retained; create a new version explicitly',
      });
    }
    // add 命中已有 job：不动（completed 跳过 = 幂等；dead 等用户手动 retry）
    outcome = 'skipped';
  });
  return outcome;
}

/**
 * 把 target 路径下已有的 .md 全量批量入队。一次 store.mutate 完成 N 次写入，
 * 避免 N 个原子 rename。已存在的 job 走 add 语义（不 reset force）。
 *
 * 返回 added 的条目数。
 */
export async function initialScanEnqueue(
  store: QueueStore,
  target: ResolvedWatchTarget,
  extensions: string[] = ['.md'],
  signal?: AbortSignal,
  resolvePlaceholder?: ResolveWatchPlaceholder,
): Promise<number> {
  if (signal?.aborted) return 0;
  const exts = watchExtensions(target, extensions);
  const files: string[] = [];
  try {
    for await (const file of scanWatchFiles(target, signal, resolvePlaceholder)) {
      if (exts.includes(path.extname(file).toLowerCase())) files.push(file);
    }
  } catch (error) { if (signal?.aborted) return 0; throw error; }
  if (signal?.aborted) return 0;
  let added = 0;
  store.mutate((s: QueueState) => {
    const known = new Set(Object.values(s.jobs).flatMap(job => job.file ? [watchSourceKey(job.file)] : []));
    for (const abs of files) {
      // Only logical original paths reach admission; hidden placeholders never do.
      if (isDefaultIgnored(abs)) continue;
      const collection = resolveCollectionForFile(abs, target);
      if (!collection) continue;
      const id = deriveJobId(abs, collection);
      const key = watchSourceKey(abs);
      if (s.jobs[id] || known.has(key)) continue;
      known.add(key);
      const ts = new Date().toISOString();
      const sub = deriveSubpath(target, abs);
      s.jobs[id] = {
        id,
        file: abs,
        ...(target.processing ? { processing: target.processing } : {}),
        collection,
        force: false,
        status: 'pending',
        attempts: 0,
        enqueuedAt: ts,
        ...(sub ? { subpath: sub } : {}),
      };
      pushEvent(s, { ts, jobId: id, kind: 'enqueued', msg: 'watcher:initial-scan' });
      added += 1;
    }
  });
  return added;
}

interface RunningWatcher {
  watcher: FSWatcher;
  target: ResolvedWatchTarget;
}

/**
 * 起所有 watcher 并阻塞直到 signal.aborted。Promise resolve 时所有 chokidar 实例都已 close。
 *
 * 启动顺序：
 *   1. 解析所有 target（沙箱、wikiRoot 重叠校验）→ 任一失败立即抛
 *   2. 对每个 target，导入已有文件或只记录已有路径（不导入）
 *   3. 起 chokidar，subscribe 'add' / 'change'
 *   4. 全部 ready 后补查一次，此后每 30s 补查新路径；等待写入稳定再入队
 *   5. 等 signal.aborted → 取消并 drain 补查 / 入队，关所有 watcher → 退出
 */
export async function runWatcher(opts: RunWatcherOptions): Promise<void> {
  const {
    store,
    targets,
    safety,
    signal,
    log = () => {},
    cooldownMs = 1000,
    extensions = ['.md'],
  } = opts;
  if (signal.aborted) return;
  if (targets.length === 0) { opts.onReady?.(); return; }
  // 规范化：小写 + 含点
  const exts = extensions.map((e) => (e.startsWith('.') ? e : `.${e}`).toLowerCase());

  const resolved: ResolvedWatchTarget[] = [];
  for (const t of targets) {
    if (t.enabled === false) continue;
    const target = resolveWatchTarget(t, safety);
    watchExtensions(target, exts);
    resolved.push(target);
  }

  const running: RunningWatcher[] = [];
  const dispatchAbort = new AbortController();
  const dispatchSignal = AbortSignal.any([signal, dispatchAbort.signal]);
  let closing = false;
  let dispatches = Promise.resolve();
  let dispatchError: unknown;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let reconciliation = Promise.resolve();
  const reconcilers: Array<() => Promise<void>> = [];
  let wakeOnError: (() => void) | undefined;
  const fail = (error: unknown) => {
    if (signal.aborted || closing) return;
    dispatchError = error instanceof Error ? error : new Error(String(error));
    closing = true;
    dispatchAbort.abort();
    wakeOnError?.();
  };
  // 文件级 cooldown：chokidar awaitWriteFinish 已经吃掉绝大多数重复事件，这层
  // 兜底防御编辑器异常或多 watcher 监听同一目录的情况。
  const lastSeen = new Map<string, number>();
  function recentlySeen(abs: string): boolean {
    const prev = lastSeen.get(abs) ?? 0;
    const now = Date.now();
    if (now - prev < cooldownMs) return true;
    lastSeen.set(abs, now);
    return false;
  }

  try {
    for (const target of resolved) {
      const targetExts = watchExtensions(target, exts);
      const knownPaths = new Set<string>();
      if (signal.aborted || closing) break;
      if (target.initialScan) {
        const n = await initialScanEnqueue(store, target, exts, dispatchSignal, opts.resolvePlaceholder);
        log(`[watch] initial-scan ${target.path} → enqueued ${n} new file(s)`);
        for (const job of Object.values(store.load().jobs)) if (job.file) knownPaths.add(watchSourceKey(job.file));
      } else {
        // Snapshot exclusions before subscribing. Enumerate names/metadata only:
        // existing files remain excluded when the user chose "new files only".
        try {
          for await (const file of scanWatchFiles(target, dispatchSignal, opts.resolvePlaceholder))
            knownPaths.add(watchSourceKey(file));
        } catch (error) { if (!dispatchSignal.aborted) throw error; }
      }

      if (signal.aborted || closing) break;

      // Chokidar prunes internal directories. Custom globs are checked on the
      // actual file by the same glob engine as preview/initial scan.
      const watcher = chokidar.watch(target.path, {
        ignored: file => isDefaultIgnored(file) && !(opts.resolvePlaceholder && placeholderSourcePath(file)),
        ignoreInitial: true, // initialScan 是我们自己做的，chokidar 不要再发 add
        followSymlinks: false,
        depth: target.recursive === false ? 0 : undefined,
        awaitWriteFinish: {
          stabilityThreshold: 500,
          pollInterval: 100,
        },
        // 启用 polling 由调用方在测试里通过 chokidar 自己的 env 覆盖；生产默认用 native
      });

      running.push({ watcher, target });
      async function dispatch(kind: 'add' | 'change', file: string): Promise<void> {
        if (closing || signal.aborted) return;
        const candidate = opts.resolvePlaceholder && placeholderSourcePath(file);
        const key = watchSourceKey(candidate || file);
        if (kind === 'add' && knownPaths.has(key)) return;
        const ext = path.extname(candidate || file).toLowerCase();
        if (!targetExts.includes(ext)) return;
        const abs = await resolveWatchFile(target, file, dispatchSignal, opts.resolvePlaceholder);
        if (!abs || closing || signal.aborted) return;
        // 兜底：再次确认不在 wikiRoot 之内（即使配置正确，也防止 symlink/realpath 漂移）
        const realWiki = (() => {
          try {
            return fs.realpathSync(safety.wikiRoot);
          } catch {
            return safety.wikiRoot;
          }
        })();
        if (isWithin(realWiki, abs)) return;
        if (recentlySeen(abs)) return;

        const collection = resolveCollectionForFile(abs, target);
        if (!collection) {
          log(`[watch] skip ${abs} (no collection — direct child of root with no fallback?)`);
          return;
        }
        // Changes to a placeholder describe cloud metadata, not new source bytes.
        const result = enqueueFromWatch(store, abs, collection, candidate ? 'add' : kind, deriveSubpath(target, abs), target.processing);
        knownPaths.add(key);
        if (result !== 'skipped') {
          log(`[watch] ${kind} ${abs} → ${collection} (${result})`);
        }
      }

      const schedule = (kind: 'add' | 'change', file: string) => {
        if (closing || signal.aborted || dispatchError) return;
        dispatches = dispatches.then(() => dispatch(kind, file)).catch(fail);
      };
      const revision = (file: string) => {
        try {
          const stat = fs.lstatSync(file, { bigint: true });
          return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'unavailable';
          throw error;
        }
      };
      reconcilers.push(async () => {
        const candidates = new Map<string, string>();
        for await (const file of scanWatchFiles(target, dispatchSignal, opts.resolvePlaceholder, knownPaths)) {
          if (!targetExts.includes(path.extname(file).toLowerCase())) continue;
          const physical = opts.resolvePlaceholder && !fs.existsSync(file)
            ? path.join(path.dirname(file), `.${path.basename(file)}.icloud`) : file;
          candidates.set(physical, revision(physical));
        }
        if (!candidates.size) return;
        // Match awaitWriteFinish's stability window. Never send a still-changing
        // file to the worker merely because its native event was missed.
        await delay(500, undefined, { signal: dispatchSignal });
        for (const [file, before] of candidates) {
          if (closing || dispatchSignal.aborted) return;
          if (revision(file) === before) schedule('add', file);
        }
        await dispatches;
      });
      watcher.on('add', file => schedule('add', file));
      watcher.on('change', file => schedule('change', file));
      watcher.on('error', (err) => {
        fail(err);
        log(`[watch] error on ${target.path}: ${(err as Error).message}`);
      });

      // A watcher can fail or be cancelled before emitting ready.
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          watcher.off('ready', ready);
          watcher.off('error', failed);
          signal.removeEventListener('abort', aborted);
          wakeOnError = undefined;
        };
        const ready = () => { cleanup(); resolve(); };
        const failed = (error: unknown) => { cleanup(); reject(error); };
        const aborted = () => { cleanup(); resolve(); };
        wakeOnError = () => failed(dispatchError);
        watcher.once('ready', ready);
        watcher.once('error', failed);
        signal.addEventListener('abort', aborted, { once: true });
        if (signal.aborted) aborted();
        else if (dispatchError) failed(dispatchError);
      });
      if (!signal.aborted) log(`[watch] ready ${target.path}`);
    }

    if (dispatchError) throw dispatchError;
    const reconcile = () => {
      if (closing || signal.aborted) return;
      reconciliation = (async () => { for (const check of reconcilers) {
        if (closing || signal.aborted) return;
        await check();
      } })().catch(error => { if (!dispatchSignal.aborted) fail(error); }).finally(() => {
        if (!closing && !signal.aborted) reconcileTimer = setTimeout(reconcile, Math.max(1000, opts.reconcileIntervalMs ?? 30_000));
      });
    };
    if (reconcilers.length && !signal.aborted) reconcileTimer = setTimeout(reconcile, 0);
    if (!signal.aborted) opts.onReady?.();
    await new Promise<void>((resolve) => {
      if (signal.aborted || dispatchError) return resolve();
      const finish = () => {
        signal.removeEventListener('abort', finish);
        wakeOnError = undefined;
        resolve();
      };
      wakeOnError = finish;
      signal.addEventListener('abort', finish, { once: true });
    });
    if (dispatchError) throw dispatchError;
  } finally {
    closing = true;
    dispatchAbort.abort();
    clearTimeout(reconcileTimer);
    // allSettled waits for every close even when one fails. Dispatch is already
    // disabled, so a failed close cannot perform late state writes.
    const results = await Promise.allSettled(running.map(({ watcher }) => Promise.resolve().then(() => watcher.close())));
    await reconciliation;
    await dispatches;
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new WatcherCloseError(failures);
  }

}

/**
 * 把扩展名列表（'.md', '.pdf'...）拼成 fast-glob 用的"选 N 选 1"模式。
 *  - 0 个 → 没意义，退化为 `**\/*.md` 兜底（不应该出现）
 *  - 1 个 → `**\/*.md`
 *  - N 个 → `**\/*.{md,pdf,docx}`
 */
export function extensionsToGlob(exts: string[]): string {
  const cleaned = Array.from(
    new Set(exts.map((e) => (e.startsWith('.') ? e.slice(1) : e).toLowerCase()).filter(Boolean)),
  );
  if (cleaned.length === 0) return '**/*.md';
  if (cleaned.length === 1) return `**/*.${cleaned[0]}`;
  return `**/*.{${cleaned.join(',')}}`;
}
