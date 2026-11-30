import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { ContextAssembler } from '../src/wiki/assembler.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import type { QueueJob } from '../src/wiki/queue/state.js';
import type { ToolContext, AnyToolDef } from '../src/tools/index.js';
import { wikiListTool } from '../src/tools/wiki_list.js';
import { wikiGrepTool } from '../src/tools/wiki_grep.js';
import { wikiReadSourceTool } from '../src/tools/wiki_read_source.js';
import { wikiQueryTool } from '../src/tools/wiki_query.js';
import { wikiGetTool } from '../src/tools/wiki_get.js';
import { PiCoreAgent } from '../desktop/src/engine/piCoreAgent.js';
import { toToolSpecs } from '../desktop/src/engine/piCoreWiring.js';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText } from '@earendil-works/pi-ai';
import { readEntrySource } from '../src/wiki/sourceRead.js';
import { resolveSourceAnchor } from '../src/wiki/sourceAnchor.js';
import { extractWikiRefs, deriveDisplay } from '../desktop/src/engine/sessionManager.js';
import { pdfParseConverter } from '../src/wiki/converters/builtin/pdf.js';
import { textPdf } from './fixtures/pdf.js';

let root: string, wikiRoot: string, library: LibraryService, queue: QueueStore, ctx: ToolContext;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-tools-')); wikiRoot = path.join(root, 'wiki'); fs.mkdirSync(wikiRoot);
  library = new LibraryService(wikiRoot); queue = new QueueStore(path.join(root, 'queue.json'));
  ctx = { library, assembler: new ContextAssembler(library), config: { workspaceRoot: root, wikiRoot, queueStatePath: queue.path,
    digestCollection: 'reports', outputDir: path.join(root, 'transcripts'), maxToolPayloadBytes: 10000, readOnly: true, additionalReadPaths: [] },
    hydrator: { hydrate: vi.fn(() => { throw new Error('Reading must not hydrate'); }) } } as unknown as ToolContext;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function admit(id: string, text = '第一行\n源文独有的鹿鸣台\n第三行', extra: Partial<QueueJob> = {}) {
  const file = path.join(root, id + '.md'); fs.writeFileSync(file, text);
  const job: QueueJob = { id, file, collection: 'work', sourceTitle: id, status: 'dead', force: false, attempts: 1,
    enqueuedAt: '2026-11-11T00:00:00Z', ...extra };
  queue.mutate(s => { s.jobs[id] = job; }); return job;
}
async function run(tool: AnyToolDef, args: Record<string, unknown> = {}) {
  return await tool.handler(tool.parameters.parse(args), ctx) as any;
}
function wiki(id: string, source?: string, collection = 'work', subpath?: string) {
  library.put({ id, title: id, collection, subpath, content: '旧 Wiki 鹿鸣台', summary: '', tags: [], links: [],
    source: source ? { type: 'file', value: source } : { type: 'inline' }, updated: '2026-11-11T01:00:00Z' });
}

it('browses, finds and reads an admitted original without inventing a Wiki or mutating data', async () => {
  const job = admit('source'); const before = fs.readFileSync(queue.path);
  const listed = await run(wikiListTool); expect(listed.items).toMatchObject([{ source_job_id: job.id, status: 'dead', title: 'source' }]);
  expect(listed.items[0]).not.toHaveProperty('id');
  const grep = await run(wikiGrepTool, { patterns: ['鹿鸣台'] });
  expect(grep).toMatchObject({ total_matched: 1, source_unavailable: 0, source_truncated: 0, items: [{ source_job_id: job.id, matches: [{ line: 2, field: 'source' }] }] });
  expect(await run(wikiReadSourceTool, { source_job_id: job.id })).toMatchObject({ ok: true, source_job_id: job.id, read_from: 'source', truncated: false, content: fs.readFileSync(job.file!, 'utf8') });
  expect(await run(wikiQueryTool, { query: '鹿鸣台' })).toMatchObject({ context: '', source_documents_available: 1, source_hint: expect.stringContaining('wiki_grep') });
  expect(await run(wikiReadSourceTool, { id: job.id })).toMatchObject({ ok: false });
  expect(library.list()).toEqual([]); expect(fs.readFileSync(queue.path)).toEqual(before); expect(ctx.hydrator.hydrate).not.toHaveBeenCalled();
});

