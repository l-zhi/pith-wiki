import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { LibraryService } from '../src/wiki/library.js';
import { HydrationService, HydrationJsonError, type HydrateInput } from '../src/wiki/hydration.js';
import { processJob, type ProcessJobCtx } from '../src/wiki/queue/processJob.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { ConverterRegistry } from '../src/wiki/converters/registry.js';
import { wikiIngestTool } from '../src/tools/wiki_ingest.js';
import type { ToolContext } from '../src/tools/index.js';
import type { Entry } from '../src/wiki/types.js';

let dir: string, root: string, file: string, denied: string[], library: LibraryService, queue: QueueStore;
const stamp = '2026-11-11T00:00:00Z';
const output = { id: 'generated', title: '整理结果', summary: '概要', tags: [], links: [], content: '新 Wiki 内容' };
const reply = (content = JSON.stringify(output)): ChatCompletion => ({ id: 'fixture', object: 'chat.completion', created: 0, model: 'fixture',
  choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', refusal: null, content } }] });
const generated = (input: HydrateInput): Entry => ({ ...output, collection: input.collectionId, source: input.source, updated: stamp });
const write = (target: string, text = '保留的原文') => { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text); return target; };
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-access-execution-')));
  root = path.join(dir, 'wiki'); fs.mkdirSync(root); file = write(path.join(dir, 'source.txt'));
  queue = new QueueStore(path.join(dir, 'queue.json')); denied = [];
  library = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: denied, jobs: Object.values(queue.load().jobs) }) });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const noModel = () => new HydrationService({ chat: { completions: { create: async () => { throw new Error('Unexpected model call'); } } } }, 'fixture', library);
const context = (extra: Partial<ProcessJobCtx> = {}): ProcessJobCtx => ({ library, hydrator: noModel(), collection: '资料', force: false,
  existingEntries: [], existingPaths: new Set(), claimedIds: new Set(), ...extra });
const input = (extra: Partial<HydrateInput> = {}): HydrateInput => ({ rawContent: '保留原文', collectionId: '资料', source: { type: 'file', value: file }, ...extra });

it.each(['before-read', 'availability', 'read', 'cache', 'convert', 'parsed-receipt'] as const)(
  'stops at %s before model dispatch and never reports successful Wiki generation', async phase => {
    const converterRegistry = new ConverterRegistry();
    const convert = vi.fn(async () => { if (phase === 'convert') denied = [file]; return { content: '转换后的原文' }; });
    converterRegistry.register({ name: 'fixture', extensions: ['.txt'], convert });
    const cache = { get: vi.fn(async () => { if (phase === 'cache') denied = [file]; return null; }), put: vi.fn(async () => {}) };
    const hydrator = noModel(), hydrate = vi.spyOn(hydrator, 'hydrate').mockImplementation(async value => generated(value));
    const onParsed = vi.fn(() => { if (phase === 'parsed-receipt') denied = [file]; });
    const readSourceBytes = vi.fn(async () => { if (phase === 'read') denied = [file]; return { state: 'ready' as const, bytes: Buffer.from('原文') }; });
    const checkSourceAvailability = vi.fn(async () => { if (phase === 'availability') denied = [file]; return { state: 'ready' as const }; });
    if (phase === 'before-read') denied = [file];
    const result = await processJob(file, context({ hydrator, converterRegistry, cache, onParsed, readSourceBytes, checkSourceAvailability }));
    expect(result).toMatchObject({ status: 'blocked', attempts: 0, reason: expect.stringContaining('权限已撤销') });
    expect(hydrate).not.toHaveBeenCalled(); expect(new LibraryService(root, { persist: false }).list()).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('保留的原文');
    expect(onParsed).toHaveBeenCalledTimes(phase === 'parsed-receipt' ? 1 : 0);
    expect(cache.put).toHaveBeenCalledTimes(phase === 'parsed-receipt' ? 1 : 0);
    if (phase === 'before-read') expect(readSourceBytes).not.toHaveBeenCalled();
    if (phase === 'cache') expect(convert).not.toHaveBeenCalled();
  });

