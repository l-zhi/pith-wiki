import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { McpConnection } from '../src/mcp/client.js';
import { McpConnections } from '../desktop/src/engine/mcpConnections.js';

let dir: string, outside: ChildProcess | undefined;
let connection: McpConnection | undefined;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-mcp-tree-')); });
afterEach(async () => {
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
