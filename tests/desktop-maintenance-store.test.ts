import { beforeEach, expect, it, vi } from 'vitest';
import type { EngineEvent } from '../desktop/src/shared/protocol.js';
const mock = vi.hoisted(() => ({ request: vi.fn(), listener: undefined as undefined | ((event: EngineEvent) => void) }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: {
  request: mock.request, onEvent: (listener: (event: EngineEvent) => void) => { mock.listener = listener; return () => {}; },
} }));
import { useMaintenance } from '../desktop/src/renderer/src/maintenanceStore';
const emit = (event: EngineEvent) => mock.listener!(event);
const deferred = () => {
  let resolve!: (value: unknown) => void; let reject!: (reason: Error) => void;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
beforeEach(() => {
  mock.request.mockReset();
  useMaintenance.setState({ operationId: null, action: null, phase: 'preparing', status: 'idle', result: null, error: null });
});
it('keeps one operation across navigation and accepts progress only for its ID', async () => {
  const pending = deferred(); mock.request.mockReturnValue(pending.promise);
  const first = useMaintenance.getState().run({ kind: 'maintenance.backup', destination: '/copy' });
  const id = useMaintenance.getState().operationId!;
  await useMaintenance.getState().run({ kind: 'maintenance.inspect' });
  expect(mock.request).toHaveBeenCalledTimes(1);
  expect(mock.request).toHaveBeenCalledWith(expect.objectContaining({ operationId: id }), { timeoutMs: 1_800_000 });
  emit({ kind: 'maintenance.progress', operationId: 'other', phase: 'copying' });
  expect(useMaintenance.getState().phase).toBe('preparing');
  emit({ kind: 'maintenance.progress', operationId: id, phase: 'copying' });
  expect(useMaintenance.getState().phase).toBe('copying');
  pending.resolve({ directory: '/copy', files: 12 }); await first;
  expect(useMaintenance.getState()).toMatchObject({ status: 'success', result: { directory: '/copy', files: 12 } });
});
it('does not report cancellation until the engine finishes stopping and restoring service', async () => {
  const pending = deferred(); mock.request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ok: true });
  const work = useMaintenance.getState().run({ kind: 'maintenance.backup', destination: '/copy' });
  const id = useMaintenance.getState().operationId!;
  await useMaintenance.getState().cancel();
  expect(useMaintenance.getState().status).toBe('stopping');
  emit({ kind: 'maintenance.finished', operationId: id, cancelled: true });
  expect(useMaintenance.getState().status).toBe('cancelled');
  pending.reject(new Error('This operation was aborted')); await work;
  expect(useMaintenance.getState().status).toBe('cancelled');
});
it('marks disconnected work unknown and never repeats the write request', async () => {
  const pending = deferred(); mock.request.mockReturnValueOnce(pending.promise);
  const work = useMaintenance.getState().run({ kind: 'maintenance.restoreCopy', directory: '/backup', destination: '/copy' });
  emit({ kind: 'engine.disconnected', reason: 'engine disconnected' });
  pending.reject(new Error('engine disconnected')); await work;
  expect(useMaintenance.getState().status).toBe('unknown');
  await useMaintenance.getState().run({ kind: 'maintenance.restoreCopy', directory: '/backup', destination: '/copy' });
  expect(mock.request).toHaveBeenCalledTimes(1);
  mock.request.mockResolvedValueOnce({ active: false });
  await useMaintenance.getState().refresh();
  expect(useMaintenance.getState()).toMatchObject({ status: 'error', error: expect.stringContaining('unknown') });
});
it('can finish through the terminal event after the original request timed out', async () => {
  mock.request.mockRejectedValueOnce(new Error('Engine request timed out; its result is unknown.'));
  await useMaintenance.getState().run({ kind: 'maintenance.verify', directory: '/backup' });
  expect(useMaintenance.getState().status).toBe('unknown');
  const id = useMaintenance.getState().operationId!;
  mock.request.mockResolvedValueOnce({ active: true });
  await useMaintenance.getState().refresh();
  expect(useMaintenance.getState().status).toBe('running');
  emit({ kind: 'maintenance.finished', operationId: id, result: { roots: 3 } });
  expect(useMaintenance.getState()).toMatchObject({ status: 'success', result: { roots: 3 } });
});
it('rejects stale terminal events once a new operation has started', async () => {
  mock.request.mockResolvedValueOnce({ roots: 3 });
  await useMaintenance.getState().run({ kind: 'maintenance.verify', directory: '/backup' });
  const old = useMaintenance.getState().operationId!;
  const pending = deferred(); mock.request.mockReturnValueOnce(pending.promise);
  const work = useMaintenance.getState().run({ kind: 'maintenance.inspect' });
  emit({ kind: 'maintenance.finished', operationId: old, error: 'late error' });
  expect(useMaintenance.getState().status).toBe('running');
  pending.resolve({ inspection: { roots: [], issues: [] } }); await work;
});
it('does not hang in stopping after cancelling an unknown operation that is no longer active', async () => {
  useMaintenance.setState({ operationId: 'old', status: 'unknown' });
  mock.request.mockResolvedValueOnce({ ok: true }).mockResolvedValue({ active: false });
  await useMaintenance.getState().cancel();
  expect(useMaintenance.getState()).toMatchObject({ status: 'error', error: expect.stringContaining('unknown') });
});

it('rechecks a source without losing the copy selection and discards a stale preview', async () => {
  const result = { directory: '/copy', files: 3, sourcePreview: { wikiPath: '/old/wiki/one.md', title: 'One',
    cachePath: '/old/cache/one.md', available: true, text: 'previous source', bytesRead: 15, truncated: false } };
  useMaintenance.setState({ status: 'success', result, operationId: 'old' });
  const pending = deferred(); mock.request.mockReturnValueOnce(pending.promise);
  const work = useMaintenance.getState().run({ kind: 'maintenance.readSource', directory: '/copy', wikiPath: '/old/wiki/two.md' });
  const id = useMaintenance.getState().operationId!;
  expect(useMaintenance.getState()).toMatchObject({ status: 'running', result: { directory: '/copy', files: 3, sourcePreview: undefined } });
  emit({ kind: 'maintenance.finished', operationId: 'old', result });
  expect(useMaintenance.getState().result?.sourcePreview).toBeUndefined();
  const next = { ...result, sourcePreview: { ...result.sourcePreview, wikiPath: '/old/wiki/two.md', text: 'selected source' } };
  emit({ kind: 'maintenance.finished', operationId: id, result: next });
  pending.resolve(next); await work;
  expect(useMaintenance.getState()).toMatchObject({ status: 'success', result: next });
});
