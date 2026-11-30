import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import type { EngineRequest, MaintenanceResultDTO } from '../shared/protocol.js';
import { isBridgeMessage } from '../shared/protocol.js';
import { shutdownEngine } from './engineShutdown.js';

type Child = Parameters<typeof shutdownEngine>[0];
export interface NativeUpdateHost {
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
  checkForUpdates(): void;
  quitAndInstall(): void;
}
export class UpdateInstallError extends Error {
  constructor(public readonly recoveryRequired: boolean) { super(recoveryRequired ? 'update_recovery_required' : 'prepare_failed'); }
}

/** One main-owned RPC. A timeout never means the operation did not happen. */
export function updateEngineRequest<T>(child: Child, req: EngineRequest, timeoutMs = 120_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const clientId = `main-update-${randomUUID()}`;
    const finish = (error?: Error, value?: T) => {
      clearTimeout(timer); child.removeListener('message', message); child.removeListener('exit', exit);
      if (error) reject(error); else resolve(value!);
    };
    const message = (msg: unknown) => {
      if (!isBridgeMessage(msg) || msg.t !== 'res' || msg.clientId !== clientId || msg.id !== -2) return;
      if (msg.ok) finish(undefined, msg.data as T); else finish(new Error('engine_update_rejected'));
    };
    const exit = () => finish(new UpdateInstallError(true));
    const timer = setTimeout(() => finish(new UpdateInstallError(true)), timeoutMs);
    child.on('message', message); child.on('exit', exit);
    try { child.postMessage({ t: 'req', id: -2, clientId, req }); }
    catch { finish(new UpdateInstallError(true)); }
  });
}

/** The SDK skips hashing an in-memory cache hit. Recheck the retained package
 * against the checked release before native staging, without a second downloader. */
export async function verifyUpdatePackage(file: string, hashes: readonly string[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || !hashes.length) throw new Error('invalid_update_package');
    const hash = createHash('sha512');
    const stream = handle.createReadStream({ autoClose: false, signal });
    for await (const chunk of stream) hash.update(chunk);
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || !hashes.includes(hash.digest('base64')))
      throw new Error('invalid_update_package');
    signal.throwIfAborted();
  } finally { await handle.close(); }
}

function stageNative(native: NativeUpdateHost, timeoutMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new UpdateInstallError(true));
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (error?: Error) => {
      if (done) return; done = true;
      clearTimeout(timer); native.removeListener('update-downloaded', downloaded); native.removeListener('error', failed);
      signal.removeEventListener('abort', failed);
      if (error) reject(error); else resolve();
    };
    const downloaded = () => finish();
    const failed = () => finish(new UpdateInstallError(true));
    const timer = setTimeout(failed, timeoutMs);
    native.on('update-downloaded', downloaded); native.on('error', failed);
    signal.addEventListener('abort', failed, { once: true });
    try { native.checkForUpdates(); } catch { failed(); }
  });
}

/** Stage only after a verified, held backup. No native auto-quit callback is
 * registered: a late success after failure cannot install behind the user's back. */
export async function installUpdate(options: {
  child: Child; native: NativeUpdateHost; version: string; destination: string; signal: AbortSignal;
  verifyPackage: () => Promise<void>;
  reviewBackup?: (backup: MaintenanceResultDTO) => Promise<boolean>;
  phase: (phase: 'preparing' | 'staging' | 'installing', backup?: MaintenanceResultDTO) => void;
  beforeQuit: () => void;
  requestTimeoutMs?: number; stageTimeoutMs?: number;
}): Promise<'busy' | 'cancelled' | 'installing'> {
  const { child, signal } = options;
  const operationId = randomUUID();
  let exited = false;
  const nativeAbort = new AbortController();
  const onExit = () => { exited = true; nativeAbort.abort(); };
  child.on('exit', onExit);
  const request = <T>(req: EngineRequest) => exited ? Promise.reject<T>(new UpdateInstallError(true)) : updateEngineRequest<T>(child, req, options.requestTimeoutMs);
  let held = false; let nativeStarted = false;
  const cancel = () => {
    // Cancellation waits for the preparation response; it never declares success
    // merely because the renderer stopped waiting.
    if (nativeStarted) nativeAbort.abort();
    else if (!exited) void request({ kind: 'maintenance.cancel', operationId }).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    options.phase('preparing');
    const result = await request<{ status: string; targetVersion?: string; backup?: MaintenanceResultDTO }>({
      kind: 'app.prepareUpdate', operationId, destination: options.destination, targetVersion: options.version,
    });
    if (result.status === 'busy') return 'busy';
    if (result.status !== 'prepared' || result.targetVersion !== options.version || result.backup?.directory !== options.destination)
      throw new UpdateInstallError(true);
    held = true;
    options.phase('preparing', result.backup);
    // Existing missing originals must not be silently ignored, or make an old
    // library impossible to upgrade. Review the verified copy's recorded gaps.
    if (result.backup.warnings?.length && !await options.reviewBackup?.(result.backup)) throw new Error('incomplete_backup');
    signal.throwIfAborted();
    await options.verifyPackage();
    signal.throwIfAborted();
    nativeStarted = true;
    options.phase('staging', result.backup);
    await stageNative(options.native, options.stageTimeoutMs ?? 120_000, nativeAbort.signal);
    if (signal.aborted) throw new UpdateInstallError(true);
    // From this point the native updater may apply on next launch. Never resume
    // writers after a native error/timeout or a failed shutdown acknowledgement.
    options.phase('installing', result.backup);
    if (await shutdownEngine(child) !== 'acknowledged') throw new UpdateInstallError(true);
    if (signal.aborted) throw new UpdateInstallError(true);
    options.beforeQuit();
    options.native.quitAndInstall();
    if (signal.aborted) throw new UpdateInstallError(true);
    return 'installing';
  } catch (error) {
    if (nativeStarted || error instanceof UpdateInstallError && error.recoveryRequired) {
      if (!nativeStarted) cancel();
      throw new UpdateInstallError(true);
    }
    try {
      if (held) await request({ kind: 'app.resumeUpdate', operationId });
      // A failed preparation can leave a fatal cleanup gate. Only a successful
      // ordinary request proves the original service is usable again.
      await request({ kind: 'app.bootstrap' });
    } catch { throw new UpdateInstallError(true); }
    if (signal.aborted) return 'cancelled';
    throw new UpdateInstallError(false);
  } finally { signal.removeEventListener('abort', cancel); child.removeListener('exit', onExit); }
}
