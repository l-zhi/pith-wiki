import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { QueueDigestDTO, QueueJobDTO } from '../desktop/src/shared/protocol.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({
  default: { changeLanguage: vi.fn(), t: (key: string) => key }, storedLangPref: () => 'en', resolveLang: () => 'en',
}));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => { request.mockReset().mockResolvedValue([]); });

it('ignores the selected IDs and refreshes once without replaying a failed request', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockResolvedValueOnce({ ignored: 2, skipped: 1 }).mockResolvedValueOnce(digest('cancelled'));
  expect(await useStore.getState().ignoreTasks(['a', 'b', 'stale'])).toEqual({ ignored: 2, skipped: 1 });
  expect(request.mock.calls.map(([req]) => req)).toEqual([{ kind: 'queue.ignore', ids: ['a', 'b', 'stale'] }, { kind: 'queue.digest' }]);
  request.mockClear().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(digest('cancelled'));
  await expect(useStore.getState().ignoreTasks(['a'])).rejects.toThrow('denied');
  expect(request.mock.calls.map(([req]) => req.kind)).toEqual(['queue.ignore', 'queue.digest']);
});

it('submits only the chosen retry IDs, returns counts and refreshes the real queue once', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockResolvedValueOnce({ retried: 2, skipped: 1 }).mockResolvedValueOnce(digest('pending'));
  expect(await useStore.getState().retryDead(['a', 'b', 'stale'])).toEqual({ retried: 2, skipped: 1 });
  expect(request.mock.calls.map(([req]) => req)).toEqual([{ kind: 'queue.retryDead', ids: ['a', 'b', 'stale'] }, { kind: 'queue.digest' }]);
  expect(useStore.getState().queue).toEqual(digest('pending'));
});

function digest(status: QueueJobDTO['status']): QueueDigestDTO {
  return { workerMode: 'self', canControl: true, dead: [],
    counts: { pending: Number(status === 'pending'), running: Number(status === 'running'), dead: 0, completed: Number(status === 'completed') },
    jobs: [{ id: 'one', file: '/fixture/source.txt', collection: 'work', status, attempts: 0 }],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

it('routes the legacy inbox to the dashboard with live tasks and retains the selected collection', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const collections = [{ id: 'work', count: 3, output: false }, { id: 'reports', count: 2, output: true }];
  useStore.setState({ nav: 'library', collection: 'reports', collections, queue: null });
  request.mockResolvedValueOnce(digest('pending'));
  useStore.getState().setNav('inbox');
  expect(useStore.getState().nav).toBe('dashboard');
  await vi.waitFor(() => expect(useStore.getState().queue).toEqual(digest('pending')));
  expect(request.mock.calls.map(([req]) => req.kind)).toEqual(['queue.digest']);
  expect(useStore.getState().collections).toEqual(collections);
  expect(useStore.getState().collection).toBe('reports');
});

it('a later refresh wins over an older success or failure', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  for (const fail of [false, true]) {
    const old = deferred<QueueDigestDTO>();
    request.mockReturnValueOnce(old.promise).mockResolvedValueOnce(digest('completed'));
    const reading = useStore.getState().refreshQueue();
    await useStore.getState().refreshQueue();
    if (fail) old.reject(new Error('obsolete failure')); else old.resolve(digest('pending'));
    await reading;
    expect(useStore.getState()).toMatchObject({ queue: digest('completed'), queueError: null });
  }
});

it('a worker push invalidates pending reads, including their errors', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ nav: 'dashboard', graph: null, collection: null });
  for (const fail of [false, true]) {
    const old = deferred<QueueDigestDTO>(); request.mockReturnValueOnce(old.promise);
    const reading = useStore.getState().refreshQueue();
    useStore.getState().handleEvent({ kind: 'queue.update', digest: digest('completed') });
    if (fail) old.reject(new Error('obsolete failure')); else old.resolve(digest('running'));
    await reading;
    expect(useStore.getState()).toMatchObject({ queue: digest('completed'), queueError: null });
  }
});

it('a delayed action receipt cannot restore the state from before a newer worker result', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const receipt = deferred<QueueDigestDTO>();
  request.mockImplementation(req => Promise.resolve(req.kind === 'queue.digest' ? digest('completed') : []))
    .mockReturnValueOnce(receipt.promise);
  const action = useStore.getState().controlTask('one', 'resume');
  useStore.getState().handleEvent({ kind: 'queue.update', digest: digest('completed') });
  receipt.resolve(digest('pending')); await action;
  expect(useStore.getState()).toMatchObject({ queue: digest('completed'), queueError: null });
  expect(request.mock.calls.filter(([req]) => req.kind === 'queue.action')).toHaveLength(1);
});

it('a failed action refreshes the actual state and reports the error without replaying it', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockRejectedValueOnce(new Error('state changed')).mockResolvedValueOnce(digest('completed'));
  await expect(useStore.getState().controlTask('one', 'pause')).rejects.toThrow('state changed');
  expect(useStore.getState()).toMatchObject({ queue: digest('completed'), queueError: null });
  expect(request.mock.calls.map(([req]) => req.kind)).toEqual(['queue.action', 'queue.digest']);
});

it('disconnect invalidates old reads and action receipts and preserves the disconnected error', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const oldRead = deferred<QueueDigestDTO>(), oldAction = deferred<QueueDigestDTO>();
  request.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(oldAction.promise);
  const reading = useStore.getState().refreshQueue(), action = useStore.getState().controlTask('one', 'pause');
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'Engine stopped' });
  oldRead.resolve(digest('pending')); oldAction.resolve(digest('paused'));
  await Promise.all([reading, action]);
  expect(useStore.getState().queueError).toBe('Engine stopped');
  expect(request.mock.calls.map(([req]) => req.kind)).toEqual(['queue.digest', 'queue.action']);
});

it('sends manual completion as its own action and refreshes the dashboard', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockResolvedValueOnce(digest('completed')).mockResolvedValueOnce(digest('completed'));
  await useStore.getState().controlTask('one', 'markCompleted');
  expect(request.mock.calls.map(([req]) => req)).toEqual([{ kind: 'queue.action', id: 'one', action: 'markCompleted' }, { kind: 'queue.digest' }]);
  expect(useStore.getState().queue?.jobs?.[0].status).toBe('completed');
});
