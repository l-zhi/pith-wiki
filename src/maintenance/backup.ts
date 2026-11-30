import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { ConfigSchema, DEFAULTS, type Config } from '../config.js';
import { configFilePath } from '../configFile.js';
import { pithWikiHome } from '../paths.js';
import { editableSoulPath } from '../llm/soul.js';
import { parseFrontmatter } from '../frontmatter.js';
import { resolveSafePath } from '../tools/safety.js';
import { queueRuntimePaths } from '../wiki/queue/mutationLock.js';
import { profileRuntimePaths } from '../runtime/profileLock.js';
import { isSourceTextPath } from '../wiki/sourceRead.js';

const entrySchema = z.object({
  path: z.string(), kind: z.enum(['directory', 'file']), mode: z.number().int().min(0).max(511),
  bytes: z.number().int().nonnegative().optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
const manifestV1 = z.object({
  version: z.literal(1), createdAt: z.string(),
  roots: z.array(z.object({ source: z.string(), entries: z.array(entrySchema) }).strict()),
  excluded: z.array(z.string()),
}).strict();
const warningSchema = z.object({ path: z.string(), message: z.string() }).strict();
const referenceSchema = z.object({ wikiPath: z.string(), cachePath: z.string(), resolvedPath: z.string().optional() }).strict();
const manifestV2 = manifestV1.extend({
  version: z.literal(2), warnings: z.array(warningSchema), cacheReferences: z.array(referenceSchema),
});
const absolutePath = z.string().refine(value => path.isAbsolute(value) && !value.includes('\0') && path.normalize(value) === value,
  'Recovery paths must be normalized absolute paths');
// Effective paths only. Never serialize Config, provider credentials or ambient env into the manifest.
const layoutSchema = z.object({
  home: absolutePath, configFile: absolutePath,
  workspaceRoot: absolutePath, wikiRoot: absolutePath, outputDir: absolutePath,
  queueStatePath: absolutePath, queueLogDir: absolutePath, scheduleStatePath: absolutePath, historyFile: absolutePath,
  skillDirs: z.array(absolutePath), securityRulesFiles: z.array(absolutePath), soulFiles: z.array(absolutePath),
  additionalReadPaths: z.array(absolutePath), providerMcpConfigs: z.record(z.string(), absolutePath),
  digestCollection: z.string().min(1),
  pathAliases: z.array(z.object({ source: absolutePath, target: absolutePath }).strict()).optional(),
}).strict();
const manifestSchema = z.union([manifestV1, manifestV2, manifestV2.extend({ version: z.literal(3), layout: layoutSchema })]);
export type BackupManifest = z.infer<typeof manifestSchema>;
export interface ConfiguredBackupPlan {
  paths: string[];
  wikiPath: string;
  wikiRoot: string;
  expectedFiles: { path: string; sha256: string }[];
  requiredFiles: string[];
  warnings: z.infer<typeof warningSchema>[];
  cacheReferences: z.infer<typeof referenceSchema>[];
  layout: z.infer<typeof layoutSchema>;
  configurationSource: { path: string; sha256: string | null };
}
type Entry = z.infer<typeof entrySchema>;
export interface BackupOptions {
  signal?: AbortSignal;
  onPhase?: (phase: 'inspecting' | 'copying' | 'verifying' | 'restoring') => void;
  plan?: ConfiguredBackupPlan;
}
export interface BackupInspection {
  roots: BackupManifest['roots'];
  excluded: string[];
  issues: { path: string; message: string }[];
}

/** A read-only path map of a verified copy, not an application activation plan. */
export interface RecoveryCopyReport {
  roots: { source: string; copyPath?: string; kind: 'directory' | 'file' | 'missing'; files: number; bytes: number }[];
  cacheReferences: { wikiPath: string; wikiCopyPath?: string; cachePath: string; cacheCopyPath?: string;
    status: 'available' | 'not-in-copy' | 'unresolved' }[];
  referenceCoverage: 'recorded' | 'unknown';
  configuration: {
    coverage: 'recorded' | 'unknown'; digestCollection?: string;
    bindings: { field: string; source: string; copyPath?: string; expectedKind: 'directory' | 'file' | 'either';
      status: 'copied' | 'not-in-copy' | 'wrong-type' }[];
  };
}

/** Use only immediately after verification. Never consult the live original paths. */
export function recoveryCopyReport(directory: string, manifest: BackupManifest): RecoveryCopyReport {
  const copy = physical(directory);
  const files = new Map<string, string>();
  const positions = new Map<string, { copyPath: string; kind: Entry['kind'] }>();
  const roots = manifest.roots.map((root, index) => {
    const target = dataRoot(copy, index);
    for (const entry of root.entries) {
      positions.set(child(root.source, entry.path), { copyPath: child(target, entry.path), kind: entry.kind });
      if (entry.kind === 'file') files.set(child(root.source, entry.path), child(target, entry.path));
    }
    return { source: root.source, copyPath: root.entries.length ? target : undefined,
      kind: root.entries[0]?.kind ?? 'missing' as const,
      files: root.entries.filter(entry => entry.kind === 'file').length,
      bytes: root.entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0) };
  });
  const configuration: RecoveryCopyReport['configuration'] = { coverage: manifest.version === 3 ? 'recorded' : 'unknown', bindings: [] };
  if (manifest.version === 3) {
    const layout = manifest.layout;
    configuration.digestCollection = layout.digestCollection;
    const bind = (field: string, source: string, expectedKind: 'directory' | 'file' | 'either') => {
      const saved = positions.get(source), matches = !!saved && (expectedKind === 'either' || saved.kind === expectedKind);
      configuration.bindings.push({ field, source, expectedKind, copyPath: matches ? saved.copyPath : undefined,
        status: !saved ? 'not-in-copy' : matches ? 'copied' : 'wrong-type' });
    };
    for (const field of ['home', 'workspaceRoot', 'wikiRoot', 'outputDir', 'queueLogDir'] as const) bind(field, layout[field], 'directory');
    for (const field of ['configFile', 'queueStatePath', 'scheduleStatePath', 'historyFile'] as const) bind(field, layout[field], 'file');
    for (const field of ['skillDirs', 'securityRulesFiles', 'soulFiles', 'additionalReadPaths'] as const)
      layout[field].forEach((source, index) => bind(`${field}[${index}]`, source, field === 'additionalReadPaths' ? 'either' : field === 'skillDirs' ? 'directory' : 'file'));
    for (const [name, source] of Object.entries(layout.providerMcpConfigs)) bind(`providerMcpConfigs[${name}]`, source, 'file');
  }
  return { roots, configuration, referenceCoverage: manifest.version !== 1 ? 'recorded' : 'unknown',
    cacheReferences: manifest.version !== 1 ? manifest.cacheReferences.map(ref => {
      const wikiCopyPath = files.get(ref.wikiPath);
      const cacheCopyPath = ref.resolvedPath ? files.get(ref.resolvedPath) : undefined;
      return { wikiPath: ref.wikiPath, wikiCopyPath, cachePath: ref.cachePath, cacheCopyPath,
        status: !ref.resolvedPath ? 'unresolved' : wikiCopyPath && cacheCopyPath ? 'available' : 'not-in-copy' };
    }) : [] };
}

/** An in-memory, offline reading configuration; never rewrite the backed-up config. */
export async function openRecoveryCopy(directory: string, options: BackupOptions = {}) {
  const manifest = await verifyBackup(directory, options);
  if (manifest.version !== 3) throw new Error('此备份未记录生效配置路径，不能直接试运行。原副本仍可校验和读取。');
  const root = physical(directory), layout = manifest.layout;
  const locations = new Map<string, { copy: string; kind: Entry['kind'] }>();
  const originals = new Map<string, string>();
  manifest.roots.forEach((saved, index) => saved.entries.forEach(entry => {
    const original = child(saved.source, entry.path), copy = child(dataRoot(root, index), entry.path);
    locations.set(original, { copy, kind: entry.kind }); originals.set(copy, original);
  }));
  const location = (source: string, kind: Entry['kind'], required = false): string => {
    const saved = locations.get(source);
    if (saved) {
      if (saved.kind !== kind) throw new Error('备份配置位置的文件／目录类型不符，无法试运行。');
      return saved.copy;
    }
    if (!required) {
      const index = manifest.roots.findIndex(saved => within(source, saved.source));
      if (index >= 0) return child(dataRoot(root, index), path.relative(manifest.roots[index].source, source));
    }
    throw new Error('备份未包含必要的配置位置，无法试运行。');
  };
  const home = location(layout.home, 'directory', true);
  // A workspace can be an external project not included in the backup. Its original
  // base is retained below for lookup only, never for IO or working-directory use.
  const workspaceRoot = locations.get(layout.workspaceRoot)?.kind === 'directory'
    ? location(layout.workspaceRoot, 'directory') : home;
  const config = ConfigSchema.parse({
    ...DEFAULTS, workspaceRoot, wikiRoot: location(layout.wikiRoot, 'directory'),
    outputDir: location(layout.outputDir, 'directory'), historyFile: location(layout.historyFile, 'file'),
    queueStatePath: location(layout.queueStatePath, 'file'), queueLogDir: location(layout.queueLogDir, 'directory'),
    scheduleStatePath: location(layout.scheduleStatePath, 'file'), digestCollection: layout.digestCollection,
    readOnly: true, queueAutoStart: false, watchAutoStart: false, watchDirs: [],
    transcriptEnabled: false, cacheConverted: false, telemetry: { enabled: false },
    apiKey: '', providers: {}, secrets: {}, skillDirs: [], securityRulesFiles: [],
    additionalReadPaths: manifest.roots.flatMap((saved, index) => saved.entries.length ? [dataRoot(root, index)] : []),
  });
  const originalRoots = [layout.workspaceRoot, layout.wikiRoot, ...layout.additionalReadPaths];
  const aliases = [...(layout.pathAliases ?? [])].sort((a, b) => b.source.length - a.source.length);
  if (new Set(aliases.map(alias => alias.source)).size !== aliases.length) throw new Error('副本配置路径有歧义，无法试运行。');
  const referenceAliases = new Map<string, string>();
  for (const ref of manifest.cacheReferences) if (ref.resolvedPath) {
    const logical = path.resolve(layout.workspaceRoot, ref.cachePath), previous = referenceAliases.get(logical);
    if (previous && previous !== ref.resolvedPath) throw new Error('副本缓存路径有歧义，无法试运行。');
    referenceAliases.set(logical, ref.resolvedPath);
  }
  const identity = (input: string): string => {
    const copied = originals.get(input); if (copied) return copied;
    const absolute = path.resolve(layout.workspaceRoot, input);
    const reference = referenceAliases.get(absolute); if (reference) return reference;
    const alias = aliases.find(alias => within(absolute, alias.source));
    return alias ? path.join(alias.target, path.relative(alias.source, absolute)) : absolute;
  };
  const mapReadPath = (input: string): string => {
    const original = identity(input);
    if (!originalRoots.some(scope => within(original, scope))) throw new Error('原路径不在备份时的读取范围内。');
    const saved = locations.get(original);
    if (!saved) throw new Error('此文件没有保存在副本中，未访问原位置。');
    // Never follow a copy that was replaced by a symlink after verification.
    if (fs.realpathSync(saved.copy) !== saved.copy) throw new Error('副本路径已变化，请重新校验。');
    return saved.copy;
  };
  return { directory: root, manifest, home, config, identity, mapReadPath };
}

export interface RecoverySourcePreview {
  wikiPath: string; title: string; cachePath: string; copyPath?: string;
  available: boolean; text: string; bytesRead: number; truncated: boolean; reason?: string;
}

/** Read a cache through the verified manifest, never through its old absolute path.
 * The copy and original Wiki retain their exact frontmatter. This is a bounded raw
 * text preview, not an activated profile or a request to regenerate the document. */
export async function readRecoverySource(directory: string, wikiPath: string, options: BackupOptions = {}): Promise<{
  manifest: BackupManifest; sourcePreview: RecoverySourcePreview;
}> {
  const manifest = await verifyBackup(directory, options);
  if (manifest.version === 1) throw new Error('此备份没有记录原文缓存引用，不能推测旧路径。');
  const references = manifest.cacheReferences.filter(ref => ref.wikiPath === wikiPath);
  if (references.length !== 1) throw new Error('请选择备份清单中唯一对应的 Wiki 缓存引用。');
  const reference = references[0], root = physical(directory);
  const files = new Map<string, { copy: string; entry: Entry }>();
  manifest.roots.forEach((saved, index) => {
    for (const entry of saved.entries) if (entry.kind === 'file')
      files.set(child(saved.source, entry.path), { copy: child(dataRoot(root, index), entry.path), entry });
  });
  const wiki = files.get(wikiPath);
  if (!wiki || !wikiPath.endsWith('.md')) throw new Error('对应的 Wiki 文件不在此副本中。');
  // Hash and capture the SAME read again: a file can change after initial verification.
  const prefix = async (file: { copy: string; entry: Entry }, limit: number) => {
    let bytes = Buffer.alloc(0);
    const actual = await readFile(file.copy, undefined, options.signal, block => {
      if (bytes.length < limit) bytes = Buffer.concat([bytes, block.subarray(0, limit - bytes.length)]);
    });
    if (actual.bytes !== file.entry.bytes || actual.sha256 !== file.entry.sha256)
      throw new Error('副本内容已变化，请重新校验备份。');
    return { bytes, truncated: actual.bytes > bytes.length };
  };
  const header = await prefix(wiki, 128 * 1024);
  let metadata: Record<string, unknown>;
  try {
    const start = header.bytes.subarray(0, 8).toString('utf8').replace(/^\uFEFF/, '');
    const end = header.bytes.indexOf('\n---', 3);
    if (!start.startsWith('---') || start.startsWith('----') || end < 0) throw new Error('header');
    metadata = parseFrontmatter(new TextDecoder('utf8', { fatal: true }).decode(header.bytes.subarray(0, end + 4))).data;
  } catch { throw new Error('副本中的 Wiki 头部无法安全读取，原文件已保留。'); }
  const source = metadata.source;
  if (!source || typeof source !== 'object' || Array.isArray(source) ||
      !('cachePath' in source) || source.cachePath !== reference.cachePath)
    throw new Error('清单中的缓存引用与 Wiki 不一致，未读取其他文件。');
  const result: RecoverySourcePreview = { wikiPath, cachePath: reference.cachePath,
    title: typeof metadata.title === 'string' ? metadata.title.slice(0, 200) : path.basename(wikiPath),
    available: false, text: '', bytesRead: 0, truncated: false };
  const cache = reference.resolvedPath ? files.get(reference.resolvedPath) : undefined;
  if (!cache) result.reason = '此缓存未保存到副本，未访问原位置。已有 Wiki 保持不变。';
  else {
    result.copyPath = cache.copy;
    // Single-file backup roots have names such as root-1; format comes from the saved path.
    if (!isSourceTextPath(reference.cachePath)) result.reason = '此缓存格式暂不支持文字预览。';
    else {
      const captured = await prefix(cache, 256 * 1024);
      result.bytesRead = captured.bytes.length; result.truncated = captured.truncated;
      if (captured.bytes.includes(0)) result.reason = '此缓存不是可预览的文本。';
      else {
        const decoder = new StringDecoder('utf8');
        result.text = decoder.write(captured.bytes) + (captured.truncated ? '' : decoder.end());
        result.available = true;
      }
    }
  }
  options.signal?.throwIfAborted();
  return { manifest, sourcePreview: result };
}

/** Include managed state, even malformed/unknown files; do not copy external originals. */
export function configuredRuntimePaths(config: Config): string[] {
  return [...queueRuntimePaths(config.queueStatePath), ...profileRuntimePaths(pithWikiHome())];
}

export function configuredBackupPaths(config: Config): string[] {
  const file = configFilePath();
  const soul = editableSoulPath(config);
  return [
    pithWikiHome(), config.wikiRoot, file, `${file}.history`, `${file}.pre-init.bak`, config.outputDir,
    config.queueStatePath, `${config.queueStatePath}.v1.bak`, config.queueLogDir, config.scheduleStatePath, config.historyFile,
    soul, `${soul}.history`, path.join(config.workspaceRoot, 'SOUL.md'),
    ...config.skillDirs, ...config.securityRulesFiles,
    ...Object.values(config.providers).flatMap(provider => provider.mcpConfigPath ? [provider.mcpConfigPath] : []),
  ];
}

/** Resolve aliases in existing parents (e.g. /var on macOS), also for new destinations. */
function physical(file: string): string {
  const absolute = path.resolve(file);
  try { return fs.realpathSync(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(physical(parent), path.basename(absolute));
  }
}
function within(file: string, parent: string): boolean {
  const rel = path.relative(parent, file);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
function rootsFor(paths: string[]): string[] {
  const sorted = [...new Set(paths.map(physical))].sort((a, b) => a.length - b.length || a.localeCompare(b));
  return sorted.filter((item, index) => !sorted.slice(0, index).some(parent => within(item, parent)));
}
function child(root: string, relative: string): string {
  if (relative !== '' && (relative.includes('\\') || relative.includes('\0') ||
      relative.split('/').some(part => !part || part === '.' || part === '..') || path.isAbsolute(relative))) {
    throw new Error('Invalid relative path in backup manifest');
  }
  return path.join(root, ...relative.split('/'));
}
function identity(stat: fs.Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

/** Bounded-memory read, no symlink following; concurrent in-place changes fail the snapshot. */
async function readFile(file: string, writeTo?: string, signal?: AbortSignal, onChunk?: (block: Buffer) => void): Promise<{ bytes: number; sha256: string }> {
  signal?.throwIfAborted();
  const input = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let output: fs.promises.FileHandle | undefined;
  try {
    const before = await input.stat();
    if (!before.isFile()) throw new Error(`Not a regular file: ${file}`);
    if (writeTo) output = await fs.promises.open(writeTo, 'wx', 0o600);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    while (true) {
      signal?.throwIfAborted();
      const read = await input.read(buffer, 0, buffer.length, null);
      if (!read.bytesRead) break;
      const block = buffer.subarray(0, read.bytesRead);
      hash.update(block);
      onChunk?.(block);
      if (output) {
        let offset = 0;
        while (offset < block.length) {
          const written = await output.write(block, offset, block.length - offset, null);
          if (!written.bytesWritten) throw new Error('Backup write made no progress');
          offset += written.bytesWritten;
        }
      }
      bytes += read.bytesRead;
    }
    if (identity(before) !== identity(await input.stat()) || identity(before) !== identity(await fs.promises.lstat(file))) {
      throw new Error(`File changed during backup: ${file}`);
    }
    signal?.throwIfAborted();
    await output?.sync();
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await Promise.all([input.close(), output?.close()]);
  }
}

/** Missing roots are recorded explicitly. Any unreadable/special file blocks a complete backup. */
export async function inspectBackup(paths: string[], excludedPaths: string[] = [], options: BackupOptions = {}): Promise<BackupInspection> {
  options.signal?.throwIfAborted();
  options.onPhase?.('inspecting');
  const roots = rootsFor(paths);
  const excluded = [...new Set(excludedPaths.map(physical))].sort();
  const report: BackupInspection = { roots: [], excluded, issues: [] };
  for (const source of roots) {
    const entries: Entry[] = [];
    report.roots.push({ source, entries });
    async function walk(file: string, relative: string): Promise<void> {
      options.signal?.throwIfAborted();
      if (excluded.some(item => within(file, item))) return;
      try {
        const stat = await fs.promises.lstat(file);
        if (stat.isSymbolicLink()) throw new Error('Symbolic link requires explicit review; its target was not copied');
        if (stat.isDirectory()) {
          entries.push({ path: relative, kind: 'directory', mode: stat.mode & 0o777 });
          for (const name of (await fs.promises.readdir(file)).sort()) {
            await walk(path.join(file, name), relative ? `${relative}/${name}` : name);
          }
        } else if (stat.isFile()) {
          entries.push({ path: relative, kind: 'file', mode: stat.mode & 0o777, ...await readFile(file, undefined, options.signal) });
        } else throw new Error('Unsupported filesystem object');
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!relative && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
        report.issues.push({ path: file, message: (error as Error).message });
      }
    }
    await walk(source, '');
  }
  return report;
}
function assertComplete(report: BackupInspection): void {
  if (report.issues.length) throw new Error(`Backup inspection found ${report.issues.length} unreadable or unsupported paths; inspect before proceeding.`);
}
function content(entries: Entry[]): string {
  return JSON.stringify(entries.map(({ mode: _mode, ...entry }) => entry));
}
function dataRoot(directory: string, index: number): string {
  return path.join(directory, 'data', `root-${index}`);
}
function assertDestination(directory: string, sources: string[]): string {
  const target = physical(directory);
  if (sources.some(source => within(target, source) || within(source, target))) {
    throw new Error('Backup/recovery destination must be outside every source tree');
  }
  // Never reuse an existing folder, including an interrupted/partial backup.
  fs.mkdirSync(target, { mode: 0o700 });
  return target;
}
async function copyEntries(source: string, target: string, entries: Entry[], signal?: AbortSignal): Promise<void> {
  for (const entry of entries) {
    signal?.throwIfAborted();
    const dest = child(target, entry.path);
    if (entry.kind === 'directory') await fs.promises.mkdir(dest, { mode: 0o700 });
    else {
      const actual = await readFile(child(source, entry.path), dest, signal);
      if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) throw new Error('File changed or backup content is damaged');
      if (entry.mode & 0o100) await fs.promises.chmod(dest, 0o700);
    }
  }
}

/** Caller must stop its writers first. Re-scan detects external changes, not a global transaction. */
export async function createBackup(paths: string[], destination: string, excludedPaths: string[] = [], options: BackupOptions = {}): Promise<BackupManifest> {
  const plan = options.plan ? structuredClone(options.plan) : undefined;
  const before = await inspectBackup(paths, excludedPaths, options);
  assertComplete(before);
  if (plan) {
    const files = new Map(before.roots.flatMap(root => root.entries.filter(entry => entry.kind === 'file')
      .map(entry => [child(root.source, entry.path), entry.sha256] as const)));
    if (physical(plan.configurationSource.path) !== plan.layout.configFile ||
        (files.get(plan.layout.configFile) ?? null) !== plan.configurationSource.sha256)
      throw new Error('Configuration changed since planning; inspect again before backing up');
    const wikiFiles = [...files.keys()].filter(file => within(file, plan.wikiRoot) &&
      file.endsWith('.md') && !path.relative(plan.wikiRoot, file).split(path.sep).some(part => part.startsWith('.'))).sort();
    if (physical(plan.wikiPath) !== plan.wikiRoot ||
        JSON.stringify(wikiFiles) !== JSON.stringify(plan.expectedFiles.map(file => file.path).sort()) ||
        plan.expectedFiles.some(file => files.get(file.path) !== file.sha256) ||
        plan.requiredFiles.some(file => !files.has(file))) {
      throw new Error('Wiki references or cache files changed since planning; inspect again before backing up');
    }
  }
  options.signal?.throwIfAborted();
  options.onPhase?.('copying');
  options.signal?.throwIfAborted();
  const target = assertDestination(destination, before.roots.map(root => root.source));
  // Interrupted copies are retained. The manifest is published only after source comparison;
  // cancellation during final verification may leave a complete copy to verify later.
  await fs.promises.mkdir(path.join(target, 'data'), { mode: 0o700 });
  for (const [index, root] of before.roots.entries()) {
    if (root.entries.length) await copyEntries(root.source, dataRoot(target, index), root.entries, options.signal);
  }
  const after = await inspectBackup(paths, excludedPaths, options);
  assertComplete(after);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Sources changed during backup; snapshot was not published');
  const base = { createdAt: new Date().toISOString(), roots: before.roots, excluded: before.excluded };
  const manifest: BackupManifest = plan
    ? { ...base, version: 3, warnings: plan.warnings, cacheReferences: plan.cacheReferences, layout: plan.layout }
    : { ...base, version: 1 };
  options.signal?.throwIfAborted();
  const handle = await fs.promises.open(path.join(target, 'manifest.json'), 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(manifest, null, 2)); await handle.sync(); }
  finally { await handle.close(); }
  await verifyBackup(target, options);
  return manifest;
}

export async function verifyBackup(directory: string, options: BackupOptions = {}): Promise<BackupManifest> {
  options.signal?.throwIfAborted();
  options.onPhase?.('verifying');
  options.signal?.throwIfAborted();
  const root = physical(directory);
  const data = path.join(root, 'data');
  if (!(await fs.promises.lstat(data)).isDirectory()) throw new Error('Invalid backup data directory');
  const manifestFile = path.join(root, 'manifest.json');
  const handle = await fs.promises.open(manifestFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let manifest: BackupManifest;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('Invalid backup manifest');
    manifest = manifestSchema.parse(JSON.parse(await handle.readFile('utf8')));
    if (identity(stat) !== identity(await handle.stat())) throw new Error('Backup manifest changed during verification');
  } finally { await handle.close(); }
  // A path must have exactly one meaning in a recovery map. No current filesystem
  // lookup here: original roots may be absent or belong to another installation.
  const sources: string[] = [];
  for (const saved of manifest.roots) {
    if (!path.isAbsolute(saved.source) || saved.source.includes('\0') || path.normalize(saved.source) !== saved.source)
      throw new Error('Invalid source path in backup');
    if (sources.some(source => within(source, saved.source) || within(saved.source, source)))
      throw new Error('Overlapping source paths in backup');
    sources.push(saved.source);
  }
  for (const [index, saved] of manifest.roots.entries()) {
    if (!path.isAbsolute(saved.source)) throw new Error('Invalid source path in backup');
    const seen = new Set<string>();
    for (const entry of saved.entries) {
      child(root, entry.path);
      if (seen.has(entry.path)) throw new Error('Duplicate backup path');
      seen.add(entry.path);
      if (entry.kind === 'file' && (entry.sha256 === undefined || entry.bytes === undefined)) throw new Error('Missing file checksum');
    }
    const stored = dataRoot(root, index);
    try {
      if ((await fs.promises.lstat(stored)).isSymbolicLink()) throw new Error('Symbolic backup root is not allowed');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const actual = await inspectBackup([stored], [], { signal: options.signal });
    assertComplete(actual);
    if (content(actual.roots[0].entries) !== content(saved.entries)) throw new Error(`Backup verification failed for root-${index}`);
  }
  const expected = manifest.roots.flatMap((saved, index) => saved.entries.length ? [`root-${index}`] : []).sort();
  if (JSON.stringify((await fs.promises.readdir(path.join(root, 'data'))).sort()) !== JSON.stringify(expected)) throw new Error('Unexpected backup roots');
  return manifest;
}

/** Restore only into a new isolated directory; never write manifest source paths. */
export async function restoreBackupCopy(directory: string, destination: string, protectedPaths: string[] = [], options: BackupOptions = {}): Promise<BackupManifest> {
  const source = physical(directory);
  const manifest = await verifyBackup(source, options);
  options.signal?.throwIfAborted();
  options.onPhase?.('restoring');
  options.signal?.throwIfAborted();
  const target = assertDestination(destination, [source, ...manifest.roots.map(root => root.source), ...protectedPaths.map(physical)]);
  await fs.promises.mkdir(path.join(target, 'data'), { mode: 0o700 });
  for (const [index, root] of manifest.roots.entries()) {
    if (root.entries.length) await copyEntries(dataRoot(source, index), dataRoot(target, index), root.entries, options.signal);
  }
  options.signal?.throwIfAborted();
  await fs.promises.writeFile(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
  await verifyBackup(target, options);
  return manifest;
}

/** Discover per-physical-file references without indexing, hydration or rewriting Markdown. */
export async function planConfiguredBackup(config: Config, options: BackupOptions = {}): Promise<ConfiguredBackupPlan> {
  const configPath = configFilePath();
  const aliases: { source: string; target: string }[] = [];
  const record = (file: string) => {
    const source = path.resolve(file), target = physical(file);
    if (source !== target && !aliases.some(alias => alias.source === source)) aliases.push({ source, target });
    return target;
  };
  const layout = layoutSchema.parse({
    home: record(pithWikiHome()), configFile: record(configPath), workspaceRoot: record(config.workspaceRoot),
    wikiRoot: record(config.wikiRoot), outputDir: record(config.outputDir), queueStatePath: record(config.queueStatePath),
    queueLogDir: record(config.queueLogDir), scheduleStatePath: record(config.scheduleStatePath), historyFile: record(config.historyFile),
    skillDirs: config.skillDirs.map(record), securityRulesFiles: config.securityRulesFiles.map(record),
    soulFiles: (config.soulFile?.trim() ? [editableSoulPath(config)]
      : [path.join(pithWikiHome(), 'SOUL.md'), path.join(config.workspaceRoot, 'SOUL.md')]).map(record),
    additionalReadPaths: config.additionalReadPaths.map(record),
    providerMcpConfigs: Object.fromEntries(Object.entries(config.providers)
      .flatMap(([name, provider]) => provider.mcpConfigPath ? [[name, record(provider.mcpConfigPath)]] : [])),
    digestCollection: config.digestCollection, pathAliases: aliases,
  });
  let configHash: string | null;
  try { configHash = (await readFile(layout.configFile, undefined, options.signal)).sha256; }
  catch (error) {
    options.signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    configHash = null;
  }
  const plan: ConfiguredBackupPlan = { paths: configuredBackupPaths(config), wikiPath: config.wikiRoot,
    wikiRoot: layout.wikiRoot, expectedFiles: [], requiredFiles: [], warnings: [], cacheReferences: [],
    layout, configurationSource: { path: configPath, sha256: configHash } };
  const inventory = await inspectBackup([config.wikiRoot], configuredRuntimePaths(config), options);
  // The later full backup still rejects unreadable files; preview must also show them.
  plan.warnings.push(...inventory.issues);
  for (const root of inventory.roots) {
    for (const file of root.entries) {
      options.signal?.throwIfAborted();
      const parts = file.path.split('/');
      if (file.kind !== 'file' || !file.path.endsWith('.md') || parts.some(part => part.startsWith('.'))) continue;
      const wikiPath = child(root.source, file.path);
      try {
        // Capture a bounded header while hashing the SAME read, so the discovered
        // reference is bound to its exact Wiki bytes when the backup begins.
        const limit = 128 * 1024;
        let prefix = Buffer.alloc(0);
        const snapshot = await readFile(wikiPath, undefined, options.signal, block => {
          if (prefix.length < limit) prefix = Buffer.concat([prefix, block.subarray(0, limit - prefix.length)]);
        });
        plan.expectedFiles.push({ path: wikiPath, sha256: snapshot.sha256 });
        const beginning = prefix.subarray(0, 8).toString('utf8').replace(/^\uFEFF/, '');
        if (!beginning.startsWith('---') || beginning.startsWith('----')) continue;
        const closing = prefix.indexOf('\n---', 3);
        if (closing === -1) throw new Error('Unclosed or oversized frontmatter; cache references could not be inspected');
        let metadata: Record<string, unknown>;
        try { metadata = parseFrontmatter(new TextDecoder('utf8', { fatal: true }).decode(prefix.subarray(0, closing + 4))).data; }
        catch { throw new Error('Wiki metadata could not be parsed safely; cache reference coverage is incomplete'); }
        const source: unknown = metadata.source;
        if (!source || typeof source !== 'object' || Array.isArray(source) || !('cachePath' in source)) continue;
        const value = source.cachePath;
        if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /^[a-z][a-z0-9+.-]*:\/\//i.test(value))
          throw new Error('Invalid local cachePath; reference was not followed');
        const reference: ConfiguredBackupPlan['cacheReferences'][number] = { wikiPath, cachePath: value };
        plan.cacheReferences.push(reference);
        // Same explicit read boundary as original-source reading. A frontmatter
        // field alone never grants access to an arbitrary directory or secret.
        const resolved = resolveSafePath(value, 'read', {
          workspaceRoot: config.workspaceRoot, wikiRoot: config.wikiRoot,
          additionalReadPaths: config.additionalReadPaths, readOnly: true, maxPayloadBytes: 0,
        });
        reference.resolvedPath = resolved;
        try {
          const stat = await fs.promises.stat(resolved);
          if (!stat.isFile()) throw new Error('Cache reference does not identify a regular file; directory was not copied');
          plan.requiredFiles.push(resolved);
          plan.paths.push(resolved);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            plan.paths.push(resolved); // Explicitly record this missing root in the manifest.
            plan.warnings.push({ path: wikiPath, message: `Referenced cache is missing: ${resolved}; Wiki bytes remain available` });
          } else throw error;
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        plan.warnings.push({ path: wikiPath, message: `Cache references need review: ${(error as Error).message}` });
      }
    }
  }
  plan.paths = [...new Set(plan.paths)];
  plan.requiredFiles = [...new Set(plan.requiredFiles)];
  return plan;
}
