import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';
import { LibraryService } from '../src/wiki/library.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import type { HydrationService } from '../src/wiki/hydration.js';
import { enqueueFromWatch, initialScanEnqueue, placeholderSourcePath, resolveWatchTarget, runWatcher,
  scanWatchFiles, watchSourceKey, type ResolveWatchPlaceholder, type ResolvedWatchTarget } from '../src/wiki/queue/watcher.js';

let dir: string, folder: string, store: QueueStore, target: ResolvedWatchTarget;
let safety: { workspaceRoot: string; wikiRoot: string; maxPayloadBytes: number };
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-cloud-watch-')));
  folder = path.join(dir, 'notes'); fs.mkdirSync(folder); fs.mkdirSync(path.join(dir, 'wiki'));
  store = new QueueStore(path.join(dir, 'queue.json'));
  safety = { workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki'), maxPayloadBytes: 1000 };
  target = resolveWatchTarget({ path: folder, collection: 'work', processing: 'source' }, safety);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
function write(name: string) { const file = path.join(folder, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'placeholder metadata'); return file; }
const resolve: ResolveWatchPlaceholder = async file => placeholderSourcePath(file);
async function files(overrides: Partial<ResolvedWatchTarget> = {}, resolver: ResolveWatchPlaceholder | undefined = resolve) {
  const found: string[] = []; for await (const file of scanWatchFiles({ ...target, ...overrides }, undefined, resolver)) found.push(path.relative(folder, file));
  return found.sort();
}

it('verifies hidden candidates and emits logical filenames, excluding ordinary hidden files/directories', async () => {
  for (const name of ['.report.PDF.icloud', '.a b.md.icloud', '.fake.md.icloud', '.secret.md', '.private/.hidden.md.icloud', 'node_modules/.code.md.icloud', '.icloud', '..secret.md.icloud']) write(name);
  const resolver = vi.fn(async file => file.endsWith('.fake.md.icloud') ? null : placeholderSourcePath(file));
  expect(await files({}, resolver)).toEqual(['a b.md', 'report.PDF']);
  expect(resolver).toHaveBeenCalledTimes(3); expect(fs.existsSync(store.path)).toBe(false);
  const legacy: string[] = []; for await (const file of scanWatchFiles(target)) legacy.push(file);
  expect(legacy).toEqual([]); // CLI / non-mac hosts do not guess cloud identity.
});

it('filters logical and physical names with the same advanced ignores and shallow scope', async () => {
  for (const name of ['.keep.md.icloud', '.skip-a.md.icloud', '.skip-b.md.icloud', '.draft1.md.icloud', '.physical.md.icloud', 'skipdir/.x.md.icloud', 'deep/.nested.md.icloud']) write(name);
  const scoped = { ...target, recursive: false, ignore: ['**/skip-{a,b}.md', '**/draft[0-9].md', '**/.physical.md.icloud', 'skipdir'] };
  const resolver = vi.fn(resolve);
  expect(await files(scoped, resolver)).toEqual(['keep.md']); expect(resolver).toHaveBeenCalledTimes(1);
  expect(await initialScanEnqueue(store, scoped, ['.md'], undefined, resolver)).toBe(1);
  expect(Object.values(store.load().jobs)).toMatchObject([{ file: path.join(folder, 'keep.md'), processing: 'source' }]);
  expect(await files({ ignore: ['skipdir'] })).not.toContain('skipdir/x.md');
});

it('uses one identity before and after download, preserving completed Wiki and failed task state across collection changes', async () => {
  const placeholder = write('.note.md.icloud');
  expect(await initialScanEnqueue(store, target, ['.md'], undefined, resolve)).toBe(1);
  const id = Object.keys(store.load().jobs)[0]; const logical = path.join(folder, 'note.md');
  expect(store.load().jobs[id].file).toBe(logical);
  store.mutate(s => { Object.assign(s.jobs[id], { status: 'completed', finalEntryId: 'keep', attempts: 2, parsedSource: undefined }); });
  const before = store.load().jobs[id]; write('note.md'); // transient overlap of placeholder and real file
  expect(await files()).toEqual(['note.md']);
  expect(await initialScanEnqueue(store, { ...target, collection: 'new' }, ['.md'], undefined, resolve)).toBe(0);
  fs.unlinkSync(placeholder); expect(enqueueFromWatch(store, logical, 'new', 'add')).toBe('skipped');
  expect(store.load().jobs[id]).toEqual(before); expect(Object.keys(store.load().jobs)).toEqual([id]);
  store.mutate(s => { s.jobs[id].status = 'dead'; s.jobs[id].lastError = 'keep failure'; });
  const failed = store.load().jobs[id]; await initialScanEnqueue(store, target, ['.md'], undefined, resolve);
  expect(store.load().jobs[id]).toEqual(failed);
});

it('keeps alias identity stable when a promised file obtains an inode', () => {
  const alias = path.join(dir, 'alias'); fs.symlinkSync(folder, alias);
  const file = path.join(alias, 'note.md'); const key = watchSourceKey(file);
  write('note.md'); expect(watchSourceKey(file)).toBe(key); expect(key).toBe(path.join(folder, 'note.md'));
});

it('reuses old Wiki through a root alias before downloading the missing original', async () => {
  write('.note.md.icloud'); const alias = path.join(dir, 'alias'); fs.symlinkSync(folder, alias);
  const library = new LibraryService(safety.wikiRoot, { persist: false });
  const entry = library.putNew({ id: 'old', collection: 'previous', title: '旧内容', content: '手工修改保留', summary: '',
    tags: ['旧标签'], links: [], source: { type: 'file', value: path.join(folder, 'note.md') }, updated: '2020-01-01' });
  const wikiFile = path.join(safety.wikiRoot, entry.wikiPath!); const before = fs.readFileSync(wikiFile);
  const aliasTarget = resolveWatchTarget({ path: alias, collection: 'work' }, safety);
  expect(await initialScanEnqueue(store, aliasTarget, ['.md'], undefined, resolve)).toBe(1);
  const check = vi.fn(async () => ({ state: 'waiting_download' as const })); const hydrate = vi.fn();
  await runQueue({ store, library, checkSourceAvailability: check, hydrator: { hydrate } as unknown as HydrationService,
    concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });
  expect(check).not.toHaveBeenCalled(); expect(hydrate).not.toHaveBeenCalled();
  expect(Object.values(store.load().jobs)).toMatchObject([{ status: 'completed', finalEntryId: 'old' }]);
  expect(fs.readFileSync(wikiFile)).toEqual(before); expect(library.list()).toHaveLength(1);
});

it('rejects out-of-folder resolver results and cancels scans without admitting partial results', async () => {
  write('ordinary.md'); write('.cloud.md.icloud');
  await expect(initialScanEnqueue(store, target, ['.md'], undefined, async () => path.join(dir, 'escaped.md'))).rejects.toThrow('不同路径');
  expect(fs.existsSync(store.path)).toBe(false);
  const controller = new AbortController();
  expect(await initialScanEnqueue(store, target, ['.md'], controller.signal, async file => { controller.abort(); return placeholderSourcePath(file); })).toBe(0);
  expect(fs.existsSync(store.path)).toBe(false);
});

it('does not resolve symlink leaves or traverse hidden/symlink subdirectories', async () => {
  const leaf = write('.real.md.icloud'); fs.symlinkSync(leaf, path.join(folder, '.linked.md.icloud'));
  const outside = path.join(dir, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, '.secret.md.icloud'), 'private');
  fs.symlinkSync(outside, path.join(folder, 'linked'));
  const resolver = vi.fn(resolve); expect(await files({}, resolver)).toEqual(['real.md']); expect(resolver).toHaveBeenCalledOnce();
});

