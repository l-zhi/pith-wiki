import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../../src/wiki/library.js';
import { projectSourceAccess, type SessionSourceAccess } from '../../src/wiki/sourceAccess.js';
import { listOutputFiles, readOutputFile, searchOutputFiles } from '../../src/wiki/outputFiles.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import { SessionManager, type AgentLike } from '../src/engine/sessionManager.js';
import { sessionSourceReferences, sessionWrittenFiles } from '../src/engine/sessionSourceAccess.js';
import { readFileTool } from '../../src/tools/read_file.js';
import type { ToolContext } from '../../src/tools/index.js';
import { ScheduledOutputAgent } from '../src/engine/scheduledOutputAgent.js';
import { HydrationService } from '../../src/wiki/hydration.js';
import type { ChatCompletion } from 'openai/resources/chat/completions';

let dir: string, root: string, source: string, denied: string[], store: SessionStore, library: LibraryService;
const stamp = '2026-11-11T00:00:00Z', secret = 'original-private-content';
const pair = (name: string, args: unknown, result: unknown, id = 'call') => [
  { role: 'assistant', content: '', tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] },
  { role: 'tool', tool_call_id: id, content: JSON.stringify(result) },
];
const read = (file: string) => pair('read_file', { path: file }, { ok: true, path: file, content: secret }, 'read');
const write = (file: string) => pair('write_file', { path: 'requested.txt', content: secret }, { ok: true, path: file }, 'write');
const file = (name: string, content = secret) => { const result = path.join(dir, name); fs.mkdirSync(path.dirname(result), { recursive: true }); fs.writeFileSync(result, content); return result; };
function session(id: string, messages: unknown[] = []) {
  store.create({ id, title: id, createdAt: stamp, model: 'model' }); store.appendMessages(id, messages);
  return path.join(dir, 'sessions', `${id}.jsonl`);
}
const entry = (id: string, sourceSessionId?: string) => ({ id, collection: 'reports', title: id, summary: secret,
  content: secret, tags: [], links: [], updated: stamp, source: { type: 'inline' as const }, sourceSessionId });
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-output-access-')));
  root = path.join(dir, 'wiki'); fs.mkdirSync(root); source = file('source.txt'); denied = [];
  store = new SessionStore(path.join(dir, 'sessions'));
  library = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: denied, jobs: [],
    sessions: () => store.sourceAccessRecords(dir) }) });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('propagates a mixed source through JSONL, actual outputs, later conversations and summaries without changing bytes', async () => {
  const output = file('wiki/reports/report.txt'), later = file('wiki/reports/later.html');
  const unrelated = file('wiki/reports/unrelated/report.txt', 'public');
  const first = session('first', [...read(source), ...read(file('public.txt', 'public')), ...write(output)]);
  const second = session('second', [...read(output), ...write(later)]);
  const other = session('other', [...read(path.join(dir, 'public.txt')), ...write(unrelated)]);
  const summary = library.putNew(entry('summary', 'second'));
  const protectedFiles = [source, first, second, output, later, path.join(root, summary.wikiPath!)];
  const originals = new Map([...protectedFiles, other, unrelated].map(p => [p, fs.readFileSync(p)]));
  const stale = listOutputFiles(library, 'reports').files; denied = [source];
  for (const p of protectedFiles) expect(() => library.assertReadablePath(p)).toThrow('权限已撤销');
  expect(() => library.assertReadablePath(other)).not.toThrow(); expect(() => library.assertReadablePath(unrelated)).not.toThrow();
  expect(library.get('summary')).toBeNull();
  expect(library.readableEntries([summary])).toEqual([]);
  expect(listOutputFiles(library, 'reports').files.map(f => f.path)).toEqual(['reports/unrelated/report.txt']);
  expect(searchOutputFiles(library, 'reports', stale, 'report').hits.map(hit => hit.file.path)).toEqual(['reports/unrelated/report.txt']);
  expect(() => readOutputFile(library, 'reports', 'reports/later.html')).toThrow('权限已撤销');
  const ctx = { library, config: { workspaceRoot: dir, wikiRoot: root, maxToolPayloadBytes: 10000, readOnly: true } } as ToolContext;
  await expect(readFileTool.handler({ path: first }, ctx)).rejects.toThrow('权限已撤销');
  expect(() => library.putNew(entry('blocked-new-summary', 'first'))).toThrow('权限已撤销');
  for (const [p, bytes] of originals) expect(fs.readFileSync(p)).toEqual(bytes);
  denied = []; expect(library.get('summary')).not.toBeNull();
  for (const p of protectedFiles) expect(() => library.assertReadablePath(p)).not.toThrow();
  for (const [p, bytes] of originals) expect(fs.readFileSync(p)).toEqual(bytes);
});

