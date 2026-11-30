import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configuredBackupPaths, inspectBackup, createBackup, verifyBackup, restoreBackupCopy, recoveryCopyReport } from '../src/maintenance/backup.js';
import { previewConfigFile } from '../src/config.js';

let dir: string;
let source: string;
let backup: string;
let recovery: string;
let oldBytes: Buffer;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-backup-')));
  source = path.join(dir, 'source'); backup = path.join(dir, 'backup'); recovery = path.join(dir, 'recovery');
  fs.mkdirSync(path.join(source, 'work', '.cache'), { recursive: true });
  fs.mkdirSync(path.join(source, 'empty'));
  oldBytes = Buffer.from('\uFEFF---\r\nid: duplicate\r\nunknown: [keep, this]\r\n---\r\nold wiki\r\n');
  fs.writeFileSync(path.join(source, 'work', 'one.md'), oldBytes);
  fs.writeFileSync(path.join(source, 'work', 'two.md'), oldBytes);
  fs.writeFileSync(path.join(source, 'work', '.cache', 'original.md'), Buffer.from([0, 1, 255, 4]));
  fs.writeFileSync(path.join(source, 'config.json'), '{"secret":"private","future":{}}');
  fs.writeFileSync(path.join(source, 'broken.jsonl'), 'invalid\n');
  fs.writeFileSync(path.join(source, 'run.sh'), '#!/bin/sh\ntrue\n', { mode: 0o755 });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

it('inventories full bytes, hidden sidecars, duplicate content, invalid state and empty directories without writing', async () => {
  const before = fs.statSync(source).mtimeMs;
  const report = await inspectBackup([source, path.join(source, 'work')]);
  expect(report.roots).toHaveLength(1);
  expect(report.issues).toEqual([]);
  expect(report.roots[0].entries.filter(item => item.kind === 'file')).toHaveLength(6);
  expect(report.roots[0].entries.map(item => item.path)).toContain('empty');
  expect(fs.statSync(source).mtimeMs).toBe(before);
  expect(fs.readFileSync(path.join(source, 'work', 'one.md'))).toEqual(oldBytes);
});

it('creates a private verified backup and restores only to a separate directory', async () => {
  const manifest = await createBackup([source, path.join(dir, 'absent')], backup);
  expect(manifest.roots.find(root => root.source.endsWith('/absent'))?.entries).toEqual([]);
  const index = manifest.roots.findIndex(root => root.source === source);
  const root = path.join(backup, 'data', `root-${index}`);
  expect(fs.statSync(backup).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(backup, 'manifest.json')).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.join(root, 'config.json')).mode & 0o777).toBe(0o600);
  await restoreBackupCopy(backup, recovery);
  expect(await verifyBackup(recovery)).toEqual(manifest);
  const restored = path.join(recovery, 'data', `root-${index}`);
  expect(fs.readFileSync(path.join(restored, 'work', 'one.md'))).toEqual(oldBytes);
  expect(fs.readFileSync(path.join(restored, 'work', 'two.md'))).toEqual(oldBytes);
  expect(fs.readFileSync(path.join(restored, 'broken.jsonl'), 'utf8')).toBe('invalid\n');
  expect(fs.statSync(path.join(restored, 'run.sh')).mode & 0o777).toBe(0o700);
  expect(fs.readFileSync(path.join(source, 'work', 'one.md'))).toEqual(oldBytes);
});

it.each(['changed', 'missing', 'extra', 'symlink'])('rejects damaged backup: %s', async kind => {
  await createBackup([source], backup);
  const file = path.join(backup, 'data', 'root-0', 'config.json');
  if (kind === 'changed') fs.writeFileSync(file, 'changed');
  if (kind === 'missing') fs.unlinkSync(file);
  if (kind === 'extra') fs.writeFileSync(`${file}.extra`, 'extra');
  if (kind === 'symlink') { fs.unlinkSync(file); fs.symlinkSync(path.join(source, 'config.json'), file); }
  await expect(verifyBackup(backup)).rejects.toThrow();
  await expect(restoreBackupCopy(backup, recovery)).rejects.toThrow();
  expect(fs.existsSync(recovery)).toBe(false);
});

