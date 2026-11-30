import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { SkillRegistry } from '../src/skills/registry.js';
import { httpRequestTool } from '../src/tools/http_request.js';
import type { ToolContext } from '../src/tools/index.js';
import type { HttpAllowRule } from '../src/skills/types.js';

let dir: string, cert: Buffer, key: Buffer;
const servers: https.Server[] = [];
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-http-redirect-'));
  const certPath = path.join(dir, 'cert.pem'), keyPath = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath,
    '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  cert = fs.readFileSync(certPath); key = fs.readFileSync(keyPath);
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
  vi.unstubAllEnvs(); vi.unstubAllGlobals();
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = https.createServer({ key, cert }, handler); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `https://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const rule = (url: string, auth_env?: string, auth_header = 'X-API-Key'): HttpAllowRule => ({
  host: new URL(url).host, auth_env, auth_header, auth_scheme: '',
});
function context(rules: HttpAllowRule[]) {
  const skillRegistry = new SkillRegistry();
  skillRegistry.register({ name: 'test', description: 'fixture', body: '', dir, commands: [], requires: [], httpAllow: rules });
  return { config: { httpTimeoutMs: 3000, maxToolPayloadBytes: 10000 }, skillRegistry } as ToolContext;
}
const run = (url: string, ctx: ToolContext, method: 'GET' | 'POST' = 'GET', body?: string) => httpRequestTool.handler({ url, method, body }, ctx);
// A fresh Node process loads the fixture CA through the supported Node 20+
// mechanism. Do not disable TLS verification or alter the user's trust store.
async function runTrusted(url: string, ctx: ToolContext, method: 'GET' | 'POST' = 'GET', body?: string) {
  const rules = [...ctx.skillRegistry.allowedHosts()];
  const script = `import {httpRequestTool} from ${JSON.stringify(pathToFileURL(path.resolve('src/tools/http_request.ts')).href)};
    const result=await httpRequestTool.handler(${JSON.stringify({ url, method, body })},{config:${JSON.stringify(ctx.config)},skillRegistry:{allowedHosts:()=>new Map(${JSON.stringify(rules)})}});
    process.stdout.write(JSON.stringify(result));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    timeout: 10000, env: { PATH: process.env.PATH, HOME: dir, NODE_EXTRA_CA_CERTS: path.join(dir, 'cert.pem'),
      ...(process.env.REDIRECT_SOURCE_KEY ? { REDIRECT_SOURCE_KEY: process.env.REDIRECT_SOURCE_KEY } : {}),
      ...(process.env.REDIRECT_TARGET_KEY ? { REDIRECT_TARGET_KEY: process.env.REDIRECT_TARGET_KEY } : {}),
    },
  });
  return JSON.parse(stdout);
}


it('rejects an undeclared redirect before the target receives credentials or any request', async () => {
  let targetCalls = 0;
  const target = await serve((_req, res) => { targetCalls++; res.end('must not reach'); });
  const source = await serve((_req, res) => { res.writeHead(307, { Location: `${target}/private` }); res.end(); });
  vi.stubEnv('REDIRECT_SOURCE_KEY', 'source-only-fixture');
  expect(await runTrusted(source, context([rule(source, 'REDIRECT_SOURCE_KEY')]))).toMatchObject({ ok: false });
  expect(targetCalls).toBe(0);
});

it('uses the declared destination credential instead of forwarding the source credential', async () => {
  let received: IncomingMessage['headers'] | undefined;
  const target = await serve((req, res) => { received = req.headers; res.end('destination'); });
  const source = await serve((_req, res) => { res.writeHead(307, { Location: target }); res.end(); });
  vi.stubEnv('REDIRECT_SOURCE_KEY', 'source-only-fixture'); vi.stubEnv('REDIRECT_TARGET_KEY', 'target-only-fixture');
  expect(await runTrusted(source, context([rule(source, 'REDIRECT_SOURCE_KEY'), rule(target, 'REDIRECT_TARGET_KEY', 'X-Destination-Key')]))).toMatchObject({ ok: true, body: 'destination' });
  expect(received?.['x-api-key']).toBeUndefined(); expect(received?.['x-destination-key']).toBe('target-only-fixture');
});

it.each([303, 307])('handles a same-origin relative %s redirect with the appropriate method and body', async status => {
  let received: { method?: string; body: string; contentType?: string } | undefined;
  const source = await serve((req, res) => {
    if (req.url === '/start') { res.writeHead(status, { Location: '/done' }); res.end(); return; }
    let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => {
      received = { method: req.method, body, contentType: req.headers['content-type'] }; res.end('done');
    });
  });
  expect(await runTrusted(`${source}/start`, context([rule(source)]), 'POST', 'synthetic-body')).toMatchObject({ ok: true });
  expect(received).toEqual(status === 303 ? { method: 'GET', body: '', contentType: undefined }
    : { method: 'POST', body: 'synthetic-body', contentType: 'application/json' });
});

it('bounds redirect loops instead of sending requests until the transport limit', async () => {
  let calls = 0;
  const source = await serve((_req, res) => { calls++; res.writeHead(302, { Location: '/' }); res.end(); });
  expect(await runTrusted(source, context([rule(source)]))).toMatchObject({ ok: false, error: expect.stringContaining('redirect') });
  expect(calls).toBe(6); // Initial request plus at most five redirects.
});

it.each([['http://127.0.0.1:1/private', 'https'], ['https://user:password@example.com/private', 'credentials'], ['https://i.weread.qq.com/api/agent/gateway', 'scope_denied']])('rejects unsafe or managed destinations before a follow-up request (%s)', async (target, reason) => {
  const source = 'https://source.example'; const fetch = vi.fn(async () => new Response(null, { status: 307, headers: { Location: target } }));
  vi.stubGlobal('fetch', fetch);
  expect(await run(source, context([rule(source), rule(target)]))).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  expect(fetch).toHaveBeenCalledTimes(1);
});
