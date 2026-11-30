import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LibraryService } from '../../src/wiki/library.js';
import type { Entry } from '../../src/wiki/types.js';
import { normalizeLibrarySearch, readEntrySource, searchLibrary, sourceDirectory } from '../src/engine/libraryRead.js';

let dir: string, root: string, library: LibraryService;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-library-read-'));
  root = path.join(dir, 'wiki');
  fs.mkdirSync(root);
  library = new LibraryService(root, { persist: false });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const safety = () => ({ wikiRoot: root, workspaceRoot: root, readOnly: true, maxPayloadBytes: 1024 });
const item = (overrides: Partial<Entry> = {}): Entry => ({ id: 'entry', title: '旧资料', collection: '工作',
  tags: ['保留'], links: [], summary: '', content: '已经整理的正文', updated: '2020-01-01', source: { type: 'inline' }, ...overrides });

describe('source directory projection', () => {
  const config = { wikiRoot: '/profile/wiki', workspaceRoot: '/profile', digestCollection: 'results',
    additionalReadPaths: ['/data'], watchDirs: [{ path: '/data/notes' }] };
  it('identifies the selected collection root without removing real child directories', () => {
    const source = item({ source: { type: 'file', value: '/data/notes/工作/项目/设计/spec.pdf' } });
    expect(sourceDirectory(source, { ...config, watchDirs: [{ path: '/data/notes', collectionFromSubdir: true }] }))
      .toMatchObject({ browseRoot: ['/data/notes', '工作'], browsePath: ['/data/notes', '工作', '项目', '设计'] });
    expect(sourceDirectory(source, { ...config, watchDirs: [{ path: '/data/notes/工作', collection: '工作' }] }))
      .toMatchObject({ browseRoot: ['/data/notes/工作'], browsePath: ['/data/notes/工作', '项目', '设计'] });
    expect(sourceDirectory(item({ collection: '精选', source: source.source }), {
      ...config, watchDirs: [{ path: '/data/notes', collectionFromSubdir: true, subdirAlias: { 工作: '精选' } }],
    }).browseRoot).toEqual(['/data/notes', '工作']);
    expect(sourceDirectory(source, { ...config, watchDirs: [{ path: '/data/notes', collection: '别的集合' }] }).browseRoot).toBeUndefined();
  });
  it('uses the original hierarchy and format, not the Wiki folder or converted cache', () => {
    const entry = item({ subpath: 'internal/category', source: { type: 'file', value: '/data/notes/Projects/spec.pdf', cachePath: '/profile/wiki/.cache/spec.md' } });
    const before = structuredClone(entry);
    expect(sourceDirectory(entry, config)).toEqual({ browsePath: ['/data/notes', 'Projects'], sourcePath: '/data/notes/Projects/spec.pdf', sourceExtension: 'PDF' });
    expect(entry).toEqual(before);
  });
  it('retains missing roots, resolves relative sources and keeps output storage independent', () => {
    expect(sourceDirectory(item({ source: { type: 'file', value: '/offline/volume/old.pdf' } }), config).browsePath).toEqual(['/offline/volume']);
    expect(sourceDirectory(item({ source: { type: 'file', value: 'notes/a.txt' } }), config).browsePath).toEqual(['/profile', 'notes']);
    expect(sourceDirectory(item({ collection: 'results', subpath: 'reports', source: { type: 'file', value: '/data/notes/a.pdf' } }), config)).toEqual({ browsePath: ['reports'] });
    expect(sourceDirectory(item({ subpath: 'manual' }), config)).toEqual({ browsePath: ['manual'] });
  });
  it('does not match prefix siblings or expose managed service binding directories', () => {
    expect(sourceDirectory(item({ source: { type: 'file', value: '/data/notes-old/a.md' } }), config).browsePath).toEqual(['/data', 'notes-old']);
    expect(sourceDirectory(item({ source: { type: 'file', value: '/profile/wiki/.sources/lark/binding/hash.md' } }), config)).toEqual({ browsePath: ['/profile/wiki/.sources/lark'], sourceExtension: 'MD' });
  });
  it('preserves Windows source paths when reading a legacy library on another platform', () => {
    expect(sourceDirectory(item({ source: { type: 'file', value: 'D:\\资料\\工作\\记录.pdf' } }), config)).toEqual({
      browsePath: ['D:\\资料\\工作'], sourcePath: 'D:\\资料\\工作\\记录.pdf', sourceExtension: 'PDF',
    });
  });
});

