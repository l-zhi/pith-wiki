import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { listOutputFiles, readOutputFile, statOutputFile, outputText, searchOutputFiles, outputPathFromAbsolute } from '../src/wiki/outputFiles.js';

let root: string, library: LibraryService;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-output-files-')));
  library = new LibraryService(root, { persist: false, ignoredDirs: [path.join(root, 'results/transcripts')] });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const put = (name: string, bytes: string | Buffer) => {
  const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return file;
};

it('discovers existing mixed output formats by metadata alone without indexing or changing any file', () => {
  const names = ['results/report.html', 'results/plain.txt', 'results/nested/data.json', 'results/folder.md/table.csv', 'results/wiki.md', 'results/README'];
  for (const name of names) put(name, `content ${name}\r\n`);
  const before = new Map(names.map(name => [name, fs.readFileSync(path.join(root, name))]));
  const read = vi.spyOn(fs, 'readFileSync');
  const found = listOutputFiles(library, 'results');
  expect(found.warnings).toEqual([]); expect(found.files.map(f => f.path).sort()).toEqual(names.sort());
  expect(found.files.find(f => f.name === 'table.csv')).toMatchObject({ subpath: 'folder.md', extension: 'CSV' });
  expect(read).not.toHaveBeenCalled(); read.mockRestore();
  expect(fs.existsSync(path.join(root, '.index.json'))).toBe(false);
  // Readonly enumeration also works with a fresh service, without importing old output.
  expect(listOutputFiles(new LibraryService(root, { persist: false }), 'results').files).toEqual(found.files);
  for (const [name, bytes] of before) expect(fs.readFileSync(path.join(root, name))).toEqual(bytes);
});

it('keeps transcripts, hidden caches, staged files and other collections out of outputs', () => {
  for (const file of ['results/ok.html', 'results/transcripts/history.jsonl', 'results/.cache/converted.txt',
    'results/report.html.123.tmp', 'work/private.txt']) put(file, 'data');
  expect(listOutputFiles(library, 'results').files.map(f => f.path)).toEqual(['results/ok.html']);
  for (const file of ['results/transcripts/history.jsonl', 'results/.cache/converted.txt', 'results/report.html.123.tmp',
    '../private.txt', 'work/private.txt', 'results/../work/private.txt', '/results/ok.html'])
    expect(() => readOutputFile(library, 'results', file)).toThrow();
});

it('does not follow linked files or directories, including an aliased output collection', () => {
  put('work/secret.html', 'secret'); put('results/ok.html', 'ok');
  fs.symlinkSync(path.join(root, 'work/secret.html'), path.join(root, 'results/link.html'));
  fs.symlinkSync(path.join(root, 'work'), path.join(root, 'results/nested'));
  fs.symlinkSync(path.join(root, 'work'), path.join(root, 'alias'));
  expect(listOutputFiles(library, 'results')).toMatchObject({ files: [{ path: 'results/ok.html' }], warnings: expect.arrayContaining([expect.stringContaining('符号链接')]) });
  expect(listOutputFiles(library, 'alias').files).toEqual([]);
  for (const file of ['results/link.html', 'results/nested/secret.html']) expect(() => statOutputFile(library, 'results', file)).toThrow();
  expect(() => readOutputFile(library, 'alias', 'alias/secret.html')).toThrow();
});

it('preserves complete text and binary snapshots and never interprets HTML or SVG', () => {
  for (const [name, raw] of [
    ['page.html', Buffer.from('\uFEFF<script>throw 1</script>\r\n')],
    ['drawing.svg', Buffer.from('<svg onload="run()"><script>run()</script></svg>')],
    ['archive.bin', Buffer.from([0xff, 0, 1, 0x80])],
    ['empty.txt', Buffer.alloc(0)],
  ] as const) {
    const file = put(`results/${name}`, raw);
    expect(readOutputFile(library, 'results', `results/${name}`).raw).toEqual(raw);
    expect(fs.readFileSync(file)).toEqual(raw);
  }
  expect(outputText(readOutputFile(library, 'results', 'results/page.html').raw)).toBe('\uFEFF<script>throw 1</script>\r\n');
  expect(outputText(Buffer.from([0xff, 0]))).toBeUndefined();
  expect(outputText(Buffer.from(''))).toBe('');
});

