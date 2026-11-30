import { PiCoreAgent } from '../desktop/src/engine/piCoreAgent.js';
import { wikiQueryTool } from '../src/tools/wiki_query.js';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText } from '@earendil-works/pi-ai';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { documentMention, parseScopeFromText, confirmEntryValue, descendValue, parseMentionInput, listLevel } from '../desktop/src/renderer/src/mentions.js';
import { LibraryService } from '../src/wiki/library.js';
import { ContextAssembler } from '../src/wiki/assembler.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { controlJob } from '../src/wiki/queue/control.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { wikiListTool } from '../src/tools/wiki_list.js';
import { wikiGrepTool } from '../src/tools/wiki_grep.js';
import { wikiGetTool } from '../src/tools/wiki_get.js';
import { wikiReadSourceTool } from '../src/tools/wiki_read_source.js';
import { buildScopePreamble, toToolSpecs } from '../desktop/src/engine/piCoreWiring.js';
import type { ToolContext, AnyToolDef } from '../src/tools/index.js';

let root: string, library: LibraryService, queue: QueueStore, ctx: ToolContext;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-physical-mention-'));
  const wikiRoot = path.join(root, 'wiki'); fs.mkdirSync(path.join(wikiRoot, '工作 文件'), { recursive: true });
  for (const file of ['first.md', 'second ["原文"].md']) fs.writeFileSync(path.join(wikiRoot, '工作 文件', file),
    `---\nid: same\ntitle: ${JSON.stringify(file)}\ntags: []\nlinks: []\nupdated: 2026-01-01\n---\nShared keyword ${file}`);
  library = new LibraryService(wikiRoot, { persist: false }); queue = new QueueStore(path.join(root, 'queue.json'));
  for (const id of ['one', 'two']) {
    const file = path.join(root, `${id}.txt`); fs.writeFileSync(file, `Shared keyword ${id}`);
    queue.mutate(state => { state.jobs[id] = { id, file, collection: 'originals', status: 'dead', attempts: 1, force: false, enqueuedAt: '2026-01-01' }; });
  }
  ctx = { library, assembler: new ContextAssembler(library), config: { workspaceRoot: root, wikiRoot, queueStatePath: queue.path,
    digestCollection: 'output', maxToolPayloadBytes: 10000, readOnly: true } } as unknown as ToolContext;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const run = async (tool: AnyToolDef, args: Record<string, unknown> = {}) => await tool.handler(tool.parameters.parse(args), ctx) as any;

it('preserves physical selections through quoted text and picker confirmation, including spaces and brackets', () => {
  const selection = { id: 'same', wikiPath: '工作 文件/second ["原文"].md' };
  const token = documentMention(selection);
  expect(parseScopeFromText(`Read ${token} please`, [])).toEqual({ collections: [], folders: [], entryIds: [], wikiPaths: [selection.wikiPath] });
  expect(confirmEntryValue('@work/', 6, 'same', selection).value).toBe(token + ' ');
  expect(parseMentionInput(token + ' ', token.length + 1)).toBeNull();
  const rows = listLevel({ root: { count: 2, dirs: {}, entries: [
    { ...selection, title: 'Second', collection: '工作 文件' }, { id: 'same', title: 'First', collection: '工作 文件', wikiPath: '工作 文件/first.md' },
  ] } }, [], '');
  expect(rows.map(row => row.wikiPath)).toEqual([selection.wikiPath, '工作 文件/first.md']);
});

it('navigates and selects folders with spaces without broadening unknown selections', () => {
  const edit = descendValue('@', 1, [], '工作 文件');
  expect(parseMentionInput(edit.value, edit.cursor)).toEqual({ pathSegs: ['工作 文件'], partial: '' });
  expect(parseScopeFromText(edit.value + ' ', [])?.collections).toEqual(['工作 文件']);
  const next = descendValue(edit.value, edit.cursor, ['工作 文件'], 'nested folder');
  expect(parseScopeFromText(next.value + ' ', [])?.folders).toEqual([{ collection: '工作 文件', subpath: 'nested folder' }]);
  expect(parseScopeFromText('@missing/', [])?.collections).toEqual(['missing']);
  expect(() => parseScopeFromText('@["unfinished', [])).toThrow('资料引用格式不完整');
  expect(parseScopeFromText('a@example.com', [])).toBeUndefined();
});

