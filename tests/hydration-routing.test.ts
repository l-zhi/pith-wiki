import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyActiveProvider, previewConfigFile, resolveHydrationConfig, type Config } from '../src/config.js';
import { createClient } from '../src/llm/client.js';
import { createHydrationService } from '../src/wiki/hydration.js';
import { LibraryService } from '../src/wiki/library.js';
import { buildContext } from '../src/tools/index.js';
import { wikiIngestTool } from '../src/tools/wiki_ingest.js';

const calls = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../src/llm/client.js', () => ({
  createClient: vi.fn(() => ({ chat: { completions: { create: calls.request } } })),
}));
let dir: string;
let config: Config;
let library: LibraryService;
const input = { rawContent: 'A short document.', collectionId: 'work', source: { type: 'inline' as const } };
beforeEach(() => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-hydration-routing-'));
  vi.stubEnv('PITH_WIKI_HOME', dir);
  vi.stubEnv('PITH_WIKI_PROVIDER', '');
  config = previewConfigFile({
    providers: {
      first: { baseURL: 'https://first.example.test', model: 'first', apiKey: 'first-key' },
      chat: { baseURL: 'https://chat.example.test', model: 'chat', apiKey: 'chat-key' },
      wiki: { baseURL: 'https://wiki.example.test', model: 'wiki', apiKey: 'wiki-key', supportsJsonMode: false },
      cli: { kind: 'codex', model: 'cli' },
    },
    activeProvider: 'chat', hydrationProvider: 'wiki',
    securityEnabled: false, cacheConverted: false,
  }, { workspaceRoot: dir, wikiRoot: path.join(dir, 'wiki'), activeProvider: 'chat' });
  library = new LibraryService(config.wikiRoot);
  calls.request.mockResolvedValue({ choices: [{ message: { content: JSON.stringify({
    id: 'new-entry', title: 'New entry', summary: 'summary', tags: [], links: [], content: 'body',
  }) } }] });
});
afterEach(() => {
  library.flushIndex();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('uses explicit Wiki endpoint, credentials, model and JSON capability while leaving chat config intact', async () => {
  const service = createHydrationService(config, library);
  expect(createClient).not.toHaveBeenCalled();
  await service.hydrate(input);
  expect(createClient).toHaveBeenCalledWith(expect.objectContaining({
    model: 'wiki', apiKey: 'wiki-key', baseURL: 'https://wiki.example.test', providerKind: 'openai',
  }), { purpose: 'hydration' });
  expect(calls.request.mock.calls[0][0].model).toBe('wiki');
  expect(calls.request.mock.calls[0][0]).not.toHaveProperty('response_format');
  expect(config.model).toBe('chat');
  expect(config.apiKey).toBe('chat-key');
});

it('keeps explicit Wiki selection when the chat provider switches to a delegated CLI', async () => {
  const delegated = applyActiveProvider({ ...config, activeProvider: 'cli' });
  await createHydrationService(delegated, library).hydrate(input);
  expect(calls.request.mock.calls[0][0].model).toBe('wiki');
});

it('preserves Auto routing for current API chat, delegated chat and legacy single-provider settings', () => {
  const auto = { ...config, hydrationProvider: '' };
  expect(resolveHydrationConfig(auto)).toBe(auto);
  const delegated = applyActiveProvider({ ...auto, activeProvider: 'cli' });
  expect(resolveHydrationConfig(delegated).model).toBe('first');
  const legacy = { ...auto, activeProvider: undefined, providers: {} };
  expect(resolveHydrationConfig(legacy)).toBe(legacy);
});

it.each(['missing', 'cli'])('invalid explicit Wiki provider %s fails only when generating, without using a fallback', async name => {
  const invalid = { ...config, hydrationProvider: name };
  expect(() => resolveHydrationConfig(invalid)).toThrow(/Wiki provider/);
  const ctx = buildContext(invalid, library);
  expect(ctx.library.list()).toEqual([]);
  await expect(ctx.hydrator.hydrate(input)).rejects.toThrow(/Wiki provider/);
  expect(createClient).not.toHaveBeenCalled();
});

it('does not borrow the chat key when the selected Wiki key is missing', async () => {
  const missingKey = { ...config, providers: { ...config.providers, wiki: { ...config.providers.wiki, apiKey: '' } } };
  await expect(createHydrationService(missingKey, library).hydrate(input)).rejects.toThrow(/No API key.*wiki/);
  expect(createClient).not.toHaveBeenCalled();
});

it('no API route leaves local reading available and never sends a delegated placeholder endpoint', async () => {
  const invalid = applyActiveProvider({ ...config, activeProvider: 'cli', hydrationProvider: '', providers: { cli: config.providers.cli } });
  const ctx = buildContext(invalid, library);
  expect(ctx.library.list()).toEqual([]);
  await expect(ctx.hydrator.hydrate(input)).rejects.toThrow(/No API provider/);
  expect(createClient).not.toHaveBeenCalled();
});

it('wiki_ingest uses the Wiki route and reuses old Wiki bytes even after the route becomes invalid', async () => {
  const args = { collection: 'work', raw_content: 'original content', source_type: 'url' as const, source_value: 'https://source.example.test/article', auto_link: false };
  await wikiIngestTool.handler(args, buildContext(config, library));
  const file = path.join(config.wikiRoot, 'work', 'new-entry.md');
  const bytes = fs.readFileSync(file);
  expect(calls.request.mock.calls[0][0].model).toBe('wiki');
  vi.clearAllMocks();
  const result = await wikiIngestTool.handler({ ...args, raw_content: 'changed original' }, buildContext({ ...config, hydrationProvider: 'missing' }, library));
  expect(result).toMatchObject({ ok: true, reused: true });
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(createClient).not.toHaveBeenCalled();
});
