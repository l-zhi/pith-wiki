import fs from 'node:fs';
import path from 'node:path';
import type { LibraryService } from './library.js';
import { fileRevision, readLibraryFile, resolveLibraryFile } from './export.js';
import { configuredOutputRoot } from '../schedule/output.js';
import { SourceAccessDeniedError } from './sourceAccess.js';

export interface OutputFile {
  path: string; name: string; subpath: string; bytes: number; updated: string; extension: string;
}

function readable(library: LibraryService, file: OutputFile): boolean {
  try { library.assertReadablePath(path.join(library.getWikiRoot(), file.path)); return true; }
  catch (error) { if (error instanceof SourceAccessDeniedError) return false; throw error; }
}

export function acceptsOutputFile(library: LibraryService, collection: string, file: string): boolean {
  configuredOutputRoot(library.getWikiRoot(), collection);
  return library.acceptsFilePath(file) && file.split('/')[0] === collection && !file.endsWith('.tmp');
}

/** Files are already the durable output registry. Enumerate metadata only, no backfill or indexing. */
export function listOutputFiles(library: LibraryService, collection: string) {
  const files: OutputFile[] = [], warnings: string[] = [];
  const base = configuredOutputRoot(library.getWikiRoot(), collection);
  if (!library.acceptsFilePath(`${collection}/_`)) return { files, warnings };
  let root: string;
  try { root = fs.realpathSync(library.getWikiRoot()); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { files, warnings }; throw error; }
  const pending = [collection]; let inspected = 0;
  while (pending.length) {
    const relative = pending.pop()!, directory = path.join(root, relative);
    try {
      if (fs.lstatSync(directory).isSymbolicLink() || fs.realpathSync(directory) !== directory) {
        warnings.push(`${relative}：未跟随符号链接。`); continue;
      }
      const names = fs.readdirSync(directory, { withFileTypes: true });
      for (const child of names) {
        if (++inspected > 100000) return { files: files.filter(file => readable(library, file)), warnings: [...warnings, '输出目录超过本次扫描上限，列表可能不完整。'] };
        const relativePath = `${relative}/${child.name}`;
        if (!acceptsOutputFile(library, collection, relativePath)) continue;
        if (child.isSymbolicLink()) { warnings.push(`${relativePath}：未跟随符号链接。`); continue; }
        if (child.isDirectory()) {
          if (library.acceptsFilePath(`${relativePath}/_`)) pending.push(relativePath);
        } else if (child.isFile()) {
          const file = path.join(root, relativePath), stat = fs.lstatSync(file);
          if (!stat.isFile() || fs.realpathSync(file) !== file) { warnings.push(`${relativePath}：位置已变化。`); continue; }
          files.push({ path: relativePath, name: child.name, subpath: relative.split('/').slice(1).join('/'),
            extension: path.extname(child.name).slice(1).toUpperCase(), bytes: stat.size, updated: stat.mtime.toISOString() });
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || directory !== path.join(root, path.basename(base)))
        warnings.push(`${relative}：${(error as Error).message}`);
    }
  }
  return { files: files.filter(file => readable(library, file)).sort((a, b) => b.updated.localeCompare(a.updated) || a.path.localeCompare(b.path)), warnings };
}

export function readOutputFile(library: LibraryService, collection: string, file: string, maxBytes?: number) {
  if (!acceptsOutputFile(library, collection, file)) throw new Error('请从输出列表选择具体文件。');
  return readLibraryFile(library, file, maxBytes);
}

/** Main-owned export uses this identity, never a renderer-supplied absolute path. */
export function outputExportSource(library: LibraryService, collection: string, wikiPath: string, expectedRevision?: string) {
  if (!acceptsOutputFile(library, collection, wikiPath)) throw new Error('请从输出列表选择具体文件。');
  const file = resolveLibraryFile(library, wikiPath), stat = fs.lstatSync(file, { bigint: true });
  const revision = fileRevision(stat);
  if (!stat.isFile() || stat.size > Number.MAX_SAFE_INTEGER || (expectedRevision !== undefined && expectedRevision !== revision))
    throw new Error('输出文件已变化，请重新打开导出。');
  return { file, fileName: path.basename(file), revision, bytes: Number(stat.size) };
}

export function statOutputFile(library: LibraryService, collection: string, file: string): OutputFile {
  if (!acceptsOutputFile(library, collection, file)) throw new Error('请从输出列表选择具体文件。');
  const absolute = resolveLibraryFile(library, file), stat = fs.lstatSync(absolute);
  if (!stat.isFile()) throw new Error('输出文件已变化，请重新选择。');
  return { path: file, name: path.basename(file), subpath: file.split('/').slice(1, -1).join('/'),
    bytes: stat.size, updated: stat.mtime.toISOString(), extension: path.extname(file).slice(1).toUpperCase() };
}

export function outputPathFromAbsolute(library: LibraryService, collection: string, absolute: string): string {
  if (typeof absolute !== 'string' || !path.isAbsolute(absolute) || absolute.includes('\0')) throw new Error('输出路径无效。');
  // Accept the configured root and its system alias (e.g. macOS /var → /private/var),
  // while still rejecting symlinks within the output tree through statOutputFile.
  for (const root of [path.resolve(library.getWikiRoot()), fs.realpathSync(library.getWikiRoot())]) {
    const relative = path.relative(root, absolute).split(path.sep).join('/');
    if (acceptsOutputFile(library, collection, relative)) { statOutputFile(library, collection, relative); return relative; }
  }
  throw new Error('此文件不在当前输出目录中，可在文件管理器中查看原位置。');
}

export function outputText(raw: Buffer): string | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    return text.includes('\0') ? undefined : text;
  } catch { return undefined; }
}

