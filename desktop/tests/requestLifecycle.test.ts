import { describe, expect, it, vi } from 'vitest';
import { guardEngineRequests, finishEngineShutdown, startEngineResources, EngineCleanupError } from '../src/engine/requestLifecycle.js';
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
};
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe('engine request lifecycle', () => {
  it('cancels provider diagnostics admitted before startup without making a request', async () => {
    const boot = deferred(); const handle = vi.fn();
    const dispatch = guardEngineRequests({ ready: () => boot.promise, stop: async () => {}, handle });
    const operationId = crypto.randomUUID();
    const work = dispatch({ kind: 'settings.probeProvider', operationId, expectedRevision: 'old', action: 'models',
      draft: { baseURL: 'https://unused.invalid', model: '', supportsJsonMode: false } });
    const rejected = expect(work).rejects.toThrow('Provider probe cancelled');
    await dispatch({ kind: 'settings.cancelProviderProbe', operationId });
    boot.resolve(); await rejected;
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({ kind: 'settings.cancelProviderProbe', operationId });
  });
  it('cancels a directory preview while it is still waiting for engine startup', async () => {
    const boot = deferred(); const handle = vi.fn();
    const dispatch = guardEngineRequests({ ready: () => boot.promise, stop: async () => {}, handle });
    const operationId = crypto.randomUUID();
    const work = dispatch({ kind: 'watch.preview', operationId, expectedRevision: 'old', otherPaths: [],
      target: { path: '/unused', collection: 'work', collectionFromSubdir: false, initialScan: true } });
    const checked = expect(work).rejects.toThrow('预览已取消');
    await dispatch({ kind: 'watch.cancelPreview', operationId });
    boot.resolve(); await checked;
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({ kind: 'watch.cancelPreview', operationId });
  });
  it('defers update preparation while an accepted request is active without aborting it', async () => {
    const work = deferred(); const handle = vi.fn(() => work.promise);
    const dispatch = guardEngineRequests({ ready: async () => {}, stop: async () => {}, handle });
    const admitted = dispatch({ kind: 'session.digest', sessionId: 'x' }); await flush();
    expect(await dispatch({ kind: 'app.prepareUpdate', operationId: crypto.randomUUID(), targetVersion: '0.7.0', destination: '/unused' }))
      .toEqual({ status: 'busy', reason: 'requests' });
    expect(handle).toHaveBeenCalledTimes(1);
    work.resolve(); await admitted;
  });
  it('keeps the host frozen after preparation, permits status and resumes through the exclusive gate', async () => {
    let prepared = false; const resume = deferred();
    const handle = vi.fn(async req => {
      if (req.kind === 'app.prepareUpdate') prepared = true;
      if (req.kind === 'app.resumeUpdate') { await resume.promise; prepared = false; }
      return { ok: true };
    });
    const dispatch = guardEngineRequests({ ready: async () => {}, stop: async () => {}, handle, isUpdatePrepared: () => prepared });
    const operationId = crypto.randomUUID();
    await dispatch({ kind: 'app.prepareUpdate', operationId, targetVersion: '0.7.0', destination: '/unused' });
    expect(() => dispatch({ kind: 'session.create' })).toThrow('frozen');
    expect(() => dispatch({ kind: 'settings.setActiveProvider', name: 'a' })).toThrow('frozen');
    await dispatch({ kind: 'app.updateStatus', operationId });
    const pending = dispatch({ kind: 'app.resumeUpdate', operationId }); await flush();
    expect(() => dispatch({ kind: 'session.create' })).toThrow('frozen');
    resume.resolve(); await pending;
    await expect(dispatch({ kind: 'session.create' })).resolves.toEqual({ ok: true });
  });
  it('waits for an in-flight update preparation before shutdown releases its held resources', async () => {
    const prep = deferred(); const stop = vi.fn(async () => {});
    const dispatch = guardEngineRequests({ ready: async () => {}, stop, handle: () => prep.promise });
    const pending = dispatch({ kind: 'app.prepareUpdate', operationId: crypto.randomUUID(), targetVersion: '0.7.0', destination: '/unused' });
    const shutdown = dispatch({ kind: 'app.shutdown' }); await flush();
    expect(stop).not.toHaveBeenCalled();
    prep.resolve(); await Promise.all([pending, shutdown]);
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it('remembers Lark device authorization cancellation before boot', async () => {
    const boot = deferred(); const handle = vi.fn();
    const dispatch = guardEngineRequests({ ready: () => boot.promise, stop: async () => {}, handle });
    const work = dispatch({ kind: 'lark.beginLogin', operationId: 'waiting', profile: 'test', capabilities: ['documents'] });
    const checked = expect(work).rejects.toThrow('Lark cancelled');
    await dispatch({ kind: 'lark.cancel', operationId: 'waiting' });
    boot.resolve(); await checked;
    expect(handle).toHaveBeenCalledTimes(1);
  });
  it.each(['weread.test', 'weread.read', 'weread.import'] as const)('remembers cancellation of %s before boot', async kind => {
    const boot = deferred(); const handle = vi.fn();
    const dispatch = guardEngineRequests({ ready: () => boot.promise, stop: async () => {}, handle });
    const work = kind === 'weread.test' ? dispatch({ kind, operationId: 'waiting', expectedRevision: 'old', accountId: 'new', label: 'Test' }) :
      kind === 'weread.read' ? dispatch({ kind, operationId: 'waiting', expectedRevision: 'old', target: 'notes' }) :
        dispatch({ kind, operationId: 'waiting', expectedRevision: 'old', selected: ['book'] });
    const checked = expect(work).rejects.toThrow('WeRead cancelled');
    await dispatch({ kind: 'weread.cancel', operationId: 'waiting' });
    boot.resolve(); await checked;
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({ kind: 'weread.cancel', operationId: 'waiting' });
  });
  it('remembers MCP cancellation while its test is still waiting for boot', async () => {
    const boot = deferred(); const handle = vi.fn();
    const dispatch = guardEngineRequests({ ready: () => boot.promise, stop: async () => {}, handle });
    const test = dispatch({ kind: 'mcp.test', operationId: 'waiting', expectedRevision: 'old', trusted: false });
    const checked = expect(test).rejects.toThrow('MCP cancelled');
    await dispatch({ kind: 'mcp.cancelTest', operationId: 'waiting' });
    expect(handle).toHaveBeenCalledWith({ kind: 'mcp.cancelTest', operationId: 'waiting' });
    boot.resolve(); await checked;
    expect(handle).toHaveBeenCalledTimes(1);
  });
  it('waits for boot before draining and refuses work admitted after shutdown', async () => {
    const boot = deferred();
    const stop = vi.fn(async () => {});
    const handle = vi.fn();
    const dispatch = guardEngineRequests({ ready: () => boot.promise, stop, handle });
    const shutdown = dispatch({ kind: 'app.shutdown' });
    expect(dispatch({ kind: 'app.shutdown' })).toBe(shutdown);
    expect(() => dispatch({ kind: 'session.create' })).toThrow('stopping');
    expect(stop).not.toHaveBeenCalled();
    boot.resolve();
    await shutdown;
    expect(stop).toHaveBeenCalledTimes(1);
    expect(handle).not.toHaveBeenCalled();
  });
  it('stops the host but does not acknowledge until an already accepted operation settles', async () => {
    const work = deferred();
    const stop = vi.fn(async () => {});
    const dispatch = guardEngineRequests({ ready: async () => {}, stop, handle: () => work.promise });
    const writing = dispatch({ kind: 'session.digest', sessionId: 'x' });
    await flush();
    let complete = false;
    const shutdown = Promise.resolve(dispatch({ kind: 'app.shutdown' })).then(() => { complete = true; });
    await flush();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(complete).toBe(false);
    work.resolve();
    await Promise.all([writing, shutdown]);
    expect(complete).toBe(true);
  });
  it('prevents overlapping configuration rebuilds and drains the replacement when quitting during one', async () => {
    const replacement = deferred();
    const stop = vi.fn(async () => {});
    const handle = vi.fn(() => replacement.promise);
    const dispatch = guardEngineRequests({ ready: async () => {}, stop, handle });
    const first = dispatch({ kind: 'settings.setActiveProvider', name: 'api' });
    expect(() => dispatch({ kind: 'settings.setActiveProvider', name: 'other' })).toThrow('changing');
    expect(() => dispatch({ kind: 'session.create' })).toThrow('changing');
    const shutdown = dispatch({ kind: 'app.shutdown' });
    await flush();
    expect(stop).not.toHaveBeenCalled();
    replacement.resolve();
    await Promise.all([first, shutdown]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledTimes(1);
  });
  it('does not report success when drain failed', async () => {
    const dispatch = guardEngineRequests({ ready: async () => {}, stop: async () => { throw new Error('save failed'); }, handle: () => {} });
    await expect(dispatch({ kind: 'app.shutdown' })).rejects.toThrow('save failed');
  });
});


it('waits for all writers before releasing the lock even when one writer failed', async () => {
  let finish!: () => void;
  const lastWriter = new Promise<void>(resolve => { finish = resolve; });
  const flush = vi.fn();
  const release = vi.fn();
  const errors: unknown[] = [];
  const stopped = finishEngineShutdown({ pending: [Promise.reject(new Error('session save failed')), lastWriter], backgroundErrors: errors, flush, release });
  const result = expect(stopped).rejects.toThrow('could not be completed cleanly');
  await Promise.resolve();
  expect(release).not.toHaveBeenCalled();
  expect(flush).not.toHaveBeenCalled();
  errors.push(new Error('watcher close failed'));
  finish();
  await result;
  expect(flush).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it('releases ownership after settled writers even when flushing the derived index fails', async () => {
  const release = vi.fn();
  await expect(finishEngineShutdown({ pending: [], backgroundErrors: [],
    flush: () => { throw new Error('index failed'); }, release,
  })).rejects.toThrow('could not be completed cleanly');
  expect(release).toHaveBeenCalledOnce();
});


it('waits for partial startup resources to drain before rejecting startup', async () => {
  const cleanup = deferred();
  const original = new Error('startup');
  const stop = vi.fn(() => cleanup.promise);
  let settled = false;
  const result = startEngineResources(async () => { throw original; }, stop).catch(error => { settled = true; return error; });
  await flush();
  expect(stop).toHaveBeenCalledWith(original);
  expect(settled).toBe(false);
  cleanup.resolve();
  expect(await result).toBe(original);
});

it('marks an uncertain cleanup and blocks both new and already waiting requests', async () => {
  const error = await startEngineResources(async () => { throw new Error('start'); }, async () => { throw new Error('close'); }).catch(error => error);
  expect(error).toBeInstanceOf(EngineCleanupError);
  const boot = deferred();
  let fatal: Error | null = null;
  const handle = vi.fn();
  const stop = vi.fn(async () => { throw fatal; });
  const dispatch = guardEngineRequests({ ready: () => boot.promise, assertUsable: () => { if (fatal) throw fatal; }, handle, stop });
  const waiting = Promise.resolve(dispatch({ kind: 'session.create' }));
  const rejection = expect(waiting).rejects.toBe(error);
  fatal = error;
  boot.resolve();
  await rejection;
  expect(() => dispatch({ kind: 'session.create' })).toThrow('cleanup');
  await expect(dispatch({ kind: 'app.shutdown' })).rejects.toBe(error);
  expect(handle).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
});

it('treats backup as exclusive maintenance and waits for admitted reads/writes first', async () => {
  const write = deferred();
  const backup = deferred();
  const handle = vi.fn(req => req.kind === 'maintenance.backup' ? backup.promise : write.promise);
  const dispatch = guardEngineRequests({ ready: async () => {}, stop: async () => {}, handle });
  const admitted = dispatch({ kind: 'session.digest', sessionId: 'x' });
  await flush();
  const maintenance = dispatch({ kind: 'maintenance.backup', destination: '/unused' });
  expect(() => dispatch({ kind: 'session.create' })).toThrow('changing');
  await flush();
  expect(handle).toHaveBeenCalledTimes(1);
  write.resolve(); await admitted; await flush();
  expect(handle).toHaveBeenCalledTimes(2);
  backup.resolve(); await maintenance;
});

it('allows maintenance cancellation while an exclusive backup is waiting for prior writes', async () => {
  const work = deferred();
  const handle = vi.fn(req => req.kind === 'session.digest' ? work.promise : Promise.resolve({ ok: true }));
  const dispatch = guardEngineRequests({ ready: async () => {}, stop: async () => {}, handle });
  const writing = dispatch({ kind: 'session.digest', sessionId: 'x' }); await flush();
  const backup = dispatch({ kind: 'maintenance.backup', operationId: 'backup', destination: '/unused' });
  await dispatch({ kind: 'maintenance.cancel', operationId: 'backup' });
  expect(handle).toHaveBeenCalledWith({ kind: 'maintenance.cancel', operationId: 'backup' });
  work.resolve(); await Promise.all([writing, backup]);
});

it('reports maintenance as active while waiting for earlier writes, before its handler starts', async () => {
  const work = deferred();
  const backup = deferred();
  const dispatch = guardEngineRequests({ ready: async () => {}, stop: async () => {}, handle: req => {
    if (req.kind === 'session.digest') return work.promise;
    if (req.kind === 'maintenance.backup') return backup.promise;
    if (req.kind === 'maintenance.status') return { active: false };
    return { ok: true };
  } });
  const writing = dispatch({ kind: 'session.digest', sessionId: 'x' }); await flush();
  const pending = dispatch({ kind: 'maintenance.backup', operationId: 'pending-copy', destination: '/unused' });
  expect(await dispatch({ kind: 'maintenance.status', operationId: 'pending-copy' })).toEqual({ active: true });
  work.resolve(); await writing; await flush();
  expect(await dispatch({ kind: 'maintenance.status', operationId: 'pending-copy' })).toEqual({ active: true });
  backup.resolve(); await pending; await flush();
  expect(await dispatch({ kind: 'maintenance.status', operationId: 'pending-copy' })).toEqual({ active: false });
});
