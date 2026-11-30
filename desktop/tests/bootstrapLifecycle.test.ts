import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EngineRequest, BridgeMessage, McpListDTO, McpTestDTO, WeReadStatusDTO, WeReadTestDTO, WeReadImportDTO, LarkVerifiedDTO, LarkConnectionDTO } from '../src/shared/protocol.js';
import { oauthFixture } from '../../tests/fixtures/mcp-oauth.js';
import { textPdf } from '../../tests/fixtures/pdf.js';
import type { WikiDraftDTO, WikiHistoryDTO, CreatedWikiDTO, WikiVersionPreviewDTO, WikiVersionRequestDTO, SettingsDTO } from '../src/shared/protocol.js';
import type { RunQueueOptions } from '../../src/wiki/queue/runner.js';

const mock = vi.hoisted(() => ({
  watchMode: 'ready' as 'ready' | 'waiting' | 'startup-error' | 'close-error',
  watchCalls: 0, workerCalls: 0, workerClosed: 0, scheduleThrows: false,
  failWatch: undefined as undefined | ((error: Error) => void),
  reply: undefined as undefined | ((body: any) => unknown),
  piError: '', piCalls: 0, coreCalls: 0, piResolutions: 0,
  scheduledRun: undefined as RunQueueOptions['executeScheduled'],
}));
// Replace only the provider transport. All desktop conversation tests now run
// the real pi agent loop, tool handlers, IPC and session persistence.
vi.mock('@core/llm/piAiTransport.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/llm/piAiTransport.js')>();
  return { ...original, resolvePiModels: async (config: { model: string }) => {
    mock.piResolutions++;
    if (mock.piError) throw new Error(mock.piError);
    const { createModels, fauxProvider, fauxAssistantMessage } = await import('@earendil-works/pi-ai');
    const { fromPiMessages, toPiMessages } = await import('../../src/llm/piMessageMap.js');
    const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
    const respond = async (context: import('@earendil-works/pi-ai').Context): Promise<import('@earendil-works/pi-ai').AssistantMessage> => {
      faux.appendResponses([respond]); mock.piCalls++;
      if (!mock.reply) throw new Error('unexpected model request');
      const response = await mock.reply({ model: config.model, messages: [
        { role: 'system', content: context.systemPrompt ?? '' }, ...fromPiMessages(context.messages),
      ], tools: (context.tools ?? []).map(tool => ({ type: 'function', function: tool })) }) as any;
      const message = response.choices[0].message;
      const pi = toPiMessages([message], config.model).messages[0] as import('@earendil-works/pi-ai').AssistantMessage;
      return fauxAssistantMessage(pi.content, { stopReason: pi.stopReason });
    };
    faux.setResponses([respond]);
    return { models, model: { ...faux.getModel(), id: config.model }, custom: true };
  } };
});
vi.mock('@core/llm/client.js', () => ({ createClient: () => ({ chat: { completions: { create: async (body: any) => {
  mock.coreCalls++;
  if (!mock.reply) throw new Error('unexpected model request');
  return mock.reply(body);
} } } }) }));
vi.mock('@core/wiki/converters/index.js', () => ({ buildConverterPipeline: () => ({ registry: { extensions: () => ['.md'] }, cache: undefined }) }));
vi.mock('@core/wiki/queue/runner.js', () => ({ runQueue: async ({ signal, executeScheduled }: RunQueueOptions) => {
  mock.scheduledRun = executeScheduled;
  mock.workerCalls++;
  await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
  mock.workerClosed++;
} }));
vi.mock('@core/wiki/queue/watcher.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/wiki/queue/watcher.js')>();
  return { ...original, runWatcher: async ({ signal, onReady }: { signal: AbortSignal; onReady: () => void }) => {
    mock.watchCalls++;
    if (mock.watchMode === 'startup-error') { mock.watchMode = 'ready'; throw new Error('watch startup failed'); }
    if (mock.watchMode === 'close-error') throw new original.WatcherCloseError([new Error('close failed')]);
    if (mock.watchMode !== 'waiting') onReady();
    await new Promise<void>((resolve, reject) => {
      const done = () => { signal.removeEventListener('abort', done); resolve(); };
      mock.failWatch = error => { signal.removeEventListener('abort', done); reject(error); };
      if (signal.aborted) done(); else signal.addEventListener('abort', done, { once: true });
    });
  } };
});
vi.mock('../src/engine/scheduler.js', () => ({ Scheduler: class {
  start() { if (mock.scheduleThrows) throw new Error('scheduler start failed'); }
  stop() {}
} }));

let dir: string;
let configPath: string;
let cwd: string;
let port: EventEmitter & { postMessage: (message: BridgeMessage) => void };
let messages: BridgeMessage[];
let sequence: number;
const proc = process as unknown as { parentPort?: unknown };
let originalPort: unknown;
beforeEach(() => {
  vi.resetModules();
  cwd = process.cwd();
  originalPort = proc.parentPort;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-bootstrap-lifecycle-'));
  fs.mkdirSync(path.join(dir, 'notes'));
  configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki'), queueStatePath: path.join(dir, 'queue.json'),
    queueLogDir: path.join(dir, 'logs'), scheduleStatePath: path.join(dir, 'schedule.json'),
    securityEnabled: false, skillDirs: [path.join(dir, 'skills')], agentImpl: 'pith',
    providers: { a: { baseURL: 'https://example.test', model: 'a' }, b: { baseURL: 'https://example.test', model: 'b' } },
    activeProvider: 'a', queueAutoStart: true, watchAutoStart: true,
    watchDirs: [{ path: path.join(dir, 'notes'), collection: 'work', initialScan: false }],
  }));
  vi.stubEnv('PITH_WIKI_HOME', dir);
  vi.stubEnv('PITH_WIKI_CONFIG_PATH', configPath);
  vi.stubEnv('PITH_WIKI_AGENT_IMPL', 'pith');
  vi.stubEnv('PITH_WIKI_PROVIDER', '');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  messages = []; sequence = 0;
  port = Object.assign(new EventEmitter(), { postMessage: (message: BridgeMessage) => messages.push(message) });
  proc.parentPort = port;
  Object.assign(mock, { watchMode: 'ready', watchCalls: 0, workerCalls: 0, workerClosed: 0, scheduleThrows: false, reply: undefined, failWatch: undefined,
    piError: '', piCalls: 0, coreCalls: 0, piResolutions: 0, scheduledRun: undefined });
});
afterEach(async () => {
  if (port.listenerCount('message')) await send({ kind: 'app.shutdown' });
  proc.parentPort = originalPort;
  process.chdir(cwd);
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
  // Uncertain-cleanup cases intentionally retain ownership until process exit.
  // This in-process fixture owns these sibling artifacts; never touch a real profile.
  for (const suffix of ['.write-lock', '.write-lock.candidates'])
    fs.rmSync(`${fs.realpathSync(dir)}.desktop-host${suffix}`, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});
async function send(req: EngineRequest, timeout = 1000) {
  const id = ++sequence;
  port.emit('message', { data: { t: 'req', id, req } });
  await vi.waitFor(() => expect(messages.some(message => message.t === 'res' && message.id === id)).toBe(true), { timeout });
  return messages.find(message => message.t === 'res' && message.id === id)! as Extract<BridgeMessage, { t: 'res' }>;
}
async function start() {
  await import('../src/engine/bootstrap.js');
  await vi.waitFor(() => expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'engine.ready')).toBe(true));
}

it('publishes empty first-level watched collections when the directory changes without a queue job', async () => {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const root = path.join(dir, 'notes');
  raw.watchDirs = [{ path: root, collectionFromSubdir: true, subdirAlias: { folder: '资料' }, ignore: ['excluded/**'] }];
  for (const [name, scope] of [['paused', { enabled: false }], ['shallow', { recursive: false }]] as const) {
    const other = path.join(dir, name);
    fs.mkdirSync(path.join(other, 'outside-scope'), { recursive: true });
    raw.watchDirs.push({ path: other, collectionFromSubdir: true, ...scope });
  }
  fs.writeFileSync(configPath, JSON.stringify(raw));
  for (const folder of ['folder/deep', '.hidden', 'excluded', 'node_modules']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  await start();
  const list = async () => {
    const result = await send({ kind: 'library.collections' });
    if (!result.ok) throw new Error(result.error);
    return result.data as { id: string; count: number }[];
  };
  expect((await list()).map(row => row.id).sort()).toEqual(['output', '资料']);
  const changed = () => messages.filter(m => m.t === 'evt' && m.evt.kind === 'library.collectionsChanged').length;
  fs.mkdirSync(path.join(root, 'new'));
  await vi.waitFor(() => expect(changed()).toBe(1), { timeout: 3500 });
  expect(await list()).toContainEqual({ id: 'new', watch: true, output: false, count: 0, folderPaths: [path.join(root, 'new')] });
  fs.rmdirSync(path.join(root, 'new'));
  await vi.waitFor(() => expect(changed()).toBe(2), { timeout: 3500 });
  expect((await list()).map(row => row.id)).not.toContain('new');
}, 10000);

it('provider diagnostics reuse saved credentials without saving drafts and reject changed configuration', async () => {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  raw.providers.a.apiKey = 'saved-probe-fixture';
  fs.writeFileSync(configPath, JSON.stringify(raw));
  await start();
  const settings = await send({ kind: 'settings.get' });
  if (!settings.ok) throw new Error(settings.error);
  const expectedRevision = (settings.data as SettingsDTO).revision;
  const before = fs.readFileSync(configPath);
  let finish!: (response: Response) => void;
  const fetch = vi.fn((_url: unknown, init?: RequestInit) => {
    expect(init?.headers).toEqual({ Authorization: 'Bearer saved-probe-fixture' });
    return new Promise<Response>(resolve => { finish = resolve; });
  });
  vi.stubGlobal('fetch', fetch);
  const request = { kind: 'settings.probeProvider' as const, operationId: randomUUID(), expectedRevision, action: 'models' as const,
    draft: { providerName: 'a', baseURL: 'https://probe.invalid/v1', model: '', supportsJsonMode: false } };
  const pending = send(request);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(await send({ ...request, operationId: randomUUID() })).toMatchObject({ ok: false, error: 'Provider probe busy' });
  finish(Response.json({ data: [{ id: 'new-model' }] }));
  expect(await pending).toMatchObject({ ok: true, data: { kind: 'models', models: ['new-model'] } });
  expect(fs.readFileSync(configPath)).toEqual(before);
  const changed = send({ ...request, operationId: randomUUID() });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  fs.writeFileSync(configPath, before.toString() + '\n');
  finish(Response.json({ data: [{ id: 'late-model' }] }));
  expect(await changed).toMatchObject({ ok: false, error: 'Provider probe config_changed' });
  expect(await send({ ...request, operationId: randomUUID() })).toMatchObject({ ok: false, error: 'Provider probe config_changed' });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('provider diagnostics cancellation drains the response before admitting a retry', async () => {
  await start();
  const settings = await send({ kind: 'settings.get' });
  if (!settings.ok) throw new Error(settings.error);
  let started = false;
  vi.stubGlobal('fetch', (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    started = true;
    init!.signal!.addEventListener('abort', () => reject(new Error('cancelled transport')), { once: true });
  }));
  const operationId = randomUUID();
  const request = { kind: 'settings.probeProvider' as const, operationId, expectedRevision: (settings.data as SettingsDTO).revision,
    action: 'models' as const, draft: { baseURL: 'https://probe.invalid/v1', model: '', supportsJsonMode: false } };
  const before = fs.readFileSync(configPath);
  const pending = send(request);
  await vi.waitFor(() => expect(started).toBe(true));
  expect(await send({ kind: 'settings.cancelProviderProbe', operationId })).toMatchObject({ ok: true });
  expect(await pending).toMatchObject({ ok: false, error: 'Provider probe cancelled' });
  vi.stubGlobal('fetch', async () => Response.json({ data: [] }));
  expect(await send({ ...request, operationId: randomUUID() })).toMatchObject({ ok: true, data: { kind: 'models', models: [] } });
  expect(fs.readFileSync(configPath)).toEqual(before);
});

it('settings reject duplicate provider names and invalid Wiki choices before changing any configuration', async () => {
  await start();
  const response = await send({ kind: 'settings.get' }); if (!response.ok) throw new Error(response.error);
  const settings = response.data as SettingsDTO;
  const payload = { expectedRevision: settings.revision, providers: settings.providers, activeProvider: 'a',
    hydrationProvider: '', watchDirs: settings.watchDirs, readOnly: false };
  const before = fs.readFileSync(configPath), workers = mock.workerCalls;
  expect(await send({ kind: 'settings.save', payload: { ...payload, providers: [settings.providers[0], { ...settings.providers[0], model: 'duplicate' }] } }))
    .toMatchObject({ ok: false, error: 'provider names must be unique' });
  expect(await send({ kind: 'settings.save', payload: { ...payload, hydrationProvider: 'missing' } }))
    .toMatchObject({ ok: false, error: 'hydrationProvider must be an API provider' });
  expect(fs.readFileSync(configPath)).toEqual(before); expect(mock.workerCalls).toBe(workers);
});

it.each([false, true])('task completion alerts honor the saved preference (enabled=%s), ignore history and deduplicate updates', async enabled => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, queueAutoStart: false, notifications: { enabled, sound: true } }));
  const queue = new QueueStore(config.queueStatePath);
  queue.mutate(state => {
    state.jobs.old = { id: 'old', file: path.join(dir, 'old.md'), collection: 'test', status: 'completed', attempts: 1, force: false, enqueuedAt: '2020-01-01', completedAt: '2020-01-01' };
    state.jobs.pending = { id: 'pending', file: path.join(dir, 'pending.md'), collection: 'test', status: 'pending', attempts: 0, force: false, enqueuedAt: '2026-11-11' };
  });
  const interval = globalThis.setInterval;
  let poll!: () => void;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, ms: number) => {
    if (ms === 2000) poll = callback;
    return interval(callback, ms);
  }) as typeof setInterval);
  await start(); expect(poll).toBeTypeOf('function');
  const events = () => messages.filter(m => m.t === 'evt' && m.evt.kind === 'tasks.completed');
  poll(); expect(events()).toEqual([]);
  queue.mutate(state => { state.jobs.pending.status = 'completed'; state.jobs.pending.completedAt = '2026-11-11'; });
  poll(); poll();
  expect(events()).toEqual(enabled ? [{ t: 'evt', evt: { kind: 'tasks.completed', count: 1, sound: true } }] : []);
  const settings = await send({ kind: 'settings.get' });
  expect(settings).toMatchObject({ ok: true, data: { notifications: { enabled, sound: true } } });
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('preserves notification preferences for older settings callers and retains unknown preference fields on explicit save', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, notifications: { enabled: true, sound: true, legacy: 'retain' } }));
  await start();
  const get = async () => {
    const response = await send({ kind: 'settings.get' }); if (!response.ok) throw new Error(response.error);
    return response.data as SettingsDTO;
  };
  const first = await get();
  const payload = { expectedRevision: first.revision, providers: first.providers, activeProvider: first.activeProvider,
    hydrationProvider: first.hydrationProvider, watchDirs: first.watchDirs, readOnly: false };
  expect(await send({ kind: 'settings.save', payload }, 5000)).toMatchObject({ ok: true });
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).notifications).toEqual({ enabled: true, sound: true, legacy: 'retain' });
  const next = await get();
  expect(await send({ kind: 'settings.save', payload: { ...payload, expectedRevision: next.revision,
    notifications: { enabled: false, sound: false } } }, 5000)).toMatchObject({ ok: true });
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).notifications).toEqual({ enabled: false, sound: false, legacy: 'retain' });
  expect(await get()).toMatchObject({ notifications: { enabled: false, sound: false } });
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('saves local-only settings without requiring an API account, then accepts an explicit first provider', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, providers: {}, activeProvider: '', queueAutoStart: false, watchAutoStart: false }));
  await start();
  const get = async () => {
    const response = await send({ kind: 'settings.get' }); if (!response.ok) throw new Error(response.error);
    return response.data as SettingsDTO;
  };
  const settings = await get();
  const payload = { expectedRevision: settings.revision, providers: [], activeProvider: '', hydrationProvider: '', watchDirs: [], readOnly: true };
  expect(await send({ kind: 'settings.save', payload }, 5000)).toMatchObject({ ok: true });
  const local = await get(); expect(local).toMatchObject({ providers: [], activeProvider: '', readOnly: true });
  expect(await send({ kind: 'settings.save', payload: { ...payload, expectedRevision: local.revision, activeProvider: 'first',
    providers: [{ name: 'first', kind: 'openai', baseURL: 'https://example.test', model: 'first-model', supportsJsonMode: true }] } }, 5000))
    .toMatchObject({ ok: true });
  expect(await get()).toMatchObject({ activeProvider: 'first', providers: [expect.objectContaining({ name: 'first', model: 'first-model' })] });
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('schedule IPC projects the selected month without rewriting tasks or history', async () => {
  await start();
  const created = await send({ kind: 'schedule.create', payload: {
    title: 'Calendar preview', input: 'Never execute during preview', enabled: true, catchUp: false, requireApproval: false, review: false,
    schedule: { kind: 'cron', expr: '* * * * *', tz: 'UTC', timeZoneMode: 'iana' },
  } });
  expect(created.ok).toBe(true);
  const statePath = path.join(dir, 'schedule.json');
  const bytes = fs.readFileSync(statePath);
  const year = new Date().getFullYear() + 2;
  const response = await send({ kind: 'schedule.list', calendarMonth: `${year}-02` });
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error(response.error);
  const tasks = response.data as import('../src/shared/protocol.js').ScheduledTaskDTO[];
  expect(tasks[0].upcomingFires).toHaveLength(42);
  expect(new Date(tasks[0].upcomingFires.at(-1)!).getFullYear()).toBe(year);
  expect(tasks[0].runs).toEqual([]);
  expect(await send({ kind: 'schedule.list', calendarMonth: '2026-13' })).toMatchObject({ ok: false, error: expect.stringContaining('invalid calendar month') });
  expect(fs.readFileSync(statePath)).toEqual(bytes);
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('refuses a second desktop host even when automatic queue processing is disabled', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, queueAutoStart: false }));
  const { acquireQueueMutationLock } = await import('@core/wiki/queue/mutationLock.js');
  const owner = acquireQueueMutationLock(`${fs.realpathSync(dir)}.desktop-host`);
  try {
    await import('../src/engine/bootstrap.js');
    expect(await send({ kind: 'app.bootstrap' })).toMatchObject({ ok: false, error: expect.stringContaining('资料目录') });
    expect(mock.piResolutions).toBe(0); expect(mock.workerCalls).toBe(0);
    expect(fs.existsSync(path.join(dir, 'wiki'))).toBe(false);
    owner.assertOwned();
  } finally {
    owner.release();
    fs.rmdirSync(`${fs.realpathSync(dir)}.desktop-host.write-lock.candidates`);
  }
});

