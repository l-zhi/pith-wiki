import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpConnections } from '../src/engine/mcpConnections.js';
import { fixtureServer } from '../../tests/fixtures/mcp-server.js';
import { applyConfigSecrets } from '../../src/config.js';
import type { EngineRequest } from '../src/shared/protocol.js';
import { PiCoreAgent } from '../src/engine/piCoreAgent.js';
import { toToolSpecs } from '../src/engine/piCoreWiring.js';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText } from '@earendil-works/pi-ai';

let dir: string, file: string, manager: McpConnections;
const cleanup: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-mcp-settings-'))); file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki'),
    secrets: { MCP_TEST_UNRELATED: 'keep-existing-secret' }, custom: { retain: true } }));
  vi.stubEnv('PITH_WIKI_HOME', dir); vi.stubEnv('PITH_WIKI_CONFIG_PATH', file);
  manager = new McpConnections(file, dir);
});
afterEach(async () => {
  await manager.close();
  for (const fn of cleanup.splice(0).reverse()) await fn();
  applyConfigSecrets({}); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true });
});

async function host() {
  const servers: ReturnType<typeof fixtureServer>[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const requests: { method?: string; key?: string }[] = [];
  let mode = 'normal', hang = false, version = 1, description = '';
  const listener = http.createServer((req, res) => {
    void (async () => {
      requests.push({ method: req.method, key: req.headers['x-api-key'] as string });
      if (hang) return;
      const id = req.headers['mcp-session-id'] as string;
      let transport = sessions.get(id);
      if (!transport && req.method === 'POST') {
        const fixture = fixtureServer(); servers.push(fixture);
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID,
          onsessioninitialized: sessionId => { sessions.set(sessionId, transport!); }, enableJsonResponse: true });
        await fixture.server.connect(transport);
      }
      for (const fixture of servers) Object.assign(fixture.state, { mode, version, description });
      if (!transport) { res.writeHead(404).end(); return; }
      await transport.handleRequest(req, res);
    })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { await Promise.all(servers.map(fixture => fixture.server.close()));
    listener.closeAllConnections(); await new Promise<void>(resolve => listener.close(() => resolve())); });
  return { url: `http://127.0.0.1:${(listener.address() as { port: number }).port}/mcp`, requests, servers,
    setMode: (value: string) => { mode = value; }, setHang: () => { hang = true; },
    setVersion: (value: number) => { version = value; }, setDescription: (value: string) => { description = value; } };
}
async function request(url: string, extra: Partial<Extract<EngineRequest, { kind: 'mcp.test' }>> = {}) {
  return { kind: 'mcp.test' as const, operationId: randomUUID(), expectedRevision: (await manager.list()).revision,
    trusted: false, draft: { name: 'My service', transport: 'http' as const, url,
      auth: { header: 'X-API-Key', value: 'fixture-secret' } }, ...extra };
}

it('exposes selected tools with stable distinct names and exact schemas; approval is per call', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  await manager.save(tested.token, ['0']);
  const req2 = await request(server.url); req2.draft!.name = 'Second service';
  const test2 = await manager.test(req2); await manager.save(test2.token, ['0']);
  const approve = vi.fn(async () => true);
  const tools = await manager.agentTools(approve);
  expect(tools).toHaveLength(2);
  expect(new Set(tools.map(tool => tool.name)).size).toBe(2);
  expect(tools.every(tool => /^[a-zA-Z0-9_]{1,64}$/.test(tool.name))).toBe(true);
  expect(tools[0].jsonSchema).toMatchObject({ $defs: { option: { enum: ['a', 'b'] } }, additionalProperties: false });
  for (let i = 0; i < 2; i++) expect(await tools[0].handler({ option: 'a', count: 2 }, {} as never)).toMatchObject({ ok: true });
  expect(approve).toHaveBeenCalledTimes(2);
  expect(approve.mock.calls[0]).toEqual(['My service / first', expect.stringContaining('"count": 2'), expect.any(AbortSignal)]);
  expect(server.servers[0].state.args).toEqual([{ option: 'a', count: 2 }, { option: 'a', count: 2 }]);
  expect(server.servers[1].state.calls).toEqual([]);
});

it('rejects invalid parameters before approval and denies a readOnlyHint without user consent', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  await manager.save(tested.token, ['0']);
  const approve = vi.fn(async () => false); const [tool] = await manager.agentTools(approve);
  for (const args of [null, { option: 'a', count: '2' }, { option: 'a', count: 1, extra: true }]) {
    expect(await tool.handler(args, {} as never)).toMatchObject({ ok: false, outcome: 'not_sent', error: 'MCP invalid_arguments' });
  }
  expect(approve).not.toHaveBeenCalled();
  expect(await tool.handler({ option: 'a', count: 1 }, {} as never)).toMatchObject({ ok: false, error: 'MCP permission_denied' });
  expect(server.servers[0].state.calls).toEqual([]);
});

