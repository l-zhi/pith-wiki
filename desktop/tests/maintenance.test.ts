import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewConfigFile, type Config } from '../../src/config.js';
import { verifyBackup, planConfiguredBackup, type BackupManifest } from '../../src/maintenance/backup.js';
import { QueueStore, QueueLockedError } from '../../src/wiki/queue/store.js';
import { backupStoppedEngine, prepareUpdateBackup, maintenanceCopyResult } from '../src/engine/maintenance.js';
import { EngineCleanupError } from '../src/engine/requestLifecycle.js';
import { acquireProfileLock, profileRuntimePaths } from '../../src/runtime/profileLock.js';
let dir: string;
let home: string;
let config: Config;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-maintenance-'));
  home = path.join(dir, 'home'); fs.mkdirSync(home);
  vi.stubEnv('PITH_WIKI_HOME', home);
  vi.stubEnv('PITH_WIKI_CONFIG_PATH', path.join(home, 'config.json'));
  config = previewConfigFile({ skillDirs: [], securityRulesFiles: [] }, {
    workspaceRoot: home, wikiRoot: path.join(home, 'wiki'), queueStatePath: path.join(home, 'queue.json'),
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('excludes desktop ownership artifacts even when a configured data root contains the profile parent', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-owner-backup-'));
  const owner = acquireProfileLock(home);
  try {
    config = { ...config, wikiRoot: dir };
    const file = path.join(home, 'old.md'); fs.writeFileSync(file, 'Original Wiki\r\n');
    const result = await backupStoppedEngine(config, path.join(outside, 'copy'), {
      stop: async () => { owner.assertOwned(); }, start: async () => { owner.assertOwned(); }, ready: () => {},
    });
    owner.assertOwned();
    const manifest = await verifyBackup(result.directory);
    expect(manifest.excluded).toEqual(expect.arrayContaining(profileRuntimePaths(home)));
    expect(manifest.roots.flatMap(root => root.entries.map(entry => entry.path)).some(file => file.includes('.desktop-host'))).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('Original Wiki\r\n');
  } finally { owner.release(); fs.rmSync(outside, { recursive: true, force: true }); }
});

it('holds a verified update backup and both queue locks until an explicit, idempotent resume', async () => {
  const file = path.join(home, 'legacy.md'); const original = Buffer.from('---\nunknown: keep\n---\n原文\r\n');
  fs.writeFileSync(file, original);
  const store = new QueueStore(config.queueStatePath);
  const start = vi.fn(async () => {
    const release = store.acquireLock(); release();
    store.mutate(state => { state.counter = 23; });
  });
  const ready = vi.fn();
  const lease = await prepareUpdateBackup(config, path.join(dir, 'upgrade'), { stop: async () => {}, start, ready });
  try {
    await expect(verifyBackup(lease.result.directory)).resolves.toMatchObject({ version: 3 });
    expect(start).not.toHaveBeenCalled();
    expect(() => store.acquireLock()).toThrow();
    expect(() => store.mutate(state => { state.counter = 99; })).toThrow(/already active/);
    const first = lease.resume(); expect(lease.resume()).toBe(first); await first;
    expect(start).toHaveBeenCalledTimes(1); expect(ready).toHaveBeenCalledTimes(1);
    expect(store.load().counter).toBe(23);
    expect(fs.readFileSync(file)).toEqual(original);
  } finally { lease.release(); }
});

it('can release an update preparation for shutdown without starting another writer', async () => {
  const start = vi.fn(async () => {});
  const lease = await prepareUpdateBackup(config, path.join(dir, 'upgrade'), { stop: async () => {}, start, ready: vi.fn() });
  lease.release(); lease.release();
  expect(start).not.toHaveBeenCalled();
  const release = new QueueStore(config.queueStatePath).acquireLock(); release();
  await expect(lease.resume()).rejects.toThrow('released for shutdown');
  expect(start).not.toHaveBeenCalled();
});

it('resumes after cancelled update preparation and retains every original byte', async () => {
  const controller = new AbortController();
  const file = path.join(home, 'keep.md'); fs.writeFileSync(file, '原有内容');
  const start = vi.fn(async () => {}); const ready = vi.fn();
  await expect(prepareUpdateBackup(config, path.join(dir, 'upgrade'), {
    stop: async () => { controller.abort(); }, start, ready,
  }, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(start).toHaveBeenCalledTimes(1); expect(ready).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(file, 'utf8')).toBe('原有内容');
  const release = new QueueStore(config.queueStatePath).acquireLock(); release();
});

it('preserves the earlier backup and resumes if the update destination already exists', async () => {
  const destination = path.join(dir, 'upgrade'); fs.mkdirSync(destination); fs.writeFileSync(path.join(destination, 'keep'), 'earlier');
  const start = vi.fn(async () => {}); const ready = vi.fn();
  await expect(prepareUpdateBackup(config, destination, { stop: async () => {}, start, ready })).rejects.toThrow();
  expect(start).toHaveBeenCalledTimes(1); expect(ready).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(path.join(destination, 'keep'), 'utf8')).toBe('earlier');
});

it('never resumes a host whose update preparation failed to drain writers', async () => {
  const start = vi.fn(async () => {});
  await expect(prepareUpdateBackup(config, path.join(dir, 'upgrade'), {
    stop: async () => { throw new Error('unsaved session'); }, start, ready: vi.fn(),
  })).rejects.toBeInstanceOf(EngineCleanupError);
  expect(start).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(dir, 'upgrade'))).toBe(false);
});