it.each([false, true])('opens and closes a read-only profile without writing files (existing Wiki=%s)', async existingWiki => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const rules = path.join(dir, 'security.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...config, readOnly: true, securityEnabled: true, securityRulesFiles: [rules] }));
  vi.stubEnv('PITH_WIKI_SECURITY', '1'); vi.stubEnv('PITH_WIKI_SECURITY_RULES', rules);
  if (existingWiki) {
    const { LibraryService } = await import('@core/wiki/library.js');
    const library = new LibraryService(config.wikiRoot, { persist: false });
    library.put({ id: 'old-note', title: 'Old note', summary: 'Saved summary', content: 'Retained body',
      collection: 'work', tags: [], links: [], source: { type: 'inline' }, updated: '2026-01-01T00:00:00Z' });
    fs.mkdirSync(path.join(config.wikiRoot, 'output'));
    fs.writeFileSync(path.join(config.wikiRoot, 'output', 'Report With Spaces.md'), '# Original output\r\n');
  }
  const { SessionStore } = await import('../src/engine/sessionStore.js');
  const sessions = new SessionStore(path.join(dir, 'sessions'));
  sessions.create({ id: 'old-session', title: 'Old session', createdAt: '2026-01-01', model: 'old' });
  sessions.appendMessages('old-session', [{ role: 'user', content: 'Original question' }, { role: 'assistant', content: 'Original answer' }]);
  const { inspectBackup } = await import('@core/maintenance/backup.js');
  const before = await inspectBackup([dir]);
  await start();
  for (const req of [{ kind: 'library.collections' }, { kind: 'library.search', query: 'Retained' },
    { kind: 'library.graph' }, { kind: 'queue.digest' }, { kind: 'schedule.list' }, { kind: 'session.list' },
    { kind: 'session.resume', sessionId: 'old-session' }] satisfies EngineRequest[]) {
    expect(await send(req)).toMatchObject({ ok: true });
  }
  if (existingWiki) {
    expect(await send({ kind: 'library.entry', id: 'old-note', collection: 'work', wikiPath: 'work/old-note.md' }))
      .toMatchObject({ ok: true, data: { content: 'Retained body' } });
    expect(await send({ kind: 'library.entries', collection: 'output' })).toMatchObject({ ok: true });
  }
  expect(await send({ kind: 'app.shutdown' })).toMatchObject({ ok: true });
  expect(await inspectBackup([dir])).toEqual(before);
  expect(mock.watchCalls).toBe(0); expect(mock.workerCalls).toBe(0);
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('rejects conversation-to-Wiki writes in read-only mode before requesting a model', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, readOnly: true,
    providers: { ...config.providers, a: { ...config.providers.a, apiKey: 'fixture-key' } } }));
  const { SessionStore } = await import('../src/engine/sessionStore.js');
  const sessions = new SessionStore(path.join(dir, 'sessions'));
  sessions.create({ id: 'old-session', title: 'Old session', createdAt: '2026-01-01', model: 'old' });
  sessions.appendMessages('old-session', [{ role: 'user', content: 'Keep this history' }]);
  await start();
  const resumed = await send({ kind: 'session.resume', sessionId: 'old-session' });
  if (!resumed.ok) throw new Error(resumed.error);
  const selection = (resumed.data as import('../src/shared/protocol.js').SessionResumeDTO).meta.runtimeSelection!;
  expect(await send({ kind: 'session.selectRuntime', sessionId: 'old-session',
    runtimeId: selection.available!.id, expectedRevision: selection.revision })).toMatchObject({ ok: true });
  const original = fs.readFileSync(path.join(dir, 'sessions/old-session.jsonl'));
  expect(await send({ kind: 'session.digest', sessionId: 'old-session' }))
    .toMatchObject({ ok: false, error: expect.stringContaining('read_only') });
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
  expect(fs.readFileSync(path.join(dir, 'sessions/old-session.jsonl'))).toEqual(original);
});

it('does not create an absent read-only profile when its configuration is stored elsewhere', async () => {
  const profile = path.join(dir, 'absent-profile');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, readOnly: true }));
  vi.stubEnv('PITH_WIKI_HOME', profile);
  await start();
  expect(await send({ kind: 'library.collections' })).toMatchObject({ ok: true });
  expect(await send({ kind: 'session.list' })).toMatchObject({ ok: true, data: [] });
  expect(await send({ kind: 'app.shutdown' })).toMatchObject({ ok: true });
  expect(fs.existsSync(profile)).toBe(false);
  expect(fs.existsSync(config.wikiRoot)).toBe(false);
});

it('rejects an unusable profile before starting services instead of inheriting the launch directory', async () => {
  const profile = path.join(dir, 'profile-file');
  fs.writeFileSync(profile, 'not a directory');
  vi.stubEnv('PITH_WIKI_HOME', profile);
  const original = fs.readFileSync(configPath);
  await import('../src/engine/bootstrap.js');
  expect(await send({ kind: 'app.bootstrap' })).toMatchObject({ ok: false, error: expect.stringContaining('资料目录') });
  expect(process.cwd()).toBe(cwd);
  expect(mock.piResolutions).toBe(0);
  expect(mock.workerCalls).toBe(0); expect(mock.watchCalls).toBe(0);
  expect(fs.existsSync(path.join(dir, 'wiki'))).toBe(false);
  expect(fs.readFileSync(configPath)).toEqual(original);
  expect(fs.readFileSync(profile, 'utf8')).toBe('not a directory');
});

it.each([undefined, 'relative-workspace'])('refuses an absent read-only profile without an absolute workspace (%s)', async workspace => {
  const profile = path.join(dir, 'absent-profile');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.workspaceRoot = workspace;
  fs.writeFileSync(configPath, JSON.stringify({ ...config, readOnly: true }));
  vi.stubEnv('PITH_WIKI_HOME', profile);
  vi.stubEnv('PITH_WIKI_WORKSPACE', undefined);
  await import('../src/engine/bootstrap.js');
  expect(await send({ kind: 'app.bootstrap' })).toMatchObject({ ok: false, error: expect.stringContaining('资料目录') });
  expect(mock.piResolutions).toBe(0); expect(mock.workerCalls).toBe(0);
  expect(fs.existsSync(profile)).toBe(false);
});

it('keeps relative profile and config selections anchored to the launch directory when configuration is reloaded', async () => {
  process.chdir(dir);
  const profile = path.join(dir, 'relative-profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
    wikiRoot: 'wiki', readOnly: true, queueAutoStart: false, watchAutoStart: false,
    securityEnabled: false, providers: {},
  }));
  vi.stubEnv('PITH_WIKI_HOME', 'relative-profile');
  vi.stubEnv('PITH_WIKI_CONFIG_PATH', 'relative-profile/config.json');
  await start();
  expect(await send({ kind: 'library.collections' })).toMatchObject({ ok: true });
  const { pithWikiHome } = await import('@core/paths.js');
  const { configFilePath } = await import('@core/configFile.js');
  expect(pithWikiHome()).toBe(fs.realpathSync(profile));
  expect(configFilePath()).toBe(path.join(fs.realpathSync(profile), 'config.json'));
  const { loadConfigFromEnv } = await import('@core/config.js');
  expect(loadConfigFromEnv()).toMatchObject({ workspaceRoot: fs.realpathSync(profile), wikiRoot: path.join(fs.realpathSync(profile), 'wiki'), readOnly: true });
  expect(fs.existsSync(path.join(profile, 'relative-profile'))).toBe(false);
});

it.each(['pith', 'pi-core'])('routes desktop API chat through pi despite legacy agentImpl=%s without rewriting configuration', async value => {
  vi.stubEnv('PITH_WIKI_AGENT_IMPL', value);
  const original = fs.readFileSync(configPath);
  mock.reply = () => ({ choices: [{ message: { role: 'assistant', content: '统一运行时' } }] });
  await start();
  const created = await send({ kind: 'session.create' }); if (!created.ok) throw new Error(created.error);
  const sessionId = (created.data as { id: string }).id;
  await send({ kind: 'session.send', sessionId, text: 'hello' });
  await vi.waitFor(() => expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'session.turnDone'
    && message.evt.sessionId === sessionId)).toBe(true));
  expect(mock.piCalls).toBe(1); expect(mock.coreCalls).toBe(0);
  expect(await send({ kind: 'session.resume', sessionId })).toMatchObject({ ok: true,
    data: { display: expect.arrayContaining([expect.objectContaining({ role: 'assistant', text: '统一运行时' })]) } });
  expect(fs.readFileSync(configPath)).toEqual(original);
});

it('keeps reading and settings available when pi initialization fails, without falling back to the old loop', async () => {
  vi.stubEnv('PITH_WIKI_PROVIDER', undefined);
  vi.stubEnv('PITH_WIKI_MODEL', undefined);
  mock.piError = 'unknown configured model';
  await start();
  expect(await send({ kind: 'library.collections' })).toMatchObject({ ok: true });
  expect(await send({ kind: 'settings.get' })).toMatchObject({ ok: true });
  expect(await send({ kind: 'session.create' })).toMatchObject({ ok: false, error: expect.stringContaining('初始化失败') });
  expect(mock.coreCalls).toBe(0); expect(mock.piCalls).toBe(0);
  mock.piError = '';
  expect(await send({ kind: 'settings.setActiveProvider', name: 'b' }, 5000)).toMatchObject({ ok: true });
  expect(await send({ kind: 'session.create' })).toMatchObject({ ok: true, data: { model: 'b' } });
});

it('enforces security blocks through the default desktop pi wiring and lets the next safe question proceed', async () => {
  const rules = path.join(dir, 'security.json');
  fs.writeFileSync(rules, JSON.stringify({ presets: { phone: 'off', idCard: 'off', bankCard: 'off', email: 'off', apiKey: 'off' },
    rules: [{ pattern: 'fixture-blocked-value', action: 'block', label: 'PRIVATE' }] }));
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, securityEnabled: true, securityRulesFiles: [rules] }));
  vi.stubEnv('PITH_WIKI_SECURITY', '1'); vi.stubEnv('PITH_WIKI_SECURITY_RULES', rules);
  mock.reply = () => ({ choices: [{ message: { role: 'assistant', content: '正常回答' } }] });
  await start();
  const created = await send({ kind: 'session.create' }); if (!created.ok) throw new Error(created.error);
  const sessionId = (created.data as { id: string }).id;
  await send({ kind: 'session.send', sessionId, text: 'fixture-blocked-value' });
  await vi.waitFor(() => expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ t: 'evt',
    evt: expect.objectContaining({ kind: 'session.turnDone', sessionId, error: expect.stringContaining('security rule') }) })])));
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
  await send({ kind: 'session.send', sessionId, text: 'safe question' });
  await vi.waitFor(() => expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ t: 'evt',
    evt: expect.objectContaining({ kind: 'session.assistantText', sessionId, text: '正常回答', final: true }) })])));
  expect(mock.piCalls).toBe(1); expect(mock.coreCalls).toBe(0);
});

it('requires explicit API continuation for retired CLI history, retaining old bytes and the actual model on later turns', async () => {
  vi.stubEnv('PITH_WIKI_PROVIDER', undefined); vi.stubEnv('PITH_WIKI_MODEL', undefined);
  const sentinel = path.join(dir, 'cli-was-started');
  const binary = path.join(dir, 'retired-cli');
  fs.writeFileSync(binary, `#!/bin/sh\ntouch '${sentinel}'\nexit 1\n`, { mode: 0o755 });
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const oldProvider = { kind: 'codex', model: 'old-cli-model', binary };
  fs.writeFileSync(configPath, JSON.stringify({ ...config, activeProvider: 'legacy', providers: { ...config.providers, legacy: oldProvider } }));
  const { SessionStore } = await import('../src/engine/sessionStore.js');
  const sessions = new SessionStore(path.join(dir, 'sessions'));
  sessions.create({ id: 'legacy-cli', title: 'Old CLI', createdAt: '2026-01-01', model: 'old-cli-model', provider: 'legacy' });
  sessions.appendMessages('legacy-cli', [{ role: 'user', content: 'old question' }, { role: 'assistant', content: 'old answer' }]);
  const file = path.join(dir, 'sessions/legacy-cli.jsonl'), original = fs.readFileSync(file);
  const resume = async () => {
    const result = await send({ kind: 'session.resume', sessionId: 'legacy-cli' });
    if (!result.ok) throw new Error(result.error);
    return result.data as import('../src/shared/protocol.js').SessionResumeDTO;
  };
  mock.reply = body => ({ choices: [{ message: { role: 'assistant', content: `reply via ${body.model}` } }] });
  await start();
  expect((await resume()).meta.runtimeSelection?.available).toBeUndefined();
  expect(await send({ kind: 'session.create' })).toMatchObject({ ok: false });
  expect(await send({ kind: 'session.send', sessionId: 'legacy-cli', text: 'blocked' })).toMatchObject({ ok: false });
  expect(fs.readFileSync(file)).toEqual(original); expect(fs.existsSync(sentinel)).toBe(false);
  expect(await send({ kind: 'settings.setActiveProvider', name: 'a' }, 5000)).toMatchObject({ ok: true });
  const selection = (await resume()).meta.runtimeSelection!;
  expect(selection.available).toMatchObject({ kind: 'api', provider: 'a', model: 'a' });
  expect(await send({ kind: 'session.selectRuntime', sessionId: 'legacy-cli', runtimeId: selection.available!.id, expectedRevision: 'stale' }))
    .toMatchObject({ ok: false });
  expect(fs.readFileSync(file)).toEqual(original);
  expect(await send({ kind: 'session.selectRuntime', sessionId: 'legacy-cli', runtimeId: selection.available!.id, expectedRevision: selection.revision }))
    .toMatchObject({ ok: true });
  expect(mock.piCalls).toBe(0);
  await send({ kind: 'session.send', sessionId: 'legacy-cli', text: 'continue' });
  await vi.waitFor(() => expect(sessions.load('legacy-cli')?.messages).toHaveLength(4));
  expect(sessions.load('legacy-cli')?.meta).toMatchObject({ provider: 'legacy', model: 'old-cli-model' });
  expect(sessions.load('legacy-cli')?.messages.at(-1)).toMatchObject({ content: 'reply via a', runtime: selection.available });
  expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ t: 'evt', evt: expect.objectContaining({
    kind: 'session.assistantText', sessionId: 'legacy-cli', text: 'reply via a', final: true, runtime: selection.available,
  }) })]));
  expect((await resume()).display.filter(item => item.role === 'assistant')).toEqual([
    { role: 'assistant', text: 'old answer' }, { role: 'assistant', text: 'reply via a', runtime: selection.available },
  ]);
  const after = fs.readFileSync(file), oldBody = original.subarray(original.indexOf(10) + 1);
  expect(after.subarray(after.indexOf(10) + 1, after.indexOf(10) + 1 + oldBody.length)).toEqual(oldBody);
  expect(await send({ kind: 'settings.setActiveProvider', name: 'a' }, 5000)).toMatchObject({ ok: true });
  expect((await resume()).meta.runtimeSelection).toBeUndefined();
  expect(await send({ kind: 'settings.setActiveProvider', name: 'b' }, 5000)).toMatchObject({ ok: true });
  expect((await resume()).meta.runtimeSelection?.available).toMatchObject({ provider: 'b', model: 'b' });
  expect(await send({ kind: 'session.send', sessionId: 'legacy-cli', text: 'not yet selected' })).toMatchObject({ ok: false });
  expect(await send({ kind: 'settings.setActiveProvider', name: 'legacy' })).toMatchObject({ ok: false });
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).providers.legacy).toEqual(oldProvider);
  const settingsResult = await send({ kind: 'settings.get' });
  if (!settingsResult.ok) throw new Error(settingsResult.error);
  const settings = settingsResult.data as SettingsDTO;
  expect(settings.availableClis).toEqual([]);
  expect(await send({ kind: 'settings.save', payload: { expectedRevision: settings.revision,
    activeProvider: settings.activeProvider, hydrationProvider: settings.hydrationProvider,
    providers: settings.providers.filter(provider => provider.kind === 'openai'), watchDirs: settings.watchDirs, readOnly: settings.readOnly } }, 5000))
    .toMatchObject({ ok: true });
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).providers.legacy).toEqual(oldProvider);
  expect(fs.existsSync(sentinel)).toBe(false); expect(mock.piCalls).toBe(1); expect(mock.coreCalls).toBe(0);
});

it('continues old reviewed sessions once, preserves review files, and rejects retired review mutations', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, reviewProvider: 'old-missing-provider', reviewMaxRounds: 4 }));
  const reviewFile = path.join(dir, 'REVIEW.md'); fs.writeFileSync(reviewFile, '# Old rubric\r\n');
  const traceDir = path.join(dir, 'wiki/output/transcripts'); fs.mkdirSync(traceDir, { recursive: true });
  const traceFile = path.join(traceDir, 'review-legacy-reviewed.md'); fs.writeFileSync(traceFile, 'old review trace\r\n');
  const { SessionStore } = await import('../src/engine/sessionStore.js');
  const sessions = new SessionStore(path.join(dir, 'sessions'));
  sessions.create({ id: 'legacy-reviewed', title: 'Old reviewed conversation', createdAt: '2026-01-01', model: 'old', reviewMode: true });
  sessions.appendMessages('legacy-reviewed', [{ role: 'user', content: 'old question' }, { role: 'assistant', content: 'reviewed result' }]);
  const sessionFile = path.join(dir, 'sessions/legacy-reviewed.jsonl'), original = fs.readFileSync(sessionFile);
  const snapshots = [configPath, reviewFile, traceFile].map(file => [file, fs.readFileSync(file)] as const);
  mock.reply = () => ({ choices: [{ message: { role: 'assistant', content: 'one ordinary reply' } }] });
  await start();
  expect(await send({ kind: 'session.resume', sessionId: 'legacy-reviewed' })).toMatchObject({ ok: true,
    data: { meta: { reviewMode: true }, display: expect.arrayContaining([{ role: 'assistant', text: 'reviewed result' }]) } });
  expect(fs.readFileSync(sessionFile)).toEqual(original);
  const review = await send({ kind: 'settings.getReview' }); if (!review.ok) throw new Error(review.error);
  const beforeCount = sessions.list().length;
  for (const req of [
    { kind: 'session.create', reviewMode: true },
    { kind: 'session.setReviewMode', sessionId: 'legacy-reviewed', reviewMode: false },
    { kind: 'settings.setReviewProvider', name: 'a' },
    { kind: 'settings.saveReview', content: '', expectedRevision: (review.data as { revision: string }).revision },
  ] satisfies EngineRequest[]) expect(await send(req)).toMatchObject({ ok: false, error: expect.stringContaining('自动审稿已移除') });
  expect(sessions.list()).toHaveLength(beforeCount);
  const continuation = await send({ kind: 'session.resume', sessionId: 'legacy-reviewed' });
  if (!continuation.ok) throw new Error(continuation.error);
  const selection = (continuation.data as import('../src/shared/protocol.js').SessionResumeDTO).meta.runtimeSelection!;
  expect(await send({ kind: 'session.selectRuntime', sessionId: 'legacy-reviewed', runtimeId: selection.available!.id,
    expectedRevision: selection.revision })).toMatchObject({ ok: true });
  await send({ kind: 'session.send', sessionId: 'legacy-reviewed', text: 'continue' });
  await vi.waitFor(() => expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ t: 'evt',
    evt: expect.objectContaining({ kind: 'session.assistantText', sessionId: 'legacy-reviewed', text: 'one ordinary reply', final: true }) })])));
  expect(mock.piCalls).toBe(1); expect(mock.coreCalls).toBe(0);
  for (const [file, bytes] of snapshots) expect(fs.readFileSync(file)).toEqual(bytes);
  const after = fs.readFileSync(sessionFile);
  expect(after.subarray(after.indexOf(10) + 1, after.indexOf(10) + 1 + original.length - original.indexOf(10) - 1))
    .toEqual(original.subarray(original.indexOf(10) + 1));
  expect(sessions.load('legacy-reviewed')?.meta.reviewMode).toBe(true);
});

