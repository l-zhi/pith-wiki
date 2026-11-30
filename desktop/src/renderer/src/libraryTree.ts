/**
 * 中栏文件夹浏览器的纯逻辑：把一个集合的扁平条目列表，按来源浏览路径
 * 折成「直接子目录 + 直属条目」两组。段级比较（非字符串前缀），所以 `2024`
 * 不会误吞 `20240`。
 */
import type { EntrySummary } from '../../shared/protocol';

export interface FolderRow {
  name: string;
  /** Identity segment; source roots keep the full path even when labels are shortened. */
  segment: string;
  /** 该子目录子树下的条目总数（含更深层）。 */
  count: number;
}

export interface FolderView {
  /** 当前层的直接子目录，按名排序。 */
  folders: FolderRow[];
  /** 直属当前浏览层的条目，保持传入顺序。 */
  atLevel: EntrySummary[];
}

function sourceRoot(segment?: string): boolean {
  return Boolean(segment && /^(\/|[a-z]:[\\/]|\\\\)/i.test(segment));
}

function entryBrowseRoot(entry: EntrySummary): string[] | undefined {
  if (entry.browseRoot) return entry.browseRoot;
  // A hot-updated renderer can still receive the old engine's directory DTO.
  // Only infer the collection boundary when it is explicitly present in the
  // source path. Never flatten arbitrary common child folders or Wiki subpaths.
  const segments = entry.browsePath;
  return segments && sourceRoot(segments[0]) && segments[1] === entry.collection
    ? segments.slice(0, 2) : undefined;
}

export function collectionBrowseRoot(entries: EntrySummary[]): string[] | undefined {
  const roots = new Map<string, string[]>();
  for (const entry of entries) {
    const first = entry.browsePath?.[0];
    const root = entryBrowseRoot(entry) ?? (first && sourceRoot(first) ? [first] : undefined);
    if (root) roots.set(JSON.stringify(root), root);
  }
  if (roots.size !== 1) return undefined;
  const root = [...roots.values()][0];
  return entries.some(entry => JSON.stringify(entryBrowseRoot(entry)) === JSON.stringify(root)) ? root : undefined;
}

export function browserPath(entry: EntrySummary, root?: string[]): string[] {
  const segments = entry.browsePath ?? (entry.subpath ? entry.subpath.split('/') : []);
  return root && entryBrowseRoot(entry) && root.every((segment, i) => segments[i] === segment)
    ? segments.slice(root.length) : segments;
}

/** The entire visible folder subtree, using source paths rather than Wiki storage paths. */
export function folderEntries(entries: EntrySummary[], path: string[]): EntrySummary[] {
  const root = collectionBrowseRoot(entries);
  return entries.filter(entry => {
    const segments = browserPath(entry, root);
    return path.every((segment, index) => segments[index] === segment);
  });
}

export function folderLabel(segment: string): string {
  const service = segment.replaceAll('\\', '/').match(/\/\.sources\/(lark|weread|mcp)$/)?.[1];
  if (service) return { lark: '飞书', weread: '微信读书', mcp: 'MCP' }[service]!;
  return segment.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? segment;
}

/** Sort output reports by their content date; old reports may only name the date. */
export function sortOutputReports(entries: EntrySummary[]): EntrySummary[] {
  const dateKey = (value?: string): string => {
    const match = value?.match(/(?:^|\D)(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})(?!\d)/);
    if (!match) return '';
    const key = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
    const parsed = new Date(`${key}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === key ? key : '';
  };
  // Decorate once, keeping equal/undated reports in their existing order.
  return entries.map(entry => ({ entry, date: dateKey(entry.date) || dateKey(entry.title)
    || dateKey(entry.wikiPath?.replaceAll('\\', '/').split('/').at(-1)) }))
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(({ entry }) => entry);
}

/** 计算 `path` 层的文件夹视图。path=[] 表示集合根。 */
export function folderView(entries: EntrySummary[], path: string[]): FolderView {
  const counts = new Map<string, number>();
  const atLevel: EntrySummary[] = [];
  const root = collectionBrowseRoot(entries);
  for (const e of entries) {
    const segs = browserPath(e, root);
    let under = true;
    for (let i = 0; i < path.length; i++) {
      if (segs[i] !== path[i]) {
        under = false;
        break;
      }
    }
    if (!under) continue;
    if (segs.length === path.length) atLevel.push(e);
    else {
      const seg = segs[path.length];
      counts.set(seg, (counts.get(seg) ?? 0) + 1);
    }
  }
  const folders = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([segment, count]) => ({ name: folderLabel(segment), segment, count }));
  for (const folder of folders) {
    if (folders.some(other => other.segment !== folder.segment && folderLabel(other.segment) === folderLabel(folder.segment))) folder.name = folder.segment;
  }
  return { folders, atLevel };
}
