import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewConfigFile } from '../../src/config.js';
import { LibraryService } from '../../src/wiki/library.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { enqueueFromWatch, initialScanEnqueue, resolveWatchTarget, placeholderSourcePath } from '../../src/wiki/queue/watcher.js';
import { assertWatchFolderOverlap, mergeWatchDirectory, previewWatchFolder } from '../src/engine/watchFolders.js';
import type { WatchDirDTO } from '../src/shared/protocol.js';

let dir: string, folder: string, library: LibraryService, queue: QueueStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-watch-preview-'));
  folder = path.join(dir, 'notes'); fs.mkdirSync(folder);
  fs.mkdirSync(path.join(dir, 'wiki'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false });
  queue = new QueueStore(path.join(dir, 'queue.json'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const config = () => previewConfigFile({}, { workspaceRoot: dir, wikiRoot: library.getWikiRoot(), additionalReadPaths: [] });
const draft = (override: Partial<WatchDirDTO> = {}): WatchDirDTO => ({ path: folder, collection: '收集资料',
  collectionFromSubdir: false, initialScan: true, processing: 'source', ...override });
function write(relative: string) {
  const file = path.join(folder, relative); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `original ${relative}`); return file;
}
const preview = (override: Partial<WatchDirDTO> = {}, old?: Record<string, unknown>, signal = new AbortController().signal) =>
  previewWatchFolder({ draft: draft(override), otherPaths: [], old, config: config(), library, queue,
    supportedExtensions: ['.md', '.txt'], signal });

it('previews verified placeholders by logical path and reuses existing tasks without requesting downloads or changing files', async () => {
  const physical = write('.report.md.icloud'); const before = fs.readFileSync(physical);
  const resolvePlaceholder = vi.fn(async file => placeholderSourcePath(file));
  const options = { draft: draft(), otherPaths: [], config: config(), library, queue, supportedExtensions: ['.md'],
    signal: new AbortController().signal, resolvePlaceholder };
  expect(await previewWatchFolder(options)).toMatchObject({ examined: 1, newSources: 1, complete: true,
    samples: [{ path: 'report.md', status: 'new' }] });
  expect(fs.existsSync(queue.path)).toBe(false); expect(fs.readFileSync(physical)).toEqual(before);
  enqueueFromWatch(queue, path.join(folder, 'report.md'), 'previous', 'add'); const queueBytes = fs.readFileSync(queue.path);
  expect(await previewWatchFolder(options)).toMatchObject({ newSources: 0, existingTasks: 1 });
  expect(fs.readFileSync(queue.path)).toEqual(queueBytes); expect(fs.readFileSync(physical)).toEqual(before);
});

it('previews physical files, existing tasks and Wiki without admitting, changing originals or rewriting Wiki', async () => {
  write('new.MD'); write('skip.pdf'); write('sub/note.txt');
  const taskFile = write('task.md'); const wikiSource = write('old.md');
  for (const file of ['.hidden.md', '.private/secret.md', 'node_modules/pkg/note.md', 'outputs/out.md', 'wiki/cache.md']) write(file);
  fs.symlinkSync(wikiSource, path.join(folder, 'linked.md'));
  enqueueFromWatch(queue, taskFile, 'old-collection', 'add', undefined, 'wiki');
  const saved = library.putNew({ id: 'old', title: '旧资料', collection: '原有集合', tags: ['保留'], links: [],
    summary: '', content: '保留正文', updated: '2020-01-01', source: { type: 'file', value: wikiSource } });
  const wikiFile = path.join(library.getWikiRoot(), saved.wikiPath!);
  const wikiBytes = fs.readFileSync(wikiFile); const wikiStat = fs.statSync(wikiFile);
  const queueBytes = fs.readFileSync(queue.path); const originalBytes = fs.readFileSync(wikiSource);
  expect(await preview()).toMatchObject({ examined: 5, newSources: 2, existingTasks: 1, existingWiki: 1,
    skippedType: 1, skippedCollection: 0, complete: true });
  expect(fs.readFileSync(queue.path)).toEqual(queueBytes);
  expect(fs.readFileSync(wikiFile)).toEqual(wikiBytes); expect(fs.statSync(wikiFile).mtimeMs).toBe(wikiStat.mtimeMs);
  expect(fs.readFileSync(wikiSource)).toEqual(originalBytes);
  expect(fs.existsSync(path.join(dir, 'config.json'))).toBe(false);
});

it('uses the same case-insensitive types, recursion and advanced ignores for preview and startup admission', async () => {
  for (const file of ['keep.MD', 'keep.txt', 'skip.pdf', 'sub/deep.md', 'skip-a.md', 'skip-b.md', 'draft1.md']) write(file);
  const old = { ignore: ['**/skip-{a,b}.md', '**/draft[0-9].md'], subdirAlias: { sub: 'legacy' } };
  const scoped = draft({ recursive: false, extensions: ['.MD'] });
  const before = await preview(scoped, old);
  expect(before).toMatchObject({ examined: 3, newSources: 1, skippedType: 2, selectedExtensions: ['.md'],
    samples: [{ path: 'keep.MD', collection: '收集资料', status: 'new' }] });
  const target = resolveWatchTarget(mergeWatchDirectory(old, scoped), { ...config(), maxPayloadBytes: 1 });
  expect(await initialScanEnqueue(queue, target, ['.md', '.txt'])).toBe(1);
  expect(Object.values(queue.load().jobs)).toMatchObject([{ file: path.join(folder, 'keep.MD'), processing: 'source' }]);
  expect(await preview(scoped, old)).toMatchObject({ newSources: 0, existingTasks: 1 });
});

it('reports root files without a collection and respects legacy subdirectory aliases', async () => {
  write('root.md'); write('中文/inside.md');
  const scope = { collection: '', collectionFromSubdir: true };
  expect(await preview(scope, { subdirAlias: { 中文: '工作' } })).toMatchObject({ newSources: 1, skippedCollection: 1,
    samples: [{ path: '中文/inside.md', collection: '工作' }] });
  expect(await preview({ ...scope, fallbackCollection: '收集资料' })).toMatchObject({ newSources: 2, skippedCollection: 0 });
});

it('changing collection and processing mode keeps the existing failed task and its result instead of duplicating it', async () => {
  const file = write('task.md'); enqueueFromWatch(queue, file, 'old', 'add', undefined, 'wiki');
  queue.mutate(state => { const job = Object.values(state.jobs)[0]; job.status = 'dead'; job.attempts = 3; job.lastError = 'keep failure'; });
  const before = queue.load().jobs;
  expect(await preview()).toMatchObject({ existingTasks: 1, newSources: 0 });
  expect(await initialScanEnqueue(queue, resolveWatchTarget(mergeWatchDirectory(undefined, draft()), { ...config(), maxPayloadBytes: 1 }))).toBe(0);
  expect(enqueueFromWatch(queue, file, 'new', 'add', undefined, 'source')).toBe('skipped');
  expect(queue.load().jobs).toEqual(before);
  enqueueFromWatch(queue, file, 'new', 'change', undefined, 'source');
  const state = queue.load(); const job = Object.values(state.jobs)[0];
  expect(job).toMatchObject({ ...Object.values(before)[0], sourceChangedAt: expect.any(String) });
  expect(Object.keys(state.jobs)).toHaveLength(1); expect(state.events.at(-1)?.jobId).toBe(job.id);
});

it('preserves hidden legacy settings and omitted filters while allowing explicit all-types reset', () => {
  const old = { extensions: ['.md'], processing: 'source', ignore: ['draft/**'], subdirAlias: { notes: 'work' } };
  expect(mergeWatchDirectory(old, draft({ processing: undefined }))).toMatchObject(old);
  const reset = mergeWatchDirectory(old, draft({ extensions: null }));
  expect(reset.extensions).toBeUndefined(); expect(reset.ignore).toEqual(old.ignore); expect(reset.subdirAlias).toEqual(old.subdirAlias);
});

it('rejects overlapping paths including aliases but allows sibling directories', () => {
  fs.mkdirSync(path.join(folder, 'sub')); const alias = path.join(dir, 'alias'); fs.symlinkSync(folder, alias);
  expect(() => assertWatchFolderOverlap(folder, [alias])).toThrow('重叠');
  expect(() => assertWatchFolderOverlap(folder, [path.join(folder, 'sub')])).toThrow('重叠');
  expect(() => assertWatchFolderOverlap(path.join(folder, 'sub'), [folder])).toThrow('重叠');
  expect(() => assertWatchFolderOverlap(folder, [path.join(dir, 'notes-other')])).not.toThrow();
});

it('rejects missing files, non-directory targets, unsafe collections, unsupported formats and Wiki overlap', async () => {
  const file = write('one.md');
  for (const scope of [{ path: path.join(dir, 'missing') }, { path: file }, { path: library.getWikiRoot() },
    { collection: '../escape' }, { extensions: ['.png'] }, { extensions: [] }]) await expect(preview(scope)).rejects.toThrow();
  expect(fs.existsSync(queue.path)).toBe(false);
});

it('does not turn unreadable queue metadata into a misleading all-new preview', async () => {
  write('one.md'); fs.writeFileSync(queue.path, '{broken');
  await expect(preview()).rejects.toThrow(); expect(fs.readFileSync(queue.path, 'utf8')).toBe('{broken');
});

it('honors cancellation before scanning without creating a queue or Wiki', async () => {
  write('one.md'); const controller = new AbortController(); controller.abort(new Error('cancelled preview'));
  await expect(preview({}, undefined, controller.signal)).rejects.toThrow('cancelled preview');
  expect(fs.existsSync(queue.path)).toBe(false); expect(library.list()).toEqual([]);
});
