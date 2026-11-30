import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { installUpdate, updateEngineRequest, verifyUpdatePackage, UpdateInstallError } from '../src/main/installUpdate.js';

const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const calls: string[] = []; const controller = new AbortController();
  const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn(() => { calls.push('kill'); return true; }) });
  const native = Object.assign(new EventEmitter(), {
    checkForUpdates: vi.fn(() => { calls.push('stage'); }),
    quitAndInstall: vi.fn(() => { calls.push('install'); }),
  });
  native.on('error', () => {}); // The SDK retains its own error listener.
  const reply = (message: any, data: unknown, ok = true) => child.emit('message', {
    t: 'res', id: message.id, clientId: message.clientId, ok, ...(ok ? { data } : { error: 'internal path/token must not escape' }),
  });
  child.postMessage.mockImplementation(message => {
    calls.push(message.req.kind);
    queueMicrotask(() => reply(message, message.req.kind === 'app.prepareUpdate' ?
      { status: 'prepared', targetVersion: '0.7.0', backup: { directory: '/backup', warnings: [] } } : { ok: true }));
  });
  const verifyPackage = vi.fn(async () => { calls.push('verify'); });
  const phase = vi.fn(); const beforeQuit = vi.fn(() => { calls.push('allow-quit'); });
  const run = () => installUpdate({ child, native, version: '0.7.0', destination: '/backup', signal: controller.signal,
    verifyPackage, phase, beforeQuit, stageTimeoutMs: 1000, requestTimeoutMs: 1000 });
  return { calls, controller, child, native, reply, verifyPackage, phase, beforeQuit, run };
}
const staging = async (f: ReturnType<typeof fixture>) => { await vi.waitFor(() => expect(f.native.checkForUpdates).toHaveBeenCalledTimes(1)); };

it('orders held backup, package verification, native staging and acknowledged shutdown before installation', async () => {
  const f = fixture(); const running = f.run(); await staging(f);
  expect(f.child.kill).not.toHaveBeenCalled(); expect(f.native.quitAndInstall).not.toHaveBeenCalled();
  f.native.emit('update-downloaded'); expect(await running).toBe('installing');
  expect(f.calls).toEqual(['app.prepareUpdate', 'verify', 'stage', 'app.shutdown', 'kill', 'allow-quit', 'install']);
  expect(f.child.listenerCount('message')).toBe(0); expect(f.native.listenerCount('update-downloaded')).toBe(0);
});

it('does not verify, stage, shut down or interrupt busy work', async () => {
  const f = fixture(); f.child.postMessage.mockImplementation(m => queueMicrotask(() => f.reply(m, { status: 'busy' })));
  expect(await f.run()).toBe('busy'); expect(f.verifyPackage).not.toHaveBeenCalled(); expect(f.native.checkForUpdates).not.toHaveBeenCalled();
  expect(f.child.kill).not.toHaveBeenCalled();
});

it('cancels preparation by operation id, waits for its response and resumes the held host', async () => {
  const f = fixture(); let prepare: any;
  f.child.postMessage.mockImplementation(m => {
    if (m.req.kind === 'app.prepareUpdate') { prepare = m; return; }
    queueMicrotask(() => f.reply(m, { ok: true }));
  });
  const running = f.run(); f.controller.abort();
  const cancelled = f.child.postMessage.mock.calls.find(([m]) => m.req.kind === 'maintenance.cancel')![0];
  expect(cancelled.req.operationId).toBe(prepare.req.operationId);
  f.reply(prepare, { status: 'prepared', targetVersion: '0.7.0', backup: { directory: '/backup' } });
  expect(await running).toBe('cancelled');
  expect(f.child.postMessage.mock.calls.map(([m]) => m.req.kind)).toContain('app.resumeUpdate');
  expect(f.native.checkForUpdates).not.toHaveBeenCalled();
});

it.each(['package', 'warnings'])('restores the current host when %s validation fails before native staging', async problem => {
  const f = fixture();
  if (problem === 'package') f.verifyPackage.mockRejectedValueOnce(new Error('changed ZIP'));
  else f.child.postMessage.mockImplementation(m => queueMicrotask(() => f.reply(m, m.req.kind === 'app.prepareUpdate'
    ? { status: 'prepared', targetVersion: '0.7.0', backup: { directory: '/backup', warnings: [{ message: 'missing source' }] } } : { ok: true })));
  await expect(f.run()).rejects.toMatchObject({ recoveryRequired: false });
  expect(f.child.postMessage.mock.calls.map(([m]) => m.req.kind)).toEqual(['app.prepareUpdate', 'app.resumeUpdate', 'app.bootstrap']);
  expect(f.native.checkForUpdates).not.toHaveBeenCalled();
});

