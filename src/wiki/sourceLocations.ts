import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readSettingsSnapshot, saveSettingsSnapshot } from '../configFile.js';
import { resolveSafePath, SafetyError, type SafetyOptions } from '../tools/safety.js';
import type { LibraryService } from './library.js';
import type { Entry } from './types.js';
import { readWikiExport } from './export.js';
import { parseFrontmatter } from '../frontmatter.js';
import { SourceSchema, SubpathSchema } from './types.js';

const ObservationSchema = z.object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/), birthtimeNs: z.string().regex(/^\d+$/) }).strict();
const LocationsSchema = z.object({
  version: z.literal(1),
  locations: z.record(z.string(), z.object({
    target: z.string().min(1), confirmedAt: z.string(), wikiPath: SubpathSchema.optional(),
  }).strict()),
  observations: z.record(z.string(), ObservationSchema).optional(),
}).strict();
type Locations = z.infer<typeof LocationsSchema>;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const within = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return !relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
function canonical(file: string): string {
  let ancestor = path.resolve(file); const tail: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync(ancestor), ...tail); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor); if (parent === ancestor) throw error;
      tail.unshift(path.basename(ancestor)); ancestor = parent;
    }
  }
}

/** Separate position metadata: never serialize an old Wiki to change its source. */
export function readSourceLocations(wikiRoot: string) {
  const root = fs.realpathSync(wikiRoot);
  const file = path.join(root, '.source-locations.json');
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024)
      throw new Error('来源位置记录不可读取，原文件已保留。');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const snapshot = readSettingsSnapshot(file);
  if (snapshot.path !== file || snapshot.raw && snapshot.raw.length > 2 * 1024 * 1024)
    throw new Error('来源位置记录已变化，请重新打开。');
  const data: Locations = snapshot.raw ? LocationsSchema.parse(JSON.parse(snapshot.raw.toString('utf8'))) : { version: 1, locations: {} };
  for (const [source, record] of Object.entries(data.locations)) {
    if (!path.isAbsolute(source) || !path.isAbsolute(record.target) || source.includes('\0') || record.target.includes('\0') ||
        within(root, path.resolve(source)) || within(root, path.resolve(record.target))) throw new Error('来源位置记录无效，未修改旧资料。');
  }
  for (const source of Object.keys(data.observations ?? {})) {
    if (!path.isAbsolute(source) || source.includes('\0') || within(root, path.resolve(source)))
      throw new Error('来源观察记录无效，未修改旧资料。');
  }
  return { snapshot, data };
}

export function projectSourceLocation(entry: Entry, locations: Locations): Entry {
  if (entry.source.type !== 'file' || !entry.source.value || entry.source.convertedBy === 'wiki-version-snapshot') return entry;
  const location = locations.locations[path.resolve(entry.source.value)];
  return location ? { ...entry, source: { ...entry.source, value: location.target } } : entry;
}

export interface SourceLocationPreview {
  wikiPath: string; title: string; from: string; to: string; bytes: number; revision: string;
}