it('uses the same exact path for context, list, grep and get, never the other same-ID file', async () => {
  const wikiPath = '工作 文件/second ["原文"].md'; ctx.scope = parseScopeFromText(documentMention({ id: 'same', wikiPath }), []);
  const before = fs.readFileSync(path.join(library.getWikiRoot(), wikiPath));
  expect(ctx.assembler.query('Shared', 4000, ctx.scope).references.map(ref => ref.wikiPath)).toEqual([wikiPath]);
  expect((await run(wikiListTool)).items.map((item: any) => item.wiki_path)).toEqual([wikiPath]);
  expect((await run(wikiGrepTool, { patterns: ['Shared'] })).items.map((item: any) => item.wiki_path)).toEqual([wikiPath]);
  expect(await run(wikiGetTool, { id: 'same', wiki_path: '工作 文件/first.md' })).toMatchObject({ ok: false });
  expect(await run(wikiGetTool, { id: 'same', wiki_path: wikiPath })).toMatchObject({ ok: true, entry: { wikiPath } });
  expect(fs.readFileSync(path.join(library.getWikiRoot(), wikiPath))).toEqual(before);
});

it('pins an admitted original by job identity and excludes every other original and Wiki', async () => {
  const scope = parseScopeFromText(documentMention({ id: 'source:one', sourceJobId: 'one' }), [])!; ctx.scope = scope;
  expect(ctx.assembler.query('Shared', 4000, scope).references).toEqual([]);
  expect((await run(wikiListTool)).items.map((item: any) => item.source_job_id)).toEqual(['one']);
  expect((await run(wikiGrepTool, { patterns: ['Shared'] })).items.map((item: any) => item.source_job_id)).toEqual(['one']);
  expect(await run(wikiReadSourceTool, { source_job_id: 'one' })).toMatchObject({ ok: true });
  expect(await run(wikiReadSourceTool, { source_job_id: 'two' })).toMatchObject({ ok: false });
  expect(buildScopePreamble(ctx, 'Shared', scope)).toContain('selected source_job_id values: ["one"]');
});

it('missing physical selections return no fallback corpus, and mixed collections retain union behavior', async () => {
  const scope = parseScopeFromText('@["work/missing.md"]', [])!; ctx.scope = scope;
  expect(ctx.assembler.query('Shared', 4000, scope).references).toEqual([]);
  expect((await run(wikiListTool)).items).toEqual([]);
  expect(buildScopePreamble(ctx, 'Shared', scope)).toContain('Do not broaden the scope');
  ctx.scope = { ...scope, collections: ['originals'] };
  expect((await run(wikiListTool)).items).toHaveLength(2);
});


it('carries a physical selection through the real pi loop and clears it for the next unscoped turn', async () => {
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('wiki_query', { query: 'Shared', max_tokens: 4000 }, { id: 'selected' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Selected')]),
    fauxAssistantMessage([fauxToolCall('wiki_query', { query: 'Shared', max_tokens: 4000 }, { id: 'unscoped' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('All')]),
  ]);
  const observed: string[][] = [], query = ctx.assembler.query.bind(ctx.assembler);
  ctx.assembler.query = (text, budget, scope) => {
    const result = query(text, budget, scope); observed.push(result.references.map(ref => ref.wikiPath!)); return result;
  };
  const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test', tools: [],
    getTools: async scope => toToolSpecs([wikiQueryTool], { ...ctx, scope }), buildScopePreamble: (text, scope) => buildScopePreamble(ctx, text, scope) });
  const token = documentMention({ id: 'same', wikiPath: '工作 文件/second ["原文"].md' });
  await agent.send(token + ' Shared', { scope: parseScopeFromText(token, []) });
  expect(observed.length).toBeGreaterThanOrEqual(2);
  expect(observed.every(paths => JSON.stringify(paths) === JSON.stringify(['工作 文件/second ["原文"].md']))).toBe(true);
  observed.length = 0;
  await agent.send('Shared');
  expect(observed).toHaveLength(1); expect(observed[0]).toHaveLength(2);
});

