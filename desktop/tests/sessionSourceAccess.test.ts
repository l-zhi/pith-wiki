import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall, type Context } from '@earendil-works/pi-ai';
import { LibraryService } from '../../src/wiki/library.js';
import { ContextAssembler } from '../../src/wiki/assembler.js';
import { sessionSourceReferences } from '../src/engine/sessionSourceAccess.js';
import { PiCoreAgent, type PiCoreToolSpec } from '../src/engine/piCoreAgent.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import { SessionManager } from '../src/engine/sessionManager.js';
import { buildScopePreamble } from '../src/engine/piCoreWiring.js';
import type { ToolContext } from '../../src/tools/index.js';

let dir: string, root: string, source: string, wikiPath: string, denied: string[], library: LibraryService;
const stamp = '2026-11-11T00:00:00Z';
function trace(name: string, args: unknown, result: unknown, extra: Record<string, unknown> = {}) {
  return [{ role: 'assistant', content: '', tool_calls: [{ id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', tool_call_id: 'call', content: typeof result === 'string' ? result : JSON.stringify(result), ...extra }];
}
const check = (messages: readonly unknown[]) => library.assertReadableReferences(() => sessionSourceReferences(messages, dir));
const privateTrace = () => trace('wiki_get', { id: 'private', wiki_path: wikiPath },
  { ok: true, entry: { id: 'private', wikiPath, title: 'Private', source: { type: 'file', value: source }, content: 'private-source-text' } });
const longHistory = () => [ ...privateTrace(), ...Array.from({ length: 12 }, (_, i) => [
  { role: 'user', content: `${i} ${'历史问题'.repeat(100)}` }, { role: 'assistant', content: '历史内容'.repeat(100) },
]).flat() ];
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-session-access-')));
  root = path.join(dir, 'wiki'); fs.mkdirSync(root); source = path.join(dir, 'private.txt'); fs.writeFileSync(source, 'original'); denied = [];
  library = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: denied, jobs: [{ id: 'source-job',
    file: source, collection: 'work', force: false, status: 'completed', attempts: 0, enqueuedAt: stamp }] }) });
  wikiPath = library.put({ id: 'private', title: 'Private', collection: 'work', summary: 'needle', content: 'private-source-text',
    source: { type: 'file', value: source }, tags: [], links: [], updated: stamp }).wikiPath!;
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
function setup(tools: PiCoreToolSpec[] = [], maxContextTokens = 6000) {
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', tools, maxContextTokens,
    assertHistoryAccess: history => library.assertReadableReferences(() => sessionSourceReferences(history(), dir)) });
  return { faux, agent };
}

it.each(['wiki_get', 'wiki_read_source', 'wiki_list', 'wiki_grep', 'wiki_query', 'read_file'])('recognizes %s source provenance without rewriting any history', name => {
  const ref = { id: 'private', title: 'Private', wiki_path: wikiPath };
  const result = name === 'wiki_get' ? { ok: true, entry: ref } : name === 'wiki_read_source' ? { ok: true, ...ref, source_path: source } :
    name === 'wiki_query' ? { ok: true, references: [ref], context: 'private-source-text' } :
    name === 'read_file' ? { ok: true, path: 'private.txt', content: 'private-source-text' } : { ok: true, items: [ref] };
  const messages = trace(name, name === 'read_file' ? { path: source } : {}, result), before = JSON.stringify(messages);
  denied = [source]; expect(() => check(messages)).toThrow('权限已撤销'); expect(JSON.stringify(messages)).toBe(before);
});

it('uses exact source-job and legacy query references, but keeps a distinct physical duplicate readable', () => {
  const other = path.join(root, 'other', 'copy.md'); fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, fs.readFileSync(path.join(root, wikiPath), 'utf8').replace(source, `${source}.other`)); library.rebuildIndex();
  denied = [source];
  expect(() => check(trace('wiki_read_source', {}, { ok: true, source_job_id: 'source-job', content: 'original' }))).toThrow('权限已撤销');
  expect(() => check(trace('wiki_query', {}, { ok: true, referenced_entries: ['private'], context: 'private-source-text' }))).toThrow('权限已撤销');
  expect(() => check(trace('wiki_query', {}, { ok: true, referenced_entries: ['private'],
    references: [{ id: 'private', wikiPath: 'other/copy.md' }], context: 'other' }))).not.toThrow();
});

it('checks generated scope content, not ordinary questions or assistant prose', () => {
  const context = { library, assembler: new ContextAssembler(library), config: { workspaceRoot: dir } } as ToolContext;
  const preamble = buildScopePreamble(context, 'needle', { collections: ['work'], folders: [], entryIds: [], wikiPaths: [wikiPath] });
  denied = [source];
  expect(() => check([{ role: 'user', content: preamble }])).toThrow('权限已撤销');
  expect(() => check([{ role: 'user', content: `Can I read ${source}?` }, { role: 'assistant', content: `## Private (private)\nwiki_path: ${wikiPath}` }])).not.toThrow();
});

it('does not poison a history with a failed or never-executed read request', () => {
  denied = [source];
  expect(() => check(trace('read_file', { path: source }, { ok: false, error: 'denied' }))).not.toThrow();
  expect(() => check(trace('wiki_get', { id: 'private' }, 'read failed', { isError: true }))).not.toThrow();
  expect(() => check(privateTrace().slice(0, 1))).not.toThrow();
});

