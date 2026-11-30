import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { EngineRequest } from '../desktop/src/shared/protocol.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({ default: { changeLanguage: vi.fn(), t: (key: string) => key }, storedLangPref: () => 'en', resolveLang: () => 'en' }));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => { vi.resetModules(); request.mockReset(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const oldBoot = { ready: true, needsOnboarding: false, model: 'old-model' };
const newBoot = { ready: false, needsOnboarding: true, model: 'new-model' };
function defaultRead(req: EngineRequest): unknown {
  if (req.kind === 'app.bootstrap') return newBoot;
  if (req.kind === 'library.collections' || req.kind === 'session.list') return [];
  if (req.kind === 'library.mentionTree') return { collections: [] };
  if (req.kind === 'queue.digest') return { jobs: [] };
  throw new Error(`Unexpected request: ${req.kind}`);
}

it('coalesces concurrent startup within one generation and creates only one initial chat', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const pending = deferred<typeof oldBoot>();
  request.mockImplementation((req: EngineRequest) => req.kind === 'app.bootstrap' ? pending.promise
    : req.kind === 'session.create' ? Promise.resolve({ id: 'first', title: 'First chat', model: 'old-model' })
      : Promise.resolve(defaultRead(req)));
  const first = useStore.getState().bootstrap(), concurrent = useStore.getState().bootstrap();
  pending.resolve(oldBoot); await Promise.all([first, concurrent]);
  expect(request.mock.calls.filter(([req]) => req.kind === 'app.bootstrap')).toHaveLength(1);
  expect(request.mock.calls.filter(([req]) => req.kind === 'session.create')).toHaveLength(1);
  expect(useStore.getState().activeSession).toBe('first');
});

it('does not restore stale configuration or dispatch reads after a disconnected startup', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const pending = deferred<typeof oldBoot>();
  request.mockImplementation((req: EngineRequest) => req.kind === 'app.bootstrap' ? pending.promise : Promise.resolve(defaultRead(req)));
  const starting = useStore.getState().bootstrap();
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'offline' });
  pending.resolve(oldBoot); await starting;
  expect(useStore.getState().boot).toBeNull();
  expect(request.mock.calls.map(([req]) => req.kind)).toEqual(['app.bootstrap']);
});

it.each(['resolve', 'reject'] as const)('starts a fresh generation before an old bootstrap can %s', async outcome => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const pending = deferred<typeof oldBoot>();
  request.mockImplementation((req: EngineRequest) => Promise.resolve(defaultRead(req)));
  request.mockReturnValueOnce(pending.promise);
  const starting = useStore.getState().bootstrap().catch(() => {});
  useStore.getState().handleEvent({ kind: 'engine.ready' });
  // Check before resolving the previous request: recovery must not wait for its timeout.
  const bootCalls = request.mock.calls.filter(([req]) => req.kind === 'app.bootstrap').length;
  if (outcome === 'resolve') pending.resolve(oldBoot); else pending.reject(new Error('stale failure'));
  await starting;
  await vi.waitFor(() => expect(useStore.getState().boot).toEqual(newBoot));
  expect(bootCalls).toBe(2);
  expect(useStore.getState().notices).toEqual([]);
  expect(request.mock.calls.some(([req]) => req.kind === 'session.create')).toBe(false);
});

it('does not let an old finally release the current startup latch', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const old = deferred<typeof oldBoot>(), current = deferred<typeof newBoot>();
  request.mockImplementation((req: EngineRequest) => Promise.resolve(defaultRead(req)));
  request.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const starting = useStore.getState().bootstrap().catch(() => {});
  useStore.getState().handleEvent({ kind: 'engine.ready' });
  old.resolve(oldBoot); await starting;
  const joining = useStore.getState().bootstrap();
  current.resolve(newBoot); await joining;
  expect(request.mock.calls.filter(([req]) => req.kind === 'app.bootstrap')).toHaveLength(2);
  expect(useStore.getState().boot).toEqual(newBoot);
});

it('does not create a chat when an old startup finishes its list after a new generation', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const list = deferred<unknown[]>();
  let firstList = true, firstBoot = true;
  request.mockImplementation((req: EngineRequest) => {
    if (req.kind === 'app.bootstrap' && firstBoot) { firstBoot = false; return Promise.resolve(oldBoot); }
    if (req.kind === 'session.list' && firstList) { firstList = false; return list.promise; }
    return Promise.resolve(defaultRead(req));
  });
  const starting = useStore.getState().bootstrap().catch(() => {});
  await vi.waitFor(() => expect(firstList).toBe(false));
  useStore.getState().handleEvent({ kind: 'engine.ready' });
  list.resolve([]); await starting;
  await vi.waitFor(() => expect(useStore.getState().boot).toEqual(newBoot));
  expect(request.mock.calls.some(([req]) => req.kind === 'session.create')).toBe(false);
});

it('propagates a current list failure without creating a replacement history', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockImplementation((req: EngineRequest) => req.kind === 'app.bootstrap' ? Promise.resolve(oldBoot)
    : req.kind === 'session.list' ? Promise.reject(new Error('list unreadable')) : Promise.resolve(defaultRead(req)));
  await expect(useStore.getState().bootstrap()).rejects.toThrow('list unreadable');
  expect(useStore.getState().sessionsError).toBe('sessions.loadFailed');
  expect(request.mock.calls.some(([req]) => req.kind === 'session.create')).toBe(false);
});
