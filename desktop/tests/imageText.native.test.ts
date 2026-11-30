import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { imageTextConverter, sourceAvailabilityChecker, watchPlaceholderResolver, sourceBytesReader } from '../src/engine/imageText.js';
import { LibraryService } from '../../src/wiki/library.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { enqueueFromWatch } from '../../src/wiki/queue/watcher.js';
import { runQueue } from '../../src/wiki/queue/runner.js';
import { controlJob } from '../../src/wiki/queue/control.js';
import { ConverterRegistry } from '../../src/wiki/converters/registry.js';
import { listSourceDocuments, searchSourceDocuments } from '../../src/wiki/sourceDocuments.js';
import type { HydrationService, HydrateInput } from '../../src/wiki/hydration.js';

describe.skipIf(process.platform !== 'darwin' || process.env.PITH_NATIVE_OCR_TEST !== '1')('real Apple Vision on synthetic images', () => {
  let dir: string;
  const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const converter = imageTextConverter(path.join(desktop, '.cache/native/image-text'));
  const readSource = sourceBytesReader(path.join(desktop, '.cache/native/image-text'));
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-native-ocr-'));
    execFileSync('/usr/bin/swift', [path.join(desktop, 'tests/fixtures/image-text.swift'), path.join(dir, 'sample')], { timeout: 30000 });
    execFileSync('/usr/bin/xcrun', ['swiftc', path.join(desktop, 'tests/fixtures/hold-source.swift'), '-o', path.join(dir, 'hold-source')], { timeout: 30000 });
  }, 35000);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  it.each(['png', 'jpg', 'txt'])('returns a complete real %s through coordinated content reading without changing it', async extension => {
    const file = extension === 'txt' ? path.join(dir, '完整 原文.txt') : path.join(dir, `sample.${extension}`);
    if (extension === 'txt') fs.writeFileSync(file, '完整原文\n\u0000碧玉桥');
    const before = fs.readFileSync(file); const stat = fs.statSync(file);
    expect(await readSource(file)).toEqual({ state: 'ready', bytes: before });
    expect(fs.readFileSync(file)).toEqual(before); expect(fs.statSync(file).mtimeMs).toBe(stat.mtimeMs);
  });
  it.each(['missing', 'directory', 'symlink', 'empty', 'oversize.png', 'oversize.txt'])('refuses a real %s source before publishing bytes', async kind => {
    const file = path.join(dir, `read-${kind}`);
    if (kind === 'directory') fs.mkdirSync(file);
    else if (kind === 'symlink') fs.symlinkSync(path.join(dir, 'sample.png'), file);
    else if (kind !== 'missing') {
      fs.writeFileSync(file, '');
      if (kind.startsWith('oversize')) fs.truncateSync(file, (kind.endsWith('png') ? 65 : 257) * 1024 * 1024);
    }
    const result = await readSource(file); expect(result.state).toBe('unavailable'); expect(result).not.toHaveProperty('bytes');
  });
  it('returns only one complete version or an unavailable result during concurrent uncoordinated writes', async () => {
    const file = path.join(dir, 'changing.bin'); const a = Buffer.alloc(1024 * 1024, 65); const b = Buffer.alloc(a.length, 66);
    fs.writeFileSync(file, a); let version = 0;
    const writer = setInterval(() => { fs.writeFileSync(file, ++version % 2 ? b : a, { flag: 'r+' }); }, 10);
    try {
      for (let i = 0; i < 4; i++) {
        const result = await readSource(file);
        if (result.state === 'ready') expect(result.bytes.equals(a) || result.bytes.equals(b)).toBe(true);
        else expect(result.state).toBe('unavailable');
      }
    } finally { clearInterval(writer); }
    expect(version).toBeGreaterThan(0);
  });
  it('cancels a real native reader blocked by another process holding file coordination', async () => {
    const file = path.join(dir, 'locked.txt'); const marker = path.join(dir, 'writer-ready'); fs.writeFileSync(file, 'unchanged');
    const writer = spawn(path.join(dir, 'hold-source'), [file, marker], { stdio: 'ignore' });
    const closed = new Promise<void>(resolve => writer.once('close', () => resolve()));
    const controller = new AbortController(); let work: ReturnType<typeof readSource> | undefined;
    try {
      await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 5000 });
      work = readSource(file, controller.signal); let settled = false;
      void work.then(() => { settled = true; }, () => { settled = true; });
      await new Promise(resolve => setTimeout(resolve, 200)); expect(settled).toBe(false);
      controller.abort(); await expect(work).rejects.toThrow();
      expect(fs.readFileSync(file, 'utf8')).toBe('unchanged');
    } finally {
      controller.abort(); await work?.catch(() => {}); writer.kill('SIGKILL'); await closed;
    }
  }, 10000);
  it.each([false, true])('does not confuse a local .icloud filename with a cloud placeholder (original exists: %s)', async exists => {
    const physical = path.join(dir, `.local-${exists}.md.icloud`); const original = path.join(dir, `local-${exists}.md`);
    fs.writeFileSync(physical, 'arbitrary local hidden file'); if (exists) fs.writeFileSync(original, 'local content');
    expect(await watchPlaceholderResolver(path.join(desktop, '.cache/native/image-text'))(physical)).toBeNull();
    expect(fs.readFileSync(physical, 'utf8')).toBe('arbitrary local hidden file'); expect(fs.existsSync(original)).toBe(exists);
  });
  it('checks ordinary local metadata without changing source bytes or modification time', async () => {
    const file = path.join(dir, 'ordinary note.md'); fs.writeFileSync(file, '这不是图片');
    const before = fs.statSync(file); const bytes = fs.readFileSync(file);
    expect(await sourceAvailabilityChecker(path.join(desktop, '.cache/native/image-text'))(file)).toEqual({ state: 'ready' });
    expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
  });
  it.each(['missing', 'directory', 'symlink'])('refuses native %s sources without reading content', async kind => {
    const file = path.join(dir, `availability-${kind}`);
    if (kind === 'directory') fs.mkdirSync(file);
    if (kind === 'symlink') fs.symlinkSync(path.join(dir, 'sample.png'), file);
    expect(await sourceAvailabilityChecker(path.join(desktop, '.cache/native/image-text'))(file)).toMatchObject({ state: 'unavailable' });
  });
  it.each(['png', 'jpg'])('recognizes Chinese and English from a real %s with bounds and parser version', async extension => {
    const filePath = path.join(dir, `sample.${extension}`); const input = { filePath, bytes: fs.readFileSync(filePath) };
    await converter.validateInput!(input, {});
    const output = await converter.convert(input, {});
    expect(output.content).toContain('PITH ORIGINAL 2026'); expect(output.content).toContain('碧玉桥项目记录');
    expect(output.meta).toMatchObject({ parser: 'Apple Vision', parserRevision: 3, image: { width: expect.any(Number), lines: expect.any(Array) } });
  }, 15000);
  it.each(['png', 'jpg'])('rejects truncated %s including a nearly complete download', async extension => {
    const filePath = path.join(dir, `sample.${extension}`); const bytes = fs.readFileSync(filePath);
    for (const length of [100, Math.floor(bytes.length / 2), bytes.length - 2]) {
      const input = { filePath, bytes: bytes.subarray(0, length) };
      await expect(converter.validateInput!(input, {})).rejects.toThrow('图片不完整');
      await expect(converter.convert(input, {})).rejects.toThrow('图片不完整');
    }
  });
  it('collects a real image, searches OCR, then generates manually from retained text after the original is removed', async () => {
    const root = path.join(dir, 'wiki'); fs.mkdirSync(root);
    const file = path.join(dir, 'admitted.png'); fs.copyFileSync(path.join(dir, 'sample.png'), file); const originalBytes = fs.readFileSync(file);
    const library = new LibraryService(root, { persist: false }); const store = new QueueStore(path.join(dir, 'queue.json'));
    const registry = new ConverterRegistry(); const convert = vi.fn(converter.convert); registry.register({ ...converter, convert });
    const hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'recognized', title: '图片资料', collection: input.collectionId,
      content: '整理结果', summary: '', tags: [], links: [], source: input.source, updated: '2026-11-11' }));
    const run = () => runQueue({ store, library, converterRegistry: registry, hydrator: { hydrate } as unknown as HydrationService,
      checkSourceAvailability: sourceAvailabilityChecker(path.join(desktop, '.cache/native/image-text')),
      readSourceBytes: readSource,
      concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });
    enqueueFromWatch(store, file, 'work', 'add', undefined, 'source'); await run();
    const job = Object.values(store.load().jobs)[0]; expect(job.status).toBe('completed'); expect(hydrate).not.toHaveBeenCalled();
    expect(job.parsedSource?.convertedVersion).toBe('1-revision3');
    expect(fs.readFileSync(job.originalSource!.cachePath)).toEqual(originalBytes); expect(fs.readFileSync(file)).toEqual(originalBytes);
    fs.unlinkSync(file);
    const safety = { workspaceRoot: root, wikiRoot: root, readOnly: true, maxPayloadBytes: 10000 };
    expect(searchSourceDocuments(listSourceDocuments(library, store, safety), '碧玉桥', safety).total).toBe(1);
    controlJob(store, job.id, 'generateWiki', new Map()); await run();
    expect(hydrate).toHaveBeenCalledTimes(1); expect(hydrate.mock.calls[0][0].rawContent).toContain('碧玉桥项目记录');
    expect(convert).toHaveBeenCalledTimes(1); expect(library.list()[0].source.original).toEqual(job.originalSource);
    expect(library.list()[0].source.convertedVersion).toBe('1-revision3');
    expect(fs.readFileSync(job.originalSource!.cachePath)).toEqual(originalBytes);
  }, 15000);
});
