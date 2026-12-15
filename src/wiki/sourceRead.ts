import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import type { Entry } from './types.js';
import { resolveSafePath, type SafetyOptions } from '../tools/safety.js';
import { parseFrontmatter } from '../frontmatter.js';
import { hasPhysicalPages, sourcePdfPages, type SourcePage } from './sourceAnchor.js';

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.text', '.html', '.htm', '.eml', '.json', '.csv', '.xml', '.log', '.yaml', '.yml', '.rst']);
export function isSourceTextPath(file: string): boolean {
  return TEXT_EXTENSIONS.has(path.extname(file).toLowerCase());
}
export type SourcePreview = {
  available: boolean;
  text: string;
  bytesRead: number;
  truncated: boolean;
  from?: 'source' | 'cache';
  reason?: string;
  /** Local file revision, independent of preview byte budget. No path is exposed. */
  revision?: string;
  pages?: SourcePage[];
};

/** Local-only and bounded; a missing original never invalidates the Wiki. */
export function readEntrySource(entry: Pick<Entry, 'source'>, safety: SafetyOptions, maxBytes = 1024 * 1024): SourcePreview {
  const unavailable = (reason: string): SourcePreview => ({ available: false, text: '', bytesRead: 0, truncated: false, reason });
  if (entry.source.type !== 'file') return unavailable(entry.source.type === 'url'
    ? '此资料保留的是网页链接，可打开来源网页。' : '这份资料没有单独保存的原文，整理后的正文仍可阅读。');
  const candidate = entry.source.cachePath ?? entry.source.value;
  if (!candidate) return unavailable('没有记录原文位置，整理后的正文仍可阅读。');
  try {
    const safe = resolveSafePath(candidate, 'read', safety);
    if (!isSourceTextPath(safety.mapReadPath ? candidate : safe)) return unavailable('此格式暂不支持文字预览，可在原应用中打开。');
    const fd = fs.openSync(safe, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile()) return unavailable('原文位置不是可读取的文件。');
      const budget = Math.max(0, Math.floor(maxBytes));
      const buffer = Buffer.alloc(Math.min(Number(stat.size), budget));
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const revisionOf = (s: fs.BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
      const after = fs.fstatSync(fd, { bigint: true });
      const current = fs.statSync(safe, { bigint: true });
      if (revisionOf(stat) !== revisionOf(after) || revisionOf(stat) !== revisionOf(current)
        || bytesRead !== buffer.length) return unavailable('读取期间原文发生变化，请重新打开。已有 Wiki 不受影响。');
      const revision = createHash('sha256').update(`${safe}\0${revisionOf(stat)}\0${entry.source.convertedBy ?? ''}`).digest('hex');
      if (buffer.subarray(0, bytesRead).includes(0)) return { ...unavailable('原文不是可预览的文本。'), bytesRead };
      const decoder = new StringDecoder('utf8');
      let text = decoder.write(buffer.subarray(0, bytesRead));
      let paginated = Boolean(entry.source.cachePath && hasPhysicalPages(entry.source.convertedBy, entry.source.convertedVersion));
      // A bounded reading preview, not a job integrity check. Keep the captured
      // original's own frontmatter while hiding the outer request receipt.
      if (entry.source.convertedBy === 'wiki-version-snapshot') {
        const parsed = parseFrontmatter(text);
        if (!parsed.data.pithWikiVersion || !parsed.data.pithWikiVersion.contentHash) return { ...unavailable('原文快照信息不完整，已有 Wiki 不受影响。'), bytesRead };
        paginated = parsed.data.pithWikiVersion.textFormat === 'pdf-pages-v2';
        text = parsed.content;
      } else if (entry.source.value) {
        // Compare logical paths too: the original may now be missing or outside
        // the current read grant while its retained local copy remains readable.
        const roots = new Set([path.resolve(safety.wikiRoot)]);
        try { roots.add(fs.realpathSync(safety.wikiRoot)); } catch { /* original root may be offline */ }
        let value = path.resolve(safety.workspaceRoot, entry.source.value);
        if (safety.mapReadPath) { try { value = safety.mapReadPath(entry.source.value); } catch { /* only the saved cache may remain */ } }
        if ([...roots].some(root => /^\.sources\/(?:weread|lark)\//.test(path.relative(root, value).split(path.sep).join('/')))) {
          const parsed = parseFrontmatter(text);
          if (parsed.data.format === 'pith-weread-notes' || parsed.data.format === 'pith-lark-document') text = parsed.content;
        }
      }
      const pages = paginated ? sourcePdfPages(text) : undefined;
      return { available: true, text, bytesRead, revision, ...(pages ? { pages } : {}),
        truncated: stat.size > bytesRead, from: entry.source.cachePath ? 'cache' : 'source' };
    } finally { fs.closeSync(fd); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return unavailable(code === 'ENOENT'
      ? '原文或保留的转换文本已缺失，已有 Wiki 仍可阅读。'
      : '原文暂不可读取，可能未授权或文件不可用。已有 Wiki 不受影响。');
  }
}
