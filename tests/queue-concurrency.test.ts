import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';
import { queueRuntimePaths } from '../src/wiki/queue/mutationLock.js';

let dir: string, file: string, children: ChildProcess[];
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-queue-concurrency-')));
  file = path.join(dir, 'state.json'); children = [];
  new QueueStore(file).mutate(state => { state.counter = 0; state.custom = { retained: true }; });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(children.map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve()); child.kill('SIGKILL');
  })));
  fs.rmSync(dir, { recursive: true, force: true });
});
function launch(mode: string, marker = '') {
  const child = fork(fileURLToPath(new URL('./fixtures/queue-mutation-worker.ts', import.meta.url)), [file, mode, marker],
    { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, PITH_WIKI_HOME: dir, PITH_WIKI_CONFIG_PATH: path.join(dir, 'config.json') } });
  children.push(child);
  const messages: { type: string; message?: string }[] = [];
  child.on('message', message => messages.push(message as typeof messages[number]));
  return { child, messages };
}
async function wait(worker: ReturnType<typeof launch>, type: string) {
  await expect.poll(() => worker.messages.some(message => message.type === type), { timeout: 15_000 }).toBe(true);
}
async function kill(worker: ReturnType<typeof launch>) {
  const ended = new Promise<void>(resolve => worker.child.once('exit', () => resolve()));
  worker.child.kill('SIGKILL'); await ended;
}

it('serializes real processes so increments and unrelated jobs are never lost', async () => {
  const workers = Array.from({ length: 4 }, (_, i) => launch('mutate', `job-${i}`));
  await Promise.all(workers.map(worker => wait(worker, 'ready')));
  workers.forEach(worker => worker.child.send('go'));
  await Promise.all(workers.map(worker => wait(worker, 'done')));
  expect(new QueueStore(file).load()).toMatchObject({ counter: 80, custom: { retained: true } });
  expect(Object.keys(new QueueStore(file).load().jobs)).toHaveLength(4);
}, 20_000);

it('recovers a killed writer without publishing its partial state, even with competing reapers', async () => {
  const crashed = launch('crash'); await wait(crashed, 'ready'); crashed.child.send('go'); await wait(crashed, 'held');
  await kill(crashed);
  expect(new QueueStore(file).load().counter).toBe(0);
  const workers = Array.from({ length: 4 }, (_, i) => launch('mutate', `recovered-${i}`));
  await Promise.all(workers.map(worker => wait(worker, 'ready'))); workers.forEach(worker => worker.child.send('go'));
  await Promise.all(workers.map(worker => wait(worker, 'done')));
  expect(new QueueStore(file).load().counter).toBe(80);
}, 20_000);

it('does not steal a live writer and leaves the state unchanged on a bounded timeout', async () => {
  const worker = launch('hold'); await wait(worker, 'ready'); worker.child.send('go'); await wait(worker, 'held');
  const before = fs.readFileSync(file);
  expect(() => new QueueStore(file).acquireMutationLock(20)).toThrow(/another process/);
  expect(fs.readFileSync(file)).toEqual(before);
  worker.child.send('release'); await wait(worker, 'done');
  new QueueStore(file).mutate(state => { state.counter = 1; });
  expect(new QueueStore(file).load().counter).toBe(1);
});

it('allows only one worker to replace a dead worker lock', async () => {
  const old = launch('worker'); await wait(old, 'ready'); old.child.send('go'); await wait(old, 'held'); await kill(old);
  const workers = [launch('worker'), launch('worker')];
  await Promise.all(workers.map(worker => wait(worker, 'ready'))); workers.forEach(worker => worker.child.send('go'));
  await expect.poll(() => workers.flatMap(worker => worker.messages).filter(message => ['held', 'error'].includes(message.type)).length).toBe(2);
  expect(workers.flatMap(worker => worker.messages).filter(message => message.type === 'held')).toHaveLength(1);
  const loser = workers.flatMap(worker => worker.messages).find(message => message.type === 'error');
  expect(loser?.message).toContain('already running');
});

it('rejects nested alias writes and releases the gate after a callback or validation failure', () => {
  const alias = path.join(dir, 'alias'); fs.symlinkSync(dir, alias, 'dir');
  const store = new QueueStore(file); const before = fs.readFileSync(file);
  expect(() => store.mutate(() => new QueueStore(path.join(alias, 'state.json')).mutate(state => { state.counter = 2; })))
    .toThrow(/nested/);
  expect(fs.readFileSync(file)).toEqual(before);
  expect(() => store.mutate(state => { state.counter = 9; throw new Error('callback failed'); })).toThrow('callback failed');
  expect(() => store.mutate(state => { Object.assign(state, { version: 999 }); })).toThrow();
  expect(fs.readFileSync(file)).toEqual(before);
  store.mutate(state => { state.counter = 1; });
  expect(store.load().counter).toBe(1);
});

it('refuses malformed or symlink lock artifacts without following or removing them', () => {
  const lock = queueRuntimePaths(file)[1]; fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, 'unknown'), 'keep');
  expect(() => new QueueStore(file).mutate(() => {})).toThrow(/malformed/);
  expect(fs.readFileSync(path.join(lock, 'unknown'), 'utf8')).toBe('keep');
  fs.rmSync(lock, { recursive: true });
  const target = path.join(dir, 'private'); fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'keep'), 'private');
  fs.symlinkSync(target, lock, 'dir');
  expect(() => new QueueStore(file).mutate(() => {})).toThrow();
  expect(fs.readFileSync(path.join(target, 'keep'), 'utf8')).toBe('private');
});

it('does not delete a newly published owner after observing an older dead owner', async () => {
  const crashed = launch('crash'); await wait(crashed, 'ready'); crashed.child.send('go'); await wait(crashed, 'held'); await kill(crashed);
  const lock = queueRuntimePaths(file)[1];
  const oldOwner = path.join(lock, fs.readdirSync(lock)[0]);
  const replacement = path.join(lock, 'owner-11111111-1111-4111-8111-111111111111.json');
  const unlink = fs.unlinkSync;
  let replaced = false;
  vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
    unlink(target);
    if (!replaced && String(target) === oldOwner) {
      replaced = true;
      fs.rmdirSync(lock); fs.mkdirSync(lock);
      fs.writeFileSync(replacement, JSON.stringify({ pid: process.pid }));
    }
  });
  expect(() => new QueueStore(file).acquireMutationLock(80)).toThrow(/another process/);
  expect(replaced).toBe(true);
  expect(JSON.parse(fs.readFileSync(replacement, 'utf8')).pid).toBe(process.pid);
  expect(new QueueStore(file).load().counter).toBe(0);
});

it('refuses publication after lock ownership changes and preserves the replacement marker', () => {
  const before = fs.readFileSync(file);
  const lock = queueRuntimePaths(file)[1];
  const replacement = path.join(lock, 'owner-11111111-1111-4111-8111-111111111111.json');
  expect(() => new QueueStore(file).mutate(state => {
    state.counter = 999;
    fs.rmSync(lock, { recursive: true }); fs.mkdirSync(lock);
    fs.writeFileSync(replacement, JSON.stringify({ pid: process.pid }));
  })).toThrow();
  expect(fs.readFileSync(file)).toEqual(before);
  expect(fs.existsSync(replacement)).toBe(true);
});
