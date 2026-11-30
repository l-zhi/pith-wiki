import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
for (const retired of ['bin/pith-wiki.js', 'src/cli', 'src/llm/codexAgent.js', 'src/llm/agent.js'])
  assert(!fs.existsSync(path.join(root, 'dist', retired)), `Retired product code in package: ${retired}`);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-mcp-smoke-'));
const library = path.join(dir, 'wiki/work'); fs.mkdirSync(library, { recursive: true });
const file = path.join(library, 'legacy.md');
const raw = '---\r\nid: legacy\r\ntitle: Existing note\r\ncustom: keep\r\n---\r\nLegacy bytes remain unchanged.\r\n';
fs.writeFileSync(file, raw);
fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ wikiRoot: path.join(dir, 'wiki'), workspaceRoot: dir }));
const client = new Client({ name: 'pith-smoke', version: '1' });
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'dist/bin/pith-mcp.js')],
  cwd: root, env: { PATH: process.env.PATH ?? '', PITH_WIKI_HOME: dir, PITH_WIKI_CONFIG_PATH: path.join(dir, 'config.json') }, stderr: 'pipe' });
try {
  await client.connect(transport);
  assert.equal(client.getServerVersion()?.version, version);
  const { tools } = await client.listTools();
  assert(tools.some(tool => tool.name === 'wiki_get'));
  assert(!tools.some(tool => /write|delete|ingest|queue_add|schedule/.test(tool.name)));
  const result = await client.callTool({ name: 'wiki_get', arguments: { id: 'legacy', collection: 'work' } });
  assert(!result.isError);
  const text = result.content.find(item => item.type === 'text')?.text;
  assert.equal(JSON.parse(text).entry.content.trim(), 'Legacy bytes remain unchanged.');
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  console.log(`MCP ${version}: initialize, list, read and byte preservation passed.`);
} finally {
  await client.close(); await transport.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