it('keeps the backup and does not retry a failed resume or announce ready', async () => {
  const start = vi.fn(async () => { throw new Error('startup failed'); }); const ready = vi.fn();
  const lease = await prepareUpdateBackup(config, path.join(dir, 'upgrade'), { stop: async () => {}, start, ready });
  try {
    const first = lease.resume();
    await expect(first).rejects.toBeInstanceOf(EngineCleanupError);
    expect(lease.resume()).toBe(first);
    expect(start).toHaveBeenCalledTimes(1); expect(ready).not.toHaveBeenCalled();
    await expect(verifyBackup(lease.result.directory)).resolves.toMatchObject({ version: 3 });
  } finally { lease.release(); }
});

it.each([backupStoppedEngine, prepareUpdateBackup])('fails closed when backup lock cleanup cannot be confirmed', async backup => {
  vi.spyOn(QueueStore.prototype, 'acquireLock').mockReturnValue(() => { throw new Error('lock release failed'); });
  const start = vi.fn(async () => {}); const ready = vi.fn();
  const destination = path.join(dir, 'existing'); fs.mkdirSync(destination);
  await expect(backup(config, destination, { stop: async () => {}, start, ready })).rejects.toBeInstanceOf(EngineCleanupError);
  expect(start).not.toHaveBeenCalled(); expect(ready).not.toHaveBeenCalled();
});

it('backs up after writer drain and final flush, releases lock before restarting, then announces ready', async () => {
  const order: string[] = [];
  const destination = path.join(dir, 'backup');
  let rejectedConcurrentWrite = false;
  const result = await backupStoppedEngine(config, destination, {
    stop: async () => { await Promise.resolve(); fs.writeFileSync(path.join(home, 'last-write'), 'flushed'); order.push('stopped'); },
    start: async () => {
      expect(fs.existsSync(`${config.queueStatePath}.lock`)).toBe(false);
      expect(fs.existsSync(path.join(destination, 'manifest.json'))).toBe(true);
      order.push('started');
    },
    ready: () => { order.push('ready'); },
  }, { onPhase: phase => {
    if (phase !== 'copying') return;
    expect(() => new QueueStore(config.queueStatePath).mutate(state => { state.counter = 999; })).toThrow(/already active/);
    rejectedConcurrentWrite = true;
  } });
  expect(rejectedConcurrentWrite).toBe(true);
  expect(order).toEqual(['stopped', 'started', 'ready']);
  expect(result.files).toBe(1);
  expect(result.recovery?.roots.find(root => root.source === fs.realpathSync(home))?.copyPath).toBe(path.join(fs.realpathSync(destination), 'data', 'root-0'));
  const manifest = await verifyBackup(destination);
  expect(manifest.roots[0].entries.some(entry => entry.path === 'last-write')).toBe(true);
  expect(manifest.excluded).toHaveLength(5); // worker, queue mutation, and desktop host runtime paths
  expect(manifest.excluded).toEqual(expect.arrayContaining(profileRuntimePaths(home)));
  expect(manifest.roots.flatMap(root => root.entries).some(entry => entry.path.includes('write-lock'))).toBe(false);
});