export function canConfirmSourceLocation(wikiRoot: string, entry: Pick<Entry, 'source'>): boolean {
  if (entry.source.type !== 'file' || !entry.source.value || entry.source.convertedBy === 'wiki-version-snapshot') return false;
  try {
    if (within(fs.realpathSync(wikiRoot), canonical(entry.source.value))) return false;
    try { fs.lstatSync(entry.source.value); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  } catch { return false; }
}

/** Explicit location confirmation, not file movement or a same-content merge. */
function prepare(library: LibraryService, wikiPath: string, target: string, safety: SafetyOptions) {
  library.refreshIfStale();
  if (!library.acceptsWikiPath(wikiPath)) throw new Error('资料位置无效。');
  const found = library.list().find(entry => entry.wikiPath === wikiPath);
  if (!found) throw new Error('资料不存在。');
  const raw = readWikiExport(library, wikiPath);
  const source = SourceSchema.parse(parseFrontmatter(raw.content).data.source ?? { type: 'unknown' });
  const entry = { ...found, source };
  if (entry.source.type !== 'file' || !entry.source.value || entry.source.convertedBy === 'wiki-version-snapshot')
    throw new Error('这份资料没有可重新定位的外部原文。');
  const root = fs.realpathSync(library.getWikiRoot());
  const original = path.resolve(entry.source.value);
  const state = readSourceLocations(root);
  if (!state.data.locations[original] && within(root, canonical(original))) throw new Error('受管副本与版本快照不能重新定位。');
  const current = projectSourceLocation(entry, state.data).source.value!;
  // Missing is different from inaccessible, a symlink, or a still-existing copy.
  try { fs.lstatSync(current); throw new Error('原位置仍有文件；不能把另一个副本当作移动，请先核对。'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (!path.isAbsolute(target) || target.includes('\0')) throw new Error('请输入原文新位置的完整路径。');
  let to: string;
  try { to = resolveSafePath(target, 'read', safety); }
  catch (error) {
    if (error instanceof SafetyError) throw new Error('新位置不在已授权目录内，请先在设置中授权该目录，再确认原文位置。');
    throw error;
  }
  if (fs.lstatSync(target).isSymbolicLink()) throw new Error('请选择原文件，不能选择符号链接。');
  if (within(root, to)) throw new Error('请选择资料库之外的原文件。');
  if (path.extname(to).toLowerCase() !== path.extname(original).toLowerCase()) throw new Error('新位置的文件类型与原文不同，请核对。');
  const stat = fs.statSync(to, { bigint: true });
  if (!stat.isFile()) throw new Error('新位置不是普通文件。');
  for (const other of library.list()) {
    if (other.source.type !== 'file' || !other.source.value || path.resolve(other.source.value) === original) continue;
    if (canonical(other.source.value) === to)
      throw new Error('该位置已关联其他资料，不能自动合并。');
  }
  const preview: SourceLocationPreview = { wikiPath, title: entry.title, from: current, to, bytes: Number(stat.size),
    revision: hash(JSON.stringify([wikiPath, hash(raw.content), state.snapshot.raw?.toString('base64'),
      original, current, to, [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].map(String)])) };
  return { state, original, preview };
}

export function previewSourceLocation(library: LibraryService, wikiPath: string, target: string, safety: SafetyOptions): SourceLocationPreview {
  return prepare(library, wikiPath, target, safety).preview;
}

export function confirmSourceLocation(library: LibraryService, input: { wikiPath: string; target: string; revision: string }, safety: SafetyOptions): SourceLocationPreview {
  if (safety.readOnly) throw new Error('只读模式不能确认来源位置。');
  const { state, original, preview } = prepare(library, input.wikiPath, input.target, safety);
  if (input.revision !== preview.revision) throw new Error('文件或位置记录已变化，请重新预览后确认。');
  state.data.locations[original] = { target: preview.to, confirmedAt: new Date().toISOString(), wikiPath: input.wikiPath };
  const observed = sourceFileObservation(preview.to);
  if (observed) (state.data.observations ??= {})[preview.to] = observed.identity;
  const raw = Buffer.from(JSON.stringify(state.data, null, 2));
  if (raw.length > 2 * 1024 * 1024) throw new Error('来源位置记录已超过容量上限，未保存。');
  saveSettingsSnapshot(state.snapshot, raw);
  return preview;
}

/** Metadata only. Birth time prevents treating a recycled inode as the same file. */
export function sourceFileObservation(file: string) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    const parsed = ObservationSchema.safeParse({ dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) });
    if (!parsed.success) return undefined;
    return { identity: parsed.data,
      revision: hash(JSON.stringify([canonical(file), ...[stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)])) };
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

/** Observe existing authorized originals before watching or executing new work. No body reads. */
export function observeSourceLocations(library: LibraryService, safety: SafetyOptions, onlyFile?: string): void {
  if (safety.readOnly) return;
  const entries = library.list(); if (!entries.length) return;
  const root = fs.realpathSync(library.getWikiRoot()), state = readSourceLocations(root);
  const selected = onlyFile ? canonical(onlyFile) : undefined;
  let changed = false;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.source.type !== 'file' || !entry.source.value || entry.source.convertedBy === 'wiki-version-snapshot') continue;
    let file: string;
    try { file = resolveSafePath(entry.source.value, 'read', safety); } catch { continue; }
    if (within(root, file) || seen.has(file) || selected && file !== selected) continue;
    seen.add(file);
    const observed = sourceFileObservation(file); if (!observed) continue;
    const observations = state.data.observations ??= {};
    if (JSON.stringify(observations[file]) === JSON.stringify(observed.identity)) continue;
    observations[file] = observed.identity; changed = true;
  }
  if (!changed) return;
  const raw = Buffer.from(JSON.stringify(state.data, null, 2));
  if (raw.length > 2 * 1024 * 1024) throw new Error('来源观察记录超过容量上限，不能安全启动自动整理。');
  // Automatic observations preserve confirmed positions, but do not create a full
  // historical copy on every new file. User confirmations still retain history.
  saveSettingsSnapshot(state.snapshot, raw, { history: false });
}

export interface SourceLocationReview { wikiPaths: string[]; revision: string }
export function findSourceLocationCandidates(library: LibraryService, file: string,
  knownHashes: readonly { wikiPath: string; hash: string }[] = [], contentHash?: string): SourceLocationReview | undefined {
  const observed = sourceFileObservation(file); if (!observed) return undefined;
  const entries = library.list(); if (!entries.length) return undefined;
  const { data } = readSourceLocations(library.getWikiRoot());
  const hashMatches = new Set(contentHash ? knownHashes.filter(item => item.hash === contentHash).map(item => item.wikiPath) : []);
  const matches = new Set<string>();
  for (const entry of entries) {
    if (!entry.wikiPath || entry.source.type !== 'file' || !entry.source.value || entry.source.convertedBy === 'wiki-version-snapshot') continue;
    try { fs.lstatSync(entry.source.value); continue; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue; }
    const old = data.observations?.[canonical(entry.source.value)];
    const sameFile = old && old.ino !== '0' && old.birthtimeNs !== '0' &&
      old.dev === observed.identity.dev && old.ino === observed.identity.ino && old.birthtimeNs === observed.identity.birthtimeNs;
    if (sameFile || hashMatches.has(entry.wikiPath)) matches.add(entry.wikiPath);
  }
  return matches.size ? { wikiPaths: [...matches].sort(), revision: observed.revision } : undefined;
}

export function confirmedSourceCandidate(library: LibraryService, file: string, allowed: readonly string[]): Entry | undefined {
  const entries = library.findAllBySource({ type: 'file', value: file }).filter(entry => entry.wikiPath && allowed.includes(entry.wikiPath));
  if (entries.length === 1) return entries[0];
  if (!entries.length) return;
  const { data } = readSourceLocations(library.getWikiRoot());
  const preferred = new Set(Object.values(data.locations).filter(item => item.wikiPath && canonical(item.target) === canonical(file)).map(item => item.wikiPath));
  const selected = entries.filter(entry => preferred.has(entry.wikiPath));
  return selected.length === 1 ? selected[0] : undefined;
}
