import fs from 'node:fs';
import path from 'node:path';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { runQueue } from '../../src/wiki/queue/runner.js';
import { LibraryService } from '../../src/wiki/library.js';
import { HydrationService } from '../../src/wiki/hydration.js';

// The parent owns an isolated loopback service. Never load the user's config.
const [dir, endpoint, mode] = process.argv.slice(2);
const store = new QueueStore(path.join(dir, 'queue.json'));
const library = new LibraryService(path.join(dir, 'wiki'), { persist: false });
const controller = new AbortController();
process.on('SIGTERM', () => controller.abort());
const keepAlive = setInterval(() => {}, 1_000);
let release: (() => void) | undefined;
try {
  release = store.acquireLock();
  const hydrator = new HydrationService({ chat: { completions: { create: async () => {
    process.send?.({ type: 'unexpected-model' });
    throw new Error('Model calls are forbidden in the recovery fixture');
  } } } }, 'unused', library);
  const summary = await runQueue({ store, library, hydrator, concurrency: 1, maxAttempts: 3, backoffMs: [0],
    signal: controller.signal, logDir: path.join(dir, 'logs'), log: () => {},
    executeScheduled: async (job, signal) => {
      process.send?.({ type: 'execute' });
      if (mode === 'recover') throw new Error('Interrupted external writes must never be replayed automatically');
      store.mutate(s => { s.jobs[job.id].sessionId = 'retained-session'; });
      const response = await fetch(endpoint, { method: 'POST', body: job.id, signal });
      if (!response.ok) throw new Error(`Service rejected write: ${response.status}`);
      const receipt = await response.text();
      fs.writeFileSync(path.join(dir, 'received-receipt.txt'), receipt);
      process.send?.({ type: 'response-received' });
      // Parent kills the process in the gap before the worker's terminal commit.
      await new Promise<void>((_resolve, reject) => {
        signal.throwIfAborted();
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return { sessionId: 'retained-session', status: 'ok' };
    },
  });
  process.send?.({ type: 'done', summary });
} catch (error) {
  process.send?.({ type: 'error', message: String(error) });
  process.exitCode = 1;
} finally {
  release?.();
  clearInterval(keepAlive);
  process.disconnect?.();
}