it.each(['result', 'raw-error', 'rate-limit', 'save-stage'] as const)('does not publish a %s after access is revoked', async phase => {
  const hydrator = noModel();
  const hydrate = vi.spyOn(hydrator, 'hydrate').mockImplementation(async value => {
    if (phase !== 'save-stage') denied = [file];
    if (phase === 'raw-error') throw new HydrationJsonError('private model response');
    if (phase === 'rate-limit') throw Object.assign(new Error('rate limited'), { status: 429 });
    return generated(value);
  });
  const result = await processJob(file, context({ hydrator, onStage: stage => { if (phase === 'save-stage' && stage === '保存 Wiki') denied = [file]; } }));
  expect(result).toMatchObject({ status: 'blocked', attempts: 1 }); expect(result).not.toHaveProperty('rawResponse');
  expect(hydrate).toHaveBeenCalledOnce(); expect(new LibraryService(root, { persist: false }).list()).toEqual([]);
});

it('leaves permission-check failures for review without logging internal error details or retrying', async () => {
  let unavailable = false;
  library = new LibraryService(root, { persist: false, sourceAccess: () => {
    if (unavailable) throw new Error('private internal receipt contents');
    return { deniedSourceFiles: [], jobs: [] };
  } });
  const hydrator = noModel(); vi.spyOn(hydrator, 'hydrate').mockImplementation(async value => { unavailable = true; return generated(value); });
  const result = await processJob(file, context({ hydrator }));
  expect(result).toMatchObject({ status: 'blocked', attempts: 1, reason: expect.stringContaining('无法核验') });
  expect(JSON.stringify(result)).not.toContain('private internal');
  expect(new LibraryService(root, { persist: false }).list()).toEqual([]);
});

it('checks a queued version parent before reading its snapshot or publishing an inline-derived version', async () => {
  const parent = library.put(generated(input())); denied = [file];
  const version = { requestId: '00000000-0000-4000-8000-000000000001', parent: { wikiPath: parent.wikiPath!, revision: 'a'.repeat(64) },
    sourceMode: 'wiki' as const, sourceRevision: 'a'.repeat(64), contentHash: 'a'.repeat(64), snapshotHash: 'a'.repeat(64),
    title: '版本', tags: [], collection: '资料', truncated: false, strippedImages: false, allowTruncation: false };
  const result = await processJob(path.join(root, '.sources', 'absent-snapshot.md'), context({ wikiVersion: version }));
  expect(result).toMatchObject({ status: 'blocked', attempts: 0, reason: expect.stringContaining('权限已撤销') });
  expect(() => library.putNew({ ...generated(input({ source: { type: 'inline' } })), id: 'version', versionOf: version.parent })).toThrow('权限已撤销');
});

it('blocks retained source text independently of its still-readable external original', async () => {
  const cache = write(path.join(root, '资料', '.cache', 'retained.md'));
  denied = [cache];
  const result = await processJob(file, context({ wikiRequestedAt: stamp, parsedSource: { cachePath: cache,
    convertedBy: 'fixture', sourceHash: 'a'.repeat(64), parsedAt: stamp } }));
  expect(result).toMatchObject({ status: 'blocked', attempts: 0 });
  expect(fs.readFileSync(cache, 'utf8')).toBe('保留的原文');
});

it('preserves physical old-Wiki reuse but refuses forced generation from a restricted source', async () => {
  const old = library.put(generated(input())); const before = fs.readFileSync(path.join(root, old.wikiPath!)); denied = [file];
  expect(await processJob(file, context())).toMatchObject({ status: 'skipped', wikiPath: old.wikiPath, attempts: 0 });
  expect(await processJob(file, context({ force: true }))).toMatchObject({ status: 'blocked', attempts: 0 });
  expect(fs.readFileSync(path.join(root, old.wikiPath!))).toEqual(before);
});

it.each(['before-model', 'during-model'] as const)('persists %s interruption as needs_attention, with no automatic retry after restart', async phase => {
  queue.mutate(s => { s.jobs.source = { id: 'source', file, collection: '资料', force: false, status: 'pending', attempts: 0,
    enqueuedAt: stamp, unknown: { preserved: true } }; });
  const hydrator = noModel(); const hydrate = vi.spyOn(hydrator, 'hydrate').mockImplementation(async value => { denied = [file]; return generated(value); });
  if (phase === 'before-model') denied = [file];
  const run = () => runQueue({ store: queue, library, hydrator, concurrency: 1, maxAttempts: 3, backoffMs: [0, 0],
    signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });
  await run();
  expect(queue.load().jobs.source).toMatchObject({ status: 'needs_attention', attempts: 0,
    attemptCount: phase === 'during-model' ? 1 : 0, unknown: { preserved: true } });
  expect(queue.load().jobs.source.finalWikiPath).toBeUndefined();
  const state = fs.readFileSync(queue.path); queue = new QueueStore(queue.path); await run();
  expect(fs.readFileSync(queue.path)).toEqual(state); expect(hydrate).toHaveBeenCalledTimes(phase === 'during-model' ? 1 : 0);
  expect(new LibraryService(root, { persist: false }).list()).toEqual([]);
});

