import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { McpConnection } from '../src/mcp/client.js';
import { compileMcpSchema } from '../src/mcp/schema.js';
import { fixtureServer } from './fixtures/mcp-server.js';

const cleanups: Array<() => Promise<unknown>> = [];
let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-mcp-'))); });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true });
});
const allow = async () => true;
const args = { option: 'a', count: 2 };

async function remote(transport: 'http' | 'sse' = 'http') {
  const fixture = fixtureServer();
  const requests: Array<{ method?: string; auth?: string }> = [];
  let stream: StreamableHTTPServerTransport | SSEServerTransport;
  const listener = http.createServer((req, res) => {
    requests.push({ method: req.method, auth: req.headers['x-api-key'] as string });
    if (transport === 'sse' && req.method === 'GET') {
      stream = new SSEServerTransport('/messages', res);
      void fixture.server.connect(stream);
    } else if (stream instanceof SSEServerTransport) void stream.handlePostMessage(req, res);
    else if (stream) void stream.handleRequest(req, res);
    else res.writeHead(500).end();
  });
  if (transport === 'http') {
    stream = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
    await fixture.server.connect(stream);
  }
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address() as { port: number };
  cleanups.push(async () => {
    await fixture.server.close();
    listener.closeAllConnections(); await new Promise<void>(resolve => listener.close(() => resolve()));
  });
  return { ...fixture, requests, endpoint: { transport, url: `http://127.0.0.1:${address.port}/mcp` } };
}
async function connect(endpoint: Parameters<typeof McpConnection.connect>[0], options = {}) {
  const client = await McpConnection.connect(endpoint, options);
  cleanups.push(() => client.close()); return client;
}

describe.each(['http', 'sse'] as const)('%s real MCP server', transport => {
  it('discovers all pages and invokes only after host authorization with exact schema', async () => {
    const host = await remote(transport);
    const client = await connect(host.endpoint, { auth: { header: 'X-API-Key', value: 'fixture-key' } });
    expect(client.tools.map(tool => tool.name)).toEqual(['first', 'bad', 'fail', 'wait', 'stats', 'change', 'env', 'second']);
    expect(host.state.pages).toBe(2);
    await expect(client.callTool('first', args)).rejects.toMatchObject({ code: 'permission_denied', outcome: 'not_sent' });
    expect(host.state.calls).toEqual([]);
    const approval = vi.fn(allow);
    const result = await client.callTool('first', args, { authorize: approval });
    expect(result.structuredContent).toEqual({ count: 1 });
    expect(approval).toHaveBeenCalledOnce();
    expect(host.state.args).toEqual([args]);
    expect(host.requests.every(request => request.auth === 'fixture-key')).toBe(true);
    // Consumer edits cannot mutate the connected catalog or its validator.
    client.tools[0].inputSchema.properties = {};
    await expect(client.callTool('first', { option: 'invalid', count: 2 }, { authorize: allow }))
      .rejects.toMatchObject({ code: 'invalid_arguments', outcome: 'not_sent' });
    expect(host.state.calls).toEqual(['first']);
    expect(await client.callTool('second', { value: 9 }, { authorize: allow })).toMatchObject({ content: [{ text: '{"value":9}' }] });
  });

  it('validates outputs from earlier pages and preserves tool-level error results', async () => {
    const host = await remote(transport); const client = await connect(host.endpoint);
    host.state.mode = 'bad-output';
    await expect(client.callTool('first', args, { authorize: allow }))
      .rejects.toMatchObject({ code: 'invalid_result', outcome: 'unknown' });
    expect(host.state.calls).toEqual(['first']);
    expect(await client.callTool('fail', {}, { authorize: allow })).toMatchObject({ isError: true });
  });

  it('revokes the catalog on server changes and does not dispatch a pending stale approval', async () => {
    const host = await remote(transport); const client = await connect(host.endpoint);
    let approve!: (value: boolean) => void;
    const pending = client.callTool('first', args, { authorize: () => new Promise(resolve => { approve = resolve; }) });
    const checked = expect(pending).rejects.toMatchObject({ code: 'catalog_changed', outcome: 'not_sent' });
    await host.server.sendToolListChanged();
    await expect.poll(() => client.tools.length).toBe(0);
    approve(true); await checked;
    expect(host.state.calls).toEqual([]);
    await client.refreshTools();
    expect(client.connected).toBe(true);
    await client.callTool('first', args, { authorize: allow });
  });

  it('disconnects during approval without sending, and rejects new requests', async () => {
    const host = await remote(transport); const client = await connect(host.endpoint);
    let approve!: (value: boolean) => void;
    const pending = client.callTool('first', args, { authorize: () => new Promise(resolve => { approve = resolve; }) });
    const checked = expect(pending).rejects.toMatchObject({ code: 'closed', outcome: 'not_sent' });
    await client.close(); approve(true); await checked;
    await expect(client.callTool('first', args, { authorize: allow })).rejects.toMatchObject({ code: 'closed' });
    expect(host.state.calls).toEqual([]);
  });

  it('marks timed-out dispatched calls uncertain, closes and never retries', async () => {
    const host = await remote(transport); const client = await connect(host.endpoint);
    await expect(client.callTool('wait', {}, { authorize: allow, timeoutMs: 100 }))
      .rejects.toMatchObject({ code: 'timeout', outcome: 'unknown' });
    expect(host.state.calls).toEqual(['wait']); expect(client.connected).toBe(false);
  });
});

