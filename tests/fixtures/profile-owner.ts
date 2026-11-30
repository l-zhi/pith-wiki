import { acquireProfileLock } from '../../src/runtime/profileLock.js';

process.send?.({ type: 'ready' });
process.once('message', () => {
  try {
    const owner = acquireProfileLock(process.argv[2]);
    process.send?.({ type: 'held' });
    process.once('message', () => {
      owner.release();
      process.send?.({ type: 'done' });
      process.disconnect();
    });
  } catch (error) {
    process.send?.({ type: 'error', message: (error as Error).message });
    process.disconnect();
  }
});
