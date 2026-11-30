import type { EngineRequest, RequestHandler } from '../shared/protocol.js';

// Only requests that mutate host configuration replace the shared services.
const replacements = new Set<EngineRequest['kind']>([
  'app.saveOnboarding', 'settings.save', 'settings.setActiveProvider',
  'settings.setHydrationProvider', 'settings.setReviewProvider',
  'settings.saveSoul', 'settings.saveReview', 'skills.install', 'skills.remove',
  'maintenance.backup',
  'app.prepareUpdate', 'app.resumeUpdate',
]);

/** One admission gate for the existing host. No queued writes are replayed after restart. */
export function guardEngineRequests(options: {
  handle: RequestHandler;
  ready: () => Promise<unknown>;
  assertUsable?: () => void;
  isUpdatePrepared?: () => boolean;
  cancelStartup?: () => void;
  stop: (acceptedRequests: Promise<unknown>) => Promise<void>;
}): RequestHandler {
  const active = new Set<Promise<unknown>>();
  const maintenance = new Set<string>();
  const cancelledOperations = new Set<string>();
  let replacement: Promise<unknown> | null = null;
  let shutdown: Promise<unknown> | null = null;
  let closing = false;

  return (req) => {
    // Must remain available while the exclusive backup request drains/stops the host.
    if (req.kind === 'maintenance.status' && maintenance.has(req.operationId)) return { active: true };
    if (req.kind === 'mcp.cancelTest' || req.kind === 'weread.cancel' || req.kind === 'lark.cancel' || req.kind === 'watch.cancelPreview' || req.kind === 'settings.cancelProviderProbe') {
      // An operation may still be waiting for the first host to become ready. Remember
      // cancellation even when there is no service instance to receive it yet.
      cancelledOperations.add(req.operationId);
      if (cancelledOperations.size > 128) cancelledOperations.delete(cancelledOperations.values().next().value!);
      return options.handle(req);
    }
    if (req.kind === 'maintenance.cancel' || req.kind === 'maintenance.status') return options.handle(req);
    if (req.kind === 'app.updateStatus') return options.handle(req);
    if (req.kind === 'app.shutdown') {
      if (shutdown) return shutdown;
      closing = true;
      shutdown = (async () => {
        options.cancelStartup?.();
        // A boot/replacement can still acquire resources; wait for it before stopping.
        await options.ready().catch(() => {});
        await replacement?.catch(() => {});
        const acceptedRequests = Promise.allSettled([...active]);
        const results = await Promise.allSettled([options.stop(acceptedRequests), acceptedRequests]);
        if (results[0].status === 'rejected') throw results[0].reason;
        return { ok: true };
      })();
      return shutdown;
    }
    if (closing) throw new Error('engine is stopping');
    options.assertUsable?.();
    if (options.isUpdatePrepared?.() && req.kind !== 'app.resumeUpdate' && req.kind !== 'app.prepareUpdate')
      throw new Error('engine is frozen for an update');
    if (replacement) throw new Error('engine configuration is changing; retry after it is ready');
    if (req.kind === 'app.prepareUpdate' && active.size) return { status: 'busy', reason: 'requests' };
    const maintenanceId = req.kind.startsWith('maintenance.') && 'operationId' in req ? req.operationId : undefined;
    const trackMaintenance = (result: Promise<unknown>): Promise<unknown> => {
      if (maintenanceId) {
        maintenance.add(maintenanceId);
        const done = () => { maintenance.delete(maintenanceId); };
        void result.then(done, done);
      }
      return result;
    };
    if (replacements.has(req.kind)) {
      // Mark synchronously, before any await: a second settings save cannot overlap it.
      replacement = Promise.resolve().then(async () => {
        await options.ready();
        await Promise.allSettled([...active]);
        options.assertUsable?.();
        return options.handle(req);
      });
      const result = replacement;
      void result.then(() => { replacement = null; }, () => { replacement = null; });
      return trackMaintenance(result);
    }
    const result = Promise.resolve().then(() => options.ready()).then(() => {
      options.assertUsable?.();
      if ('operationId' in req && typeof req.operationId === 'string' && (req.kind === 'settings.probeProvider' || req.kind === 'watch.preview' || req.kind === 'mcp.test' || req.kind === 'weread.test' || req.kind === 'weread.read' || req.kind === 'weread.import' || req.kind.startsWith('lark.')) && cancelledOperations.has(req.operationId))
        throw new Error(req.kind === 'settings.probeProvider' ? 'Provider probe cancelled' : req.kind === 'watch.preview' ? '预览已取消。' : req.kind.startsWith('weread.') ? 'WeRead cancelled' : req.kind.startsWith('lark.') ? 'Lark cancelled' : 'MCP cancelled');
      return options.handle(req);
    });
    active.add(result);
    void result.then(() => active.delete(result), () => active.delete(result));
    return trackMaintenance(result);
  };
}

/** Finish only after every writer has settled; failure is never a clean-stop receipt. */
export async function finishEngineShutdown(options: {
  pending: Array<Promise<unknown> | undefined>;
  backgroundErrors: readonly unknown[];
  flush: () => void;
  release: () => void;
}): Promise<void> {
  const results = await Promise.allSettled(options.pending);
  const failures = [...options.backgroundErrors, ...results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])];
  try { options.flush(); } catch (error) { failures.push(error); }
  try { options.release(); } catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, 'Engine shutdown could not be completed cleanly');
}


export class EngineCleanupError extends Error {
  constructor(startupError: unknown, cleanupError: unknown) {
    super('Engine resource cleanup could not be confirmed; restart the app.',
      { cause: new AggregateError([startupError, cleanupError]) });
    this.name = 'EngineCleanupError';
  }
}

/** Startup is not rejected until all resources acquired so far have been drained. */
export async function startEngineResources(start: () => Promise<void>, stop: (startupError: unknown) => Promise<void>): Promise<void> {
  try { await start(); }
  catch (startupError) {
    try { await stop(startupError); }
    catch (cleanupError) { throw new EngineCleanupError(startupError, cleanupError); }
    throw startupError;
  }
}
