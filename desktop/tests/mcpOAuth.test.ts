import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authorizeMcp, refreshMcpOAuth, type McpAuthorization, type McpOAuthOptions } from '../../src/mcp/oauth.js';
import { McpConnection } from '../../src/mcp/client.js';
import { applyConfigSecrets } from '../../src/config.js';
import { McpConnections } from '../src/engine/mcpConnections.js';
import { oauthFixture } from '../../tests/fixtures/mcp-oauth.js';

let fixture: Awaited<ReturnType<typeof oauthFixture>>;
const controllers: AbortController[] = [];
const managers: McpConnections[] = [];
let dir: string;
beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-oauth-')));
  fixture = await oauthFixture();
});
afterEach(async () => {
  controllers.splice(0).forEach(controller => controller.abort());
  await Promise.all(managers.splice(0).map(manager => manager.close()));
  await fixture.close(); applyConfigSecrets({}); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true });
});
function begin(options: McpOAuthOptions = {}) {
  const controller = new AbortController(); controllers.push(controller);
  let published: McpAuthorization | undefined;
  const pending = authorizeMcp(fixture.url, options, value => { published = value; }, controller.signal);
  void pending.catch(() => {});
  return { controller, pending, link: async () => { await expect.poll(() => published).toBeDefined(); return published!; } };
}
async function complete(flow: ReturnType<typeof begin>) {
  const link = await flow.link(); const callback = await fixture.browser(link.url);
  const response = await fetch(callback); expect(response.status).toBe(200); await response.body?.cancel();
  return flow.pending;
}

it('uses real discovery, public registration, state, S256, resource binding and rotating refresh tokens', async () => {
  const flow = begin(); const link = await flow.link(); const url = new URL(link.url);
  expect(url.searchParams.get('state')!.length).toBeGreaterThan(40);
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('resource')).toBe(fixture.url);
  expect(link.scope).toBe('read'); // challenge wins over all advertised scopes
  expect(fixture.state.registrations[0]).toMatchObject({ token_endpoint_auth_method: 'none', scope: 'read' });
  const session = await complete(flow);
  expect(session.tokens.access_token).toBe('fixture-access-1');
  expect(JSON.stringify(link)).not.toContain(session.tokens.access_token);
  expect(JSON.stringify(session)).not.toContain('code_verifier');
  const refreshed = await refreshMcpOAuth(session, fixture.url, flow.controller.signal);
  expect(refreshed.tokens.refresh_token).toBe('fixture-refresh-2');
  expect(fixture.state.grants[1].get('grant_type')).toBe('refresh_token');
  const client = await McpConnection.connect({ transport: 'http', url: fixture.url },
    { auth: { header: 'Authorization', value: `Bearer ${refreshed.tokens.access_token}` } });
  expect(client.tools[0].name).toBe('first'); await client.close();
  expect(fixture.state.requests.filter(request => request.path !== '/mcp').every(request => !request.authorization)).toBe(true);
});

it('ignores forged state/issuer/duplicate parameters and accepts only the current callback', async () => {
  const flow = begin(); const callback = await fixture.browser((await flow.link()).url);
  for (const variant of ['state', 'issuer', 'duplicate', 'path']) {
    const bad = new URL(callback);
    if (variant === 'state') bad.searchParams.set('state', 'forged');
    if (variant === 'issuer') bad.searchParams.set('iss', fixture.origin + '/other');
    if (variant === 'duplicate') bad.searchParams.append('state', bad.searchParams.get('state')!);
    if (variant === 'path') bad.pathname = '/other';
    const response = await fetch(bad); expect(response.status).toBe(400); await response.body?.cancel();
  }
  expect(fixture.state.grants).toEqual([]);
  await (await fetch(callback)).body?.cancel(); await flow.pending;
  await expect(fetch(callback)).rejects.toThrow();
});

it.each(['wrong-resource', 'weak-pkce', 'wrong-issuer', 'insecure-token', 'no-registration', 'oversize'])('rejects %s without opening authorization or writing credentials', async mode => {
  fixture.state.mode = mode; const published = vi.fn(); const controller = new AbortController(); controllers.push(controller);
  await expect(authorizeMcp(fixture.url, {}, published, controller.signal)).rejects.toThrow('MCP ');
  expect(published).not.toHaveBeenCalled(); expect(fixture.state.grants).toEqual([]);
});

