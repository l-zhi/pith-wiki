/** Real pi loop, shared scope preamble and real Wiki handlers. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PiCoreAgent } from '../desktop/src/engine/piCoreAgent.js';
import { buildScopePreamble, toToolSpecs } from '../desktop/src/engine/piCoreWiring.js';
import { wikiQueryTool } from '../src/tools/wiki_query.js';
import type { ToolContext } from '../src/tools/index.js';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText } from '@earendil-works/pi-ai';
import { LibraryService } from '../src/wiki/library.js';
import { ContextAssembler, type QueryScope } from '../src/wiki/assembler.js';
import type { Entry } from '../src/wiki/types.js';

let tmpDir: string;
let lib: LibraryService;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-wiki-agent-scope-'));
  lib = new LibraryService(tmpDir);
});
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function entry(o: Partial<Entry>): Entry {
  return {
    id: o.id ?? 'x',
    collection: o.collection ?? 'tech',
    title: o.title ?? 'x',
    summary: o.summary ?? '',
    tags: o.tags ?? [],
    links: o.links ?? [],
    content: o.content ?? 'x',
    source: { type: 'inline' },
    updated: new Date().toISOString(),
  };
}

function buildAgent(assembler: ContextAssembler) {
  const ctx = { config: { wikiRoot: tmpDir, workspaceRoot: tmpDir, queueStatePath: path.join(tmpDir, 'queue.json') },
    library: lib, assembler } as ToolContext;
  const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('wiki_query', { query: 'agent design', max_tokens: 4000 }, { id: 'query' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('done')]),
    fauxAssistantMessage([fauxToolCall('wiki_query', { query: 'agent design', max_tokens: 4000 }, { id: 'query-next' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('next')]),
  ]);
  return new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test', tools: [],
    getTools: async scope => toToolSpecs([wikiQueryTool], { ...ctx, scope }),
    buildScopePreamble: (question, scope) => buildScopePreamble(ctx, question, scope) });
}

describe('PiCoreAgent — @-mention scope 贯穿', () => {
  it('集合 scope 注入 preamble，并传到 wiki_query 的 assembler.query', async () => {
    lib.put(entry({ id: 'in-tech', collection: 'tech', title: 'agent design' }));
    lib.put(entry({ id: 'in-life', collection: 'life', title: 'agent design' }));

    const assembler = new ContextAssembler(lib);
    const seen: (QueryScope | undefined)[] = [];
    const orig = assembler.query.bind(assembler);
    assembler.query = (t, m, s) => {
      seen.push(s);
      return orig(t, m, s);
    };

    const agent = buildAgent(assembler);
    const scope = { collections: ['tech'], folders: [], entryIds: [] };
    await agent.send('@tech/ 总结 agent design', { scope });

    // assembler.query 至少被调用两次（preamble + wiki_query），每次都带集合 scope
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const s of seen) expect(s?.collections).toEqual(['tech']);

    // preamble 作为一条 user 消息注入，且只含 tech 集合内容
    const msgs = agent.exportHistory() as Array<{ role: string; content: string }>;
    const preamble = msgs.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[Scoped context'),
    );
    expect(preamble).toBeDefined();
    const text = preamble!.content as string;
    expect(text).toContain('in-tech');
    expect(text).not.toContain('in-life');

    // Next turn gets fresh unscoped tools rather than a stale mutable scope.
    seen.length = 0;
    await agent.send('普通问题');
    expect(seen).toEqual([undefined]);
  });

  it('无 scope 时不注入 preamble，assembler.query 收到 undefined', async () => {
    lib.put(entry({ id: 'a', collection: 'tech', title: 'agent design' }));
    const assembler = new ContextAssembler(lib);
    const seen: (QueryScope | undefined)[] = [];
    const orig = assembler.query.bind(assembler);
    assembler.query = (t, m, s) => {
      seen.push(s);
      return orig(t, m, s);
    };
    const agent = buildAgent(assembler);
    await agent.send('普通问题', {});

    const msgs = agent.exportHistory() as Array<{ role: string; content: string }>;
    expect(
      msgs.some((m) => typeof m.content === 'string' && m.content.startsWith('[Scoped context')),
    ).toBe(false);
    // 只有 wiki_query 那次调用，scope 为 undefined
    expect(seen).toEqual([undefined]);
  });
});
