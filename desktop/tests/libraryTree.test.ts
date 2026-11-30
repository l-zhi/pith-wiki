/**
 * 中栏文件夹浏览器分组逻辑单测（src/renderer/src/libraryTree.ts）。
 * 关注段级前缀匹配、子树计数、直属条目分离。
 */
import { describe, expect, it } from 'vitest';
import { browserPath, collectionBrowseRoot, folderEntries, folderView, sortOutputReports, type FolderRow } from '../src/renderer/src/libraryTree';
import { collectTagFacets, matchesTagFilter } from '../src/shared/libraryTagFilters';
import type { EntrySummary } from '../src/shared/protocol';

function e(id: string, subpath?: string): EntrySummary {
  return { id, collection: 'work', subpath, title: id, summary: '', tags: [], sourceType: 'inline', updated: '' };
}

const entries: EntrySummary[] = [
  e('root-a'), // 集合根
  e('root-b'),
  e('q1-note', '2024/q1'),
  e('q2-note', '2024/q2'),
  e('q1-deep', '2024/q1/detail'),
  e('sibling', '20240'), // 与 '2024' 同前缀但不同段
  e('old', '2023'),
];

/** 文件夹按名→计数比对（与排序无关）。 */
const asMap = (fs: FolderRow[]) => Object.fromEntries(fs.map((f) => [f.name, f.count]));

describe('output report dates', () => {
  it('orders content dates descending, falling back to legacy titles and filenames, without mutating rows', () => {
    const rows = [
      { ...e('old'), title: '2026-08-17 日报', updated: '2026-11-26' },
      { ...e('metadata'), title: '2026-11-26 生成的日报', date: '2026-11-24' },
      { ...e('filename'), wikiPath: 'output/日报/2026-11-25.md' },
      { ...e('newest'), title: '2026年11月26日 日报', updated: '1天' },
      { ...e('same-day'), title: '日报 2026-11-25' },
      { ...e('invalid'), date: '2026-02-30', title: '没有日期' },
      e('undated'),
    ];
    const before = structuredClone(rows);
    expect(sortOutputReports(rows).map(row => row.id)).toEqual(['newest', 'filename', 'same-day', 'metadata', 'old', 'invalid', 'undated']);
    expect(rows).toEqual(before);
  });
});