it('supports a declared token endpoint on another origin without forwarding resource credentials', async () => {
  const received: (string | undefined)[] = [];
  const endpoint = http.createServer((req, res) => { void (async () => {
    received.push(req.headers.authorization);
    let body = ''; for await (const chunk of req) body += chunk;
    const response = await fetch(fixture.origin + '/token', { method: 'POST', body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    res.writeHead(response.status, { 'Content-Type': 'application/json' }); res.end(await response.text());
  })().catch(() => res.writeHead(500).end()); });
  await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  fixture.state.tokenEndpoint = `http://127.0.0.1:${(endpoint.address() as { port: number }).port}/token`;
  try {
    const flow = begin(); const session = await complete(flow);
    expect(session.tokenEndpoint).toBe(fixture.state.tokenEndpoint);
    const refreshed = await refreshMcpOAuth(session, fixture.url, flow.controller.signal);
    expect(refreshed.tokens.refresh_token).toBe('fixture-refresh-2'); expect(received).toEqual([undefined, undefined]);
  } finally { endpoint.closeAllConnections(); await new Promise<void>(resolve => endpoint.close(() => resolve())); }
});

it('supports pre-registered public clients without registration and discovers OpenID metadata', async () => {
  fixture.state.mode = 'no-registration';
  const session = await complete(begin({ clientId: 'pre-registered', scope: 'read' }));
  expect(session.clientId).toBe('pre-registered'); expect(fixture.state.registrations).toEqual([]);
  fixture.state.mode = 'oidc-only'; const second = await complete(begin());
  expect(second.tokens.access_token).toBe('fixture-access-2');
  expect(fixture.state.requests.some(request => request.path === '/.well-known/openid-configuration')).toBe(true);
});

it('cancellation closes the callback listener and never exchanges a late code', async () => {
  const flow = begin(); const callback = await fixture.browser((await flow.link()).url);
  flow.controller.abort(); await expect(flow.pending).rejects.toMatchObject({ code: 'cancelled' });
  await expect(fetch(callback)).rejects.toThrow(); expect(fixture.state.grants).toEqual([]);
});

it.each(['denied', 'failed-token', 'redirect-token'])('reports %s without echoing remote details or following token redirects', async mode => {
  const flow = begin(); const link = await flow.link(); fixture.state.mode = mode;
  const callback = await fixture.browser(link.url); await (await fetch(callback)).body?.cancel();
  await expect(flow.pending).rejects.toMatchObject({ code: mode === 'denied' ? 'oauth_denied' : 'oauth_failed' });
  expect(fixture.state.requests.some(request => request.path === '/stolen')).toBe(false);
});

it('PKCE prevents codes from crossing two concurrent browser flows', async () => {
  const a = begin(); const b = begin();
  const callbackA = await fixture.browser((await a.link()).url); const callbackB = await fixture.browser((await b.link()).url);
  expect(callbackA.searchParams.get('state')).not.toBe(callbackB.searchParams.get('state'));
  const codeA = callbackA.searchParams.get('code')!;
  callbackA.searchParams.set('code', callbackB.searchParams.get('code')!); callbackB.searchParams.set('code', codeA);
  await (await fetch(callbackA)).body?.cancel(); await (await fetch(callbackB)).body?.cancel();
  await expect(a.pending).rejects.toMatchObject({ code: 'oauth_failed' });
  await expect(b.pending).rejects.toMatchObject({ code: 'oauth_failed' }); expect(fixture.state.issued).toBe(0);
});

it('expired tokens without refresh and revoked grants require new authorization', async () => {
  fixture.state.noRefresh = true; const flow = begin(); const session = await complete(flow);
  const grants = fixture.state.grants.length;
  await expect(refreshMcpOAuth({ ...session, expiresAt: Date.now() - 1 }, fixture.url, flow.controller.signal)).rejects.toMatchObject({ code: 'oauth_required' });
  expect(fixture.state.grants).toHaveLength(grants);
  fixture.state.noRefresh = false; const fresh = await complete(begin()); fixture.state.mode = 'failed-token';
  await expect(refreshMcpOAuth(fresh, fixture.url, flow.controller.signal)).rejects.toMatchObject({ code: 'oauth_required' });
});

function settings() {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ wikiRoot: path.join(dir, 'wiki'), workspaceRoot: dir, secrets: { OAUTH_OTHER: 'keep' } }));
  vi.stubEnv('PITH_WIKI_HOME', dir); vi.stubEnv('PITH_WIKI_CONFIG_PATH', file);
  let authorization: McpAuthorization | undefined;
  const manager = new McpConnections(file, dir, (_id, value) => { authorization = value; }); managers.push(manager);
  return { file, manager, link: async () => { await expect.poll(() => authorization).toBeDefined(); return authorization!; } };
}
async function testedConnection(settingsValue: ReturnType<typeof settings>) {
  const { manager } = settingsValue;
  const pending = manager.test({ kind: 'mcp.test', operationId: randomUUID(), expectedRevision: (await manager.list()).revision,
    trusted: false, draft: { name: 'OAuth service', transport: 'http', url: fixture.url, oauth: {} } });
  void pending.catch(() => {});
  const callback = await fixture.browser((await settingsValue.link()).url); await (await fetch(callback)).body?.cancel();
  return pending;
}

