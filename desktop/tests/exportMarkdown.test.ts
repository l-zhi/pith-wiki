import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validateMarkdownExport, writeMarkdownExport, validateFileExport, writeFileExport } from '../src/main/exportMarkdown.js';

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-export-file-'))); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const input = { fileName: 'copy.md', content: '\uFEFF---\r\ncustom: old\r\n---\r\n中文正文\r\n' };

it.each([
  ['report.html', Buffer.from('\uFEFF<script>not executed</script>\r\n')],
  ['archive.bin', Buffer.from([0xff, 0, 0x80, 1])],
  ['README', Buffer.from('no extension')],
])('exports %s bytes unchanged using the shared no-overwrite transaction', async (fileName, bytes) => {
  const value = { fileName, base64: bytes.toString('base64') }, destination = path.join(root, fileName);
  expect(await writeFileExport(value, destination)).toMatchObject({ status: 'saved', bytes: bytes.length });
  expect(fs.readFileSync(destination)).toEqual(bytes);
  await expect(writeFileExport({ ...value, base64: Buffer.from('replacement').toString('base64') }, destination)).rejects.toThrow('已存在');
  expect(fs.readFileSync(destination)).toEqual(bytes); expect(fs.readdirSync(root)).toEqual([fileName]);
});

it('validates binary snapshots, keeps the extension and cancels before any file publication', async () => {
  const value = { fileName: 'table.csv', base64: Buffer.from('a,b\r\n').toString('base64') };
  expect(validateFileExport({ ...value, fileName: '../CON.csv' }).fileName).not.toMatch(/[\/\\]/);
  expect(validateFileExport({ ...value, fileName: 'CON.csv' }).fileName).toBe('pith-CON.csv');
  expect(Buffer.byteLength(validateFileExport({ ...value, fileName: '🌱'.repeat(200) + '.abcdefghijklmnop' }).fileName)).toBeLessThan(255);
  for (const base64 of ['!!!!', 'YQ=', 'YR==', 'YQ==\n', 'YQ==YQ==', Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64')])
    expect(() => validateFileExport({ ...value, base64 })).toThrow();
  expect(validateFileExport({ ...value, base64: Buffer.alloc(8 * 1024 * 1024).toString('base64') }).base64.length).toBeGreaterThan(0);
  await expect(writeFileExport(value, path.join(root, 'table.exe'))).rejects.toThrow('格式');
  let checks = 0;
  expect(await writeFileExport(value, path.join(root, 'table.csv'), () => ++checks < 3)).toEqual({ status: 'cancelled' });
  expect(fs.readdirSync(root)).toEqual([]);
});

it('publishes a complete new Markdown file and removes its staging file', async () => {
  const target = path.join(root, 'copy.md');
  expect(await writeMarkdownExport(input, target)).toEqual({ status: 'saved', path: target, bytes: Buffer.byteLength(input.content) });
  expect(fs.readFileSync(target)).toEqual(Buffer.from(input.content)); expect(fs.readdirSync(root)).toEqual(['copy.md']);
  if (process.platform !== 'win32') expect(fs.statSync(target).mode & 0o777).toBe(0o600);
});

it('never overwrites an existing target, source alias, or dangling symlink', async () => {
  const original = path.join(root, 'original.md'); fs.writeFileSync(original, 'original');
  fs.linkSync(original, path.join(root, 'hard.md')); fs.symlinkSync(original, path.join(root, 'link.md'));
  fs.symlinkSync(path.join(root, 'missing.md'), path.join(root, 'dangling.md'));
  for (const name of ['original.md', 'hard.md', 'link.md', 'dangling.md'])
    await expect(writeMarkdownExport(input, path.join(root, name))).rejects.toThrow('已存在');
  expect(fs.readFileSync(original, 'utf8')).toBe('original'); expect(fs.existsSync(path.join(root, 'missing.md'))).toBe(false);
  expect(fs.readdirSync(root).some(name => name.endsWith('.tmp'))).toBe(false);
});

it('handles cancellation before and after staging without creating a document', async () => {
  const target = path.join(root, 'cancelled.md');
  expect(await writeMarkdownExport(input, target, () => false)).toEqual({ status: 'cancelled' });
  let checks = 0;
  expect(await writeMarkdownExport(input, target, () => ++checks < 3)).toEqual({ status: 'cancelled' });
  expect(fs.readdirSync(root)).toEqual([]);
});

it('preserves a target created by another process between selection and publication', async () => {
  const target = path.join(root, 'race.md'); const link = fs.promises.link.bind(fs.promises);
  vi.spyOn(fs.promises, 'link').mockImplementationOnce(async (from, to) => { fs.writeFileSync(target, 'other writer'); await link(from, to); });
  await expect(writeMarkdownExport(input, target)).rejects.toThrow('已存在');
  expect(fs.readFileSync(target, 'utf8')).toBe('other writer'); expect(fs.readdirSync(root)).toEqual(['race.md']);
});

it('cleans the staging file on disk failure and does not report a saved file', async () => {
  vi.spyOn(fs.promises, 'link').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await expect(writeMarkdownExport(input, path.join(root, 'failed.md'))).rejects.toThrow('disk full');
  expect(fs.readdirSync(root)).toEqual([]);
});

it('sanitizes suggested filenames and rejects invalid or oversized IPC payloads', async () => {
  expect(validateMarkdownExport({ ...input, fileName: '../../你好\nfile.md' }).fileName).not.toMatch(/[\/\\\n]/);
  expect(validateMarkdownExport({ ...input, fileName: 'CON.md' }).fileName).toBe('pith-CON.md');
  expect(Buffer.byteLength(validateMarkdownExport({ ...input, fileName: '🌱'.repeat(200) }).fileName)).toBeLessThan(255);
  for (const value of [null, { ...input, content: '\0' }, { ...input, content: '中'.repeat(3 * 1024 * 1024) }, { content: 'x' }])
    expect(() => validateMarkdownExport(value)).toThrow();
  for (const file of ['relative.md', path.join(root, 'config.json')]) await expect(writeMarkdownExport(input, file)).rejects.toThrow();
  expect(fs.readdirSync(root)).toEqual([]);
});