describe('local source reading and global search', () => {
  it('aggregates the full query scope before paging and supports AND tags without a keyword', () => {
    fs.mkdirSync(path.join(root, '工作'));
    for (let i = 0; i < 106; i++) fs.writeFileSync(path.join(root, '工作', `record-${i}.md`),
      `---\nid: record-${i}\ntitle: 匹配资料 ${i}\ncollection: 工作\ntags: [共同, ${i < 103 ? '专题' : '其他'}]\nsource: {type: inline}\nupdated: '2026-11-11'\n---\n正文`);
    library.invalidate();
    const recent = searchLibrary(library, { query: '', includeOriginals: false }, safety());
    expect(recent.hits).toHaveLength(10);
    expect(recent.tagFacets).toContainEqual({ tag: '共同', count: 106 });
    const first = searchLibrary(library, { query: '', tags: ['共同', '专题'], includeOriginals: false }, safety());
    const second = searchLibrary(library, { query: '', tags: ['共同', '专题'], offset: 100, includeOriginals: false }, safety());
    expect(first).toMatchObject({ total: 103, tagFacets: [{ tag: '共同', count: 103 }, { tag: '专题', count: 103 }, { tag: '其他', count: 0 }] });
    expect(first.hits).toHaveLength(100); expect(second.hits).toHaveLength(3);
    expect(new Set([...first.hits, ...second.hits].map(hit => hit.entry.wikiPath)).size).toBe(103);
    expect(searchLibrary(library, { query: '资料 105', includeOriginals: false }, safety()).tagFacets)
      .toEqual([{ tag: '共同', count: 1 }, { tag: '其他', count: 1 }]);
  });

  it('removes restricted tags from facets while retaining duplicate IDs at different physical paths', () => {
    const source = path.join(root, 'restricted.txt'); fs.writeFileSync(source, '原文');
    const privateEntry = library.putNew(item({ id: 'private', tags: ['受限标签'], source: { type: 'file', value: source } }));
    library.putNew(item({ id: 'duplicate', subpath: 'one', tags: ['公共'] }));
    library.putNew(item({ id: 'duplicate', subpath: 'two', tags: ['公共'] }));
    const privateBytes = fs.readFileSync(path.join(root, privateEntry.wikiPath!));
    const restricted = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: [source], jobs: [] }) });
    const result = searchLibrary(restricted, { query: '', tags: ['公共'], includeOriginals: false }, safety());
    expect(result.total).toBe(2);
    expect(result.tagFacets).toEqual([{ tag: '公共', count: 2 }]);
    expect(new Set(result.hits.map(hit => hit.entry.wikiPath)).size).toBe(2);
    expect(fs.readFileSync(path.join(root, privateEntry.wikiPath!))).toEqual(privateBytes);
  });

  it('validates untrusted filter payloads before searching and preserves the legacy single-tag query', () => {
    expect(normalizeLibrarySearch({ query: '', tag: '旧标签', tags: ['新标签', '旧标签'] }).tags).toEqual(['新标签', '旧标签']);
    for (const patch of [{ tags: [''] }, { tags: ['x'.repeat(501)] }, { tags: Array(51).fill('x') }, { tags: 'wrong' },
      { tags: [1] }, { untagged: true, tags: ['x'] }, { untagged: 'true' }, { offset: -1 }, { offset: 0.5 }, { offset: NaN },
      { offset: '100' }, { includeOriginals: 'true' }, { collection: {} }]) {
      expect(() => normalizeLibrarySearch({ query: '', ...patch } as Parameters<typeof normalizeLibrarySearch>[0])).toThrow();
    }
  });

  it('supports fast search without opening original bodies, with full search still available', () => {
    const source = path.join(root, 'original.txt');
    fs.writeFileSync(source, 'original-only-needle');
    library.putNew(item({ source: { type: 'file', value: source } }));
    const opened = vi.spyOn(fs, 'openSync');
    expect(searchLibrary(library, { query: 'original-only-needle', includeOriginals: false }, safety()).total).toBe(0);
    expect(searchLibrary(library, { query: '整理', includeOriginals: false }, safety()).total).toBe(1);
    expect(opened.mock.calls.some(args => args[0] === source)).toBe(false);
    expect(searchLibrary(library, { query: 'original-only-needle' }, safety()).total).toBe(1);
  });

  it('returns recent entries by collection time and respects filters without rewriting files', () => {
    for (let i = 1; i <= 12; i++) library.putNew(item({ id: `recent-${i}`, ingestedAt: `2026-11-${String(i).padStart(2, '0')}T00:00:00Z`,
      updated: '2020-01-01', collection: i === 12 ? '读书' : '工作' }));
    const recent = searchLibrary(library, { query: '   ', includeOriginals: false }, safety());
    expect(recent.hits[0].entry.id).toBe('recent-12');
    expect(recent.total).toBe(12);
    expect(searchLibrary(library, { query: '', collection: '读书', tag: '保留' }, safety()).total).toBe(1);
    expect(searchLibrary(library, { query: '', tag: '不存在' }, safety()).total).toBe(0);
  });

  it('finds Chinese original-only words and returns the matching physical Wiki without changing it', () => {
    const source = path.join(root, '原文.txt');
    fs.writeFileSync(source, '正文中的独有短语：洗牙记录');
    const entry = library.putNew(item({ source: { type: 'file', value: source } }));
    const file = path.join(root, entry.wikiPath!);
    const before = fs.readFileSync(file);
    const result = searchLibrary(library, { query: '洗牙记录' }, safety());
    expect(result).toMatchObject({ total: 1, hits: [{ matchedIn: 'source', entry: { wikiPath: entry.wikiPath } }] });
    expect(result.hits[0].snippet).toContain('洗牙记录');
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it('searches all collections by default and applies collection, tag and source filters together', () => {
    library.putNew(item());
    library.putNew(item({ id: 'second', collection: '读书', tags: ['阅读'] }));
    expect(searchLibrary(library, { query: '正文' }, safety()).total).toBe(2);
    expect(searchLibrary(library, { query: '正文', collection: '读书', tag: '阅读', sourceType: 'inline' }, safety()).total).toBe(1);
    expect(searchLibrary(library, { query: '正文', collection: '读书', tag: '保留' }, safety()).total).toBe(0);
  });

  it('does not follow unauthorized originals or symlinks, while retaining searchable Wiki content', () => {
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, '不应检出的文字');
    const link = path.join(root, 'link.txt');
    fs.symlinkSync(outside, link);
    library.putNew(item({ source: { type: 'file', value: link } }));
    expect(searchLibrary(library, { query: '不应检出' }, safety())).toMatchObject({ total: 0, sourceUnavailable: 1 });
    expect(searchLibrary(library, { query: '整理' }, safety()).total).toBe(1);
    expect(searchLibrary(library, { query: '不应检出' }, { ...safety(), additionalReadPaths: [dir] }).total).toBe(1);
  });

  it('uses retained sidecar text when the binary original is missing and never decodes raw PDF', () => {
    const cache = path.join(root, 'converted.md');
    fs.writeFileSync(cache, '保留的识别文字');
    expect(readEntrySource(item({ source: { type: 'file', value: '/missing/document.pdf', cachePath: cache } }), safety()))
      .toMatchObject({ available: true, from: 'cache', text: '保留的识别文字' });
    const pdf = path.join(root, 'doc.pdf');
    fs.writeFileSync(pdf, '%PDF fake');
    expect(readEntrySource(item({ source: { type: 'file', value: pdf } }), safety()).available).toBe(false);
  });

  it('limits source previews by bytes without malformed trailing UTF-8 or rewriting files', () => {
    const source = path.join(root, 'large.txt');
    fs.writeFileSync(source, '中文内容');
    expect(readEntrySource(item({ source: { type: 'file', value: source } }), safety(), 4))
      .toMatchObject({ available: true, text: '中', bytesRead: 4, truncated: true });
    fs.writeFileSync(source, Buffer.from([65, 0, 66]));
    expect(readEntrySource(item({ source: { type: 'file', value: source } }), safety()))
      .toMatchObject({ available: false, bytesRead: 3 });
  });

  it('reports partial search coverage and skips transcripts explicitly', () => {
    const source = path.join(root, 'large.txt');
    fs.writeFileSync(source, 'a'.repeat(2 * 1024 * 1024 + 1) + 'tail-word');
    library.putNew(item({ source: { type: 'file', value: source } }));
    expect(searchLibrary(library, { query: 'tail-word' }, safety())).toMatchObject({ total: 0, sourceTruncated: 1 });
    const transcriptDir = path.join(root, 'output/transcripts');
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.writeFileSync(path.join(transcriptDir, 'valid-id.md'), '私人对话记录');
    const filtered = new LibraryService(root, { persist: false, ignoredDirs: [transcriptDir] });
    expect(searchLibrary(filtered, { query: '私人对话' }, safety()).total).toBe(0);
  });
});