it.each(['delete-tool', 'destructive-tool'])('does not offer or accept selection of %s, even with a readOnlyHint', async mode => {
  const server = await host(); server.setMode(mode);
  const tested = await manager.test(await request(server.url));
  expect(tested.tools.some(tool => tool.key === '0')).toBe(false);
  await expect(manager.save(tested.token, ['0'])).rejects.toThrow('configuration');
  await manager.save(tested.token, ['1']);
  expect(await manager.agentTools(async () => true)).toHaveLength(1);
  expect(server.servers[0].state.calls).toEqual([]);
});

it.each(['disconnect', 'replacement', 'config', 'catalog', 'cancel'] as const)('does not dispatch after %s while approval waits', async change => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  const list = await manager.save(tested.token, ['0']); const id = list.services[0].id;
  let finish!: (allowed: boolean) => void; let signal: AbortSignal | undefined;
  const [tool] = await manager.agentTools(async (_label, _preview, currentSignal) => {
    signal = currentSignal; return new Promise(resolve => { finish = resolve; });
  });
  const controller = new AbortController();
  const call = tool.handler({ option: 'a', count: 1 }, { signal: controller.signal } as never);
  await expect.poll(() => !!finish).toBe(true);
  if (change === 'disconnect') await manager.disconnect(id, list.revision);
  if (change === 'replacement') {
    const again = await manager.test(await request(server.url, { id })); await manager.save(again.token, ['0']);
  }
  if (change === 'config') {
    const config = JSON.parse(fs.readFileSync(file, 'utf8')); config.mcpConnections[0].tools = [];
    fs.writeFileSync(file, JSON.stringify(config));
  }
  if (change === 'catalog') {
    await server.servers[0].server.sendToolListChanged();
    await expect.poll(async () => (await manager.list()).services[0].status).toBe('disconnected');
  }
  if (change === 'cancel') controller.abort();
  finish(true);
  expect(await call).toMatchObject({ ok: false, outcome: 'not_sent' });
  expect(server.servers.flatMap(fixture => fixture.state.calls)).toEqual([]);
  if (['disconnect', 'replacement', 'cancel'].includes(change)) expect(signal!.aborted).toBe(true);
});

it('marks cancellation after dispatch as unknown and never reconnects or replays it', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  await manager.save(tested.token, ['3']); // wait
  const [tool] = await manager.agentTools(async () => true); const controller = new AbortController();
  const call = tool.handler({}, { signal: controller.signal } as never);
  await expect.poll(() => server.servers[0].state.waitStarted).toBe(true); controller.abort();
  expect(await call).toMatchObject({ ok: false, outcome: 'unknown' });
  expect(await tool.handler({}, {} as never)).toMatchObject({ ok: false, outcome: 'not_sent' });
  expect(server.servers[0].state.calls).toEqual(['wait']);
  expect(await manager.agentTools(async () => true)).toEqual([]);
});

it('invalid config invalidates live sockets; echoed credentials never enter descriptions or results', async () => {
  const server = await host(); server.setDescription('Use fixture-secret');
  const tested = await manager.test(await request(server.url)); const list = await manager.save(tested.token, ['1']); // echo tool
  const [tool] = await manager.agentTools(async () => true);
  const result = await tool.handler({ echo: 'fixture-secret' }, {} as never);
  expect(JSON.stringify(result)).not.toContain('fixture-secret');
  fs.writeFileSync(file, '{bad');
  await expect(manager.agentTools(async () => true)).rejects.toThrow();
  expect(await tool.handler({}, {} as never)).toMatchObject({ ok: false, outcome: 'not_sent' });
  expect(server.servers[0].state.calls).toEqual(['bad']);
  expect(list.services[0].status).toBe('connected');
});