it('bounds the IPC recovery preview, keeps totals exact and prioritizes unavailable cache references', () => {
  const file = path.join(home, 'saved.md');
  const manifest: BackupManifest = { version: 2, createdAt: '2026-11-11', excluded: [], warnings: [],
    roots: [{ source: home, entries: [
      { path: '', kind: 'directory', mode: 448 },
      { path: 'saved.md', kind: 'file', mode: 384, bytes: 12, sha256: 'a'.repeat(64) },
    ] }],
    cacheReferences: [...Array.from({ length: 120 }, () => ({ wikiPath: file, cachePath: file, resolvedPath: file })),
      { wikiPath: file, cachePath: 'unresolved' }],
  };
  const result = maintenanceCopyResult(dir, manifest);
  expect(result).toMatchObject({ files: 1, bytes: 12, recovery: {
    cacheCount: 121, availableCaches: 120, unavailableCaches: 1, referenceCoverage: 'recorded',
    configuration: { coverage: 'unknown', bindings: [], bindingCount: 0, copiedCount: 0 },
  } });
  expect(result.recovery?.caches).toHaveLength(100);
  expect(result.recovery?.caches[0]).toMatchObject({ cachePath: 'unresolved', status: 'unresolved' });
  expect(manifest.cacheReferences[0].cachePath).toBe(file);
});

it('does not copy or start a second writer if stopping failed', async () => {
  const start = vi.fn();
  await expect(backupStoppedEngine(config, path.join(dir, 'backup'), {
    stop: async () => { throw new Error('flush failed'); }, start, ready: vi.fn(),
  })).rejects.toThrow('flush failed');
  expect(start).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(dir, 'backup'))).toBe(false);
});

it('refuses an external worker lock and restarts the host after a rejected backup', async () => {
  const release = new QueueStore(config.queueStatePath).acquireLock();
  const start = vi.fn(async () => {});
  try {
    await expect(backupStoppedEngine(config, path.join(dir, 'backup'), {
      stop: async () => {}, start, ready: vi.fn(),
    })).rejects.toBeInstanceOf(QueueLockedError);
    expect(start).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(`${config.queueStatePath}.lock`)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'backup'))).toBe(false);
  } finally { release(); }
});

it('restores normal service after a failed snapshot without deleting the last good backup', async () => {
  const destination = path.join(dir, 'existing'); fs.mkdirSync(destination); fs.writeFileSync(path.join(destination, 'keep'), 'old');
  const start = vi.fn(async () => {});
  await expect(backupStoppedEngine(config, destination, { stop: async () => {}, start, ready: vi.fn() })).rejects.toThrow();
  expect(start).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(path.join(destination, 'keep'), 'utf8')).toBe('old');
  expect(fs.existsSync(`${config.queueStatePath}.lock`)).toBe(false);
});

it('preserves a verified backup and reports restart failure separately', async () => {
  const destination = path.join(dir, 'backup');
  const ready = vi.fn();
  await expect(backupStoppedEngine(config, destination, {
    stop: async () => {}, start: async () => { throw new Error('startup failed'); }, ready,
  })).rejects.toThrow(/Backup saved.*could not restart/);
  await expect(verifyBackup(destination)).resolves.toMatchObject({ version: 3 });
  expect(ready).not.toHaveBeenCalled();
});

