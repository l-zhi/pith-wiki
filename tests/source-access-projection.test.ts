import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { ContextAssembler } from '../src/wiki/assembler.js';
import { readWikiExport } from '../src/wiki/export.js';
import { projectSourceAccess } from '../src/wiki/sourceAccess.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import type { QueueJob } from '../src/wiki/queue/state.js';
import type { Entry } from '../src/wiki/types.js';
import type { HydrationService } from '../src/wiki/hydration.js';
import type { AnyToolDef, ToolContext } from '../src/tools/index.js';
import { readFileTool } from '../src/tools/read_file.js';
import { listDirTool } from '../src/tools/list_dir.js';
import { wikiListTool } from '../src/tools/wiki_list.js';
import { wikiGrepTool } from '../src/tools/wiki_grep.js';
import { wikiReadSourceTool } from '../src/tools/wiki_read_source.js';
import { sourceSafety } from '../src/tools/wikiSources.js';
import { listSourceDocuments, readSourceDocument } from '../src/wiki/sourceDocuments.js';

let dir: string, root: string, source: string, library: LibraryService, queue: QueueStore;
let denied: string[];
const stamp = '2026-11-11T00:00:00.000Z';
const digest = 'a'.repeat(64);
const entry = (id: string, extra: Partial<Entry> = {}): Entry => ({ id, collection: '资料', title: '同一个标题',
  content: `保留正文 ${id}`, summary: 'needle', tags: ['保留'], links: [], updated: stamp,
  source: { type: 'file', value: source }, ...extra });
const job = (id: string, extra: Partial<QueueJob> = {}): QueueJob => ({ id, file: source, collection: '资料',
  force: false, status: 'completed', attempts: 1, enqueuedAt: stamp, completedAt: stamp, ...extra });
const write = (file: string, text = '保留原文') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const context = () => ({ library, assembler: new ContextAssembler(library), config: {
  workspaceRoot: dir, wikiRoot: root, queueStatePath: queue.path, maxToolPayloadBytes: 10000, readOnly: true,
  digestCollection: 'output', outputDir: path.join(root, 'output', 'transcripts'),
} } as ToolContext);
const runTool = (tool: AnyToolDef, args: Record<string, unknown>) => tool.handler(tool.parameters.parse(args), context());
const bytes = () => {
  const snapshot = new Map<string, Buffer>();
  const walk = (parent: string) => {
    for (const name of fs.readdirSync(parent)) {
      const file = path.join(parent, name), stat = fs.lstatSync(file);
      if (stat.isDirectory()) walk(file); else if (stat.isFile()) snapshot.set(file, fs.readFileSync(file));
    }
  };
  walk(dir); return snapshot;
};
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-access-')));
  root = path.join(dir, 'wiki'); fs.mkdirSync(root);
  source = write(path.join(root, '.sources', 'lark', 'account', 'document.md'));
  queue = new QueueStore(path.join(dir, 'queue.json')); denied = [];
  library = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: denied, jobs: Object.values(queue.load().jobs) }) });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('changes only the read projection and restores the same edited Wiki after restriction is removed', () => {
  const stored = library.put(entry('private')); const file = path.join(root, stored.wikiPath!);
  // Includes bytes a schema round trip would lose; the policy must never serialize it.
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('---\n', '---\nunknown: preserve\n').replaceAll('\n', '\r\n'));
  library.rebuildIndex(); const before = bytes();
  expect(library.get('private')).not.toBeNull();
  denied = [source];
  expect(library.list()).toEqual([]); expect(library.get('private', '资料', stored.wikiPath)).toBeNull();
  expect(() => readWikiExport(library, stored.wikiPath!)).toThrow('权限已撤销');
  expect(bytes()).toEqual(before);
  denied = []; // Caller supplies fresh verified permission; no connection-state inference here.
  expect(library.list()).toHaveLength(1); expect(readWikiExport(library, stored.wikiPath!).content).toContain('unknown: preserve\r\n');
  expect(bytes()).toEqual(before);
});

