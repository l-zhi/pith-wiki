import fs from 'node:fs';
import path from 'node:path';
import type { LibraryService } from './library.js';

const LIMIT = 8 * 1024 * 1024;
export interface WikiExport { fileName: string; content: string; bytes: number }
export function fileRevision(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

/** Export the physical Markdown, including unknown metadata; never reconstruct it from an Entry. */
export function readWikiExport(library: LibraryService, wikiPath: string): WikiExport {
  if (typeof wikiPath !== 'string' || !library.acceptsWikiPath(wikiPath)) throw new Error('此文件不属于可导出的资料。');
  const { raw, fileName } = readLibraryFile(library, wikiPath);
  // ignoreBOM preserves a UTF-8 BOM so exported bytes round-trip.
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  if (content.includes('\0')) throw new Error('此文件不是可导出的 Markdown 文本。');
  return { fileName, content, bytes: raw.length };
}

/** Bounded physical snapshot shared by Wiki exports and non-Wiki output previews. */
export function readLibraryFile(library: LibraryService, wikiPath: string, maxBytes = LIMIT) {
  const file = resolveLibraryFile(library, wikiPath);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > Math.min(LIMIT, maxBytes)) throw new Error('预览支持不超过 8 MB 的普通文件；较大的输出仍可导出副本。');
    const buffer = Buffer.alloc(Number(before.size) + 1); let count = 0;
    while (count < buffer.length) {
      const n = fs.readSync(fd, buffer, count, buffer.length - count, null); if (!n) break; count += n;
    }
    if (count !== Number(before.size) || fileRevision(before) !== fileRevision(fs.fstatSync(fd, { bigint: true }))
      || fileRevision(before) !== fileRevision(fs.lstatSync(file, { bigint: true }))) throw new Error('读取期间资料发生变化，请重新预览。');
    const raw = buffer.subarray(0, count);
    return { fileName: path.basename(wikiPath), raw, updated: new Date(Number(before.mtimeMs)).toISOString() };
  } finally { fs.closeSync(fd); }
}

export function resolveLibraryFile(library: LibraryService, wikiPath: string): string {
  if (!library.acceptsFilePath(wikiPath)) throw new Error('此文件不属于可读取的资料。');
  const root = fs.realpathSync(library.getWikiRoot());
  let file = root;
  for (const part of wikiPath.split('/')) {
    file = path.join(file, part);
    if (fs.lstatSync(file).isSymbolicLink() || fs.realpathSync(file) !== file) throw new Error('资料位置已变化，请重新选择。');
  }
  if (!fs.lstatSync(file).isFile()) throw new Error('请选择普通文件。');
  library.assertReadablePath(file);
  return file;
}