it('uses retained parsed text after losing the original and keeps cancellation distinct from Wiki success', async () => {
  const cachePath = path.join(wikiRoot, 'work/.cache/retained.md'); fs.mkdirSync(path.dirname(cachePath), { recursive: true }); fs.writeFileSync(cachePath, '保留的鹿鸣台');
  const job = admit('cancelled', 'removed', { status: 'cancelled', parsedSource: { cachePath, convertedBy: 'pdf', sourceHash: 'a'.repeat(64), parsedAt: '2026-11-11T01:00:00Z' } }); fs.unlinkSync(job.file!);
  expect(await run(wikiReadSourceTool, { source_job_id: job.id })).toMatchObject({ ok: true, status: 'cancelled', read_from: 'cache', content: '保留的鹿鸣台' });
  expect(await run(wikiGrepTool, { patterns: ['鹿鸣台'] })).toMatchObject({ total_matched: 1 });
});

it('reports source collection completion separately from Wiki generation in all raw-source tool results', async () => {
  const job = admit('collected', undefined, { processing: 'source', status: 'completed' });
  const identity = { source_job_id: job.id, status: 'completed', processing: 'source', wiki_generated: false };
  expect((await run(wikiListTool)).items).toMatchObject([identity]);
  expect((await run(wikiGrepTool, { patterns: ['鹿鸣台'] })).items).toMatchObject([identity]);
  expect(await run(wikiReadSourceTool, { source_job_id: job.id })).toMatchObject(identity);
  expect(library.list()).toEqual([]); expect(ctx.hydrator.hydrate).not.toHaveBeenCalled();
});

it('respects collection/folder union and does not treat a source job as a pinned Wiki', async () => {
  admit('allowed', undefined, { subpath: '项目/一' }); admit('neighbor', undefined, { subpath: '项目二' }); admit('outside', undefined, { collection: 'private' });
  wiki('scoped', undefined, 'work', '项目'); wiki('private-wiki', undefined, 'private');
  ctx.scope = { folders: [{ collection: 'work', subpath: '项目' }], entryIds: ['outside'] };
  expect((await run(wikiListTool)).items.map((i: any) => i.id ?? i.source_job_id).sort()).toEqual(['allowed', 'scoped']);
  expect((await run(wikiGrepTool, { patterns: ['鹿鸣台'] })).total_matched).toBe(2);
  expect(await run(wikiReadSourceTool, { source_job_id: 'outside' })).toMatchObject({ ok: false });
  expect(await run(wikiGetTool, { id: 'private-wiki' })).toMatchObject({ ok: false });
  expect((await run(wikiListTool, { collection: 'private' })).items).toEqual([]);
  ctx.scope.collections = ['private'];
  expect((await run(wikiListTool)).total_matched).toBe(4);
});

it('does not invent tags or content dates for source-only documents', async () => {
  admit('today');
  expect((await run(wikiListTool, { added_after: '2026-11-11', added_before: '2026-11-11' })).total_matched).toBe(1);
  for (const args of [{ tags: ['work'] }, { date_after: '2020-01-01' }, { added_before: '2026-11-10' }, { contains: 'absent' }])
    expect((await run(wikiListTool, args)).total_matched).toBe(0);
});

