import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { discoverOAuthProtectedResourceMetadata, discoverAuthorizationServerMetadata,
  extractWWWAuthenticateParams, registerClient, startAuthorization, exchangeAuthorization,
  refreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import type { OAuthMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { McpConnectionError, validateMcpAuth } from './client.js';

const safeText = z.string().min(1).max(16_384).regex(/^[^\x00-\x1f\x7f]+$/);
export const McpOAuthOptionsSchema = z.object({
  clientId: safeText.optional(), scope: z.string().max(4096).regex(/^[\x20-\x7e]*$/).optional(),
  redirectPort: z.number().int().min(0).max(65535).optional(),
}).strict();
export type McpOAuthOptions = z.infer<typeof McpOAuthOptionsSchema>;
export const McpOAuthSessionSchema = z.object({
  resource: safeText.url(), issuer: safeText.url(), tokenEndpoint: safeText.url(), clientId: safeText,
  tokens: z.object({ access_token: safeText, token_type: z.literal('Bearer'), refresh_token: safeText.optional(),
    scope: z.string().max(4096).optional(), expires_in: z.number().finite().nonnegative().optional() }).strict(),
  expiresAt: z.number().finite().nonnegative().optional(),
}).strict();
export type McpOAuthSession = z.infer<typeof McpOAuthSessionSchema>;
export type McpAuthorization = { url: string; issuer: string; scope: string };

function checkedUrl(value: string | URL, local: boolean): URL {
  const url = new URL(value);
  if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'
    && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw new McpConnectionError('oauth_unsupported');
  return url;
}

/** OAuth JSON requests never carry a resource token, follow redirects or read
 * unlimited response bodies. Credential requests use exact discovered endpoints.
 */
function oauthFetch(signal: AbortSignal, local: boolean, origin?: string, exactUrl?: string): typeof fetch {
  return async (input, init) => {
    signal.throwIfAborted();
    const url = checkedUrl(typeof input === 'string' ? input : input instanceof URL ? input : input.url, local);
    if (origin && url.origin !== origin) throw new McpConnectionError('oauth_unsupported');
    if (exactUrl && url.href !== new URL(exactUrl).href) throw new McpConnectionError('oauth_unsupported');
    const response = await fetch(url, { ...init, redirect: 'error', credentials: 'omit', signal: AbortSignal.any([
      signal, AbortSignal.timeout(15_000), ...(init?.signal ? [init.signal] : []),
    ]) });
    const reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      if (reader) for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > 512 * 1024) throw new McpConnectionError('limit_exceeded');
        chunks.push(value);
      }
    } finally { await reader?.cancel().catch(() => {}); }
    return new Response(size ? Buffer.concat(chunks) : null, { status: response.status, headers: response.headers });
  };
}

function normalizedTokens(tokens: OAuthTokens, old?: McpOAuthSession['tokens']): McpOAuthSession['tokens'] {
  if (tokens.token_type.toLowerCase() !== 'bearer') throw new McpConnectionError('oauth_unsupported');
  const value = McpOAuthSessionSchema.shape.tokens.parse({ access_token: tokens.access_token, token_type: 'Bearer',
    ...(tokens.refresh_token ?? old?.refresh_token ? { refresh_token: tokens.refresh_token ?? old?.refresh_token } : {}),
    ...(tokens.scope ?? old?.scope ? { scope: tokens.scope ?? old?.scope } : {}),
    ...(tokens.expires_in !== undefined ? { expires_in: tokens.expires_in } : {}) });
  validateMcpAuth({ header: 'Authorization', value: `Bearer ${value.access_token}` });
  return value;
}

/** One temporary browser flow. No tokens/verifier/code written until the host
 * saves the tested connection; no renderer callback can supply a code directly.
 */
