import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { readWikiExport } from '../src/wiki/export.js';

let root: string, library: LibraryService;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-wiki-export-')));
  library = new LibraryService(path.join(root, 'wiki'), { persist: false, ignoredDirs: [path.join(root, 'wiki/reports/transcripts')] });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
function put(name: string, content: string | Buffer) {
  const file = path.join(library.getWikiRoot(), name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file;
}

it('exports exact legacy bytes including BOM, CRLF, unknown fields and final whitespace', () => {
  const raw = Buffer.from('\uFEFF---\r\nid: same\r\ncustom: [old, unknown]\r\n---\r\n# 旧正文 🌱\r\n\r\n');
  const file = put('work/nested/旧文件.md', raw); const before = fs.statSync(file);
  const result = readWikiExport(library, 'work/nested/旧文件.md');
  expect(result.fileName).toBe('旧文件.md'); expect(result.bytes).toBe(raw.length);
  expect(Buffer.from(result.content)).toEqual(raw); expect(fs.readFileSync(file)).toEqual(raw);
  expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
});

it('selects the physical file even for duplicate or legacy invalid IDs and permits custom output collections', () => {
  put('work/one.md', '---\nid: Same ID\n---\nfirst'); put('reports/one.md', '---\nid: Same ID\n---\nsecond');
  expect(readWikiExport(library, 'reports/one.md').content).toContain('second');
  expect(readWikiExport(library, 'work/one.md').content).toContain('first');
});

it('rejects path escape, hidden files, excluded transcripts, directories and symbolic links', () => {
  put('work/ok.md', 'safe'); const outside = path.join(root, 'outside.md'); fs.writeFileSync(outside, 'private');
  put('reports/transcripts/session.md', 'not an output');
  fs.symlinkSync(outside, path.join(library.getWikiRoot(), 'work/link.md'));
  fs.symlinkSync(root, path.join(library.getWikiRoot(), 'alias'));
  fs.mkdirSync(path.join(library.getWikiRoot(), 'work/directory.md'));
  for (const target of ['../outside.md', outside, 'work/link.md', 'alias/outside.md', 'work/.hidden.md',
    'reports/transcripts/session.md', 'work/directory.md', 'work/../work/ok.md'])
    expect(() => readWikiExport(library, target)).toThrow();
  expect(fs.readFileSync(outside, 'utf8')).toBe('private');
});

it('rejects oversized, invalid UTF-8 and binary files without exporting truncated content', () => {
  const big = put('work/big.md', ''); fs.truncateSync(big, 8 * 1024 * 1024 + 1);
  put('work/binary.md', Buffer.from([65, 0, 66])); put('work/invalid.md', Buffer.from([0xff]));
  for (const name of ['big', 'binary', 'invalid']) expect(() => readWikiExport(library, `work/${name}.md`)).toThrow();
});

it('detects replacement while reading rather than exporting a mixed snapshot', () => {
  const file = put('work/change.md', 'before'); const read = fs.readSync.bind(fs);
  vi.spyOn(fs, 'readSync').mockImplementationOnce(((...args: Parameters<typeof fs.readSync>) => {
    const count = read(...args); fs.writeFileSync(file + '.tmp', 'after!'); fs.renameSync(file + '.tmp', file); return count;
  }) as typeof fs.readSync);
  expect(() => readWikiExport(library, 'work/change.md')).toThrow('变化');
});
