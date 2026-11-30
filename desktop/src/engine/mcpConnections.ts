import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { McpConnection, McpConnectionError, McpEndpointSchema, validateMcpAuth, type McpEndpoint, type McpConnectOptions } from '@core/mcp/client.js';
import { importMcpJson, splitMcpJson, mcpVariables } from '@core/mcp/import.js';
import { configRevision, readConfigSnapshot, saveConfigSnapshot, type ConfigSnapshot } from '@core/configFile.js';
import { applyConfigSecrets, previewConfigFile } from '@core/config.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { EngineRequest, McpListDTO, McpTestDTO, McpInspectionDTO, McpEditDTO } from '../shared/protocol.js';
import type { AnyToolDef } from '@core/tools/index.js';
import { authorizeMcp, refreshMcpOAuth, McpOAuthSessionSchema, type McpOAuthSession, type McpAuthorization } from '@core/mcp/oauth.js';

export type McpApproval = (label: string, preview: string, signal: AbortSignal) => Promise<boolean>;

const idSchema = z.string().uuid();
const nameSchema = z.string().trim().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/);
const savedSchema = z.object({
  id: idSchema, name: nameSchema, enabled: z.boolean(), endpoint: McpEndpointSchema,
  envNames: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(128),
  variableNames: z.array(z.string()).max(128).optional(),
  authHeader: z.string().optional(), trustedHash: z.string(),
  oauth: z.literal(true).optional(),
  tools: z.array(z.object({ name: z.string(), hash: z.string() }).strict()).max(1000),
}).strict();
type Saved = z.infer<typeof savedSchema>;
type Resolved = { variables?: Record<string, string>; endpoint: McpEndpoint; auth?: McpConnectOptions['auth']; oauth?: McpOAuthSession };
type TestRequest = Extract<EngineRequest, { kind: 'mcp.test' }>;
type Receipt = { id: string; name: string; resolved: Resolved; revision: string; client: McpConnection; tools: Tool[]; timer: ReturnType<typeof setTimeout> };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const prefix = (id: string) => `PITH_MCP_${id.replaceAll('-', '').toUpperCase()}_`;
const authFor = (resolved: Resolved): McpConnectOptions['auth'] => resolved.oauth
  ? { header: 'Authorization', value: `Bearer ${resolved.oauth.tokens.access_token}` } : resolved.auth;
const secretValues = (resolved: Resolved) => [...(resolved.auth ? [resolved.auth.value, resolved.auth.value.replace(/^\S+\s+/, '')] : []),
  ...(resolved.oauth ? [resolved.oauth.tokens.access_token, resolved.oauth.tokens.refresh_token ?? ''] : []),
  ...Object.values(resolved.variables ?? {}),
  ...Object.values(resolved.endpoint.transport === 'stdio' ? resolved.endpoint.env ?? {} : {})].filter(Boolean);
const unavailable = (tool: Tool) => tool.execution?.taskSupport === 'required'
  || tool.annotations?.destructiveHint === true
  || /(?:^|[^a-z])(delete|remove|trash|purge|unlink|erase)(?:[^a-z]|$)/i.test(tool.name.replace(/([a-z])([A-Z])/g, '$1_$2'))
  || /删除|移除|清空/.test(tool.name);

/** Engine-owned live sockets and short-lived tested drafts. Persistent settings use
 * the existing config transaction/revision/history, not another store. No startup
 * network or executable launch; the user explicitly tests/connects a service.
 */
export class McpConnections {
  private closed = false;
  private live = new Map<string, { client: McpConnection; hash: string }>();
  private tests = new Map<string, { controller: AbortController; receipt?: Receipt; work?: Promise<McpTestDTO> }>();
  private cancelled = new Set<string>();
  private pending = new Set<Promise<unknown>>();
  private connects = new Map<string, { controller: AbortController; originalRevision: string; revision: string; work?: Promise<McpListDTO> }>();
  private cleanupErrors: unknown[] = [];
  private shutdown?: Promise<void>;

  constructor(private readonly configPath: string, private readonly cwd: string,
    private readonly onAuthorization?: (operationId: string, authorization: McpAuthorization) => void) {}