it('pi runs selected MCP tools through its real loop without schema reduction or parameter coercion', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  const list = await manager.save(tested.token, ['0']); const approve = vi.fn(async () => true);
  const load = () => manager.agentTools(approve); const [tool] = await load();
  const rounds: { ok: boolean }[] = []; const schemas: unknown[] = [];
  const scripted = [{ option: 'a', count: '2' }, { option: 'a', count: 2 }];
  // Only MCP is invoked: no built-in handler touches this minimal test context.
  const ctx = {} as never;
  const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
  faux.setResponses([...scripted.map((args, index) => (context: any) => {
    schemas.push(context.tools.filter((item: any) => item.name === tool.name).map((item: any) => item.parameters));
    return fauxAssistantMessage([fauxToolCall(tool.name, args, { id: `c${index}` })], { stopReason: 'toolUse' });
  }), (context: any) => {
    schemas.push(context.tools.filter((item: any) => item.name === tool.name).map((item: any) => item.parameters));
    return fauxAssistantMessage([fauxText('done')]);
  }, (context: any) => {
    schemas.push(context.tools.filter((item: any) => item.name === tool.name).map((item: any) => item.parameters));
    return fauxAssistantMessage([fauxText('disconnected')]);
  }]);
  const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test', tools: [],
    getTools: async () => toToolSpecs(await load(), ctx) });
  expect(await agent.send('run', { events: { onToolRound: e => rounds.push(e) } })).toBe('done');
  expect(rounds.map(item => item.ok)).toEqual([false, true]);
  expect(approve).toHaveBeenCalledTimes(1);
  expect(server.servers[0].state.args).toEqual([{ option: 'a', count: 2 }]);
  expect(schemas.every(items => JSON.stringify(items) === JSON.stringify([tool.jsonSchema]))).toBe(true);
  await manager.disconnect(list.services[0].id, list.revision);
  await agent.send('next turn'); expect(schemas.at(-1)).toEqual([]);
  expect(agent.exportHistory().length).toBeGreaterThan(4);
});

it('tests real tools, saves only the tested draft, and keeps credentials out of DTOs', async () => {
  const server = await host(); const original = fs.readFileSync(file);
  const req = await request(server.url); const tested = await manager.test(req);
  expect(tested.tools).toHaveLength(8); expect(fs.readFileSync(file)).toEqual(original);
  // Caller edits after a test cannot change what will be saved or launched.
  req.draft!.name = 'changed'; req.draft!.url = 'https://unexpected.invalid';
  const saved = await manager.save(tested.token, ['0', '7']);
  expect(saved.services[0]).toMatchObject({ name: 'My service', status: 'connected', toolCount: 2 });
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(config.custom).toEqual({ retain: true }); expect(config.secrets.MCP_TEST_UNRELATED).toBe('keep-existing-secret');
  expect(Object.values(config.secrets)).toContain('fixture-secret');
  expect(JSON.stringify(config.mcpConnections)).not.toContain('fixture-secret');
  expect(JSON.stringify([tested, saved])).not.toContain('fixture-secret');
  expect(server.requests.every(item => item.key === 'fixture-secret')).toBe(true);
  expect(server.servers.flatMap(fixture => fixture.state.calls)).toEqual([]);
  expect(fs.readdirSync(file + '.history')).toHaveLength(1);
});

it('disconnect/remove preserve local files and other config; restart needs explicit connection', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  let list = await manager.save(tested.token, ['0']); const id = list.services[0].id;
  const wiki = path.join(dir, 'old.md'); fs.writeFileSync(wiki, 'old wiki with manual edits');
  const original = fs.readFileSync(wiki);
  await manager.close(); const count = server.requests.length;
  manager = new McpConnections(file, dir); list = await manager.list();
  expect(list.services[0].status).toBe('disconnected'); expect(server.requests).toHaveLength(count);
  list = await manager.connect(id, list.revision); expect(list.services[0].status).toBe('connected');
  list = await manager.disconnect(id, list.revision); expect(list.services[0].status).toBe('disabled');
  list = await manager.connect(id, list.revision); expect(list.services[0].status).toBe('connected');
  list = await manager.disconnect(id, list.revision, true); expect(list.services).toEqual([]);
  expect(fs.readFileSync(wiki)).toEqual(original);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).secrets).toEqual({ MCP_TEST_UNRELATED: 'keep-existing-secret' });
});

it('rejects stale saves without replacing externally changed config', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  const changed = JSON.parse(fs.readFileSync(file, 'utf8')); changed.custom = { external: true };
  fs.writeFileSync(file, JSON.stringify(changed)); const bytes = fs.readFileSync(file);
  await expect(manager.save(tested.token, ['0'])).rejects.toThrow('MCP config_changed');
  expect(fs.readFileSync(file)).toEqual(bytes);
  await manager.cancelTest(tested.token);
});

it('requires a new review when previously selected tools change on reconnect', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  let list = await manager.save(tested.token, ['0']); const id = list.services[0].id;
  list = await manager.disconnect(id, list.revision); server.setVersion(2);
  await expect(manager.connect(id, list.revision)).rejects.toThrow('MCP retest_required');
  expect((await manager.list()).services[0].status).toBe('disabled');
});

