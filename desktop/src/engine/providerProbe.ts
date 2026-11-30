import { z } from 'zod';
import { ProviderSchema, resolveProviderEntry, type Config } from '@core/config.js';
import { createClient } from '@core/llm/client.js';
import type { ProviderProbeDraftDTO, ProviderProbeResultDTO } from '../shared/protocol.js';

const draftSchema = z.object({ providerName: z.string().min(1).max(256).optional(),
  baseURL: z.string().trim().min(1).max(4096), model: z.string().trim().max(256),
  newApiKey: z.string().trim().max(8192).optional(), supportsJsonMode: z.boolean() }).strict();
type Code = 'invalid_input' | 'unsupported' | 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' |
  'network' | 'timeout' | 'cancelled' | 'invalid_response' | 'too_large' | 'config_changed' | 'busy';
export class ProviderProbeError extends Error {
  constructor(readonly code: Code) { super(`Provider probe ${code}`); }
}
const limit = 2 * 1024 * 1024;

/** Explicit, ephemeral diagnostics; never saves configuration, history or library data. */
export async function probeProvider(options: {
  draft: ProviderProbeDraftDTO; action: 'models' | 'test'; stored?: unknown;
  config: Config; signal: AbortSignal; fetch?: typeof globalThis.fetch;
}): Promise<ProviderProbeResultDTO> {
  const parsed = draftSchema.safeParse(options.draft);
  if (!parsed.success || !['models', 'test'].includes(options.action)) throw new ProviderProbeError('invalid_input');
  const draft = parsed.data;
  if (draft.providerName && !options.stored) throw new ProviderProbeError('config_changed');
  const stored = (options.stored ?? {}) as Record<string, unknown>;
  if (stored.kind && stored.kind !== 'openai' || stored.piProvider) throw new ProviderProbeError('unsupported');
  const provider = ProviderSchema.safeParse({ ...stored, kind: 'openai', baseURL: draft.baseURL,
    model: draft.model || 'probe-model-list', supportsJsonMode: draft.supportsJsonMode,
    ...(draft.newApiKey ? { apiKey: draft.newApiKey } : {}) });
  if (!provider.success) throw new ProviderProbeError('invalid_input');
  let base: URL;
  try {
    base = new URL(draft.baseURL);
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.hash || base.search) throw new Error();
  } catch { throw new ProviderProbeError('invalid_input'); }
  const resolved = resolveProviderEntry(provider.data);
  const timeout = AbortSignal.timeout(20_000);
  const signal = AbortSignal.any([options.signal, timeout]);
  const transport = options.fetch ?? globalThis.fetch;
  // No credential-carrying redirects and no unbounded parsing of service responses.
  const boundedFetch: typeof globalThis.fetch = async (input, init) => {
    const response = await transport(input, { ...init, signal, redirect: 'manual' });
    if (!response.ok) {
      await response.body?.cancel();
      const code = response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' :
        [404, 405].includes(response.status) ? 'not_found' : response.status === 429 ? 'rate_limited' : 'network';
      throw new ProviderProbeError(code);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new ProviderProbeError('invalid_response');
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > limit) throw new ProviderProbeError('too_large');
        chunks.push(value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
    const headers = new Headers(response.headers);
    headers.delete('content-encoding'); headers.delete('content-length');
    const bytes = Buffer.concat(chunks);
    // Reject malformed envelopes before the SDK/security response restoration.
    try {
      const envelope = JSON.parse(bytes.toString('utf8'));
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new Error();
    } catch { throw new ProviderProbeError('invalid_response'); }
    return new Response(bytes, { status: response.status, headers });
  };
  let transportFailure: ProviderProbeError | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    try { return await boundedFetch(input, init); }
    catch (error) { if (error instanceof ProviderProbeError) transportFailure = error; throw error; }
  };
  try {
    signal.throwIfAborted();
    if (options.action === 'models') {
      const url = new URL(base.href.replace(/\/$/, '') + '/models');
      const response = await fetch(url, { headers: resolved.apiKey ? { Authorization: `Bearer ${resolved.apiKey}` } : {} });
      let body: { data?: unknown } | null;
      try { body = await response.json() as typeof body; } catch { throw new ProviderProbeError('invalid_response'); }
      if (!body || !Array.isArray(body.data)) throw new ProviderProbeError('invalid_response');
      const ids = body.data.map(item => typeof item === 'object' && item !== null ? item.id : undefined);
      if (ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 256 || /[\x00-\x1f\x7f]/.test(id))) throw new ProviderProbeError('invalid_response');
      const unique = [...new Set(ids as string[])].sort();
      signal.throwIfAborted();
      return { kind: 'models', models: unique.slice(0, 1000), truncated: unique.length > 1000 };
    }
    if (!draft.model) throw new ProviderProbeError('invalid_input');
    const client = createClient({ ...options.config, ...resolved, readOnly: true, requestTimeoutMs: 20_000 },
      { purpose: 'hydration', maxRetries: 0, fetch });
    const start = Date.now();
    const result = await client.chat.completions.create({ model: draft.model, max_tokens: 32,
      messages: [{ role: 'user', content: draft.supportsJsonMode ? 'Reply with the JSON object {"ok":true}.' : 'Reply with OK.' }],
      ...(draft.supportsJsonMode ? { response_format: { type: 'json_object' as const } } : {}) }, { signal });
    signal.throwIfAborted();
    const content = result?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim() || result.choices[0].finish_reason === 'length') throw new ProviderProbeError('invalid_response');
    if (draft.supportsJsonMode) {
      try {
        const parsed = JSON.parse(content);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      } catch { throw new ProviderProbeError('invalid_response'); }
    }
    return { kind: 'tested', model: draft.model, elapsedMs: Date.now() - start };
  } catch (error) {
    if (options.signal.aborted) throw new ProviderProbeError('cancelled');
    if (timeout.aborted) throw new ProviderProbeError('timeout');
    if (transportFailure) throw transportFailure;
    if (error instanceof ProviderProbeError) throw error;
    if (error instanceof SyntaxError) throw new ProviderProbeError('invalid_response');
    throw new ProviderProbeError('network');
  }
}
