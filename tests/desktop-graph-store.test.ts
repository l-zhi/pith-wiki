import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { GraphDTO } from '../desktop/src/shared/protocol.js';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({
  default: { changeLanguage: vi.fn(), t: (key: string) => key }, storedLangPref: () => 'en', resolveLang: () => 'en',
}));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
const graph: GraphDTO = { nodes: [{ id: 'kept', title: 'Kept', collection: 'work', degree: 0 }], edges: [] };
beforeEach(async () => {
  request.mockReset();
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'reset' });
  useStore.setState({ graph, graphLoading: false, graphError: null, nav: 'graph', notices: [] });
});
afterEach(() => vi.useRealTimers());

it('reports a failed refresh, keeps known nodes and permits immediate retry', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockRejectedValueOnce(new Error('private detail'));
  const loading = useStore.getState().loadGraph(true);
  expect(useStore.getState().graphLoading).toBe(true); await loading;
  expect(useStore.getState()).toMatchObject({ graph, graphLoading: false, graphError: 'graph.loadFailed' });
  request.mockResolvedValueOnce({ nodes: [], edges: [] }); await useStore.getState().loadGraph();
  expect(useStore.getState()).toMatchObject({ graph: { nodes: [], edges: [] }, graphLoading: false, graphError: null });
});

it.each([false, true])('ignores an older refresh after a newer result (old fails=%s)', async fail => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (value: GraphDTO) => void, reject!: (error: Error) => void;
  request.mockReturnValueOnce(new Promise((resolve, no) => { finish = resolve; reject = no; })).mockResolvedValueOnce(graph);
  const old = useStore.getState().loadGraph(true); await useStore.getState().loadGraph(true);
  if (fail) reject(new Error('late failure')); else finish({ nodes: [], edges: [] });
  await old;
  expect(useStore.getState()).toMatchObject({ graph, graphLoading: false, graphError: null });
});

it('invalidates a pending result and scheduled refresh on disconnect', async () => {
  vi.useFakeTimers();
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (value: GraphDTO) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const old = useStore.getState().loadGraph(true);
  request.mockResolvedValue([]);
  useStore.getState().handleEvent({ kind: 'library.changed', wikiPath: 'work/kept.md' });
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'stopped' });
  finish({ nodes: [], edges: [] }); await old; await vi.advanceTimersByTimeAsync(500);
  expect(useStore.getState()).toMatchObject({ graph, graphLoading: false, graphError: 'graph.loadFailed' });
  expect(request.mock.calls.filter(([r]) => r.kind === 'library.graph')).toHaveLength(1);
});

it('refreshes the final library mutation even inside the cache interval, coalescing bursts', async () => {
  vi.useFakeTimers();
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockImplementation(async r => r.kind === 'library.graph' ? graph : []);
  await useStore.getState().loadGraph(true);
  for (let i = 0; i < 3; i++) useStore.getState().handleEvent({ kind: 'library.changed', wikiPath: 'work/kept.md' });
  expect(request.mock.calls.filter(([r]) => r.kind === 'library.graph')).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(251);
  expect(request.mock.calls.filter(([r]) => r.kind === 'library.graph')).toHaveLength(2);
  expect(useStore.getState()).toMatchObject({ graph, graphLoading: false, graphError: null });
});

it('reloads the open graph on Engine readiness and rejects the prior Engine result', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (value: GraphDTO) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const old = useStore.getState().loadGraph(true);
  request.mockImplementation(async r => r.kind === 'library.graph' ? graph :
    r.kind === 'app.bootstrap' ? { recoveryCopy: true } : []);
  useStore.getState().handleEvent({ kind: 'engine.ready' });
  await vi.waitFor(() => expect(useStore.getState().graphLoading).toBe(false));
  finish({ nodes: [], edges: [] }); await old;
  expect(useStore.getState()).toMatchObject({ graph, graphLoading: false, graphError: null });
  expect(request.mock.calls.filter(([r]) => r.kind === 'library.graph')).toHaveLength(2);
});
