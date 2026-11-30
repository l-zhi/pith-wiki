import path from 'node:path';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolResultSchema, ListToolsResultSchema, ToolListChangedNotificationSchema,
  type CallToolResult, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { ValidateFunction } from 'ajv';
import { resolveExecutable } from '../runtime/commandEnvironment.js';
import { compileMcpSchema } from './schema.js';
import { boundedStdioTransport } from './stdio.js';

const text = z.string().max(8192).regex(/^[^\0]*$/);
const remoteUrl = text.url().refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash && (url.protocol === 'https:'
    || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}, 'MCP requires HTTPS (HTTP is allowed only on loopback)');

/** Backend-only launch parameters. Reading a configuration never launches a process.
 * The host must obtain trust in a local command before calling connect(). Secrets are
 * supplied by the host, never discovered from arbitrary process.env entries.
 */
export const McpEndpointSchema = z.discriminatedUnion('transport', [
  z.object({
    transport: z.literal('stdio'), command: text.min(1), args: z.array(text).max(256).default([]),
    cwd: text.refine(value => path.isAbsolute(value), 'cwd must be absolute'),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), text).default({}),
  }).strict(),
  z.object({ transport: z.literal('http'), url: remoteUrl }).strict(),
  z.object({ transport: z.literal('sse'), url: remoteUrl }).strict(),
]);
export type McpEndpoint = z.input<typeof McpEndpointSchema>;

export type McpErrorCode = 'configuration' | 'connect_failed' | 'closed' | 'timeout' | 'cancelled'
  | 'configuration_json' | 'configuration_size' | 'configuration_wrapper' | 'configuration_service'
  | 'configuration_fields' | 'configuration_transport' | 'configuration_variables'
  | 'configuration_missing_variable' | 'configuration_local' | 'configuration_url' | 'configuration_headers'
  | 'discovery_failed' | 'catalog_changed' | 'permission_denied' | 'unknown_tool'
  | 'invalid_arguments' | 'invalid_schema' | 'invalid_result' | 'call_failed' | 'limit_exceeded'
  | 'oauth_failed' | 'oauth_unsupported' | 'oauth_denied' | 'oauth_required';

/** Deliberately excludes transport messages, command lines and server error bodies:
 * they can echo credentials. "unknown" is never permission to replay a remote write.
 */
export class McpConnectionError extends Error {
  constructor(readonly code: McpErrorCode, readonly outcome: 'not_sent' | 'unknown' = 'not_sent') {
    super(`MCP ${code}${outcome === 'unknown' ? '; remote outcome is unknown, do not retry automatically' : ''}`);
    this.name = 'McpConnectionError';
  }
}

export interface McpOperationOptions { signal?: AbortSignal; timeoutMs?: number }
export interface McpConnectOptions extends McpOperationOptions {
  /** Resolved by the host from its secret store. Never returned in catalog/results. */
  auth?: { header: string; value: string };
}
export function validateMcpAuth(auth: NonNullable<McpConnectOptions['auth']>): void {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(auth.header)
    || /^(host|content-.*|accept|cookie|connection|origin|mcp-.*|proxy-.*|sec-.*|transfer-encoding)$/i.test(auth.header)
    || !auth.value || /[\r\n\0]/.test(auth.value)) throw new McpConnectionError('configuration');
  try { new Headers({ [auth.header]: auth.value }); } catch { throw new McpConnectionError('configuration'); }
}
export interface McpCallOptions extends McpOperationOptions {
  /** Required host policy/approval. Tool annotations never bypass this callback.
   * Only literal true permits dispatch; signal lets a waiting approval be dismissed.
   */
  authorize?: (tool: Tool, args: Record<string, unknown>, signal: AbortSignal) => Promise<boolean>;
}

const MAX_PAGES = 100, MAX_TOOLS = 1000, MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
type CatalogEntry = { tool: Tool; input: ValidateFunction; output?: ValidateFunction };

/** One live connection, no persistent store or second task system. The host owns its
 * lifecycle. Disconnecting only closes transport; it never touches imported files.
 * No reconnect/retry, sampling, roots, elicitation or server instructions injection.
 */
export class McpConnection {
  private readonly client = new Client({ name: 'pith', version: '0.3.0' }, { capabilities: {} });
  private readonly lifetime = new AbortController();
  private transport!: Transport;
  private closePromise?: Promise<void>;
  private catalog = new Map<string, CatalogEntry>();
  private revision = 0;
  private catalogReady = false;
  private refreshing = false;
  private transportError?: McpErrorCode;