it('lists oversized files but refuses to return partial exports and rejects non-files', () => {
  const file = put('results/large.dat', ''); fs.truncateSync(file, 8 * 1024 * 1024 + 1);
  expect(statOutputFile(library, 'results', 'results/large.dat').bytes).toBe(8 * 1024 * 1024 + 1);
  expect(() => readOutputFile(library, 'results', 'results/large.dat')).toThrow('8 MB');
  fs.mkdirSync(path.join(root, 'results/directory.html'));
  expect(() => readOutputFile(library, 'results', 'results/directory.html')).toThrow();
});

it('rejects replacement during a read without changing either version', () => {
  const file = put('results/report.csv', 'first'); const read = fs.readSync.bind(fs);
  vi.spyOn(fs, 'readSync').mockImplementationOnce(((...args: Parameters<typeof fs.readSync>) => {
    const n = read(...args); fs.renameSync(file, file + '.old'); fs.writeFileSync(file, 'second'); return n;
  }) as typeof fs.readSync);
  expect(() => readOutputFile(library, 'results', 'results/report.csv')).toThrow('变化');
  expect(fs.readFileSync(file, 'utf8')).toBe('second'); expect(fs.readFileSync(file + '.old', 'utf8')).toBe('first');
});

it('supports a missing output directory and rejects an invalid collection', () => {
  expect(listOutputFiles(library, 'results')).toEqual({ files: [], warnings: [] });
  expect(() => listOutputFiles(library, '../elsewhere')).toThrow();
});

it('searches output text and filenames within a bounded budget, reporting binary and oversized omissions', () => {
  put('results/page.html', '<p>唯一的星河词</p>'); put('results/archive.bin', Buffer.from([0, 0xff]));
  const files = listOutputFiles(library, 'results').files;
  const result = searchOutputFiles(library, 'results', files, '星河词');
  expect(result.hits.map(hit => hit.file.path)).toEqual(['results/page.html']); expect(result.unsearched).toBe(1);
  expect(result.hits[0].snippet).toContain('星河词');
  const read = vi.spyOn(fs, 'readSync');
  expect(searchOutputFiles(library, 'results', files, 'archive', 0).hits.map(hit => hit.file.path)).toEqual(['results/archive.bin']);
  expect(searchOutputFiles(library, 'results', files, '星河词', 0)).toEqual({ hits: [], unsearched: 2 });
  expect(read).not.toHaveBeenCalled();
});

it('checks current size against the search budget when a file grows after listing', () => {
  const file = put('results/growing.txt', 'x'); const files = listOutputFiles(library, 'results').files;
  fs.writeFileSync(file, 'unsearched '.repeat(100)); const read = vi.spyOn(fs, 'readSync');
  expect(searchOutputFiles(library, 'results', files, 'unsearched', 10)).toEqual({ hits: [], unsearched: 1 });
  expect(read).not.toHaveBeenCalled();
});

it('resolves chat output paths under the configured directory without accepting other files or symlinks', () => {
  const file = put('results/nested/report.html', 'report'); put('work/secret.html', 'secret');
  fs.symlinkSync(file, path.join(root, 'results/alias.html'));
  expect(outputPathFromAbsolute(library, 'results', file)).toBe('results/nested/report.html');
  for (const target of ['nested/report.html', path.join(root, 'work/secret.html'), path.join(root, 'results/alias.html')])
    expect(() => outputPathFromAbsolute(library, 'results', target)).toThrow();
});

it('excludes transcripts when root and exclusion use different aliases before their directories exist', () => {
  fs.mkdirSync(path.join(root, 'real')); fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'));
  const logical = path.join(root, 'alias/wiki'), physical = path.join(root, 'real/wiki');
  const aliased = new LibraryService(logical, { persist: false, ignoredDirs: [path.join(physical, 'results/transcripts')] });
  fs.mkdirSync(path.join(logical, 'results/transcripts'), { recursive: true });
  fs.writeFileSync(path.join(logical, 'results/transcripts/chat.md'), '# Private transcript');
  fs.writeFileSync(path.join(logical, 'results/transcripts/chat.txt'), 'Private transcript');
  fs.writeFileSync(path.join(logical, 'results/report.html'), '<p>Report</p>');
  expect(listOutputFiles(aliased, 'results').files.map(file => file.path)).toEqual(['results/report.html']);
  expect(aliased.list()).toEqual([]);
  expect(() => readOutputFile(aliased, 'results', 'results/transcripts/chat.txt')).toThrow();
  expect(outputPathFromAbsolute(aliased, 'results', path.join(physical, 'results/report.html'))).toBe('results/report.html');
});
