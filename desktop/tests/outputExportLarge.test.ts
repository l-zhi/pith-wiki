import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../../src/wiki/library.js';
import { outputExportSource } from '../../src/wiki/outputFiles.js';
import { prepareOutputExport, validateOutputReference } from '../src/main/exportMarkdown.js';

let root: string, library: LibraryService;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-large-output-test-')));
  fs.mkdirSync(path.join(root, 'output'));
  library = new LibraryService(root, { persist: false, ignoredDirs: [path.join(root, 'output/transcripts')] });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const put = (name: string, bytes: Buffer | string) => {
  const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return file;
};

it('exports a large exact snapshot even if the original changes while the native dialog is open', async () => {
  const bytes = Buffer.alloc(9 * 1024 * 1024 + 17, 0xa5); bytes[0] = 0; bytes[bytes.length - 1] = 0xff;
  const file = put('output/archive.bin', bytes), source = outputExportSource(library, 'output', 'output/archive.bin');
  const snapshot = await prepareOutputExport(source);
  try {
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    fs.writeFileSync(file, 'a later original');
    const target = path.join(root, 'copy.bin');
    expect(await snapshot.save(target)).toEqual({ status: 'saved', path: target, bytes: bytes.length });
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('a later original');
    await expect(snapshot.save(target)).rejects.toThrow('已存在');
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);
  } finally { await snapshot.dispose(); }
});

it('rejects stale identities, linked files, other collections and transcripts without touching them', async () => {
  const file = put('output/archive.bin', 'original'), source = outputExportSource(library, 'output', 'output/archive.bin');
  fs.writeFileSync(file, 'changed');
  expect(() => outputExportSource(library, 'output', 'output/archive.bin', source.revision)).toThrow('变化');
  await expect(prepareOutputExport(source)).rejects.toThrow('变化');
  fs.symlinkSync(file, path.join(root, 'output/link.bin'));
  put('work/private.bin', 'private'); put('output/transcripts/raw.txt', 'raw');
  for (const name of ['output/link.bin', 'work/private.bin', 'output/transcripts/raw.txt', '../private'])
    expect(() => outputExportSource(library, 'output', name)).toThrow();
  for (const wikiPath of ['/etc/passwd', '../private', 'output/../private', 'output/a\0', 'output\\private'])
    expect(() => validateOutputReference({ wikiPath, revision: source.revision })).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('changed');
});

it('rejects a source changed during the bounded copy and removes its private temporary snapshot', async () => {
  const file = put('output/archive.bin', Buffer.alloc(9 * 1024 * 1024, 1));
  const source = outputExportSource(library, 'output', 'output/archive.bin');
  const mkdtemp = fs.promises.mkdtemp.bind(fs.promises); let temp = '';
  vi.spyOn(fs.promises, 'mkdtemp').mockImplementation(async prefix => { temp = await mkdtemp(prefix); return temp; });
  let checks = 0;
  await expect(prepareOutputExport(source, () => {
    if (++checks === 4) fs.appendFileSync(file, 'new'); return true;
  })).rejects.toThrow('变化');
  expect(temp).not.toBe(''); expect(fs.existsSync(temp)).toBe(false);
  expect(fs.statSync(file).size).toBe(9 * 1024 * 1024 + 3);
});

it('cancels during a large copy without publishing or leaving temporary files', async () => {
  const file = put('output/archive.bin', Buffer.alloc(9 * 1024 * 1024, 2));
  let live = true;
  const snapshot = await prepareOutputExport(outputExportSource(library, 'output', 'output/archive.bin'), () => live);
  const open = fs.promises.open.bind(fs.promises); let chunks = 0;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('.tmp')) {
      const write = handle.write.bind(handle);
      vi.spyOn(handle, 'write').mockImplementation((...values: any[]) => {
        expect(values[2]).toBeLessThanOrEqual(64 * 1024);
        if (++chunks === 3) live = false;
        return (write as any)(...values);
      });
    }
    return handle;
  });
  try {
    await expect(snapshot.save(path.join(root, 'cancelled.bin'))).rejects.toThrow('取消');
    expect(chunks).toBe(3); expect(fs.readdirSync(root)).toEqual(['output']);
    expect(fs.statSync(file).size).toBe(9 * 1024 * 1024);
  } finally { await snapshot.dispose(); }
});

it('cleans a failed publish and preserves a competing writer', async () => {
  put('output/archive.bin', Buffer.alloc(9 * 1024 * 1024, 3));
  const snapshot = await prepareOutputExport(outputExportSource(library, 'output', 'output/archive.bin'));
  try {
    const target = path.join(root, 'copy.bin'), link = fs.promises.link.bind(fs.promises);
    vi.spyOn(fs.promises, 'link').mockImplementationOnce(async (from, to) => { fs.writeFileSync(target, 'other writer'); await link(from, to); });
    await expect(snapshot.save(target)).rejects.toThrow('已存在');
    expect(fs.readFileSync(target, 'utf8')).toBe('other writer');
    vi.mocked(fs.promises.link).mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    await expect(snapshot.save(path.join(root, 'disk-full.bin'))).rejects.toThrow('disk full');
    expect(fs.readdirSync(root).sort()).toEqual(['copy.bin', 'output']);
  } finally { await snapshot.dispose(); }
});
