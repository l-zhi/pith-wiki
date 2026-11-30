import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Context, Attributes } from '@opentelemetry/api';
import type { SpanExporter } from '@opentelemetry/sdk-trace';

type Operation = 'session.turn' | 'queue.attempt' | 'model.request' | 'tool.call' | 'context.build';
type Outcome = 'ok' | 'error' | 'cancelled' | 'pending' | 'skipped';
type Metadata = { sessionId?: string; jobId?: string; model?: string; tool?: string; attempt?: number };
type Metrics = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
export interface TraceSpan {
  within<T>(work: () => T): T;
  end(outcome?: Outcome, metrics?: Metrics): void;
}
export interface Telemetry {
  start(name: Operation, metadata?: Metadata): TraceSpan;
  close(): Promise<void>;
}
const noopSpan: TraceSpan = { within: work => work(), end: () => {} };
export const noTelemetry: Telemetry = { start: () => noopSpan, close: async () => {} };

/** Hash identity only. No free-form attribute, input, output, path or exception surface. */
function attributes(metadata: Metadata): Attributes {
  const output: Attributes = {};
  for (const key of ['sessionId', 'jobId', 'model', 'tool'] as const) {
    const value = metadata[key];
    if (typeof value === 'string' && value.length)
      output[`pith.${key}.sha256`] = createHash('sha256').update(value).digest('hex');
  }
  if (Number.isSafeInteger(metadata.attempt) && metadata.attempt! >= 0) output['pith.attempt'] = metadata.attempt;
  return output;
}

export function telemetryEndpoint(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('Invalid telemetry endpoint');
  if (!url.pathname.endsWith('/v1/traces')) throw new Error('Telemetry endpoint must end in /v1/traces');
  return url.href;
}

/** Explicit HTTP transport, official OTLP encoder. No ambient OTEL headers, redirects or retry. */
async function httpExporter(endpoint: string, apiKey?: string): Promise<SpanExporter> {
  const { ProtobufTraceSerializer } = await import('@opentelemetry/otlp-transformer');
  const active = new Set<AbortController>(); let stopped = false;
  return {
    export(spans, callback) {
      if (stopped) { callback({ code: 1 }); return; }
      const abort = new AbortController(); active.add(abort);
      const timer = setTimeout(() => abort.abort(), 1000); timer.unref();
      void (async () => {
        try {
          const bytes = ProtobufTraceSerializer.serializeRequest(spans);
          if (!bytes) throw new Error('Encoding failed');
          const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: abort.signal,
            headers: { 'content-type': 'application/x-protobuf', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
            body: Buffer.from(bytes),
          });
          await response.body?.cancel();
          callback({ code: response.ok ? 0 : 1 });
        } catch { callback({ code: 1 }); }
        finally { clearTimeout(timer); active.delete(abort); }
      })();
    },
    shutdown: async () => { stopped = true; for (const abort of active) abort.abort(); },
  };
}

/** Opt-in, per-engine provider. No process-global registration or persistent diagnostic store. */
export async function createTelemetry(options: { enabled?: boolean; endpoint?: string; apiKey?: string },
  injectedExporter?: SpanExporter): Promise<Telemetry> {
  if (!options.enabled || !options.endpoint) return noTelemetry;
  try {
    const endpoint = telemetryEndpoint(options.endpoint);
    const [{ TracerProvider, BatchSpanProcessor, AlwaysOnSampler }, { resourceFromAttributes }, api] = await Promise.all([
      import('@opentelemetry/sdk-trace'), import('@opentelemetry/resources'), import('@opentelemetry/api'),
    ]);
    const exporter = injectedExporter ?? await httpExporter(endpoint, options.apiKey);
    const provider = new TracerProvider({ resource: resourceFromAttributes({ 'service.name': 'pith-desktop', 'openinference.project.name': 'pith-desktop' }),
      sampler: new AlwaysOnSampler(),
      spanLimits: { attributeCountLimit: 24, attributeValueLengthLimit: 96, eventCountLimit: 0, linkCountLimit: 0 },
      spanProcessors: [new BatchSpanProcessor({ exporter, maxQueueSize: 256, maxExportBatchSize: 32,
        scheduledDelayMillis: 1000, exportTimeoutMillis: 1200 })],
    });
    const tracer = provider.getTracer('pith', '1');
    const current = new AsyncLocalStorage<Context>(); let closed = false; let closing: Promise<void> | undefined;
    const kinds = { 'session.turn': 'AGENT', 'queue.attempt': 'CHAIN', 'model.request': 'LLM', 'tool.call': 'TOOL', 'context.build': 'RETRIEVER' } as const;
    return {
      start(name, metadata = {}) {
        if (closed || !Object.hasOwn(kinds, name)) return noopSpan;
        try {
          const parent = current.getStore() ?? api.ROOT_CONTEXT;
          const span = tracer.startSpan(name, { attributes: { ...attributes(metadata), 'openinference.span.kind': kinds[name] } }, parent);
          const context = api.trace.setSpan(parent, span); let ended = false;
          return {
            within: work => current.run(context, work),
            end(outcome = 'ok', metrics = {}) {
              if (ended) return; ended = true;
              try {
                const safeOutcome = ['ok', 'error', 'cancelled', 'pending', 'skipped'].includes(outcome) ? outcome : 'error';
                span.setAttribute('pith.outcome', safeOutcome);
                const fields = { inputTokens: 'llm.token_count.prompt', outputTokens: 'llm.token_count.completion',
                  cacheReadTokens: 'pith.cache_read_tokens', cacheWriteTokens: 'pith.cache_write_tokens' } as const;
                for (const key of Object.keys(fields) as Array<keyof Metrics>)
                  if (Number.isSafeInteger(metrics[key]) && metrics[key]! >= 0) span.setAttribute(fields[key], metrics[key]!);
                span.setStatus({ code: safeOutcome === 'error' ? api.SpanStatusCode.ERROR : safeOutcome === 'ok' ? api.SpanStatusCode.OK : api.SpanStatusCode.UNSET });
                span.end();
              } catch { /* Diagnostics cannot change business results. */ }
            },
          };
        } catch { return noopSpan; }
      },
      close() {
        if (closing) return closing;
        closed = true;
        closing = (async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([provider.shutdown().catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); })]);
          } finally {
            if (timer) clearTimeout(timer);
            try { void exporter.shutdown().catch(() => {}); } catch { /* Best effort only. */ }
            current.disable();
          }
        })();
        return closing;
      },
    };
  } catch { return noTelemetry; }
}
