import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { fixtureServer } from './mcp-server.js';

/** Local protocol fixture, not a mocked OAuth library or connection manager. */
export async function oauthFixture() {
  const state = { mode: 'normal', registrations: [] as any[], grants: [] as URLSearchParams[],
    authorizations: [] as URL[], requests: [] as { path: string; authorization?: string }[],
    issued: 0, access: '', refresh: '', invalidAccess: false, noRefresh: false, tokenEndpoint: '' };
  let origin = '';
  const codes = new Map<string, URL>();
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const fixtures: ReturnType<typeof fixtureServer>[] = [];
  const listener = http.createServer((req, res) => { void (async () => {
    const url = new URL(req.url!, origin);
    state.requests.push({ path: url.pathname, authorization: req.headers.authorization });
    const json = (body: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const readBody = async () => { let body = ''; for await (const chunk of req) body += chunk; return body; };
    if (url.pathname === '/metadata') {
      if (state.mode === 'oversize') { res.end('x'.repeat(600 * 1024)); return; }
      json({ resource: state.mode === 'wrong-resource' ? origin + '/other' : origin + '/mcp',
        authorization_servers: [origin], scopes_supported: ['read', 'write'] }); return;
    }
    if (url.pathname.startsWith('/.well-known/')) {
      if (state.mode === 'oidc-only' && url.pathname.includes('oauth-authorization-server')) { res.writeHead(404).end(); return; }
      json({ issuer: state.mode === 'wrong-issuer' ? origin + '/other' : origin,
        authorization_endpoint: origin + '/authorize', token_endpoint: state.mode === 'insecure-token' ? 'http://192.0.2.1/token' : state.tokenEndpoint || origin + '/token',
        ...(state.mode !== 'no-registration' ? { registration_endpoint: origin + '/register' } : {}),
        token_endpoint_auth_methods_supported: ['none'], response_types_supported: ['code'],
        code_challenge_methods_supported: [state.mode === 'weak-pkce' ? 'plain' : 'S256'],
        authorization_response_iss_parameter_supported: true,
        ...(state.mode === 'oidc-only' ? { jwks_uri: origin + '/jwks', subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] } : {}),
      }); return;
    }
    if (url.pathname === '/register') {
      const data = JSON.parse(await readBody()); state.registrations.push(data);
      json({ ...data, client_id: `fixture-client-${state.registrations.length}` }); return;
    }
    if (url.pathname === '/authorize') {
      state.authorizations.push(url);
      const code = randomUUID(); codes.set(code, url);
      const redirect = new URL(url.searchParams.get('redirect_uri')!);
      redirect.searchParams.set('state', url.searchParams.get('state')!); redirect.searchParams.set('iss', origin);
      if (state.mode === 'denied') redirect.searchParams.set('error', 'access_denied'); else redirect.searchParams.set('code', code);
      res.writeHead(302, { Location: redirect.href }); res.end(); return;
    }
    if (url.pathname === '/token') {
      const params = new URLSearchParams(await readBody()); state.grants.push(params);
      if (state.mode === 'hang-token') return;
      if (state.mode === 'redirect-token') { res.writeHead(307, { Location: origin + '/stolen' }).end(); return; }
      if (state.mode === 'failed-token') { json({ error: 'invalid_grant', error_description: 'fixture-secret must not be shown' }, 400); return; }
      if (params.get('resource') !== origin + '/mcp') { json({ error: 'invalid_target' }, 400); return; }
      if (params.get('grant_type') === 'authorization_code') {
        const authorize = codes.get(params.get('code')!); codes.delete(params.get('code')!);
        if (!authorize || params.get('client_id') !== authorize.searchParams.get('client_id')
          || params.get('redirect_uri') !== authorize.searchParams.get('redirect_uri')
          || createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url') !== authorize.searchParams.get('code_challenge')) {
          json({ error: 'invalid_grant' }, 400); return;
        }
      } else if (params.get('grant_type') !== 'refresh_token' || params.get('refresh_token') !== state.refresh) {
        json({ error: 'invalid_grant' }, 400); return;
      }
      state.issued++; state.access = `fixture-access-${state.issued}`; state.refresh = `fixture-refresh-${state.issued}`;
      json({ access_token: state.access, token_type: 'Bearer', expires_in: 3600,
        ...(state.noRefresh ? {} : { refresh_token: state.refresh }), scope: 'read' }); return;
    }
    if (url.pathname === '/mcp') {
      if (!state.access || state.invalidAccess || req.headers.authorization !== `Bearer ${state.access}`) {
        res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/metadata", scope="read"` }).end(); return;
      }
      if (state.mode === 'mcp-fails') { res.writeHead(500).end(); return; }
      if (state.mode === 'hang-mcp') return;
      let transport = transports.get(req.headers['mcp-session-id'] as string);
      if (!transport && req.method === 'POST') {
        const fixture = fixtureServer(); fixtures.push(fixture);
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true,
          onsessioninitialized: id => { transports.set(id, transport!); } });
        await fixture.server.connect(transport);
      }
      if (!transport) { res.writeHead(404).end(); return; }
      await transport.handleRequest(req, res); return;
    }
    res.writeHead(404).end();
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(listener.address() as { port: number }).port}`;
  return { origin, url: origin + '/mcp', state, fixtures,
    browser: async (url: string) => { const response = await fetch(url, { redirect: 'manual' }); await response.body?.cancel(); return new URL(response.headers.get('location')!); },
    close: async () => { await Promise.all(fixtures.map(fixture => fixture.server.close())); listener.closeAllConnections();
      await new Promise<void>(resolve => listener.close(() => resolve())); },
  };
}
