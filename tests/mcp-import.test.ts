import { expect, it } from 'vitest';
import { importMcpJson, splitMcpJson, mcpVariables } from '../src/mcp/import.js';
import { McpEndpointSchema } from '../src/mcp/client.js';

it.each(['mcpServers', 'servers'])('imports one %s local server without launching or expanding shell syntax', wrapper => {
  const service = { command: '/not-installed/server', args: ['--path', '/path with spaces', '$(echo literal)'], env: { KEY: 'provided' } };
  expect(importMcpJson(JSON.stringify({ [wrapper]: { local: service } }), '/host/workspace')).toEqual({ name: 'local',
    endpoint: { transport: 'stdio', ...service, cwd: '/host/workspace' } });
});

it.each(['http', 'sse'])('imports %s remote server with one credential header', type => {
  expect(importMcpJson(JSON.stringify({ servers: { remote: { type, url: 'https://example.test/mcp', headers: { Authorization: 'Bearer key' } } } }), '/host')).toEqual({
    name: 'remote', endpoint: { transport: type, url: 'https://example.test/mcp' }, auth: { header: 'Authorization', value: 'Bearer key' },
  });
});

it('uses Streamable HTTP for a URL without an explicit type', () => {
  expect(importMcpJson('{"mcpServers":{"local":{"url":"http://127.0.0.1:4000/mcp"}}}', '/host').endpoint)
    .toEqual({ transport: 'http', url: 'http://127.0.0.1:4000/mcp' });
});

it.each([
  { mcpServers: { a: { command: 'node' }, b: { command: 'node' } } },
  { servers: {}, inputs: [] },
  { mcpServers: { a: { command: 'node', url: 'https://example.test' } } },
  { servers: { a: { type: 'stdio', url: 'https://example.test' } } },
  { servers: { a: { command: 'node', cwd: 'relative/path' } } },
  { servers: { a: { command: 'node', args: '${input:args}' } } },
  { servers: { a: { command: 'node', env: { KEY: '${env:SECRET}' } } } },
  { servers: { a: { command: 'node', env: { 'BAD=NAME': 'value' } } } },
  { servers: { a: { url: 'https://example.test', headers: { A: 'key', B: 'key' } } } },
  { servers: { a: { url: 'https://example.test', headers: { 'Content-Length': '9' } } } },
  { servers: { a: { url: 'https://example.test', headers: { Authorization: 'Bearer a\r\nInjected: b' } } } },
  { servers: { a: { url: 'https://example.test', oauth: true } } },
  { servers: { a: { url: 'https://user:key@example.test/mcp' } } },
  { servers: { a: { url: 'http://public.example.test/mcp' } } },
])('rejects unsupported or ambiguous JSON without exposing field values (%#)', config => {
  expect(() => importMcpJson(JSON.stringify(config), '/host')).toThrow('MCP configuration');
});

it('rejects malformed/oversized JSON and invalid remote transport configurations', () => {
  expect(() => importMcpJson('{"secret":"very-secret"', '/host')).toThrow(/^MCP configuration_json$/);
  expect(() => importMcpJson(' '.repeat(256 * 1024 + 1), '/host')).toThrow();
  for (const url of ['file:///tmp/server', 'https://example.test/#fragment', 'http://127.0.0.1.example.test']) {
    expect(McpEndpointSchema.safeParse({ transport: 'http', url }).success).toBe(false);
  }
});

it('splits multiple services for independent checks without rejecting valid siblings', () => {
  const entries = splitMcpJson(JSON.stringify({ servers: { remote: { url: 'https://example.test' }, bad: { unsupported: true }, local: { command: 'node', cwd: '/custom' } } }));
  expect(entries.map(entry => entry.name)).toEqual(['remote', 'bad', 'local']);
  expect(importMcpJson(entries[0].json, '/host').endpoint.transport).toBe('http');
  expect(() => importMcpJson(entries[1].json, '/host')).toThrow('configuration_transport');
  expect(importMcpJson(entries[2].json, '/host').endpoint).toMatchObject({ cwd: '/custom' });
});

it('expands env references once with an explicit resolver and preserves shell literals', () => {
  const json = JSON.stringify({ mcpServers: { local: { command: 'node', cwd: '${env:ROOT}', args: ['${env:TOKEN}', '${env:TOKEN}', '$(literal)'], env: { TOKEN: '${env:TOKEN}' } } } });
  expect(mcpVariables(json)).toEqual(['ROOT', 'TOKEN']);
  const draft = importMcpJson(json, '/host', name => ({ ROOT: '/custom', TOKEN: '${env:NO_RECURSION}' })[name]);
  expect(draft.endpoint).toMatchObject({ cwd: '/custom', args: ['${env:NO_RECURSION}', '${env:NO_RECURSION}', '$(literal)'], env: { TOKEN: '${env:NO_RECURSION}' } });
  expect(() => importMcpJson(json, '/host', () => undefined)).toThrow(/^MCP configuration_missing_variable$/);
});

it('validates the resolved endpoint and header, and rejects unsupported placeholders', () => {
  const json = JSON.stringify({ servers: { remote: { url: '${env:URL}', headers: { Authorization: 'Bearer ${env:KEY}' } } } });
  expect(importMcpJson(json, '/host', name => name === 'URL' ? 'https://example.test/mcp' : 'token')).toMatchObject({ auth: { value: 'Bearer token' } });
  expect(() => importMcpJson(json, '/host', name => name === 'URL' ? 'https://example.test' : 'secret\r\nInjected: yes')).toThrow('configuration_headers');
  for (const variable of ['${input:KEY}', '${workspaceFolder}', '${env:BAD-NAME}', '${env:UNCLOSED']) {
    expect(() => importMcpJson(JSON.stringify({ servers: { local: { command: 'node', args: [variable] } } }), '/host', () => 'value')).toThrow('configuration_variables');
  }
});
