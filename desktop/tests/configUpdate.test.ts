import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readConfigSnapshot } from '../../src/configFile.js';
import { applyConfigSecrets, loadConfigFromEnv } from '../../src/config.js';
import { EngineCleanupError } from '../src/engine/requestLifecycle.js';
import { updateEngineConfig } from '../src/engine/configUpdate.js';

let dir: string;
let file: string;
let env: NodeJS.ProcessEnv;
const key = 'PITH_CONFIG_UPDATE_TEST_SECRET';
beforeEach(() => {
  env = { ...process.env };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-config-update-'));
  file = path.join(dir, 'config.json');
  process.env.PITH_WIKI_CONFIG_PATH = file;
  delete process.env[key];
});
afterEach(() => {
  vi.restoreAllMocks();
  applyConfigSecrets({});
  process.env = env;
  fs.rmSync(dir, { recursive: true, force: true });
});

it('validates before stopping and never writes an invalid candidate', async () => {
  fs.writeFileSync(file, '{}\n');
  const before = readConfigSnapshot();
  const host = { stop: vi.fn(), start: vi.fn(), ready: vi.fn() };
  await expect(updateEngineConfig(before, { activeProvider: 'missing' }, host)).rejects.toThrow();
  expect(host.stop).not.toHaveBeenCalled();
  expect(fs.readFileSync(file)).toEqual(before.raw);
});

it('does not save when existing work cannot drain', async () => {
  fs.writeFileSync(file, '{}');
  const before = readConfigSnapshot();
  const host = { stop: vi.fn().mockRejectedValue(new Error('unsaved session')), start: vi.fn(), ready: vi.fn() };
  await expect(updateEngineConfig(before, { readOnly: true }, host)).rejects.toThrow('unsaved session');
  expect(fs.readFileSync(file)).toEqual(before.raw);
  expect(host.start).not.toHaveBeenCalled();
});

it('drains before commit and starts once with the persisted config', async () => {
  const before = readConfigSnapshot();
  const events: string[] = [];
  await updateEngineConfig(before, { readOnly: true }, {
    stop: async () => { expect(fs.existsSync(file)).toBe(false); events.push('stop'); },
    start: async () => { expect(loadConfigFromEnv().readOnly).toBe(true); events.push('start'); },
    ready: () => events.push('ready'),
  });
  expect(events).toEqual(['stop', 'start', 'ready']);
});

it('restores exact old bytes and credentials after candidate initialization fails', async () => {
  fs.writeFileSync(file, JSON.stringify({ secrets: { [key]: 'old' }, unknown: [1] }) + '\r\n');
  loadConfigFromEnv();
  const before = readConfigSnapshot();
  const start = vi.fn(async () => {
    const cfg = loadConfigFromEnv();
    if (cfg.readOnly) {
      expect(process.env[key]).toBe('new');
      throw new Error('do not expose a candidate credential');
    }
    expect(process.env[key]).toBe('old');
  });
  const ready = vi.fn();
  await expect(updateEngineConfig(before, { readOnly: true, secrets: { [key]: 'new' } }, { stop: async () => {}, start, ready })).rejects.toThrow('已恢复');
  expect(fs.readFileSync(file)).toEqual(before.raw);
  expect(process.env[key]).toBe('old');
  expect(start).toHaveBeenCalledTimes(2);
  expect(ready).toHaveBeenCalledTimes(1);
});

it('restores no-file state if initial onboarding fails', async () => {
  const before = readConfigSnapshot();
  const start = vi.fn(async () => { if (fs.existsSync(file)) throw new Error('fail'); });
  await expect(updateEngineConfig(before, {}, { stop: async () => {}, start, ready: () => {} })).rejects.toThrow('已恢复');
  expect(fs.existsSync(file)).toBe(false);
  expect(start).toHaveBeenCalledTimes(2);
});

it('keeps an external edit intact and reports incomplete recovery rather than starting it', async () => {
  fs.writeFileSync(file, '{}');
  const before = readConfigSnapshot();
  const start = vi.fn(async () => {
    loadConfigFromEnv();
    expect(process.env[key]).toBe('rejected');
    fs.writeFileSync(file, '{"external":true}');
    throw new Error('failed');
  });
  await expect(updateEngineConfig(before, { readOnly: true, secrets: { [key]: 'rejected' } }, { stop: async () => {}, start, ready: () => {} })).rejects.toThrow('恢复未完成');
  expect(process.env[key]).toBeUndefined();
  expect(fs.readFileSync(file, 'utf8')).toBe('{"external":true}');
  expect(start).toHaveBeenCalledTimes(1);
});


it('restores rejected config bytes but never starts a second host after uncertain cleanup', async () => {
  fs.writeFileSync(file, '{"unknown":"keep"}\r\n');
  const previous = readConfigSnapshot();
  const start = vi.fn(async () => { throw new EngineCleanupError(new Error('start'), new Error('close')); });
  await expect(updateEngineConfig(previous, { readOnly: true }, { stop: async () => {}, start, ready: vi.fn() })).rejects.toThrow('恢复未完成');
  expect(start).toHaveBeenCalledOnce();
  expect(fs.readFileSync(file)).toEqual(previous.raw);
});
