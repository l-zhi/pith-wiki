import type { Config } from '@core/config.js';
import { planConfiguredBackup, configuredRuntimePaths, createBackup, recoveryCopyReport, type BackupOptions, type BackupManifest } from '@core/maintenance/backup.js';
import { QueueStore } from '@core/wiki/queue/store.js';
import type { QueueMutationLock } from '@core/wiki/queue/mutationLock.js';
import type { SettingsHost } from './configUpdate.js';
import type { MaintenanceResultDTO } from '../shared/protocol.js';
import { EngineCleanupError } from './requestLifecycle.js';

/** Bounded IPC preview; full file/path records stay in the copy's manifest. */
export function maintenanceCopyResult(directory: string, manifest: BackupManifest): MaintenanceResultDTO & { directory: string } {
  const report = recoveryCopyReport(directory, manifest);
  const available = report.cacheReferences.filter(ref => ref.status === 'available').length;
  return { directory, createdAt: manifest.createdAt, roots: report.roots.length,
    files: report.roots.reduce((sum, root) => sum + root.files, 0),
    bytes: report.roots.reduce((sum, root) => sum + root.bytes, 0),
    warnings: manifest.version !== 1 ? manifest.warnings : [],
    recovery: { configuration: { ...report.configuration, bindingCount: report.configuration.bindings.length,
        copiedCount: report.configuration.bindings.filter(binding => binding.status === 'copied').length,
        bindings: [...report.configuration.bindings.filter(binding => binding.status !== 'copied'),
          ...report.configuration.bindings.filter(binding => binding.status === 'copied')].slice(0, 100) },
      rootCount: report.roots.length, roots: report.roots.slice(0, 100),
      referenceCoverage: report.referenceCoverage, cacheCount: report.cacheReferences.length,
      availableCaches: available, unavailableCaches: report.cacheReferences.length - available,
      // Show missing references first so a large library cannot hide them behind successes.
      caches: [...report.cacheReferences.filter(ref => ref.status !== 'available'),
        ...report.cacheReferences.filter(ref => ref.status === 'available')].slice(0, 100) },
  };
}

/** Caller has already stopped all writers. Keep both existing queue locks until
 * the caller explicitly resumes or completes shutdown. */
async function captureStoppedBackup(config: Config, destination: string, options: BackupOptions) {
  let release: (() => void) | undefined;
  let mutationLock: QueueMutationLock | undefined;
  const releaseLocks = () => {
    const failures: unknown[] = [];
    try { mutationLock?.release(); mutationLock = undefined; } catch (error) { failures.push(error); }
    try { release?.(); release = undefined; } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Backup locks could not be released');
  };
  try {
    const store = new QueueStore(config.queueStatePath);
    release = store.acquireLock();
    mutationLock = store.acquireMutationLock();
    const plan = await planConfiguredBackup(config, options);
    const result = await createBackup(plan.paths, destination, configuredRuntimePaths(config), { ...options, plan });
    mutationLock.assertOwned();
    return { result: maintenanceCopyResult(destination, result), release: releaseLocks };
  } catch (error) {
    try { releaseLocks(); }
    catch (cleanup) { throw new EngineCleanupError(error, cleanup); }
    throw error;
  }
}

/** The normal admission gate must exclude other engine requests for this operation. */
export async function backupStoppedEngine(config: Config, destination: string, host: SettingsHost, options: BackupOptions & { onRestart?: () => void } = {}) {
  options.signal?.throwIfAborted();
  await host.stop(); // All sessions, watchers, worker writes and index flush must settle.
  let captured: Awaited<ReturnType<typeof captureStoppedBackup>> | undefined;
  let failure: unknown;
  try { captured = await captureStoppedBackup(config, destination, options); captured.release(); }
  catch (error) {
    // Never start a new writer if lock cleanup itself failed.
    if (error instanceof EngineCleanupError || captured) throw new EngineCleanupError('Backup shutdown', error);
    failure = error;
  }
  try { options.onRestart?.(); await host.start(); host.ready(); }
  catch (error) {
    throw new AggregateError([...(failure ? [failure] : []), error],
      captured ? `Backup saved to ${destination}, but the engine could not restart` : 'Backup did not complete and the engine could not restart');
  }
  if (failure) throw failure;
  return captured!.result;
}

/** Upgrade preparation is a held backup, not another persisted job. Ordinary
 * backup still restarts immediately; an upgrade keeps writers frozen until its
 * owner explicitly resumes or shuts down. */
export async function prepareUpdateBackup(config: Config, destination: string, host: SettingsHost, options: BackupOptions = {}) {
  options.signal?.throwIfAborted();
  try { await host.stop(); }
  catch (error) { throw new EngineCleanupError('Update preparation could not stop writers', error); }
  let captured: Awaited<ReturnType<typeof captureStoppedBackup>>;
  try { captured = await captureStoppedBackup(config, destination, options); }
  catch (error) {
    if (error instanceof EngineCleanupError) throw error;
    try { await host.start(); host.ready(); }
    catch (restart) { throw new EngineCleanupError(error, restart); }
    throw error;
  }
  let resumed: Promise<void> | undefined;
  let released = false;
  return {
    result: captured.result,
    release: () => { captured.release(); released = true; },
    resume: () => {
      if (resumed) return resumed;
      if (released) return Promise.reject(new Error('Update preparation has already been released for shutdown'));
      return resumed = (async () => {
        try { captured.release(); await host.start(); host.ready(); }
        catch (error) { throw new EngineCleanupError('Update preparation could not resume the current version', error); }
      })();
    },
  };
}

let active: { id: string; controller: AbortController } | undefined;
const cancelledBeforeStart = new Set<string>();
export function maintenanceActive(id: string): boolean { return active?.id === id; }

/** Transient request cancellation only; no new persistent task store. */
export async function runMaintenance<T>(id: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (active) throw new Error('Another maintenance operation is running');
  const operation = { id, controller: new AbortController() };
  active = operation;
  if (cancelledBeforeStart.delete(id)) operation.controller.abort();
  try { operation.controller.signal.throwIfAborted(); return await run(operation.controller.signal); }
  finally { if (active === operation) active = undefined; }
}

export function cancelMaintenance(id?: string): { ok: true } {
  if (active && (id === undefined || active.id === id)) active.controller.abort();
  else if (id) {
    // A backup may still be waiting for admitted writes to drain at the request gate.
    cancelledBeforeStart.add(id);
    if (cancelledBeforeStart.size > 128) cancelledBeforeStart.delete(cancelledBeforeStart.values().next().value!);
  }
  return { ok: true };
}
