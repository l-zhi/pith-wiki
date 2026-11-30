import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyConfigSecrets, loadConfigFromEnv, previewConfigFile, resolveProviderEntry } from '../src/config.js';
import { configFilePath, configRevision, readConfigForUpdate, readConfigSnapshot, saveConfigSnapshot, restoreConfigSnapshot } from '../src/configFile.js';

let dir: string;
let file: string;
const key = 'PITH_TEST_SECRET_OWNERSHIP';
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  env = { ...process.env };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-config-persist-'));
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

const provider = { baseURL: 'https://example.test/v1', model: 'test', apiKeyEnv: key };

describe('config.json preservation', () => {
  it('reads legacy bytes without rewriting and saves unknown fields with a private exact recovery copy', () => {
    const original = Buffer.from('\uFEFF{\r\n "secrets": {"PRIVATE": "sentinel"}, "future": {"data": [1,2]}\r\n}\r\n');
    fs.writeFileSync(file, original);
    const before = readConfigSnapshot();
    expect(configFilePath()).toBe(file);
    expect(fs.readFileSync(file)).toEqual(original);
    const after = saveConfigSnapshot(before, { ...before.data, readOnly: true });
    expect(after.data.future).toEqual({ data: [1, 2] });
    expect(after.data.configVersion).toBe(1);
    const backups = fs.readdirSync(`${file}.history`);
    expect(backups).toHaveLength(1);
    const backup = path.join(`${file}.history`, backups[0]);
    expect(fs.readFileSync(backup)).toEqual(original);
    expect(fs.statSync(backup).mode & 0o777).toBe(0o600);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    restoreConfigSnapshot(after, before);
    expect(fs.readFileSync(file)).toEqual(original);
  });

  it.each(['{bad sentinel', 'null', '[]', '{"configVersion":99,"key":"sentinel"}'])('rejects invalid or future config without writes or secret disclosure: %s', raw => {
    fs.writeFileSync(file, raw);
    expect(() => readConfigSnapshot()).toThrow();
    try { readConfigSnapshot(); } catch (err) { expect(String(err)).not.toContain('sentinel'); }
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });

  it('does not treat IO errors as an empty config', () => {
    fs.mkdirSync(file);
    expect(() => readConfigSnapshot()).toThrow();
  });

  it('an atomic replacement failure leaves the old config intact and cleans temporary files', () => {
    fs.writeFileSync(file, '{"future":"keep"}');
    const before = readConfigSnapshot();
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk failure'); });
    expect(() => saveConfigSnapshot(before, { ...before.data, readOnly: true })).toThrow('disk failure');
    expect(fs.readFileSync(file)).toEqual(before.raw);
    expect(fs.readdirSync(dir).some(name => name.endsWith('.tmp'))).toBe(false);
  });

  it('refuses stale saves and never overwrites an external edit during rollback', () => {
    const before = readConfigSnapshot();
    const after = saveConfigSnapshot(before, { unknown: 'keep' });
    expect(() => saveConfigSnapshot(before, {})).toThrow('changed');
    fs.writeFileSync(file, '{"external":true}');
    expect(() => restoreConfigSnapshot(after, before)).toThrow('changed');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ external: true });
  });

  it('saves through an existing symlink and retains the link', () => {
    const actual = path.join(dir, 'actual.json');
    fs.writeFileSync(actual, '{}');
    fs.symlinkSync(actual, file);
    const before = readConfigSnapshot();
    saveConfigSnapshot(before, { readOnly: true });
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(actual, 'utf8')).readOnly).toBe(true);
  });
});

describe('runtime secret ownership', () => {
  it('file credentials rotate and are removed on reload, including switching to an absent config', () => {
    fs.writeFileSync(file, JSON.stringify({ secrets: { [key]: 'first' } }));
    loadConfigFromEnv();
    expect(resolveProviderEntry(provider).apiKey).toBe('first');
    fs.writeFileSync(file, JSON.stringify({ secrets: { [key]: 'second' } }));
    loadConfigFromEnv();
    expect(resolveProviderEntry(provider).apiKey).toBe('second');
    fs.unlinkSync(file);
    loadConfigFromEnv();
    expect(process.env[key]).toBeUndefined();
  });

  it('external environment wins over file secrets and is not removed with them', () => {
    process.env[key] = 'shell';
    applyConfigSecrets({ [key]: 'file' });
    expect(process.env[key]).toBe('shell');
    applyConfigSecrets({});
    expect(process.env[key]).toBe('shell');
    expect(resolveProviderEntry({ ...provider, apiKey: 'literal' }).apiKey).toBe('literal');
  });

  it('an external runtime override is no longer treated as an owned file credential', () => {
    applyConfigSecrets({ [key]: 'file' });
    process.env[key] = 'external';
    applyConfigSecrets({ [key]: 'new-file' });
    applyConfigSecrets({});
    expect(process.env[key]).toBe('external');
  });

  it('preview resolves candidate credentials but leaves the live map and ownership unchanged', () => {
    applyConfigSecrets({ [key]: 'live' });
    const config = previewConfigFile({ secrets: { [key]: 'candidate' }, providers: { test: provider }, activeProvider: 'test' });
    expect(config.apiKey).toBe('candidate');
    expect(process.env[key]).toBe('live');
    applyConfigSecrets({});
    expect(process.env[key]).toBeUndefined();
  });

  it('invalid configuration or secret maps cannot partially change the live environment', () => {
    applyConfigSecrets({ [key]: 'live' });
    fs.writeFileSync(file, JSON.stringify({ secrets: { [key]: 'rejected' }, activeProvider: 'missing' }));
    expect(() => loadConfigFromEnv()).toThrow();
    expect(process.env[key]).toBe('live');
    expect(() => applyConfigSecrets({ [key]: 'candidate', BAD: 123 })).toThrow();
    expect(process.env[key]).toBe('live');
  });
});


it('binds a settings save to the displayed file bytes and path, rejecting missing/stale tokens before writing', () => {
  const missing = readConfigSnapshot();
  const token = configRevision(missing);
  expect(readConfigForUpdate(token).raw).toBeNull();
  fs.writeFileSync(file, '{}');
  expect(() => readConfigForUpdate(token)).toThrow('配置已变化');
  expect(() => readConfigForUpdate('')).toThrow('配置已变化');
  const current = readConfigSnapshot();
  expect(readConfigForUpdate(configRevision(current)).raw).toEqual(current.raw);
  process.env.PITH_WIKI_CONFIG_PATH = path.join(dir, 'another.json');
  fs.writeFileSync(process.env.PITH_WIKI_CONFIG_PATH, '{}');
  expect(() => readConfigForUpdate(configRevision(current))).toThrow('配置已变化');
  expect(fs.readFileSync(file, 'utf8')).toBe('{}');
});
