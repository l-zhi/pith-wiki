import http from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { McpConnection } from '../src/mcp/client.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const oversized = 'x'.repeat(9 * 1024 * 1024);

async function server(mode: 'json' | 'sse' | 'multiline' | 'legacy' | 'comments' | 'call-json' | 'call-sse', ending = '\n', stats = { calls: 0 }) {
  const listener = http.createServer(async (req, res) => {
    if (mode === 'legacy') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${oversized}`); return;
    }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    if (message.method === 'tools/call') {
      stats.calls++;
      const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: oversized }] } });
      res.writeHead(200, { 'content-type': mode === 'call-json' ? 'application/json' : 'text/event-stream' });
      res.end(mode === 'call-json' ? body : `data: ${body}\n\n`); return;
    }
    const result = message.method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: mode === 'json' ? oversized : 'fixture', version: '1' } }
      : { tools: mode.startsWith('call-') ? [{ name: 'large', inputSchema: { type: 'object' } }] : [] };
    const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
    if (message.method !== 'initialize' || mode === 'json' || mode.startsWith('call-')) {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // Multiple legal frames may exceed the per-response bound in aggregate.
    if (mode === 'comments') {
      res.write((`:${'h'.repeat(8192)}${ending}${ending}`).repeat(1100));
      // A following comment disambiguates a final bare CR from a split CRLF
      // for the SDK parser without relying on its end-of-stream flush behavior.
      res.end(`data: ${body}${ending}${ending}:done\n\n`);
    } else res.end(mode === 'multiline' ? (`data: ${'x'.repeat(1024)}\r\n`).repeat(9000) : `data: ${oversized}`);
    // No blank-line delimiter: must stop before the event parser finishes.
  });
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { listener.closeAllConnections(); await new Promise<void>(resolve => listener.close(() => resolve())); });
  return { transport: mode === 'legacy' ? 'sse' as const : 'http' as const, url: `http://127.0.0.1:${(listener.address() as { port: number }).port}/mcp` };
}

it.each(['json', 'sse', 'multiline', 'legacy'] as const)('bounds %s bytes before the SDK parses an oversized initialization', async mode => {
  const endpoint = await server(mode);
  let connection: McpConnection | undefined;
  try {
    await expect(McpConnection.connect(endpoint, { timeoutMs: 2000 }).then(value => { connection = value; return value; }))
      .rejects.toMatchObject({ code: 'limit_exceeded' });
  } finally { await connection?.close(); }
});

it.each(['\n', '\r\n', '\r'])('counts SSE frames independently with %j line endings', async ending => {
  const connection = await McpConnection.connect(await server('comments', ending), { timeoutMs: 3000 });
  cleanup.push(() => connection.close());
  expect(connection.connected).toBe(true); expect(connection.tools).toEqual([]);
});

it.each(['call-json', 'call-sse'] as const)('closes %s after an oversized tool response without replaying its effect', async mode => {
  const stats = { calls: 0 };
  const connection = await McpConnection.connect(await server(mode, '\n', stats));
  cleanup.push(() => connection.close());
  await expect(connection.callTool('large', {}, { authorize: async () => true }))
    .rejects.toMatchObject({ code: 'limit_exceeded', outcome: 'unknown' });
  expect(connection.connected).toBe(false); expect(connection.tools).toEqual([]);
  await expect(connection.callTool('large', {}, { authorize: async () => true })).rejects.toMatchObject({ code: 'closed', outcome: 'not_sent' });
  expect(stats.calls).toBe(1);
});
