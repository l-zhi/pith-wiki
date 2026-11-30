import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';
import { ConverterRegistry } from '../src/wiki/converters/registry.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';
import { retainedImagePath, readImageBytes } from '../src/wiki/imageSource.js';

let dir: string, file: string, library: LibraryService, store: QueueStore, registry: ConverterRegistry;
let validate: ReturnType<typeof vi.fn>, convert: ReturnType<typeof vi.fn>, hydrate: ReturnType<typeof vi.fn>;
const controllers = new Map<string, AbortController>();
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-image-processing-'));
  fs.mkdirSync(path.join(dir, 'wiki')); file = path.join(dir, 'image.png'); fs.writeFileSync(file, 'synthetic validated image');
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false }); store = new QueueStore(path.join(dir, 'queue.json'));
  validate = vi.fn(async () => {}); convert = vi.fn(async () => ({ content: '仅 OCR 中出现的碧玉桥' }));
  hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'image', title: '截图', collection: input.collectionId, source: input.source,
    content: 'Wiki', summary: '', tags: [], links: [], updated: '2026-11-11' }));
  registry = new ConverterRegistry(); registry.register({ name: 'fixture-image', extensions: ['.png'], validateInput: validate, convert });
  enqueueFromWatch(store, file, 'work', 'add', undefined, 'source');
});
afterEach(() => { controllers.clear(); fs.rmSync(dir, { recursive: true, force: true }); });
const job = () => Object.values(store.load().jobs)[0];
const run = () => runQueue({ store, library, converterRegistry: registry, hydrator: { hydrate } as unknown as HydrationService,
  runningControllers: controllers, concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal,
  logDir: path.join(dir, 'logs'), log: () => {} });

it('retains only a fully validated original, before OCR, and reuses it on explicit retry after source loss', async () => {
  convert.mockImplementationOnce(async () => {
    expect(validate).toHaveBeenCalledTimes(1); expect(fs.readFileSync(job().originalSource!.cachePath, 'utf8')).toBe('synthetic validated image');
    throw new Error('OCR unavailable');
  });
  await run(); const first = job(); expect(first.status).toBe('dead'); expect(first.parsedSource).toBeUndefined(); expect(hydrate).not.toHaveBeenCalled();
  fs.unlinkSync(file); controlJob(store, first.id, 'retry', controllers); await run();
  expect(job()).toMatchObject({ status: 'completed', originalSource: first.originalSource, parsedSource: { convertedBy: 'fixture-image' } });
  expect(convert.mock.calls[1][0].bytes.toString()).toBe('synthetic validated image');
  expect(retainedImagePath(library.getWikiRoot(), job().originalSource!)).toBe(fs.realpathSync(first.originalSource!.cachePath));
});

it('does not preserve an incomplete image as the immutable source or send it to OCR/model', async () => {
  validate.mockRejectedValueOnce(new Error('incomplete image')); await run();
  expect(job().originalSource).toBeUndefined(); expect(convert).not.toHaveBeenCalled(); expect(hydrate).not.toHaveBeenCalled();
  fs.writeFileSync(file, 'completed download'); controlJob(store, job().id, 'retry', controllers); await run();
  expect(job().status).toBe('completed'); expect(fs.readFileSync(job().originalSource!.cachePath, 'utf8')).toBe('completed download');
});

it('does not rerun OCR or overwrite old Wiki when its external image has disappeared', async () => {
  library.putNew({ id: 'existing', title: '旧截图', collection: 'old', content: '原 Wiki', summary: '', tags: [], links: [],
    source: { type: 'file', value: file }, updated: '2020-01-01' });
  const wiki = path.join(library.getWikiRoot(), 'old/existing.md'); const before = fs.readFileSync(wiki); fs.unlinkSync(file);
  await run(); expect(job().status).toBe('completed'); expect(fs.readFileSync(wiki)).toEqual(before);
  expect(validate).not.toHaveBeenCalled(); expect(convert).not.toHaveBeenCalled(); expect(hydrate).not.toHaveBeenCalled();
});

it('keeps a hash-verified original on cancellation during OCR but rejects late text', async () => {
  convert.mockImplementationOnce(async () => { controlJob(store, job().id, 'cancel', controllers); return { content: 'late text' }; });
  await run(); expect(job().status).toBe('cancelled'); expect(job().parsedSource).toBeUndefined();
  expect(fs.readFileSync(job().originalSource!.cachePath, 'utf8')).toBe('synthetic validated image'); expect(hydrate).not.toHaveBeenCalled();
});

it('cancellation during validation does not publish a late original receipt', async () => {
  validate.mockImplementationOnce(async () => { controlJob(store, job().id, 'cancel', controllers); });
  await run(); expect(job().status).toBe('cancelled'); expect(job().originalSource).toBeUndefined(); expect(convert).not.toHaveBeenCalled();
});

it.each(['changed', 'missing', 'outside'] as const)('rejects a %s retained image on retry before OCR or a model call', async failure => {
  convert.mockRejectedValueOnce(new Error('temporary OCR failure')); await run(); const original = job().originalSource!;
  if (failure === 'changed') fs.writeFileSync(original.cachePath, 'changed bytes');
  if (failure === 'missing') fs.unlinkSync(original.cachePath);
  if (failure === 'outside') store.mutate(state => { state.jobs[job().id].originalSource!.cachePath = file; });
  controlJob(store, job().id, 'retry', controllers); await run();
  expect(job().status).not.toBe('completed'); expect(convert).toHaveBeenCalledTimes(1); expect(validate).toHaveBeenCalledTimes(1);
  expect(hydrate).not.toHaveBeenCalled();
});

it('refuses a redirected sidecar directory before OCR and leaves the external directory untouched', async () => {
  const external = path.join(dir, 'external'); fs.mkdirSync(external); fs.mkdirSync(path.join(library.getWikiRoot(), 'work'));
  fs.symlinkSync(external, path.join(library.getWikiRoot(), 'work/.cache'));
  await run(); expect(job().status).toBe('dead'); expect(job().originalSource).toBeUndefined(); expect(convert).not.toHaveBeenCalled();
  expect(fs.readdirSync(external)).toEqual([]);
});

it('bounds source reads and refuses symlinks, directories, empty and oversized inputs', () => {
  const alias = path.join(dir, 'alias.png'); fs.symlinkSync(file, alias);
  expect(() => readImageBytes(alias)).toThrow(); expect(() => readImageBytes(dir)).toThrow();
  fs.truncateSync(file, 0); expect(() => readImageBytes(file)).toThrow();
  fs.truncateSync(file, 65 * 1024 * 1024); expect(() => readImageBytes(file)).toThrow('64 MiB');
});
