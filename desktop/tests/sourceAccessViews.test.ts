import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../../src/wiki/library.js';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { SourceAccessDeniedError } from '../../src/wiki/sourceAccess.js';
import { listOutputFiles, searchOutputFiles, readOutputFile, outputExportSource } from '../../src/wiki/outputFiles.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import { SessionManager, type AgentLike, type AgentFactory } from '../src/engine/sessionManager.js';
import { sessionSourceReferences } from '../src/engine/sessionSourceAccess.js';
import { readTaskDigest, assertTaskAccess } from '../src/engine/taskDashboard.js';
import type { EngineEvent } from '../src/shared/protocol.js';

let dir: string, source: string, denied: string[], queue: QueueStore, library: LibraryService, store: SessionStore;
const stamp = '2026-11-11T00:00:00Z', secret = 'private-title-and-content';
const messages = (file: string) => [
  { role: 'assistant', content: '', tool_calls: [{ id: 'read', function: { name: 'read_file', arguments: JSON.stringify({ path: file }) } }] },
  { role: 'tool', tool_call_id: 'read', content: JSON.stringify({ ok: true, path: file, content: secret }) },
  { role: 'assistant', content: secret },
];
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-access-views-')));
  source = path.join(dir, 'source.txt'); fs.writeFileSync(source, secret); denied = [];
  queue = new QueueStore(path.join(dir, 'queue.json'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false,
    sourceAccess: () => ({ deniedSourceFiles: denied, jobs: Object.values(queue.load().jobs) }) });
  store = new SessionStore(path.join(dir, 'sessions'));
  store.create({ id: 'old', title: secret, createdAt: stamp, model: 'model' });
  store.appendMessages('old', messages(source));
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const check = (history: () => unknown[]) => library.assertReadableReferences(() => sessionSourceReferences(history(), dir));
function setup(send?: AgentLike['send']) {
  let history: unknown[] = [];
  const agent: AgentLike = { send: send ?? vi.fn(async () => 'ok'), exportHistory: () => history,
    restoreHistory: items => { history = [...items]; }, snapshot: () => secret, reset: () => { history = []; } };
  const make = vi.fn(() => ({ agent, model: 'model' }));
  const events: EngineEvent[] = [];
  const manager = new SessionManager(store, make, evt => events.push(evt), '', undefined, undefined, check);
  return { manager, make, agent, events };
}

it('redacts list and opened history without creating an agent or changing the original JSONL', () => {
  const file = path.join(dir, 'sessions/old.jsonl'); fs.appendFileSync(file, '{"unknown":"keep"}\r\n');
  const before = fs.readFileSync(file), { manager, make } = setup();
  denied = [source];
  expect(manager.list()).toEqual([expect.objectContaining({ id: 'old', title: '受限会话', readOnly: true, msgCount: 0 })]);
  expect(manager.resume('old')).toMatchObject({ meta: { readOnly: true }, display: [] });
  expect(JSON.stringify([manager.list(), manager.resume('old')])).not.toContain(secret);
  expect(make).not.toHaveBeenCalled(); expect(fs.readFileSync(file)).toEqual(before);
  denied = [];
  expect(manager.resume('old').display).toContainEqual(expect.objectContaining({ text: secret }));
  expect(manager.list()[0].title).toBe(secret); expect(make).not.toHaveBeenCalled();
});

it('rejects continue, summary, rename, reset and runtime selection before any mutation or agent creation', async () => {
  const file = path.join(dir, 'sessions/old.jsonl'), before = fs.readFileSync(file), { manager, make } = setup();
  denied = [source];
  await expect(manager.send('old', 'continue')).rejects.toThrow('权限已撤销');
  for (const action of [() => manager.startTurn('old', 'continue'), () => manager.snapshot('old'),
    () => manager.rename('old', 'new'), () => manager.reset('old'), () => manager.selectRuntime('old', 'api', 'revision')])
    expect(action).toThrow('权限已撤销');
  expect(make).not.toHaveBeenCalled(); expect(fs.readFileSync(file)).toEqual(before);
});

it('suppresses late content, artifacts and refs but persists a completed receipt for audit', async () => {
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const { manager, agent, events } = setup(async (_text, opts) => {
    await waiting;
    agent.restoreHistory([...agent.exportHistory(), { role: 'assistant', content: secret }]);
    opts.events?.onThinking?.({ text: secret, source: 'model' });
    opts.events?.onAssistantText?.({ text: secret, final: true });
    opts.events?.onToolRound?.({ name: 'write_file', args: { path: `${secret}.md` }, ok: true,
      result: { ok: true, path: path.join(dir, `${secret}.md`) }, preview: secret });
    return secret;
  });
  const before = fs.readFileSync(path.join(dir, 'sessions/old.jsonl'));
  const turn = manager.send('old', 'continue'); denied = [source]; manager.refreshAccess(); finish();
  expect(await turn).toMatchObject({ error: expect.stringContaining('权限已撤销') });
  expect(events.some(evt => evt.kind === 'session.accessChanged' && evt.warning)).toBe(true);
  expect(events.some(evt => ['session.assistantText', 'session.artifact', 'session.thinking', 'session.refs', 'session.toolRound'].includes(evt.kind))).toBe(false);
  expect(JSON.stringify(events)).not.toContain(secret);
  const after = fs.readFileSync(path.join(dir, 'sessions/old.jsonl'));
  expect(after.subarray(0, before.length)).toEqual(before);
  expect(store.load('old')?.messages.at(-1)).toMatchObject({ content: secret });
});

