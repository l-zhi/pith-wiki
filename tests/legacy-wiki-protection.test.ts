import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { ContextAssembler } from '../src/wiki/assembler.js';
import { wikiGetTool } from '../src/tools/wiki_get.js';
import { wikiListTool } from '../src/tools/wiki_list.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { deriveJobId } from '../src/wiki/queue/state.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import { processJob } from '../src/wiki/queue/processJob.js';
import { wikiIngestTool } from '../src/tools/wiki_ingest.js';
import type { HydrationService } from '../src/wiki/hydration.js';
import type { ToolContext } from '../src/tools/index.js';

let tmp: string, root: string, source: string, file: string, library: LibraryService;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-legacy-protection-'));
  root = path.join(tmp, 'wiki');
  source = path.join(tmp, 'source.md');
  file = path.join(root, '工作', '深层', 'existing.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(source, '原文已变化');
  // Intentionally retain exact user formatting and unknown frontmatter fields.
  fs.writeFileSync(file, `---\nid: existing\ntitle: 人工修改的标题\nsummary: 旧摘要\ntags: [旧标签]\nlinks: []\nsource:\n  type: file\n  value: ${JSON.stringify(source)}\nupdated: 2020-01-02\ncustom: {keep: true}\n---\n\n# 旧 Wiki\n\n人工保留的  双空格。\n`);
  library = new LibraryService(root, { persist: false });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
const hash = (p: string) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

describe('legacy Wiki preservation through real ingest entry points', () => {
  it('inventories physical Wiki and sidecar bytes, duplicates and invalid files without creating an index', () => {
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'existing.md'), fs.readFileSync(file));
    fs.writeFileSync(path.join(other, 'broken.md'), '---\nbroken: [\n---\nretain');
    fs.mkdirSync(path.join(other, '.cache'));
    const sidecar = path.join(other, '.cache', 'source.md');
    fs.writeFileSync(sidecar, 'the only remaining readable original');
    const reader = new LibraryService(root); // Persistence is enabled; inspect must still be read-only.
    const before = hash(file);
    const report = reader.inspect();
    expect(report.files).toHaveLength(4);
    expect(report.files.find(f => f.kind === 'sidecar')?.sha256).toBe(hash(sidecar));
    expect(report.issues.map(i => i.code).sort()).toEqual(['duplicate-id', 'invalid']);
    expect(reader.inspect()).toEqual(report);
    reader.flushIndex();
    expect(fs.existsSync(path.join(root, 'index.json'))).toBe(false);
    expect(hash(file)).toBe(before);
  });

  it.each(['pending', 'running'] as const)('reconciles legacy force=true %s jobs without hydration, including missing originals', async status => {
    const before = hash(file);
    fs.unlinkSync(source);
    const store = new QueueStore(path.join(tmp, 'queue.json'));
    const id = deriveJobId(source, 'another-collection');
    store.mutate(s => { s.jobs[id] = {
      id, file: source, collection: 'another-collection', force: true, status,
      attempts: 2, enqueuedAt: new Date(0).toISOString(),
    }; });
    const hydrate = vi.fn().mockRejectedValue(new Error('must not call a model'));
    await runQueue({ store, library, hydrator: { hydrate } as unknown as HydrationService,
      concurrency: 1, maxAttempts: 3, backoffMs: [1], logDir: path.join(tmp, 'logs'),
      signal: new AbortController().signal, log: () => {} });
    expect(hydrate).not.toHaveBeenCalled();
    expect(store.load().jobs[id]).toMatchObject({ status: 'completed', finalEntryId: 'existing', attempts: 2 });
    expect(hash(file)).toBe(before);
    expect(library.list()).toHaveLength(1);
  });

  it('finds prior sources even when another legacy file has the same ID', () => {
    fs.mkdirSync(path.join(root, 'other'));
    fs.writeFileSync(path.join(root, 'other', 'existing.md'), fs.readFileSync(file, 'utf8').replace(source, path.join(tmp, 'different.md')));
    expect(library.findBySource({ type: 'file', value: source })?.title).toBe('人工修改的标题');
  });

  it('reuses a source through wiki_ingest before any model call, regardless of destination collection', async () => {
    const before = hash(file);
    const hydrate = vi.fn();
    const ctx = { library, hydrator: { hydrate }, config: { readOnly: false } } as unknown as ToolContext;
    const result = await wikiIngestTool.handler({ collection: 'new', raw_content: 'new text', source_type: 'file', source_value: source, auto_link: true }, ctx);
    expect(result).toMatchObject({ ok: true, reused: true, id: 'existing', collection: '工作' });
    expect(hydrate).not.toHaveBeenCalled();
    expect(hash(file)).toBe(before);
  });

  it('explicit regeneration saves a separate Wiki and retains all original bytes', async () => {
    const before = hash(file);
    const previous = library.get('existing')!;
    const hydrate = vi.fn().mockResolvedValue({ ...previous, title: '新版', content: '新版正文' });
    const result = await processJob(source, { collection: '工作', subpath: '深层', force: true,
      library, hydrator: { hydrate } as unknown as HydrationService,
      existingEntries: [previous], existingPaths: new Set([source]), claimedIds: new Set(['existing']) });
    expect(result).toMatchObject({ status: 'ok', id: 'existing-2' });
    expect(hash(file)).toBe(before);
    expect(library.get('existing-2')?.content).toBe('新版正文');
  });

  it('generated IDs cannot overwrite an unparseable existing file', () => {
    const bad = path.join(root, '工作', 'broken.md');
    fs.writeFileSync(bad, '---\ninvalid: [\n---\nDo not repair me.');
    const before = hash(bad);
    const generated = library.putNew({ ...library.get('existing')!, id: 'broken', subpath: undefined });
    expect(generated.id).toBe('broken-2');
    expect(hash(bad)).toBe(before);
  });
});