export async function authorizeMcp(resourceUrl: string, options: McpOAuthOptions,
  onAuthorization: (authorization: McpAuthorization) => void, signal: AbortSignal): Promise<McpOAuthSession> {
  let server: http.Server | undefined;
  const deadline = AbortSignal.timeout(5 * 60_000);
  const lifetime = AbortSignal.any([signal, deadline]);
  try {
    options = McpOAuthOptionsSchema.parse(options);
    const resource = checkedUrl(resourceUrl, true); const local = resource.protocol === 'http:';
    const probe = await fetch(resource, { method: 'GET', redirect: 'error', credentials: 'omit',
      headers: { Accept: 'application/json, text/event-stream' }, signal: AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]) });
    const challenge = probe.status === 401 ? extractWWWAuthenticateParams(probe) : {};
    await probe.body?.cancel();
    const metadataUrl = challenge.resourceMetadataUrl ? checkedUrl(challenge.resourceMetadataUrl, local) : undefined;
    const resourceMetadata = await discoverOAuthProtectedResourceMetadata(resource, { resourceMetadataUrl: metadataUrl }, oauthFetch(lifetime, local));
    if (!checkResourceAllowed({ requestedResource: resourceUrlFromServerUrl(resource), configuredResource: resourceMetadata.resource })
      || !resourceMetadata.authorization_servers?.length) throw new McpConnectionError('oauth_unsupported');
    const targetResource = checkedUrl(resourceMetadata.resource, local);
    const issuer = checkedUrl(resourceMetadata.authorization_servers[0], local);
    const fetchFn = oauthFetch(lifetime, local, issuer.origin);
    const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
    // Public native clients require advertised S256; do not downgrade to plain.
    if (!metadata || checkedUrl(metadata.issuer, local).href !== issuer.href || !metadata.code_challenge_methods_supported?.includes('S256')
      || !metadata.response_types_supported.includes('code') || !metadata.token_endpoint
      || (metadata.token_endpoint_auth_methods_supported && !metadata.token_endpoint_auth_methods_supported.includes('none')))
      throw new McpConnectionError('oauth_unsupported');
    for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint].filter(Boolean))
      checkedUrl(endpoint!, local);

    const state = randomBytes(32).toString('base64url'); let redirect = ''; let consumed = false;
    let acceptCode!: (code: string) => void; let rejectCode!: (error: unknown) => void;
    const code = new Promise<string>((resolve, reject) => { acceptCode = resolve; rejectCode = reject; });
    void code.catch(() => {});
    server = http.createServer((req, res) => {
      const respond = (status: number, text: string) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'", Connection: 'close' }); res.end(text); };
      if (req.method !== 'GET' || !redirect || (req.url?.length ?? 0) > 16_384 || req.headers.host !== new URL(redirect).host) {
        respond(400, 'Invalid authorization callback.'); return;
      }
      let url: URL;
      try { url = new URL(req.url!, redirect); } catch { respond(400, 'Invalid authorization callback.'); return; }
      const received = url.searchParams.get('state') ?? '';
      if (url.origin !== new URL(redirect).origin || url.pathname !== '/oauth/callback' || url.searchParams.getAll('state').length !== 1
        || Buffer.byteLength(received) !== Buffer.byteLength(state) || !timingSafeEqual(Buffer.from(received), Buffer.from(state))) {
        respond(400, 'Invalid authorization callback.'); return;
      }
      if (consumed || lifetime.aborted) { respond(410, 'Authorization request has ended.'); return; }
      const callbackIssuer = url.searchParams.get('iss');
      if ((callbackIssuer && callbackIssuer !== metadata.issuer) || url.searchParams.getAll('iss').length > 1
        || ('authorization_response_iss_parameter_supported' in metadata && metadata.authorization_response_iss_parameter_supported === true && !callbackIssuer)) {
        respond(400, 'Invalid authorization issuer.'); return;
      }
      if (url.searchParams.has('error')) {
        consumed = true; rejectCode(new McpConnectionError('oauth_denied')); respond(200, '授权未完成，请返回 pith。'); return;
      }
      const value = url.searchParams.get('code');
      if (!value || url.searchParams.getAll('code').length !== 1 || !safeText.safeParse(value).success) {
        respond(400, 'Invalid authorization code.'); return;
      }
      consumed = true; acceptCode(value); respond(200, '已收到授权，请返回 pith 查看连接结果。');
    });
    server.requestTimeout = 10_000; server.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(options.redirectPort ?? 0, '127.0.0.1', resolve); });
    lifetime.throwIfAborted();
    redirect = `http://127.0.0.1:${(server.address() as { port: number }).port}/oauth/callback`;
    const scope = options.scope?.trim() || challenge.scope || resourceMetadata.scopes_supported?.join(' ') || '';
    let clientId = options.clientId;
    if (!clientId) {
      if (!metadata.registration_endpoint) throw new McpConnectionError('oauth_unsupported');
      const registration = await registerClient(issuer, { metadata,
        fetchFn: oauthFetch(lifetime, local, undefined, metadata.registration_endpoint), scope,
        clientMetadata: { client_name: 'pith desktop', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] } });
      if (registration.token_endpoint_auth_method !== 'none') throw new McpConnectionError('oauth_unsupported');
      clientId = safeText.parse(registration.client_id);
    }
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, { metadata,
      clientInformation: { client_id: clientId }, redirectUrl: redirect, state, scope, resource: targetResource });
    const aborted = () => rejectCode(new McpConnectionError(signal.aborted ? 'cancelled' : 'timeout'));
    lifetime.addEventListener('abort', aborted, { once: true });
    try {
      lifetime.throwIfAborted();
      onAuthorization({ url: authorizationUrl.href, issuer: issuer.href, scope });
      const authorizationCode = await code;
      lifetime.throwIfAborted();
      const tokens = normalizedTokens(await exchangeAuthorization(issuer, { metadata,
        fetchFn: oauthFetch(lifetime, local, undefined, metadata.token_endpoint),
        clientInformation: { client_id: clientId }, authorizationCode, codeVerifier, redirectUri: redirect, resource: targetResource }));
      lifetime.throwIfAborted();
      return McpOAuthSessionSchema.parse({ resource: targetResource.href, issuer: issuer.href, tokenEndpoint: metadata.token_endpoint,
        clientId, tokens, ...(tokens.expires_in !== undefined ? { expiresAt: Date.now() + tokens.expires_in * 1000 } : {}) });
    } finally { lifetime.removeEventListener('abort', aborted); }
  } catch (error) {
    if (lifetime.aborted) throw new McpConnectionError(signal.aborted ? 'cancelled' : 'timeout');
    throw error instanceof McpConnectionError ? error : new McpConnectionError('oauth_failed');
  } finally {
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); }
  }
}

