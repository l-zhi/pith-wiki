import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { McpConnection } from '../src/mcp/client.js';
import { McpConnections } from '../desktop/src/engine/mcpConnections.js';

let dir: string, outside: ChildProcess | undefined;
let connection: McpConnection | undefined;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-mcp-tree-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  await connection?.close().catch(() => {}); connection = undefined;
  for (const name of ['helper', 'parent']) if (fs.existsSync(path.join(dir, name))) {
    try { process.kill(pid(name), 'SIGKILL'); } catch { /* Test cleanup only. */ }
  }
  outside?.kill('SIGKILL'); outside = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});
const pid = (name: string) => Number(fs.readFileSync(path.join(dir, name), 'utf8'));
const alive = (id: number) => { try { process.kill(id, 0); return true; } catch { return false; } };
const endpoint = (mode = 'normal') => ({ transport: 'stdio' as const, command: process.execPath, cwd: dir,
  args: [fileURLToPath(new URL('./fixtures/mcp-process-tree.mjs', import.meta.url)), mode, path.join(dir, 'parent'), path.join(dir, 'helper')], env: { HOME: dir } });

it.skipIf(process.platform === 'win32').each(['close', 'crash'])('reaps the owned process group on %s and leaves unrelated processes running', async mode => {
  outside = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  connection = await McpConnection.connect(endpoint());
  expect(alive(pid('helper'))).toBe(true);
  if (mode === 'crash') {
    process.kill(pid('parent'), 'SIGKILL');
    // No explicit close triggers cleanup: an unexpected server exit owns it too.
    await expect.poll(() => alive(pid('helper')), { timeout: 8000 }).toBe(false);
  }
  await connection.close();
  expect(alive(pid('parent'))).toBe(false); expect(alive(pid('helper'))).toBe(false);
  expect(alive(outside.pid!)).toBe(true);
}, 12000);

it.skipIf(process.platform === 'win32')('waits for a transient EPERM group probe after SIGKILL without touching unrelated processes', async () => {
  outside = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  connection = await McpConnection.connect(endpoint());
  const ownedGroup = -pid('parent'), realKill = process.kill.bind(process);
  let remaining = 0, injected = 0;
  const killSpy = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target === ownedGroup && signal === 0 && remaining > 0) {
      remaining--; injected++;
      throw Object.assign(new Error('synthetic group transition'), { code: 'EPERM' });
    }
    const result = realKill(target, signal);
    if (target === ownedGroup && signal === 'SIGKILL') remaining = 3;
    return result;
  });
  await connection.close();
  expect(injected).toBe(3);
  expect(alive(pid('parent'))).toBe(false); expect(alive(pid('helper'))).toBe(false);
  expect(alive(outside.pid!)).toBe(true);
  expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([
    [ownedGroup, 'SIGTERM'], [ownedGroup, 'SIGKILL'],
  ]);
}, 12000);

it.skipIf(process.platform === 'win32')('rejects persistent EPERM probes within the cleanup deadline', async () => {
  connection = await McpConnection.connect(endpoint());
  const ownedGroup = -pid('parent'), realKill = process.kill.bind(process);
  let killed = false, denied = 0;
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target === ownedGroup && signal === 0 && killed) {
      denied++;
      throw Object.assign(new Error('synthetic denied probe'), { code: 'EPERM' });
    }
    const result = realKill(target, signal);
    if (target === ownedGroup && signal === 'SIGKILL') killed = true;
    return result;
  });
  await expect(connection.close()).rejects.toThrow('MCP stdio group status unavailable (EPERM)');
  expect(killed).toBe(true); expect(denied).toBeGreaterThan(1);
}, 12000);

it.skipIf(process.platform === 'win32')('does not hide permission failure from a termination signal', async () => {
  connection = await McpConnection.connect(endpoint());
  const ownedGroup = -pid('parent'), realKill = process.kill.bind(process);
  const killSpy = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target === ownedGroup && signal === 'SIGTERM') {
      throw Object.assign(new Error('synthetic denied signal'), { code: 'EPERM' });
    }
    return realKill(target, signal);
  });
  await expect(connection.close()).rejects.toThrow('MCP stdio termination failed (EPERM)');
  expect(alive(pid('helper'))).toBe(true);
  expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[ownedGroup, 'SIGTERM']]);
}, 12000);

it.skipIf(process.platform === 'win32').each([
  ['EIO', 'EIO'], ['unexpected private detail', 'UNKNOWN'],
])('reports an unavailable group probe with sanitized errno %s', async (code, expectedCode) => {
  connection = await McpConnection.connect(endpoint());
  const ownedGroup = -pid('parent'), realKill = process.kill.bind(process);
  const killSpy = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target === ownedGroup && signal === 0) {
      throw Object.assign(new Error('private details must not leak'), { code });
    }
    return realKill(target, signal);
  });
  await expect(connection.close()).rejects.toMatchObject({ message: `MCP stdio group status unavailable (${expectedCode})` });
  expect(alive(pid('helper'))).toBe(true);
  expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
}, 12000);

it.skipIf(process.platform === 'win32')('cleans the process group when initialization is cancelled', async () => {
  const controller = new AbortController();
  const pending = McpConnection.connect(endpoint('hold'), { signal: controller.signal, timeoutMs: 10000 });
  const checked = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await expect.poll(() => fs.existsSync(path.join(dir, 'helper'))).toBe(true);
  controller.abort(); await checked;
  expect(alive(pid('parent'))).toBe(false); expect(alive(pid('helper'))).toBe(false);
}, 12000);

it.skipIf(process.platform === 'win32')('drains tested-but-unsaved subprocesses through the desktop connection manager', async () => {
  const file = path.join(dir, 'config.json'), original = JSON.stringify({ workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki') });
  fs.writeFileSync(file, original);
  const manager = new McpConnections(file, dir);
  try {
    await manager.test({ kind: 'mcp.test', operationId: randomUUID(), trusted: true,
      expectedRevision: (await manager.list()).revision, draft: { name: 'Process tree', ...endpoint() } });
    expect(alive(pid('helper'))).toBe(true);
    await manager.close();
    expect(alive(pid('parent'))).toBe(false); expect(alive(pid('helper'))).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  } finally { await manager.close(); }
}, 12000);