it('retains provenance from reset backups and refreshes cached edges after ordinary edits', () => {
  const output = file('wiki/reports/old.txt'), active = session('first', [...read(source), ...write(output)]);
  store.sourceAccessRecords(dir); // populate only the in-memory edge cache
  store.replaceMessages('first', [{ role: 'user', content: 'new conversation' }]);
  const before = fs.readFileSync(active); denied = [source];
  expect(() => library.assertReadablePath(output)).toThrow('权限已撤销');
  const retained = store.sourceAccessRecords(dir);
  expect(retained.filter(record => record.id === 'first')).toHaveLength(2);
  const backup = retained.find(record => record.file !== active)!.file;
  expect(() => library.assertReadablePath(backup)).toThrow('权限已撤销');
  expect(fs.readFileSync(active)).toEqual(before);
  denied = [];
  const second = file('wiki/reports/new.txt'); store.appendMessages('first', write(second));
  expect(store.sourceAccessRecords(dir).flatMap(record => record.outputs)).toContain(second);
  denied = [source]; expect(() => library.assertReadablePath(second)).toThrow('权限已撤销');
});

it('keeps restrictions and output bytes after the originating conversation is removed from the list', () => {
  const output = file('wiki/reports/retained.txt');
  const active = session('removed', [...read(source), ...write(output)]);
  const original = fs.readFileSync(active), outputBytes = fs.readFileSync(output);
  store.sourceAccessRecords(dir); // removing an active file must invalidate its cached inventory
  expect(store.delete('removed')).toBe(true); expect(store.list()).toEqual([]);
  store = new SessionStore(path.join(dir, 'sessions'));
  const retained = store.sourceAccessRecords(dir);
  expect(retained).toHaveLength(1); expect(fs.readFileSync(retained[0].file)).toEqual(original);
  denied = [source];
  expect(() => library.assertReadablePath(output)).toThrow('权限已撤销');
  expect(() => library.assertReadablePath(retained[0].file)).toThrow('权限已撤销');
  denied = []; expect(() => library.assertReadablePath(output)).not.toThrow();
  expect(fs.readFileSync(output)).toEqual(outputBytes);
});

it('does not stop at the origin UI lookup limit and does not retain message bodies in cached projections', () => {
  for (let i = 0; i < 1003; i++) session(`s${i}`, i === 1002 ? read(source) : []);
  const records = store.sourceAccessRecords(dir);
  expect(records).toHaveLength(1003); expect(JSON.stringify(records)).not.toContain(secret);
  records.find(record => record.id === 's1002')!.references[0].path = path.join(dir, 'forged');
  expect(store.sourceAccessRecords(dir).find(record => record.id === 's1002')!.references[0].path).toBe(source);
  denied = [source]; expect(() => library.assertReadablePath(path.join(dir, 'sessions/s1002.jsonl'))).toThrow('权限已撤销');
});

it('is lazy without denials and refuses an incomplete inventory instead of treating omitted bytes as public', () => {
  const p = session('large', read(source)), before = fs.readFileSync(p);
  const scan = vi.fn(() => store.sourceAccessRecords(dir, 128));
  const checked = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: denied, jobs: [], sessions: scan }) });
  checked.list(); expect(scan).not.toHaveBeenCalled(); denied = [source];
  expect(() => checked.list()).toThrow('记录不完整'); expect(scan).toHaveBeenCalledOnce();
  expect(store.sourceAccessRecords(dir, 128)[0]).toMatchObject({ id: 'large', incomplete: true });
  expect(fs.readFileSync(p)).toEqual(before);
});

it.each(['bad-line', 'unknown-version', 'symlink'] as const)('does not clear restrictions through %s session records', kind => {
  const p = session('first', read(source)); store.sourceAccessRecords(dir);
  if (kind === 'bad-line') fs.appendFileSync(p, 'unparseable\n');
  else if (kind === 'unknown-version') fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('"v":1', '"v":99'));
  else { fs.unlinkSync(p); fs.symlinkSync(file('external.jsonl', '{}'), p); }
  denied = [source]; expect(() => library.list()).toThrow('记录不完整');
});