/** Raster-only previews. Content signatures select the MIME type, never a filename.
 * HTML/SVG remain inert text. The browser reports corrupt raster data on decode.
 * Callers first take the bounded, path-checked readOutputFile snapshot.
 */
export function outputImageDataUrl(raw: Buffer): string | undefined {
  let mime: string | undefined;
  if (raw.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mime = 'image/png';
  else if (raw.length >= 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff) mime = 'image/jpeg';
  return mime ? `data:${mime};base64,${raw.toString('base64')}` : undefined;
}

/** Search output filenames and readable text, without converting them into Wiki entries. */
export function searchOutputFiles(library: LibraryService, collection: string, files: OutputFile[], query: string,
  maxBytes = 32 * 1024 * 1024, includeOriginals = true) {
  const needle = query.trim().toLocaleLowerCase();
  const hits: Array<{ file: OutputFile; snippet: string; score: number }> = [];
  let unsearched = 0, remaining = maxBytes, reads = 0;

  for (const file of files) {
    if (!readable(library, file)) continue;
    if (file.name.toLocaleLowerCase().includes(needle)) { hits.push({ file, snippet: file.name, score: 3 }); continue; }
    if (!includeOriginals) continue;
    if (reads >= 1000 || file.bytes > remaining || file.bytes > 8 * 1024 * 1024) { unsearched++; continue; }
    reads++;
    // Charge the attempted metadata size too, so repeated failures cannot evade the budget.
    const budget = remaining; remaining -= file.bytes;
    try {
      const snapshot = readOutputFile(library, collection, file.path, budget);
      remaining -= Math.max(0, snapshot.raw.length - file.bytes);
      const text = outputText(snapshot.raw);
      if (text === undefined) { unsearched++; continue; }
      const position = text.toLocaleLowerCase().indexOf(needle);
      if (position < 0) continue;
      const start = Math.max(0, position - 50);
      hits.push({ file, score: 1, snippet: (start ? '…' : '') + text.slice(start, position + needle.length + 110).replace(/\s+/g, ' ') });
    } catch { unsearched++; }
  }
  return { hits, unsearched };
}