it('persists OAuth only with tested selection; reconnect preserves token rotation even when MCP fails', async () => {
  const s = settings(); const original = fs.readFileSync(s.file); const tested = await testedConnection(s);
  expect(fs.readFileSync(s.file)).toEqual(original);
  let list = await s.manager.save(tested.token, ['0']); const id = list.services[0].id;
  expect(list.services[0]).toMatchObject({ authentication: 'oauth', status: 'connected' });
  expect(JSON.stringify([list, tested])).not.toContain('fixture-access');
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8')); const key = Object.keys(config.secrets).find(key => key.endsWith('_OAUTH'))!;
  expect(JSON.stringify(config.mcpConnections)).not.toContain('fixture-refresh');
  list = await s.manager.disconnect(id, list.revision); fixture.state.mode = 'mcp-fails';
  await expect(s.manager.connect(id, list.revision)).rejects.toMatchObject({ outcome: 'not_sent', code: expect.stringMatching(/^(closed|connect_failed)$/) });
  expect(JSON.parse(JSON.parse(fs.readFileSync(s.file, 'utf8')).secrets[key]).tokens.refresh_token).toBe('fixture-refresh-2');
  fixture.state.mode = 'normal'; list = await s.manager.list(); list = await s.manager.connect(id, list.revision);
  expect(list.services[0].status).toBe('connected');
  expect(fixture.state.grants.at(-1)!.get('refresh_token')).toBe('fixture-refresh-2');
  const [tool] = await s.manager.agentTools(async () => true); const grants = fixture.state.grants.length;
  fixture.state.invalidAccess = true;
  expect(await tool.handler({ option: 'a', count: 1 }, {} as never)).toMatchObject({ ok: false, outcome: 'unknown' });
  expect(fixture.state.grants).toHaveLength(grants); // no automatic refresh/replay of business call
  list = await s.manager.disconnect(id, list.revision, true);
  expect(list.services).toEqual([]); expect(JSON.parse(fs.readFileSync(s.file, 'utf8')).secrets).toEqual({ OAUTH_OTHER: 'keep' });
});

it('manager cancellation drains a pending browser flow and keeps config unchanged', async () => {
  const s = settings(); const original = fs.readFileSync(s.file); const operationId = randomUUID();
  const pending = s.manager.test({ kind: 'mcp.test', operationId, expectedRevision: (await s.manager.list()).revision,
    trusted: false, draft: { name: 'OAuth service', transport: 'http', url: fixture.url, oauth: {} } });
  void pending.catch(() => {});
  const callback = await fixture.browser((await s.link()).url);
  await s.manager.cancelTest(operationId);
  await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await expect(fetch(callback)).rejects.toThrow(); expect(fs.readFileSync(s.file)).toEqual(original);
  await expect(s.manager.save(operationId, [])).rejects.toThrow('MCP test_expired');
});

