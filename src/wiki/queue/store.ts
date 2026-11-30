import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readState, writeStateAtomic, type QueueState } from './state.js';
import { acquireQueueMutationLock, resolveQueuePath } from './mutationLock.js';

/**
 * QueueStore：封装"加载 → 修改 → 原子写回"的常用模式，外加 lockfile。
 *
 * 并发模型：
 *   - `queue run` 进程持锁（acquireLock）。同一时刻只允许一个 worker。
 *   - 所有 mutate 用短期 write-lock 串行完成 read → fn → atomic write。
 *   - worker 锁创建/回收/释放也在 write-lock 内，避免陈旧锁接管竞态。
 *   - 只读 load 看到原子发布的完整版本；回调必须同步，不可嵌套写入。
 *
 * 锁文件格式：JSON `{ pid, ts }`。第二个 worker（包括同一进程内的重建）起来时若 lock 存在，先做
 * `process.kill(pid, 0)` 探测进程存活——挂了 → 视为陈旧 lock 接管，活着 → 报错。
 */
export class StaleLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleLockError';
  }
}

export class QueueLockedError extends Error {
  constructor(public readonly lockingPid: number) {
    super(`queue is already running (pid=${lockingPid})`);
    this.name = 'QueueLockedError';
  }
}

export class QueueStore {
  private readonly statePath: string;
  private readonly listeners = new Set<() => void>();
  constructor(statePath: string) { this.statePath = resolveQueuePath(statePath); }

  get path(): string {
    return this.statePath;
  }

  load(): QueueState {
    return readState(this.statePath);
  }

  /** Same-host wake-up hints after commit; other processes still use bounded polling. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * 加载 → 应用 fn 修改 → 原子写回。
   * fn 可以同步 mutate 入参，也可以返回新的 state（虽然推荐 mutate）。
   */
  mutate(fn: (state: QueueState) => QueueState | void): QueueState {
    const lock = this.acquireMutationLock();
    let next: QueueState;
    try {
      const current = this.load();
      next = fn(current) ?? current;
      writeStateAtomic(this.statePath, next, lock.assertOwned);
    } finally { lock.release(); }
    for (const listener of this.listeners) {
      // Notifications are advisory; a committed write must not appear to fail.
      try { listener(); } catch { /* The worker's periodic scan remains the fallback. */ }
    }
    return next;
  }

  /** Maintenance holds the same gate while copying the queue. */
  acquireMutationLock(timeoutMs?: number) { return acquireQueueMutationLock(this.statePath, timeoutMs); }

  /**
   * 取队列锁。返回一个释放函数（必须放进调用方的 finally）。
   *
   * 行为：
   *   1. 如果 lock 文件不存在 → 写入 `{pid,ts}`，返回 release。
   *   2. 如果存在但 owner 进程已死 → 视作陈旧 lock，覆盖。
   *   3. 如果存在且 owner 仍在运行 → 抛 QueueLockedError。
   *
   * 使用 `wx` flag 提供原子创建语义，不会两个进程同时认为自己拿到了锁。
   */
  acquireLock(): () => void {
    const gate = this.acquireMutationLock();
    try { return this.acquireWorkerLock(); }
    finally { gate.release(); }
  }

  private acquireWorkerLock(): () => void {
    const lockPath = `${this.statePath}.lock`;
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    // 在尝试创建之前先看一眼，处理陈旧 lock。
    if (fs.existsSync(lockPath)) {
      const existing = readLockFile(lockPath);
      if (existing && isProcessAlive(existing.pid)) {
        throw new QueueLockedError(existing.pid);
      }
      if (!existing) throw new StaleLockError('queue lock is unreadable or incomplete; inspect it before retrying');
      // Only a verified dead owner may be replaced. Same-process hosts are owners too.
      try {
        fs.unlinkSync(lockPath);
      } catch (err) {
        // 极端竞态：另一个进程刚刚也走到这里抢锁了，让 wx 把这种情况报出来。
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }

    let fd: number;
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        const existing = readLockFile(lockPath);
        throw new QueueLockedError(existing?.pid ?? -1);
      }
      throw err;
    }
    const identity = fs.fstatSync(fd);
    const token = randomUUID();
    const raw = JSON.stringify({ pid: process.pid, ts: new Date().toISOString(), token });
    try {
      fs.writeFileSync(fd, raw);
      fs.fsyncSync(fd);
    } catch (error) {
      // Clean up our incomplete file only; never remove a replacement owner's lock.
      const current = fs.statSync(lockPath, { throwIfNoEntry: false });
      if (current?.ino === identity.ino && current.dev === identity.dev) fs.unlinkSync(lockPath);
      throw error;
    } finally {
      fs.closeSync(fd);
    }

    let released = false;
    return () => {
      if (released) return;
      const gate = this.acquireMutationLock();
      try {
        let current: string;
        try { current = fs.readFileSync(lockPath, 'utf8'); }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          released = true;
          return;
        }
        if (current !== raw) throw new StaleLockError('queue lock ownership changed; refusing to release another owner');
        fs.unlinkSync(lockPath);
        released = true;
      } finally { gate.release(); }
    };
  }
}

function readLockFile(lockPath: string): { pid: number; ts: string } | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Number.isSafeInteger(parsed?.pid) && parsed.pid > 0 && typeof parsed?.ts === 'string') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