function publishSourceWiki(fileName = 'result.md', sourceId = 'one') {
  const wikiPath = `工作 文件/${fileName}`;
  fs.writeFileSync(path.join(library.getWikiRoot(), wikiPath),
    `---\nid: same\ntitle: Generated result\ntags: []\nlinks: []\nsource:\n  type: file\n  value: ${JSON.stringify(path.join(root, `${sourceId}.txt`))}\n---\nShared generated content`);
  library.invalidate();
  return wikiPath;
}

it('keeps a source selection usable across publication, receipt persistence and service restart', async () => {
  ctx.scope = { sourceJobIds: ['one'] };
  const savedScope = JSON.stringify(ctx.scope);
  expect((await run(wikiListTool)).items).toMatchObject([{ source_job_id: 'one' }]);
  const wikiPath = publishSourceWiki();
  // Publication can precede queue completion; a unique source relation is enough.
  expect((await run(wikiListTool)).items.map((i: any) => i.wiki_path)).toEqual([wikiPath]);
  queue.mutate(state => { Object.assign(state.jobs.one, { status: 'completed', finalEntryId: 'same', finalWikiPath: wikiPath }); });
  const wikiBytes = fs.readFileSync(path.join(library.getWikiRoot(), wikiPath));
  const queueBytes = fs.readFileSync(queue.path);
  ctx.library = new LibraryService(library.getWikiRoot(), { persist: false }); ctx.assembler = new ContextAssembler(ctx.library);
  expect((await run(wikiQueryTool, { query: 'Shared' })).references.map((i: any) => i.wikiPath)).toEqual([wikiPath]);
  expect((await run(wikiGrepTool, { patterns: ['Shared'] })).items.map((i: any) => i.wiki_path)).toEqual([wikiPath]);
  expect(await run(wikiGetTool, { id: 'same', wiki_path: wikiPath })).toMatchObject({ ok: true });
  expect(await run(wikiGetTool, { id: 'same', wiki_path: '工作 文件/first.md' })).toMatchObject({ ok: false });
  expect(await run(wikiReadSourceTool, { source_job_id: 'one' })).toMatchObject({ ok: true, wiki_path: wikiPath, content: 'Shared keyword one' });
  expect(await run(wikiReadSourceTool, { id: 'same', wiki_path: wikiPath })).toMatchObject({ ok: true });
  expect(await run(wikiReadSourceTool, { source_job_id: 'one', collection: 'originals' })).toMatchObject({ ok: false });
  expect(buildScopePreamble(ctx, 'Shared', ctx.scope)).toContain('Shared generated content');
  expect(JSON.stringify(ctx.scope)).toBe(savedScope);
  expect(fs.readFileSync(path.join(library.getWikiRoot(), wikiPath))).toEqual(wikiBytes);
  expect(fs.readFileSync(queue.path)).toEqual(queueBytes);
});

it('uses a physical receipt to disambiguate versions without guessing from their shared ID', async () => {
  ctx.scope = { sourceJobIds: ['one'] };
  publishSourceWiki('older.md'); const wikiPath = publishSourceWiki('selected.md');
  expect((await run(wikiListTool)).items).toEqual([]);
  expect(await run(wikiReadSourceTool, { source_job_id: 'one' })).toMatchObject({ ok: false });
  queue.mutate(state => { state.jobs.one.finalEntryId = 'same'; });
  expect((await run(wikiListTool)).items).toEqual([]);
  queue.mutate(state => { state.jobs.one.finalWikiPath = wikiPath; });
  expect((await run(wikiListTool)).items.map((i: any) => i.wiki_path)).toEqual([wikiPath]);
  expect(await run(wikiReadSourceTool, { source_job_id: 'one' })).toMatchObject({ ok: true, wiki_path: wikiPath });
});