it('rejects a symlink used in place of a stored root or data directory', async () => {
  await createBackup([source], backup);
  const root = path.join(backup, 'data', 'root-0');
  fs.renameSync(root, `${root}-saved`);
  fs.symlinkSync(source, root);
  await expect(verifyBackup(backup)).rejects.toThrow(/Symbolic/);
  fs.unlinkSync(root); fs.renameSync(`${root}-saved`, root);
  fs.renameSync(path.join(backup, 'data'), path.join(backup, 'old-data'));
  fs.symlinkSync(path.join(backup, 'old-data'), path.join(backup, 'data'));
  await expect(verifyBackup(backup)).rejects.toThrow(/data directory/);
});

it('reports nested symlinks without following them and refuses an incomplete backup', async () => {
  fs.symlinkSync(dir, path.join(source, 'loop'));
  const report = await inspectBackup([source]);
  expect(report.issues).toHaveLength(1);
  expect(report.issues[0].message).toMatch(/Symbolic/);
  await expect(createBackup([source], backup)).rejects.toThrow(/inspection/);
  expect(fs.existsSync(backup)).toBe(false);
});

it('never reuses an existing backup or writes a destination inside source trees, including aliases', async () => {
  await createBackup([source], backup);
  const manifest = fs.readFileSync(path.join(backup, 'manifest.json'));
  await expect(createBackup([source], backup)).rejects.toThrow();
  await expect(createBackup([source], path.join(source, 'backup'))).rejects.toThrow(/outside/);
  fs.symlinkSync(source, path.join(dir, 'alias'));
  await expect(createBackup([source], path.join(dir, 'alias', 'backup'))).rejects.toThrow(/outside/);
  await expect(restoreBackupCopy(backup, path.join(source, 'restored'))).rejects.toThrow(/outside/);
  await expect(restoreBackupCopy(backup, recovery, [dir])).rejects.toThrow(/outside/);
  expect(fs.readFileSync(path.join(backup, 'manifest.json'))).toEqual(manifest);
});

it('rejects traversal and duplicate paths in a modified manifest without writing recovery', async () => {
  await createBackup([source], backup);
  const file = path.join(backup, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.roots[0].entries.push({ path: '../escape', kind: 'directory', mode: 448 });
  fs.writeFileSync(file, JSON.stringify(manifest));
  await expect(restoreBackupCopy(backup, recovery)).rejects.toThrow(/relative path/);
  expect(fs.existsSync(recovery)).toBe(false);
  manifest.roots[0].entries.pop(); manifest.roots[0].entries.push(manifest.roots[0].entries[0]);
  fs.writeFileSync(file, JSON.stringify(manifest));
  await expect(verifyBackup(backup)).rejects.toThrow(/Duplicate/);
});

it('detects a file added after inventory and leaves the failed copy unpublished', async () => {
  const open = fs.promises.open;
  let changed = false;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    if (!changed && String(args[0]).startsWith(backup) && args[1] === 'wx') {
      changed = true;
      fs.writeFileSync(path.join(source, 'arrived.md'), 'new');
    }
    return open(...args);
  });
  await expect(createBackup([source], backup)).rejects.toThrow(/Sources changed/);
  expect(fs.existsSync(path.join(backup, 'manifest.json'))).toBe(false);
  await expect(verifyBackup(backup)).rejects.toThrow();
});

it('disk write failure preserves source bytes and does not publish a complete backup', async () => {
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    if (String(args[0]).startsWith(backup) && args[1] === 'wx') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return open(...args);
  });
  await expect(createBackup([source], backup)).rejects.toThrow(/disk full/);
  expect(fs.readFileSync(path.join(source, 'work', 'one.md'))).toEqual(oldBytes);
  expect(fs.existsSync(path.join(backup, 'manifest.json'))).toBe(false);
});

it('excludes only the explicitly held worker lock and records that exclusion', async () => {
  const lock = path.join(source, 'queue.json.lock'); fs.writeFileSync(lock, 'running');
  const report = await createBackup([source], backup, [lock]);
  expect(report.excluded).toEqual([lock]);
  expect(report.roots[0].entries.some(entry => entry.path.endsWith('.lock'))).toBe(false);
  expect(fs.readFileSync(lock, 'utf8')).toBe('running');
});