describe('legacy file identity and index freshness', () => {
  it('keeps duplicate IDs in the same directory, resolves by physical path and refuses ambiguous writes', () => {
    const second = path.join(path.dirname(file), 'another-name.md');
    fs.writeFileSync(second, fs.readFileSync(file, 'utf8').replace('人工修改的标题', '另一份标题'));
    const before = [hash(file), hash(second)];
    const entries = library.list();
    expect(entries).toHaveLength(2);
    expect(library.get('existing')).toBeNull();
    expect(library.get('existing', '工作')).toBeNull();
    expect(library.get('existing', '工作', '工作/深层/another-name.md')?.title).toBe('另一份标题');
    expect(library.get('existing', 'other', '工作/深层/another-name.md')).toBeNull();
    expect(() => library.put({ ...entries[0], content: 'must not overwrite' })).toThrow(/ambiguous/);
    expect([hash(file), hash(second)]).toEqual(before);
  });

  it('persists both duplicates without inventing a link target or dropping one on restart', () => {
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'existing.md'), fs.readFileSync(file));
    fs.writeFileSync(path.join(other, 'referrer.md'), '---\nlinks: [existing]\n---\nReference');
    const reader = new LibraryService(root);
    expect(reader.list()).toHaveLength(3);
    expect(reader.get('existing', '工作')?.wikiPath).toBe('工作/深层/existing.md');
    expect(reader.linkIndex().has('existing')).toBe(false);
    expect(reader.linkIndex().get('referrer')?.forward).toEqual([]);
    reader.flushIndex();
    const restarted = new LibraryService(root);
    expect(restarted.list()).toHaveLength(3);
    expect(restarted.get('existing', 'other')?.wikiPath).toBe('other/existing.md');
    restarted.flushIndex();
  });

  it('reads a moved or renamed Wiki at its actual location without rewriting stale frontmatter', () => {
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('id: existing', 'id: existing\ncollection: old\nsubpath: outdated'));
    const renamed = path.join(path.dirname(file), 'renamed.md');
    fs.renameSync(file, renamed);
    const before = hash(renamed);
    const entry = library.get('existing', '工作');
    expect(entry).toMatchObject({ subpath: '深层', wikiPath: '工作/深层/renamed.md' });
    expect(library.get('existing', 'old')).toBeNull();
    expect(() => library.put({ ...entry!, content: 'edit' })).toThrow(/legacy Wiki path/);
    const generated = library.putNew({ ...entry!, content: 'new version' });
    expect(generated.id).toBe('existing-2');
    expect(generated.wikiPath).toBe('工作/深层/existing-2.md');
    expect(hash(renamed)).toBe(before);
    expect(fs.readFileSync(path.join(root, generated.wikiPath!), 'utf8')).not.toContain('wikiPath:');
  });

  it('refreshes in-place edits even with restored mtime and unchanged directory timestamps', () => {
    const reader = new LibraryService(root);
    expect(reader.get('existing')?.content).toContain('双空格');
    reader.flushIndex();
    const fileStat = fs.statSync(file);
    const dirStat = fs.statSync(path.dirname(file));
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('双空格', '新内容'));
    fs.utimesSync(file, fileStat.atime, fileStat.mtime);
    fs.utimesSync(path.dirname(file), dirStat.atime, dirStat.mtime);
    expect(reader.refreshIfStale()).toBe(true);
    expect(reader.get('existing')?.content).toContain('新内容');
    expect(reader.refreshIfStale()).toBe(false);
    reader.flushIndex();
    const restarted = new LibraryService(root);
    expect(restarted.get('existing')?.content).toContain('新内容');
    restarted.flushIndex();
  });

  it('does not stamp stale cached content with a newer disk fingerprint during delayed flush', () => {
    const reader = new LibraryService(root);
    reader.list();
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('旧摘要', '外部更新的摘要'));
    reader.flushIndex();
    const restarted = new LibraryService(root);
    expect(restarted.get('existing')?.summary).toBe('外部更新的摘要');
    restarted.flushIndex();
  });

  it('ignores transcript and sidecar changes when refreshing Wiki entries', () => {
    const ignored = path.join(root, '工作', 'transcripts');
    const sidecars = path.join(root, '工作', '.cache');
    fs.mkdirSync(ignored);
    fs.mkdirSync(sidecars);
    const reader = new LibraryService(root, { persist: false, ignoredDirs: [ignored] });
    reader.list();
    fs.writeFileSync(path.join(ignored, 'valid-id.md'), 'transcript');
    fs.writeFileSync(path.join(sidecars, 'original.md'), 'source cache');
    expect(reader.refreshIfStale()).toBe(false);
    expect(reader.list()).toHaveLength(1);
  });

  it('generated files do not replace dangling symlinks', () => {
    const link = path.join(root, '工作', 'generated.md');
    fs.symlinkSync(path.join(tmp, 'missing-target'), link);
    const result = library.putNew({ ...library.get('existing')!, id: 'generated', subpath: undefined });
    expect(result.id).toBe('generated-2');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });
});


