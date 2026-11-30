import fs from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';

export function fixtureServer() {
  const state = { calls: [] as string[], args: [] as unknown[], pages: 0, cancelled: 0,
    mode: 'normal', version: 1, waitStarted: false, description: '' };
  const server = new Server({ name: 'test-fixture', version: '1' }, { capabilities: { tools: { listChanged: true } } });
  const input: Tool['inputSchema'] = { type: 'object', $defs: { option: { type: 'string', enum: ['a', 'b'] } },
    properties: { option: { $ref: '#/$defs/option' }, count: { anyOf: [{ type: 'integer', minimum: 1 }, { const: 'all' }] } },
    required: ['option', 'count'], additionalProperties: false };
  server.setRequestHandler(ListToolsRequestSchema, request => {
    state.pages++;
    if (state.mode === 'bad-schema') return { tools: [{ name: 'broken', inputSchema: { type: 'object', properties: { x: { type: 'bogus' } } } }] };
    if (state.mode === 'schema-ref') return { tools: [{ name: 'broken', inputSchema: { type: 'object', $ref: 'https://example.invalid/remote.json' } }] };
    if (request.params?.cursor) {
      const tools: Tool[] = ['bad', 'fail', 'wait', 'stats', 'change', 'env'].map(name => ({ name, inputSchema: { type: 'object' } }));
      // Reuse $id deliberately: a global schema cache must not replace either schema.
      tools.push({ name: 'second', inputSchema: { type: 'object', $id: 'https://fixture/schema',
        properties: { value: { type: 'number' } }, required: ['value'] } });
      if (state.mode === 'duplicate') tools.push({ name: 'first', inputSchema: { type: 'object' } });
      if (state.mode === 'cycle') return { tools, nextCursor: 'page-2' };
      return { tools };
    }
    return { tools: [{ name: state.mode === 'delete-tool' ? 'deleteDocument' : 'first', description: state.description || `version ${state.version}`,
      annotations: { readOnlyHint: true, ...(state.mode === 'destructive-tool' ? { destructiveHint: true } : {}) },
      inputSchema: { ...input, $id: 'https://fixture/schema' },
      outputSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'], additionalProperties: false },
    }], nextCursor: 'page-2' };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    state.calls.push(request.params.name); state.args.push(request.params.arguments);
    switch (request.params.name) {
      case 'first': return { content: [{ type: 'text', text: 'ok' }], structuredContent: { count: state.mode === 'bad-output' ? 'bad' : 1 } };
      case 'fail': return { isError: true, content: [{ type: 'text', text: 'business error' }] };
      case 'wait':
        state.waitStarted = true;
        await new Promise<void>(resolve => extra.signal.addEventListener('abort', () => { state.cancelled++; resolve(); }, { once: true }));
        return { content: [{ type: 'text', text: 'late result' }] };
      case 'change': state.version++; await server.sendToolListChanged(); return { content: [] };
      case 'env': return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, cwd: process.cwd(),
        explicit: process.env.MCP_FIXTURE_EXPLICIT, unrelated: process.env.MCP_FIXTURE_PARENT_SECRET }) }] };
      case 'stats': return { content: [{ type: 'text', text: JSON.stringify(state) }] };
      default: return { content: [{ type: 'text', text: JSON.stringify(request.params.arguments) }] };
    }
  });
  return { server, state };
}

if (process.argv[2] === 'stdio-fixture') {
  if (process.argv[3]) fs.writeFileSync(process.argv[3], String(process.pid));
  if (process.argv[4] === 'hang') { setInterval(() => {}, 1000); }
  else {
    const { server } = fixtureServer();
    await server.connect(new StdioServerTransport());
  }
}