it('requires recovery if resuming the current host fails', async () => {
  const f = fixture(); f.verifyPackage.mockRejectedValueOnce(new Error('bad ZIP'));
  f.child.postMessage.mockImplementation(m => queueMicrotask(() => f.reply(m,
    { status: 'prepared', targetVersion: '0.7.0', backup: { directory: '/backup' } }, m.req.kind !== 'app.resumeUpdate')));
  await expect(f.run()).rejects.toMatchObject({ recoveryRequired: true });
  expect(f.native.checkForUpdates).not.toHaveBeenCalled();
});

it('never resumes or installs on a late native success after an error', async () => {
  const f = fixture(); const result = expect(f.run()).rejects.toMatchObject({ recoveryRequired: true }); await staging(f);
  f.native.emit('error', new Error('secret diagnostic')); await result;
  f.native.emit('update-downloaded');
  expect(f.calls).toEqual(['app.prepareUpdate', 'verify', 'stage']);
  expect(f.native.quitAndInstall).not.toHaveBeenCalled(); expect(f.native.listenerCount('update-downloaded')).toBe(0);
});

it('treats a native timeout as uncertain and ignores its late completion', async () => {
  vi.useFakeTimers(); const f = fixture(); const result = expect(f.run()).rejects.toBeInstanceOf(UpdateInstallError);
  await vi.advanceTimersByTimeAsync(1001); await result;
  f.native.emit('update-downloaded'); expect(f.native.quitAndInstall).not.toHaveBeenCalled();
  expect(f.calls).not.toContain('app.resumeUpdate');
});

it('does not install without a clean Engine shutdown receipt', async () => {
  const f = fixture(); const post = f.child.postMessage.getMockImplementation()!;
  f.child.postMessage.mockImplementation(m => m.req.kind === 'app.shutdown' ? queueMicrotask(() => f.reply(m, null, false)) : post(m));
  const result = expect(f.run()).rejects.toMatchObject({ recoveryRequired: true }); await staging(f); f.native.emit('update-downloaded'); await result;
  expect(f.native.quitAndInstall).not.toHaveBeenCalled(); expect(f.beforeQuit).not.toHaveBeenCalled();
});

it('does not trigger a second quit if the user closes while native staging is active', async () => {
  const f = fixture(); const result = expect(f.run()).rejects.toMatchObject({ recoveryRequired: true }); await staging(f);
  f.controller.abort(); f.native.emit('update-downloaded'); await result;
  expect(f.native.quitAndInstall).not.toHaveBeenCalled(); expect(f.calls).not.toContain('app.resumeUpdate');
});

it('accepts only the matching main RPC receipt and removes listeners after exit', async () => {
  const f = fixture(); f.child.postMessage.mockImplementation(() => {});
  const request = updateEngineRequest(f.child, { kind: 'app.updateStatus', operationId: crypto.randomUUID() });
  const rejected = expect(request).rejects.toMatchObject({ recoveryRequired: true });
  f.child.emit('message', { t: 'res', id: -2, clientId: 'renderer', ok: true, data: {} });
  f.child.emit('exit'); await rejected; expect(f.child.listenerCount('message')).toBe(0);
});

it('treats a preparation RPC timeout as uncertain and ignores a late successful receipt', async () => {
  vi.useFakeTimers(); const f = fixture(); f.child.postMessage.mockImplementation(() => {});
  const pending = updateEngineRequest(f.child, { kind: 'app.updateStatus', operationId: crypto.randomUUID() }, 100);
  const result = expect(pending).rejects.toMatchObject({ recoveryRequired: true });
  const message = f.child.postMessage.mock.calls[0][0]; await vi.advanceTimersByTimeAsync(101); await result;
  f.reply(message, { status: 'prepared' });
  expect(f.child.listenerCount('message')).toBe(0); expect(f.child.listenerCount('exit')).toBe(0);
});

it('removes native wait listeners immediately if the owned Engine exits during staging', async () => {
  const f = fixture(); const pending = expect(f.run()).rejects.toMatchObject({ recoveryRequired: true }); await staging(f);
  f.child.emit('exit'); await pending;
  expect(f.native.listenerCount('update-downloaded')).toBe(0);
  f.native.emit('update-downloaded'); expect(f.native.quitAndInstall).not.toHaveBeenCalled();
});

it('verifies actual package bytes against the retained release, rejecting tampering and symlinks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-install-package-')); dirs.push(dir);
  const file = path.join(dir, 'update.zip'); const data = Buffer.from('verified ZIP'); fs.writeFileSync(file, data);
  const hashes = [createHash('sha512').update(data).digest('base64')]; const signal = new AbortController().signal;
  await verifyUpdatePackage(file, hashes, signal);
  fs.writeFileSync(file, 'tampered ZIP'); await expect(verifyUpdatePackage(file, hashes, signal)).rejects.toThrow('invalid_update_package');
  const link = path.join(dir, 'link.zip'); fs.symlinkSync(file, link);
  await expect(verifyUpdatePackage(link, hashes, signal)).rejects.toThrow();
});
