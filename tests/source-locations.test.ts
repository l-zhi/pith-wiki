import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { previewSourceLocation, confirmSourceLocation } from '../src/wiki/sourceLocations.js';
import { readEntrySource } from '../src/wiki/sourceRead.js';
import { processJob } from '../src/wiki/queue/processJob.js';
import type { HydrationService } from '../src/wiki/hydration.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { createBackup, restoreBackupCopy } from '../src/maintenance/backup.js';
import { wikiReadSourceTool } from '../src/tools/wiki_read_source.js';
import type { ToolContext } from '../src/tools/index.js';

let dir: string, root: string, old: string, target: string, wiki: string, original: Buffer, library: LibraryService;
const safety = () => ({ workspaceRoot: dir, wikiRoot: root, readOnly: false, maxPayloadBytes: 1024 });
const makeWiki = (rel: string, source: string) => {
  const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\r\nid: old\r\ntitle: 人工标题\r\ntags: [保留]\r\ncustom: keep\r\nsource:\r\n  type: file\r\n  value: ${JSON.stringify(source)}\r\n---\r\n旧正文  \r\n`);
  return file;
};
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-locations-')));
  root = path.join(dir, 'wiki'); old = path.join(dir, 'old.md'); target = path.join(dir, 'moved.md');
  fs.writeFileSync(old, '旧原文'); wiki = makeWiki('work/legacy.md', old); original = fs.readFileSync(wiki);
  library = new LibraryService(root, { persist: false });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
function move() {
  fs.renameSync(old, target);
  const preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  confirmSourceLocation(library, { wikiPath: preview.wikiPath, target: preview.to, revision: preview.revision }, safety());
  return preview;
}

it('confirms a renamed original, preserves old Wiki bytes, and reopens through a fresh index and service', async () => {
  const other = makeWiki('archive/another.md', old); const otherBytes = fs.readFileSync(other);
  move();
  const fresh = new LibraryService(root, { persist: false });
  expect(fresh.list().map(entry => entry.source.value)).toEqual([target, target]);
  expect(fresh.findAllBySource({ type: 'file', value: target })).toHaveLength(2);
  expect(fresh.findAllBySource({ type: 'file', value: old })).toHaveLength(2);
  expect(readEntrySource(fresh.get('old', 'work', 'work/legacy.md')!, safety())).toMatchObject({ available: true, text: '旧原文' });
  expect(await wikiReadSourceTool.handler({ id: 'old', collection: 'work', wiki_path: 'work/legacy.md', quote: '旧原文' },
    { library: fresh, config: { ...safety(), maxToolPayloadBytes: 1024 } } as unknown as ToolContext))
    .toMatchObject({ ok: true, content: '旧原文', source_path: target, source_anchor: { quote: '旧原文' } });
  const hydrate = vi.fn();
  expect(await processJob(target, { collection: 'new', force: false, library: fresh,
    hydrator: { hydrate } as unknown as HydrationService, existingEntries: [], existingPaths: new Set(), claimedIds: new Set() }))
    .toMatchObject({ status: 'skipped', attempts: 0 });
  expect(hydrate).not.toHaveBeenCalled();
  expect(fs.readFileSync(wiki)).toEqual(original); expect(fs.readFileSync(other)).toEqual(otherBytes);
  expect(fs.readFileSync(target, 'utf8')).toBe('旧原文'); expect(fs.existsSync(old)).toBe(false);
});

it('does not write a preview and never treats a still-existing original plus identical copy as a move', () => {
  fs.copyFileSync(old, target);
  expect(() => previewSourceLocation(library, 'work/legacy.md', target, safety())).toThrow('仍有文件');
  fs.unlinkSync(old);
  const preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  expect(preview.from).toBe(old); expect(fs.existsSync(path.join(root, '.source-locations.json'))).toBe(false);
  expect(library.get('old')!.source.value).toBe(old); expect(fs.readFileSync(wiki)).toEqual(original);
});

it('reuses confirmed results in a real persisted watcher queue without another model call', async () => {
  move();
  const store = new QueueStore(path.join(dir, 'queue.json'));
  enqueueFromWatch(store, target, 'new-collection', 'add');
  const hydrate = vi.fn().mockRejectedValue(new Error('must not hydrate'));
  await runQueue({ store, library: new LibraryService(root, { persist: false }), hydrator: { hydrate } as unknown as HydrationService,
    concurrency: 1, maxAttempts: 3, backoffMs: [1], logDir: path.join(dir, 'logs'),
    signal: new AbortController().signal, log: () => {} });
  expect(hydrate).not.toHaveBeenCalled();
  expect(Object.values(new QueueStore(store.path).load().jobs)).toMatchObject([{ status: 'completed', finalWikiPath: 'work/legacy.md', finalEntryId: 'old', attempts: 0 }]);
  expect(fs.readFileSync(wiki)).toEqual(original);
});

it('rejects stale target bytes, Wiki edits, and concurrent location updates', () => {
  fs.renameSync(old, target);
  let preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  fs.writeFileSync(target, 'changed');
  expect(() => confirmSourceLocation(library, { wikiPath: preview.wikiPath, target, revision: preview.revision }, safety())).toThrow('已变化');
  preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  fs.appendFileSync(wiki, 'manual edit');
  expect(() => confirmSourceLocation(library, { wikiPath: preview.wikiPath, target, revision: preview.revision }, safety())).toThrow('已变化');
  preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  fs.writeFileSync(path.join(root, '.source-locations.json'), JSON.stringify({ version: 1, locations: {} }));
  expect(() => confirmSourceLocation(library, { wikiPath: preview.wikiPath, target, revision: preview.revision }, safety())).toThrow('已变化');
});

it('does not broaden read authorization or accept symlinks, managed copies, other formats or directories', () => {
  fs.renameSync(old, target);
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-source-outside-')));
  try {
    const privateFile = path.join(outside, 'source.md'); fs.writeFileSync(privateFile, 'outside');
    const link = path.join(dir, 'link.md'); fs.symlinkSync(target, link);
    const different = path.join(dir, 'source.txt'); fs.writeFileSync(different, 'other');
    const folder = path.join(dir, 'folder.md'); fs.mkdirSync(folder);
    for (const bad of [privateFile, link, different, folder, wiki])
      expect(() => previewSourceLocation(library, 'work/legacy.md', bad, safety())).toThrow();
    expect(fs.existsSync(path.join(root, '.source-locations.json'))).toBe(false);
    const granted = { ...safety(), additionalReadPaths: [outside] };
    const preview = previewSourceLocation(library, 'work/legacy.md', privateFile, granted);
    confirmSourceLocation(library, { wikiPath: preview.wikiPath, target: privateFile, revision: preview.revision }, granted);
    expect(readEntrySource(library.get('old')!, granted)).toMatchObject({ available: true, text: 'outside' });
    expect(readEntrySource(library.get('old')!, safety()).available).toBe(false);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

it('refuses read-only confirmation and a target already associated with another Wiki', () => {
  fs.renameSync(old, target);
  const preview = previewSourceLocation(library, 'work/legacy.md', target, safety());
  expect(() => confirmSourceLocation(library, { wikiPath: preview.wikiPath, target, revision: preview.revision }, { ...safety(), readOnly: true })).toThrow('只读');
  makeWiki('other/taken.md', target); library.invalidate();
  expect(() => previewSourceLocation(library, 'work/legacy.md', target, safety())).toThrow('已关联');
});

it('supports another confirmed rename without chains, and keeps the original serialized source in index.json', () => {
  move();
  const next = path.join(dir, 'again.md'); fs.renameSync(target, next);
  const preview = previewSourceLocation(library, 'work/legacy.md', next, safety());
  expect(preview.from).toBe(target);
  confirmSourceLocation(library, { wikiPath: preview.wikiPath, target: next, revision: preview.revision }, safety());
  const data = JSON.parse(fs.readFileSync(path.join(root, '.source-locations.json'), 'utf8'));
  expect(Object.keys(data.locations)).toEqual([old]); expect(data.locations[old].target).toBe(next);
  const persistent = new LibraryService(root); expect(persistent.get('old')!.source.value).toBe(next); persistent.flushIndex();
  expect(JSON.parse(fs.readFileSync(path.join(root, 'index.json'), 'utf8')).entries[0].source.value).toBe(old);
  expect(new LibraryService(root, { persist: false }).get('old')!.source.value).toBe(next);
  expect(fs.readFileSync(wiki)).toEqual(original);
});

it('keeps Wiki readable but blocks ingestion when location metadata is malformed or symlinked', async () => {
  move(); const ledger = path.join(root, '.source-locations.json'); fs.writeFileSync(ledger, '{broken');
  expect(library.get('old')!.content).toBe('旧正文');
  expect(() => library.findAllBySource({ type: 'file', value: target })).toThrow();
  fs.unlinkSync(ledger); fs.symlinkSync(target, ledger);
  expect(library.get('old')!.content).toBe('旧正文');
  expect(() => previewSourceLocation(library, 'work/legacy.md', target, safety())).toThrow();
  expect(fs.readFileSync(target, 'utf8')).toBe('旧原文'); expect(fs.readFileSync(wiki)).toEqual(original);
});

it('includes location metadata in existing backup/restore and resolves it without rewriting restored Wiki files', async () => {
  move();
  const backup = path.join(dir, 'backup'), restored = path.join(dir, 'restored');
  const ledger = fs.readFileSync(path.join(root, '.source-locations.json'));
  await createBackup([root], backup); await restoreBackupCopy(backup, restored);
  const copy = path.join(restored, 'data/root-0');
  expect(fs.readFileSync(path.join(copy, '.source-locations.json'))).toEqual(ledger);
  expect(fs.readFileSync(path.join(copy, 'work/legacy.md'))).toEqual(original);
  const recovered = new LibraryService(copy, { persist: false });
  expect(recovered.get('old')!.source.value).toBe(target);
  expect(readEntrySource(recovered.get('old')!, { ...safety(), wikiRoot: copy })).toMatchObject({ available: true, text: '旧原文' });
});

it('preserves and continues reading the original retained conversion text after confirming a location', () => {
  const cache = path.join(root, 'work/.cache/original.md'); fs.mkdirSync(path.dirname(cache), { recursive: true });
  const bytes = Buffer.from('保留的原文文本\r\n'); fs.writeFileSync(cache, bytes);
  fs.writeFileSync(wiki, original.toString().replace('  type: file', `  cachePath: ${JSON.stringify(cache)}\r\n  type: file`));
  const before = fs.readFileSync(wiki);
  move();
  expect(readEntrySource(library.get('old')!, safety())).toMatchObject({ available: true, from: 'cache', text: bytes.toString() });
  expect(fs.readFileSync(cache)).toEqual(bytes); expect(fs.readFileSync(wiki)).toEqual(before);
});

it('does not require the old volume to remain accessible after confirming a new location', () => {
  move();
  const realpath = fs.realpathSync.bind(fs);
  vi.spyOn(fs, 'realpathSync').mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === old) throw Object.assign(new Error('old volume unavailable'), { code: 'EACCES' });
    return (realpath as (...args: unknown[]) => string)(file, ...args);
  }) as typeof fs.realpathSync);
  const fresh = new LibraryService(root, { persist: false });
  expect(readEntrySource(fresh.get('old')!, safety())).toMatchObject({ available: true, text: '旧原文' });
  const next = path.join(dir, 'third.md'); fs.renameSync(target, next);
  const preview = previewSourceLocation(fresh, 'work/legacy.md', next, safety());
  confirmSourceLocation(fresh, { wikiPath: preview.wikiPath, target: next, revision: preview.revision }, safety());
  expect(fresh.get('old')!.source.value).toBe(next);
});
