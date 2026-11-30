import { describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { createTelemetry, noTelemetry, telemetryEndpoint } from '../src/telemetry.js';
import { previewConfigFile } from '../src/config.js';

function collector() {
  const spans: ReadableSpan[] = [];
  const exporter: SpanExporter = { export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {} };
  return { spans, exporter };
}
const endpoint = 'http://127.0.0.1:6006/v1/traces';

describe('optional content-free telemetry', () => {
  it('is no-op without explicit opt-in and accepts old config unchanged', async () => {
    const { exporter, spans } = collector();
    expect(await createTelemetry({}, exporter)).toBe(noTelemetry);
    expect(await createTelemetry({ enabled: true }, exporter)).toBe(noTelemetry);
    expect(await createTelemetry({ enabled: true, endpoint: 'not a URL' }, exporter)).toBe(noTelemetry);
    expect(previewConfigFile({}).telemetry).toBeUndefined();
    expect(previewConfigFile({ telemetry: { enabled: true, endpoint } }).telemetry).toEqual({ enabled: true, endpoint });
    noTelemetry.start('session.turn').end(); await noTelemetry.close(); expect(spans).toEqual([]);
  });

  it('restricts transport to explicit HTTPS or local HTTP without query credentials', () => {
    for (const url of ['http://example.com/v1/traces', 'https://user:secret@example.com/v1/traces', 'https://example.com/v1/traces?key=secret', 'file:///v1/traces'])
      expect(() => telemetryEndpoint(url)).toThrow();
    expect(telemetryEndpoint(endpoint)).toBe(endpoint);
    expect(telemetryEndpoint('https://example.com/proxy/v1/traces')).toBe('https://example.com/proxy/v1/traces');
  });

  it('links async children without crossing concurrent turns and strips all free text', async () => {
    const { exporter, spans } = collector(); const telemetry = await createTelemetry({ enabled: true, endpoint }, exporter);
    const secret = 'PRIVATE_SENTINEL_13800138000';
    const a = telemetry.start('session.turn', { sessionId: secret, ...{ input: secret, path: secret } });
    const b = telemetry.start('session.turn', { sessionId: 'second' });
    await Promise.all([a.within(async () => { await Promise.resolve(); telemetry.start('model.request', { model: secret }).end('ok', { inputTokens: 12, outputTokens: 3 }); }),
      b.within(async () => { await Promise.resolve(); telemetry.start('tool.call', { tool: secret }).end('error'); })]);
    a.end(); a.end('error'); b.end(); await telemetry.close();
    expect(spans).toHaveLength(4);
    const first = spans.find(s => s.name === 'model.request')!;
    const other = spans.find(s => s.name === 'tool.call')!;
    const roots = spans.filter(s => s.name === 'session.turn');
    expect(first.spanContext().traceId).not.toBe(other.spanContext().traceId);
    expect(roots.map(s => s.spanContext().spanId)).toContain(first.parentSpanContext?.spanId);
    expect(roots.map(s => s.spanContext().spanId)).toContain(other.parentSpanContext?.spanId);
    expect(first.attributes['llm.token_count.prompt']).toBe(12);
    expect(JSON.stringify(spans.map(s => ({ name: s.name, attributes: s.attributes, events: s.events, status: s.status, resource: s.resource.attributes })))).not.toContain(secret);
    telemetry.start('session.turn').end(); expect(spans).toHaveLength(4);
  });

  it('bounds buffering and shutdown even when an exporter never answers', async () => {
    let count = 0;
    const telemetry = await createTelemetry({ enabled: true, endpoint }, {
      export(spans) { count += spans.length; }, shutdown: () => new Promise<void>(() => {}),
    });
    for (let i = 0; i < 2000; i++) telemetry.start('queue.attempt', { jobId: 'same-job', attempt: i }).end();
    const started = Date.now(); await telemetry.close();
    expect(Date.now() - started).toBeLessThan(2200);
    expect(count).toBeLessThanOrEqual(288);
  });

  it('sends actual OTLP protobuf, ignores ambient headers and refuses redirects', async () => {
    const received: { body: Buffer; headers: http.IncomingHttpHeaders; path: string }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []; req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => { received.push({ body: Buffer.concat(chunks), headers: req.headers, path: req.url! });
        res.writeHead(302, { location: '/unexpected' }); res.end(); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing fixture address');
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'x-hidden=SHOULD_NOT_SEND');
    try {
      const telemetry = await createTelemetry({ enabled: true, endpoint: `http://127.0.0.1:${address.port}/v1/traces`, apiKey: 'selected-key' });
      telemetry.start('session.turn', { sessionId: 'PRIVATE_SESSION' }).end('error');
      await telemetry.close();
      expect(received).toHaveLength(1);
      expect(received[0].path).toBe('/v1/traces');
      expect(received[0].headers['content-type']).toBe('application/x-protobuf');
      expect(received[0].headers.authorization).toBe('Bearer selected-key');
      expect(received[0].headers['x-hidden']).toBeUndefined();
      expect(received[0].body.toString()).toContain('session.turn');
      expect(received[0].body.toString()).not.toContain('PRIVATE_SESSION');
      expect(() => JSON.parse(received[0].body.toString())).toThrow();
    } finally { vi.unstubAllEnvs(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});
