import type { Entry } from '@core/wiki/types.js';
import type { LibraryService } from '@core/wiki/library.js';
import type { SafetyOptions } from '@core/tools/safety.js';
import { readEntrySource } from '@core/wiki/sourceRead.js';
import path from 'node:path';
import type { Config } from '@core/config.js';
import { collectTagFacets, matchesTagFilter } from '../shared/libraryTagFilters.js';
export { readEntrySource } from '@core/wiki/sourceRead.js';

/** Display-only source hierarchy. Never stat old volumes or rewrite Wiki identity. */
export function sourceDirectory(entry: { collection: string; subpath?: string; source: { type: string; value?: string } },
  config: Pick<Config, 'wikiRoot' | 'workspaceRoot' | 'digestCollection' | 'additionalReadPaths'> & {
    watchDirs: { path: string; collection?: string; collectionFromSubdir?: boolean; subdirAlias?: Record<string, string>; fallbackCollection?: string }[];
  }): { browsePath: string[]; browseRoot?: string[]; sourcePath?: string; sourceExtension?: string } {
  const fallback = { browsePath: entry.subpath?.split('/').filter(Boolean) ?? [] };
  if (entry.collection === config.digestCollection || entry.source.type !== 'file' || !entry.source.value || entry.source.value.includes('\0')) return fallback;
  const windows = (value: string) => /^[a-z]:[\\/]|^\\\\/i.test(value);
  const paths = windows(entry.source.value) || windows(config.workspaceRoot) ? path.win32 : path.posix;
  const file = paths.resolve(config.workspaceRoot, entry.source.value);
  const within = (root: string) => {
    const relative = paths.relative(root, file);
    return relative && relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative);
  };
  const wiki = paths.resolve(config.wikiRoot);
  const relativeWiki = paths.relative(wiki, file).split(paths.sep);
  // Manually imported files belong directly to their collection. Hide the private copy's hash.
  if (relativeWiki[0] === '.sources' && relativeWiki[1] === 'local' && relativeWiki.length === 4) {
    return { ...fallback, sourceExtension: paths.extname(file).slice(1).toUpperCase() };
  }
  // Imported service copies keep a human-sized service root, not binding/hash folders.
  if (relativeWiki[0] === '.sources' && ['lark', 'weread', 'mcp'].includes(relativeWiki[1]) && relativeWiki.length >= 4) {
    return { browsePath: [paths.join(wiki, '.sources', relativeWiki[1])], sourceExtension: 'MD' };
  }
  // A collection already represents its configured source directory. Keep its
  // physical prefix for disambiguation, but let the browser start below it.
  const watched = config.watchDirs.filter(item => windows(item.path) === (paths === path.win32))
    .map(item => ({ ...item, path: paths.resolve(item.path) })).filter(item => within(item.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (watched) {
    const relative = paths.relative(watched.path, file).split(paths.sep);
    let browseRoot: string[] | undefined;
    if (watched.collection === entry.collection) browseRoot = [watched.path];
    else if (!watched.collection && watched.collectionFromSubdir) {
      if (relative.length > 1 && (watched.subdirAlias?.[relative[0]] ?? relative[0]) === entry.collection)
        browseRoot = [watched.path, relative[0]];
      else if (watched.fallbackCollection === entry.collection) browseRoot = [watched.path];
    }
    if (browseRoot) return { browsePath: [watched.path, ...relative.slice(0, -1)], browseRoot, sourcePath: file,
      sourceExtension: paths.extname(file).slice(1).toUpperCase() || undefined };
  }
  const roots = [...config.watchDirs.map(item => item.path), ...config.additionalReadPaths, config.workspaceRoot]
    .filter(root => windows(root) === (paths === path.win32)).map(root => paths.resolve(root))
    .filter(within).sort((a, b) => b.length - a.length || a.localeCompare(b));
  const root = roots[0] ?? paths.dirname(file);
  const relative = paths.relative(root, file).split(paths.sep);
  return { browsePath: [root, ...relative.slice(0, -1)], sourcePath: file,
    sourceExtension: paths.extname(file).slice(1).toUpperCase() || undefined };
}

export interface LibrarySearchOptions {
  query: string;
  collection?: string;
  tag?: string;
  tags?: string[];
  untagged?: boolean;
  sourceType?: string;
  includeOriginals?: boolean;
  offset?: number;
}

/** Validate the IPC payload before scanning. Preserve exact tag spelling. */
export function normalizeLibrarySearch(options: LibrarySearchOptions) {
  if (typeof options.query !== 'string' || options.query.length > 500) throw new Error('搜索关键词过长。');
  const validTag = (tag: unknown): tag is string => typeof tag === 'string' && !!tag.trim() && tag.length <= 500 && !tag.includes('\0');
  if (options.tag !== undefined && !validTag(options.tag) || options.tags !== undefined &&
      (!Array.isArray(options.tags) || options.tags.length > 50 || !options.tags.every(validTag))) throw new Error('标签筛选条件无效。');
  const tags = [...new Set([...(options.tags ?? []), ...(options.tag ? [options.tag] : [])])];
  if (tags.length > 50 || options.untagged !== undefined && typeof options.untagged !== 'boolean' || options.untagged && tags.length)
    throw new Error('标签筛选条件无效。');
  if (options.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) throw new Error('搜索位置无效。');
  for (const value of [options.collection, options.sourceType])
    if (value !== undefined && (typeof value !== 'string' || value.length > 500 || value.includes('\0'))) throw new Error('搜索范围无效。');
  if (options.includeOriginals !== undefined && typeof options.includeOriginals !== 'boolean') throw new Error('搜索范围无效。');
  return { ...options, tags, untagged: options.untagged ?? false, offset: options.offset ?? 0 };
}

export function isRecentLibrarySearch(options: LibrarySearchOptions): boolean {
  return !options.query.trim() && !options.tag && !options.tags?.length && !options.untagged && !options.sourceType;
}

/** Full query/scope candidates; callers merge source/output projections before
 * applying tag facets and the display page. No additional persisted index. */
export function searchLibraryCandidates(library: LibraryService, options: LibrarySearchOptions, safety: SafetyOptions) {
  const needle = options.query.trim().toLocaleLowerCase();
  const hits: { entry: Entry; snippet: string; matchedIn: 'wiki' | 'source'; score: number }[] = [];
  let sourceUnavailable = 0, sourceTruncated = 0, remaining = 32 * 1024 * 1024;
  library.refreshIfStale();
  const entries = library.list(options.collection).filter(e => !options.sourceType || e.source.type === options.sourceType);
  if (!needle) {
    entries.sort((a, b) => (b.ingestedAt ?? b.updated).localeCompare(a.ingestedAt ?? a.updated));
    return { hits: entries.map(entry => ({ entry, snippet: entry.summary.slice(0, 160), matchedIn: 'wiki' as const, score: 0 })),
      total: entries.length, sourceUnavailable, sourceTruncated };
  }
  for (const entry of entries) {
    const wiki = [entry.title, entry.tags.join(' '), entry.summary, entry.content].join('\n');
    let matchedIn: 'wiki' | 'source' = 'wiki';
    let body = wiki;
    let position = body.toLocaleLowerCase().indexOf(needle);
    if (position < 0 && options.includeOriginals !== false && entry.source.type === 'file') {
      if (remaining <= 0) sourceTruncated++;
      else {
        const source = readEntrySource(entry, safety, Math.min(2 * 1024 * 1024, remaining));
        remaining -= source.bytesRead;
        if (!source.available) sourceUnavailable++;
        else {
          if (source.truncated) sourceTruncated++;
          body = source.text;
          position = body.toLocaleLowerCase().indexOf(needle);
          matchedIn = 'source';
        }
      }
    }
    if (position < 0) continue;
    const start = Math.max(0, position - 50);
    hits.push({ entry, matchedIn,
      snippet: (start ? '…' : '') + body.slice(start, position + needle.length + 110).replace(/\s+/g, ' '),
      score: entry.title.toLocaleLowerCase().includes(needle) ? 3 : matchedIn === 'wiki' ? 2 : 1 });
  }
  hits.sort((a, b) => b.score - a.score || (b.entry.ingestedAt ?? b.entry.updated).localeCompare(a.entry.ingestedAt ?? a.entry.updated));
  return { hits, total: hits.length, sourceUnavailable, sourceTruncated };
}

/** Standalone Wiki search keeps the same page contract as the mixed desktop view. */
export function searchLibrary(library: LibraryService, options: LibrarySearchOptions, safety: SafetyOptions) {
  const normalized = normalizeLibrarySearch(options);
  const result = searchLibraryCandidates(library, normalized, safety);
  const hits = result.hits.filter(hit => matchesTagFilter(hit.entry.tags, normalized.tags, normalized.untagged));
  const limit = isRecentLibrarySearch(normalized) ? 10 : 100;
  return { ...result, hits: hits.slice(normalized.offset, normalized.offset + limit), total: hits.length,
    ...collectTagFacets(result.hits.map(hit => hit.entry), normalized.tags, normalized.untagged) };
}
