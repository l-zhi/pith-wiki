import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readSettingsDocument, updateSettingsDocument, type SettingsHost } from '../src/engine/configUpdate.js';
import { configRecoveryPath, readSettingsSnapshot } from '../../src/configFile.js';
import { editableSoulPath, loadSoul } from '../../src/llm/soul.js';

let dir: string;
let file: string;
let host: SettingsHost;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-settings-doc-'));
  file = path.join(dir, 'SOUL.md');
  host = { stop: vi.fn(async () => {}), start: vi.fn(async () => {}), ready: vi.fn() };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('opening a document preserves all bytes and creates no history', () => {
  const raw = Buffer.from('\uFEFF# Existing\r\n\r\nLine with hard break  \r\n');
  fs.writeFileSync(file, raw);
  expect(readSettingsDocument(file).content).toContain('hard break  \r\n');
  expect(fs.readFileSync(file)).toEqual(raw);
  expect(fs.readdirSync(dir)).toEqual(['SOUL.md']);
});

it('creating a file returns a revision usable for the next edit, including canonical parent paths', async () => {
  file = path.join(dir, 'nested', 'REVIEW.md');
  const before = readSettingsDocument(file);
  const first = await updateSettingsDocument(file, 'first\n', before.revision, host);
  expect(first.revision).toBe(readSettingsDocument(file).revision);
  const second = await updateSettingsDocument(file, 'second\n', first.revision, host);
  expect(fs.readFileSync(file, 'utf8')).toBe('second\n');
  expect(second.revision).toBe(readSettingsDocument(file).revision);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it('stores non-empty Markdown verbatim and retains an exact private recovery copy', async () => {
  const original = Buffer.from('# Old\r\n');
  fs.writeFileSync(file, original);
  const snapshot = readSettingsSnapshot(file);
  const next = '\n# New\r\nHard break  \r\n\n';
  const result = await updateSettingsDocument(file, next, readSettingsDocument(file).revision, host);
  expect(result.content).toBe(next);
  expect(fs.readFileSync(file, 'utf8')).toBe(next);
  const backup = configRecoveryPath(snapshot)!;
  expect(backup.endsWith('.md')).toBe(true);
  expect(fs.readFileSync(backup)).toEqual(original);
  expect(fs.statSync(backup).mode & 0o777).toBe(0o600);
  expect(host.ready).toHaveBeenCalledOnce();
});

it('explicit clearing retains the old document and returns the missing-file revision', async () => {
  fs.writeFileSync(file, 'old override');
  const snapshot = readSettingsSnapshot(file);
  const saved = await updateSettingsDocument(file, ' \n ', readSettingsDocument(file).revision, host);
  expect(saved.content).toBe('');
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.readFileSync(configRecoveryPath(snapshot)!, 'utf8')).toBe('old override');
  expect(saved.revision).toBe(readSettingsDocument(file).revision);
  await updateSettingsDocument(file, 'replacement', saved.revision, host);
  expect(fs.readFileSync(file, 'utf8')).toBe('replacement');
});

it('stale, missing, and cross-document revisions fail before draining work', async () => {
  fs.writeFileSync(file, 'first');
  const old = readSettingsDocument(file);
  fs.writeFileSync(file, 'external');
  const another = readSettingsDocument(path.join(dir, 'REVIEW.md'));
  for (const revision of [old.revision, '', another.revision]) {
    await expect(updateSettingsDocument(file, 'overwrite', revision, host)).rejects.toThrow('文档已变化');
  }
  expect(host.stop).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, 'utf8')).toBe('external');
});

it('invalid UTF-8 and IO errors cannot become an editable empty document', async () => {
  fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0xff]));
  expect(() => readSettingsDocument(file)).toThrow('UTF-8');
  await expect(updateSettingsDocument(file, '', 'invalid', host)).rejects.toThrow('UTF-8');
  expect(fs.readFileSync(file)).toEqual(Buffer.from([0xff, 0xfe, 0xff]));
  expect(() => readSettingsDocument(dir)).toThrow();
  expect(host.stop).not.toHaveBeenCalled();
});

it('unchanged text is a no-op and does not interrupt running work', async () => {
  fs.writeFileSync(file, 'same');
  const current = readSettingsDocument(file);
  expect(await updateSettingsDocument(file, 'same', current.revision, host)).toEqual(current);
  expect(host.stop).not.toHaveBeenCalled();
  expect(fs.readdirSync(dir)).toEqual(['SOUL.md']);
});

it('a failed new host restores the exact prior document before restarting the old host', async () => {
  const old = '\uFEFF# Original\r\n';
  fs.writeFileSync(file, old);
  const start = vi.fn(async () => {
    if (fs.readFileSync(file, 'utf8') !== old) throw new Error('candidate failed');
  });
  await expect(updateSettingsDocument(file, 'candidate', readSettingsDocument(file).revision, { ...host, start })).rejects.toThrow('已恢复');
  expect(fs.readFileSync(file, 'utf8')).toBe(old);
  expect(start).toHaveBeenCalledTimes(2);
});

it('a failed atomic replace leaves the old document usable and removes temporary files', async () => {
  fs.writeFileSync(file, 'old');
  vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full'); });
  await expect(updateSettingsDocument(file, 'new', readSettingsDocument(file).revision, host)).rejects.toThrow('已恢复');
  expect(fs.readFileSync(file, 'utf8')).toBe('old');
  expect(fs.readdirSync(dir).some(name => name.endsWith('.tmp'))).toBe(false);
});

it('restoration never overwrites an edit made during failed initialization', async () => {
  fs.writeFileSync(file, 'old');
  const start = vi.fn(async () => { fs.writeFileSync(file, 'external'); throw new Error('failed'); });
  await expect(updateSettingsDocument(file, 'new', readSettingsDocument(file).revision, { ...host, start })).rejects.toThrow('恢复未完成');
  expect(fs.readFileSync(file, 'utf8')).toBe('external');
  expect(start).toHaveBeenCalledOnce();
});

it('the editable SOUL path matches the configured runtime override and preserves project additions', () => {
  vi.stubEnv('PITH_WIKI_HOME', dir);
  vi.stubEnv('PITH_WIKI_SOUL', path.join(dir, 'env.md'));
  const explicit = path.join(dir, 'custom.md');
  fs.writeFileSync(explicit, 'custom voice');
  const opts = { soulFile: explicit, workspaceRoot: dir };
  expect(editableSoulPath(opts)).toBe(explicit);
  expect(loadSoul(opts)).toEqual({ content: 'custom voice', sources: [explicit] });
  expect(editableSoulPath({ workspaceRoot: dir })).toBe(path.join(dir, 'env.md'));
  vi.stubEnv('PITH_WIKI_SOUL', '');
  expect(editableSoulPath({ workspaceRoot: path.join(dir, 'project') })).toBe(file);
});