it('excludes output, transcript caches and unauthorized sources from search and direct reads', async () => {
  admit('output', undefined, { collection: 'reports' });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'source-tool-outside-'));
  try {
    const job = admit('outside'); fs.unlinkSync(job.file!); const secret = path.join(outside, 'secret.md'); fs.writeFileSync(secret, '鹿鸣台'); fs.symlinkSync(secret, job.file!);
    fs.mkdirSync(path.join(root, 'transcripts')); const cache = path.join(root, 'transcripts/log.md'); fs.writeFileSync(cache, '鹿鸣台');
    admit('transcript', 'raw', { parsedSource: { cachePath: cache, convertedBy: 'text', sourceHash: 'a'.repeat(64), parsedAt: '2026-11-11' } });
    expect((await run(wikiGrepTool, { patterns: ['鹿鸣台'] })).items).toEqual([]);
    for (const id of ['output', 'outside', 'transcript']) expect(await run(wikiReadSourceTool, { source_job_id: id })).toMatchObject({ ok: false });
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

it('reports partial and unavailable source coverage and never decodes an unconverted PDF as text', async () => {
  ctx.config.maxToolPayloadBytes = 12; admit('large', 'a'.repeat(80) + '鹿鸣台');
  const missing = admit('missing'); fs.unlinkSync(missing.file!);
  const binary = path.join(root, 'binary.pdf'); fs.writeFileSync(binary, '%PDF 鹿鸣台'); admit('binary', '', { file: binary });
  expect(await run(wikiGrepTool, { patterns: ['鹿鸣台'] })).toMatchObject({ total_matched: 0, source_truncated: 1, source_unavailable: 2 });
  expect(await run(wikiReadSourceTool, { source_job_id: 'large' })).toMatchObject({ ok: true, truncated: true, bytes_read: 12, content: 'a'.repeat(12) });
  expect(await run(wikiReadSourceTool, { source_job_id: 'binary' })).toMatchObject({ ok: false });
});

it('keeps old Wiki results available when task metadata is corrupt', async () => {
  wiki('old'); fs.writeFileSync(queue.path, '{broken');
  expect(await run(wikiGrepTool, { patterns: ['鹿鸣台'] })).toMatchObject({ total_matched: 1, source_warning: expect.stringContaining('incomplete') });
  expect(await run(wikiListTool)).toMatchObject({ total_matched: 1, source_warning: expect.stringContaining('unreadable') });
  expect(await run(wikiReadSourceTool, { source_job_id: 'unknown' })).toMatchObject({ ok: false });
  expect(fs.readFileSync(queue.path, 'utf8')).toBe('{broken');
});

it('reads a legacy sidecar even when the original location was never recorded', async () => {
  const cache = path.join(wikiRoot, 'work/.cache/legacy.md'); fs.mkdirSync(path.dirname(cache), { recursive: true }); fs.writeFileSync(cache, '仍可复用的原文');
  fs.writeFileSync(path.join(wikiRoot, 'work/legacy.md'), `---\nid: legacy\nsource:\n  type: file\n  cachePath: ${JSON.stringify(cache)}\n---\n旧 Wiki`);
  expect(await run(wikiReadSourceTool, { id: 'legacy' })).toMatchObject({ ok: true, read_from: 'cache', content: '仍可复用的原文' });
});

it('resolves a stale source result to its actual Wiki and does not duplicate the result', async () => {
  const job = admit('source'); wiki('finished', job.file);
  const before = fs.readFileSync(path.join(wikiRoot, 'work/finished.md'));
  expect(await run(wikiReadSourceTool, { source_job_id: job.id })).toMatchObject({ ok: true, source_job_id: job.id, id: 'finished', wiki_path: 'work/finished.md' });
  expect((await run(wikiListTool)).items).toHaveLength(1);
  wiki('duplicate', job.file, 'other');
  expect(await run(wikiReadSourceTool, { source_job_id: job.id })).toMatchObject({ ok: false });
  expect(fs.readFileSync(path.join(wikiRoot, 'work/finished.md'))).toEqual(before);
});

it('rejects mixed identities and honors cancellation before reading', async () => {
  admit('source');
  for (const args of [{}, { id: 'wiki', source_job_id: 'source' }, { source_job_id: 'source', wiki_path: 'work/wiki.md' }])
    expect(await run(wikiReadSourceTool, args)).toMatchObject({ ok: false });
  ctx.signal = AbortSignal.abort();
  await expect(run(wikiReadSourceTool, { source_job_id: 'source' })).rejects.toThrow();
  await expect(run(wikiGrepTool, { patterns: ['鹿鸣台'] })).rejects.toThrow();
});

it('returns a reopenable unique excerpt for source-only and legacy Wiki reads without writes', async () => {
  const job = admit('quoted', '第一段\n\n引用的原文 🌱\n\n第三段'); wiki('legacy-quote', job.file);
  const before = fs.readFileSync(path.join(wikiRoot, 'work/legacy-quote.md'));
  const queueBefore = fs.readFileSync(queue.path);
  for (const identity of [{ id: 'legacy-quote', wiki_path: 'work/legacy-quote.md' }, { source_job_id: job.id }]) {
    const result = await run(wikiReadSourceTool, { ...identity, quote: '引用的原文 🌱' });
    expect(result).toMatchObject({ ok: true, source_anchor: { version: 1, quote: '引用的原文 🌱' } });
    const p = readEntrySource(library.get('legacy-quote')!, { ...ctx.config, maxPayloadBytes: 10000 });
    expect(resolveSourceAnchor(p, result.source_anchor)).toBe('matched');
  }
  expect(fs.readFileSync(path.join(wikiRoot, 'work/legacy-quote.md'))).toEqual(before);
  expect(fs.readFileSync(queue.path)).toEqual(queueBefore); expect(ctx.hydrator.hydrate).not.toHaveBeenCalled();
});

it('does not invent locations for ambiguous, absent or beyond-budget quotes', async () => {
  const job = admit('quotes', 'same same\n' + 'a'.repeat(11000) + '\nend-quote');
  for (const quote of ['same', 'missing', 'end-quote']) {
    const result = await run(wikiReadSourceTool, { source_job_id: job.id, quote });
    expect(result).toMatchObject({ ok: true, truncated: true, anchor_warning: expect.any(String) });
    expect(result.source_anchor).toBeUndefined();
  }
  for (const quote of ['', ' ', 'a'.repeat(513)]) expect(await run(wikiReadSourceTool, { source_job_id: job.id, quote })).toMatchObject({ ok: false });
});

it('returns physical PDF page information and uses a verified page to disambiguate quotes', async () => {
  const job = admit('pdf-source'); const cachePath = path.join(wikiRoot, 'pdf-source.md');
  const bytes = textPdf(['Repeated heading', '', 'Repeated heading']);
  const converted = await pdfParseConverter.convert({ filePath: '/fixture.pdf', bytes }, {});
  fs.writeFileSync(cachePath, converted.content);
  queue.mutate(s => { s.jobs[job.id].parsedSource = { cachePath, convertedBy: 'pdf-parse', convertedVersion: '2',
    sourceHash: 'a'.repeat(64), parsedAt: '2026-11-11' }; });
  fs.unlinkSync(job.file!);
  expect(await run(wikiReadSourceTool, { source_job_id: job.id, quote: 'Repeated heading' }))
    .toMatchObject({ ok: true, anchor_warning: expect.any(String), pages: [{ page: 1 }, { page: 2 }, { page: 3 }] });
  const result = await run(wikiReadSourceTool, { source_job_id: job.id, quote: 'Repeated heading', page: 3 });
  expect(result.source_anchor).toMatchObject({ page: 3, quote: 'Repeated heading' });
  for (const page of [0, -1, 1.5]) expect(await run(wikiReadSourceTool, { source_job_id: job.id, quote: 'Repeated heading', page })).toMatchObject({ ok: false });
  expect(await run(wikiReadSourceTool, { source_job_id: job.id, page: 3 })).toMatchObject({ ok: false });
  expect(await run(wikiReadSourceTool, { source_job_id: job.id, quote: 'Repeated heading', page: 4 }))
    .toMatchObject({ ok: true, anchor_warning: expect.any(String) });
  expect(ctx.hydrator.hydrate).not.toHaveBeenCalled();
});

it('the real pi loop can search and read a failed source without hydration or queue mutation', async () => {
  const job = admit('conversation-source'); const before = fs.readFileSync(queue.path); const outputs: any[] = [];
  const sequence = [['wiki_grep', { patterns: ['鹿鸣台'] }], ['wiki_read_source', { source_job_id: job.id, quote: '源文独有的鹿鸣台' }]] as const;
  const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
  faux.setResponses([
    ...sequence.map(([name, args], index) => fauxAssistantMessage([fauxToolCall(name, args, { id: `call-${index}` })], { stopReason: 'toolUse' })),
    fauxAssistantMessage([fauxText('来源记录包含鹿鸣台。')]),
  ]);
  const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test', tools: [],
    getTools: async scope => toToolSpecs([wikiGrepTool, wikiReadSourceTool], { ...ctx, scope }) });
  expect(await agent.send('查找鹿鸣台', { scope: { collections: ['work'], folders: [], entryIds: [] },
    events: { onToolRound: event => outputs.push(event.result) } })).toContain('鹿鸣台');
  expect(outputs).toContainEqual(expect.objectContaining({ ok: true, source_job_id: job.id, content: expect.stringContaining('鹿鸣台') }));
  const restored = JSON.parse(JSON.stringify(agent.exportHistory()));
  const refs = extractWikiRefs(restored);
  expect(refs.browsed).toEqual([]); expect(refs.cited).toHaveLength(1);
  const p = readEntrySource({ source: { type: 'file', value: job.file } }, { ...ctx.config, maxPayloadBytes: 10000 });
  expect(resolveSourceAnchor(p, refs.cited[0].sourceAnchor)).toBe('matched');
  expect(deriveDisplay(restored).at(-1)).toMatchObject({ role: 'assistant', refs: refs.cited });
  expect(ctx.hydrator.hydrate).not.toHaveBeenCalled(); expect(fs.readFileSync(queue.path)).toEqual(before);
});