it('redacts a server echo of the bare token as well as the whole authentication value', async () => {
  const server = await host(); server.setDescription('token is fixture-secret; auth is Bearer fixture-secret');
  const req = await request(server.url); req.draft!.auth!.value = 'Bearer fixture-secret';
  const tested = await manager.test(req);
  expect(tested.tools[0].description).toContain('••••');
  expect(JSON.stringify(tested)).not.toContain('fixture-secret');
});

it('does not permit capabilities absent from the tested catalog or reuse consumed tests', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  const bytes = fs.readFileSync(file);
  await expect(manager.save(tested.token, ['100'])).rejects.toThrow();
  await expect(manager.save(tested.token, ['0', '0'])).rejects.toThrow();
  expect(fs.readFileSync(file)).toEqual(bytes);
  await manager.save(tested.token, ['0']);
  await expect(manager.save(tested.token, ['0'])).rejects.toThrow('MCP test_expired');
});

it('invalidates a test when the server changes its catalog', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  await server.servers[0].server.sendToolListChanged();
  await new Promise(resolve => setTimeout(resolve, 30));
  await expect(manager.save(tested.token, ['0'])).rejects.toThrow('MCP test_expired');
  expect((await manager.list()).services).toEqual([]);
});

it('cancel before/while testing prevents late receipts and all writes', async () => {
  const server = await host(); server.setHang();
  const req = await request(server.url);
  const pending = manager.test(req); const checked = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await expect.poll(() => server.requests.length).toBeGreaterThan(0);
  await manager.cancelTest(req.operationId); await checked;
  await expect(manager.save(req.operationId, [])).rejects.toThrow('MCP test_expired');
  const before = await request(server.url); await manager.cancelTest(before.operationId);
  const count = server.requests.length;
  await expect(manager.test(before)).rejects.toMatchObject({ code: 'cancelled' });
  expect(server.requests).toHaveLength(count);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).mcpConnections).toBeUndefined();
});

it('shutdown aborts tests and drains cleanup instead of accepting late connected state', async () => {
  const server = await host(); server.setHang();
  const req = await request(server.url);
  const pending = manager.test(req); const checked = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await expect.poll(() => server.requests.length).toBeGreaterThan(0);
  await manager.close(); await checked;
  await expect(manager.list()).rejects.toMatchObject({ code: 'closed' });
});

it('disconnect cancels a saved-service reconnect and waits before reporting it stopped', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  let list = await manager.save(tested.token, ['0']); const id = list.services[0].id;
  list = await manager.disconnect(id, list.revision); server.setHang();
  const count = server.requests.length;
  const pending = manager.connect(id, list.revision);
  let settled = false;
  const checked = pending.catch(() => { settled = true; });
  await expect.poll(() => server.requests.length).toBeGreaterThan(count);
  list = await manager.disconnect(id, list.revision);
  expect(settled).toBe(true); await checked;
  expect(list.services[0].status).toBe('disabled');
});

it('rejects externally changed startup credentials until the replacement has been tested', async () => {
  const server = await host(); const tested = await manager.test(await request(server.url));
  let list = await manager.save(tested.token, ['0']); const id = list.services[0].id;
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const key = Object.keys(config.secrets).find(key => key.startsWith('PITH_MCP_'))!;
  config.secrets[key] = 'changed-key'; fs.writeFileSync(file, JSON.stringify(config));
  list = await manager.list(); expect(list.services[0].status).toBe('disconnected');
  const count = server.requests.length;
  await expect(manager.connect(id, list.revision)).rejects.toThrow('MCP retest_required');
  expect(server.requests).toHaveLength(count);
});

it('requires explicit trust for local startup and closes tested subprocesses on cancel', async () => {
  const pidFile = path.join(dir, 'pid');
  const json = JSON.stringify({ mcpServers: { local: { command: process.execPath,
    args: ['--import', fileURLToPath(new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url)),
      fileURLToPath(new URL('../../tests/fixtures/mcp-server.ts', import.meta.url)), 'stdio-fixture', pidFile], env: { HOME: dir, LOCAL_SECRET: 'private-env' } } } });
  const req = await request('unused', { json, draft: undefined });
  await expect(manager.test(req)).rejects.toMatchObject({ code: 'permission_denied' });
  expect(fs.existsSync(pidFile)).toBe(false);
  const tested = await manager.test({ ...req, operationId: randomUUID(), trusted: true });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  expect(JSON.stringify(tested)).not.toContain('private-env');
  await manager.cancelTest(tested.token);
  expect(() => process.kill(pid, 0)).toThrow();
});