it('collects custom configured locations without traversing external original/watch directories', () => {
  vi.stubEnv('PITH_WIKI_HOME', source);
  const file = path.join(dir, 'external-config.json'); vi.stubEnv('PITH_WIKI_CONFIG_PATH', file);
  const config = previewConfigFile({
    outputDir: path.join(dir, 'output'), queueStatePath: path.join(dir, 'queue.json'),
    scheduleStatePath: path.join(dir, 'schedule.json'), skillDirs: [path.join(dir, 'skills')],
    soulFile: path.join(dir, 'SOUL.md'), watchDirs: [{ path: path.join(dir, 'originals'), collection: 'work' }],
  }, { workspaceRoot: source, wikiRoot: path.join(dir, 'wiki') });
  const paths = configuredBackupPaths(config);
  expect(paths).toContain(file);
  expect(paths).toContain(`${file}.history`);
  expect(paths).toContain(path.join(dir, 'skills'));
  expect(paths).toContain(path.join(dir, 'wiki'));
  expect(paths).not.toContain(path.join(dir, 'originals'));
});

it('honors cancellation before inspecting or creating a destination', async () => {
  const controller = new AbortController(); controller.abort();
  await expect(inspectBackup([source], [], { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  await expect(createBackup([source], backup, [], { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(fs.existsSync(backup)).toBe(false);
});

it('stops a copy between files without publishing a manifest or deleting source bytes', async () => {
  const controller = new AbortController();
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).startsWith(backup) && args[1] === 'wx') controller.abort();
    return handle;
  });
  await expect(createBackup([source], backup, [], { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(fs.existsSync(path.join(backup, 'manifest.json'))).toBe(false);
  expect(fs.readFileSync(path.join(source, 'work', 'one.md'))).toEqual(oldBytes);
});

it('reports real phases and keeps a completed copy when final verification is cancelled', async () => {
  const controller = new AbortController();
  const phases: string[] = [];
  await expect(createBackup([source], backup, [], { signal: controller.signal, onPhase: phase => {
    phases.push(phase);
    if (phase === 'verifying') controller.abort();
  } })).rejects.toMatchObject({ name: 'AbortError' });
  expect(phases).toEqual(['inspecting', 'copying', 'inspecting', 'verifying']);
  await expect(verifyBackup(backup)).resolves.toMatchObject({ version: 1 });
  const recoveryController = new AbortController();
  await expect(restoreBackupCopy(backup, recovery, [], { signal: recoveryController.signal,
    onPhase: phase => { if (phase === 'restoring') recoveryController.abort(); },
  })).rejects.toMatchObject({ name: 'AbortError' });
  expect(fs.existsSync(path.join(recovery, 'manifest.json'))).toBe(false);
});

it('maps legacy copies without claiming unrecorded cache coverage', async () => {
  const manifest = await createBackup([source, path.join(dir, 'absent')], backup);
  const report = recoveryCopyReport(backup, manifest);
  expect(report.referenceCoverage).toBe('unknown');
  expect(report.cacheReferences).toEqual([]);
  expect(report.roots.find(root => root.source === source)).toMatchObject({ kind: 'directory', files: 6 });
  expect(report.roots.find(root => root.source === path.join(dir, 'absent'))).toMatchObject({ kind: 'missing', files: 0 });
});

it.each(['duplicate', 'nested', 'noncanonical'])('rejects ambiguous recovery source mapping: %s', async kind => {
  const manifest = await createBackup([source, path.join(dir, 'absent')], backup);
  if (kind === 'duplicate') manifest.roots[1].source = manifest.roots[0].source;
  if (kind === 'nested') manifest.roots[1].source = path.join(manifest.roots[0].source, 'nested');
  if (kind === 'noncanonical') manifest.roots[1].source = `${dir}/other/../absent`;
  fs.writeFileSync(path.join(backup, 'manifest.json'), JSON.stringify(manifest));
  await expect(restoreBackupCopy(backup, recovery)).rejects.toThrow(/source path/);
  expect(fs.existsSync(recovery)).toBe(false);
});