it('rejects a symlinked history directory without traversing it', () => {
  session('first'); const outside = path.join(dir, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(dir, 'sessions/history')); denied = [source];
  expect(() => library.list()).toThrow('symlink');
});

it('restricts explicit summaries with a missing source session and keeps unrelated entries available', () => {
  library.putNew(entry('missing', 'absent')); library.putNew(entry('independent'));
  denied = [source]; expect(library.list().map(e => e.id)).toEqual(['independent']);
  expect(() => library.assertReadableReferences(() => [{ sessionId: 'absent' }])).toThrow('权限已撤销');
  expect(() => library.putNew(entry('new-missing', 'never-known'))).toThrow('权限已撤销');
});

it('uses only successful paired actual destinations, never args, prose, failed calls or duplicate call IDs', () => {
  const output = path.join(root, 'reports', 'actual-2.txt');
  const good = write(output);
  expect(sessionWrittenFiles(good)).toEqual({ files: [output], unverifiable: false });
  expect(sessionWrittenFiles([{ role: 'assistant', content: output }, ...good.slice(0, 1)])).toEqual({ files: [], unverifiable: false });
  const failed = pair('write_file', { path: output }, { ok: false, error: 'no write' });
  expect(sessionWrittenFiles(failed)).toEqual({ files: [], unverifiable: false });
  expect(sessionWrittenFiles([good[0], good[0], good[1]])).toEqual({ files: [], unverifiable: true });
  expect(sessionWrittenFiles(pair('write_file', {}, { ok: true, path: 'relative.txt' }))).toMatchObject({ files: [], unverifiable: true });
});

it('uses current successful tool receipts before a live turn has been saved', async () => {
  session('live'); const output = file('wiki/reports/in-flight.txt'); let history: unknown[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const agent: AgentLike = { restoreHistory: items => { history = items; }, exportHistory: () => history,
    send: async () => { history.push(...read(source), ...write(output)); await pending; return 'done'; } };
  const manager = new SessionManager(store, () => ({ agent, model: 'model' }), () => {});
  const checked = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: denied, jobs: [],
    sessions: () => manager.sourceAccessRecords(dir) }) });
  const turn = manager.send('live', 'run');
  expect(store.load('live')!.messages).toHaveLength(0);
  denied = [source]; expect(() => checked.assertReadablePath(output)).toThrow('权限已撤销');
  finish(); await turn;
  expect(() => checked.assertReadablePath(output)).toThrow('权限已撤销');
});

it('handles chained/cyclic session dependencies and precise duplicate Wiki identities', () => {
  const one = library.putNew({ ...entry('same'), collection: 'first', source: { type: 'file', value: source } });
  const two = library.putNew({ ...entry('same'), collection: 'second' });
  const secondFile = path.join(root, two.wikiPath!);
  fs.writeFileSync(secondFile, fs.readFileSync(secondFile, 'utf8').replace(`id: ${two.id}\n`, 'id: same\n'));
  library.rebuildIndex(); expect(library.list().filter(item => item.id === 'same')).toHaveLength(2);
  const records: SessionSourceAccess[] = [
    { id: 'a', file: path.join(dir, 'a.jsonl'), references: [{ wikiPath: one.wikiPath }], outputs: [path.join(dir, 'a.txt')] },
    { id: 'b', file: path.join(dir, 'b.jsonl'), references: [{ sessionId: 'a' }, { sessionId: 'c' }], outputs: [path.join(dir, 'b.txt')] },
    { id: 'c', file: path.join(dir, 'c.jsonl'), references: [{ sessionId: 'b' }], outputs: [] },
    { id: 'other', file: path.join(dir, 'other.jsonl'), references: [{ id: 'same', wikiPath: two.wikiPath }], outputs: [] },
  ];
  const result = projectSourceAccess(root, library.list(), { deniedSourceFiles: [source], jobs: [], sessions: () => records });
  expect([...result.sessionIds].sort()).toEqual(['a', 'b', 'c']);
  expect(result.files.has(path.join(dir, 'b.txt'))).toBe(true); expect([...result.files].every(p => path.isAbsolute(p))).toBe(true);
});