it('does not silently discard malformed stored connection settings', async () => {
  const config = JSON.parse(fs.readFileSync(file, 'utf8')); config.mcpConnections = [{ unsupported: 'record' }];
  fs.writeFileSync(file, JSON.stringify(config)); const bytes = fs.readFileSync(file);
  await expect(manager.list()).rejects.toMatchObject({ code: 'configuration' });
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it('inspects a batch without launching, connecting or saving; reports per-service errors and missing values', async () => {
  const server = await host(), before = fs.readFileSync(file);
  const revision = (await manager.list()).revision;
  const checked = manager.inspect(JSON.stringify({ mcpServers: {
    remote: { url: server.url, headers: { 'X-API-Key': '${env:MCP_MISSING_FIXTURE}' } },
    local: { command: '/never-launch-this', cwd: dir },
    invalid: { command: 'node', unexpected: 'private-value' },
  } }), revision);
  expect(checked.services).toMatchObject([
    { name: 'remote', transport: 'http', variables: [{ name: 'MCP_MISSING_FIXTURE', available: false }] },
    { name: 'local', transport: 'stdio', variables: [] },
    { name: 'invalid', error: 'configuration_fields' },
  ]);
  expect(JSON.stringify(checked)).not.toContain('private-value');
  expect(server.requests).toEqual([]); expect(fs.readFileSync(file)).toEqual(before);
});

it('saves env-backed JSON, edits without revealing credentials and exports portable references', async () => {
  const server = await host();
  vi.stubEnv('PITH_FIXTURE_MCP_TOKEN', 'environment-token');
  const json = JSON.stringify({ mcpServers: { 'JSON service': { url: server.url, headers: { 'X-API-Key': '${env:PITH_FIXTURE_MCP_TOKEN}' } } } });
  const revision = (await manager.list()).revision;
  expect(manager.inspect(json, revision).services[0].variables).toEqual([{ name: 'PITH_FIXTURE_MCP_TOKEN', available: true }]);
  const tested = await manager.test({ kind: 'mcp.test', trusted: false, operationId: randomUUID(), expectedRevision: revision, json, variables: { PITH_FIXTURE_MCP_TOKEN: 'explicit-token' } });
  expect(server.requests.some(req => req.key === 'explicit-token')).toBe(true);
  const list = await manager.save(tested.token, ['0']), id = list.services[0].id;
  const draft = manager.edit(id, list.revision);
  expect(draft.json).toContain('${env:PITH_MCP_');
  expect(draft.json).not.toContain('explicit-token');
  const exported = manager.edit(id, list.revision, true);
  expect(exported.json).toContain('${env:MCP_CREDENTIAL_1}');
  expect(exported.json).not.toContain('PITH_MCP_');
  const another = manager.inspect(exported.json, list.revision);
  expect(another.services[0]).toMatchObject({ existingId: id, variables: [{ name: 'MCP_CREDENTIAL_1', available: false }] });
  await expect(manager.test({ kind: 'mcp.test', trusted: false, operationId: randomUUID(), expectedRevision: list.revision, json })).rejects.toThrow('duplicate_name');
  const edited = await manager.test({ kind: 'mcp.test', trusted: false, operationId: randomUUID(), expectedRevision: list.revision, json: draft.json, id });
  expect(edited.tools[0].selected).toBe(true);
  const saved = await manager.save(edited.token, ['0']);
  expect(saved.services).toHaveLength(1);
  await expect(manager.test({ kind: 'mcp.test', trusted: false, operationId: randomUUID(), expectedRevision: saved.revision, json: draft.json })).rejects.toThrow('configuration_missing_variable');
  await manager.close(); manager = new McpConnections(file, dir);
  const restarted = await manager.list();
  expect(restarted.services[0].status).toBe('disconnected');
  await manager.connect(id, restarted.revision);
  expect(server.requests.at(-1)?.key).toBe('explicit-token');
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).custom).toEqual({ retain: true });
});

it('requires current revision for editing and local trust before starting an imported command', async () => {
  const revision = (await manager.list()).revision;
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), changed: true }));
  expect(() => manager.inspect('{"servers":{"x":{"command":"node"}}}', revision)).toThrow('config_changed');
  await expect(manager.test({ kind: 'mcp.test', trusted: false, operationId: randomUUID(), expectedRevision: (await manager.list()).revision,
    json: JSON.stringify({ servers: { local: { command: '/never-launch-this', cwd: dir } } }) })).rejects.toThrow('permission_denied');
});