describe('duplicate Wiki retrieval', () => {
  it('retrieves both matching files and lets tools resolve the chosen physical reference', async () => {
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'existing.md'), fs.readFileSync(file, 'utf8').replace('人工修改的标题', '第二份独立资料'));
    const assembler = new ContextAssembler(library);
    const result = assembler.query('旧摘要', 4000);
    expect(result.references).toHaveLength(2);
    expect(new Set(result.references.map(e => e.wikiPath)).size).toBe(2);
    expect(result.context).toContain('第二份独立资料');
    expect(result.context).toContain('人工修改的标题');
    expect(assembler.query('旧摘要', 4000, { collections: ['other'] }).references)
      .toMatchObject([{ collection: 'other', wikiPath: 'other/existing.md' }]);
    const ctx = { library } as unknown as ToolContext;
    expect(await wikiGetTool.handler({ id: 'existing' }, ctx)).toMatchObject({ ok: false });
    expect(await wikiGetTool.handler({ id: 'existing', wiki_path: 'other/existing.md' }, ctx))
      .toMatchObject({ ok: true, entry: { title: '第二份独立资料' } });
    expect(await wikiListTool.handler({ limit: 50 }, ctx)).toMatchObject({
      total_matched: 2, items: expect.arrayContaining([
        expect.objectContaining({ wiki_path: 'other/existing.md' }),
        expect.objectContaining({ wiki_path: '工作/深层/existing.md' }),
      ]),
    });
  });
});