it('restricts original, cache, explicit legacy result, pending version snapshot and descendant Wiki together', () => {
  const old = library.put(entry('old', { source: { type: 'url', value: 'https://example.test/docx/same' } }));
  const snapshot = write(path.join(root, '.sources', 'versions', 'one.md'));
  const cache = write(path.join(root, '资料', '.cache', 'original.md'));
  const image = write(path.join(root, '.sources', 'original.png'));
  const child = library.put(entry('child', { source: { type: 'file', value: snapshot }, versionOf: { wikiPath: old.wikiPath!, revision: digest } }));
  const nextSnapshot = write(path.join(root, '.sources', 'versions', 'two.md'));
  queue.mutate(state => {
    state.jobs.import = job('import', { finalWikiPath: old.wikiPath, parsedSource: { cachePath: cache, convertedBy: 'fixture', sourceHash: digest, parsedAt: stamp },
      originalSource: { cachePath: image, contentHash: digest }, unknown: { preserved: true } });
    state.jobs.next = job('next', { file: nextSnapshot, status: 'pending', wikiVersion: {
      requestId: '00000000-0000-4000-8000-000000000001', parent: { wikiPath: child.wikiPath!, revision: digest },
      sourceMode: 'cache', sourceRevision: digest, contentHash: digest, title: '下一版', tags: [], collection: '资料',
      truncated: false, strippedImages: false, allowTruncation: false, snapshotHash: digest,
    } });
  });
  const before = bytes(); denied = [source];
  expect(library.list()).toEqual([]);
  for (const file of [source, cache, image, snapshot, nextSnapshot, path.join(root, old.wikiPath!), path.join(root, child.wikiPath!)])
    expect(() => library.assertReadablePath(file), file).toThrow('权限已撤销');
  const inventory = new LibraryService(root, { persist: false }).list();
  const projection = projectSourceAccess(root, inventory, { deniedSourceFiles: denied, jobs: Object.values(queue.load().jobs) });
  expect([...projection.jobIds].sort()).toEqual(['import', 'next']); expect(bytes()).toEqual(before);
});

it('does not restrict another account, a similarly named file, a same-title document, or mere links', () => {
  const privateEntry = library.put(entry('private'));
  const other = write(path.join(root, '.sources', 'lark', 'another-account', 'document.md'));
  const publicEntry = library.put(entry('public', { source: { type: 'file', value: other }, links: ['private'] }));
  const similar = library.put(entry('similar', { source: { type: 'file', value: `${source}.another` } }));
  denied = [source];
  expect(library.list().map(e => e.id).sort()).toEqual(['public', 'similar']);
  expect(() => library.assertReadablePath(other)).not.toThrow();
  expect(() => readWikiExport(library, publicEntry.wikiPath!)).not.toThrow();
  expect(library.get('similar', undefined, similar.wikiPath)).not.toBeNull();
  expect(library.linkIndex().has(privateEntry.id)).toBe(false);
  expect(library.linkIndex().get(publicEntry.id)).toEqual({ forward: [], backward: [] });
});

it('never resolves an ambiguous legacy slug just because one physical copy is hidden', () => {
  const first = library.put(entry('duplicate'));
  const otherFile = write(path.join(root, '其他', 'duplicate.md'), fs.readFileSync(path.join(root, first.wikiPath!), 'utf8').replace(source, `${source}.other`));
  library.rebuildIndex(); denied = [source];
  expect(library.get('duplicate')).toBeNull(); expect(library.list()).toHaveLength(1);
  expect(library.get('duplicate', '其他', '其他/duplicate.md')).not.toBeNull();
  expect(library.linkIndex().has('duplicate')).toBe(false);
  expect(() => library.assertReadablePath(otherFile)).not.toThrow();
  const inventory = new LibraryService(root, { persist: false }).list();
  const projection = projectSourceAccess(root, inventory, { deniedSourceFiles: [source], jobs: [job('legacy', { finalEntryId: 'duplicate' })] });
  expect(projection.wikiPaths.has('其他/duplicate.md')).toBe(false);
});