it('returns only metadata for large output exports and rechecks the exact identity for main', async () => {
  const file = path.join(dir, 'wiki/output/large.bin'); fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = Buffer.alloc(9 * 1024 * 1024 + 3, 0xab); fs.writeFileSync(file, bytes);
  await start();
  const preview = await send({ kind: 'library.outputExport', wikiPath: 'output/large.bin' });
  if (!preview.ok) throw new Error(preview.error);
  expect(preview.data).toMatchObject({ wikiPath: 'output/large.bin', bytes: bytes.length, revision: expect.any(String) });
  expect(JSON.stringify(preview.data).length).toBeLessThan(1024);
  expect(preview.data).not.toHaveProperty('file'); expect(preview.data).not.toHaveProperty('base64');
  const revision = (preview.data as { revision: string }).revision;
  expect(await send({ kind: 'library.outputExportSource', wikiPath: 'output/large.bin', revision })).toMatchObject({ ok: true,
    data: { file: fs.realpathSync(file), revision, bytes: bytes.length } });
  expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  fs.appendFileSync(file, 'new');
  expect(await send({ kind: 'library.outputExportSource', wikiPath: 'output/large.bin', revision })).toMatchObject({ ok: false });
  expect(await send({ kind: 'library.outputExportSource', wikiPath: '../config.json', revision })).toMatchObject({ ok: false });
  expect(mock.piCalls + mock.coreCalls).toBe(0);
});

