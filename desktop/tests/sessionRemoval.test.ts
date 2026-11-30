import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionStore } from '../src/engine/sessionStore.js';
import { SessionManager, type AgentLike } from '../src/engine/sessionManager.js';

let dir: string, store: SessionStore, file: string, bytes: Buffer, backup: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-session-removal-'));
  store = new SessionStore(dir); file = path.join(dir, 'old.jsonl');
  store.create({ id: 'old', title: '历史', model: 'model', createdAt: '2026-11-11' });
  // Unknown fields, line endings and a damaged tail must survive removal too.
  fs.appendFileSync(file, '{ "type":"future", "opaque":true }\r\n{broken');
  bytes = fs.readFileSync(file);
  backup = path.join(dir, 'history/old', createHash('sha256').update(bytes).digest('hex') + '.jsonl');
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('removes only the active listing and retains exact bytes across restart and repeat deletion', () => {
  expect(store.delete('old')).toBe(true);
  expect(fs.readFileSync(backup)).toEqual(bytes);
  const restarted = new SessionStore(dir);
  expect(restarted.load('old')).toBeNull(); expect(restarted.list()).toEqual([]);
  expect(restarted.delete('old')).toBe(false);
  expect(fs.readFileSync(backup)).toEqual(bytes);
  expect(restarted.sourceAccessRecords(dir)).toMatchObject([{ id: 'old', file: backup, incomplete: true }]);
});

it('keeps the active file when retaining history fails', () => {
  const link = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => { throw new Error('disk full'); });
  expect(() => store.delete('old')).toThrow('disk full');
  expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.existsSync(backup)).toBe(false);
  link.mockRestore(); expect(store.delete('old')).toBe(true);
  expect(fs.readFileSync(backup)).toEqual(bytes);
});

it('can resume after interruption between retaining history and removing the active file', () => {
  const unlink = fs.unlinkSync;
  vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
    if (target === file) throw new Error('interrupted');
    return unlink(target);
  });
  expect(() => store.delete('old')).toThrow('interrupted');
  expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.readFileSync(backup)).toEqual(bytes);
  vi.restoreAllMocks(); expect(new SessionStore(dir).delete('old')).toBe(true);
  expect(fs.readdirSync(path.dirname(backup))).toEqual([path.basename(backup)]);
});

it('survives a real process kill immediately before removing the active file', () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs';
    import { SessionStore } from ${JSON.stringify(new URL('../src/engine/sessionStore.ts', import.meta.url).href)};
    const unlink = fs.unlinkSync;
    fs.unlinkSync = file => {
      if (file === ${JSON.stringify(file)}) process.kill(process.pid, 'SIGKILL');
      return unlink(file);
    };
    new SessionStore(${JSON.stringify(dir)}).delete('old');
  `], { env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.node.json', import.meta.url)) }, timeout: 15000 });
  expect(child.error).toBeUndefined(); expect(child.signal, child.stderr.toString()).toBe('SIGKILL');
  expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.readFileSync(backup)).toEqual(bytes);
  expect(new SessionStore(dir).delete('old')).toBe(true);
  expect(fs.readFileSync(backup)).toEqual(bytes);
});

it('does not discard the active file when directory durability fails', () => {
  const sync = fs.fsyncSync;
  vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed');
    return sync(fd);
  });
  expect(() => store.delete('old')).toThrow('directory sync failed');
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it('rejects changed active files and conflicting history without clobbering either', () => {
  expect(() => store.delete('old', 'stale')).toThrow('changed on disk');
  expect(fs.existsSync(path.dirname(backup))).toBe(false);
  fs.mkdirSync(path.dirname(backup), { recursive: true }); fs.writeFileSync(backup, 'different');
  expect(() => store.delete('old')).toThrow('does not match');
  expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.readFileSync(backup, 'utf8')).toBe('different');
});

it.each(['history-dir', 'history-file', 'active-file'] as const)('refuses a %s symlink while preserving the target', kind => {
  const outside = path.join(dir, 'outside'); fs.mkdirSync(outside);
  const target = path.join(outside, 'data'); fs.writeFileSync(target, bytes);
  if (kind === 'history-dir') fs.symlinkSync(outside, path.join(dir, 'history'));
  else if (kind === 'history-file') {
    fs.mkdirSync(path.dirname(backup), { recursive: true }); fs.symlinkSync(target, backup);
  } else { fs.unlinkSync(file); fs.symlinkSync(target, file); }
  expect(() => store.delete('old')).toThrow();
  expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.readFileSync(target)).toEqual(bytes);
});

it('retains in-memory completed output evidence when saving a turn failed', async () => {
  let history: unknown[] = [];
  const agent: AgentLike = {
    async send() { history.push({ role: 'user', content: 'question' }, { role: 'assistant', content: 'completed' }); return 'completed'; },
    exportHistory: () => structuredClone(history), restoreHistory: messages => { history = structuredClone(messages); },
  };
  const manager = new SessionManager(store, () => ({ agent, model: 'model' }), () => {});
  const meta = manager.create();
  const append = vi.spyOn(store, 'appendMessages').mockImplementationOnce(() => { throw new Error('disk full'); });
  expect((await manager.send(meta.id, 'question')).error).toContain('persist failed');
  expect(() => manager.delete(meta.id)).toThrow('尚未保存');
  expect(store.load(meta.id)).not.toBeNull(); expect(manager.resume(meta.id).display).toHaveLength(2);
  append.mockRestore();
});