it('cancels a reconnect after its own token rotation changed the config revision', async () => {
  const s = settings(); const tested = await testedConnection(s);
  let list = await s.manager.save(tested.token, ['0']); const id = list.services[0].id;
  list = await s.manager.disconnect(id, list.revision); const revision = list.revision;
  fixture.state.mode = 'hang-mcp';
  const pending = s.manager.connect(id, revision); void pending.catch(() => {});
  await expect.poll(() => fixture.state.requests.some(request => request.path === '/mcp' && request.authorization === 'Bearer fixture-access-2')).toBe(true);
  list = await s.manager.disconnect(id, revision);
  await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  expect(list.services[0].status).toBe('disabled');
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'));
  expect(Object.values(config.secrets).some(value => String(value).includes('fixture-refresh-2'))).toBe(true);
});

it('cancels a token exchange in flight and closes the callback listener without saving', async () => {
  const flow = begin(); const callback = await fixture.browser((await flow.link()).url);
  fixture.state.mode = 'hang-token'; await (await fetch(callback)).body?.cancel();
  await expect.poll(() => fixture.state.grants.length).toBe(1);
  flow.controller.abort(); await expect(flow.pending).rejects.toMatchObject({ code: 'cancelled' });
  await expect(fetch(callback)).rejects.toThrow(); expect(fixture.state.issued).toBe(0);
});

it('does not save authorization against a stale config revision and drains browser flows on shutdown', async () => {
  const s = settings(); const operationId = randomUUID();
  const pending = s.manager.test({ kind: 'mcp.test', operationId, expectedRevision: (await s.manager.list()).revision,
    trusted: false, draft: { name: 'OAuth service', transport: 'http', url: fixture.url, oauth: {} } });
  void pending.catch(() => {});
  const callback = await fixture.browser((await s.link()).url);
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8')); config.externalChange = true;
  fs.writeFileSync(s.file, JSON.stringify(config)); const changed = fs.readFileSync(s.file);
  await (await fetch(callback)).body?.cancel();
  await expect(pending).rejects.toThrow('MCP config_changed'); expect(fs.readFileSync(s.file)).toEqual(changed);
  await expect(s.manager.save(operationId, [])).rejects.toThrow('MCP test_expired');
  await s.manager.close();
  const next = settings(); const nextOperation = randomUUID();
  const nextPending = next.manager.test({ kind: 'mcp.test', operationId: nextOperation, expectedRevision: (await next.manager.list()).revision,
    trusted: false, draft: { name: 'OAuth service', transport: 'http', url: fixture.url, oauth: {} } });
  void nextPending.catch(() => {});
  const nextCallback = await fixture.browser((await next.link()).url);
  await next.manager.close(); await expect(nextPending).rejects.toMatchObject({ code: 'cancelled' });
  await expect(fetch(nextCallback)).rejects.toThrow();
});

it('edits an OAuth connection without rotating or exposing credentials before save', async () => {
  const s = settings(), tested = await testedConnection(s);
  const list = await s.manager.save(tested.token, ['0']), id = list.services[0].id;
  const original = fs.readFileSync(s.file), grants = fixture.state.grants.length;
  const draft = s.manager.edit(id, list.revision);
  expect(draft.oauth).toBe(true); expect(draft.json).not.toContain('fixture-access');
  const edited = await s.manager.test({ kind: 'mcp.test', trusted: false, operationId: randomUUID(), expectedRevision: list.revision, id, json: draft.json, keepOAuth: true });
  expect(edited.tools[0].selected).toBe(true);
  expect(fixture.state.grants.length).toBe(grants);
  expect(fs.readFileSync(s.file)).toEqual(original);
  await s.manager.cancelTest(edited.token);
  const changed = JSON.parse(draft.json); changed.mcpServers['OAuth service'].url += '/other';
  await expect(s.manager.test({ kind: 'mcp.test', trusted: false, operationId: randomUUID(), expectedRevision: list.revision, id, json: JSON.stringify(changed), keepOAuth: true })).rejects.toThrow('oauth_required');
  expect(fs.readFileSync(s.file)).toEqual(original);
});
