import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { McpConnection } from '../src/mcp/client.js';

let dir: string;
const connections: McpConnection[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-mcp-stdio-limit-')); });
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  if (fs.existsSync(path.join(dir, 'pid'))) {
    const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
    try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
const endpoint = (mode: string) => ({ transport: 'stdio' as const, command: process.execPath, cwd: dir,
  args: [fileURLToPath(new URL('./fixtures/mcp-large-stdio.mjs', import.meta.url)), mode, path.join(dir, 'pid'), path.join(dir, 'calls')],
  env: { HOME: dir } });
function exited() {
  const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
  try { process.kill(pid, 0); return false; } catch { return true; }
}

it.each(['initialize', 'unterminated', 'stubborn'])('rejects %s output before parsing and reaps the real child', async mode => {
  await expect(McpConnection.connect(endpoint(mode), { timeoutMs: 2000 }).then(connection => {
    connections.push(connection); return connection;
  })).rejects.toMatchObject({ code: 'limit_exceeded' });
  expect(exited()).toBe(true);
}, 12000);

it('accepts many bounded messages whose combined bytes exceed the per-message limit', async () => {
  const connection = await McpConnection.connect(endpoint('many'), { timeoutMs: 5000 }); connections.push(connection);
  expect(connection.connected).toBe(true); expect(connection.tools[0].name).toBe('large');
  await connection.close(); expect(exited()).toBe(true);
});

it('does not replay a call after a large stdio result and waits for process cleanup', async () => {
  const connection = await McpConnection.connect(endpoint('call')); connections.push(connection);
  await expect(connection.callTool('large', {}, { authorize: async () => true }))
    .rejects.toMatchObject({ code: 'limit_exceeded', outcome: 'unknown' });
  expect(connection.connected).toBe(false);
  await connection.close(); expect(exited()).toBe(true);
  await expect(connection.callTool('large', {}, { authorize: async () => true })).rejects.toMatchObject({ code: 'closed' });
  expect(fs.readFileSync(path.join(dir, 'calls'), 'utf8')).toBe('called\n');
});

it('keeps split UTF-8 and CRLF messages intact', async () => {
  const connection = await McpConnection.connect(endpoint('fragmented')); connections.push(connection);
  expect(connection.tools[0]).toMatchObject({ name: 'large', description: '中文🌱' });
  await connection.close(); expect(exited()).toBe(true);
});

it('closes malformed output without exposing the server line', async () => {
  const error = await McpConnection.connect(endpoint('malformed')).catch(reason => reason);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain('private-server-detail'); expect(exited()).toBe(true);
});