it('rejects unverifiable Wiki receipts only when there are restrictions, keeping the normal path lazy', () => {
  const messages = trace('wiki_query', {}, 'legacy truncated private response');
  expect(() => check(messages)).not.toThrow(); denied = [source];
  expect(() => check(messages)).toThrow('无法核验');
  const extract = vi.fn(() => sessionSourceReferences(messages, dir)); denied = [];
  library.assertReadableReferences(extract); expect(extract).not.toHaveBeenCalled();
});

it('blocks old-history replay and digest input before any model request, without changing JSONL bytes', async () => {
  const store = new SessionStore(path.join(dir, 'sessions')); store.create({ id: 'old', title: 'Old', createdAt: stamp, model: 'old-model' });
  store.appendMessages('old', [...privateTrace(), { role: 'assistant', content: 'A derived private answer' }]);
  const sessionFile = path.join(dir, 'sessions', 'old.jsonl'); fs.appendFileSync(sessionFile, '{"unknown":"preserve"}\r\n');
  const before = fs.readFileSync(sessionFile), { faux, agent } = setup();
  const respond = vi.fn(async () => fauxAssistantMessage([fauxText('must not run')])); faux.setResponses([respond]);
  const manager = new SessionManager(store, () => ({ agent, model: 'fixture' }), () => {});
  manager.resume('old'); denied = [source];
  expect(await manager.send('old', 'Continue')).toMatchObject({ error: expect.stringContaining('权限已撤销') });
  expect(() => manager.snapshot('old')).toThrow('权限已撤销');
  expect(respond).not.toHaveBeenCalled(); expect(fs.readFileSync(sessionFile)).toEqual(before);
  expect(store.load('old')?.messages).toHaveLength(3);
});

it('does not use a cached summary after its canonical source history becomes restricted', async () => {
  const { faux, agent } = setup(); agent.restoreHistory(longHistory()); let summaries = 0;
  const respond = vi.fn(async (request: Context) => {
    faux.appendResponses([respond]); if (request.systemPrompt?.startsWith('整理这段')) summaries++;
    return fauxAssistantMessage([fauxText(request.systemPrompt?.startsWith('整理这段') ? 'Cached private summary' : 'done')]);
  });
  faux.setResponses([respond]); await agent.send('Continue'); expect(summaries).toBeGreaterThan(0);
  const previous = agent.exportHistory(), calls = respond.mock.calls.length; denied = [source];
  await expect(agent.send('Continue again')).rejects.toThrow('权限已撤销');
  expect(respond).toHaveBeenCalledTimes(calls); expect(agent.exportHistory()).toEqual(previous);
  denied = []; await expect(agent.send('Continue after a verified grant')).resolves.toBe('done');
});

it('stops after an in-flight summary if source permission changes, without making the answer request', async () => {
  const { faux, agent } = setup(); agent.restoreHistory(longHistory());
  const respond = vi.fn(async (request: Context) => {
    expect(request.systemPrompt?.startsWith('整理这段')).toBe(true); denied = [source];
    return fauxAssistantMessage([fauxText('late private summary')]);
  });
  faux.setResponses([respond]); const emitted = vi.fn();
  await expect(agent.send('Continue', { events: { onAssistantText: emitted } })).rejects.toThrow('权限已撤销');
  expect(respond).toHaveBeenCalledOnce(); expect(emitted).not.toHaveBeenCalled();
  expect(JSON.stringify(agent.exportHistory())).toContain('private-source-text');
});

it('rejects late answer text and blocks tool effects when a source used by the model is revoked', async () => {
  const write = vi.fn(async () => ({ ok: true }));
  const { faux, agent } = setup([{ name: 'write_file', description: 'write', parameters: { type: 'object', properties: {} }, execute: write }]);
  agent.restoreHistory(privateTrace());
  const respond = vi.fn(async () => { denied = [source]; return fauxAssistantMessage([fauxText('late private answer'), fauxToolCall('write_file', {})], { stopReason: 'toolUse' }); });
  faux.setResponses([respond]); const emitted = vi.fn();
  await expect(agent.send('Continue', { events: { onAssistantText: emitted } })).rejects.toThrow('权限已撤销');
  expect(write).not.toHaveBeenCalled(); expect(emitted).not.toHaveBeenCalled(); expect(respond).toHaveBeenCalledOnce();
});

it('keeps a completed late tool receipt for audit but does not send it back to the model or emit its content', async () => {
  const read = vi.fn(async () => { denied = [source]; return { ok: true, path: source, content: 'private-late-tool-body' }; });
  const { faux, agent } = setup([{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } }, execute: read }]);
  const respond = vi.fn(async () => fauxAssistantMessage([fauxToolCall('read_file', { path: source })], { stopReason: 'toolUse' }));
  faux.setResponses([respond]); const text = vi.fn(), tools = vi.fn();
  await expect(agent.send('Read', { events: { onAssistantText: text, onToolRound: tools } })).rejects.toThrow('权限已撤销');
  expect(read).toHaveBeenCalledOnce(); expect(respond).toHaveBeenCalledOnce(); expect(text).not.toHaveBeenCalled(); expect(tools).not.toHaveBeenCalled();
  expect(JSON.stringify(agent.exportHistory())).toContain('private-late-tool-body');
});

it('lets unrelated conversations and explicit read failures continue while the source remains restricted', async () => {
  const { faux, agent } = setup(); agent.restoreHistory(trace('wiki_get', { id: 'private' }, { ok: false, error: 'denied' })); denied = [source];
  const respond = vi.fn(async () => fauxAssistantMessage([fauxText('unrelated answer')])); faux.setResponses([respond]);
  await expect(agent.send('What is 2 + 2?')).resolves.toBe('unrelated answer'); expect(respond).toHaveBeenCalledOnce();
});
