import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { developmentEnvironment, prepareMacRuntime } from '../scripts/desktop-launch.mjs';

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith launch ')); roots.push(root);
  const source = path.join(root, 'dependencies', 'Electron.app');
  const executable = path.join(source, 'Contents', 'MacOS', 'Electron');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.mkdirSync(path.join(source, 'Contents', 'Resources'));
  fs.writeFileSync(executable, 'original executable');
  const plist = path.join(source, 'Contents', 'Info.plist');
  fs.writeFileSync(plist, JSON.stringify({ CFBundleName: 'Electron', CFBundleDisplayName: 'Electron',
    CFBundleIdentifier: 'com.github.Electron', CFBundleIconFile: 'electron.icns', CFBundleExecutable: 'Electron' }));
  const iconPath = path.join(root, 'brand.icns'); fs.writeFileSync(iconPath, 'brand icon');
  const execute = vi.fn((command: string, args: string[]) => {
    if (command === '/usr/bin/ditto') fs.cpSync(args[0], args[1], { recursive: true, verbatimSymlinks: true });
    else if (command === '/usr/bin/plutil') {
      const file = args[4]; const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      info[args[1]] = args[3]; fs.writeFileSync(file, JSON.stringify(info));
    } else if (command !== '/usr/bin/codesign') throw new Error('Unexpected executable');
    return Buffer.alloc(0);
  });
  return { source, plist, execute, options: { electronExecutable: executable, electronVersion: '33.4.11',
    iconPath, cacheRoot: path.join(root, 'runtime cache'), execute } };
}

it('brands an isolated bundle with spaces in its path, preserves dependencies and reuses the ready version', () => {
  const f = fixture(), bytes = fs.readFileSync(f.plist);
  const result = prepareMacRuntime(f.options);
  expect(fs.readFileSync(f.plist)).toEqual(bytes);
  expect(fs.readFileSync(f.options.electronExecutable, 'utf8')).toBe('original executable');
  expect(result).toContain(`${path.sep}Pith.app${path.sep}`);
  const contents = path.dirname(path.dirname(result));
  expect(JSON.parse(fs.readFileSync(path.join(contents, 'Info.plist'), 'utf8'))).toMatchObject({
    CFBundleName: 'Pith', CFBundleDisplayName: 'Pith', CFBundleIdentifier: 'io.opensci.pith.development',
  });
  expect(fs.readFileSync(path.join(contents, 'Resources', 'pith.icns'), 'utf8')).toBe('brand icon');
  expect(f.execute.mock.calls.filter(([command]) => command === '/usr/bin/codesign').map(([, args]) => args[0]))
    .toEqual(['--force', '--verify']);
  const calls = f.execute.mock.calls.length;
  expect(prepareMacRuntime(f.options)).toBe(result); expect(f.execute).toHaveBeenCalledTimes(calls);
});

it('prepares a new version after an Electron or icon change without deleting earlier running bundles', () => {
  const f = fixture();
  const old = prepareMacRuntime(f.options);
  const upgraded = prepareMacRuntime({ ...f.options, electronVersion: '34.0.0' });
  fs.writeFileSync(f.options.iconPath, 'new icon');
  const rebranded = prepareMacRuntime({ ...f.options, electronVersion: '34.0.0' });
  expect(new Set([old, upgraded, rebranded]).size).toBe(3);
  for (const executable of [old, upgraded, rebranded]) expect(fs.existsSync(executable)).toBe(true);
});

it('never publishes a partially signed bundle and permits a clean retry', () => {
  const f = fixture();
  const fail = (command: string, args: string[]) => {
    if (command === '/usr/bin/codesign' && args[0] === '--verify') throw new Error('invalid signature');
    return f.execute(command, args);
  };
  expect(() => prepareMacRuntime({ ...f.options, execute: fail })).toThrow('invalid signature');
  expect(fs.readdirSync(f.options.cacheRoot)).toEqual([]);
  const result = prepareMacRuntime(f.options);
  expect(fs.existsSync(result)).toBe(true);
  expect(JSON.parse(fs.readFileSync(f.plist, 'utf8')).CFBundleName).toBe('Electron');
});

it('accepts a concurrent complete preparation without replacing the winner', () => {
  const f = fixture(); let winner = '';
  const concurrent = (command: string, args: string[]) => {
    if (!winner && command === '/usr/bin/codesign' && args[0] === '--verify') winner = prepareMacRuntime(f.options);
    return f.execute(command, args);
  };
  expect(prepareMacRuntime({ ...f.options, execute: concurrent })).toBe(winner);
  expect(fs.readdirSync(f.options.cacheRoot)).toHaveLength(1);
});

it('leaves non-macOS and explicitly selected Electron runtimes untouched', () => {
  const prepare = vi.fn(() => { throw new Error('must not prepare'); });
  const windows = { PATH: 'original', PITH_WIKI_HOME: 'isolated' };
  expect(developmentEnvironment(windows, 'win32', prepare)).toEqual(windows);
  const override = { ...windows, ELECTRON_EXEC_PATH: '/custom runtime/Electron' };
  expect(developmentEnvironment(override, 'darwin', prepare)).toEqual(override);
  expect(prepare).not.toHaveBeenCalled(); expect(windows).not.toHaveProperty('ELECTRON_EXEC_PATH');
});
