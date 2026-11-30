import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';

const { watch, glob } = vi.hoisted(() => ({ watch: vi.fn(), glob: vi.fn() }));
vi.mock('chokidar', () => ({ default: { watch } }));
vi.mock('fast-glob', () => ({ default: { stream: glob } }));
import { runWatcher } from '../src/wiki/queue/watcher.js';

let dir: string;
let store: QueueStore;
let ac: AbortController;
let instances: Array<EventEmitter & { close: ReturnType<typeof vi.fn> }>;
const firstWatcher = () => vi.waitFor(() => expect(instances.length).toBeGreaterThan(0));
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-watch-lifecycle-'));
  fs.mkdirSync(path.join(dir, 'notes'));
  fs.mkdirSync(path.join(dir, 'wiki'));
  store = new QueueStore(path.join(dir, 'queue.json'));
  ac = new AbortController();
  instances = [];
  watch.mockReset().mockImplementation(() => {
    const instance = Object.assign(new EventEmitter(), { close: vi.fn(async () => {}) });
    instances.push(instance);
    return instance;
  });
  glob.mockReset().mockImplementation(() => Readable.from([]));
});
afterEach(() => { ac.abort(); fs.rmSync(dir, { recursive: true, force: true }); });
const options = (initialScan = false) => ({
  store, signal: ac.signal,
  targets: [{ path: path.join(dir, 'notes'), collection: 'work', initialScan }],
  safety: { workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki'), maxPayloadBytes: 1024, readOnly: false },
});

it('cancels before ready and waits until the in-construction watcher is actually closed', async () => {
  const run = runWatcher(options());
  let finish!: () => void;
  await firstWatcher();
  instances[0].close.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  let ended = false;
  void run.then(() => { ended = true; });
  ac.abort();
  await vi.waitFor(() => expect(instances[0].close).toHaveBeenCalledOnce());
  expect(ended).toBe(false);
  instances[0].emit('add', path.join(dir, 'notes', 'late.md'));
  expect(fs.existsSync(store.path)).toBe(false);
  finish();
  await run;
  expect(ended).toBe(true);
});

it('startup errors close earlier ready watchers as well as the failing watcher', async () => {
  const opts = options();
  opts.targets.push({ ...opts.targets[0] });
  const run = runWatcher(opts);
  const outcome = expect(run).rejects.toThrow('startup failure');
  await firstWatcher();
  instances[0].emit('ready');
  await vi.waitFor(() => expect(instances).toHaveLength(2));
  instances[1].emit('error', new Error('startup failure'));
  await outcome;
  expect(instances.map(w => w.close.mock.calls.length)).toEqual([1, 1]);
});

it.each(['all ready', 'another target starting'])('runtime errors stop every watcher when %s', async phase => {
  const opts = options();
  opts.targets.push({ ...opts.targets[0] });
  const ready = vi.fn();
  const error = new Error('native watch unavailable');
  let failure: unknown;
  const run = runWatcher({ ...opts, onReady: ready }).catch(reason => { failure = reason; });
  try {
    await firstWatcher();
    instances[0].emit('ready');
    await vi.waitFor(() => expect(instances).toHaveLength(2));
    if (phase === 'all ready') {
      instances[1].emit('ready');
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    }
    instances[0].emit('error', error);
    await vi.waitFor(() => expect(instances.map(w => w.close.mock.calls.length)).toEqual([1, 1]), { timeout: 250 });
    await run;
    expect(failure).toBe(error);
    if (phase !== 'all ready') expect(ready).not.toHaveBeenCalled();
    const late = path.join(dir, 'notes', 'late.md');
    fs.writeFileSync(late, 'must not be queued');
    instances[1].emit('add', late);
    await Promise.resolve();
    expect(fs.existsSync(store.path)).toBe(false);
  } finally {
    ac.abort();
    await run;
  }
});

it('runtime errors cancel a later target initial scan without admitting partial results', async () => {
  const stream = new PassThrough({ objectMode: true });
  glob.mockImplementationOnce(() => Readable.from([])).mockImplementation(() => stream);
  const opts = options();
  opts.targets.push({ ...opts.targets[0], initialScan: true });
  let failure: unknown;
  const run = runWatcher(opts).catch(error => { failure = error; });
  try {
    await firstWatcher();
    instances[0].emit('ready');
    await vi.waitFor(() => expect(glob).toHaveBeenCalledTimes(2));
    instances[0].emit('error', new Error('native watch unavailable'));
    await vi.waitFor(() => expect(stream.destroyed).toBe(true), { timeout: 250 });
    await run;
    expect(failure).toMatchObject({ message: 'native watch unavailable' });
    expect(instances).toHaveLength(1);
    expect(instances[0].close).toHaveBeenCalledOnce();
    expect(fs.existsSync(store.path)).toBe(false);
  } finally { ac.abort(); await run; }
});

it('cancellation during initial scanning does not enqueue late results or create watchers', async () => {
  const stream = new PassThrough({ objectMode: true });
  glob.mockImplementation(() => stream);
  const run = runWatcher(options(true));
  ac.abort();
  await run;
  expect(stream.destroyed).toBe(true);
  expect(watch).not.toHaveBeenCalled();
  expect(fs.existsSync(store.path)).toBe(false);
});

it('a close failure waits for other closes and disables callbacks on the unclosed watcher', async () => {
  const opts = options();
  opts.targets.push({ ...opts.targets[0] });
  const run = runWatcher(opts);
  const outcome = expect(run).rejects.toThrow('Failed to close');
  await firstWatcher();
  instances[0].emit('ready');
  await vi.waitFor(() => expect(instances).toHaveLength(2));
  instances[1].emit('ready');
  instances[0].close.mockRejectedValue(new Error('close failure'));
  let finish!: () => void;
  instances[1].close.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  ac.abort();
  await vi.waitFor(() => expect(instances[1].close).toHaveBeenCalledOnce());
  instances[0].emit('change', path.join(dir, 'notes', 'late.md'));
  expect(fs.existsSync(store.path)).toBe(false);
  finish();
  await outcome;
});


it('announces readiness only after every target is ready', async () => {
  const ready = vi.fn();
  const opts = { ...options(), onReady: ready };
  opts.targets.push({ ...opts.targets[0] });
  const run = runWatcher(opts);
  await firstWatcher();
  instances[0].emit('ready');
  await vi.waitFor(() => expect(instances).toHaveLength(2));
  expect(ready).not.toHaveBeenCalled();
  instances[1].emit('ready');
  await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
  ac.abort();
  await run;
});

it('does not resolve or start paused targets, including a temporarily missing folder', async () => {
  const ready = vi.fn();
  const opts = options(true);
  const run = runWatcher({ ...opts, onReady: ready,
    targets: [{ ...opts.targets[0], path: path.join(dir, 'missing'), enabled: false }] });
  expect(ready).toHaveBeenCalledOnce(); expect(glob).not.toHaveBeenCalled(); expect(watch).not.toHaveBeenCalled();
  ac.abort(); await run; expect(fs.existsSync(store.path)).toBe(false);
});

it('validates all type filters before admitting any initial files or starting watchers', async () => {
  const opts = options(true);
  await expect(runWatcher({ ...opts, targets: [...opts.targets, { ...opts.targets[0], extensions: ['.png'] }] }))
    .rejects.toThrow('支持的文件类型');
  expect(glob).not.toHaveBeenCalled(); expect(watch).not.toHaveBeenCalled(); expect(fs.existsSync(store.path)).toBe(false);
});

it('cancels and drains in-flight cloud metadata before returning, rejecting late admissions', async () => {
  const opts = options(); const file = path.join(dir, 'notes/.cloud.md.icloud'); fs.writeFileSync(file, 'placeholder');
  let finish!: () => void; let aborted = false;
  const resolver = vi.fn((_file: string, signal?: AbortSignal) => new Promise<string | null>(resolve => {
    finish = () => resolve(path.join(dir, 'notes/cloud.md'));
    signal!.addEventListener('abort', () => { aborted = true; }, { once: true });
  }));
  const work = runWatcher({ ...opts, resolvePlaceholder: resolver }); await firstWatcher(); instances[0].emit('ready');
  instances[0].emit('add', file); await vi.waitFor(() => expect(resolver).toHaveBeenCalledOnce());
  let ended = false; void work.then(() => { ended = true; }); ac.abort();
  await vi.waitFor(() => expect(aborted).toBe(true)); expect(ended).toBe(false);
  finish(); await work; expect(ended).toBe(true); expect(fs.existsSync(store.path)).toBe(false);
});

it('surfaces metadata failure and closes live watchers instead of silently dropping cloud files', async () => {
  const opts = options(); const file = path.join(dir, 'notes/.cloud.md.icloud'); fs.writeFileSync(file, 'placeholder');
  const work = runWatcher({ ...opts, resolvePlaceholder: async () => { throw new Error('metadata unavailable'); } });
  const outcome = expect(work).rejects.toThrow('metadata unavailable');
  await firstWatcher();
  instances[0].emit('ready'); instances[0].emit('add', file); await outcome;
  expect(instances[0].close).toHaveBeenCalledOnce(); expect(fs.existsSync(store.path)).toBe(false);
});
