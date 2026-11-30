import { TagStateSchema } from './tags.js';
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter, stringifyFrontmatter } from '../frontmatter.js';
import { createHash } from 'node:crypto';
import { projectSourceLocation, readSourceLocations } from './sourceLocations.js';
import { Entry, EntrySchema, isValidSubpath, WikiVersionParentSchema } from './types.js';
import { realPathClimbing } from '../tools/safety.js';
import { projectSourceAccess, isPrivateSourcePath, SourceAccessDeniedError, type SourceAccessInput, type SourceReference } from './sourceAccess.js';

export interface LinkIndexEntry {
  forward: string[];
  backward: string[];
}

/** A read-only inspection report, not another source of persisted library state. */
export interface LibraryInspection {
  files: { path: string; bytes: number; sha256: string; kind: 'wiki' | 'sidecar'; id?: string }[];
  issues: { path: string; code: 'unreadable' | 'invalid' | 'duplicate-id' | 'symlink'; message: string }[];
  excludedDirectories: string[];
}

/** Rebuildable cache only. File metadata detects in-place edits without hydration.
 * Version 3 retains every physical Wiki, including duplicate legacy IDs.
 */
const INDEX_FILE_VERSION = 3 as const;
interface IndexFileShape {
  version: typeof INDEX_FILE_VERSION;
  savedAt: string;
  collectionFingerprints: Record<string, string>;
  entries: Entry[];
}

export interface LibraryServiceOptions {
  /** Fresh, confirmed restrictions only. Omitted for physical inspection/recovery.
   * Must not derive denial from a disconnected or expired connection. */
  sourceAccess?: () => SourceAccessInput;
  /** 关掉持久化（测试用 / 极少数场景）。默认 true。 */
  persist?: boolean;
  /** 调度 → 实际写入之间的延迟（ms）。默认 5000。 */
  persistDelayMs?: number;
  /**
   * 显式从扫描 / 新鲜度计算里排除的目录（绝对路径，连同其整棵子树）。
   *
   * 典型用途：raw transcripts 落在 `<wikiRoot>/output/transcripts/`，与被索引的
   * digest 条目（`<wikiRoot>/output/*.md`）共享 `output` collection 树根。scanAll
   * 是递归的，会一路扫进 transcripts 子目录——把它们当成 `output` collection 的条目
   * 灌进索引/检索是不期望的。早期靠"transcript 文件名含大写 T/Z 违反 ID_RE → 解析
   * 抛错被静默跳过"顺手挡住，但那是意外不是设计：一旦命名改动或补了合法 frontmatter
   * 就会破防。在这里显式传入 transcriptsDir 把"意外不扫"变成"有意不扫"。
   *
   * 同时也从文件指纹计算里排除——否则每回合写 transcript 都会 bump 子目录
   * mtime，反复作废 index.json cache。
   *
   * 路径在构造时统一 path.resolve 归一化；既支持顶层目录（user 把 outputDir 设成
   * `<wikiRoot>/transcripts`），也支持嵌套子目录（默认的 `output/transcripts`）。
   * 落在 wikiRoot 之外的条目是无害的 no-op（本来就不会被扫到）。
   */
  ignoredDirs?: string[];
  /**
   * 扫描时某个 .md 解析失败（违反 ID_RE、frontmatter 类型不合等）的通知回调。
   *
   * 这类文件会被跳过——v0 不尝试修复。但**静默**跳过极难排查（文件明明在磁盘上，
   * 库里就是不出现，没有任何提示）。缺省 no-op 保持既有行为；桌面端接 emitNotice、
   * CLI 接 stderr，就能把「为什么我的文件没进库」变成一条可见的原因。
   */
  onWarn?: (msg: string) => void;
}

export class LibraryService {
  private indexCache: Map<string, LinkIndexEntry> | null = null;
  private entryCache: Entry[] | null = null;
  /** 上次建/载索引时各 collection 文件指纹快照，供 refreshIfStale 运行时比对。 */
  private loadedFingerprints: Record<string, string> | null = null;

  private readonly persistEnabled: boolean;
  private readonly persistDelayMs: number;
  /** 被显式忽略的目录绝对路径集合（含子树）。见 LibraryServiceOptions.ignoredDirs。 */
  private readonly ignoredDirs: Set<string>;
  /** 解析失败通知（缺省 no-op）。见 LibraryServiceOptions.onWarn。 */
  private readonly onWarn: (msg: string) => void;
  private scanWarnings = new Map<string, string>();