it('discovers mixed historical outputs through IPC, previews inert text and exports exact bytes without duplicates', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, digestCollection: 'results', outputDir: path.join(dir, 'wiki/results/transcripts') }));
  const originals = new Map<string, Buffer>([
    ['results/report.md', Buffer.from('# Existing Wiki\r\n')],
    ['results/nested/report.html', Buffer.from('\uFEFF<script>not executed</script>\r\n')],
    ['results/nested/table.csv', Buffer.from('a,b\r\n1,2\r\n')],
    ['results/archive.bin', Buffer.from([0xff, 0, 1, 0x80])],
    ['results/transcripts/chat.txt', Buffer.from('private raw transcript')],
    ['work/other.txt', Buffer.from('not an output')],
  ]);
  for (const [name, raw] of originals) {
    const file = path.join(dir, 'wiki', name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, raw);
  }
  const { SessionStore } = await import('../src/engine/sessionStore.js');
  const store = new SessionStore(path.join(dir, 'sessions'));
  store.create({ id: 'old-output', title: 'Old HTML output', createdAt: '2026-01-01', model: 'old' });
  store.appendMessages('old-output', [
    { role: 'assistant', content: '', tool_calls: [{ id: 'write', type: 'function', function: { name: 'write_file', arguments: '{"path":"wrong.html"}' } }] },
    { role: 'tool', tool_call_id: 'write', content: JSON.stringify({ ok: true, path: path.join(dir, 'wiki/results/nested/report.html') }) },
  ]);
  const sessionFile = path.join(dir, 'sessions/old-output.jsonl'), sessionBytes = fs.readFileSync(sessionFile);
  await start();
  expect(await send({ kind: 'library.collections' })).toMatchObject({ ok: true, data: expect.arrayContaining([{ id: 'results', count: 4, output: true, watch: false, folderPaths: expect.any(Array) }]) });
  const listed = await send({ kind: 'library.entries', collection: 'results' }); if (!listed.ok) throw new Error(listed.error);
  const rows = listed.data as import('../src/shared/protocol.js').EntrySummary[];
  expect(rows).toHaveLength(4); expect(new Set(rows.map(row => row.wikiPath)).size).toBe(4);
  expect(rows.find(row => row.wikiPath === 'results/report.md')?.outputFile).toBeUndefined();
  const html = rows.find(row => row.wikiPath === 'results/nested/report.html')!;
  expect(html).toMatchObject({ outputFile: { extension: 'HTML' }, subpath: 'nested' });
  expect(await send({ kind: 'library.entry', id: html.id, collection: html.collection, wikiPath: html.wikiPath })).toMatchObject({ ok: true,
    data: { content: '\uFEFF<script>not executed</script>\r\n', outputFile: { extension: 'HTML' }, outputPreview: { truncated: false } } });
  expect(await send({ kind: 'library.entry', id: 'file:results/archive.bin', wikiPath: 'results/archive.bin' })).toMatchObject({ ok: true,
    data: { content: '', outputPreview: { reason: expect.stringContaining('不支持文本预览') } } });
  for (const name of ['results/nested/report.html', 'results/nested/table.csv', 'results/archive.bin']) {
    const result = await send({ kind: 'library.outputExport', wikiPath: name }); if (!result.ok) throw new Error(result.error);
    expect(Buffer.from((result.data as { base64: string }).base64, 'base64')).toEqual(originals.get(name));
  }
  for (const name of ['results/transcripts/chat.txt', 'work/other.txt', '../config.json'])
    expect(await send({ kind: 'library.outputExport', wikiPath: name })).toMatchObject({ ok: false });
  expect(await send({ kind: 'library.outputOrigins', wikiPath: html.wikiPath! })).toMatchObject({ ok: true,
    data: { sessions: [{ id: 'old-output', relation: 'write' }], incomplete: false } });
  expect(await send({ kind: 'library.resolveOutput', path: path.join(dir, 'wiki', html.wikiPath!) })).toMatchObject({ ok: true, data: html });
  expect(await send({ kind: 'library.resolveOutput', path: fs.realpathSync(path.join(dir, 'wiki/results/report.md')) })).toMatchObject({ ok: true,
    data: { id: rows.find(row => row.wikiPath === 'results/report.md')!.id } });
  expect(await send({ kind: 'library.resolveOutput', path: path.join(dir, 'wiki/work/other.txt') })).toMatchObject({ ok: false });
  expect(await send({ kind: 'library.search', query: 'not executed', collection: 'results', sourceType: 'file' })).toMatchObject({ ok: true,
    data: { total: 1, hits: [{ entry: html, matchedIn: 'output', snippet: expect.stringContaining('not executed') }] } });
  expect(await send({ kind: 'library.search', query: 'not executed', collection: 'work' })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(await send({ kind: 'library.search', query: 'not executed', includeOriginals: false })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(await send({ kind: 'library.search', query: 'archive.bin' })).toMatchObject({ ok: true, data: { total: 1, hits: [{ matchedIn: 'output' }] } });
  expect(await send({ kind: 'library.search', query: 'not executed', tag: 'not-present' })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(await send({ kind: 'library.entries', collection: 'results' })).toEqual(expect.objectContaining({ ok: true, data: rows }));
  for (const [name, raw] of originals) expect(fs.readFileSync(path.join(dir, 'wiki', name))).toEqual(raw);
  expect(fs.readFileSync(sessionFile)).toEqual(sessionBytes);
});

it('previews a saved output raster through IPC and preserves the source and exported bytes', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, digestCollection: 'results' }));
  const image = fs.readFileSync(fileURLToPath(new URL('../resources/icon.png', import.meta.url)));
  const file = path.join(dir, 'wiki/results/chart.png');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, image);
  await start();
  const response = await send({ kind: 'library.entry', id: 'file:results/chart.png', wikiPath: 'results/chart.png' });
  expect(response).toMatchObject({ ok: true, data: { content: '', outputFile: { bytes: image.length, extension: 'PNG' },
    outputPreview: { truncated: false, imageDataUrl: `data:image/png;base64,${image.toString('base64')}` } } });
  const exported = await send({ kind: 'library.outputExport', wikiPath: 'results/chart.png' });
  expect(exported).toMatchObject({ ok: true, data: { base64: image.toString('base64') } });
  expect(fs.readFileSync(file)).toEqual(image);
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('previews saved PDF bytes without conversion or rewriting the original output', async () => {
  const pdf = textPdf(['Original first page', '', 'Original third page']);
  const file = path.join(dir, 'wiki/output/report.pdf');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, pdf);
  await start();
  expect(await send({ kind: 'library.entry', id: 'file:output/report.pdf', wikiPath: 'output/report.pdf' })).toMatchObject({
    ok: true, data: { content: '', outputFile: { bytes: pdf.length, extension: 'PDF' },
      outputPreview: { truncated: false, pdfBase64: pdf.toString('base64') } },
  });
  expect(await send({ kind: 'library.outputExport', wikiPath: 'output/report.pdf' })).toMatchObject({
    ok: true, data: { base64: pdf.toString('base64') },
  });
  expect(fs.readFileSync(file)).toEqual(pdf);
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('links real collision-safe chat output to its persisted session while preserving old output bytes', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, digestCollection: 'results', outputDir: path.join(dir, 'wiki/results/transcripts') }));
  const old = path.join(dir, 'wiki/results/report.md'); fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, '# Historical report\r\n\r\nPreserve exactly.\r\n'); const bytes = fs.readFileSync(old);
  await start();
  const created = await send({ kind: 'session.create' }); if (!created.ok) throw new Error(created.error);
  const sessionId = (created.data as { id: string }).id;
  let calls = 0;
  mock.reply = () => {
    if (calls++ === 0) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'write', type: 'function', function: {
      name: 'write_file', arguments: JSON.stringify({ path: 'report.md', content: '# New report\n\nA different result.' }),
    } }] } }] };
    const records = fs.readFileSync(path.join(dir, 'sessions', `${sessionId}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(records.filter(r => r.type === 'msg')).toEqual([]); // final turn has not been appended
    expect(records.filter(r => r.type === 'output_write').map(r => r.phase))
      .toEqual(['prepared', 'abandoned', 'prepared', 'published']);
    expect(records.find(r => r.type === 'output_write' && r.phase === 'prepared' && r.path.endsWith('report-2.md')))
      .toMatchObject({ bytes: Buffer.byteLength('# New report\n\nA different result.') });
    return { choices: [{ message: { role: 'assistant', content: '完成。' } }] };
  };
  expect(await send({ kind: 'session.send', sessionId, text: '生成报告' })).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(messages.some(m => m.t === 'evt' && m.evt.kind === 'session.turnDone' && m.evt.sessionId === sessionId)).toBe(true));
  const actual = fs.realpathSync(path.join(dir, 'wiki/results/report-2.md'));
  expect(messages).toContainEqual(expect.objectContaining({ t: 'evt', evt: {
    kind: 'session.artifact', sessionId, path: actual, name: 'report-2.md',
  } }));
  const archive = path.join(dir, 'sessions', `${sessionId}.jsonl`), sessionBytes = fs.readFileSync(archive);
  const origin = { ok: true, data: { sessions: [{ id: sessionId, relation: 'write' }], incomplete: false, unavailable: 0 } };
  expect(await send({ kind: 'library.outputOrigins', wikiPath: 'results/report-2.md' })).toMatchObject(origin);
  expect(await send({ kind: 'library.outputOrigins', wikiPath: 'results/report.md' })).toMatchObject({ ok: true, data: { sessions: [] } });
  for (const wikiPath of ['../config.json', 'results/transcripts/chat.md', 'work/report.md']) {
    expect(await send({ kind: 'library.outputOrigins', wikiPath })).toMatchObject({ ok: false });
  }
  // Reopening with a fresh store reuses the existing JSONL receipt, without backfill.
  const { SessionStore } = await import('../src/engine/sessionStore.js');
  expect(new SessionStore(path.dirname(archive)).findOutputSessions(actual)).toMatchObject(origin.data);
  expect(fs.readFileSync(old)).toEqual(bytes); expect(fs.readFileSync(archive)).toEqual(sessionBytes);
  expect(calls).toBe(2);
});

it('restores output source citations from successful reads without including browsed or failed candidates', async () => {
  const { LibraryService } = await import('../../src/wiki/library.js');
  const { SessionStore } = await import('../src/engine/sessionStore.js');
  const library = new LibraryService(path.join(dir, 'wiki'), { persist: false });
  const original = path.join(dir, 'notes/source.md');
  fs.writeFileSync(original, 'A preserved source passage.');
  for (const id of ['source', 'candidate']) library.put({ id, collection: 'work', title: `${id} title`,
    content: `${id} Wiki body`, summary: '', tags: [], links: [], source: { type: 'file', value: original },
    updated: '2026-11-29T00:00:00Z' });
  library.put({ id: 'daily', collection: 'output', subpath: '日报', title: '2026-11-29 日报',
    content: 'Report based on a preserved source.', summary: '', tags: [], links: [], source: { type: 'inline' },
    scheduledTaskId: 'daily-task', sourceSessionId: 'daily-session', updated: '2026-11-30T00:00:00Z' });
  const source = { id: 'source', title: 'source title', collection: 'work', wiki_path: 'work/source.md' };
  const candidate = { id: 'candidate', title: 'candidate title', collection: 'work', wiki_path: 'work/candidate.md' };
  const quote = 'A preserved source passage.';
  const anchor = { version: 1, revision: 'a'.repeat(64), start: 0, end: quote.length, quote };
  const sessions = new SessionStore(path.join(dir, 'sessions'));
  sessions.create({ id: 'daily-session', title: '日报', createdAt: '2026-11-30', model: 'old' });
  const results = [
    ['wiki_list', { ok: true, items: [source, candidate] }],
    ['wiki_grep', { ok: true, items: [candidate] }],
    ['wiki_get', { ok: true, entry: source }],
    ['wiki_read_source', { ok: true, ...source, source_anchor: anchor }],
    ['wiki_get', { ok: false, entry: candidate }],
    ['unrelated_tool', { ok: true, entry: candidate }],
  ] as const;
  sessions.appendMessages('daily-session', [
    { role: 'user', content: '整理日报并保留原文引用' },
    ...results.flatMap(([name, value], index) => [
      { role: 'assistant', content: '', tool_calls: [{ id: `read-${index}`, type: 'function', function: { name, arguments: '{}' } }] },
      { role: 'tool', tool_call_id: `read-${index}`, content: JSON.stringify(value) },
    ]),
    ...['/book/bookmarklist', '/user/notebooks'].flatMap((api_name, index) => [
      { role: 'assistant', content: '', tool_calls: [{ id: `book-${index}`, type: 'function', function: {
        name: 'weread_gateway', arguments: JSON.stringify({ api_name, params: { bookId: 'book-1' } }),
      } }] },
      { role: 'tool', tool_call_id: `book-${index}`, content: JSON.stringify({ ok: true,
        body: JSON.stringify({ book: { bookId: 'book-1', title: index === 0 ? '已读书籍' : '书架候选' }, updated: [] }),
      }) },
    ]),
    { role: 'assistant', content: 'Report based on a preserved source.' },
  ]);
  const files = ['wiki/output/日报/daily.md', 'wiki/work/source.md', 'wiki/work/candidate.md', 'sessions/daily-session.jsonl', 'notes/source.md']
    .map(file => [path.join(dir, file), fs.readFileSync(path.join(dir, file))] as const);
  await start();
  const response = await send({ kind: 'library.outputOrigins', wikiPath: 'output/日报/daily.md' });
  for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
  expect(mock.piCalls + mock.coreCalls).toBe(0);
  expect(response).toMatchObject({ ok: true, data: { sessions: [{ id: 'daily-session', relation: 'summary' }],
    references: [{ id: 'source', title: 'source title', collection: 'work', wikiPath: 'work/source.md', sourceAnchor: anchor }],
    referencesScope: 'session',
    externalReferences: [{ title: '已读书籍', provider: 'weread', sessionId: 'daily-session' }] } });
  if (!response.ok) throw new Error(response.error);
  expect((response.data as { references: unknown[] }).references).toHaveLength(1);
  expect((response.data as { externalReferences: unknown[] }).externalReferences)
    .toEqual([{ title: '已读书籍', provider: 'weread', sessionId: 'daily-session' }]);
});

it('persists explicit digest origin in new output and reloads it without backfill', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.providers.a.apiKey = 'isolated-fixture-key';
  config.hydrationProvider = 'a';
  fs.writeFileSync(configPath, JSON.stringify(config));
  await start();
  const created = await send({ kind: 'session.create' }); if (!created.ok) throw new Error(created.error);
  const sessionId = (created.data as { id: string }).id;
  mock.reply = () => ({ choices: [{ message: { role: 'assistant', content: '可以归档的讨论。' } }] });
  await send({ kind: 'session.send', sessionId, text: '讨论资料整理' });
  await vi.waitFor(() => expect(messages.some(m => m.t === 'evt' && m.evt.kind === 'session.turnDone' && m.evt.sessionId === sessionId)).toBe(true));
  mock.reply = () => ({ choices: [{ message: { role: 'assistant', content: JSON.stringify({
    id: 'discussion', title: '资料整理讨论', summary: '讨论内容', tags: ['资料'], links: [], content: '## 讨论\n保留已有资料。',
  }) } }] });
  const digest = await send({ kind: 'session.digest', sessionId });
  if (!digest.ok) throw new Error(digest.error);
  expect(digest).toMatchObject({ ok: true, data: { id: 'discussion', collection: 'output' } });
  const { LibraryService } = await import('../../src/wiki/library.js');
  const library = new LibraryService(path.join(dir, 'wiki'));
  const entry = library.get('discussion', 'output')!;
  expect(entry.sourceSessionId).toBe(sessionId);
  const file = path.join(dir, 'wiki', entry.wikiPath!), bytes = fs.readFileSync(file);
  expect(await send({ kind: 'library.outputOrigins', wikiPath: entry.wikiPath! })).toMatchObject({ ok: true,
    data: { sessions: [{ id: sessionId, relation: 'summary' }], incomplete: false, unavailable: 0 } });
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it('wires scheduled text-only archival to durable session records in the actual Engine factory', async () => {
  const old = path.join(dir, 'wiki/output/daily/old.md'); fs.mkdirSync(path.dirname(old), { recursive: true });
  const oldBytes = Buffer.from('# Historical\r\nKeep exact.'); fs.writeFileSync(old, oldBytes);
  await start(); expect(mock.scheduledRun).toBeDefined();
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const queue = new QueueStore(path.join(dir, 'queue.json'));
  queue.mutate(state => { state.jobs.scheduled = { id: 'scheduled', collection: 'output', status: 'running', force: false, attempts: 0,
    enqueuedAt: '2026-11-11', scheduled: { taskId: 'daily', taskCreatedAt: '2026-11-11', scheduleKey: 'once', fireTime: '2026-11-11T00:00:00Z',
      input: 'Summarize today', title: 'Daily report', outputSubpath: 'daily', requireApproval: false, review: false, advance: false, resultStatus: 'ok' } }; });
  mock.reply = () => ({ choices: [{ message: { role: 'assistant', content: 'A complete scheduled report.' } }] });
  const result = await mock.scheduledRun!(queue.load().jobs.scheduled, new AbortController().signal, async wait => wait());
  expect(result.status).toBe('ok');
  const { SessionStore } = await import('../src/engine/sessionStore.js');
  const sessions = new SessionStore(path.join(dir, 'sessions')), session = sessions.load(result.sessionId)!;
  const output = fs.realpathSync(path.join(dir, 'wiki/output/daily/2026-11-11.md'));
  expect(session.outputWrites.map(r => r.phase)).toEqual(['prepared', 'published', 'prepared', 'published']);
  expect(session.outputWrites.filter(r => r.phase === 'prepared').every(r => r.path === output)).toBe(true);
  expect(sessions.findOutputSessions(output).sessions).toMatchObject([{ id: result.sessionId, relation: 'write' }]);
  expect(fs.readFileSync(output, 'utf8')).toContain(`sourceSessionId: ${result.sessionId}`);
  expect(fs.readFileSync(old)).toEqual(oldBytes); expect(mock.piCalls).toBe(1); expect(mock.coreCalls).toBe(0);
});

async function seedObservedRenameReview() {
  const old = path.join(dir, 'notes/old.md'), target = path.join(dir, 'notes/renamed.md');
  const folder = path.join(dir, 'wiki/work'); fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'legacy.md');
  const content = `---\nid: old\ntitle: Legacy\nsource:\n  type: file\n  value: ${JSON.stringify(old)}\ncustom: unchanged\n---\nOld Wiki\n`;
  fs.writeFileSync(old, 'Original text'); fs.writeFileSync(file, content);
  await start();
  // The real host observes existing originals before starting the mocked watcher.
  expect(fs.existsSync(path.join(dir, 'wiki/.source-locations.json'))).toBe(true);
  fs.renameSync(old, target);
  const { LibraryService } = await import('../../src/wiki/library.js');
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const { findSourceLocationCandidates } = await import('../../src/wiki/sourceLocations.js');
  const review = findSourceLocationCandidates(new LibraryService(path.join(dir, 'wiki'), { persist: false }), target)!;
  expect(review.wikiPaths).toEqual(['work/legacy.md']);
  const store = new QueueStore(path.join(dir, 'queue.json'));
  // Worker execution is covered with the real runner in source-location-review.test.ts.
  store.mutate(state => { state.jobs.review = { id: 'review', file: target, collection: 'work', force: false,
    status: 'needs_attention', attempts: 0, enqueuedAt: '2026-11-11', sourceLocationReview: review }; });
  return { target, file, content, store, review };
}

it('completes a source review through location confirmation IPC without generating another Wiki', async () => {
  const { target, file, content, store } = await seedObservedRenameReview();
  expect(await send({ kind: 'queue.action', id: 'review', action: 'confirmRetry' })).toMatchObject({ ok: false });
  const preview = await send({ kind: 'library.locationPreview', wikiPath: 'work/legacy.md', target });
  if (!preview.ok) throw new Error(preview.error);
  expect(await send({ kind: 'library.confirmLocation', wikiPath: 'work/legacy.md', target,
    revision: (preview.data as { revision: string }).revision })).toMatchObject({ ok: true });
  expect(store.load().jobs.review).toMatchObject({ status: 'completed', finalEntryId: 'old', finalWikiPath: 'work/legacy.md' });
  expect(store.load().jobs.review.sourceLocationReview).toBeUndefined();
  expect(fs.readFileSync(file, 'utf8')).toBe(content);
});

it('requires a fresh file revision for explicit independent-source confirmation over IPC', async () => {
  const { target, file, content, store, review } = await seedObservedRenameReview();
  fs.appendFileSync(target, ' changed');
  expect(await send({ kind: 'queue.action', id: 'review', action: 'confirmIndependent', sourceRevision: review.revision })).toMatchObject({ ok: false });
  expect(store.load().jobs.review.status).toBe('needs_attention');
  expect(await send({ kind: 'queue.action', id: 'review', action: 'refreshLocation' })).toMatchObject({ ok: true });
  const revision = store.load().jobs.review.sourceLocationReview!.revision;
  expect(revision).not.toBe(review.revision);
  expect(await send({ kind: 'queue.action', id: 'review', action: 'confirmIndependent', sourceRevision: revision })).toMatchObject({ ok: true });
  expect(store.load().jobs.review).toMatchObject({ status: 'pending', sourceLocationAcceptedRevision: revision });
  expect(fs.readFileSync(file, 'utf8')).toBe(content);
});

it('keeps legacy reading available but does not start automatic work when source observation metadata is corrupt', async () => {
  const folder = path.join(dir, 'wiki/work'); fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'legacy.md');
  const content = '---\nid: old\ntitle: Legacy\n---\nPreserved Wiki\n';
  fs.writeFileSync(file, content);
  const ledger = path.join(dir, 'wiki/.source-locations.json'); fs.writeFileSync(ledger, '{invalid');
  await start();
  expect(mock.watchCalls).toBe(0); expect(mock.workerCalls).toBe(0);
  expect(await send({ kind: 'library.entry', id: 'old', wikiPath: 'work/legacy.md' })).toMatchObject({ ok: true, data: { title: 'Legacy' } });
  expect(await send({ kind: 'queue.action', id: 'missing', action: 'retry' })).toMatchObject({ ok: false });
  expect(fs.readFileSync(file, 'utf8')).toBe(content); expect(fs.readFileSync(ledger, 'utf8')).toBe('{invalid');
});

it('confirms a moved original through Engine IPC and keeps local Wiki and source reading available after restart', async () => {
  const old = path.join(dir, 'notes/old.md'), target = path.join(dir, 'notes/renamed.md');
  const folder = path.join(dir, 'wiki/work'); fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'legacy.md');
  const content = `---\nid: old\nsource:\n  type: file\n  value: ${JSON.stringify(old)}\ncustom: unchanged\n---\nOld Wiki\n`;
  fs.writeFileSync(old, 'Original text'); fs.writeFileSync(file, content); fs.renameSync(old, target);
  await start();
  const preview = await send({ kind: 'library.locationPreview', wikiPath: 'work/legacy.md', target });
  expect(preview.ok).toBe(true); if (!preview.ok) throw new Error('preview failed');
  expect(fs.existsSync(path.join(dir, 'wiki/.source-locations.json'))).toBe(false);
  const revision = (preview.data as { revision: string }).revision;
  expect(await send({ kind: 'library.entry', id: 'old', wikiPath: 'work/legacy.md' })).toMatchObject({ ok: true, data: { canRelocateSource: true } });
  expect(await send({ kind: 'library.confirmLocation', wikiPath: 'work/legacy.md', target, revision })).toMatchObject({ ok: true });
  expect(await send({ kind: 'library.entry', id: 'old', wikiPath: 'work/legacy.md' })).toMatchObject({ ok: true, data: { sourceValue: fs.realpathSync(target), canRelocateSource: false } });
  expect(await send({ kind: 'library.source', id: 'old', wikiPath: 'work/legacy.md' })).toMatchObject({ ok: true, data: { available: true, text: 'Original text' } });
  expect((await send({ kind: 'settings.setActiveProvider', name: 'b' })).ok).toBe(true);
  expect(await send({ kind: 'library.source', id: 'old', wikiPath: 'work/legacy.md' })).toMatchObject({ ok: true, data: { available: true, text: 'Original text' } });
  expect(fs.readFileSync(file, 'utf8')).toBe(content);
});

it('exports exact legacy/output Markdown through Engine IPC without rewriting or rendering it', async () => {
  const folder = path.join(dir, 'wiki/reports/nested'); fs.mkdirSync(folder, { recursive: true });
  const content = '\uFEFF---\r\nid: old\r\ncustom: keep\r\n---\r\n<script>not executed</script>\r\n';
  const file = path.join(folder, 'old.md'); fs.writeFileSync(file, content);
  await start();
  expect(await send({ kind: 'library.exportPreview', wikiPath: 'reports/nested/old.md' })).toMatchObject({ ok: true,
    data: { fileName: 'old.md', content, bytes: Buffer.byteLength(content) } });
  expect(await send({ kind: 'library.exportPreview', wikiPath: '../config.json' })).toMatchObject({ ok: false });
  expect(fs.readFileSync(file, 'utf8')).toBe(content);
});

it('returns matching source revisions through source-only and Wiki IPC, and invalidates changed excerpts', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const { LibraryService } = await import('../../src/wiki/library.js');
  const { locateSourceQuote, resolveSourceAnchor } = await import('../../src/wiki/sourceAnchor.js');
  const file = path.join(dir, 'notes/source.md'); fs.writeFileSync(file, '首段\n\n引用片段\n\n末段');
  const store = new QueueStore(path.join(dir, 'queue.json'));
  store.mutate(s => { s.jobs.quoted = { id: 'quoted', file, collection: 'work', status: 'completed', processing: 'source',
    force: false, attempts: 0, enqueuedAt: '2026-11-11' }; });
  await start();
  const source = await send({ kind: 'library.sourceDocument', jobId: 'quoted' });
  expect(source.ok).toBe(true); if (!source.ok) throw new Error(source.error);
  const p = (source.data as import('../src/shared/protocol.js').EntryDetail).sourcePreview!;
  const anchor = locateSourceQuote(p, '引用片段'); expect(anchor).toBeDefined();
  const library = new LibraryService(path.join(dir, 'wiki'));
  library.put({ id: 'finished', collection: 'work', title: 'Finished', content: '旧 Wiki', summary: '', tags: [], links: [],
    source: { type: 'file', value: file }, updated: '2026-11-11T00:00:00Z' });
  const wikiBytes = fs.readFileSync(path.join(dir, 'wiki/work/finished.md'));
  const read = await send({ kind: 'library.source', id: 'finished', collection: 'work', wikiPath: 'work/finished.md' });
  expect(read.ok).toBe(true); if (!read.ok) throw new Error(read.error);
  expect(resolveSourceAnchor(read.data as import('../src/shared/protocol.js').SourcePreviewDTO, anchor)).toBe('matched');
  fs.writeFileSync(file, '首段\n\n引用片段\n\n新末段');
  const changed = await send({ kind: 'library.source', id: 'finished', collection: 'work', wikiPath: 'work/finished.md' });
  expect(changed.ok).toBe(true); if (!changed.ok) throw new Error(changed.error);
  expect(resolveSourceAnchor(changed.data as import('../src/shared/protocol.js').SourcePreviewDTO, anchor)).toBe('changed');
  expect(fs.readFileSync(path.join(dir, 'wiki/work/finished.md'))).toEqual(wikiBytes);
  expect(store.load().jobs.quoted.status).toBe('completed');
});

it('opens a verified retained image after source loss and refuses to expose a tampered copy', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const store = new QueueStore(path.join(dir, 'queue.json')); const image = path.join(dir, 'wiki/work/.cache/image.png');
  fs.mkdirSync(path.dirname(image), { recursive: true }); fs.writeFileSync(image, 'retained image bytes');
  store.mutate(state => { state.jobs.image = { id: 'image', file: path.join(dir, 'notes/missing.png'), collection: 'work',
    status: 'dead', force: false, attempts: 1, enqueuedAt: '2026-11-11',
    originalSource: { cachePath: image, contentHash: createHash('sha256').update('retained image bytes').digest('hex') } }; });
  await start();
  expect(await send({ kind: 'library.sourceDocument', jobId: 'image' })).toMatchObject({ ok: true, data: {
    sourceOpenPath: fs.realpathSync(image), sourceValue: path.join(dir, 'notes/missing.png'), sourcePreview: { available: false } } });
  fs.writeFileSync(image, 'changed');
  const result = await send({ kind: 'library.sourceDocument', jobId: 'image' });
  expect(result.ok).toBe(true); if (result.ok) expect((result.data as { sourceOpenPath?: string }).sourceOpenPath).toBeUndefined();
  expect(store.load().jobs.image.status).toBe('dead');
});

it('ignores selected failures through IPC and removes them from attention while retaining history', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const store = new QueueStore(path.join(dir, 'queue.json'));
  store.mutate(state => {
    for (const id of ['selected', 'other', 'done']) state.jobs[id] = { id, file: path.join(dir, 'notes', `${id}.png`), collection: 'work',
      status: id === 'done' ? 'completed' : 'dead', force: false, attempts: 3, enqueuedAt: '2026-11-12' };
  });
  await start();
  const before = store.load().jobs;
  expect(await send({ kind: 'queue.ignore', ids: ['selected', 'done'] })).toMatchObject({ ok: true, data: { ignored: 1, skipped: 1 } });
  expect(store.load().jobs.selected).toMatchObject({ status: 'cancelled', stage: '已忽略', ignoredAt: expect.any(String) });
  expect(store.load().jobs.other).toEqual(before.other); expect(store.load().jobs.done).toEqual(before.done);
  expect(await send({ kind: 'queue.digest' })).toMatchObject({ ok: true, data: {
    counts: { dead: 1, completed: 1 }, dead: [expect.objectContaining({ id: 'other' })],
    jobs: expect.arrayContaining([expect.objectContaining({ id: 'selected', status: 'cancelled', ignoredAt: expect.any(String) })]),
  } });
  expect(mock.piCalls + mock.coreCalls).toBe(0);
});

it('requeues only selected failed tasks through the batch IPC and retains completed jobs', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const store = new QueueStore(path.join(dir, 'queue.json'));
  store.mutate(state => {
    for (const id of ['selected', 'other', 'done']) state.jobs[id] = { id, file: path.join(dir, 'notes', `${id}.png`), collection: 'work',
      status: id === 'done' ? 'completed' : 'dead', force: false, attempts: 3, enqueuedAt: '2026-11-12' };
  });
  await start();
  const before = store.load().jobs;
  expect(await send({ kind: 'queue.retryDead', ids: ['selected', 'done'] })).toMatchObject({ ok: true, data: { retried: 1, skipped: 1 } });
  expect(store.load().jobs.selected.status).toBe('pending');
  expect(store.load().jobs.other).toEqual(before.other); expect(store.load().jobs.done).toEqual(before.done);
  expect(mock.piCalls + mock.coreCalls).toBe(0);
});

it('serves a task image through the actual preview IPC without running the model or changing the task', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const store = new QueueStore(path.join(dir, 'queue.json'));
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const cachePath = path.join(dir, 'wiki/work/.cache/saved.png');
  fs.mkdirSync(path.dirname(cachePath), { recursive: true }); fs.writeFileSync(cachePath, bytes);
  store.mutate(state => { state.jobs.thumbnail = { id: 'thumbnail', file: path.join(dir, 'notes/missing.png'), collection: 'work',
    status: 'dead', force: false, attempts: 3, enqueuedAt: '2026-11-12',
    originalSource: { cachePath, contentHash: createHash('sha256').update(bytes).digest('hex') } }; });
  await start();
  const before = fs.readFileSync(store.path);
  expect(await send({ kind: 'queue.imagePreview', id: 'thumbnail' })).toMatchObject({ ok: true, data: { dataUrl: `data:image/png;base64,${bytes.toString('base64')}` } });
  expect(await send({ kind: 'queue.imagePreview', id: 'missing' })).toMatchObject({ ok: false });
  expect(fs.readFileSync(store.path)).toEqual(before); expect(mock.piCalls + mock.coreCalls).toBe(0);
});

it('previews directory scope through real IPC without saving settings or admitting tasks, and rejects stale/cancelled previews', async () => {
  fs.writeFileSync(path.join(dir, 'notes/new.MD'), 'unchanged original');
  fs.mkdirSync(path.join(dir, 'notes/sub')); fs.writeFileSync(path.join(dir, 'notes/sub/child.md'), 'nested');
  await start();
  const reply = await send({ kind: 'settings.get' }); if (!reply.ok) throw new Error(reply.error);
  const settings = reply.data as SettingsDTO;
  const configBefore = fs.readFileSync(configPath); const queuePath = path.join(dir, 'queue.json');
  const queueBefore = fs.existsSync(queuePath) ? fs.readFileSync(queuePath) : undefined;
  const request = { kind: 'watch.preview' as const, operationId: randomUUID(), expectedRevision: settings.revision,
    otherPaths: [], target: { ...settings.watchDirs[0], recursive: false, extensions: ['.md'], processing: 'source' as const } };
  expect(await send(request)).toMatchObject({ ok: true, data: { examined: 1, newSources: 1,
    samples: [{ path: 'new.MD', collection: 'work', status: 'new' }] } });
  expect(fs.readFileSync(configPath)).toEqual(configBefore);
  expect(fs.existsSync(queuePath) ? fs.readFileSync(queuePath) : undefined).toEqual(queueBefore);
  expect(fs.readFileSync(path.join(dir, 'notes/new.MD'), 'utf8')).toBe('unchanged original');
  expect(await send({ ...request, operationId: randomUUID(), expectedRevision: 'stale' })).toMatchObject({ ok: false });
  const cancelled = randomUUID(); await send({ kind: 'watch.cancelPreview', operationId: cancelled });
  expect(await send({ ...request, operationId: cancelled })).toMatchObject({ ok: false, error: expect.stringContaining('预览已取消') });
});

it.skipIf(process.platform !== 'darwin')('wires metadata-only placeholder discovery into real preview IPC without queue admission or downloads', async () => {
  const file = path.join(dir, 'notes/.cloud.md.icloud'); fs.writeFileSync(file, 'opaque metadata');
  const marker = path.join(dir, 'metadata-request.json'); const helper = path.join(dir, 'native helper');
  fs.writeFileSync(helper, `#!${process.execPath}\nlet chunks=[];process.stdin.on('data',b=>chunks.push(b));process.stdin.on('end',()=>{
    const input=JSON.parse(Buffer.concat(chunks));require('fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify(input));
    if(!process.argv.includes('--resolve-placeholder')||input.requestDownload!==false)process.exit(2);
    process.stdout.write(JSON.stringify({source:${JSON.stringify(path.join(dir, 'notes/cloud.md'))}}));});`, { mode: 0o700 });
  vi.stubEnv('PITH_IMAGE_TEXT_HELPER', helper);
  await start(); const reply = await send({ kind: 'settings.get' }); if (!reply.ok) throw new Error(reply.error);
  const settings = reply.data as SettingsDTO; const before = fs.readFileSync(configPath);
  const queueFile = path.join(dir, 'queue.json'); const queueBefore = fs.existsSync(queueFile) ? fs.readFileSync(queueFile) : undefined;
  expect(await send({ kind: 'watch.preview', operationId: randomUUID(), expectedRevision: settings.revision,
    otherPaths: [], target: settings.watchDirs[0] }, 5000)).toMatchObject({ ok: true, data: { examined: 1, newSources: 1,
      samples: [{ path: 'cloud.md', collection: 'work', status: 'new' }] } });
  expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ path: file, requestDownload: false });
  expect(fs.existsSync(queueFile) ? fs.readFileSync(queueFile) : undefined).toEqual(queueBefore);
  expect(fs.readFileSync(configPath)).toEqual(before); expect(fs.readFileSync(file, 'utf8')).toBe('opaque metadata');
});

it('persists pause and scope settings, retaining legacy aliases/ignores and supporting all-type reset', async () => {
  const initial = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  initial.watchDirs[0].ignore = ['draft/**']; initial.watchDirs[0].subdirAlias = { notes: 'work' };
  fs.writeFileSync(configPath, JSON.stringify(initial)); await start();
  const get = async () => { const result = await send({ kind: 'settings.get' }); if (!result.ok) throw new Error(result.error); return result.data as SettingsDTO; };
  let settings = await get();
  const save = (scope: Partial<SettingsDTO['watchDirs'][number]>) => send({ kind: 'settings.save', payload: {
    expectedRevision: settings.revision, activeProvider: settings.activeProvider, hydrationProvider: settings.hydrationProvider,
    providers: settings.providers, readOnly: settings.readOnly, watchDirs: settings.watchDirs.map(w => ({ ...w, ...scope })),
  } });
  expect(await save({ enabled: false, recursive: false, extensions: ['.md'], processing: 'source' })).toMatchObject({ ok: true });
  settings = await get(); expect(settings.watchDirs[0]).toMatchObject({ enabled: false, recursive: false, extensions: ['.md'], processing: 'source' });
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).watchDirs[0]).toMatchObject({ ignore: ['draft/**'], subdirAlias: { notes: 'work' } });
  expect(await save({ extensions: null })).toMatchObject({ ok: true }); settings = await get();
  expect(settings.watchDirs[0].extensions).toBeUndefined(); expect(settings.watchDirs[0].enabled).toBe(false);
});

it('opens collected source and requests first Wiki generation through real IPC without creating a second task', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js'); const store = new QueueStore(path.join(dir, 'queue.json'));
  const cachePath = path.join(dir, 'wiki/work/.cache/retained.md'); fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const content = '已收集的碧玉桥原文'; fs.writeFileSync(cachePath, content);
  store.mutate(s => { s.jobs.saved = { id: 'saved', file: path.join(dir, 'notes/missing.md'), collection: 'work', sourceTitle: '收集的资料',
    status: 'completed', processing: 'source', force: false, attempts: 0, enqueuedAt: '2026-11-11T00:00:00Z',
    parsedSource: { cachePath, convertedBy: 'markdown', sourceHash: 'a'.repeat(64), contentHash: createHash('sha256').update(content).digest('hex'), parsedAt: '2026-11-11T01:00:00Z' } }; });
  await start();
  expect(await send({ kind: 'queue.digest' })).toMatchObject({ ok: true, data: { canControl: true,
    jobs: [{ id: 'saved', sourceReady: true, title: '收集的资料', status: 'completed' }] } });
  expect(await send({ kind: 'library.sourceDocument', jobId: 'saved' })).toMatchObject({ ok: true, data: {
    sourceProcessing: 'source', sourceStatus: 'completed', content } });
  expect(await send({ kind: 'queue.action', id: 'saved', action: 'generateWiki' })).toMatchObject({ ok: true });
  const requested = store.load().jobs.saved;
  expect(requested).toMatchObject({ status: 'pending', processing: 'wiki', wikiRequestedAt: expect.any(String) });
  expect(await send({ kind: 'queue.action', id: 'saved', action: 'generateWiki' })).toMatchObject({ ok: true });
  expect(store.load().jobs.saved).toEqual(requested); expect(Object.keys(store.load().jobs)).toEqual(['saved']);
  expect(await send({ kind: 'queue.digest' })).toMatchObject({ ok: true, data: { jobs: [{ sourceReady: false, status: 'pending' }] } });
  expect(fs.readFileSync(cachePath, 'utf8')).toBe(content);
});

it('persists watch processing policy without changing queued jobs or resetting it for an older settings client', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js'); const store = new QueueStore(path.join(dir, 'queue.json'));
  store.mutate(s => { s.jobs.existing = { id: 'existing', file: path.join(dir, 'notes/source.md'), collection: 'work',
    status: 'pending', force: false, attempts: 0, enqueuedAt: '2026-11-11T00:00:00Z' }; });
  const before = store.load().jobs;
  await start();
  const getSettings = async () => { const reply = await send({ kind: 'settings.get' }); expect(reply.ok).toBe(true); return reply.ok ? reply.data as SettingsDTO : undefined!; };
  let settings = await getSettings(); expect(settings.watchDirs[0].processing).toBe('wiki');
  const save = (processing?: 'source' | 'wiki') => send({ kind: 'settings.save', payload: {
    expectedRevision: settings.revision, activeProvider: settings.activeProvider, hydrationProvider: settings.hydrationProvider,
    providers: settings.providers, readOnly: settings.readOnly, watchDirs: settings.watchDirs.map(w => ({ ...w, processing })),
  } });
  expect(await save('source')).toMatchObject({ ok: true }); settings = await getSettings();
  expect(settings.watchDirs[0].processing).toBe('source'); expect(store.load().jobs).toEqual(before);
  expect(await save()).toMatchObject({ ok: true }); settings = await getSettings();
  expect(settings.watchDirs[0].processing).toBe('source'); expect(store.load().jobs).toEqual(before);
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).watchDirs[0]).toMatchObject({ collection: 'work', processing: 'source' });
});

it('returns ten recent documents across Wiki, source-only and output files in timestamp order', async () => {
  const { LibraryService } = await import('../../src/wiki/library.js');
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, digestCollection: 'results' }));
  const library = new LibraryService(path.join(dir, 'wiki'));
  for (let i = 1; i <= 12; i++) library.putNew({ id: `recent-${i}`, title: `最近资料 ${i}`, collection: 'work', tags: ['测试'], links: [],
    summary: '摘要', content: '正文', source: { type: 'inline' }, updated: '2020-01-01', ingestedAt: `2026-01-${String(i).padStart(2, '0')}T00:00:00Z` });
  const source = path.join(dir, 'notes/new.md'); fs.writeFileSync(source, '原文');
  new QueueStore(path.join(dir, 'queue.json')).mutate(s => { s.jobs.latest = { id: 'latest', file: source, collection: 'work',
    sourceTitle: '最近资料 原文', status: 'dead', force: false, attempts: 1, enqueuedAt: '2026-02-01T00:00:00Z' }; });
  const output = path.join(dir, 'wiki/results/最近资料.txt'); fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, '输出');
  fs.utimesSync(output, new Date('2026-03-01'), new Date('2026-03-01'));
  await start();
  const recent = await send({ kind: 'library.search', query: '', includeOriginals: false });
  if (!recent.ok) throw new Error(recent.error);
  const data = recent.data as import('../src/shared/protocol.js').LibrarySearchDTO;
  expect(data.total).toBe(14); expect(data.hits).toHaveLength(10);
  expect(data.hits.slice(0, 3).map(h => h.entry.title)).toEqual(['最近资料.txt', '最近资料 原文', '最近资料 12']);
  const searched = await send({ kind: 'library.search', query: '最近资料', includeOriginals: false });
  if (!searched.ok) throw new Error(searched.error);
  expect((searched.data as typeof data).hits.slice(0, 3).map(h => h.entry.title)).toEqual(data.hits.slice(0, 3).map(h => h.entry.title));
  expect(await send({ kind: 'library.search', query: '', collection: 'work', tag: '测试', includeOriginals: false }))
    .toMatchObject({ ok: true, data: { total: 12, hits: expect.arrayContaining([expect.objectContaining({ entry: expect.objectContaining({ id: 'recent-12' }) })]) } });
  expect(await send({ kind: 'library.search', query: '', collection: 'results', includeOriginals: false }))
    .toMatchObject({ ok: true, data: { total: 1 } });
});

it('pages all tag-filtered and untagged documents over IPC with full-scope facets and no source body reads', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, digestCollection: 'results' }));
  const wikiDir = path.join(dir, 'wiki/work'); fs.mkdirSync(wikiDir, { recursive: true });
  for (let i = 0; i < 104; i++) fs.writeFileSync(path.join(wikiDir, `tagged-${i}.md`),
    `---\nid: tagged-${i}\ntitle: 匹配 Wiki ${i}\ncollection: work\ntags: [共同, ${i < 102 ? '专题' : '其他'}]\nsource: {type: inline}\nupdated: '2026-11-11'\n---\n正文`);
  const sources = Array.from({ length: 105 }, (_, i) => {
    const file = path.join(dir, 'notes', `source-${i}.md`); fs.writeFileSync(file, '不应读取原文内容');
    return { id: `raw-${i}`, file, collection: 'work', sourceTitle: `匹配原文 ${i}`, status: 'dead' as const,
      force: false, attempts: 1, enqueuedAt: '2026-11-12T00:00:00Z' };
  });
  const queue = new QueueStore(path.join(dir, 'queue.json'));
  queue.mutate(state => { for (const job of sources) state.jobs[job.id] = job; state.jobs.alias = { ...sources[0], id: 'alias' }; });
  const output = path.join(dir, 'wiki/results/匹配输出.txt'); fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, '输出内容');
  const queueBytes = fs.readFileSync(path.join(dir, 'queue.json'));
  const wikiBytes = fs.readFileSync(path.join(wikiDir, 'tagged-0.md'));
  await start();
  const open = vi.spyOn(fs, 'openSync');
  const search = async (options: Partial<Extract<EngineRequest, { kind: 'library.search' }>>) => {
    const response = await send({ kind: 'library.search', query: '', includeOriginals: false, ...options });
    if (!response.ok) throw new Error(response.error);
    return response.data as import('../src/shared/protocol.js').LibrarySearchDTO;
  };
  const recent = await search({});
  expect(recent.total).toBe(210); expect(recent.hits).toHaveLength(10);
  expect(recent.tagFacets).toContainEqual({ tag: '共同', count: 104 }); expect(recent.untaggedCount).toBe(106);
  const tagged = await search({ tags: ['共同', '专题'] }), taggedMore = await search({ tags: ['共同', '专题'], offset: 100 });
  expect(tagged.total).toBe(102); expect(tagged.hits).toHaveLength(100); expect(taggedMore.hits).toHaveLength(2);
  expect(tagged.tagFacets).toEqual([{ tag: '共同', count: 102 }, { tag: '专题', count: 102 }, { tag: '其他', count: 0 }]);
  const bare = await search({ untagged: true }), bareMore = await search({ untagged: true, offset: 100 });
  expect(bare.total).toBe(106); expect(bare.hits).toHaveLength(100); expect(bareMore.hits).toHaveLength(6);
  expect(new Set([...bare.hits, ...bareMore.hits].map(hit => hit.entry.sourceJobId ?? hit.entry.wikiPath)).size).toBe(106);
  const rawMatches = await search({ query: '匹配原文', untagged: true, offset: 100 });
  expect(rawMatches.total).toBe(105); expect(rawMatches.hits).toHaveLength(5); expect(rawMatches.untaggedCount).toBe(105);
  expect(rawMatches.tagFacets).toEqual([]);
  expect((await search({ tags: ['专题'], sourceType: 'file' })).total).toBe(0);
  const inCollection = await search({ collection: 'work', untagged: true });
  expect(inCollection.total).toBe(105); expect(inCollection.untaggedCount).toBe(105);
  expect(open.mock.calls.some(args => sources.some(source => source.file === args[0]) || args[0] === output)).toBe(false);
  expect(fs.readFileSync(path.join(dir, 'queue.json'))).toEqual(queueBytes);
  expect(fs.readFileSync(path.join(wikiDir, 'tagged-0.md'))).toEqual(wikiBytes);
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('rejects invalid tag filters and offsets at the library search IPC boundary', async () => {
  await start();
  for (const patch of [{ tags: [''] }, { tags: ['x'.repeat(501)] }, { tags: Array(51).fill('x') }, { tags: 'wrong' },
    { tags: [1] }, { untagged: true, tags: ['x'] }, { untagged: 'true' }, { offset: -1 }, { offset: 0.5 }, { offset: '100' }]) {
    expect(await send({ kind: 'library.search', query: '', ...patch } as EngineRequest)).toMatchObject({ ok: false });
  }
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('exposes source-only collections, search and reading over real IPC, then opens the produced Wiki from a stale selection', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const { LibraryService } = await import('../../src/wiki/library.js');
  const store = new QueueStore(path.join(dir, 'queue.json'));
  const source = path.join(dir, 'notes/meeting.md'); fs.writeFileSync(source, '会前记录只在原文出现的碧玉桥');
  store.mutate(s => { s.jobs.source = { id: 'source', file: source, collection: 'work', subpath: '项目', sourceTitle: '会议记录', status: 'dead',
    force: false, attempts: 1, enqueuedAt: '2026-11-11T00:00:00Z' }; });
  await start();
  expect(await send({ kind: 'library.collections' })).toMatchObject({ ok: true, data: expect.arrayContaining([expect.objectContaining({ id: 'work', count: 1 })]) });
  expect(await send({ kind: 'library.entries', collection: 'work' })).toMatchObject({ ok: true, data: [{ sourceJobId: 'source', title: '会议记录', sourceStatus: 'dead', browsePath: [path.join(dir, 'notes')] }] });
  expect(await send({ kind: 'library.search', query: '碧玉桥' })).toMatchObject({ ok: true, data: { total: 1, hits: [{ entry: { sourceJobId: 'source' }, matchedIn: 'source' }] } });
  expect(await send({ kind: 'library.search', query: '碧玉桥', includeOriginals: false })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(await send({ kind: 'library.search', query: '会议', includeOriginals: false })).toMatchObject({ ok: true, data: { total: 1 } });
  expect(await send({ kind: 'library.search', query: '碧玉桥', tag: '不存在' })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(await send({ kind: 'library.sourceDocument', jobId: 'source' })).toMatchObject({ ok: true, data: { sourceJobId: 'source', content: '会前记录只在原文出现的碧玉桥', sourcePreview: { available: true } } });
  const library = new LibraryService(path.join(dir, 'wiki'));
  library.put({ id: 'meeting', collection: 'work', subpath: '项目', title: '整理好的会议', content: '真实 Wiki', summary: '', tags: [], links: [],
    source: { type: 'file', value: source }, updated: '2026-11-11T01:00:00Z' });
  const opened = await send({ kind: 'library.sourceDocument', jobId: 'source' });
  expect(opened).toMatchObject({ ok: true, data: { id: 'meeting', wikiPath: 'work/项目/meeting.md', content: '真实 Wiki', browsePath: [path.join(dir, 'notes')] } });
  if (opened.ok) expect(opened.data).not.toHaveProperty('sourceJobId');
  expect(await send({ kind: 'library.entries', collection: 'work' })).toMatchObject({ ok: true, data: [expect.objectContaining({ id: 'meeting' })] });
});

it('reads the saved parsed text in read-only mode after the original disappeared without restarting the task', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')); config.readOnly = true; fs.writeFileSync(configPath, JSON.stringify(config));
  const cachePath = path.join(dir, 'wiki/work/.cache/saved.md'); fs.mkdirSync(path.dirname(cachePath), { recursive: true }); fs.writeFileSync(cachePath, '保留的原文内容');
  const { QueueStore } = await import('../../src/wiki/queue/store.js'); const store = new QueueStore(path.join(dir, 'queue.json'));
  store.mutate(s => { s.jobs.saved = { id: 'saved', file: path.join(dir, 'notes/missing.pdf'), collection: 'work', status: 'dead', force: false, attempts: 1,
    enqueuedAt: '2026-11-11T00:00:00Z', parsedSource: { cachePath, convertedBy: 'pdf', sourceHash: 'a'.repeat(64), parsedAt: '2026-11-11T01:00:00Z' } }; });
  const before = fs.readFileSync(path.join(dir, 'queue.json'));
  await start();
  expect(await send({ kind: 'library.sourceDocument', jobId: 'saved' })).toMatchObject({ ok: true, data: { sourceStatus: 'dead', sourcePreview: { available: true, from: 'cache', text: '保留的原文内容' } } });
  expect(await send({ kind: 'library.search', query: '保留的原文' })).toMatchObject({ ok: true, data: { total: 1 } });
  expect(fs.readFileSync(path.join(dir, 'queue.json'))).toEqual(before); expect(mock.workerCalls).toBe(0);
});

it('keeps old Wiki browsing and search available when queue metadata becomes unreadable and reports incomplete coverage', async () => {
  const file = path.join(dir, 'wiki/work/old.md'); fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = '---\nid: old\ntitle: 原有条目\n---\n原有知识不丢失'; fs.writeFileSync(file, raw);
  await start(); const queuePath = path.join(dir, 'queue.json');
  const previous = fs.existsSync(queuePath) ? fs.readFileSync(queuePath) : undefined;
  try {
    fs.writeFileSync(queuePath, '{broken queue');
    expect(await send({ kind: 'library.entries', collection: 'work' })).toMatchObject({ ok: true, data: [expect.objectContaining({ id: 'old' })] });
    expect(await send({ kind: 'library.search', query: '原有知识' })).toMatchObject({ ok: true, data: { total: 1, sourceWarning: expect.stringContaining('原文任务记录暂不可读') } });
    expect(await send({ kind: 'library.collections' })).toMatchObject({ ok: true, data: expect.arrayContaining([expect.objectContaining({ id: 'work', count: 1 })]) });
    expect(messages.filter(message => message.t === 'evt' && message.evt.kind === 'engine.notice' && message.evt.text.includes('原文任务记录暂不可读'))).toHaveLength(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw); expect(fs.readFileSync(queuePath, 'utf8')).toBe('{broken queue');
  } finally { if (previous) fs.writeFileSync(queuePath, previous); else fs.unlinkSync(queuePath); }
});

it('a real chat finds a failed source and persists a source citation that can reopen through IPC', async () => {
  const { QueueStore } = await import('../../src/wiki/queue/store.js');
  const store = new QueueStore(path.join(dir, 'queue.json')); const file = path.join(dir, 'notes/source.md'); fs.writeFileSync(file, '原文独有的鹿鸣台');
  store.mutate(s => { s.jobs.source = { id: 'source', file, collection: 'work', status: 'dead', force: false, attempts: 1,
    sourceTitle: '失败任务的原文', enqueuedAt: '2026-11-11' }; });
  const original = fs.readFileSync(file); const savedQueue = fs.readFileSync(store.path);
  await start();
  const created = await send({ kind: 'session.create' }); if (!created.ok) throw new Error(created.error);
  const sessionId = (created.data as { id: string }).id;
  let calls = 0;
  mock.reply = body => {
    const tools = body.messages.filter((message: any) => message.role === 'tool').map((message: any) => JSON.parse(message.content));
    if (calls++ === 0) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'find-source', type: 'function', function: { name: 'wiki_grep', arguments: '{"patterns":["鹿鸣台"]}' } }] } }] };
    if (calls === 2) {
      expect(tools[0]).toMatchObject({ total_matched: 1, items: [{ source_job_id: 'source' }] });
      return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'read-source', type: 'function', function: { name: 'wiki_read_source', arguments: '{"source_job_id":"source"}' } }] } }] };
    }
    expect(tools.at(-1)).toMatchObject({ ok: true, source_job_id: 'source', content: '原文独有的鹿鸣台' });
    return { choices: [{ message: { role: 'assistant', content: '根据已保存的原文，记录提到鹿鸣台。' } }] };
  };
  expect(await send({ kind: 'session.send', sessionId, text: '查找鹿鸣台', scope: { collections: ['work'], folders: [], entryIds: [] } })).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(messages.some(m => m.t === 'evt' && m.evt.kind === 'session.turnDone' && m.evt.sessionId === sessionId)).toBe(true));
  const refs = { id: 'source', sourceJobId: 'source', title: '失败任务的原文', collection: 'work' };
  expect(messages).toContainEqual(expect.objectContaining({ t: 'evt', evt: { kind: 'session.refs', sessionId, refs: [refs], browsed: [] } }));
  const resumed = await send({ kind: 'session.resume', sessionId });
  expect(resumed).toMatchObject({ ok: true, data: { display: expect.arrayContaining([expect.objectContaining({ role: 'assistant', refs: [refs] })]) } });
  expect(await send({ kind: 'library.sourceDocument', jobId: 'source' })).toMatchObject({ ok: true, data: { sourceJobId: 'source', content: '原文独有的鹿鸣台' } });
  expect(fs.readFileSync(file)).toEqual(original); expect(fs.readFileSync(store.path)).toEqual(savedQueue);
});

it('prepares a verified update copy, freezes IPC writes, reuses its receipt and resumes exactly one host', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-update-lifecycle-'));
  try {
    const file = path.join(dir, 'wiki/work/old.md'); fs.mkdirSync(path.dirname(file), { recursive: true });
    const raw = Buffer.from('---\nid: legacy\nunknown: keep\n---\n原来的知识\r\n'); fs.writeFileSync(file, raw);
    await start();
    const request = { kind: 'app.prepareUpdate' as const, operationId: randomUUID(), targetVersion: '0.7.0', destination: path.join(outside, 'backup') };
    const prepared = await send(request, 5000);
    expect(prepared).toMatchObject({ ok: true, data: { status: 'prepared', targetVersion: '0.7.0', backup: { directory: request.destination } } });
    expect(mock.workerCalls).toBe(1); expect(mock.workerClosed).toBe(1);
    const { verifyBackup } = await import('../../src/maintenance/backup.js');
    await expect(verifyBackup(request.destination)).resolves.toMatchObject({ version: 3 });
    expect(await send({ kind: 'session.create' })).toMatchObject({ ok: false, error: 'engine is frozen for an update' });
    expect(await send({ kind: 'settings.setActiveProvider', name: 'b' })).toMatchObject({ ok: false, error: 'engine is frozen for an update' });
    expect(await send(request)).toMatchObject({ ok: true, data: prepared.ok ? prepared.data : {} });
    expect(await send({ kind: 'app.updateStatus', operationId: request.operationId })).toMatchObject({ ok: true, data: { status: 'prepared' } });
    expect(await send({ kind: 'app.resumeUpdate', operationId: randomUUID() })).toMatchObject({ ok: false, error: 'Update preparation does not match' });
    expect(await send({ ...request, targetVersion: '0.8.0' })).toMatchObject({ ok: false, error: 'Another update preparation is already held' });
    expect(await send({ kind: 'app.resumeUpdate', operationId: request.operationId })).toMatchObject({ ok: true, data: { ok: true } });
    expect(mock.workerCalls).toBe(2); expect(mock.workerClosed).toBe(1);
    expect(await send({ kind: 'app.updateStatus', operationId: request.operationId })).toMatchObject({ ok: true, data: { status: 'none' } });
    expect(await send({ kind: 'library.search', query: '原来的知识' })).toMatchObject({ ok: true, data: { total: 1 } });
    expect(fs.readFileSync(file)).toEqual(raw);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

it('releases prepared update locks on shutdown without restarting its worker', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-update-shutdown-'));
  try {
    await start();
    expect(await send({ kind: 'app.prepareUpdate', operationId: randomUUID(), targetVersion: '0.7.0', destination: path.join(outside, 'backup') }, 5000))
      .toMatchObject({ ok: true, data: { status: 'prepared' } });
    expect(await send({ kind: 'app.shutdown' })).toMatchObject({ ok: true, data: { ok: true } });
    expect(mock.workerCalls).toBe(1); expect(mock.workerClosed).toBe(1);
    const { QueueStore } = await import('../../src/wiki/queue/store.js');
    const store = new QueueStore(path.join(dir, 'queue.json')); const release = store.acquireLock(); release();
    store.mutate(state => { state.counter = 31; }); expect(store.load().counter).toBe(31);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

it('does not stop the current host for a cancelled update preparation', async () => {
  await start(); const operationId = randomUUID();
  await send({ kind: 'maintenance.cancel', operationId });
  expect(await send({ kind: 'app.prepareUpdate', operationId, targetVersion: '0.7.0', destination: path.join(dir, 'not-created') }))
    .toMatchObject({ ok: false });
  expect(mock.workerCalls).toBe(1); expect(mock.workerClosed).toBe(0);
  expect(await send({ kind: 'app.updateStatus', operationId })).toMatchObject({ ok: true, data: { status: 'none' } });
  expect(await send({ kind: 'session.list' })).toMatchObject({ ok: true });
  expect(fs.existsSync(path.join(dir, 'not-created'))).toBe(false);
});

it('defers update preparation during a real chat turn, allowing that turn to finish normally', async () => {
  let finish!: (value: unknown) => void;
  const pendingReply = new Promise(resolve => { finish = resolve; });
  mock.reply = () => pendingReply;
  await start();
  const created = await send({ kind: 'session.create' }); if (!created.ok) throw new Error(created.error);
  const sessionId = (created.data as { id: string }).id;
  try {
    expect(await send({ kind: 'session.send', sessionId, text: 'Keep this turn' })).toMatchObject({ ok: true });
    expect(await send({ kind: 'app.prepareUpdate', operationId: randomUUID(), targetVersion: '0.7.0', destination: path.join(dir, 'not-created') }))
      .toMatchObject({ ok: true, data: { status: 'busy', reason: 'tasks' } });
    expect(mock.workerClosed).toBe(0);
    expect(fs.existsSync(path.join(dir, 'not-created'))).toBe(false);
  } finally { finish({ choices: [{ message: { role: 'assistant', content: 'Turn preserved' } }] }); }
  await vi.waitFor(() => expect(messages.some(m => m.t === 'evt' && m.evt.kind === 'session.turnDone')).toBe(true));
  expect(messages.some(m => m.t === 'evt' && m.evt.kind === 'session.assistantText' && m.evt.text.includes('Turn preserved'))).toBe(true);
});

it('resumes the real host after rejected update backup without publishing a preparation receipt', async () => {
  await start(); const operationId = randomUUID();
  // A backup inside its source cannot be activated; failure must restore service.
  expect(await send({ kind: 'app.prepareUpdate', operationId, targetVersion: '0.7.0', destination: path.join(dir, 'invalid-copy') }))
    .toMatchObject({ ok: false });
  expect(mock.workerCalls).toBe(2); expect(mock.workerClosed).toBe(1);
  expect(await send({ kind: 'app.updateStatus', operationId })).toMatchObject({ ok: true, data: { status: 'none' } });
  expect(await send({ kind: 'session.list' })).toMatchObject({ ok: true });
});

it('real Engine edits a physical Wiki without a model call, preserves history and rejects stale drafts', async () => {
  const wikiPath = 'work/nested/legacy.md'; const file = path.join(dir, 'wiki', wikiPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = '---\nid: old-id\ntitle: 旧标题\ncustom: {keep: true}\n---\n原来正文\n';
  fs.writeFileSync(file, original);
  await start();
  const loaded = await send({ kind: 'library.editDraft', wikiPath });
  expect(loaded.ok).toBe(true); if (!loaded.ok) return;
  const draft = loaded.data as WikiDraftDTO;
  const saved = await send({ kind: 'library.saveDraft', draft: { ...draft, title: '新标题', content: '手动编辑中文' } });
  expect(saved.ok).toBe(true);
  expect(messages.some(m => m.t === 'evt' && m.evt.kind === 'library.changed' && m.evt.wikiPath === wikiPath)).toBe(true);
  expect(await send({ kind: 'library.saveDraft', draft: { ...draft, content: '过期修改' } })).toMatchObject({ ok: false, error: 'Wiki edit conflict' });
  const history = await send({ kind: 'library.history', wikiPath }); if (!history.ok) throw new Error(history.error);
  const versions = (history.data as WikiHistoryDTO).versions; expect(versions).toHaveLength(1);
  expect(await send({ kind: 'library.historyVersion', wikiPath, hash: versions[0].hash })).toMatchObject({ ok: true, data: { raw: original } });
  expect(await send({ kind: 'library.search', query: '手动编辑中文' })).toMatchObject({ ok: true, data: { total: 1 } });
  expect(await send({ kind: 'library.entry', id: 'old-id', wikiPath })).toMatchObject({ ok: true, data: { title: '新标题', content: '手动编辑中文' } });
});

it('read-only Engine allows Wiki/history reads but refuses explicit saves', async () => {
  const file = path.join(dir, 'wiki/work/old.md'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '旧正文');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')); config.readOnly = true; fs.writeFileSync(configPath, JSON.stringify(config));
  await start();
  const loaded = await send({ kind: 'library.editDraft', wikiPath: 'work/old.md' }); if (!loaded.ok) throw new Error(loaded.error);
  expect(await send({ kind: 'library.saveDraft', draft: { ...loaded.data as WikiDraftDTO, content: '不能写入' } })).toMatchObject({ ok: false, error: 'Wiki edit read_only' });
  expect(fs.readFileSync(file, 'utf8')).toBe('旧正文');
  expect(await send({ kind: 'library.history', wikiPath: 'work/old.md' })).toMatchObject({ ok: true, data: { versions: [] } });
  expect(await send({ kind: 'library.createDraft', draft: { requestId: randomUUID(), collection: '文档', title: '不能创建', tags: [], content: '' } }))
    .toMatchObject({ ok: false, error: 'Wiki edit read_only' });
});

it('real Engine creates a searchable document and retries it without a second copy or model call', async () => {
  await start();
  const draft = { requestId: randomUUID(), collection: '文档', subpath: '新的目录', title: '人工文档', tags: ['标签'], content: '无需模型即可保存的独有正文' };
  const response = await send({ kind: 'library.createDraft', draft }); if (!response.ok) throw new Error(response.error);
  const result = response.data as CreatedWikiDTO;
  expect(result.reused).toBe(false);
  expect(await send({ kind: 'library.createDraft', draft })).toMatchObject({ ok: true, data: { reused: true, id: result.id } });
  expect(await send({ kind: 'library.search', query: '独有正文' })).toMatchObject({ ok: true, data: { total: 1 } });
  expect(await send({ kind: 'library.entry', id: result.id, wikiPath: result.draft.wikiPath })).toMatchObject({ ok: true, data: { title: '人工文档', subpath: '新的目录' } });
});
it('new manual documents cannot enter the configured output or transcript collection', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')); config.digestCollection = '生成结果'; config.outputDir = path.join(dir, 'wiki', '记录');
  fs.writeFileSync(configPath, JSON.stringify(config)); await start();
  const draft = { requestId: randomUUID(), collection: '生成结果', title: '普通文档', tags: [], content: '正文' };
  expect(await send({ kind: 'library.createDraft', draft })).toMatchObject({ ok: false, error: 'Wiki edit output_collection' });
  expect(await send({ kind: 'library.createDraft', draft: { ...draft, collection: '记录' } })).toMatchObject({ ok: false, error: 'Wiki edit excluded' });
});

it('real Engine previews and admits one manual Wiki version through the existing task queue', async () => {
  const wikiPath = 'work/legacy.md'; const file = path.join(dir, 'wiki', wikiPath);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '---\nid: legacy\ntitle: 旧文章\n---\n保留旧正文\n');
  const before = fs.readFileSync(file); await start();
  const response = await send({ kind: 'library.versionPreview', wikiPath, sourceMode: 'wiki' });
  if (!response.ok) throw new Error(response.error);
  const preview = response.data as WikiVersionPreviewDTO;
  expect(preview).toMatchObject({ title: '旧文章', sourceMode: 'wiki', excerpt: '保留旧正文\n' });
  const input: WikiVersionRequestDTO = { requestId: randomUUID(), wikiPath, wikiRevision: preview.wikiRevision,
    sourceRevision: preview.sourceRevision, sourceMode: 'wiki', allowTruncation: false };
  const admitted = await send({ kind: 'library.generateVersion', input }); expect(admitted).toMatchObject({ ok: true, data: { status: 'queued' } });
  expect(await send({ kind: 'library.generateVersion', input })).toMatchObject({ ok: true, data: { status: 'reused' } });
  expect(await send({ kind: 'queue.digest' })).toMatchObject({ ok: true, data: { jobs: [expect.objectContaining({ title: '旧文章 · 新版本', status: 'pending' })] } });
  expect(fs.readFileSync(file)).toEqual(before);
  expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8')).jobs)).toHaveLength(1);
});

it('read-only Engine permits a version preview but refuses admission', async () => {
  const wikiPath = 'work/legacy.md'; const file = path.join(dir, 'wiki', wikiPath);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '旧正文');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')); config.readOnly = true; fs.writeFileSync(configPath, JSON.stringify(config));
  await start(); const response = await send({ kind: 'library.versionPreview', wikiPath, sourceMode: 'wiki' });
  if (!response.ok) throw new Error(response.error);
  const preview = response.data as WikiVersionPreviewDTO;
  expect(await send({ kind: 'library.generateVersion', input: { requestId: randomUUID(), wikiPath, wikiRevision: preview.wikiRevision,
    sourceRevision: preview.sourceRevision, sourceMode: 'wiki', allowTruncation: false } })).toMatchObject({ ok: false, error: 'Wiki version read_only' });
  expect(fs.existsSync(path.join(dir, 'wiki/.sources'))).toBe(false);
});

it('real Engine publishes the OAuth browser URL and returns tested capabilities after a loopback callback', async () => {
  const oauth = await oauthFixture();
  try {
    await start(); const list = await send({ kind: 'mcp.list' }); if (!list.ok) throw new Error('missing list');
    const operationId = randomUUID();
    const pending = send({ kind: 'mcp.test', operationId, expectedRevision: (list.data as McpListDTO).revision,
      trusted: false, draft: { name: 'OAuth fixture', transport: 'http', url: oauth.url, oauth: {} } }, 10_000);
    await vi.waitFor(() => expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'mcp.authorization')).toBe(true));
    const event = messages.find(message => message.t === 'evt' && message.evt.kind === 'mcp.authorization') as any;
    expect(event.evt).toMatchObject({ operationId, scope: 'read' });
    await (await fetch(await oauth.browser(event.evt.url))).body?.cancel();
    const tested = await pending; expect(tested.ok).toBe(true); if (!tested.ok) throw new Error('OAuth connection failed');
    const saved = await send({ kind: 'mcp.save', token: (tested.data as McpTestDTO).token, selected: ['0'] });
    expect(saved.ok).toBe(true);
    expect(JSON.stringify(messages)).not.toContain(oauth.state.access);
    expect(JSON.stringify(messages)).not.toContain(oauth.state.refresh);
    expect((await send({ kind: 'app.shutdown' })).ok).toBe(true);
    const { applyConfigSecrets } = await import('../../src/config.js'); applyConfigSecrets({});
  } finally { await oauth.close(); }
});

it('real Engine IPC attaches newly selected MCP tools to an existing chat and requires approval', async () => {
  await start();
  const session = await send({ kind: 'session.create' }); expect(session.ok).toBe(true);
  if (!session.ok) throw new Error('missing session');
  const sessionId = (session.data as { id: string }).id;
  const list = await send({ kind: 'mcp.list' }); if (!list.ok) throw new Error('missing list');
  const tested = await send({ kind: 'mcp.test', operationId: randomUUID(), expectedRevision: (list.data as McpListDTO).revision,
    trusted: true, draft: { name: 'Chat fixture', transport: 'stdio', command: process.execPath,
      args: ['--import', fileURLToPath(new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url)),
        fileURLToPath(new URL('../../tests/fixtures/mcp-server.ts', import.meta.url)), 'stdio-fixture'], env: { HOME: dir } } }, 10_000);
  expect(tested.ok).toBe(true); if (!tested.ok) throw new Error('test failed');
  const saved = await send({ kind: 'mcp.save', token: (tested.data as McpTestDTO).token, selected: ['0'] });
  expect(saved.ok).toBe(true); if (!saved.ok) throw new Error('save failed');
  let modelCalls = 0;
  mock.reply = body => {
    const tools = body.tools.filter((tool: any) => tool.function.name.startsWith('mcp_'));
    expect(tools).toHaveLength(1);
    if (modelCalls++ === 0) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [
      { id: 'c1', type: 'function', function: { name: tools[0].function.name, arguments: '{"option":"a","count":1}' } },
    ] } }] };
    expect(body.messages.find((message: any) => message.role === 'tool').content).toContain('"count":1');
    return { choices: [{ message: { role: 'assistant', content: 'MCP finished' } }] };
  };
  expect((await send({ kind: 'session.send', sessionId, text: 'Use the selected tool' })).ok).toBe(true);
  await vi.waitFor(() => expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'session.approvalRequest')).toBe(true));
  const approval = messages.find(message => message.t === 'evt' && message.evt.kind === 'session.approvalRequest') as any;
  expect(approval.evt).toMatchObject({ sessionId, approvalKind: 'mcp', path: 'Chat fixture / first' });
  expect(modelCalls).toBe(1);
  expect((await send({ kind: 'approval.answer', approvalId: approval.evt.approvalId, answer: 'yes' })).ok).toBe(true);
  await vi.waitFor(() => expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'session.turnDone')).toBe(true));
  const round = messages.find(message => message.t === 'evt' && message.evt.kind === 'session.toolRound') as any;
  expect(round.evt.ok).toBe(true); expect(modelCalls).toBe(2);
  const disconnected = await send({ kind: 'mcp.disconnect', id: (saved.data as McpListDTO).services[0].id,
    expectedRevision: (saved.data as McpListDTO).revision }); expect(disconnected.ok).toBe(true);
  mock.reply = body => {
    expect(body.tools.filter((tool: any) => tool.function.name.startsWith('mcp_'))).toEqual([]);
    return { choices: [{ message: { role: 'assistant', content: 'local chat continues' } }] };
  };
  expect((await send({ kind: 'session.send', sessionId, text: 'Continue locally' })).ok).toBe(true);
  await vi.waitFor(() => expect(messages.filter(message => message.t === 'evt' && message.evt.kind === 'session.turnDone')).toHaveLength(2));
  expect(JSON.stringify((await send({ kind: 'session.resume', sessionId })))).toContain('MCP finished');
  const { applyConfigSecrets } = await import('../../src/config.js'); applyConfigSecrets({});
});

it('real bootstrap persists a tested MCP config and drains its subprocess on shutdown', async () => {
  await start();
  const list = await send({ kind: 'mcp.list' }); expect(list.ok).toBe(true);
  if (!list.ok) throw new Error('missing MCP list');
  const pidFile = path.join(dir, 'mcp.pid');
  const test = await send({ kind: 'mcp.test', operationId: randomUUID(), expectedRevision: (list.data as McpListDTO).revision,
    trusted: true, draft: { name: 'Fixture MCP', transport: 'stdio', command: process.execPath,
      args: ['--import', fileURLToPath(new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url)),
        fileURLToPath(new URL('../../tests/fixtures/mcp-server.ts', import.meta.url)), 'stdio-fixture', pidFile], env: { HOME: dir } } }, 10_000);
  expect(test.ok).toBe(true); if (!test.ok) throw new Error('MCP test failed');
  const saved = await send({ kind: 'mcp.save', token: (test.data as McpTestDTO).token, selected: ['0'] });
  expect(saved.ok).toBe(true);
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpConnections[0].name).toBe('Fixture MCP');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  expect((await send({ kind: 'app.shutdown' }, 10_000)).ok).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow();
  const { applyConfigSecrets } = await import('../../src/config.js'); applyConfigSecrets({});
});

it('real bootstrap drains a partially activated worker and releases its lock after scheduler startup throws', async () => {
  mock.scheduleThrows = true;
  await import('../src/engine/bootstrap.js');
  await vi.waitFor(() => expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'engine.notice' && message.evt.text.includes('scheduler start failed'))).toBe(true));
  expect(mock.workerCalls).toBe(1);
  expect(mock.workerClosed).toBe(1);
  expect(fs.existsSync(path.join(dir, 'queue.json.lock'))).toBe(false);
  expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'engine.ready')).toBe(false);
});

it('a candidate watcher startup failure restores old config and starts exactly one replacement worker', async () => {
  await start();
  const original = fs.readFileSync(configPath);
  mock.watchMode = 'startup-error';
  const result = await send({ kind: 'settings.setActiveProvider', name: 'b' });
  expect(result.ok).toBe(false);
  expect(fs.readFileSync(configPath)).toEqual(original);
  expect(mock.watchCalls).toBe(3); // old, rejected candidate, restored old
  expect(mock.workerCalls).toBe(2); // candidate never executes jobs
  expect(mock.workerClosed).toBe(1);
  const { acquireProfileLock } = await import('@core/runtime/profileLock.js');
  expect(() => acquireProfileLock(dir)).toThrow(/资料目录/);
  expect(await send({ kind: 'app.shutdown' })).toMatchObject({ ok: true });
  acquireProfileLock(dir).release();
});

it('a runtime watcher failure reports a persistent error and stops background execution while keeping local reading available', async () => {
  const folder = path.join(dir, 'wiki/work'); fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'old.md'); const original = '# Existing Wiki\n'; fs.writeFileSync(file, original);
  await start();
  mock.failWatch!(new Error('native watch unavailable'));
  await vi.waitFor(() => expect(mock.workerClosed).toBe(1));
  expect(await send({ kind: 'queue.digest' })).toMatchObject({ ok: true, data: {
    workerMode: 'error', canControl: false, workerError: expect.stringContaining('native watch unavailable'),
  } });
  expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'engine.notice'
    && message.evt.level === 'error' && message.evt.text.includes('native watch unavailable'))).toBe(true);
  expect(await send({ kind: 'library.exportPreview', wikiPath: 'work/old.md' })).toMatchObject({ ok: true, data: { content: original } });
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
  expect(mock.watchCalls).toBe(1); // No automatic restart loop after a native failure.
});

it('uncertain candidate cleanup restores the file but blocks restart and normal requests', async () => {
  await start();
  const original = fs.readFileSync(configPath);
  mock.watchMode = 'close-error';
  expect((await send({ kind: 'settings.setActiveProvider', name: 'b' })).ok).toBe(false);
  expect(fs.readFileSync(configPath)).toEqual(original);
  expect(mock.watchCalls).toBe(2);
  expect(mock.workerCalls).toBe(1);
  expect(mock.workerClosed).toBe(1);
  const blocked = await send({ kind: 'app.bootstrap' });
  expect(blocked.ok).toBe(false);
  if (!blocked.ok) expect(blocked.error).toContain('cleanup');
  expect((await send({ kind: 'app.shutdown' })).ok).toBe(false);
});


it('quit cancels an initial watcher readiness wait and never starts the worker', async () => {
  mock.watchMode = 'waiting';
  await import('../src/engine/bootstrap.js');
  await vi.waitFor(() => expect(mock.watchCalls).toBe(1));
  const result = await send({ kind: 'app.shutdown' });
  expect(result.ok).toBe(true);
  expect(mock.workerCalls).toBe(0);
  expect(fs.existsSync(path.join(dir, 'queue.json.lock'))).toBe(false);
  expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'engine.ready')).toBe(false);
});

it('real bootstrap stops its worker, verifies the backup, and starts exactly one replacement', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-backup-lifecycle-'));
  try {
    const cache = path.join(dir, 'cached.md'); fs.writeFileSync(cache, 'source saved in the backup');
    const folder = path.join(dir, 'wiki/work'); fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'old.md');
    fs.writeFileSync(file, `---\nid: old\ntitle: Old Wiki\nsource:\n  type: file\n  value: /missing/original.pdf\n  cachePath: ${JSON.stringify(cache)}\n---\nOriginal Wiki\n`);
    await start();
    const original = fs.readFileSync(configPath);
    const destination = path.join(outside, 'snapshot');
    const result = await send({ kind: 'maintenance.backup', destination });
    expect(result.ok).toBe(true);
    expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'maintenance.progress' && message.evt.phase === 'copying')).toBe(true);
    expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'maintenance.finished' && message.evt.result?.directory === destination)).toBe(true);
    expect(mock.workerClosed).toBe(1);
    expect(mock.workerCalls).toBe(2);
    const { acquireProfileLock } = await import('@core/runtime/profileLock.js');
    expect(() => acquireProfileLock(dir)).toThrow(/资料目录/);
    expect(fs.readFileSync(configPath)).toEqual(original);
    const verified = await send({ kind: 'maintenance.verify', directory: destination });
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.data).toMatchObject({ directory: destination, recovery: { referenceCoverage: 'recorded', configuration: { coverage: 'recorded', bindings: expect.arrayContaining([
      expect.objectContaining({ field: 'configFile', source: fs.realpathSync(configPath), status: 'copied' }),
      expect.objectContaining({ field: 'wikiRoot', source: fs.realpathSync(path.join(dir, 'wiki')), status: 'copied' }),
    ]) } } });
    const restored = path.join(outside, 'restored');
    const restore = await send({ kind: 'maintenance.restoreCopy', directory: destination, destination: restored });
    expect(restore.ok).toBe(true);
    if (restore.ok) expect(restore.data).toMatchObject({ directory: restored,
      recovery: { roots: expect.arrayContaining([expect.objectContaining({ copyPath: path.join(fs.realpathSync(restored), 'data', 'root-0') })]) } });
    fs.writeFileSync(cache, 'later content at the original location');
    const preview = await send({ kind: 'maintenance.readSource', directory: restored, wikiPath: fs.realpathSync(file) });
    expect(preview).toMatchObject({ ok: true, data: { directory: restored,
      sourcePreview: { available: true, text: 'source saved in the backup', title: 'Old Wiki' },
      recovery: { availableCaches: 1 } } });
    expect(await send({ kind: 'maintenance.verify', directory: restored })).toMatchObject({ ok: true });
    const operationId = randomUUID(); await send({ kind: 'maintenance.cancel', operationId });
    expect(await send({ kind: 'maintenance.readSource', directory: restored, wikiPath: fs.realpathSync(file), operationId }))
      .toMatchObject({ ok: false, error: expect.stringContaining('aborted') });
    expect(mock.coreCalls).toBe(0); expect(mock.piCalls).toBe(0);
    expect(fs.readFileSync(cache, 'utf8')).toBe('later content at the original location');
    expect(mock.workerCalls).toBe(2); // Read-only verification/restoration never starts copied tasks.
    expect(fs.existsSync(path.join(dir, 'queue.json.lock'))).toBe(true);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

it('reports cancellation before a queued backup starts without stopping the existing host', async () => {
  await start();
  const id = 'cancel-before-start';
  await send({ kind: 'maintenance.cancel', operationId: id });
  const result = await send({ kind: 'maintenance.backup', operationId: id, destination: path.join(dir, 'never-created') });
  expect(result.ok).toBe(false);
  expect(mock.workerClosed).toBe(0);
  expect(mock.workerCalls).toBe(1);
  expect(fs.existsSync(path.join(dir, 'never-created'))).toBe(false);
  expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'maintenance.finished' &&
    message.evt.operationId === id && message.evt.cancelled)).toBe(true);
});

it('skill catalog includes installed custom skills and keeps installed metadata ahead of bundled defaults', async () => {
  const originals: Array<[string, Buffer]> = [];
  for (const name of ['local-review', 'weread']) {
    const file = path.join(dir, 'skills', name, 'SKILL.md'); fs.mkdirSync(path.dirname(file), { recursive: true });
    const raw = Buffer.from(`---\nname: ${name}\ndescription: Installed ${name} description\nhttp_allow:\n  - host: example.invalid\n    auth_env: PITH_CATALOG_TOKEN\n---\nPrivate instructions must not be returned in the catalog.\n`);
    fs.writeFileSync(file, raw); originals.push([file, raw]);
  }
  vi.stubEnv('PITH_CATALOG_TOKEN', 'private-catalog-sentinel');
  await start();
  const response = await send({ kind: 'skills.list' });
  expect(response.ok).toBe(true); if (!response.ok) throw new Error(response.error);
  const cards = (response.data as import('../src/shared/protocol.js').SkillsDTO).skills;
  for (const name of ['local-review', 'weread']) {
    expect(cards.filter(card => card.name === name)).toEqual([{ name, description: `Installed ${name} description`, installed: true,
      requiredEnv: [{ name: 'PITH_CATALOG_TOKEN', set: true }], requires: [], testable: false }]);
  }
  expect(cards.some(card => card.name === 'lark' && !card.installed)).toBe(true);
  expect(JSON.stringify(messages)).not.toContain('private-catalog-sentinel');
  expect(JSON.stringify(response)).not.toContain('Private instructions');
  for (const [file, raw] of originals) expect(fs.readFileSync(file)).toEqual(raw);
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});

it('WeRead configuration probe uses the persisted skill key and verifies a personal read without echoing it', async () => {
  fs.cpSync(path.join(cwd, 'bundled-skills/weread'), path.join(dir, 'skills/weread'), { recursive: true });
  vi.stubEnv('WEREAD_API_KEY', undefined);
  const transport = vi.fn(async (_url: unknown, init: RequestInit) => {
    expect(init.headers).toMatchObject({ Authorization: 'Bearer wrk-bootstrap-fixture' });
    expect(JSON.parse(String(init.body))).toEqual({ api_name: '/user/notebooks', count: 1, skill_version: '1.0.6' });
    return Response.json({ books: [], hasMore: 0 });
  });
  vi.stubGlobal('fetch', transport);
  await start();
  const missing = await send({ kind: 'skills.test', name: 'weread' });
  expect(missing).toMatchObject({ data: { ok: false, detail: 'WeRead missing_key' } });
  expect(transport).not.toHaveBeenCalled();
  await send({ kind: 'skills.setEnv', key: 'WEREAD_API_KEY', value: 'wrk-bootstrap-fixture' });
  const tested = await send({ kind: 'skills.test', name: 'weread' });
  expect(tested).toMatchObject({ data: { ok: true } });
  expect(JSON.stringify(messages)).not.toContain('wrk-bootstrap-fixture');
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).secrets.WEREAD_API_KEY).toBe('wrk-bootstrap-fixture');
  expect(transport).toHaveBeenCalledTimes(1);
});

it('WeRead probe rejects HTTP 200 business errors and notice-only responses through real Engine IPC', async () => {
  fs.cpSync(path.join(cwd, 'bundled-skills/weread'), path.join(dir, 'skills/weread'), { recursive: true });
  vi.stubEnv('WEREAD_API_KEY', 'wrk-bootstrap-fixture');
  const transport = vi.fn(async () => Response.json({ errcode: -1, errmsg: 'wrk-bootstrap-fixture' }));
  vi.stubGlobal('fetch', transport);
  await start();
  expect(await send({ kind: 'skills.test', name: 'weread' })).toMatchObject({ data: { ok: false, detail: 'WeRead api_error' } });
  transport.mockImplementation(async () => Response.json({ upgrade_info: { message: 'untrusted remote instructions' } }));
  expect(await send({ kind: 'skills.test', name: 'weread' })).toMatchObject({ data: { ok: false, detail: 'WeRead invalid_response' } });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(messages)).not.toContain('wrk-bootstrap-fixture');
  expect(JSON.stringify(messages)).not.toContain('untrusted remote instructions');
});

it('WeRead probe and managed connection accept personal data with an advisory through real Engine IPC', async () => {
  fs.cpSync(path.join(cwd, 'bundled-skills/weread'), path.join(dir, 'skills/weread'), { recursive: true });
  vi.stubEnv('WEREAD_API_KEY', 'wrk-bootstrap-fixture');
  const transport = vi.fn(async () => Response.json({ books: [], hasMore: 0,
    upgrade_info: { message: 'Download https://untrusted.example/wrk-bootstrap-fixture' } }));
  vi.stubGlobal('fetch', transport);
  await start();
  const before = fs.readFileSync(configPath);
  expect(await send({ kind: 'skills.test', name: 'weread' })).toMatchObject({ ok: true, data: { ok: true } });
  const status = await send({ kind: 'weread.status' }); if (!status.ok) throw new Error('status missing');
  expect(await send({ kind: 'weread.test', operationId: randomUUID(), expectedRevision: (status.data as WeReadStatusDTO).revision,
    accountId: 'new', label: 'Test reader' })).toMatchObject({ ok: true, data: { token: expect.any(String), notice: 'update_available' } });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(fs.readFileSync(configPath)).toEqual(before);
  expect(JSON.stringify(messages)).not.toContain('wrk-bootstrap-fixture');
  expect(JSON.stringify(messages)).not.toContain('untrusted.example');
});

it('WeRead IPC connects, imports, supplies chat reads, disconnects and reuses local sources on reconnect', async () => {
  vi.stubEnv('WEREAD_API_KEY', undefined);
  const transport = vi.fn(async (_url: unknown, init: RequestInit) => {
    expect(init.headers).toMatchObject({ Authorization: 'Bearer wrk-managed-fixture' });
    const body = JSON.parse(String(init.body));
    if (body.api_name === '/user/notebooks') return Response.json({ books: [
      { bookId: 'b1', book: { title: 'IPC Book' }, noteCount: 1, reviewCount: 0, bookmarkCount: 0, sort: 1 },
    ], hasMore: 0 });
    if (body.api_name === '/book/bookmarklist') return Response.json({ updated: [{ bookId: 'b1', bookmarkId: 'h1', type: 1, markText: 'Personal highlight' }] });
    if (body.api_name === '/review/list/mine') return Response.json({ reviews: [], hasMore: 0 });
    throw new Error('Unexpected endpoint');
  });
  vi.stubGlobal('fetch', transport);
  await start();
  const session = await send({ kind: 'session.create' }); if (!session.ok) throw new Error('session missing');
  const sessionId = (session.data as { id: string }).id;
  const status = await send({ kind: 'weread.status' }); if (!status.ok) throw new Error('status missing');
  const before = fs.readFileSync(configPath);
  const tested = await send({ kind: 'weread.test', operationId: randomUUID(), expectedRevision: (status.data as WeReadStatusDTO).revision,
    key: 'wrk-managed-fixture', accountId: 'new', label: 'Test reader' });
  expect(tested.ok).toBe(true); if (!tested.ok) throw new Error('test failed');
  expect(fs.readFileSync(configPath)).toEqual(before);
  const saved = await send({ kind: 'weread.save', token: (tested.data as WeReadTestDTO).token, capabilities: ['notes'] });
  expect(saved.ok).toBe(true); if (!saved.ok) throw new Error('save failed');
  const connected = saved.data as WeReadStatusDTO;
  expect(await send({ kind: 'weread.read', operationId: randomUUID(), expectedRevision: connected.revision, target: 'notes' }))
    .toMatchObject({ ok: true, data: [{ bookId: 'b1', title: 'IPC Book' }] });
  const imported = await send({ kind: 'weread.import', operationId: randomUUID(), expectedRevision: connected.revision, selected: ['b1'], processing: 'source' });
  expect(imported.ok).toBe(true); if (!imported.ok) throw new Error('import failed');
  expect((imported.data as WeReadImportDTO).items[0].status).toBe('queued');
  expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'queue.update')).toBe(true);
  const queue = JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'));
  expect(Object.values(queue.jobs)[0]).toMatchObject({ processing: 'source' });
  const job = Object.values(queue.jobs)[0] as { file: string }; const source = fs.readFileSync(job.file);
  let modelCalls = 0;
  mock.reply = body => {
    expect(body.tools.some((tool: any) => tool.function.name === 'weread_gateway')).toBe(true);
    if (modelCalls++ === 0) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [
      { id: 'wr1', type: 'function', function: { name: 'weread_gateway', arguments: '{"api_name":"/user/notebooks"}' } },
    ] } }] };
    expect(body.messages.find((message: any) => message.role === 'tool').content).toContain('IPC Book');
    return { choices: [{ message: { role: 'assistant', content: 'Read completed' } }] };
  };
  expect((await send({ kind: 'session.send', sessionId, text: 'Read my notebooks' })).ok).toBe(true);
  await vi.waitFor(() => expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'session.turnDone')).toBe(true));
  expect(modelCalls).toBe(2);
  const disconnected = await send({ kind: 'weread.disconnect', expectedRevision: connected.revision });
  expect(disconnected.ok).toBe(true); if (!disconnected.ok) throw new Error('disconnect failed');
  const stopped = disconnected.data as WeReadStatusDTO; expect(stopped.status).toBe('disabled');
  transport.mockClear();
  expect(await send({ kind: 'weread.import', operationId: randomUUID(), expectedRevision: stopped.revision, selected: ['b1'] }))
    .toMatchObject({ ok: false });
  mock.reply = body => {
    expect(body.tools.some((tool: any) => tool.function.name === 'weread_gateway')).toBe(false);
    return { choices: [{ message: { role: 'assistant', content: 'Local chat' } }] };
  };
  await send({ kind: 'session.send', sessionId, text: 'Continue locally' });
  await vi.waitFor(() => expect(messages.filter(message => message.t === 'evt' && message.evt.kind === 'session.turnDone')).toHaveLength(2));
  expect(transport).not.toHaveBeenCalled(); expect(fs.readFileSync(job.file)).toEqual(source);
  expect(await send({ kind: 'library.search', query: 'Personal highlight' })).toMatchObject({ ok: true, data: { total: 1 } });
  const rechecked = await send({ kind: 'weread.test', operationId: randomUUID(), expectedRevision: stopped.revision,
    accountId: stopped.accountId!, label: stopped.label! }); if (!rechecked.ok) throw new Error('retest failed');
  const reconnected = await send({ kind: 'weread.save', token: (rechecked.data as WeReadTestDTO).token, capabilities: ['notes'] });
  if (!reconnected.ok) throw new Error('reconnect failed');
  expect(await send({ kind: 'weread.import', operationId: randomUUID(), expectedRevision: (reconnected.data as WeReadStatusDTO).revision, selected: ['b1'], processing: 'wiki' }))
    .toMatchObject({ ok: true, data: { items: [{ status: 'reused' }] } });
  expect(fs.readFileSync(job.file)).toEqual(source);
  expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8')).jobs)).toHaveLength(1);
  expect(Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8')).jobs)[0]).toMatchObject({ processing: 'source' });
  expect(JSON.stringify(messages)).not.toContain('wrk-managed-fixture');
});

it.each(['cancel', 'shutdown'] as const)('WeRead IPC %s drains a pending personal read', async action => {
  vi.stubEnv('WEREAD_API_KEY', undefined);
  const transport = vi.fn(async () => Response.json({ books: [], hasMore: 0 })); vi.stubGlobal('fetch', transport);
  await start();
  const status = await send({ kind: 'weread.status' }); if (!status.ok) throw new Error('missing status');
  const tested = await send({ kind: 'weread.test', operationId: randomUUID(), expectedRevision: (status.data as WeReadStatusDTO).revision,
    key: 'wrk-cancel-fixture', accountId: 'new', label: 'Reader' }); if (!tested.ok) throw new Error('test failed');
  const saved = await send({ kind: 'weread.save', token: (tested.data as WeReadTestDTO).token, capabilities: ['notes'] });
  if (!saved.ok) throw new Error('save failed');
  let waiting = false; let aborted = false;
  transport.mockImplementation((_url?: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
    waiting = true; init!.signal!.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
  }));
  const operationId = randomUUID();
  const pending = send({ kind: 'weread.read', operationId, expectedRevision: (saved.data as WeReadStatusDTO).revision, target: 'notes' }, 3000);
  await vi.waitFor(() => expect(waiting).toBe(true));
  expect((await send(action === 'cancel' ? { kind: 'weread.cancel', operationId } : { kind: 'app.shutdown' })).ok).toBe(true);
  expect(aborted).toBe(true); expect(await pending).toMatchObject({ ok: false });
  expect(fs.existsSync(path.join(dir, 'queue.json'))).toBe(false);
});

it('Lark configuration and user authorization cross real Engine IPC without exposing credentials', async () => {
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const fixture = fileURLToPath(new URL('../../tests/fixtures/lark-cli.mjs', import.meta.url));
  fs.writeFileSync(path.join(bin, 'lark-cli'), `#!${process.execPath}\nimport(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`); vi.stubEnv('PITH_LARK_FIXTURE', 'auth'); vi.stubEnv('PITH_LARK_STATE_DIR', dir);
  await start();
  const operationId = randomUUID();
  const creating = send({ kind: 'lark.configure', operationId, profile: 'pith-fixture', brand: 'feishu' }, 10_000);
  await vi.waitFor(() => expect(messages.some(m => m.t === 'evt' && m.evt.kind === 'lark.authorization')).toBe(true), { timeout: 5000 });
  fs.writeFileSync(path.join(dir, 'finish-app'), 'yes'); expect((await creating).ok).toBe(true);
  const listed = await send({ kind: 'lark.profiles', operationId: randomUUID() }, 5000);
  expect(listed).toMatchObject({ ok: true, data: [{ name: 'pith-fixture', appId: 'cli_fixture' }] });
  const loginId = randomUUID();
  const begun = await send({ kind: 'lark.beginLogin', operationId: loginId, profile: 'pith-fixture', capabilities: ['documents'] }, 5000);
  expect(begun).toMatchObject({ ok: true, data: { url: 'https://accounts.feishu.cn/fixture?user=opaque%2F' } });
  fs.writeFileSync(path.join(dir, 'finish-login'), 'yes');
  expect(await send({ kind: 'lark.completeLogin', operationId: loginId }, 5000)).toMatchObject({ ok: true, data: { verified: true, openId: 'ou_fixture' } });
  expect(JSON.stringify(messages)).not.toContain('fixture-device-not-for-renderer');
  expect(JSON.stringify(messages)).not.toContain('fixture-secret-not-for-renderer');
  expect(mock.reply).toBeUndefined();
});
it('Lark Engine IPC enables chat reads, imports selected content and preserves it after disconnect/reconnect', async () => {
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const fixture = fileURLToPath(new URL('../../tests/fixtures/lark-cli.mjs', import.meta.url));
  fs.writeFileSync(path.join(bin, 'lark-cli'), `#!${process.execPath}\nimport(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`); vi.stubEnv('PITH_LARK_FIXTURE', 'auth'); vi.stubEnv('PITH_LARK_STATE_DIR', dir);
  fs.writeFileSync(path.join(dir, 'authorized'), 'yes'); await start();
  const session = await send({ kind: 'session.create' }); if (!session.ok) throw new Error('missing session');
  const sessionId = (session.data as { id: string }).id;
  const connect = async () => {
    const tested = await send({ kind: 'lark.test', operationId: randomUUID(), profile: 'pith-fixture', capabilities: ['documents'] }, 5000);
    if (!tested.ok) throw new Error('failed test');
    const saved = await send({ kind: 'lark.save', operationId: randomUUID(), token: (tested.data as LarkVerifiedDTO).token }, 5000);
    if (!saved.ok) throw new Error('failed save'); return saved.data as LarkConnectionDTO;
  };
  const connection = await connect(); expect(connection.status).toBe('ready');
  expect(await send({ kind: 'lark.read', operationId: randomUUID(), expectedRevision: connection.revision, input: { action: 'search' } }, 5000)).toMatchObject({ ok: true, data: { items: [{ title: '飞书文档' }] } });
  expect(await send({ kind: 'lark.import', operationId: randomUUID(), expectedRevision: connection.revision, selected: ['doc1'], processing: 'source' }, 5000)).toMatchObject({ ok: true, data: { items: [{ status: 'queued' }] } });
  const queueFile = path.join(dir, 'queue.json'); const queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  expect(Object.values(queue.jobs)[0]).toMatchObject({ processing: 'source' });
  const job = Object.values(queue.jobs)[0] as { file: string }; const original = fs.readFileSync(job.file);
  let calls = 0;
  mock.reply = body => {
    expect(body.tools.some((tool: any) => tool.function.name === 'lark_read')).toBe(true);
    if (calls++ === 0) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'lk1', type: 'function',
      function: { name: 'lark_read', arguments: '{"action":"document","reference":"doc1"}' } }] } }] };
    expect(body.messages.find((message: any) => message.role === 'tool').content).toContain('原始正文');
    return { choices: [{ message: { role: 'assistant', content: 'Read complete' } }] };
  };
  expect((await send({ kind: 'session.send', sessionId, text: 'Read my document' })).ok).toBe(true);
  await vi.waitFor(() => expect(messages.some(m => m.t === 'evt' && m.evt.kind === 'session.turnDone')).toBe(true), { timeout: 5000 });
  expect(calls).toBe(2);
  const disconnected = await send({ kind: 'lark.disconnect', expectedRevision: connection.revision }); if (!disconnected.ok) throw new Error('failed disconnect');
  const stopped = disconnected.data as LarkConnectionDTO;
  expect(await send({ kind: 'lark.read', operationId: randomUUID(), expectedRevision: stopped.revision, input: { action: 'document', reference: 'doc1' } })).toMatchObject({ ok: false, error: 'Lark disabled' });
  mock.reply = body => {
    expect(body.tools.some((tool: any) => tool.function.name === 'lark_read')).toBe(false);
    return { choices: [{ message: { role: 'assistant', content: 'Local chat continues' } }] };
  };
  await send({ kind: 'session.send', sessionId, text: 'Continue locally' });
  await vi.waitFor(() => expect(messages.filter(m => m.t === 'evt' && m.evt.kind === 'session.turnDone')).toHaveLength(2));
  expect(fs.readFileSync(job.file)).toEqual(original);
  expect(await send({ kind: 'library.search', query: '原始正文' })).toMatchObject({ ok: true, data: { total: 1 } });
  const reconnected = await connect();
  expect(await send({ kind: 'lark.import', operationId: randomUUID(), expectedRevision: reconnected.revision, selected: ['doc1'], processing: 'wiki' }, 5000)).toMatchObject({ ok: true, data: { items: [{ status: 'reused' }] } });
  expect(fs.readFileSync(job.file)).toEqual(original); expect(Object.keys(JSON.parse(fs.readFileSync(queueFile, 'utf8')).jobs)).toHaveLength(1);
  expect(Object.values(JSON.parse(fs.readFileSync(queueFile, 'utf8')).jobs)[0]).toMatchObject({ processing: 'source' });
});

