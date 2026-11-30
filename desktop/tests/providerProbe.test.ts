import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewConfigFile } from '../../src/config.js';
import { probeProvider } from '../src/engine/providerProbe.js';

let dir: string, server: http.Server, baseURL: string;
let route: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
let requests: { url: string; authorization?: string; body: string }[];
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-provider-probe-')); requests = [];
  route = (req, res) => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(req.url?.endsWith('/models')
    ? { data: [{ id: 'model-z' }, { id: 'model-a' }, { id: 'model-z' }] }
    : { id: 'fixture', object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"ok":true}' } }] }));
  server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ url: req.url!, authorization: req.headers.authorization, body }); route(req, res, body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
afterEach(async () => { vi.restoreAllMocks(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(dir, { recursive: true, force: true }); });
const run = (action: 'models' | 'test', extra: Partial<Parameters<typeof probeProvider>[0]> = {}) => probeProvider({
  action, draft: { baseURL, model: 'model-a', supportsJsonMode: true }, signal: new AbortController().signal,
  config: previewConfigFile({ workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki'), securityRulesFiles: [], skillDirs: [], providers: {}, apiKey: '' }), ...extra,
});

it('lists, deduplicates and sorts models without generating content or writing configuration', async () => {
  expect(await run('models')).toEqual({ kind: 'models', models: ['model-a', 'model-z'], truncated: false });
  expect(requests).toEqual([{ url: '/v1/models', body: '', authorization: undefined }]);
  expect(fs.readdirSync(dir)).toEqual([]);
});
it('uses saved credentials inside the engine and lets a draft key override them without saving', async () => {
  const stored = { kind: 'openai', apiKey: 'secret-saved', model: 'old', baseURL };
  const draft = { providerName: 'configured', baseURL, model: 'model-a', supportsJsonMode: true };
  await run('models', { stored, draft }); expect(requests[0].authorization).toBe('Bearer secret-saved');
  const result = await run('models', { stored, draft: { ...draft, newApiKey: 'secret-draft' } });
  expect(requests[1].authorization).toBe('Bearer secret-draft');
  expect(JSON.stringify(result)).not.toContain('secret-'); expect(stored.apiKey).toBe('secret-saved'); expect(fs.readdirSync(dir)).toEqual([]);
});
it('tests the selected model once through the shared client, with a small output budget and no service content returned', async () => {
  const result = await run('test'); expect(result).toMatchObject({ kind: 'tested', model: 'model-a' });
  expect(requests).toHaveLength(1); expect(requests[0].url).toBe('/v1/chat/completions');
  expect(JSON.parse(requests[0].body)).toMatchObject({ model: 'model-a', max_tokens: 32, response_format: { type: 'json_object' } });
  expect(result).not.toHaveProperty('content'); expect(fs.readdirSync(dir)).toEqual([]);
});
it.each([401, 403, 404, 429, 500])('returns a safe category for HTTP %s without automatic retries', async status => {
  route = (_req, res) => res.writeHead(status).end('private-key-and-server-trace');
  const expected = ({ 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 429: 'rate_limited', 500: 'network' } as Record<number, string>)[status];
  await expect(run('test')).rejects.toMatchObject({ message: `Provider probe ${expected}` }); expect(requests).toHaveLength(1);
});
it('does not follow redirects carrying the configured key', async () => {
  route = (_req, res) => res.writeHead(302, { Location: baseURL + '/steal' }).end();
  await expect(run('models', { draft: { baseURL, model: '', supportsJsonMode: false, newApiKey: 'private-key' } })).rejects.toThrow('Provider probe network');
  expect(requests).toHaveLength(1);
});
it.each(['invalid json', 'null', '{"data":[{"id":"bad\\nname"}]}'])('rejects malformed model catalogs: %s', async body => {
  route = (_req, res) => res.end(body); await expect(run('models')).rejects.toThrow('Provider probe invalid_response');
});
it('limits the catalog and bounds response bytes before JSON parsing', async () => {
  route = (_req, res) => res.end(JSON.stringify({ data: Array.from({ length: 1001 }, (_, i) => ({ id: `model-${i}` })) }));
  const result = await run('models'); expect(result.kind === 'models' && result.models.length).toBe(1000); expect(result).toHaveProperty('truncated', true);
  route = (_req, res) => res.end('x'.repeat(2 * 1024 * 1024 + 1));
  await expect(run('test')).rejects.toThrow('Provider probe too_large');
});
it.each(['not-json', 'null', '{"choices":[]}', '{"choices":[{"message":{"content":"[]"}}]}'])('rejects malformed successful completion responses: %s', async body => {
  route = (_req, res) => res.setHeader('Content-Type', 'application/json').end(body);
  await expect(run('test')).rejects.toThrow('Provider probe invalid_response');
  expect(requests).toHaveLength(1);
});
it('cancels an in-flight response and never returns a late result', async () => {
  route = (_req, res) => { res.writeHead(200); res.write('{'); };
  const controller = new AbortController(); const pending = run('models', { signal: controller.signal });
  const rejected = expect(pending).rejects.toThrow('Provider probe cancelled');
  await vi.waitFor(() => expect(requests).toHaveLength(1)); controller.abort(); await rejected;
});
it('bounds a stalled check with a distinct timeout error', async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50));
  route = (_req, res) => { res.writeHead(200); res.write('{'); };
  await expect(run('models')).rejects.toThrow('Provider probe timeout');
});
it('rejects missing saved providers, legacy native routes and invalid URLs before requesting', async () => {
  await expect(run('models', { draft: { providerName: 'missing', baseURL, model: '', supportsJsonMode: false } })).rejects.toThrow('config_changed');
  await expect(run('models', { stored: { kind: 'codex' } })).rejects.toThrow('unsupported');
  await expect(run('models', { stored: { kind: 'openai', piProvider: 'anthropic' } })).rejects.toThrow('unsupported');
  await expect(run('models', { draft: { baseURL: 'https://user:secret@example.invalid', model: '', supportsJsonMode: false } })).rejects.toThrow('invalid_input');
  expect(requests).toEqual([]);
});
