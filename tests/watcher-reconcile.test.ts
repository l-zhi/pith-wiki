import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';

const { watch } = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock('chokidar', () => ({ default: { watch } }));
import { runWatcher, placeholderSourcePath } from '../src/wiki/queue/watcher.js';

let dir: string, folder: string, store: QueueStore, ac: AbortController;
let closed: ReturnType<typeof vi.fn>;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-reconcile-'));
  folder = path.join(dir, 'notes'); fs.mkdirSync(folder); fs.mkdirSync(path.join(dir, 'wiki'));
  store = new QueueStore(path.join(dir, 'queue.json')); ac = new AbortController();
  closed = vi.fn(async () => {});
  watch.mockReset().mockImplementation(() => {
    const emitter = Object.assign(new EventEmitter(), { close: closed });
    queueMicrotask(() => emitter.emit('ready')); return emitter; // No add/change events at all.
  });
});
afterEach(() => { ac.abort(); fs.rmSync(dir, { recursive: true, force: true }); });
const options = () => ({ store, signal: ac.signal, reconcileIntervalMs: 1000,
  targets: [{ path: folder, collection: 'work', recursive: false, processing: 'source' as const }],
  safety: { workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki'), maxPayloadBytes: 1024, readOnly: false } });
const files = () => Object.values(store.load().jobs).map(job => path.basename(job.file!));

it('recovers missed startup files while preserving new-files-only exclusions and scope', async () => {
  fs.writeFileSync(path.join(folder, 'existing.md'), 'existing'); fs.mkdirSync(path.join(folder, 'sub'));
  const run = runWatcher({ ...options(), onReady: () => {
    for (const name of ['new.md', 'excluded.txt', 'sub/nested.md']) fs.writeFileSync(path.join(folder, name), 'new');
  } });
  try {
    await vi.waitFor(() => expect(files()).toEqual(['new.md']), { timeout: 2000 });
    expect(fs.readFileSync(path.join(folder, 'existing.md'), 'utf8')).toBe('existing');
  } finally { ac.abort(); await run; }
  expect(closed).toHaveBeenCalledOnce();
});

it('collects a file inside a newly added subdirectory under its first-level collection', async () => {
  const opts = options();
  const run = runWatcher({ ...opts, targets: [{ path: folder, collectionFromSubdir: true, processing: 'source' }],
    onReady: () => {
      const subdir = path.join(folder, '项目', '会议');
      fs.mkdirSync(subdir, { recursive: true });
      fs.writeFileSync(path.join(subdir, '笔记.md'), 'notes');
    } });
  try {
    await vi.waitFor(() => expect(Object.values(store.load().jobs)).toMatchObject([
      { collection: '项目', subpath: '会议', file: path.join(folder, '项目', '会议', '笔记.md') },
    ]), { timeout: 2500 });
  } finally { ac.abort(); await run; }
});

it('periodically collects a later missed event exactly once without requeuing completed work', async () => {
  let ready!: () => void; const started = new Promise<void>(resolve => { ready = resolve; });
  const run = runWatcher({ ...options(), onReady: ready });
  try {
    await started; await new Promise(resolve => setTimeout(resolve, 50)); // First catch-up has no files.
    fs.writeFileSync(path.join(folder, 'later.md'), 'new');
    await vi.waitFor(() => expect(files()).toEqual(['later.md']), { timeout: 2500 });
    const id = Object.keys(store.load().jobs)[0];
    store.mutate(state => { state.jobs[id].status = 'completed'; state.jobs[id].finalEntryId = 'retained'; });
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(store.load().jobs[id]).toMatchObject({ status: 'completed', finalEntryId: 'retained' });
    expect(files()).toEqual(['later.md']);
  } finally { ac.abort(); await run; }
}, 5000);

it('closes the gap between initial import and the native subscription', async () => {
  fs.writeFileSync(path.join(folder, 'existing.md'), 'existing');
  const originalWatch = watch.getMockImplementation()!;
  watch.mockImplementation((...args) => {
    fs.writeFileSync(path.join(folder, 'gap.md'), 'created after the initial import');
    return originalWatch(...args);
  });
  const opts = options();
  const run = runWatcher({ ...opts, targets: [{ ...opts.targets[0], initialScan: true }] });
  try {
    await vi.waitFor(() => expect(files().sort()).toEqual(['existing.md', 'gap.md']), { timeout: 2000 });
    expect(store.load().events.filter(event => event.kind === 'enqueued')).toHaveLength(2);
  } finally { ac.abort(); await run; }
});

it('surfaces a reconciliation failure and closes the watcher instead of silently losing coverage', async () => {
  const run = runWatcher({ ...options(), onReady: () => fs.renameSync(folder, folder + '-moved') });
  await expect(run).rejects.toThrow();
  expect(closed).toHaveBeenCalledOnce(); expect(files()).toEqual([]);
});

it('does not enqueue a changing file during the stability window', async () => {
  const file = path.join(folder, 'writing.md');
  let changed: ReturnType<typeof setTimeout> | undefined;
  const run = runWatcher({ ...options(), onReady: () => {
    fs.writeFileSync(file, 'first'); changed = setTimeout(() => fs.appendFileSync(file, ' second'), 250);
  } });
  try {
    await new Promise(resolve => setTimeout(resolve, 700)); expect(files()).toEqual([]);
    await vi.waitFor(() => expect(files()).toEqual(['writing.md']), { timeout: 2500 });
  } finally { clearTimeout(changed); ac.abort(); await run; }
}, 5000);

it('drains a cancelled reconciliation and rejects late cloud metadata', async () => {
  let finish!: () => void;
  const resolvePlaceholder = vi.fn((file: string) => new Promise<string | null>(resolve => { finish = () => resolve(placeholderSourcePath(file)); }));
  const run = runWatcher({ ...options(), resolvePlaceholder,
    onReady: () => fs.writeFileSync(path.join(folder, '.cloud.md.icloud'), 'metadata') });
  let ended = false; void run.then(() => { ended = true; });
  try {
    await vi.waitFor(() => expect(resolvePlaceholder).toHaveBeenCalledOnce()); ac.abort();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce()); expect(ended).toBe(false);
    finish(); await run; expect(files()).toEqual([]); expect(ended).toBe(true);
  } finally { ac.abort(); finish?.(); await run; }
});
