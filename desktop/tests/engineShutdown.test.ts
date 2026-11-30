import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shutdownEngine } from '../src/main/engineShutdown.js';
class Child extends EventEmitter {
  postMessage = vi.fn();
  kill = vi.fn(() => true);
}
afterEach(() => vi.useRealTimers());
describe('main shutdown handshake', () => {
  it('does not kill a draining host before its acknowledgement', async () => {
    const child = new Child();
    const stopped = shutdownEngine(child);
    expect(child.postMessage).toHaveBeenCalledWith({ t: 'req', id: -1, clientId: 'main-shutdown', req: { kind: 'app.shutdown' } });
    child.emit('message', { t: 'res', id: 1, ok: true });
    expect(child.kill).not.toHaveBeenCalled();
    child.emit('message', { t: 'res', id: -1, clientId: 'main-shutdown', ok: true, data: { ok: true } });
    await expect(stopped).resolves.toBe('acknowledged');
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.listenerCount('message')).toBe(0);
    expect(child.listenerCount('exit')).toBe(0);
  });
  it('bounds a non-cooperative adapter and does not label it a clean stop', async () => {
    vi.useFakeTimers();
    const child = new Child();
    const stopped = shutdownEngine(child, 50);
    await vi.advanceTimersByTimeAsync(50);
    await expect(stopped).resolves.toBe('forced');
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('handles a process exiting while drain is pending', async () => {
    const child = new Child();
    const stopped = shutdownEngine(child);
    child.emit('exit', 1);
    await expect(stopped).resolves.toBe('exited');
    expect(child.kill).not.toHaveBeenCalled();
  });
  it('handles a closed port or failed save without leaving quit pending', async () => {
    const child = new Child();
    child.postMessage.mockImplementation(() => { throw new Error('closed'); });
    child.kill.mockImplementation(() => { throw new Error('already gone'); });
    await expect(shutdownEngine(child)).resolves.toBe('forced');
    const failed = new Child();
    const stopped = shutdownEngine(failed);
    failed.emit('message', { t: 'res', id: -1, clientId: 'main-shutdown', ok: false, error: 'save failed' });
    await expect(stopped).resolves.toBe('forced');
  });
});