it.each(['duplicate', 'cycle', 'bad-schema', 'schema-ref'])('rejects %s discovery instead of exposing a partial catalog', async mode => {
  const host = await remote(); host.state.mode = mode;
  await expect(connect(host.endpoint)).rejects.toMatchObject({ code: mode.includes('schema') ? 'invalid_schema' : 'discovery_failed' });
  expect(host.state.calls).toEqual([]);
});

it('cancellation while approval waits does not later send when approval resolves', async () => {
  const host = await remote(); const client = await connect(host.endpoint);
  const abort = new AbortController(); let approve!: (value: boolean) => void;
  const pending = client.callTool('first', args, { signal: abort.signal, authorize: () => new Promise(resolve => { approve = resolve; }) });
  const checked = expect(pending).rejects.toMatchObject({ code: 'cancelled', outcome: 'not_sent' });
  abort.abort(); await checked; approve(true);
  await client.callTool('first', args, { authorize: allow });
  expect(host.state.calls).toEqual(['first']);
});

it('cancels an active remote call without counting an unknown result as success', async () => {
  const host = await remote(); const client = await connect(host.endpoint);
  const abort = new AbortController();
  const pending = client.callTool('wait', {}, { signal: abort.signal, authorize: allow });
  const checked = expect(pending).rejects.toMatchObject({ code: 'cancelled', outcome: 'unknown' });
  await expect.poll(() => host.state.waitStarted).toBe(true);
  abort.abort(); await checked;
  expect(client.connected).toBe(false); expect(host.state.calls).toEqual(['wait']);
});

it('a failed refresh clears the old catalog instead of retaining previous permission', async () => {
  const host = await remote(); const client = await connect(host.endpoint);
  host.state.mode = 'bad-schema';
  await expect(client.refreshTools()).rejects.toMatchObject({ code: 'invalid_schema' });
  expect(client.tools).toEqual([]);
  await expect(client.callTool('first', args, { authorize: allow })).rejects.toMatchObject({ code: 'catalog_changed' });
  expect(host.state.calls).toEqual([]);
});

it('an approval timeout never becomes a delayed tool dispatch', async () => {
  const host = await remote(); const client = await connect(host.endpoint);
  let approve!: (value: boolean) => void;
  const pending = client.callTool('first', args, { timeoutMs: 30, authorize: () => new Promise(resolve => { approve = resolve; }) });
  await expect(pending).rejects.toMatchObject({ code: 'timeout', outcome: 'not_sent' });
  approve(true);
  await client.callTool('first', args, { authorize: allow });
  expect(host.state.calls).toEqual(['first']);
});