it('admits and deduplicates real live placeholder events, applying logical ignore rules', async () => {
  const controller = new AbortController(); let ready!: () => void;
  const started = new Promise<void>(r => { ready = r; });
  const resolver = vi.fn(resolve);
  const work = runWatcher({ store, targets: [{ path: folder, collection: 'work', processing: 'source', ignore: ['**/skip-{a,b}.md'] }],
    safety, signal: controller.signal, onReady: ready, resolvePlaceholder: resolver, cooldownMs: 0 });
  try {
    await started; write('.skip-a.md.icloud'); write('.note.md.icloud');
    await vi.waitFor(() => expect(Object.values(store.load().jobs)).toMatchObject([{ file: path.join(folder, 'note.md') }]), { timeout: 5000 });
    write('note.md');
    await new Promise(r => setTimeout(r, 900));
    expect(Object.keys(store.load().jobs)).toHaveLength(1);
    // Startup reconciliation and native delivery may both verify metadata, but
    // excluded placeholders must never reach the resolver or create extra jobs.
    expect(resolver).toHaveBeenCalled();
    expect(resolver.mock.calls.every(([file]) => file === path.join(folder, '.note.md.icloud'))).toBe(true);
    const priorCalls = resolver.mock.calls.length;
    const id = Object.keys(store.load().jobs)[0];
    store.mutate(s => { s.jobs[id].status = 'completed'; s.jobs[id].finalEntryId = 'keep'; });
    fs.writeFileSync(path.join(folder, '.note.md.icloud'), 'updated cloud metadata');
    await vi.waitFor(() => expect(resolver.mock.calls.length).toBeGreaterThan(priorCalls), { timeout: 5000 });
    expect(store.load().jobs[id]).toMatchObject({ status: 'completed', finalEntryId: 'keep' });
    expect(store.load().jobs[id].sourceChangedAt).toBeUndefined();
    expect(fs.readFileSync(path.join(folder, '.note.md.icloud'), 'utf8')).toBe('updated cloud metadata');
  } finally { controller.abort(); await work; }
}, 10000);