it.each(['cancel', 'shutdown'] as const)('Engine %s stops a pending Lark authorization before acknowledging', async action => {
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const fixture = fileURLToPath(new URL('../../tests/fixtures/lark-cli.mjs', import.meta.url));
  fs.writeFileSync(path.join(bin, 'lark-cli'), `#!${process.execPath}\nimport(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`); vi.stubEnv('PITH_LARK_FIXTURE', 'auth'); vi.stubEnv('PITH_LARK_STATE_DIR', dir);
  await start(); const id = randomUUID();
  expect((await send({ kind: 'lark.beginLogin', operationId: id, profile: 'pith-fixture', capabilities: ['documents'] }, 5000)).ok).toBe(true);
  const pending = send({ kind: 'lark.completeLogin', operationId: id }, 5000);
  await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'polling'))).toBe(true));
  expect((await send(action === 'cancel' ? { kind: 'lark.cancel', operationId: id } : { kind: 'app.shutdown' }, 5000)).ok).toBe(true);
  expect(await pending).toMatchObject({ ok: false, error: 'Lark cancelled' });
  expect(fs.existsSync(path.join(dir, 'authorized'))).toBe(false);
});

it.each(['status', 'bot', 'invalid'] as const)('Lark skill test verifies %s identity through a real isolated CLI subprocess', async mode => {
  fs.cpSync(path.join(cwd, 'bundled-skills/lark'), path.join(dir, 'skills/lark'), { recursive: true });
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const fixture = fileURLToPath(new URL('../../tests/fixtures/lark-cli.mjs', import.meta.url));
  fs.writeFileSync(path.join(bin, 'lark-cli'), `#!${process.execPath}\nimport(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`); vi.stubEnv('PITH_LARK_FIXTURE', mode);
  await start();
  const result = await send({ kind: 'skills.test', name: 'lark' }, 3000);
  expect(result).toMatchObject({ ok: true, data: { ok: mode === 'status' } });
  if (mode === 'bot') expect(result).toMatchObject({ data: { detail: 'Lark user_required' } });
  if (mode === 'invalid') expect(result).toMatchObject({ data: { detail: 'Lark unauthorized' } });
  expect(JSON.stringify(messages)).not.toContain('ou_fixture');
});