it('does not follow redirects carrying a custom credential header or leak response bodies', async () => {
  let leaked = 0;
  const target = http.createServer((_req, res) => { leaked++; res.end('secret-key'); });
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
  const targetPort = (target.address() as { port: number }).port;
  const source = http.createServer((_req, res) => res.writeHead(307, { Location: `http://127.0.0.1:${targetPort}/leak` }).end('secret-key'));
  await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { source.closeAllConnections(); target.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => source.close(() => resolve())), new Promise<void>(resolve => target.close(() => resolve()))]); });
  const url = `http://127.0.0.1:${(source.address() as { port: number }).port}/mcp`;
  const error = await McpConnection.connect({ transport: 'http', url }, { auth: { header: 'X-API-Key', value: 'secret-key' } }).catch(error => error);
  expect(error).toBeInstanceOf(Error); expect(String(error)).not.toContain('secret-key'); expect(leaked).toBe(0);
});

function stdio(pidFile: string, mode = '') {
  return { transport: 'stdio' as const, command: process.execPath, cwd: dir,
    args: ['--import', fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)),
      fileURLToPath(new URL('./fixtures/mcp-server.ts', import.meta.url)), 'stdio-fixture', pidFile, mode],
    env: { MCP_FIXTURE_EXPLICIT: 'provided', HOME: dir, PITH_WIKI_HOME: dir } };
}
function exited(pid: number): boolean { try { process.kill(pid, 0); return false; } catch { return true; } }

it('starts a real stdio subprocess with explicit env and waits for it to exit on close', async () => {
  vi.stubEnv('MCP_FIXTURE_PARENT_SECRET', 'do-not-inherit');
  const pidFile = path.join(dir, 'child.pid');
  const client = await connect(stdio(pidFile));
  const result = await client.callTool('env', {}, { authorize: allow });
  const info = JSON.parse((result.content[0] as { text: string }).text);
  expect(info).toEqual({ pid: Number(fs.readFileSync(pidFile, 'utf8')), cwd: dir, explicit: 'provided' });
  await client.close(); expect(exited(info.pid)).toBe(true);
  expect(client.tools).toEqual([]);
});

it('terminates a subprocess whose initialize never responds', async () => {
  const pidFile = path.join(dir, 'hang.pid');
  const pending = McpConnection.connect(stdio(pidFile, 'hang'), { timeoutMs: 5000 });
  await expect(pending).rejects.toMatchObject({ code: 'timeout' });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  expect(exited(pid)).toBe(true);
}, 12_000);

it('does not start a process for an already-cancelled connection', async () => {
  const pidFile = path.join(dir, 'not-started.pid');
  const abort = new AbortController(); abort.abort();
  await expect(McpConnection.connect(stdio(pidFile), { signal: abort.signal })).rejects.toMatchObject({ code: 'cancelled' });
  expect(fs.existsSync(pidFile)).toBe(false);
});

it('surfaces a crashed stdio server and does not replay a pending call', async () => {
  const pidFile = path.join(dir, 'crash.pid');
  const client = await connect(stdio(pidFile));
  const pending = client.callTool('wait', {}, { authorize: allow });
  const checked = expect(pending).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });
  // Ordered stdio requests: stats is handled after wait has entered its handler.
  const stats = await client.callTool('stats', {}, { authorize: allow });
  expect(JSON.parse((stats.content[0] as { text: string }).text).waitStarted).toBe(true);
  process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
  await checked; expect(client.connected).toBe(false);
});

it('validates schema dialects and 2020-12 semantics without coercion or shared IDs', () => {
  const validate = compileMcpSchema({ type: 'object', properties: { tuple: { type: 'array', prefixItems: [{ type: 'integer' }], items: false } },
    required: ['tuple'], unevaluatedProperties: false });
  expect(validate({ tuple: [1] })).toBe(true);
  expect(validate({ tuple: ['1'] })).toBe(false);
  expect(validate({ tuple: [1, 2] })).toBe(false);
  expect(validate({ tuple: [1], extra: true })).toBe(false);
  expect(() => compileMcpSchema({ $schema: 'https://invalid/schema', type: 'object' })).toThrow();
  expect(() => compileMcpSchema({ type: 'object', madeUpAssertion: true })).toThrow();
  expect(() => compileMcpSchema({ type: 'object', $async: true })).toThrow();
  const draft7 = compileMcpSchema({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object',
    properties: { value: { type: 'string', format: 'email' } }, required: ['value'] });
  expect(draft7({ value: 'a@b.test' })).toBe(true); expect(draft7({ value: 'invalid' })).toBe(false);
});