  private persistTimer: NodeJS.Timeout | null = null;
  private readonly sourceAccess?: () => SourceAccessInput;

  constructor(
    private readonly wikiRoot: string,
    options: LibraryServiceOptions = {},
  ) {
    this.sourceAccess = options.sourceAccess;
    this.persistEnabled = options.persist ?? true;
    this.persistDelayMs = options.persistDelayMs ?? 5000;
    this.ignoredDirs = new Set((options.ignoredDirs ?? []).map((p) => path.resolve(p)));
    // Config paths can use different system aliases (/var vs /private/var).
    // Normalize exclusions once, including not-yet-created transcript directories.
    if (this.ignoredDirs.size) {
      const canonicalRoot = realPathClimbing(path.resolve(this.wikiRoot));
      for (const ignored of [...this.ignoredDirs]) {
        const canonical = realPathClimbing(ignored), relative = path.relative(canonicalRoot, canonical);
        this.ignoredDirs.add(canonical);
        if (relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
          this.ignoredDirs.add(path.resolve(this.wikiRoot, relative));
      }
    }
    this.onWarn = options.onWarn ?? (() => {});
  }

  /** 该目录（连同子树）是否被显式排除在扫描 / 文件指纹计算之外。 */
  private isIgnoredDir(abs: string): boolean {
    return this.ignoredDirs.size > 0 && this.ignoredDirs.has(path.resolve(abs));
  }

  /** wikiRoot 绝对路径。给需要计算 cache / sidecar 路径的子系统用。 */
  getWikiRoot(): string {
    return this.wikiRoot;
  }

  /** A new document must be visible to the same scanner that will read it later. */
  acceptsWikiPath(wikiPath: string): boolean {
    return typeof wikiPath === 'string' && wikiPath.endsWith('.md') && this.acceptsFilePath(wikiPath);
  }

  /** Shared path policy for physical outputs; does not add them to the Wiki index. */
  acceptsFilePath(wikiPath: string): boolean {
    if (typeof wikiPath !== 'string' || !isValidSubpath(wikiPath)) return false;
    const parts = wikiPath.split('/');
    if (parts.length < 2 || this.isIgnoredDir(this.wikiRoot)) return false;
    return parts.slice(0, -1).every((_, i) => !this.isIgnoredDir(path.join(this.wikiRoot, ...parts.slice(0, i + 1))));
  }

  /** Inventory physical files without rebuilding the index, starting timers or writing metadata.
   * Invalid and duplicate entries remain in the manifest; source sidecars are preserved too.
   */
  inspect(): LibraryInspection {
    const report: LibraryInspection = { files: [], issues: [], excludedDirectories: [] };
    const ids = new Map<string, string>();
    const relative = (file: string) => path.relative(this.wikiRoot, file).split(path.sep).join('/');
    const walk = (dir: string): void => {
      if (this.isIgnoredDir(dir)) { report.excludedDirectories.push(relative(dir)); return; }
      let children: fs.Dirent[];
      try { children = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (error) {
        report.issues.push({ path: relative(dir), code: 'unreadable', message: String(error) });
        return;
      }
      for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
        const file = path.join(dir, child.name);
        const rel = relative(file);
        if (child.isSymbolicLink()) {
          report.issues.push({ path: rel, code: 'symlink', message: 'Not followed; inspect the target separately.' });
        } else if (child.isDirectory()) {
          if (child.name.startsWith('.') && child.name !== '.cache') report.excludedDirectories.push(rel);
          else walk(file);
        } else if (child.isFile() && child.name.endsWith('.md')) {
          try {
            const raw = fs.readFileSync(file);
            const parts = rel.split('/');
            const item: LibraryInspection['files'][number] = {
              path: rel, bytes: raw.length, sha256: createHash('sha256').update(raw).digest('hex'),
              kind: parts.includes('.cache') ? 'sidecar' : 'wiki',
            };
            report.files.push(item);
            if (item.kind === 'sidecar') continue;
            try {
              if (parts.length < 2) throw new Error('Wiki file is outside a collection directory.');
              const entry = this.readFile(file, parts[0], parts.slice(1, -1).join('/') || undefined, raw.toString('utf8'));
              item.id = entry.id;
              const prior = ids.get(entry.id);
              if (prior) report.issues.push({ path: rel, code: 'duplicate-id', message: `ID ${entry.id} also occurs in ${prior}` });
              else ids.set(entry.id, rel);
            } catch (error) {
              report.issues.push({ path: rel, code: 'invalid', message: firstIssue(error) });
            }
          } catch (error) {
            report.issues.push({ path: rel, code: 'unreadable', message: String(error) });
          }
        }
      }
    };
    walk(this.wikiRoot);
    return report;
  }

  private collectionDir(collection: string): string {
    return path.join(this.wikiRoot, collection);
  }

  /**
   * Entry 在文件系统上的绝对路径。subpath 为空 / undefined 时落 collection 根（旧 flat 行为）。
   * subpath 内的 `/` 在写盘时按平台 path.sep 拼接，读 entry 时反过来归一化回 POSIX `/`。
   */
  private filePath(id: string, collection: string, subpath?: string): string {
    const dir = subpath
      ? path.join(this.collectionDir(collection), ...subpath.split('/'))
      : this.collectionDir(collection);
    return path.join(dir, `${id}.md`);
  }

  /** 持久化索引落地路径。文件，不会被 scanAll 当成 collection。 */
  private indexFilePath(): string {
    return path.join(this.wikiRoot, 'index.json');
  }

  invalidate(): void {
    this.indexCache = null;
    this.entryCache = null;
  }

  list(collection?: string): Entry[] {
    this.ensureIndex();
    const restricted = this.readRestrictions();
    const all = this.entryCache!.filter(e => !e.wikiPath || !restricted?.wikiPaths.has(e.wikiPath));
    return this.projectSources(collection ? all.filter((e) => e.collection === collection) : all);
  }

  private readRestrictions() {
    if (!this.sourceAccess) return undefined;
    this.ensureIndex();
    return projectSourceAccess(this.wikiRoot, this.entryCache!, this.sourceAccess());
  }

  /** Guard raw Wiki/source/cache reads too. Index files contain the complete
   * physical inventory, so they cannot be served while any source is restricted.
   * This is not a sandbox check; callers must retain their path confinement. */
  assertReadablePath(file: string): void {
    const restricted = this.readRestrictions();
    if (!restricted?.files.size) return;
    const resolved = realPathClimbing(path.resolve(file));
    if (restricted.files.has(resolved) || isPrivateSourcePath(resolved, restricted.privatePaths))
      throw new SourceAccessDeniedError();
  }

  assertReadableSource(source: Entry['source']): void {
    if (!this.sourceAccess) return;
    for (const file of [source.type === 'file' ? source.value : undefined, source.cachePath, source.original?.cachePath])
      if (file) this.assertReadablePath(file);
  }

  assertReadableEntry(entry: Pick<Entry, 'source' | 'wikiPath' | 'versionOf' | 'sourceSessionId'>): void {
    this.assertReadableSource(entry.source);
    if (entry.wikiPath) this.assertReadablePath(path.join(this.wikiRoot, entry.wikiPath));
    if (entry.versionOf) this.assertReadablePath(path.join(this.wikiRoot, entry.versionOf.wikiPath));
    if (entry.sourceSessionId) this.assertReadableReferences(() => [{ sessionId: entry.sourceSessionId }]);
  }

  /** Revalidate previously captured model link candidates against current access.
   * Keep in-memory candidates supported; physical identity wins when available. */
  readableEntries(entries: readonly Entry[]): Entry[] {
    const restricted = this.readRestrictions();
    if (!restricted?.files.size) return [...entries];
    return entries.filter(entry => !(entry.sourceSessionId && (restricted.sessionIds.has(entry.sourceSessionId) ||
      restricted.knownSessionIds && !restricted.knownSessionIds.has(entry.sourceSessionId))) && ![
      entry.wikiPath ? path.join(this.wikiRoot, entry.wikiPath) : undefined,
      entry.versionOf ? path.join(this.wikiRoot, entry.versionOf.wikiPath) : undefined,
      entry.source.type === 'file' ? entry.source.value : undefined,
      entry.source.cachePath, entry.source.original?.cachePath,
    ].some(file => {
      if (!file) return false;
      const resolved = realPathClimbing(path.resolve(file));
      return restricted.files.has(resolved) || isPrivateSourcePath(resolved, restricted.privatePaths);
    }));
  }

  /** Resolve historical references against the full physical inventory, not the
   * filtered list. Extract lazily: ordinary libraries need not scan chat bodies. */
  assertReadableReferences(references: () => Iterable<SourceReference>): void {
    const restricted = this.readRestrictions();
    if (!restricted?.files.size) return;
    for (const ref of references()) {
      const file = ref.path ?? (ref.wikiPath ? path.join(this.wikiRoot, ref.wikiPath) : undefined);
      if (file) {
        const resolved = realPathClimbing(path.resolve(file));
        if (restricted.files.has(resolved) || isPrivateSourcePath(resolved, restricted.privatePaths)) throw new SourceAccessDeniedError();
      }
      if (ref.sourceJobId && restricted.jobIds.has(ref.sourceJobId)) throw new SourceAccessDeniedError();
      if (ref.sessionId && (restricted.sessionIds.has(ref.sessionId) ||
          restricted.knownSessionIds && !restricted.knownSessionIds.has(ref.sessionId))) throw new SourceAccessDeniedError();
      // A precise physical path must not be replaced with an ambiguous slug.
      if (!ref.wikiPath && ref.id && this.entryCache!.some(entry => entry.id === ref.id &&
          (!ref.collection || entry.collection === ref.collection) && entry.wikiPath && restricted.wikiPaths.has(entry.wikiPath)))
        throw new SourceAccessDeniedError();
    }
  }

  private projectSources(entries: Entry[], strict = false): Entry[] {
    if (!entries.length) return entries;
    try {
      const { data } = readSourceLocations(this.wikiRoot);
      return entries.map(entry => projectSourceLocation(entry, data));
    } catch (error) {
      if (strict) throw error; // A broken mapping must never authorize regeneration.
      this.onWarn(`source locations unavailable: ${(error as Error).message}`);
      return entries; // Existing Wiki remains readable even if position metadata is damaged.
    }
  }

  /** Find an existing result across collections, including entries hidden by legacy duplicate IDs.
   * Reading/registering a source must never serialize its existing Wiki again.
   */
  findBySource(source: Entry['source']): Entry | null {
    return this.findAllBySource(source)[0] ?? null;
  }

  /** Physical candidates for recovery; multiple versions must not be silently conflated. */
  findAllBySource(source: Entry['source']): Entry[] {
    if (!source?.value || !['file', 'url'].includes(source.type)) return [];
    return this.createSourceLookup()(source);
  }

  /** One physical snapshot for a batch of queue receipts. Do not cache across requests:
   * recovery must still see external edits and both old and relocated source paths. */
  createSourceLookup(): (source: Entry['source']) => Entry[] {
    const key = (type: string, value: string): string => {
      if (type !== 'file') return JSON.stringify([type, value]);
      const absolute = path.resolve(value);
      let canonical: string;
      try { canonical = fs.realpathSync(absolute); } catch {
        // Promised/evicted sources have no inode. Preserve their identity across
        // an explicitly selected parent alias without requiring a cloud download.
        try { canonical = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)); }
        catch { canonical = absolute; }
      }
      return JSON.stringify([type, canonical]);
    };
    const originals = this.scanAll();
    const bySource = new Map<string, Entry[]>();
    this.projectSources(originals, true).forEach((entry, index) => {
      if (!entry.source.value || !['file', 'url'].includes(entry.source.type)) return;
      const keys = new Set([key(entry.source.type, entry.source.value)]);
      if (originals[index].source.value) keys.add(key(entry.source.type, originals[index].source.value!));
      for (const identity of keys) {
        const matches = bySource.get(identity) ?? [];
        matches.push(entry); bySource.set(identity, matches);
      }
    });
    return source => source?.value ? [...(bySource.get(key(source.type, source.value)) ?? [])] : [];
  }

  /** Generated content is append-only. Explicit document editing remains a separate operation.
   * Check disk too: an unparseable legacy file must not be overwritten by a generated ID.
   */
  putNew(entry: Entry): Entry {
    const validated = EntrySchema.parse(entry);
    this.assertReadableEntry(validated);
    const occupied = new Set(this.scanAll().map(e => e.id));
    let id = validated.id;
    let suffix = 2;
    while (occupied.has(id) || pathExists(this.filePath(id, validated.collection, validated.subpath))) {
      id = `${validated.id}-${suffix++}`;
    }
    return this.put({ ...validated, id });
  }

  /** Old slug links resolve only when unique. The physical path disambiguates legacy duplicates. */
  get(id: string, collection?: string, wikiPath?: string): Entry | null {
    this.ensureIndex();
    const matches = this.entryCache!.filter(e => e.id === id &&
      (collection === undefined || e.collection === collection) &&
      (wikiPath === undefined || e.wikiPath === wikiPath));
    if (matches.length > 1) {
      this.onWarn(`ambiguous Wiki ID ${id}; select a file by its collection and Wiki path`);
      return null;
    }
    const match = matches[0];
    if (match?.wikiPath && this.readRestrictions()?.wikiPaths.has(match.wikiPath)) return null;
    return match ? this.projectSources([match])[0] : null;
  }

  put(entry: Entry): Entry {
    const validated = EntrySchema.parse(entry);
    // 旧 entry 可能在不同 subpath 下：put 之前先确保 entryCache 是新鲜的，
    // 找到 prior subpath 删除老文件，避免 subpath 变更后留下幽灵 entry。
    this.ensureIndex();
    const matches = this.entryCache!.filter(e => e.id === validated.id);
    if (matches.length > 1) throw new Error(`ambiguous Wiki ID ${validated.id}; save a separate version`);
    const prior = matches[0];
    // A legacy filename may differ from its frontmatter ID. Never move that file implicitly.
    if (prior?.wikiPath && path.join(this.wikiRoot, prior.wikiPath) !==
        this.filePath(prior.id, prior.collection, prior.subpath)) {
      throw new Error(`legacy Wiki path differs from ID ${validated.id}; save a separate version`);
    }
    // ingestedAt 稳定：保留显式传入 > 既有条目的值 > 首次入库置 now。再水合不刷新它。
    const stable: Entry = {
      ...validated,
      wikiPath: path.relative(this.wikiRoot, this.filePath(validated.id, validated.collection, validated.subpath)).split(path.sep).join('/'),
      ingestedAt: validated.ingestedAt ?? prior?.ingestedAt ?? new Date().toISOString(),
    };
    const file = this.filePath(stable.id, stable.collection, stable.subpath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const { content, wikiPath: _wikiPath, ...rest } = stable;
    const frontmatter = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    const body = stringifyFrontmatter(content, frontmatter);
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    // 如果 entry 之前在另一个 (collection, subpath) 下，删掉那份老文件
    if (prior) {
      const priorFile = this.filePath(prior.id, prior.collection, prior.subpath);
      if (priorFile !== file && fs.existsSync(priorFile)) {
        try {
          fs.unlinkSync(priorFile);
        } catch {
          // 删不掉也不致命：cache 会指向新位置，老文件下次 scan 还会被读回造成幽灵；
          // 但日常路径下 rename 拿到的目录权限够，这里几乎不会触发
        }
      }
    }
    this.invalidate();
    this.schedulePersist();
    return stable;
  }

  delete(id: string, collection: string): boolean {
    this.ensureIndex();
    const cached = this.get(id, collection);
    if (!cached || cached.collection !== collection) return false;
    const file = cached.wikiPath ? path.join(this.wikiRoot, cached.wikiPath) : this.filePath(id, collection, cached.subpath);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    this.invalidate();
    this.schedulePersist();
    return true;
  }

  linkIndex(): Map<string, LinkIndexEntry> {
    this.ensureIndex();
    const restricted = this.readRestrictions();
    if (restricted?.wikiPaths.size) {
      const deniedIds = new Set(this.entryCache!.filter(e => e.wikiPath && restricted.wikiPaths.has(e.wikiPath)).map(e => e.id));
      return new Map([...this.indexCache!].filter(([id]) => !deniedIds.has(id)).map(([id, links]) => [id, {
        forward: links.forward.filter(target => !deniedIds.has(target)),
        backward: links.backward.filter(target => !deniedIds.has(target)),
      }]));
    }
    return this.indexCache!;
  }

  /**
   * 同步把当前 cache 立即写盘（用于 REPL 退出 / 队列 worker shutdown 等场景，
   * 把还在 5s 防抖窗口内的写入落地）。如果 cache 为空或持久化禁用 → no-op。
   */
  flushIndex(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.persistEnabled) return;
    if (!this.entryCache) return;
    try {
      this.writeIndexToDisk(this.entryCache);
    } catch {
      // best-effort：忽略写盘失败，下次启动会 scanAll 重建
    }
  }

  /** 外部工具写入/移动后显式重建，包含原地编辑（目录 mtime 可能不变）。 */
  rebuildIndex(): void {
    this.invalidate();
    this.ensureIndex(true);
  }

  private ensureIndex(forceScan = false): void {
    if (this.indexCache && this.entryCache) return;
    const fingerprint = this.computeCollectionFingerprints();
    let entries = this.persistEnabled && !forceScan ? this.readIndexFromDisk() : null;
    const fromDisk = entries !== null;
    if (!entries) entries = this.scanAll();

    const counts = new Map<string, number>();
    for (const e of entries) counts.set(e.id, (counts.get(e.id) ?? 0) + 1);
    const ambiguous = new Set([...counts].filter(([, n]) => n > 1).map(([id]) => id));
    const index = new Map<string, LinkIndexEntry>();
    for (const e of entries) {
      if (ambiguous.has(e.id)) continue;
      index.set(e.id, { forward: e.links.filter(id => !ambiguous.has(id)), backward: [] });
    }
    for (const e of entries) {
      if (ambiguous.has(e.id)) continue;
      for (const target of e.links) {
        if (ambiguous.has(target)) continue;
        if (!index.has(target)) index.set(target, { forward: [], backward: [] });
        index.get(target)!.backward.push(e.id);
      }
    }
    this.indexCache = index;
    this.entryCache = entries;
    // Keep the pre-read snapshot: a concurrent edit must invalidate, not bless stale data.
    this.loadedFingerprints = fingerprint;

    // 从 scanAll 重建（说明磁盘 cache 不在或已陈旧）→ 安排持久化，让下次启动直接命中
    if (!fromDisk) this.schedulePersist();
  }

  /** Detect external additions, moves and in-place Markdown edits, without model calls. */
  refreshIfStale(): boolean {
    this.ensureIndex(); // 确保有基线（首次调用时建索引）
    const current = this.computeCollectionFingerprints();
    const base = this.loadedFingerprints ?? {};
    const curNames = Object.keys(current);
    let changed = curNames.length !== Object.keys(base).length;
    if (!changed) {
      for (const name of curNames) {
        if (current[name] !== base[name]) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return false;
    this.invalidate();
    this.ensureIndex(); // 重扫 + 重设 loadedFingerprints
    return true;
  }

  /** Reject obsolete schemas or any changed collection fingerprint. */
  private readIndexFromDisk(): Entry[] | null {
    const file = this.indexFilePath();
    if (!fs.existsSync(file)) return null;

    let parsed: IndexFileShape;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const obj = JSON.parse(raw);
      if (
        obj?.version !== INDEX_FILE_VERSION ||
        !Array.isArray(obj.entries) ||
        typeof obj.collectionFingerprints !== 'object' ||
        obj.collectionFingerprints === null
      ) {
        return null;
      }
      parsed = obj as IndexFileShape;
    } catch {
      return null;
    }

    // Compare the complete fingerprint, including in-place file changes.
    const stored = parsed.collectionFingerprints;
    const current = this.computeCollectionFingerprints();
    const storedNames = Object.keys(stored);
    const currentNames = Object.keys(current);
    if (storedNames.length !== currentNames.length) return null; // collection 增/删
    for (const name of currentNames) {
      if (!(name in stored)) return null; // 新 collection（同时有增有删时也能抓到）
      if (current[name] !== stored[name]) return null; // 子树有增删
    }

    // schema 兼容性兜底：用 Zod 把每条 entry 校验一遍。任何一条不合法 → 整份作废重建。
    try {
      return parsed.entries.map((e) => {
        const entry = EntrySchema.parse(e);
        if (!entry.wikiPath) throw new Error('cache lacks physical Wiki path');
        return entry;
      });
    } catch {
      return null;
    }
  }

  /** 调度一次防抖刷盘。多次调用合并成一次实际写入。 */
  private schedulePersist(): void {
    if (!this.persistEnabled) return;
    if (this.persistTimer) return; // 已在窗口内，等同一次写入完成
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        if (!this.entryCache) return;
        this.writeIndexToDisk(this.entryCache);
      } catch {
        // best-effort
      }
    }, this.persistDelayMs);
    // 别让 timer 阻塞进程退出——cli 里跑完命令就该退，不该等 5s
    this.persistTimer.unref?.();
  }

  /** 原子写入：仿 put 的 .tmp + rename 模式，rename 在同 fs 上是原子的。 */
  private writeIndexToDisk(entries: Entry[]): void {
    fs.mkdirSync(this.wikiRoot, { recursive: true });
    const file = this.indexFilePath();
    const tmp = `${file}.tmp`;
    const payload: IndexFileShape = {
      version: INDEX_FILE_VERSION,
      savedAt: new Date().toISOString(),
      // Persist the snapshot associated with these entries, never a newer disk snapshot.
      // index.json 落在 wikiRoot 根、不在任何 collection 子目录里，写它不会自我失效。
      collectionFingerprints: this.loadedFingerprints ?? {},
      entries,
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  /** Metadata-only fingerprint; hidden caches and transcripts do not affect Wiki freshness. */
  private computeCollectionFingerprints(): Record<string, string> {
    const result: Record<string, string> = Object.create(null);
    if (!fs.existsSync(this.wikiRoot)) return result;
    for (const d of fs.readdirSync(this.wikiRoot, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue;
      const root = path.join(this.wikiRoot, d.name);
      if (this.isIgnoredDir(root)) continue;
      const hash = createHash('sha256');
      const walk = (dir: string): void => {
        let children: fs.Dirent[];
        try { children = fs.readdirSync(dir, { withFileTypes: true }); }
        catch { hash.update(JSON.stringify(['unreadable', path.relative(root, dir)])); return; }
        for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
          if (child.name.startsWith('.')) continue;
          const file = path.join(dir, child.name);
          if (child.isDirectory()) {
            if (this.isIgnoredDir(file)) continue;
            hash.update(JSON.stringify(['dir', path.relative(root, file)]));
            walk(file);
          } else if (child.isFile() && child.name.endsWith('.md')) {
            try {
              const st = fs.lstatSync(file, { bigint: true });
              hash.update(JSON.stringify([path.relative(root, file), st.size.toString(),
                st.mtimeNs.toString(), st.ctimeNs.toString(), st.ino.toString()]));
            } catch { hash.update(JSON.stringify(['missing', path.relative(root, file)])); }
          }
        }
      };
      walk(root);
      result[d.name] = hash.digest('hex');
    }
    return result;
  }

  private scanAll(): Entry[] {
    if (!fs.existsSync(this.wikiRoot)) return [];
    // 跳过 dotdir：兜底 .cache（converter sidecar）、可能的 .git 等。
    // entry collection 不允许以 `.` 开头，所以过滤是无损的。
    // 也跳过 ignoredDirs 里恰好落在顶层的目录（如 outputDir = wikiRoot 直下）。
    const collections = fs
      .readdirSync(this.wikiRoot, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          !d.name.startsWith('.') &&
          !this.isIgnoredDir(path.join(this.wikiRoot, d.name)),
      );
    const out: Entry[] = [];
    const warnings = new Map<string, string>();
    for (const c of collections) {
      const collectionRoot = path.join(this.wikiRoot, c.name);
      this.scanDirRecursive(collectionRoot, collectionRoot, c.name, out, warnings);
    }
    for (const [file, reason] of warnings) {
      if (this.scanWarnings.get(file) !== reason) this.onWarn(`skipped ${file}: ${reason}`);
    }
    this.scanWarnings = warnings;
    return out;
  }

  /**
   * 递归扫一个目录，把 .md 文件读成 Entry 收集到 out。
   * subpath 由 dirAbs 相对 collectionRoot 派生（POSIX 形式），永远跳过 dotdir
   * 以及 ignoredDirs 里的目录（如 transcriptsDir 子树）。
   * 异常 / 解析失败的单个文件被静默跳过，不影响其它条目（v0 容错策略沿用）。
   */
  private scanDirRecursive(
    dirAbs: string,
    collectionRoot: string,
    collection: string,
    out: Entry[],
    warnings: Map<string, string>,
  ): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    // 派生当前目录相对 collectionRoot 的 subpath（POSIX）
    const rel = path.relative(collectionRoot, dirAbs);
    const subpath = rel ? rel.split(path.sep).join('/') : undefined;
    for (const e of entries) {
      if (e.name.startsWith('.')) continue; // .cache / .git / .obsidian 等
      const abs = path.join(dirAbs, e.name);
      if (e.isDirectory()) {
        if (this.isIgnoredDir(abs)) continue; // 显式忽略：transcriptsDir 等子树不进索引
        this.scanDirRecursive(abs, collectionRoot, collection, out, warnings);
      } else if (e.isFile() && e.name.endsWith('.md')) {
        try {
          out.push(this.readFile(abs, collection, subpath));
        } catch (err) {
          // 跳过解析失败的文件（v0 不尝试修复），但**报出原因**——静默跳过会变成
          // 「文件在磁盘上、库里死活不出现」的幽灵问题，没有任何线索可查。
          warnings.set(abs, firstIssue(err));
        }
      }
    }
  }

  private readFile(file: string, collection: string, subpath?: string, raw = fs.readFileSync(file, 'utf8')): Entry {
    // gray-matter caches before parsing; a failed YAML parse can otherwise be
    // returned as a seemingly valid empty result on the next scan.
    const parsed = parseFrontmatter(raw);
    // Older user metadata may already use this name for another purpose.
    // An unknown value must not make an otherwise readable legacy Wiki disappear.
    const versionParent = WikiVersionParentSchema.safeParse(parsed.data.versionOf);
    const tagState = TagStateSchema.safeParse(parsed.data.pithTags);
    const id = (parsed.data.id as string) ?? path.basename(file, '.md');
    const updatedRaw = parsed.data.updated;
    // frontmatter 缺 updated 时（如 agent 用 write_file 直接写的产物）回退到文件 mtime，
    // 而非 epoch 0——否则这类条目会显示成「20629d」并永远沉到列表底部。
    const updated =
      updatedRaw instanceof Date
        ? updatedRaw.toISOString()
        : typeof updatedRaw === 'string' && updatedRaw
          ? updatedRaw
          : fs.statSync(file).mtime.toISOString();
    // Physical location wins over stale frontmatter after an external move; the file stays untouched.
    const candidate = {
      id,
      collection,
      subpath,
      wikiPath: path.relative(this.wikiRoot, file).split(path.sep).join('/'),
      scheduledTaskId: parsed.data.scheduledTaskId,
      sourceSessionId: typeof parsed.data.sourceSessionId === 'string' ? parsed.data.sourceSessionId : undefined,
      versionOf: versionParent.success ? versionParent.data : undefined,
      title: (parsed.data.title as string) ?? id,
      summary: parsed.data.summary ?? '',
      tags: parsed.data.tags ?? [],
      pithTags: tagState.success ? tagState.data : undefined,
      links: parsed.data.links ?? [],
      content: parsed.content.trim(),
      source: parsed.data.source ?? { type: 'unknown' },
      updated,
      // 旧条目没有 ingestedAt → 回退到 updated（至少不为空，且对未再水合的条目就等于入库时间）
      ingestedAt: (parsed.data.ingestedAt as string) ?? updated,
      // YAML 会把无引号的 `date: 2026-07-24` 解析成 Date 对象（YAML 1.1 timestamp），
      // 而 EntrySchema.date 是 string → 不归一化就整条 parse 失败、文件被静默丢弃。
      // agent 用 write_file 直接写的日报正是这种写法（曾导致日报在库里不可见）。
      date: normalizeDate(parsed.data.date),
      compressionRatio: parsed.data.compressionRatio,
    };
    return EntrySchema.parse(candidate);
  }
}

