import fs from 'node:fs';
import { acquireQueueMutationLock, resolveQueuePath, type QueueMutationLock } from '../wiki/queue/mutationLock.js';

/** A transient sibling of the profile, not data inside it. Missing read-only
 * profiles stay missing; canonical aliases of one profile share one owner. */
function lockTarget(home: string): string { return `${resolveQueuePath(home)}.desktop-host`; }

export function profileRuntimePaths(home: string): string[] {
  const target = lockTarget(home);
  return [`${target}.write-lock`, `${target}.write-lock.candidates`];
}

/** Reuse the existing atomic directory publication and dead-PID recovery.
 * This lease spans service replacement, backup and update preparation. */
export function acquireProfileLock(home: string): QueueMutationLock {
  let lease: QueueMutationLock;
  try { lease = acquireQueueMutationLock(lockTarget(home), 100); }
  catch (cause) {
    throw new Error('无法独占资料目录：可能已有 pith 实例正在使用，或运行锁不可访问。请先关闭使用同一目录的实例。', { cause });
  }
  return {
    path: lease.path,
    assertOwned: lease.assertOwned,
    release() {
      lease.release();
      // Only remove an empty candidate directory; never another process's work.
      try { fs.rmdirSync(`${lease.path}.candidates`); }
      catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    },
  };
}
