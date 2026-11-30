import { z } from 'zod';
import { McpConnectionError, McpEndpointSchema, validateMcpAuth, type McpConnectOptions, type McpEndpoint } from './client.js';

/** A draft for the backend config form, not a DTO for logging or model context.
 * It may contain secrets. Importing never connects, launches or persists anything.
 */
export interface McpImportDraft {
  name: string;
  endpoint: McpEndpoint;
  auth?: McpConnectOptions['auth'];
}
const string = z.string().max(8192).refine(value => !value.includes('\0'));
const local = z.object({ type: z.literal('stdio').optional(), command: string,
  args: z.array(string).max(256).optional(), cwd: string.optional(), env: z.record(string).optional() }).strict();
const remote = z.object({ type: z.enum(['http', 'sse']).optional(), url: string,
  headers: z.record(string).optional() }).strict();
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Parse a batch without resolving secrets, connecting or launching programs. */
export function splitMcpJson(json: string): Array<{ name: string; json: string }> {
  if (Buffer.byteLength(json) > 256 * 1024) throw new McpConnectionError('configuration_size');
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { throw new McpConnectionError('configuration_json'); }
  if (!object(parsed)) throw new McpConnectionError('configuration_wrapper');
  const wrapper = Object.entries(parsed);
  if (wrapper.length !== 1 || !['mcpServers', 'servers'].includes(wrapper[0][0])) throw new McpConnectionError('configuration_wrapper');
  const services = wrapper[0][1];
  if (!object(services) || !Object.keys(services).length || Object.keys(services).length > 100)
    throw new McpConnectionError('configuration_service');
  return Object.entries(services).map(([name, value]) => ({ name, json: JSON.stringify({ mcpServers: { [name]: value } }) }));
}

/** Only env references are supported. No shell expansion or recursive substitution. */
export function mcpVariables(json: string): string[] {
  const names = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\$\{([^}]*)\}/g)) {
        const name = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(match[1])?.[1];
        if (!name) throw new McpConnectionError('configuration_variables');
        names.add(name);
      }
      if (value.replace(/\$\{[^}]*\}/g, '').includes('${')) throw new McpConnectionError('configuration_variables');
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (object(value)) Object.values(value).forEach(visit);
  };
  visit(JSON.parse(json));
  if (names.size > 128) throw new McpConnectionError('configuration_variables');
  return [...names];
}

export function importMcpJson(json: string, cwd: string, resolve?: (name: string) => string | undefined): McpImportDraft {
  const entries = splitMcpJson(json);
  if (entries.length !== 1) throw new McpConnectionError('configuration_service');
  const parsed = JSON.parse(entries[0].json) as { mcpServers: Record<string, unknown> };
  const [name, original] = Object.entries(parsed.mcpServers)[0];
  let value = original;
  if (!name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) throw new McpConnectionError('configuration_service');
  if (!object(value)) throw new McpConnectionError('configuration_fields');
  const isLocal = Object.hasOwn(value, 'command');
  if (isLocal === Object.hasOwn(value, 'url')) throw new McpConnectionError('configuration_transport');
  const allowed = isLocal ? ['type', 'command', 'args', 'env', 'cwd'] : ['type', 'url', 'headers'];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new McpConnectionError('configuration_fields');
  if (value.type !== undefined && !(isLocal ? ['stdio'] : ['http', 'sse']).includes(value.type as string))
    throw new McpConnectionError('configuration_transport');
  // Validate shape before resolving any host values. Report fixed error codes only.
  if (!(isLocal ? local : remote).safeParse(value).success)
    throw new McpConnectionError(isLocal ? 'configuration_local' : 'configuration_headers');
  const variables = mcpVariables(json);
  if (variables.length && !resolve) throw new McpConnectionError('configuration_variables');
  const expand = (input: unknown): unknown => {
    if (typeof input === 'string') return input.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      const replacement = resolve?.(name);
      if (replacement === undefined) throw new McpConnectionError('configuration_missing_variable');
      return replacement;
    });
    if (Array.isArray(input)) return input.map(expand);
    if (object(input)) return Object.fromEntries(Object.entries(input).map(([key, item]) => [key, expand(item)]));
    return input;
  };
  value = expand(value) as Record<string, unknown>;
  if (!object(value)) throw new McpConnectionError('configuration_fields');
  if (isLocal) {
    const stdio = local.safeParse(value);
    if (!stdio.success) throw new McpConnectionError('configuration_local');
    const endpoint = McpEndpointSchema.safeParse({ transport: 'stdio', command: stdio.data.command,
      args: stdio.data.args, env: stdio.data.env, cwd: stdio.data.cwd ?? cwd });
    if (!endpoint.success) throw new McpConnectionError('configuration_local');
    return { name, endpoint: endpoint.data };
  }
  const endpoint = McpEndpointSchema.safeParse({ transport: value.type ?? 'http', url: value.url });
  if (!endpoint.success) throw new McpConnectionError('configuration_url');
  const http = remote.safeParse(value);
  if (!http.success) throw new McpConnectionError('configuration_headers');
  const headers = Object.entries(http.data.headers ?? {});
  if (headers.length > 1) throw new McpConnectionError('configuration_headers');
  const auth = headers.length ? { header: headers[0][0], value: headers[0][1] } : undefined;
  try { if (auth) validateMcpAuth(auth); } catch { throw new McpConnectionError('configuration_headers'); }
  return { name, endpoint: endpoint.data, ...(auth ? { auth } : {}) };
}