it('uses an unambiguous slug receipt for a legacy URL Wiki without mutating the receipt', () => {
  const old = library.put(entry('legacy', { source: { type: 'url', value: 'https://example.test/docx/token' } }));
  queue.mutate(s => { s.jobs.legacy = job('legacy', { finalEntryId: old.id, extraReceipt: { value: 'old' } }); });
  const before = bytes(); denied = [source];
  expect(library.get(old.id)).toBeNull(); expect(bytes()).toEqual(before);
});

it('keeps source-only and failed-job caches restricted even when no Wiki exists', () => {
  const cache = write(path.join(root, '.cache', 'failed.md'));
  queue.mutate(s => { s.jobs.failed = job('failed', { status: 'dead', parsedSource: { cachePath: cache, convertedBy: 'fixture', sourceHash: digest, parsedAt: stamp } }); });
  denied = [source];
  expect(library.list()).toEqual([]); expect(() => library.assertReadablePath(cache)).toThrow('权限已撤销');
  expect(() => library.assertReadablePath(path.join(root, 'index.json'))).toThrow('权限已撤销');
});

it('canonicalizes aliases and retains restrictions after the original is removed', () => {
  library.put(entry('private'));
  const alias = path.join(dir, 'alias'); fs.symlinkSync(root, alias);
  denied = [path.join(alias, path.relative(root, source))];
  expect(library.list()).toEqual([]); expect(() => library.assertReadablePath(source)).toThrow('权限已撤销');
  fs.unlinkSync(source);
  expect(library.list()).toEqual([]); expect(() => library.assertReadablePath(source)).toThrow('权限已撤销');
});

it('prevents search pins and backlink expansion from recalling restricted content', () => {
  const privateEntry = library.put(entry('private', { content: 'secret-only', links: ['public'] }));
  library.put(entry('public', { source: { type: 'inline' }, links: ['private'], content: 'public-only' }));
  denied = [source]; const assembler = new ContextAssembler(library);
  for (const scope of [undefined, { entryIds: ['private'] }, { wikiPaths: [privateEntry.wikiPath!] }]) {
    const result = assembler.query('needle', 4000, scope);
    expect(result.context).not.toContain('secret-only'); expect(result.referencedEntries).not.toContain('private');
  }
  expect(library.linkIndex().get('public')).toEqual({ forward: [], backward: [] });
});

it('retains physical reuse for recovery so a hidden old Wiki cannot cause regeneration', async () => {
  const old = library.put(entry('private')); const before = fs.readFileSync(path.join(root, old.wikiPath!));
  queue.mutate(s => { s.jobs.retry = job('retry', { status: 'pending', attempts: 0 }); }); denied = [source];
  expect(library.list()).toEqual([]); expect(library.findAllBySource({ type: 'file', value: source })).toHaveLength(1);
  const hydrate = vi.fn(async () => { throw new Error('must never regenerate'); });
  await runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService, concurrency: 1,
    maxAttempts: 1, backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });
  expect(hydrate).not.toHaveBeenCalled(); expect(queue.load().jobs.retry).toMatchObject({ status: 'completed', finalWikiPath: old.wikiPath });
  expect(fs.readFileSync(path.join(root, old.wikiPath!))).toEqual(before); expect(library.list()).toEqual([]);
});

it('fails closed on restriction read errors rather than returning a previously visible cache', () => {
  library.put(entry('private')); let fail = false;
  const reader = new LibraryService(root, { persist: false, sourceAccess: () => { if (fail) throw new Error('receipt unavailable'); return { deniedSourceFiles: [], jobs: [] }; } });
  expect(reader.list()).toHaveLength(1); fail = true;
  expect(() => reader.list()).toThrow('receipt unavailable'); expect(() => reader.get('private')).toThrow('receipt unavailable');
  expect(() => reader.linkIndex()).toThrow('receipt unavailable'); expect(() => reader.assertReadablePath(source)).toThrow('receipt unavailable');
});

