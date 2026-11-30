import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { acquireProfileLock, profileRuntimePaths } from '../src/runtime/profileLock.js';

let dir: string, children: ChildProcess[];
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-profile-owner-')));
  children = [];
});
afterEach(async () => {
  await Promise.all(children.map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve()); child.kill('SIGKILL');
  })));
  fs.rmSync(dir, { recursive: true, force: true });
});
function launch(home: string) {
  const child = fork(fileURLToPath(new URL('./fixtures/profile-owner.ts', import.meta.url)), [home],
    { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  children.push(child);
  const messages: { type: string; message?: string }[] = [];
  child.on('message', message => messages.push(message as typeof messages[number]));
  return { child, messages };
}
async function wait(worker: ReturnType<typeof launch>, type: string) {
  await expect.poll(() => worker.messages.some(message => message.type === type), { timeout: 10_000 }).toBe(true);
}
async function kill(worker: ReturnType<typeof launch>) {
  const ended = new Promise<void>(resolve => worker.child.once('exit', () => resolve()));
  worker.child.kill('SIGKILL'); await ended;
}

it('owns one canonical desktop profile across processes while keeping separate profiles independent', async () => {
  const home = path.join(dir, 'profile'); fs.mkdirSync(home);
  const alias = path.join(dir, 'alias'); fs.symlinkSync(home, alias, 'dir');
  const wiki = path.join(home, 'old.md'); fs.writeFileSync(wiki, 'unchanged\r\n');
  const worker = launch(home);
  await wait(worker, 'ready'); worker.child.send('go'); await wait(worker, 'held');
  expect(() => acquireProfileLock(alias)).toThrow(/资料目录/);
  const separate = acquireProfileLock(path.join(dir, 'absent-other-profile'));
  separate.assertOwned(); separate.release();
  expect(fs.existsSync(path.join(dir, 'absent-other-profile'))).toBe(false);
  expect(fs.readFileSync(wiki, 'utf8')).toBe('unchanged\r\n');
  worker.child.send('release'); await wait(worker, 'done');
  const next = acquireProfileLock(alias); next.assertOwned(); next.release();
  expect(profileRuntimePaths(home).every(file => !fs.existsSync(file))).toBe(true);
});

it('allows a new desktop host only after the previous owning process has exited', async () => {
  const home = path.join(dir, 'profile'); fs.mkdirSync(home);
  const worker = launch(home);
  await wait(worker, 'ready'); worker.child.send('go'); await wait(worker, 'held');
  expect(() => acquireProfileLock(home)).toThrow(/资料目录/);
  await kill(worker);
  const recovered = acquireProfileLock(home); recovered.assertOwned(); recovered.release();
  expect(profileRuntimePaths(home).every(file => !fs.existsSync(file))).toBe(true);
  expect(fs.readdirSync(home)).toEqual([]);
});