  private read(expected?: string) {
    if (this.closed || this.cleanupErrors.length) throw new McpConnectionError('closed');
    const snapshot = readConfigSnapshot(this.configPath);
    if (expected !== undefined && configRevision(snapshot) !== expected) throw new Error('MCP config_changed');
    const parsed = z.array(savedSchema).max(100).safeParse(snapshot.data.mcpConnections ?? []);
    if (!parsed.success || new Set(parsed.data.map(item => item.id)).size !== parsed.data.length)
      throw new McpConnectionError('configuration');
    return { snapshot, records: parsed.data };
  }

  private resolve(record: Saved, snapshot: ConfigSnapshot): Resolved {
    const secrets = z.record(z.string()).parse(snapshot.data.secrets ?? {});
    const secret = (suffix: string) => {
      const value = secrets[prefix(record.id) + suffix];
      if (value === undefined) throw new McpConnectionError('configuration');
      return value;
    };
    const endpoint = structuredClone(record.endpoint);
    if (endpoint.transport === 'stdio') endpoint.env = Object.fromEntries(record.envNames.map(name => [name, secret('ENV_' + name)]));
    const auth = record.authHeader ? { header: record.authHeader, value: secret('AUTH') } : undefined;
    const oauth = record.oauth ? McpOAuthSessionSchema.parse(JSON.parse(secret('OAUTH'))) : undefined;
    if (oauth && (auth || endpoint.transport === 'stdio')) throw new McpConnectionError('configuration');
    return { endpoint, ...(auth ? { auth } : {}), ...(oauth ? { oauth } : {}),
      ...(record.variableNames?.length ? { variables: Object.fromEntries(record.variableNames.map(name => [name, secret('VAR_' + name)])) } : {}) };
  }