it('denies a pending approval when access changes and never exposes its preview on reopen', async () => {
  let history: unknown[] = [], answer: string | undefined;
  const events: EngineEvent[] = [];
  const make: AgentFactory = (_id, approval) => ({ model: 'model', agent: {
    exportHistory: () => history, restoreHistory: items => { history = items; },
    send: async (_text, opts) => { answer = await approval.request('exec', secret, secret, opts.signal); return 'done'; },
  } });
  const manager = new SessionManager(store, make, evt => events.push(evt), '', undefined, undefined, check);
  const turn = manager.send('old', 'continue');
  await vi.waitFor(() => expect(events.some(evt => evt.kind === 'session.approvalRequest')).toBe(true));
  denied = [source]; events.length = 0; manager.refreshAccess();
  await turn;
  expect(answer).toBe('no'); expect(manager.resume('old').pendingApproval).toBeUndefined();
  expect(JSON.stringify(events)).not.toContain(secret);
});

it('does not expose internal policy errors or return partial task details after an access failure', () => {
  const manager = new SessionManager(store, vi.fn(), vi.fn(), '', undefined, undefined, () => { throw new Error(secret); });
  expect(manager.resume('old')).toMatchObject({ meta: { readOnly: true }, display: [] });
  expect(JSON.stringify(manager.list())).not.toContain(secret);
  queue.mutate(state => {
    state.jobs.a = { id: 'a', file: source, collection: 'work', status: 'pending', force: false, attempts: 0, enqueuedAt: stamp };
    state.jobs.b = { ...state.jobs.a, id: 'b', sessionId: 'old' };
  });
  const digest = readTaskDigest(queue, library, 'self', undefined, true, undefined, () => { throw new Error(secret); });
  expect(digest).toMatchObject({ jobs: [], dead: [], canControl: false, counts: { pending: 0, running: 0, completed: 0, dead: 0 } });
  expect(digest.readError).toContain('无法读取任务'); expect(JSON.stringify(digest)).not.toContain(secret);
});

it('keeps actual task status and counts while hiding restricted titles, paths, errors and results', () => {
  const wiki = library.putNew({ id: 'private', title: secret, collection: 'work', content: secret, summary: secret,
    tags: [], links: [], updated: stamp, source: { type: 'file', value: source } });
  queue.mutate(state => {
    state.jobs.a = { id: 'a', file: source, sourceTitle: secret, collection: secret, status: 'completed', force: false,
      attempts: 0, enqueuedAt: stamp, stage: secret, lastError: secret, finalEntryId: wiki.id, finalWikiPath: wiki.wikiPath };
    state.jobs.b = { id: 'b', file: `${source}.other`, sourceTitle: 'other', collection: 'work', status: 'pending', force: false, attempts: 0, enqueuedAt: stamp };
  });
  const before = fs.readFileSync(queue.path); denied = [source];
  const digest = readTaskDigest(queue, library, 'self');
  expect(digest.counts).toEqual({ pending: 1, completed: 1, running: 0, dead: 0 });
  expect(digest.jobs?.[0]).toMatchObject({ id: 'a', status: 'completed', accessRestricted: true, title: '受限任务' });
  expect(JSON.stringify(digest)).not.toContain(secret); expect(JSON.stringify(digest)).not.toContain(source + '"');
  expect(() => assertTaskAccess(queue.load().jobs.a, library)).toThrow(SourceAccessDeniedError);
  expect(fs.readFileSync(queue.path)).toEqual(before);
  denied = []; expect(readTaskDigest(queue, library, 'self').jobs?.[0].title).toBe(secret);
});

it('applies the same task restriction to a scheduled job whose retained session is restricted', () => {
  queue.mutate(state => { state.jobs.job = { id: 'job', sessionId: 'old', collection: 'reports', status: 'dead',
    force: false, attempts: 1, enqueuedAt: stamp, lastError: secret,
    scheduled: { taskId: 'daily', taskCreatedAt: stamp, scheduleKey: 'once', fireTime: stamp, input: 'report',
      title: secret, outputSubpath: 'daily', requireApproval: true, review: false, advance: true, resultStatus: 'ok' } }; });
  const { manager } = setup(); denied = [source];
  const digest = readTaskDigest(queue, library, 'self', undefined, true, undefined, id => manager.assertReadable(id));
  expect(digest.dead[0]).toMatchObject({ id: 'job', accessRestricted: true, status: 'dead' });
  expect(digest.dead[0].sessionId).toBeUndefined(); expect(JSON.stringify(digest)).not.toContain(secret);
});

it('filters output metadata and stale filename searches, and still refuses preview and export', () => {
  const output = path.join(library.getWikiRoot(), 'reports'); fs.mkdirSync(output, { recursive: true });
  const file = path.join(output, `${secret}.txt`); fs.writeFileSync(file, secret); fs.writeFileSync(path.join(output, 'other.txt'), 'other');
  const before = fs.readFileSync(file), listed = listOutputFiles(library, 'reports').files;
  expect(listed).toHaveLength(2); denied = [file];
  expect(listOutputFiles(library, 'reports').files.map(item => item.name)).toEqual(['other.txt']);
  expect(searchOutputFiles(library, 'reports', listed, secret).hits).toEqual([]);
  expect(() => readOutputFile(library, 'reports', `reports/${secret}.txt`)).toThrow(SourceAccessDeniedError);
  expect(() => outputExportSource(library, 'reports', `reports/${secret}.txt`)).toThrow(SourceAccessDeniedError);
  expect(fs.readFileSync(file)).toEqual(before);
  denied = []; expect(searchOutputFiles(library, 'reports', listed, secret).hits).toHaveLength(1);
});
