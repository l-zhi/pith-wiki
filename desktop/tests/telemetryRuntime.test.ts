import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { describe, it, expect } from 'vitest';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { createTelemetry } from '@core/telemetry.js';
import { LibraryService } from '@core/wiki/library.js';
import { QueueStore } from '@core/wiki/queue/store.js';
import { runQueue } from '@core/wiki/queue/runner.js';
import { createHydrationService, type HydrationService, type HydrateInput } from '@core/wiki/hydration.js';
import { previewConfigFile } from '@core/config.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import { SessionManager } from '../src/engine/sessionManager.js';
import { PiCoreAgent } from '../src/engine/piCoreAgent.js';

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-tracing-runtime-'));
  const spans: ReadableSpan[] = [];
  const telemetry = await createTelemetry({ enabled: true, endpoint: 'http://127.0.0.1:6006/v1/traces' }, {
    export(batch, cb) { spans.push(...batch); cb({ code: 0 }); }, shutdown: async () => {},
  });
  return { root, spans, telemetry, cleanup: async () => { await telemetry.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

describe('tracing actual execution paths', () => {
  it('links persisted session turns, real pi requests and tools without exporting content', async () => {
    const { root, spans, telemetry, cleanup } = await setup();
    try {
      const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('read_fixture', { text: 'SECRET_ARGUMENT' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('SECRET_RESPONSE'),
      ]);
      const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'SECRET_PROMPT', telemetry,
        tools: [{ name: 'read_fixture', description: 'fixture', parameters: { type: 'object', properties: { text: { type: 'string' } } },
          execute: async () => ({ ok: true, text: 'SECRET_SOURCE' }) }] });
      const sessions = new SessionManager(new SessionStore(path.join(root, 'sessions')), () => ({ agent, model: 'fixture' }), () => {}, '', undefined, telemetry);
      const session = sessions.create(); expect(await sessions.send(session.id, 'SECRET_USER')).toEqual({ error: undefined });
      await telemetry.close();
      const turn = spans.find(s => s.name === 'session.turn')!;
      expect(spans.map(s => s.name).sort()).toEqual(['model.request', 'model.request', 'session.turn', 'tool.call']);
      expect(spans.every(s => s.spanContext().traceId === turn.spanContext().traceId)).toBe(true);
      expect(spans.filter(s => s !== turn).every(s => s.parentSpanContext?.spanId === turn.spanContext().spanId)).toBe(true);
      expect(JSON.stringify(spans.map(s => s.attributes))).not.toContain('SECRET_');
      expect(spans.every(s => s.attributes['pith.outcome'] === 'ok')).toBe(true);
    } finally { await cleanup(); }
  });

  it('records a failed retry and successful attempt as separate traces for the same job', async () => {
    const { root, spans, telemetry, cleanup } = await setup();
    try {
      const file = path.join(root, 'document.md'); fs.writeFileSync(file, 'Synthetic input');
      const library = new LibraryService(path.join(root, 'wiki'), { persist: false });
      const store = new QueueStore(path.join(root, 'queue.json'));
      store.mutate(state => { state.jobs['job-1'] = { id: 'job-1', file, collection: 'work', status: 'pending', attempts: 0,
        force: false, enqueuedAt: new Date().toISOString() }; });
      let calls = 0;
      const hydrator = { hydrate: async (input: HydrateInput) => {
        if (++calls === 1) throw new Error('SECRET_FAILED_SOURCE');
        return { id: 'result', title: 'Result', summary: '', tags: [], links: [], content: 'Body', collection: input.collectionId,
          source: input.source, updated: new Date().toISOString() };
      } } as unknown as HydrationService;
      expect(await runQueue({ store, library, hydrator, telemetry, concurrency: 1, maxAttempts: 2, backoffMs: [0],
        signal: new AbortController().signal, logDir: path.join(root, 'logs'), log: () => {} })).toMatchObject({ ok: 1, dead: 0 });
      await telemetry.close();
      expect(spans).toHaveLength(2);
      expect(spans.map(s => s.attributes['pith.attempt'])).toEqual([1, 2]);
      expect(spans.map(s => s.attributes['pith.outcome'])).toEqual(['error', 'ok']);
      expect(spans[0].attributes['pith.jobId.sha256']).toBe(spans[1].attributes['pith.jobId.sha256']);
      expect(spans[0].spanContext().traceId).not.toBe(spans[1].spanContext().traceId);
      expect(JSON.stringify(spans.map(s => s.attributes))).not.toContain('SECRET_');
    } finally { await cleanup(); }
  });

  it('records structured Wiki model usage through the real HTTP client without exporting source text', async () => {
    const { root, spans, telemetry, cleanup } = await setup();
    const server = http.createServer((req, res) => {
      req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ id: 'fixture', title: 'Fixture', summary: 'Summary',
          content: 'Body', tags: [], links: [] }) } }], usage: { prompt_tokens: 17, completion_tokens: 8, total_tokens: 25 } })); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('fixture address');
    try {
      const config = previewConfigFile({}, { workspaceRoot: root, wikiRoot: path.join(root, 'wiki'),
        baseURL: `http://127.0.0.1:${address.port}/v1`, model: 'fixture', apiKey: 'LOCAL_FIXTURE_KEY', activeProvider: '', securityEnabled: false });
      const library = new LibraryService(config.wikiRoot, { persist: false });
      const service = createHydrationService(config, library, { telemetry });
      const attempt = telemetry.start('queue.attempt', { jobId: 'job-1', attempt: 1 });
      const entry = await attempt.within(() => service.hydrate({ rawContent: 'PRIVATE_SOURCE_SENTINEL', collectionId: 'work', source: { type: 'inline' } }));
      attempt.end(); expect(entry.id).toBe('fixture');
      await telemetry.close();
      const request = spans.find(s => s.name === 'model.request')!;
      expect(request.attributes).toMatchObject({ 'llm.token_count.prompt': 17, 'llm.token_count.completion': 8, 'pith.outcome': 'ok' });
      expect(request.spanContext().traceId).toBe(spans.find(s => s.name === 'queue.attempt')!.spanContext().traceId);
      expect(JSON.stringify(spans.map(s => s.attributes))).not.toContain('PRIVATE_SOURCE_SENTINEL');
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await cleanup(); }
  });
});
