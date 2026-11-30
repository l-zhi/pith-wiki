import { QueueStore } from '../../src/wiki/queue/store.js';

const [file, mode, marker] = process.argv.slice(2);
const store = new QueueStore(file);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
process.send?.({ type: 'ready' });
process.once('message', () => {
  try {
    if (mode === 'mutate') {
      for (let i = 0; i < 20; i++) store.mutate(state => {
        const old = Number(state.counter ?? 0);
        Atomics.wait(sleeper, 0, 0, 2); // Expose overlapping read/modify cycles without a lock.
        state.counter = old + 1;
        state.jobs[marker] = { id: marker, file: `/source/${marker}.md`, collection: 'work',
          force: false, status: 'pending', attempts: 0, enqueuedAt: '2026-11-11' };
      });
      process.send?.({ type: 'done' }); process.disconnect();
    } else if (mode === 'crash') {
      store.mutate(state => {
        state.counter = 999;
        process.send?.({ type: 'held' });
        Atomics.wait(sleeper, 0, 0, 60_000);
        throw new Error('test did not kill the child');
      });
    } else {
      const release = mode === 'worker' ? store.acquireLock() : store.acquireMutationLock().release;
      process.send?.({ type: 'held' });
      process.once('message', () => { release(); process.send?.({ type: 'done' }); process.disconnect(); });
    }
  } catch (error) {
    process.send?.({ type: 'error', message: (error as Error).message }); process.disconnect();
  }
});