it('records a new scheduled fallback summary on its existing session without touching old output files', async () => {
  const prior = file('wiki/reports/old.md', '# Old\r\nExact legacy bytes\r\n'); const before = fs.readFileSync(prior);
  session('scheduled', read(source));
  const history = read(source);
  const agent: AgentLike = { send: async () => '# Daily report\nSummary', exportHistory: () => history, restoreHistory: () => {} };
  const wrapper = new ScheduledOutputAgent(agent, library, { taskId: 'daily', subpath: 'daily', firedAt: stamp }, 'reports',
    { sessionId: 'scheduled', assertHistoryAccess: history => library.assertReadableReferences(() => sessionSourceReferences(history(), dir)) });
  await wrapper.send('report', {});
  const created = library.list('reports').find(item => item.sourceSessionId === 'scheduled');
  expect(created).toBeDefined(); expect(created?.scheduledTaskId).toBe('daily');
  const saved = fs.readFileSync(path.join(root, created!.wikiPath!)); denied = [source];
  expect(library.get(created!.id, created!.collection, created!.wikiPath)).toBeNull();
  expect(fs.readFileSync(path.join(root, created!.wikiPath!))).toEqual(saved);
  expect(fs.readFileSync(prior)).toEqual(before);
});

it.each(['before', 'after'] as const)('refuses scheduled publication when the source is restricted %s the reply', async phase => {
  session('scheduled', read(source)); const history = read(source);
  const send = vi.fn(async () => { denied = [source]; return secret; });
  const agent: AgentLike = { send, exportHistory: () => history, restoreHistory: () => {} };
  const wrapper = new ScheduledOutputAgent(agent, library, { taskId: 'daily', subpath: 'daily' }, 'reports',
    { sessionId: 'scheduled', assertHistoryAccess: history => library.assertReadableReferences(() => sessionSourceReferences(history(), dir)) });
  if (phase === 'before') denied = [source];
  const onAssistantText = vi.fn();
  await expect(wrapper.send('report', { events: { onAssistantText } })).rejects.toThrow('权限已撤销');
  expect(send).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1); expect(onAssistantText).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(root, 'reports'))).toBe(false); expect(wrapper.exportHistory()).toEqual(history);
});

it('rechecks conversation digest access before accepting model text or starting JSON repair', async () => {
  session('digest', read(source));
  const create = vi.fn(async () => { denied = [source]; return { id: 'fixture', object: 'chat.completion', created: 0, model: 'fixture',
    choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', refusal: null, content: 'invalid ' + secret } }] } as ChatCompletion; });
  const hydrator = new HydrationService({ chat: { completions: { create } } }, 'fixture', library);
  const input = { rawContent: secret, source: { type: 'inline' as const }, collectionId: 'reports', mode: 'conversation' as const,
    assertCurrent: () => library.assertReadableReferences(() => [{ sessionId: 'digest' }]) };
  await expect(hydrator.hydrate(input)).rejects.toThrow('权限已撤销');
  expect(create).toHaveBeenCalledTimes(1);
  await expect(hydrator.hydrate(input)).rejects.toThrow('权限已撤销');
  expect(create).toHaveBeenCalledTimes(1); expect(library.list()).toEqual([]);
});

it('blocks raw aggregate paths and their derived reports without blocking structured reads of unrelated sessions', async () => {
  const queueFile = file('queue/state.json', '{"private":"value"}');
  const log = file('logs/task.log'), sibling = file('logs-other/keep.txt', 'public');
  const transcript = file('transcripts/old.jsonl'), output = file('wiki/reports/aggregate.txt');
  const safeSession = session('public', read(sibling));
  session('aggregate', [...read(queueFile), ...write(output)]);
  const privatePaths = [queueFile, path.join(dir, 'logs'), path.join(dir, 'transcripts'), path.join(dir, 'sessions')];
  const checked = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: denied, jobs: [],
    privatePaths, sessions: () => store.sourceAccessRecords(dir) }) });
  denied = [source];
  for (const p of [queueFile, log, transcript, safeSession, output]) expect(() => checked.assertReadablePath(p)).toThrow('权限已撤销');
  expect(() => checked.assertReadablePath(sibling)).not.toThrow();
  expect(() => checked.assertReadableReferences(() => sessionSourceReferences(store.load('public')!.messages, dir))).not.toThrow();
  const alias = path.join(dir, 'alias-logs'); fs.symlinkSync(path.join(dir, 'logs'), alias);
  expect(() => checked.assertReadablePath(path.join(alias, 'task.log'))).toThrow('权限已撤销');
  denied = []; for (const p of [queueFile, log, transcript, safeSession, output]) expect(() => checked.assertReadablePath(p)).not.toThrow();
});