  private constructor() {
    this.client.onclose = () => this.invalidate();
    this.client.onerror = () => { void this.close().catch(() => {}); };
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      this.revision++;
      this.catalogReady = false;
      this.catalog.clear();
    });
  }

  static async connect(endpoint: McpEndpoint, options: McpConnectOptions = {}): Promise<McpConnection> {
    const parsed = McpEndpointSchema.safeParse(endpoint);
    if (!parsed.success) throw new McpConnectionError('configuration');
    const connection = new McpConnection();
    try {
      connection.transport = connection.makeTransport(parsed.data, options.auth);
      // The SDK can close on initialization failure itself. Serialize all closes so
      // our caller still awaits the original process cleanup, not a second no-op.
      const close = connection.transport.close.bind(connection.transport);
      let closing: Promise<void> | undefined;
      // The stdio adapter resolves only after its child's close event. HTTP/SSE
      // still share one cleanup promise if the SDK and caller both close.
      connection.transport.close = () => (closing ??= close());
      await connection.operation(options, 'connect_failed', async signal => {
        await connection.client.connect(connection.transport, { signal });
        signal.throwIfAborted();
      });
      await connection.refreshTools(options);
      return connection;
    } catch (error) {
      await connection.close();
      throw error instanceof McpConnectionError ? error : new McpConnectionError('connect_failed');
    }
  }

  get connected(): boolean { return !this.lifetime.signal.aborted && this.catalogReady; }
  get tools(): Tool[] { return structuredClone([...this.catalog.values()].map(entry => entry.tool)); }

  /** Publish all pages atomically. A failed refresh removes the old callable catalog. */
  async refreshTools(options: McpOperationOptions = {}): Promise<Tool[]> {
    if (this.refreshing) throw new McpConnectionError('discovery_failed');
    this.refreshing = true;
    this.catalogReady = false;
    this.catalog.clear();
    const revision = ++this.revision;
    try {
      return await this.operation(options, 'discovery_failed', async signal => {
        const entries = new Map<string, CatalogEntry>();
        const cursors = new Set<string>();
        let cursor: string | undefined, bytes = 0;
        if (this.client.getServerCapabilities()?.tools) {
          for (let page = 0; ; page++) {
            if (page >= MAX_PAGES) throw new McpConnectionError('limit_exceeded');
            // SDK listTools caches only its last page. Keep our own validators for
            // every page so earlier tools cannot lose their output contract.
            const result = await this.client.request({ method: 'tools/list', params: cursor ? { cursor } : {} },
              ListToolsResultSchema, { signal });
            bytes += Buffer.byteLength(JSON.stringify(result));
            if (bytes > MAX_CATALOG_BYTES || entries.size + result.tools.length > MAX_TOOLS)
              throw new McpConnectionError('limit_exceeded');
            for (const tool of result.tools) {
              if (entries.has(tool.name)) throw new McpConnectionError('discovery_failed');
              try {
                entries.set(tool.name, { tool, input: compileMcpSchema(tool.inputSchema),
                  output: tool.outputSchema ? compileMcpSchema(tool.outputSchema) : undefined });
              } catch { throw new McpConnectionError('invalid_schema'); }
            }
            if (!result.nextCursor) break;
            if (cursors.has(result.nextCursor)) throw new McpConnectionError('discovery_failed');
            cursors.add(result.nextCursor); cursor = result.nextCursor;
          }
        }
        signal.throwIfAborted();
        if (revision !== this.revision) throw new McpConnectionError('catalog_changed');
        this.catalog = entries; this.catalogReady = true;
        return this.tools;
      });
    } finally { this.refreshing = false; }
  }

  async callTool(name: string, args: Record<string, unknown>, options: McpCallOptions = {}): Promise<CallToolResult> {
    let sent = false;
    try {
      return await this.operation(options, 'call_failed', async signal => {
        if (!this.catalogReady) throw new McpConnectionError('catalog_changed');
        const revision = this.revision;
        const entry = this.catalog.get(name);
        if (!entry) throw new McpConnectionError('unknown_tool');
        // Required task-augmented tools need a durable protocol not implemented here.
        if (entry.tool.execution?.taskSupport === 'required') throw new McpConnectionError('permission_denied');
        let snapshot: Record<string, unknown>;
        try {
          const json = JSON.stringify(args);
          if (Buffer.byteLength(json) > MAX_PAYLOAD_BYTES) throw new Error('too large');
          snapshot = JSON.parse(json);
          if (!snapshot || Array.isArray(snapshot) || typeof snapshot !== 'object' || !entry.input(snapshot))
            throw new Error('invalid input');
        } catch { throw new McpConnectionError('invalid_arguments'); }
        if (!options.authorize || await options.authorize(structuredClone(entry.tool), structuredClone(snapshot), signal) !== true)
          throw new McpConnectionError('permission_denied');
        signal.throwIfAborted();
        if (revision !== this.revision || !this.catalogReady) throw new McpConnectionError('catalog_changed');
        sent = true;
        const result = await this.client.request({ method: 'tools/call', params: { name, arguments: snapshot } },
          CallToolResultSchema, { signal });
        signal.throwIfAborted();
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_PAYLOAD_BYTES) throw new McpConnectionError('limit_exceeded');
        if (entry.output && ((!result.isError && !result.structuredContent)
          || (result.structuredContent && !entry.output(result.structuredContent))))
          throw new McpConnectionError('invalid_result');
        return result;
      });
    } catch (error) {
      const code = error instanceof McpConnectionError ? error.code : 'call_failed';
      // A cancelled SDK request can leave its underlying HTTP POST pending. Close
      // the connection after an uncertain dispatched call; never replay it.
      if (sent && (code === 'timeout' || code === 'cancelled')) await this.close();
      throw new McpConnectionError(code, sent ? 'unknown' : 'not_sent');
    }
  }

  close(): Promise<void> {
    this.invalidate();
    return this.closePromise ??= this.transport?.close() ?? Promise.resolve();
  }

  private invalidate(): void {
    this.lifetime.abort(); this.catalogReady = false; this.catalog.clear(); this.revision++;
  }

  private async operation<T>(options: McpOperationOptions, fallback: McpErrorCode, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new McpConnectionError('configuration');
    if (this.lifetime.signal.aborted) throw new McpConnectionError('closed');
    if (options.signal?.aborted) throw new McpConnectionError('cancelled');
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const signal = AbortSignal.any([this.lifetime.signal, timeout.signal, ...(options.signal ? [options.signal] : [])]);
    let onAbort!: () => void;
    try {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new McpConnectionError(options.signal?.aborted ? 'cancelled'
          : timeout.signal.aborted ? 'timeout' : this.transportError ?? 'closed'));
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([run(signal), aborted]);
    } catch (error) {
      if (signal.aborted) throw new McpConnectionError(options.signal?.aborted ? 'cancelled'
        : timeout.signal.aborted ? 'timeout' : this.transportError ?? 'closed');
      throw error instanceof McpConnectionError ? error : new McpConnectionError(fallback);
    } finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
  }

  private makeTransport(endpoint: z.output<typeof McpEndpointSchema>, auth?: McpConnectOptions['auth']): Transport {
    if (endpoint.transport === 'stdio') {
      if (auth) throw new McpConnectionError('configuration');
      const command = resolveExecutable(endpoint.command, { ...getDefaultEnvironment(), ...endpoint.env }, endpoint.cwd);
      if (!command) throw new McpConnectionError('configuration');
      return boundedStdioTransport({ command, args: endpoint.args, cwd: endpoint.cwd, env: endpoint.env }, MAX_PAYLOAD_BYTES, () => {
        this.transportError = 'limit_exceeded';
        void this.close().catch(() => {});
      });
    }
    const url = new URL(endpoint.url);
    const headers = new Headers();
    if (auth) {
      validateMcpAuth(auth);
      headers.set(auth.header, auth.value);
    }
    // Never forward a credential through a redirect or an SSE endpoint on another
    // origin. Redirects are reported so the user can configure the final URL.
    const guardedFetch: typeof fetch = async (input, init) => {
      const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (target.origin !== url.origin || target.username || target.password) throw new McpConnectionError('configuration');
      const response = await fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any([
        this.lifetime.signal, ...(init?.signal ? [init.signal] : []),
      ]) });
      if (!response.body) return response;
      const sse = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream';
      let bytes = 0, lineBytes = 0, skipLF = false;
      const overflow = () => {
        this.transportError = 'limit_exceeded';
        void this.close().catch(() => {});
        throw new McpConnectionError('limit_exceeded');
      };
      // Bound decoded wire bytes before Response.json/text or the SSE parser can
      // accumulate them. SSE is long-lived: apply the limit to each event, not
      // the total stream; count incomplete lines and events too.
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (!sse) {
            bytes += chunk.byteLength;
            if (bytes > MAX_PAYLOAD_BYTES) overflow();
          } else for (const byte of chunk) {
            if (skipLF && byte === 10) {
              skipLF = false;
              if (bytes > 0 && ++bytes > MAX_PAYLOAD_BYTES) overflow();
              continue;
            }
            skipLF = false;
            if (++bytes > MAX_PAYLOAD_BYTES) overflow();
            if (byte === 10 || byte === 13) {
              if (lineBytes === 0) bytes = 0;
              lineBytes = 0; skipLF = byte === 13;
            } else lineBytes++;
          }
          controller.enqueue(chunk);
        },
      }));
      const bounded = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      // EventSource uses the effective response URL for its event origin.
      Object.defineProperty(bounded, 'url', { value: response.url });
      return bounded;
    };
    const options = { requestInit: { headers }, fetch: guardedFetch };
    if (endpoint.transport === 'sse') return new SSEClientTransport(url, options);
    return new StreamableHTTPClientTransport(url, { ...options,
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
  }
}