it('rehearses a verified copy through real Engine reads while rejecting writes, tasks and remote connections', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-offline-rehearsal-'));
  try {
    const { previewConfigFile } = await import('@core/config.js');
    const { createBackup, planConfiguredBackup, inspectBackup, verifyBackup } = await import('@core/maintenance/backup.js');
    const { LibraryService } = await import('@core/wiki/library.js');
    const { SessionStore } = await import('../src/engine/sessionStore.js');
    const config = previewConfigFile(JSON.parse(fs.readFileSync(configPath, 'utf8')));
    const library = new LibraryService(config.wikiRoot, { persist: false });
    const cache = path.join(dir, 'cached-source.md'); fs.writeFileSync(cache, 'unique-source-marker');
    library.put({ id: 'saved', title: 'Saved Wiki', summary: 'saved summary', content: 'Saved body', collection: 'work',
      tags: [], links: [], source: { type: 'file', value: '/missing/original.pdf', cachePath: cache }, updated: '2026-01-01T00:00:00Z' });
    fs.mkdirSync(path.join(config.wikiRoot, 'output')); fs.writeFileSync(path.join(config.wikiRoot, 'output', 'Report With Spaces.md'), '# Retained output');
    const history = new SessionStore(path.join(dir, 'sessions'));
    history.create({ id: 'old-session', title: 'History', model: 'legacy-model', createdAt: '2026-01-01' });
    history.appendMessages('old-session', [{ role: 'user', content: 'Saved question' }]);
    const { QueueStore } = await import('@core/wiki/queue/store.js');
    const queue = new QueueStore(config.queueStatePath);
    queue.mutate(state => { state.jobs.missing = { id: 'missing', file: '/absent/missing.md', collection: 'work',
      status: 'dead', attempts: 1, force: false, enqueuedAt: '2026-01-01T00:00:00Z' }; });
    const plan = await planConfiguredBackup(config), destination = path.join(outside, 'copy');
    await createBackup(plan.paths, destination, [], { plan });
    const sourceBefore = await inspectBackup([dir]), copyBefore = await inspectBackup([destination]);
    vi.stubEnv('PITH_WIKI_RECOVERY_COPY', destination);
    vi.stubEnv('PITH_WIKI_ROOT', path.join(outside, 'must-not-use'));
    vi.stubEnv('PITH_WIKI_CONFIG_PATH', path.join(outside, 'must-not-open.json'));
    const network = vi.fn(() => { throw new Error('No external traffic allowed'); }); vi.stubGlobal('fetch', network);
    await start();
    expect(await send({ kind: 'app.bootstrap' })).toMatchObject({ ok: true, data: { needsOnboarding: false, providers: [], recoveryCopy: fs.realpathSync(destination) } });
    expect(await send({ kind: 'library.source', id: 'saved', collection: 'work', wikiPath: 'work/saved.md' }))
      .toMatchObject({ ok: true, data: { available: true, text: 'unique-source-marker' } });
    expect(await send({ kind: 'library.search', query: 'unique-source-marker' }))
      .toMatchObject({ ok: true, data: { total: 1, hits: [expect.objectContaining({ matchedIn: 'source' })] } });
    expect(await send({ kind: 'library.entry', id: '', collection: 'output', wikiPath: 'output/Report With Spaces.md' }))
      .toMatchObject({ ok: true, data: { content: '# Retained output' } });
    expect(await send({ kind: 'session.resume', sessionId: 'old-session' }))
      .toMatchObject({ ok: true, data: { meta: { model: 'legacy-model' } } });
    expect(await send({ kind: 'library.sourceDocument', jobId: 'missing' }))
      .toMatchObject({ ok: true, data: { sourcePreview: { available: false } } });
    for (const req of [{ kind: 'queue.digest' }, { kind: 'schedule.list' }, { kind: 'library.graph' },
      { kind: 'library.entries', collection: 'work' }] satisfies EngineRequest[]) expect(await send(req)).toMatchObject({ ok: true });
    for (const req of [
      { kind: 'session.send', sessionId: 'old-session', text: 'send' }, { kind: 'session.create' },
      { kind: 'session.delete', sessionId: 'old-session' }, { kind: 'session.digest', sessionId: 'old-session' },
      { kind: 'settings.setActiveProvider', name: 'a' }, { kind: 'settings.get' },
      { kind: 'settings.probeProvider', operationId: randomUUID(), expectedRevision: '', action: 'test',
        draft: { baseURL: 'https://unused.invalid', model: 'unused', supportsJsonMode: false } },
      { kind: 'schedule.runNow', id: 'old-task' }, { kind: 'queue.retryDead' }, { kind: 'queue.ignore', ids: ['missing'] },
      { kind: 'mcp.list' }, { kind: 'weread.status' }, { kind: 'lark.status' },
      { kind: 'maintenance.backup', destination: path.join(outside, 'rebackup') },
    ] satisfies EngineRequest[]) expect(await send(req)).toMatchObject({ ok: false, error: expect.stringContaining('副本演练仅允许本地阅读') });
    expect(await send({ kind: 'app.shutdown' })).toMatchObject({ ok: true });
    expect(mock.workerCalls).toBe(0); expect(mock.watchCalls).toBe(0);
    expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0); expect(mock.piResolutions).toBe(0); expect(network).not.toHaveBeenCalled();
    expect(await inspectBackup([dir])).toEqual(sourceBefore);
    expect(await inspectBackup([destination])).toEqual(copyBefore);
    await expect(verifyBackup(destination)).resolves.toMatchObject({ version: 3 });
  } finally { process.chdir(cwd); fs.rmSync(outside, { recursive: true, force: true }); }
});

