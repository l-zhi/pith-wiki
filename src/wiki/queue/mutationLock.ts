import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const held = new Set<string>();
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const ownerName = /^owner-[a-f0-9-]{36}\.json$/;

/** Canonicalize existing parents too, so aliases of a not-yet-created queue share a lock. */
export function resolveQueuePath(file: string): string {
  const absolute = path.resolve(file);
  try { return fs.realpathSync(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(resolveQueuePath(parent), path.basename(absolute));
  }
}

export interface QueueMutationLock {
  path: string;
  assertOwned(): void;
  release(): void;
}

export function queueRuntimePaths(file: string): string[] {
  const resolved = resolveQueuePath(file);
  return [`${resolved}.lock`, `${resolved}.write-lock`, `${resolved}.write-lock.candidates`];
}

/**
 * Publish a fully populated directory by atomic rename, never an empty live lock.
 * A stale reaper removes only the observed unique owner filename; rmdir cannot
 * remove a new owner's nonempty directory. No mtime lease can expire a live writer.
 */
export function acquireQueueMutationLock(file: string, timeoutMs = 2_000): QueueMutationLock {
  const lockPath = `${resolveQueuePath(file)}.write-lock`;
  if (held.has(lockPath)) throw new Error('Queue mutation is already active in this process; nested writes are not allowed');
  const started = performance.now();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const candidates = `${lockPath}.candidates`;
  fs.mkdirSync(candidates, { recursive: true, mode: 0o700 });
  const candidate = path.join(candidates, `${process.pid}-${randomUUID()}`);
  const name = `owner-${randomUUID()}.json`;
  const raw = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
  fs.mkdirSync(candidate, { mode: 0o700 });
  let claimed = false;
  try {
    const fd = fs.openSync(path.join(candidate, name), 'wx', 0o600);
    try { fs.writeFileSync(fd, raw); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    while (!claimed) {
      try { fs.renameSync(candidate, lockPath); claimed = true; }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        const reaped = reapDeadOwner(lockPath);
        if (performance.now() - started >= timeoutMs) throw new Error('Queue is being updated by another process; retry after it finishes');
        if (reaped) continue;
        Atomics.wait(sleeper, 0, 0, 10);
      }
    }
  } finally {
    if (!claimed) {
      // Only this unpublished candidate is ours to remove; other candidates stay untouched.
      fs.rmSync(candidate, { recursive: true, force: true });
    }
  }
  held.add(lockPath);
  let released = false;
  const assertOwned = () => {
    if (released || !fs.lstatSync(lockPath).isDirectory() || fs.readFileSync(path.join(lockPath, name), 'utf8') !== raw)
      throw new Error('Queue mutation lock ownership changed; refusing to write');
  };
  return { path: lockPath, assertOwned, release() {
    if (released) return;
    try {
      assertOwned();
      fs.unlinkSync(path.join(lockPath, name));
      try { fs.rmdirSync(lockPath); }
      catch (error) {
        // A contender may atomically replace our now-empty directory before rmdir.
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    } finally { released = true; held.delete(lockPath); }
  } };
}

function reapDeadOwner(lockPath: string): boolean {
  try {
    if (!fs.lstatSync(lockPath).isDirectory()) throw new Error('Queue mutation lock is not a directory; inspect it before retrying');
    const names = fs.readdirSync(lockPath);
    if (names.length === 0) { fs.rmdirSync(lockPath); return true; }
    if (names.length !== 1 || !ownerName.test(names[0])) throw new Error('Queue mutation lock is malformed; inspect it before retrying');
    const owner = path.join(lockPath, names[0]);
    const fd = fs.openSync(owner, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let pid: number;
    try {
      if (!fs.fstatSync(fd).isFile() || fs.fstatSync(fd).size > 4096) throw new Error('Invalid queue mutation lock owner');
      const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (!Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) throw new Error('Invalid queue mutation lock owner');
      pid = parsed.pid;
    } finally { fs.closeSync(fd); }
    try { process.kill(pid, 0); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false; }
    fs.unlinkSync(owner);
    fs.rmdirSync(lockPath);
    return true;
  } catch (error) {
    // Another reaper or a new owner won. Re-read on the next bounded iteration.
    if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) return true;
    throw error;
  }
}
