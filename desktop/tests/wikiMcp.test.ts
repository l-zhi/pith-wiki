import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LibraryService } from '@core/wiki/library.js';
import { ContextAssembler } from '@core/wiki/assembler.js';
import { QueueStore } from '@core/wiki/queue/store.js';
import type { ToolContext } from '@core/tools/index.js';
import { startWikiMcp, type WikiMcp } from '../src/engine/wikiMcp.js';

let home: string, ctx: ToolContext, service: WikiMcp, url: URL;
const clients: Client[] = [];
beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-http-'));
  const wikiRoot = path.join(home, 'wiki');
  fs.mkdirSync(path.join(wikiRoot, 'work'), { recursive: true });
  fs.writeFileSync(path.join(wikiRoot, 'work', 'note.md'), '---\r\nid: note\r\ntitle: 夜读计划\r\ncustom: keep\r\n---\r\n夜读计划内容\r\n');
  const library = new LibraryService(wikiRoot, { persist: false });
  const queue = new QueueStore(path.join(home, 'queue.json'));
  const file = path.join(home, 'original.txt');
  fs.writeFileSync(file, '访谈原文');
  queue.mutate(s => { s.jobs.original = { id: 'original', file, collection: 'work', sourceTitle: '访谈',
    status: 'completed', processing: 'source', attempts: 1, force: false, enqueuedAt: '2026-12-01T00:00:00Z' }; });
  ctx = { library, assembler: new ContextAssembler(library), hydrator: { hydrate: vi.fn() },
    config: { workspaceRoot: home, wikiRoot, queueStatePath: queue.path, digestCollection: 'reports',
      maxToolPayloadBytes: 10000, additionalReadPaths: [], readOnly: true } } as unknown as ToolContext;
  service = await startWikiMcp(ctx, 0);
  if (service.status.state !== 'running') throw new Error(service.status.state);
  url = new URL(service.status.url);
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await service?.close();
  fs.rmSync(home, { recursive: true, force: true });
});
async function connect() {
  const client = new Client({ name: 'pith-test', version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}
it('serves concurrent clients with six read-only tools and preserves sources and Wikis', async () => {
  const snapshot = () => ['wiki/work/note.md', 'original.txt', 'queue.json'].map(file => fs.readFileSync(path.join(home, file)));
  const before = snapshot();
  const [first, second] = await Promise.all([connect(), connect()]);
  const { tools } = await first.listTools();
  expect(tools.map(tool => tool.name).sort()).toEqual(['wiki_collections', 'wiki_get', 'wiki_grep', 'wiki_list', 'wiki_query', 'wiki_read_source']);
  expect(tools.every(tool => tool.annotations?.readOnlyHint)).toBe(true);
  async function call(name: string, args = {}) {
    const result = await second.callTool({ name, arguments: args });
    expect(result.isError).toBeFalsy();
    return JSON.parse((result.content as { text: string }[])[0].text);
  }
  expect(await call('wiki_collections')).toEqual({ ok: true, collections: [{ id: 'work', count: 2 }] });
  expect(await call('wiki_list', { collection: 'work' })).toMatchObject({ total_matched: 2 });
  expect(await call('wiki_query', { query: '夜读计划' })).toMatchObject({ referenced_entries: ['note'] });
  expect((await call('wiki_get', { id: 'note' })).entry.content).toContain('夜读计划内容');
  expect(await call('wiki_grep', { patterns: ['访谈原文'] })).toMatchObject({ items: [{ source_job_id: 'original' }] });
  expect(await call('wiki_read_source', { source_job_id: 'original' })).toMatchObject({ content: '访谈原文' });
  for (const [name, args] of [['wiki_grep', { patterns: ['a'], regex: true }], ['wiki_read_source', { id: '../config.json' }],
    ['wiki_get', { id: 'note', wiki_path: '../config.json' }], ['write_file', {}], ['lark_read', {}]] as const) {
    expect((await first.callTool({ name, arguments: args })).isError).toBe(true);
  }
  expect(snapshot()).toEqual(before);
  expect(ctx.hydrator.hydrate).not.toHaveBeenCalled();
});
it('rejects foreign sites, host aliases, other routes, unsupported methods and oversized bodies', async () => {
  const post = (headers: Record<string, string>, body = '{}') => fetch(url, { method: 'POST', headers, body });
  expect(url.hostname).toBe('127.0.0.1');
  for (const origin of ['null', 'https://example.org', 'http://127.0.0.1:80']) expect((await post({ origin })).status).toBe(403);
  expect(await new Promise<number | undefined>((resolve, reject) => {
    request(url, { headers: { host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  })).toBe(403);
  expect((await fetch(new URL('/other', url))).status).toBe(404);
  expect((await fetch(url)).status).toBe(405);
  expect((await post({})).status).toBe(415);
  for (const body of ['[]', 'bad', 'null']) expect((await post({ 'Content-Type': 'application/json' }, body)).status).toBe(400);
  expect((await post({ 'Content-Type': 'application/json' }, 'x'.repeat(65537))).status).toBe(413);
});
it('reports a collision without advertising another profile and releases the port on stop', async () => {
  const occupied = await startWikiMcp(ctx, Number(url.port));
  expect(occupied.status).toEqual({ state: 'occupied' });
  await occupied.close();
  await connect();
  await service.close();
  await expect(fetch(url)).rejects.toThrow();
  service = await startWikiMcp(ctx, Number(url.port));
  expect(service.status).toEqual({ state: 'running', url: url.href });
  await connect();
});