it.each(['file', 'url'] as const)('chat ingestion cannot expose an existing restricted %s Wiki through physical reuse', async type => {
  const old = library.put(generated(input({ source: type === 'file' ? { type, value: file } : { type, value: 'https://example.test/doc' } })));
  denied = [path.join(root, old.wikiPath!)]; const hydrator = noModel(); const hydrate = vi.spyOn(hydrator, 'hydrate');
  const ctx = { library, hydrator, config: { readOnly: false } } as ToolContext;
  await expect(wikiIngestTool.handler(wikiIngestTool.parameters.parse({ collection: '资料', raw_content: '旧内容',
    source_type: type, source_value: old.source.value }), ctx)).rejects.toThrow('权限已撤销');
  expect(hydrate).not.toHaveBeenCalled();
});

it('chat ingestion and direct publication both reject late source-derived results', async () => {
  const hydrator = noModel(); vi.spyOn(hydrator, 'hydrate').mockImplementation(async value => { denied = [file]; return generated(value); });
  const ctx = { library, hydrator, config: { readOnly: false, workspaceRoot: dir, wikiRoot: root, maxToolPayloadBytes: 10000 } } as ToolContext;
  await expect(wikiIngestTool.handler(wikiIngestTool.parameters.parse({ collection: '资料', raw_content: '旧内容',
    source_type: 'file', source_value: file }), ctx)).rejects.toThrow('权限已撤销');
  expect(() => library.putNew(generated(input()))).toThrow('权限已撤销');
  expect(new LibraryService(root, { persist: false }).list()).toEqual([]);
});

it.each(['before', 'plan', 'failed-plan', 'write', 'repair', 'failed-repair'] as const)(
  'the real hydrator rechecks %s and cannot fall through to another request or a late result', async phase => {
    const create = vi.fn(async () => {
      const count = create.mock.calls.length;
      if (phase === 'repair' || phase === 'failed-repair') {
        if (count === 1) return reply('not JSON');
        denied = [file]; if (phase === 'failed-repair') throw new Error('request failed'); return reply();
      }
      denied = [file];
      if (phase === 'failed-plan') throw new Error('network');
      return phase === 'plan' ? reply(JSON.stringify({ outline: ['一'], target_chars: 100 })) : reply('not JSON');
    });
    const hydrator = new HydrationService({ chat: { completions: { create } } }, 'fixture', library);
    if (phase === 'before') denied = [file];
    await expect(hydrator.hydrate(input({ rawContent: phase.includes('plan') ? '长文'.repeat(2000) : '原文' }))).rejects.toThrow('权限已撤销');
    expect(create).toHaveBeenCalledTimes(phase === 'before' ? 0 : phase.includes('repair') ? 2 : 1);
  });

it.each(['before', 'planning', 'writing'] as const)('refreshes link candidates %s rather than trusting the worker snapshot', async phase => {
  const candidateSource = write(path.join(dir, 'candidate.txt'));
  const candidate = library.put({ ...generated(input({ source: { type: 'file', value: candidateSource } })), id: 'candidate', summary: 'private-link-summary' });
  const create = vi.fn(async () => {
    if (phase !== 'before') denied = [candidateSource];
    return reply();
  });
  const hydrator = new HydrationService({ chat: { completions: { create } } }, 'fixture', library);
  if (phase === 'before') denied = [candidateSource];
  const pending = hydrator.hydrate(input({ linkCandidates: [candidate], rawContent: phase === 'planning' ? '长文'.repeat(2000) : '原文' }));
  if (phase === 'writing') await expect(pending).rejects.toThrow('权限已撤销');
  else {
    await expect(pending).resolves.toMatchObject({ id: output.id });
    expect(JSON.stringify(create.mock.calls)).not.toContain('private-link-summary');
  }
  expect(create).toHaveBeenCalledTimes(phase === 'planning' ? 2 : 1);
});
