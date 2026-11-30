import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { importMcpJson } from '../src/mcp/import.js';
import { McpConnections } from '../desktop/src/engine/mcpConnections.js';

const secret = 'private-credential-must-not-be-echoed';
const service = (value: unknown) => JSON.stringify({ servers: { Example: value } });
const cases = [
  ['json', `{"${secret}":`],
  ['size', ' '.repeat(256 * 1024 + 1)],
  ['wrapper', JSON.stringify({ servers: {}, [secret]: 'private' })],
  ['wrapper', '[]'],
  ['service', '{"servers":{}}'],
  ['service', '{"servers":{"a":{"command":"node"},"b":{"command":"node"}}}'],
  ['service', JSON.stringify({ servers: { ['x'.repeat(129)]: { command: 'node' } } })],
  ['fields', service({ command: 'node', [secret]: 'private' })],
  ['fields', service({ url: 'https://example.test', oauth: { secret } })],
  ['fields', service({ url: 'https://example.test', env: { KEY: secret } })],
  ['transport', service({ command: 'node', url: 'https://example.test' })],
  ['transport', service({ type: 'stdio', url: 'https://example.test' })],
  ['transport', service({ type: 'http', command: 'node' })],
  ['variables', service({ command: 'node', env: { KEY: '${env:' + secret + '}' } })],
  ['local', service({ command: '', args: [secret] })],
  ['local', service({ command: 'node', args: { value: secret } })],
  ['local', service({ command: 'node', env: { 'BAD=NAME': secret } })],
  ['url', service({ url: `https://user:${secret}@example.test` })],
  ['url', service({ url: 'http://public.example.test', headers: { Authorization: secret } })],
  ['headers', service({ url: 'https://example.test', headers: { Authorization: secret, Other: secret } })],
  ['headers', service({ url: 'https://example.test', headers: { 'Content-Length': secret } })],
  ['headers', service({ url: 'https://example.test', headers: { Authorization: `${secret}\r\nInjected: yes` } })],
] as const;

it.each(cases)('returns a safe configuration_%s repair category (%#)', (reason, json) => {
  let caught: unknown;
  try { importMcpJson(json, '/host'); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ code: `configuration_${reason}`, outcome: 'not_sent' });
  expect((caught as Error).message).toBe(`MCP configuration_${reason}`);
  expect(String(caught)).not.toContain(secret);
  expect(JSON.stringify(caught)).not.toContain(secret);
});

it('preserves the safe import reason through the desktop manager without saving configuration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-import-errors-'));
  const file = path.join(dir, 'config.json'), bytes = '{"custom":"retain-original-bytes"}\n';
  fs.writeFileSync(file, bytes);
  const manager = new McpConnections(file, dir);
  try {
    const expectedRevision = (await manager.list()).revision;
    await expect(manager.test({ operationId: randomUUID(), expectedRevision, trusted: true,
      json: service({ command: '/must-not-launch', [secret]: secret }) }))
      .rejects.toMatchObject({ code: 'configuration_fields', message: 'MCP configuration_fields' });
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect((await manager.list()).services).toEqual([]);
  } finally { await manager.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