it('does not substitute a missing, mismatched or unrelated receipt target', async () => {
  ctx.scope = { sourceJobIds: ['one'] };
  const wikiPath = publishSourceWiki();
  const otherPath = publishSourceWiki('other.md', 'two');
  for (const receipt of [
    { finalWikiPath: '工作 文件/missing.md', finalEntryId: 'same' },
    { finalWikiPath: otherPath, finalEntryId: 'same' },
    { finalWikiPath: wikiPath, finalEntryId: 'wrong-id' },
  ]) {
    queue.mutate(state => { Object.assign(state.jobs.one, receipt); });
    expect((await run(wikiListTool)).items).toEqual([]);
    expect((await run(wikiQueryTool, { query: 'Shared' })).references).toEqual([]);
    expect((await run(wikiGrepTool, { patterns: ['Shared'] })).items).toEqual([]);
    expect(await run(wikiReadSourceTool, { source_job_id: 'one' })).toMatchObject({ ok: false });
    expect(buildScopePreamble(ctx, 'Shared', ctx.scope)).toContain('Do not broaden the scope');
  }
});

it('preserves mixed source choices and confines unreadable queue coverage', async () => {
  ctx.scope = { sourceJobIds: ['one', 'two'] };
  const wikiPath = publishSourceWiki();
  expect((await run(wikiListTool)).items).toHaveLength(2);
  expect(await run(wikiReadSourceTool, { source_job_id: 'two' })).toMatchObject({ ok: true, content: 'Shared keyword two' });
  fs.writeFileSync(queue.path, '{broken');
  expect((await run(wikiListTool)).items).toEqual([]);
  expect((await run(wikiQueryTool, { query: 'Shared' })).source_warning).toContain('unreadable');
  expect(buildScopePreamble(ctx, 'Shared', ctx.scope)).toContain('Do not broaden the scope');
  ctx.scope = { ...ctx.scope, wikiPaths: [wikiPath] };
  expect((await run(wikiListTool)).items.map((i: any) => i.wiki_path)).toEqual([wikiPath]);
});


it('keeps the same chat source selection through actual queue generation and restart with a missing original', async () => {
  const id = 'retained'; const file = path.join(root, 'retained.md'); const original = '# Complete original';
  fs.writeFileSync(file, original); fs.mkdirSync(path.join(root, 'logs'));
  queue.mutate(state => { state.jobs[id] = { id, file, collection: 'originals', processing: 'source',
    status: 'pending', attempts: 0, force: false, enqueuedAt: '2026-01-01' }; });
  const hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'generated', collection: input.collectionId,
    title: 'Generated', content: 'Shared generated Wiki', summary: '', tags: [], links: [], source: input.source, updated: '2026-11-11' }));
  const running = new Map<string, AbortController>();
  const process = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService,
    runningControllers: running, concurrency: 1, maxAttempts: 1, backoffMs: [],
    signal: new AbortController().signal, logDir: path.join(root, 'logs'), log: () => {} });
  await process(); expect(hydrate).not.toHaveBeenCalled(); ctx.scope = { sourceJobIds: [id] };
  expect((await run(wikiListTool)).items).toMatchObject([{ source_job_id: id }]);
  fs.unlinkSync(file); controlJob(queue, id, 'generateWiki', running); await process();
  const saved = queue.load().jobs[id]; const queueBytes = fs.readFileSync(queue.path);
  const wikiBytes = fs.readFileSync(path.join(library.getWikiRoot(), saved.finalWikiPath!));
  ctx.library = new LibraryService(library.getWikiRoot(), { persist: false }); ctx.assembler = new ContextAssembler(ctx.library);
  expect((await run(wikiQueryTool, { query: 'Shared' })).references).toMatchObject([{ wikiPath: saved.finalWikiPath }]);
  expect((await run(wikiListTool)).items).toMatchObject([{ wiki_path: saved.finalWikiPath }]);
  expect(await run(wikiReadSourceTool, { source_job_id: id }))
    .toMatchObject({ ok: true, wiki_path: saved.finalWikiPath, read_from: 'cache', content: original });
  expect(hydrate).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(queue.path)).toEqual(queueBytes);
  expect(fs.readFileSync(path.join(library.getWikiRoot(), saved.finalWikiPath!))).toEqual(wikiBytes);
});