describe('folderView', () => {
  it('filters the whole source subtree, keeping duplicate IDs and excluding similarly named siblings', () => {
    const base = ['/sources/work'];
    const rows: EntrySummary[] = [
      { ...e('same', 'internal/a'), wikiPath: 'work/a.md', browseRoot: base, browsePath: [...base, '2024'], tags: ['AI', 'AI', '开发'] },
      { ...e('same', 'internal/b'), wikiPath: 'work/b.md', browseRoot: base, browsePath: [...base, '2024', '项目'], tags: ['AI', '开发'] },
      { ...e('sibling'), browseRoot: base, browsePath: [...base, '20240'], tags: ['AI', '开发', '其他'] },
      { ...e('source'), sourceJobId: 'pending', browseRoot: base, browsePath: [...base, '2024', '项目'], tags: [] },
      { ...e('outside'), browseRoot: base, browsePath: base, tags: ['其他'] },
    ];
    const before = structuredClone(rows);
    const subtree = folderEntries(rows, ['2024']);
    expect(subtree.map(row => row.id)).toEqual(['same', 'same', 'source']);
    const matches = subtree.filter(row => matchesTagFilter(row.tags, ['AI', '开发'], false));
    expect(matches.map(row => row.wikiPath)).toEqual(['work/a.md', 'work/b.md']);
    expect(collectTagFacets(subtree, ['AI'], false)).toEqual({ tagFacets: [
      { tag: 'AI', count: 2 }, { tag: '开发', count: 2 },
    ], untaggedCount: 1 });
    expect(subtree.filter(row => matchesTagFilter(row.tags, [], true)).map(row => row.id)).toEqual(['source']);
    expect(folderView(rows, ['2024']).folders).toEqual([{ name: '项目', segment: '项目', count: 2 }]);
    expect(rows).toEqual(before);
  });

  it('does not conflate identical folder labels on separate source roots', () => {
    const rows = [
      { ...e('first'), browsePath: ['/disk-a/notes', 'project'], tags: ['A'] },
      { ...e('second'), browsePath: ['/disk-b/notes', 'project'], tags: ['B'] },
    ];
    expect(folderEntries(rows, ['/disk-a/notes']).map(row => row.id)).toEqual(['first']);
    expect(collectTagFacets(folderEntries(rows, ['/disk-a/notes']), [], false).tagFacets).toEqual([{ tag: 'A', count: 1 }]);
  });

  it('opens legacy engine rows at the selected collection children without a redundant source root', () => {
    const rows = [
      { ...e('one'), collection: '工作', browsePath: ['/data/荔枝知识库', '工作', 'opensic'] },
      { ...e('two'), collection: '工作', browsePath: ['/data/荔枝知识库', '工作', '京东', '项目'] },
      { ...e('three'), collection: '工作', browsePath: ['/data/荔枝知识库', '工作', '阿里'] },
      { ...e('direct'), collection: '工作', browsePath: ['/data/荔枝知识库', '工作'] },
    ];
    expect(folderView(rows, []).folders.map(folder => folder.name)).toEqual(['opensic', '京东', '阿里']);
    expect(folderView(rows, []).atLevel.map(entry => entry.id)).toEqual(['direct']);
    expect(folderView(rows, ['京东']).folders.map(folder => folder.name)).toEqual(['项目']);
    expect(browserPath(rows[1], collectionBrowseRoot(rows))).toEqual(['京东', '项目']);
    const secondRoot = { ...rows[0], id: 'another', browsePath: ['/another/荔枝知识库', '工作', 'opensic'] };
    expect(folderView([...rows, secondRoot], []).folders).toHaveLength(2);
  });
  it('opens at the collection directory with direct files and nested folders, preserving reader navigation', () => {
    const root = ['/data/荔枝知识库', '精选文章'];
    const direct = { ...e('direct'), browseRoot: root, browsePath: root };
    const child = { ...e('child'), browseRoot: root, browsePath: [...root, '专题'] };
    const deep = { ...e('deep'), browseRoot: root, browsePath: [...root, '专题', '设计'] };
    const rows = [direct, child, deep];
    expect(folderView(rows, [])).toEqual({ folders: [{ name: '专题', segment: '专题', count: 2 }], atLevel: [direct] });
    expect(folderView(rows, ['专题'])).toEqual({ folders: [{ name: '设计', segment: '设计', count: 1 }], atLevel: [child] });
    expect(folderView(rows, ['专题', '设计']).atLevel).toEqual([deep]);
    expect(browserPath(deep, collectionBrowseRoot(rows))).toEqual(['专题', '设计']);
    const other = { ...direct, id: 'other', browseRoot: ['/other/精选文章'], browsePath: ['/other/精选文章'] };
    expect(folderView([...rows, other], []).folders).toHaveLength(2);
    expect(browserPath(deep, collectionBrowseRoot([...rows, other]))).toEqual(deep.browsePath);
  });
  it('keeps same-named source roots distinct and permits folders beside direct files', () => {
    const first = { ...e('a', 'internal'), browsePath: ['/disk-a/notes'] };
    const nested = { ...e('b', 'other'), browsePath: ['/disk-a/notes', 'project'] };
    const second = { ...e('c'), browsePath: ['/disk-b/notes'] };
    expect(folderView([first, nested, second], []).folders).toEqual([
      { name: '/disk-a/notes', segment: '/disk-a/notes', count: 2 },
      { name: '/disk-b/notes', segment: '/disk-b/notes', count: 1 },
    ]);
    expect(folderView([first, nested, second], ['/disk-a/notes'])).toEqual({
      folders: [{ name: 'project', segment: 'project', count: 1 }], atLevel: [first],
    });
  });
  it('根层：直属条目 + 一级子目录（子树计数含更深层）', () => {
    const { folders, atLevel } = folderView(entries, []);
    expect(atLevel.map((x) => x.id)).toEqual(['root-a', 'root-b']);
    expect(asMap(folders)).toEqual({ '2024': 3, '20240': 1, '2023': 1 }); // 2024 子树 = q1-note+q2-note+q1-deep
    // 按名排序
    expect(folders.map((f) => f.name)).toEqual([...folders.map((f) => f.name)].sort((a, b) => a.localeCompare(b)));
  });

  it('钻入 2024：段级匹配不误吞 20240；此层无直属条目', () => {
    const { folders, atLevel } = folderView(entries, ['2024']);
    expect(atLevel).toEqual([]); // 没有 subpath 恰好 = '2024'
    expect(asMap(folders)).toEqual({ q1: 2, q2: 1 }); // q1 含 q1-note + q1-deep
  });

  it('钻入 2024/q1：直属 q1-note，子目录 detail', () => {
    const { folders, atLevel } = folderView(entries, ['2024', 'q1']);
    expect(atLevel.map((x) => x.id)).toEqual(['q1-note']);
    expect(asMap(folders)).toEqual({ detail: 1 });
  });

  it('钻到最深层：只剩直属条目', () => {
    const { folders, atLevel } = folderView(entries, ['2024', 'q1', 'detail']);
    expect(atLevel.map((x) => x.id)).toEqual(['q1-deep']);
    expect(folders).toEqual([]);
  });

  it('不存在的目录路径：两组皆空', () => {
    expect(folderView(entries, ['nope'])).toEqual({ folders: [], atLevel: [] });
  });
});