it('blocks direct file/index aliases and filters directory names without blocking unrelated files', async () => {
  const privateEntry = library.put(entry('private'));
  const publicEntry = library.put(entry('public', { source: { type: 'inline' } }));
  write(path.join(root, 'index.json'), JSON.stringify(library.list()));
  const alias = path.join(dir, 'alias.md'); fs.symlinkSync(path.join(root, privateEntry.wikiPath!), alias);
  denied = [source];
  for (const file of [source, alias, path.join(root, privateEntry.wikiPath!), path.join(root, 'index.json')])
    await expect(runTool(readFileTool, { path: file })).rejects.toThrow('权限已撤销');
  expect(await runTool(readFileTool, { path: path.join(root, publicEntry.wikiPath!) })).toMatchObject({ ok: true, content: expect.stringContaining('保留正文 public') });
  expect(await runTool(listDirTool, { path: path.join(root, '资料') })).toMatchObject({ entries: [{ name: 'public.md' }] });
});

it('filters source tools and rechecks cached source previews after visibility changes', async () => {
  const cache = write(path.join(root, '资料', '.cache', 'original.md'), 'needle 原文独有词');
  queue.mutate(s => { s.jobs.failed = job('failed', { status: 'dead', sourceTitle: 'needle 标题',
    parsedSource: { cachePath: cache, convertedBy: 'fixture', sourceHash: digest, parsedAt: stamp } }); });
  const savedSelection = listSourceDocuments(library, queue, sourceSafety(context()))[0];
  expect(readSourceDocument(savedSelection, sourceSafety(context()))).toMatchObject({ available: true });
  denied = [source]; const before = bytes();
  expect(await runTool(wikiListTool, {})).toMatchObject({ items: [] });
  expect(await runTool(wikiGrepTool, { patterns: ['needle'] })).toMatchObject({ total_matched: 0, items: [] });
  expect(await runTool(wikiReadSourceTool, { source_job_id: 'failed' })).toMatchObject({ ok: false });
  expect(readSourceDocument(savedSelection, sourceSafety(context()))).toMatchObject({ available: false });
  expect(bytes()).toEqual(before);
});

it('does not return a physical Wiki through an old source-job selection after it is hidden', async () => {
  const old = library.put(entry('private'));
  queue.mutate(s => { s.jobs.original = job('original', { finalWikiPath: old.wikiPath, finalEntryId: old.id }); });
  denied = [source];
  expect(await runTool(wikiReadSourceTool, { source_job_id: 'original' })).toMatchObject({ ok: false });
});

it('handles deep version chains and cycles without recursion, without restricting independent parents', () => {
  const entries: Entry[] = [entry('root', { wikiPath: '资料/root.md' })];
  for (let i = 0; i < 3000; i++) entries.push(entry(`version-${i}`, { wikiPath: `资料/version-${i}.md`,
    source: { type: 'inline' }, versionOf: { wikiPath: i ? `资料/version-${i - 1}.md` : '资料/root.md', revision: digest } }));
  entries.push(entry('cycle', { wikiPath: '资料/cycle.md', source: { type: 'inline' }, versionOf: { wikiPath: '资料/version-2999.md', revision: digest } }));
  const full = projectSourceAccess(root, entries, { deniedSourceFiles: [source], jobs: [] });
  expect(full.wikiPaths.size).toBe(3002);
  entries[1].versionOf = { wikiPath: '资料/cycle.md', revision: digest };
  const childOnly = projectSourceAccess(root, entries, { deniedSourceFiles: [path.join(root, '资料/version-1500.md')], jobs: [] });
  expect(childOnly.wikiPaths.size).toBe(3001); expect(childOnly.wikiPaths.has('资料/root.md')).toBe(false);
});
