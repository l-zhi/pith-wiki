import type { QueueDigestDTO } from '../shared/protocol.js';

/** Ephemeral comparison of the existing queue. Startup never replays old completions. */
export function observeTaskCompletions(initial: QueueDigestDTO) {
  let previous: Map<string, string> | undefined;
  const read = (digest: QueueDigestDTO) => {
    if (digest.readError || !digest.jobs) return 0;
    const current = new Map(digest.jobs.filter(job => job.status === 'completed').map(job => [job.id,
      JSON.stringify([job.completedAt, job.attemptCount, job.startedAt]) ]));
    let count = 0;
    if (previous) for (const [id, stamp] of current) if (previous.get(id) !== stamp) count++;
    previous = current;
    return count;
  };
  read(initial);
  return read;
}