it('restarts the stopped host after cancellation and waits for that restart before returning', async () => {
  const controller = new AbortController();
  const start = vi.fn(async () => {});
  const ready = vi.fn();
  await expect(backupStoppedEngine(config, path.join(dir, 'backup'), {
    stop: async () => { controller.abort(); }, start, ready,
  }, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(start).toHaveBeenCalledTimes(1);
  expect(ready).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(`${config.queueStatePath}.lock`)).toBe(false);
});

it('cancels a request waiting at the admission gate before its body starts', async () => {
  const { cancelMaintenance, runMaintenance } = await import('../src/engine/maintenance.js');
  const id = crypto.randomUUID(); const run = vi.fn(async () => {});
  cancelMaintenance(id);
  await expect(runMaintenance(id, run)).rejects.toMatchObject({ name: 'AbortError' });
  expect(run).not.toHaveBeenCalled();
});

it('matches cancellation to the operation and reports live status', async () => {
  const { cancelMaintenance, runMaintenance, maintenanceActive } = await import('../src/engine/maintenance.js');
  const id = crypto.randomUUID();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const work = runMaintenance(id, async signal => { await wait; signal.throwIfAborted(); });
  expect(maintenanceActive(id)).toBe(true);
  cancelMaintenance('other-operation');
  expect(maintenanceActive(id)).toBe(true);
  cancelMaintenance(id); release();
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect(maintenanceActive(id)).toBe(false);
});

it('includes a configured external source cache and returns missing-cache warnings to the UI', async () => {
  const cacheDir = path.join(dir, 'cache'); fs.mkdirSync(cacheDir);
  const cache = path.join(cacheDir, 'original.md'); fs.writeFileSync(cache, 'only original');
  const missing = path.join(cacheDir, 'missing.md');
  fs.mkdirSync(path.join(config.wikiRoot, 'work'), { recursive: true });
  for (const [name, source] of [['one', cache], ['two', missing]])
    fs.writeFileSync(path.join(config.wikiRoot, 'work', `${name}.md`), `---\nsource:\n  cachePath: ${JSON.stringify(source)}\n---\nunchanged`);
  const destination = path.join(dir, 'backup');
  const result = await backupStoppedEngine({ ...config, additionalReadPaths: [cacheDir] }, destination, {
    stop: async () => {}, start: async () => {}, ready: () => {},
  });
  expect(result.warnings).toEqual([expect.objectContaining({ message: expect.stringContaining('missing') })]);
  const manifest = await verifyBackup(destination);
  expect(manifest).toMatchObject({ version: 3, warnings: result.warnings });
  expect(manifest.roots.some(root => root.source === fs.realpathSync(cache))).toBe(true);
});


it('bounds effective-path previews and reports every missing binding in its totals', async () => {
  const saved = path.join(home, 'saved.md'); fs.writeFileSync(saved, 'source');
  config.additionalReadPaths = Array.from({ length: 120 }, () => saved);
  config.skillDirs = [path.join(home, 'missing-skills')];
  const plan = await planConfiguredBackup(config);
  const manifest: BackupManifest = { version: 3, createdAt: '2026-11-11', excluded: [], warnings: [],
    cacheReferences: [], layout: plan.layout,
    roots: [{ source: fs.realpathSync(home), entries: [{ path: '', kind: 'directory', mode: 448 },
      { path: 'saved.md', kind: 'file', mode: 384, bytes: 6, sha256: 'a'.repeat(64) }] }],
  };
  const result = maintenanceCopyResult(dir, manifest).recovery!.configuration;
  expect(result.bindingCount).toBe(132);
  expect(result.copiedCount).toBe(122); // Home/workspace plus the 120 explicit file grants.
  expect(result.bindings).toHaveLength(100);
  expect(result.bindings[0].status).toBe('not-in-copy');
  expect(result.bindings.some(binding => binding.field === 'skillDirs[0]')).toBe(true);
  expect(manifest.layout.additionalReadPaths).toHaveLength(120);
});
