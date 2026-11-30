import { afterEach, expect, it, vi } from 'vitest';
import type Graph from 'graphology';
const probe = vi.hoisted(() => ({ effects: [] as Array<() => void | (() => void)>, cleanups: [] as Array<() => void>,
  canvas: { style: {}, parentElement: { focus() {}, addEventListener() {}, removeEventListener() {} }, replaceChildren() {} },
  graph: null as Graph | null, events: new Map<string, Function>(), mouse: new Map<string, Function>(), refresh: 0,
  frames: new Map<number, FrameRequestCallback>(), frameId: 0, worker: null as any }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, default: { ...actual, useEffect: (effect: () => void) => probe.effects.push(effect),
    useRef: (value: unknown) => ({ current: value === null ? probe.canvas : value }),
    useState: (value: unknown) => [value, () => {}], useSyncExternalStore: () => false } };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../src/renderer/src/store', () => ({ useStore: vi.fn() }));
vi.mock('sigma', () => ({ default: class {
  constructor(graph: Graph) { probe.graph = graph; }
  on(name: string, fn: Function) { probe.events.set(name, fn); }
  getMouseCaptor() { return { on: (name: string, fn: Function) => probe.mouse.set(name, fn) }; }
  refresh() { probe.refresh++; } scheduleRefresh() { probe.refresh++; }
  setCustomBBox() {} getCustomBBox() { return {}; } getBBox() { return {}; }
  viewportToGraph(p: unknown) { return p; }
  getCamera() { return { animatedReset() {} }; } kill() {}
} }));
import { GraphCanvas } from '../src/renderer/src/views/GraphView';
import { graphLayoutCache } from '../src/renderer/src/graphLayoutCache';
function frame(t: number) { const callbacks = [...probe.frames.values()]; probe.frames.clear(); callbacks.forEach(fn => fn(t)); }
function mount() {
  probe.worker = null;
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '#666666' }));
  vi.stubGlobal('document', { documentElement: {} });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { probe.frames.set(++probe.frameId, fn); return probe.frameId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => probe.frames.delete(id));
  vi.stubGlobal('Worker', class { onmessage: Function | null = null; constructor() { probe.worker = this; } postMessage() {} terminate() {} });
  GraphCanvas({ data: { nodes: ['a', 'b', 'c'].map(id => ({ id, title: id, collection: 'work', degree: 1 })),
    edges: [{ source: 'a', target: 'b' }] }, onOpenEntry: vi.fn() });
  for (const effect of probe.effects.splice(0)) { const cleanup = effect(); if (cleanup) probe.cleanups.push(cleanup); }
  probe.worker?.onmessage({ data: { positions: { a: { x: 0, y: 0 }, b: { x: 10, y: 0 }, c: { x: 20, y: 20 } } } });
  frame(0); frame(5000);
}
const pointer = (x: number, y: number) => ({ x, y, preventSigmaDefault() {}, original: { preventDefault() {}, stopPropagation() {} } });
afterEach(() => { probe.cleanups.splice(0).forEach(fn => fn()); probe.frames.clear(); probe.events.clear(); probe.mouse.clear(); probe.refresh = 0; graphLayoutCache.clear(); vi.unstubAllGlobals(); });
it('reuses computed layout when returning to the graph instead of starting another worker', () => {
  mount();
  expect(probe.worker).not.toBeNull();
  probe.cleanups.splice(0).forEach(fn => fn());
  mount();
  expect(probe.worker).toBeNull();
  expect(probe.graph!.getNodeAttribute('b', 'x')).toBe(10);
});
it('drags with connected neighbors following, without moving disconnected nodes', () => {
  mount();
  probe.events.get('downNode')!({ node: 'a', event: pointer(0, 0), preventSigmaDefault() {} });
  probe.mouse.get('mousemovebody')!(pointer(100, 50));
  for (let i = 1; i <= 30; i++) frame(5000 + i * 16.67);
  expect(probe.graph!.getNodeAttribute('a', 'x')).toBeCloseTo(100, 0);
  expect(probe.graph!.getNodeAttribute('b', 'x')).toBeGreaterThan(10);
  expect(probe.graph!.getNodeAttribute('c', 'x')).toBe(20);
});
it('coalesces a burst of pointer events into at most one graph update per frame', () => {
  mount(); let changes = 0;
  probe.graph!.on('nodeAttributesUpdated', () => changes++);
  probe.graph!.on('eachNodeAttributesUpdated', () => changes++);
  probe.events.get('downNode')!({ node: 'a', event: pointer(0, 0), preventSigmaDefault() {} });
  changes = 0;
  const refreshes = probe.refresh;
  for (let i = 0; i < 100; i++) probe.mouse.get('mousemovebody')!(pointer(100 + i, 50));
  expect(changes).toBe(0);
  expect(probe.refresh).toBe(refreshes);
  frame(5017);
  expect(probe.refresh).toBe(refreshes + 1);
  expect(probe.graph!.getNodeAttribute('a', 'x')).toBeCloseTo(199, 0);
});
it('springs back continuously after release and stops requesting frames at the original layout', () => {
  mount();
  probe.events.get('downNode')!({ node: 'a', event: pointer(0, 0), preventSigmaDefault() {} });
  probe.mouse.get('mousemovebody')!(pointer(100, 50));
  frame(5017);
  probe.mouse.get('mouseup')!();
  frame(5034);
  expect(probe.graph!.getNodeAttribute('a', 'x')).toBeGreaterThan(90);
  expect(probe.graph!.getNodeAttribute('a', 'x')).toBeLessThan(100);
  for (let i = 3; i <= 200; i++) frame(5000 + i * 16.67);
  expect(probe.graph!.getNodeAttribute('a', 'x')).toBe(0);
  expect(probe.graph!.getNodeAttribute('b', 'x')).toBeCloseTo(10);
  expect(probe.frames.size).toBe(0);
});
it('resumes local movement after holding still, and cancels animation when unmounted', () => {
  mount();
  probe.events.get('downNode')!({ node: 'a', event: pointer(0, 0), preventSigmaDefault() {} });
  probe.mouse.get('mousemovebody')!(pointer(100, 50));
  for (let i = 1; i <= 200; i++) frame(5000 + i * 16.67);
  expect(probe.frames.size).toBe(0);
  const settledX = probe.graph!.getNodeAttribute('b', 'x');
  probe.mouse.get('mousemovebody')!(pointer(200, 50));
  frame(8400);
  expect(probe.graph!.getNodeAttribute('b', 'x')).toBeGreaterThan(settledX);
  expect(probe.frames.size).toBe(1);
  probe.cleanups.splice(0).forEach(fn => fn());
  expect(probe.frames.size).toBe(0);
});