/**
 * frontmatter 的 `date` 归一化成 `YYYY-MM-DD` 字符串。
 *
 * 为什么需要：YAML 1.1 把无引号的 `date: 2026-07-24` 当 timestamp，js-yaml（gray-matter
 * 的解析器）直接给回一个 **Date 对象**。`EntrySchema.date` 是 `z.string()`，于是整条
 * EntrySchema.parse 抛错 → readFile 抛错 → scanDirRecursive 的 catch 静默跳过整个文件。
 * 症状是「文件在磁盘上、库里却看不到」，且没有任何报错（曾丢掉 agent 写的日报）。
 * 姊妹字段 `updated` 一直有这个归一化，`date` 漏了，还被 `as string` 断言骗过了 TS。
 *
 * 纯日期在 YAML 里按 UTC 午夜解析，所以 toISOString().slice(0,10) 忠实还原原始日期。
 * 非 Date 非字符串（数字等异常值）→ undefined，让条目仍可入库（date 本就是可选的）。
 */
/**
 * 把解析异常压成一行人读得懂的原因，供 onWarn 上报。
 * zod 的 message 是一整串 JSON issue 数组（多行、含 code/expected 等噪声），
 * 直接抛给用户没法读——这里只取第一个 issue 的 `字段: 说明`。
 */
function firstIssue(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  try {
    const issues = JSON.parse(msg) as Array<{ path?: (string | number)[]; message?: string }>;
    if (Array.isArray(issues) && issues.length > 0) {
      const i = issues[0];
      const where = i.path?.length ? i.path.join('.') : 'entry';
      return `${where}: ${i.message ?? 'invalid'}`;
    }
  } catch {
    /* 不是 zod 的 JSON message（如 readFileSync 的 IO 错）→ 用首行 */
  }
  return msg.split('\n')[0];
}

export function normalizeDate(raw: unknown): string | undefined {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? undefined : raw.toISOString().slice(0, 10);
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return undefined;
}

/** existsSync follows symlinks and misses dangling links, which are occupied paths too. */
function pathExists(file: string): boolean {
  try { fs.lstatSync(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
