import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ALL_TOOLS, toolsForOpenAI, type AnyToolDef } from '../src/tools/index.js';
import { wereadGatewayTool } from '../src/tools/weread_gateway.js';
import { scheduleTools } from '../src/tools/schedule.js';

const tool = (parameters: z.ZodTypeAny): AnyToolDef => ({ name: 'schema_probe', description: 'Schema probe', parameters, handler: async () => ({ ok: true }) });
const declared = (parameters: z.ZodTypeAny) => toolsForOpenAI([tool(parameters)])[0].function.parameters;

it('declares actual built-in field descriptions, integer bounds and optional defaults', () => {
  const list = toolsForOpenAI(ALL_TOOLS).find(item => item.function.name === 'wiki_list')!;
  expect(list.function.parameters).toMatchObject({ properties: { limit: {
    type: 'integer', exclusiveMinimum: 0, maximum: 500,
  } } });
  expect((list.function.parameters.required as string[])).not.toContain('limit');
  const ingest = toolsForOpenAI(ALL_TOOLS).find(item => item.function.name === 'wiki_ingest')!;
  expect(ingest.function.parameters).toMatchObject({ properties: { raw_content: { description: expect.stringContaining('raw text') } } });
  expect(() => toolsForOpenAI(scheduleTools)).not.toThrow();
});

it('can convert the WeRead record and preserves its explicit native contract', () => {
  expect(declared(wereadGatewayTool.parameters)).toMatchObject({ properties: {
    params: { type: 'object', additionalProperties: {}, description: expect.stringContaining('Flat business') },
  } });
  expect(toolsForOpenAI([wereadGatewayTool])[0].function.parameters).toBe(wereadGatewayTool.jsonSchema);
  expect(wereadGatewayTool.jsonSchema).toMatchObject({ properties: { params: { additionalProperties: true, description: expect.stringContaining('Flat business') } } });
});

it('preserves unions, literals, nullable values and nested constraints', () => {
  expect(declared(z.object({
    target: z.union([z.object({ kind: z.literal('file'), path: z.string().min(1).max(40).regex(/^[a-z/]+$/) }),
      z.object({ kind: z.literal('url'), href: z.string().url() })]),
    tags: z.array(z.string()).min(1).max(3).nullable(),
  }))).toMatchObject({ properties: {
    target: { anyOf: [{ properties: { kind: { const: 'file' }, path: { minLength: 1, maxLength: 40, pattern: '^[a-z/]+$' } } },
      { properties: { kind: { const: 'url' }, href: { format: 'uri' } } }] },
    tags: { anyOf: [{ type: 'array', minItems: 1, maxItems: 3, items: { type: 'string' } }, { type: 'null' }] },
  } });
});

it('supports a schema from the desktop Zod copy instead of silently emitting an empty object', () => {
  const other = createRequire(new URL('../desktop/package.json', import.meta.url))('zod') as typeof import('zod');
  const parameters = other.z.object({ text: other.z.string().describe('Text'), count: other.z.number().int().default(1) });
  expect(parameters instanceof z.ZodObject).toBe(false);
  expect(declared(parameters)).toMatchObject({ type: 'object', properties: {
    text: { type: 'string', description: 'Text' }, count: { type: 'integer' },
  }, required: ['text'] });
});

it.each([z.string().transform(value => value.trim()), z.string().refine(value => value !== 'blocked'), z.date(), z.string().regex(/word/i)])('rejects unsupported semantics with the tool and field path', field => {
  expect(() => declared(z.object({ nested: z.object({ field }) }))).toThrow(/schema_probe.*nested.*field/);
});

it('does not execute a dynamic default while declaring a tool', () => {
  const value = vi.fn(() => 'runtime value');
  expect(declared(z.object({ text: z.string().default(value) }))).toMatchObject({ required: [], properties: { text: { type: 'string' } } });
  expect(value).not.toHaveBeenCalled();
});

it('keeps an explicit native JSON Schema unchanged for independently validated MCP tools', () => {
  const jsonSchema = { type: 'object', properties: { choice: { $ref: '#/$defs/choice' } },
    $defs: { choice: { oneOf: [{ const: 'a' }, { type: 'integer' }] } }, required: ['choice'], additionalProperties: false };
  const before = JSON.stringify(jsonSchema);
  const definition = { ...tool(z.unknown()), jsonSchema };
  expect(toolsForOpenAI([definition])[0].function.parameters).toBe(jsonSchema);
  expect(JSON.stringify(jsonSchema)).toBe(before);
});