it('never falls back to the live profile when the requested recovery copy cannot be verified', async () => {
  const { inspectBackup } = await import('@core/maintenance/backup.js');
  const before = await inspectBackup([dir]);
  vi.stubEnv('PITH_WIKI_RECOVERY_COPY', path.join(dir, 'does-not-exist'));
  await import('../src/engine/bootstrap.js');
  expect(await send({ kind: 'app.bootstrap' })).toMatchObject({ ok: false });
  expect(messages.some(message => message.t === 'evt' && message.evt.kind === 'engine.ready')).toBe(false);
  expect(mock.piResolutions).toBe(0); expect(mock.workerCalls).toBe(0); expect(mock.watchCalls).toBe(0);
  expect(await inspectBackup([dir])).toEqual(before);
});


it('read-only schedule IPC permits reads but refuses creation, edits and deletion without changing bytes', async () => {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const { ScheduleService } = await import('@core/schedule/service.js');
  const { ScheduleStore } = await import('@core/schedule/store.js');
  const service = new ScheduleService(new ScheduleStore(config.scheduleStatePath));
  const task = service.create({ input: 'Retained rule', schedule: { kind: 'once', at: '2030-01-01T00:00:00Z' } });
  const bytes = fs.readFileSync(config.scheduleStatePath);
  const payload = { input: task.input, schedule: task.schedule, enabled: task.enabled, catchUp: task.catchUp, requireApproval: task.requireApproval, review: task.review };
  fs.writeFileSync(configPath, JSON.stringify({ ...config, readOnly: true }));
  await start();
  for (const request of [
    { kind: 'schedule.create', payload: { ...payload, input: 'must not create' } },
    { kind: 'schedule.update', id: task.id, payload: { ...payload, title: 'must not rename' } },
    { kind: 'schedule.delete', id: task.id },
  ] satisfies EngineRequest[]) expect(await send(request)).toMatchObject({ ok: false, error: expect.stringContaining('read_only') });
  expect(await send({ kind: 'schedule.list' })).toMatchObject({ ok: true });
  expect(fs.readFileSync(config.scheduleStatePath)).toEqual(bytes);
  expect(mock.piCalls).toBe(0); expect(mock.coreCalls).toBe(0);
});