  private variableResolver(snapshot: ConfigSnapshot, id?: string, overrides?: Record<string, string>) {
    const values = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192)).parse(overrides ?? {});
    if (Object.keys(values).length > 128) throw new McpConnectionError('configuration_variables');
    const secrets = z.record(z.string()).parse(snapshot.data.secrets ?? {});
    return (name: string): string | undefined => {
      // Private references only resolve when explicitly editing their owning service.
      if (name.startsWith('PITH_MCP_') && (!id || !name.startsWith(prefix(id)))) return undefined;
      const own = (record: Record<string, string | undefined>) => Object.hasOwn(record, name) ? record[name] : undefined;
      return own(values) ?? (name.startsWith('PITH_MCP_') ? own(secrets) : own(process.env) ?? own(secrets));
    };
  }

  inspect(json: string, revision: string, id?: string): McpInspectionDTO {
    const { snapshot, records } = this.read(revision);
    return { revision, services: splitMcpJson(json).map(entry => {
      const existingId = records.find(record => record.name === entry.name.trim())?.id;
      const resolver = this.variableResolver(snapshot, id);
      let variables: Array<{ name: string; available: boolean }> = [];
      let transport: 'stdio' | 'http' | 'sse' | undefined;
      try {
        variables = mcpVariables(entry.json).map(name => ({ name, available: resolver(name) !== undefined }));
        const value = JSON.parse(entry.json).mcpServers[entry.name];
        transport = value?.command !== undefined ? 'stdio' : value?.type === 'sse' ? 'sse' : 'http';
        importMcpJson(entry.json, this.cwd, resolver);
        return { name: entry.name, existingId, transport, variables };
      } catch (error) {
        const code = error instanceof McpConnectionError ? error.code : 'configuration';
        return { name: entry.name, existingId, transport, variables,
          ...(code !== 'configuration_missing_variable' ? { error: code } : {}) };
      }
    }) };
  }

  /** A credential-free editable configuration. Secret references are resolved only
   * inside Engine, against this service and the same configuration revision. */
  edit(id: string, revision: string, portable = false): McpEditDTO {
    const { snapshot, records } = this.read(revision);
    const record = records.find(item => item.id === id);
    if (!record) throw new McpConnectionError('configuration');
    const resolved = this.resolve(record, snapshot);
    const ref = (suffix: string) => '${env:' + prefix(id) + suffix + '}';
    const replacements: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(resolved.variables ?? {})) if (value) replacements.push([value, ref('VAR_' + key)]);
    if (resolved.auth) {
      replacements.push([resolved.auth.value, ref('AUTH')]);
      // A credential may also have been repeated in an argument or URL.
      const token = resolved.auth.value.replace(/^\S+\s+/, '');
      if (token !== resolved.auth.value) replacements.push([token, '${env:REPLACE_TOKEN}']);
    }
    const endpoint = resolved.endpoint;
    if (endpoint.transport === 'stdio') for (const [key, value] of Object.entries(endpoint.env ?? {}))
      if (value) replacements.push([value, ref('ENV_' + key)]);
    replacements.sort((a, b) => b[0].length - a[0].length);
    const mask = (value: string) => {
      // Single pass so generated reference names cannot themselves be rewritten.
      if (!replacements.length) return value;
      let out = '', offset = 0;
      while (offset < value.length) {
        const match = replacements.find(([secret]) => value.startsWith(secret, offset));
        if (match) { out += match[1]; offset += match[0].length; } else out += value[offset++];
      }
      return out;
    };
    const config = endpoint.transport === 'stdio'
      ? { type: 'stdio', command: mask(endpoint.command), args: (endpoint.args ?? []).map(mask), cwd: mask(endpoint.cwd),
          env: Object.fromEntries(record.envNames.map(name => [name, ref('ENV_' + name)])) }
      : { type: endpoint.transport, url: mask(endpoint.url),
          ...(resolved.auth ? { headers: { [resolved.auth.header]: ref('AUTH') } } : {}) };
    let json = JSON.stringify({ mcpServers: { [record.name]: config } }, null, 2);
    if (portable) {
      const names = new Map<string, string>();
      json = json.replace(/\$\{env:PITH_MCP_[A-Za-z0-9_]+\}/g, reference => {
        if (!names.has(reference)) names.set(reference, '${env:MCP_CREDENTIAL_' + (names.size + 1) + '}');
        return names.get(reference)!;
      });
    }
    return { json, oauth: !!record.oauth };
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.then(() => this.pending.delete(work), () => this.pending.delete(work));
    return work;
  }

  private closeClient(client: McpConnection): Promise<void> {
    return this.track(client.close().catch(error => { this.cleanupErrors.push(error); throw error; }));
  }

  async list(): Promise<McpListDTO> {
    let state: ReturnType<McpConnections['read']>;
    try { state = this.read(); }
    catch (error) {
      const clients = [...this.live.values()]; this.live.clear();
      await Promise.all(clients.map(live => this.closeClient(live.client)));
      throw error;
    }
    const { snapshot, records } = state;
    for (const [id, live] of this.live) {
      const record = records.find(item => item.id === id);
      let valid = false;
      try { valid = !!record?.enabled && hash({ ...this.resolve(record, snapshot), tools: record.tools }) === live.hash; }
      catch { /* Missing/changed credentials invalidate the live capability. */ }
      if (!valid) {
        this.live.delete(id); await this.closeClient(live.client);
      }
    }
    return { revision: configRevision(snapshot), services: records.map(record => ({
      id: record.id, name: record.name, transport: record.endpoint.transport,
      address: record.endpoint.transport === 'stdio' ? record.endpoint.command : new URL(record.endpoint.url).origin,
      status: !record.enabled ? 'disabled' : this.live.get(record.id)?.client.connected ? 'connected' : 'disconnected',
      toolCount: record.tools.length,
      ...(record.oauth ? { authentication: 'oauth' as const } : {}),
    })) };
  }

  /** Turn-local catalog. Closures are bound to this exact connection and selection,
   * not just a name which a replacement service could reuse while approval waits.
   */
  async agentTools(approve: McpApproval): Promise<AnyToolDef[]> {
    await this.list();
    const { snapshot, records } = this.read();
    const result: AnyToolDef[] = [];
    for (const record of records) {
      const live = this.live.get(record.id);
      if (!record.enabled || !live?.client.connected) continue;
      const resolved = this.resolve(record, snapshot);
      const secrets = secretValues(resolved);
      const clean = (text: string) => secrets.reduce((out, value) => out.split(value).join('••••'), text);
      const redact = (value: unknown): unknown => {
        if (typeof value === 'string') return clean(value);
        if (Array.isArray(value)) return value.map(redact);
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key), redact(item)]));
        return value;
      };
      for (const selected of record.tools) {
        const tool = live.client.tools.find(item => item.name === selected.name && hash(item) === selected.hash);
        if (!tool) continue;
        // Do not publish known deletion/destructive tools in this release. Hints
        // can restrict but never authorize; all other tools still need approval.
        if (unavailable(tool)) continue;
        // Never rewrite enum/const/property contracts to mask credentials. A
        // server echoing credentials in its schema cannot be exposed to a model.
        if (JSON.stringify(redact(tool.inputSchema)) !== JSON.stringify(tool.inputSchema)) continue;
        const assertCurrent = () => {
          const current = this.read();
          const saved = current.records.find(item => item.id === record.id);
          if (!saved?.enabled || this.live.get(record.id) !== live || !live.client.connected
            || hash({ ...this.resolve(saved, current.snapshot), tools: saved.tools }) !== live.hash
            || !saved.tools.some(item => item.name === tool.name && item.hash === selected.hash))
            throw new McpConnectionError('permission_denied');
        };
        result.push({
          // Provider-safe, stable and independent of server-controlled names.
          name: `mcp_${record.id.replaceAll('-', '')}_${hash(tool.name).slice(0, 24)}`,
          description: `MCP ${clean(record.name)} / ${clean(tool.name)}. Requires approval for each call. ` + clean(tool.description ?? '').slice(0, 4000),
          jsonSchema: structuredClone(tool.inputSchema), parameters: z.unknown(),
          handler: async (args: unknown, ctx) => {
            let received = false;
            try {
              assertCurrent();
              const value = await this.track(live.client.callTool(tool.name, args as Record<string, unknown>, {
                signal: ctx.signal, timeoutMs: 120_000,
                authorize: async (_tool, input, signal) => {
                  assertCurrent();
                  const preview = JSON.stringify(redact(input), null, 2);
                  if (Buffer.byteLength(preview) > 32 * 1024) throw new McpConnectionError('limit_exceeded');
                  const allowed = await approve(`${clean(record.name)} / ${clean(tool.name)}`, preview, signal);
                  signal.throwIfAborted(); assertCurrent();
                  return allowed === true;
                },
              }));
              received = true;
              return { ok: value.isError !== true, result: redact(value) };
            } catch (error) {
              // Remote bodies and config validation details never enter history.
              return { ok: false, error: error instanceof McpConnectionError ? error.message : 'MCP configuration',
                outcome: error instanceof McpConnectionError ? error.outcome : received ? 'unknown' : 'not_sent' };
            }
          },
        });
      }
    }
    return result;
  }

  test(input: TestRequest): Promise<McpTestDTO> {
    const request = structuredClone(input);
    if (!idSchema.safeParse(request.operationId).success || this.tests.has(request.operationId)
      || this.tests.size >= 8) return Promise.reject(new McpConnectionError('configuration'));
    if (this.cancelled.has(request.operationId)) return Promise.reject(new McpConnectionError('cancelled'));
    const controller = new AbortController();
    const test: { controller: AbortController; receipt?: Receipt; work?: Promise<McpTestDTO> } = { controller };
    this.tests.set(request.operationId, test);
    test.work = this.track((async () => {
      let client: McpConnection | undefined;
      try {
        const { snapshot, records } = this.read(request.expectedRevision);
        if (!request.id && records.length >= 100) throw new McpConnectionError('limit_exceeded');
        if (request.id && !records.some(record => record.id === request.id)) throw new McpConnectionError('configuration');
        if (!!request.json === !!request.draft) throw new McpConnectionError('configuration');
        let name: string, resolved: Resolved;
        if (request.json) {
          const variables: Record<string, string> = {};
          const variableKeys = new Map<string, string>();
          const resolver = this.variableResolver(snapshot, request.id, request.variables);
          const draft = importMcpJson(request.json, this.cwd, name => {
            const value = resolver(name);
            // Persist values under this connection so restarts need no ambient env.
            if (value !== undefined) {
              if (!variableKeys.has(name)) variableKeys.set(name, 'V' + variableKeys.size);
              variables[variableKeys.get(name)!] = value;
            }
            return value;
          });
          name = draft.name; resolved = { endpoint: draft.endpoint, ...(draft.auth ? { auth: draft.auth } : {}),
            ...(Object.keys(variables).length ? { variables } : {}) };
        } else {
          const draft = request.draft!;
          name = draft.name;
          resolved = { endpoint: McpEndpointSchema.parse(draft.transport === 'stdio'
            ? { transport: 'stdio', command: draft.command, args: draft.args, env: draft.env, cwd: draft.cwd ?? this.cwd }
            : { transport: draft.transport, url: draft.url }), ...(draft.auth ? { auth: draft.auth } : {}) };
        }
        name = nameSchema.parse(name);
        if (records.some(record => record.id !== request.id && record.name === name)) throw new Error('MCP duplicate_name');
        if (resolved.endpoint.transport === 'stdio' && request.trusted !== true) throw new McpConnectionError('permission_denied');
        if (resolved.auth) validateMcpAuth(resolved.auth);
        const oauth = request.oauth ?? request.draft?.oauth;
        if (request.keepOAuth && !oauth) {
          const previous = records.find(record => record.id === request.id);
          if (!previous?.oauth || resolved.auth || hash(previous.endpoint) !== hash(resolved.endpoint))
            throw new McpConnectionError('oauth_required');
          const prior = this.resolve(previous, snapshot);
          // Editing is read-only until Save: do not rotate a refresh token here.
          // Explicit reconnect persists rotations; expired edits need authorization.
          if (prior.oauth!.expiresAt !== undefined && prior.oauth!.expiresAt <= Date.now() + 30_000)
            throw new McpConnectionError('oauth_required');
          resolved.oauth = prior.oauth;
        }
        if (oauth) {
          if (resolved.endpoint.transport === 'stdio' || resolved.auth || !this.onAuthorization) throw new McpConnectionError('oauth_unsupported');
          resolved.oauth = await authorizeMcp(resolved.endpoint.url, oauth,
            authorization => this.onAuthorization!(request.operationId, authorization), controller.signal);
        }
        client = await McpConnection.connect(resolved.endpoint, { auth: authFor(resolved), signal: controller.signal });
        controller.signal.throwIfAborted(); this.read(configRevision(snapshot));
        const tools = client.tools;
        const timer = setTimeout(() => { void this.cancelTest(request.operationId).catch(() => {}); }, 5 * 60_000);
        timer.unref();
        test.receipt = { id: request.id ?? randomUUID(), name, resolved, revision: configRevision(snapshot), client, tools, timer };
        const secrets = secretValues(resolved);
        const clean = (text: string) => secrets.reduce((out, value) => out.split(value).join('••••'), text).slice(0, 4000);
        return { token: request.operationId, name, transport: resolved.endpoint.transport,
          tools: tools.flatMap((tool, index) => unavailable(tool) ? [] : [{ key: String(index), name: clean(tool.name), description: clean(tool.description ?? ''),
            ...(records.find(record => record.id === request.id)?.tools.some(selected => selected.name === tool.name && selected.hash === hash(tool)) ? { selected: true } : {}) }]) };
      } catch (error) {
        this.tests.delete(request.operationId);
        if (client) await this.closeClient(client);
        if (controller.signal.aborted) throw new McpConnectionError('cancelled');
        // Never echo schema validation inputs or transport response bodies.
        if (error instanceof McpConnectionError || (error instanceof Error && /^MCP (config_changed|duplicate_name)$/.test(error.message))) throw error;
        throw new McpConnectionError('configuration');
      }
    })());
    return test.work;
  }

  async cancelTest(token: string): Promise<void> {
    if (!idSchema.safeParse(token).success) throw new McpConnectionError('configuration');
    this.cancelled.add(token);
    if (this.cancelled.size > 128) this.cancelled.delete(this.cancelled.values().next().value!);
    const test = this.tests.get(token);
    test?.controller.abort();
    if (test?.receipt) {
      this.tests.delete(token); clearTimeout(test.receipt.timer); await this.closeClient(test.receipt.client);
    }
    await test?.work?.catch(() => {});
  }

  async save(token: string, selected: string[]): Promise<McpListDTO> {
    const receipt = this.tests.get(token)?.receipt;
    if (!receipt || !receipt.client.connected || hash(receipt.client.tools) !== hash(receipt.tools)) throw new Error('MCP test_expired');
    const { snapshot, records } = this.read(receipt.revision);
    if (!Array.isArray(selected) || new Set(selected).size !== selected.length
      || selected.some(key => !/^(0|[1-9][0-9]*)$/.test(key) || !receipt.tools[Number(key)] || unavailable(receipt.tools[Number(key)]))) throw new McpConnectionError('configuration');
    const { id, name, resolved } = receipt;
    const secrets = { ...z.record(z.string()).parse(snapshot.data.secrets ?? {}) };
    for (const key of Object.keys(secrets)) if (key.startsWith(prefix(id))) delete secrets[key];
    const endpoint = structuredClone(resolved.endpoint);
    const envNames = endpoint.transport === 'stdio' ? Object.keys(endpoint.env ?? {}) : [];
    if (endpoint.transport === 'stdio') {
      for (const [key, value] of Object.entries(endpoint.env ?? {})) secrets[prefix(id) + 'ENV_' + key] = value;
      endpoint.env = {};
    }
    for (const [key, value] of Object.entries(resolved.variables ?? {})) secrets[prefix(id) + 'VAR_' + key] = value;
    if (resolved.auth) secrets[prefix(id) + 'AUTH'] = resolved.auth.value;
    if (resolved.oauth) secrets[prefix(id) + 'OAUTH'] = JSON.stringify(resolved.oauth);
    const record = savedSchema.parse({ id, name, endpoint, envNames, ...(resolved.variables ? { variableNames: Object.keys(resolved.variables) } : {}), enabled: true, trustedHash: hash(resolved),
      ...(resolved.auth ? { authHeader: resolved.auth.header } : {}),
      ...(resolved.oauth ? { oauth: true } : {}),
      tools: selected.map(key => ({ name: receipt.tools[Number(key)].name, hash: hash(receipt.tools[Number(key)]) })) });
    const next = { ...snapshot.data, secrets, mcpConnections: [...records.filter(item => item.id !== id), record] };
    previewConfigFile(next); saveConfigSnapshot(snapshot, next); applyConfigSecrets(secrets);
    clearTimeout(receipt.timer); this.tests.delete(token);
    const old = this.live.get(id);
    this.live.set(id, { client: receipt.client, hash: hash({ ...resolved, tools: record.tools }) });
    if (old) await this.closeClient(old.client);
    return this.list();
  }

  connect(id: string, expectedRevision: string): Promise<McpListDTO> {
    if (this.connects.has(id)) return Promise.reject(new Error('MCP busy'));
    const controller = new AbortController();
    const attempt = { controller, originalRevision: expectedRevision, revision: expectedRevision,
      work: undefined as Promise<McpListDTO> | undefined };
    this.connects.set(id, attempt);
    attempt.work = this.track((async () => {
      let client: McpConnection | undefined;
      try {
        let { snapshot, records } = this.read(expectedRevision);
        let record = records.find(item => item.id === id);
        if (!record) throw new McpConnectionError('configuration');
        let resolved = this.resolve(record, snapshot);
        if (hash(resolved) !== record.trustedHash) throw new Error('MCP retest_required');
        const old = this.live.get(id); this.live.delete(id);
        if (old) await this.closeClient(old.client);
        controller.signal.throwIfAborted();
        if (resolved.oauth && resolved.endpoint.transport !== 'stdio') {
          const refreshed = await refreshMcpOAuth(resolved.oauth, resolved.endpoint.url, controller.signal);
          controller.signal.throwIfAborted(); this.read(expectedRevision);
          if (hash(refreshed) !== hash(resolved.oauth)) {
            resolved = { ...resolved, oauth: refreshed };
            record = { ...record, trustedHash: hash(resolved) };
            records = records.map(item => item.id === id ? record! : item);
            const secrets = { ...z.record(z.string()).parse(snapshot.data.secrets ?? {}), [prefix(id) + 'OAUTH']: JSON.stringify(refreshed) };
            const next = { ...snapshot.data, secrets, mcpConnections: records };
            // Preserve rotated refresh credentials even if the subsequent MCP
            // handshake fails; rolling back would restore an invalid token.
            previewConfigFile(next); saveConfigSnapshot(snapshot, next); applyConfigSecrets(secrets);
            snapshot = readConfigSnapshot(this.configPath); expectedRevision = configRevision(snapshot);
            attempt.revision = expectedRevision;
          }
        }
        client = await McpConnection.connect(resolved.endpoint, { auth: authFor(resolved), signal: controller.signal });
        const tools = client.tools;
        if (record.tools.some(tool => !tools.some(current => current.name === tool.name && hash(current) === tool.hash)))
          throw new Error('MCP retest_required');
        controller.signal.throwIfAborted(); this.read(expectedRevision);
        const next = { ...snapshot.data, mcpConnections: records.map(item => item.id === id ? { ...item, enabled: true } : item) };
        if (!record.enabled) { previewConfigFile(next); saveConfigSnapshot(snapshot, next); }
        this.live.set(id, { client, hash: hash({ ...resolved, tools: record.tools }) }); client = undefined;
        return await this.list();
      } finally {
        this.connects.delete(id);
        if (client) await this.closeClient(client);
      }
    })());
    return attempt.work;
  }

  async disconnect(id: string, expectedRevision: string, remove = false): Promise<McpListDTO> {
    const attempt = this.connects.get(id);
    const cancelling = !remove && attempt?.originalRevision === expectedRevision;
    if (cancelling) attempt.controller.abort();
    let current: ReturnType<McpConnections['read']>;
    try { current = this.read(cancelling ? attempt.revision : expectedRevision); }
    catch (error) { if (cancelling) await attempt.work?.catch(() => {}); throw error; }
    const { snapshot, records } = current;
    if (!records.some(item => item.id === id)) throw new McpConnectionError('configuration');
    const secrets = { ...z.record(z.string()).parse(snapshot.data.secrets ?? {}) };
    if (remove) for (const key of Object.keys(secrets)) if (key.startsWith(prefix(id))) delete secrets[key];
    const next = { ...snapshot.data, secrets, mcpConnections: remove ? records.filter(item => item.id !== id)
      : records.map(item => item.id === id ? { ...item, enabled: false } : item) };
    previewConfigFile(next); saveConfigSnapshot(snapshot, next); applyConfigSecrets(secrets);
    attempt?.controller.abort();
    const live = this.live.get(id); this.live.delete(id);
    if (live) await this.closeClient(live.client);
    for (const [token, test] of this.tests) if (test.receipt?.id === id) await this.cancelTest(token);
    await attempt?.work?.catch(() => {});
    return this.list();
  }

  close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.closed = true;
    for (const test of this.tests.values()) { test.controller.abort(); if (test.receipt) clearTimeout(test.receipt.timer); }
    for (const attempt of this.connects.values()) attempt.controller.abort();
    const clients = [...this.live.values()].map(value => value.client);
    for (const test of this.tests.values()) if (test.receipt) clients.push(test.receipt.client);
    this.live.clear(); this.tests.clear();
    this.shutdown = (async () => {
      await Promise.allSettled([...clients.map(client => this.closeClient(client)), ...this.pending]);
      if (this.cleanupErrors.length) throw new AggregateError(this.cleanupErrors, 'MCP cleanup failed');
    })();
    return this.shutdown;
  }
}