/** Explicit reconnection only. Never refresh/retry an already dispatched tool. */
export async function refreshMcpOAuth(input: McpOAuthSession, resourceUrl: string, signal: AbortSignal): Promise<McpOAuthSession> {
  try {
    const session = McpOAuthSessionSchema.parse(input);
    const resource = checkedUrl(resourceUrl, true); const local = resource.protocol === 'http:';
    if (!checkResourceAllowed({ requestedResource: resourceUrlFromServerUrl(resource), configuredResource: session.resource }))
      throw new McpConnectionError('oauth_required');
    const issuer = checkedUrl(session.issuer, local); const endpoint = checkedUrl(session.tokenEndpoint, local);
    if (!session.tokens.refresh_token) {
      if (session.expiresAt !== undefined && session.expiresAt <= Date.now() + 30_000) throw new McpConnectionError('oauth_required');
      return session;
    }
    const tokens = normalizedTokens(await refreshAuthorization(issuer, { fetchFn: oauthFetch(signal, local, undefined, endpoint.href),
      metadata: { issuer: issuer.href, authorization_endpoint: issuer.href, token_endpoint: endpoint.href,
        response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'] } as OAuthMetadata,
      clientInformation: { client_id: session.clientId }, refreshToken: session.tokens.refresh_token, resource: new URL(session.resource) }), session.tokens);
    signal.throwIfAborted();
    return { ...session, tokens, expiresAt: tokens.expires_in !== undefined ? Date.now() + tokens.expires_in * 1000 : undefined };
  } catch (error) {
    if (signal.aborted) throw new McpConnectionError('cancelled');
    throw error instanceof McpConnectionError ? error : new McpConnectionError('oauth_required');
  }
}
