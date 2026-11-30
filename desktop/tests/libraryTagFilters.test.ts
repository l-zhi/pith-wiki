import { describe, expect, it } from 'vitest';
import { collectTagFacets, matchesTagFilter } from '../src/shared/libraryTagFilters.js';

describe('contextual tag facets', () => {
  const entries = [{ tags: ['AI', 'AI', '工具'] }, { tags: ['AI', '工具', '开发'] },
    { tags: ['AI'] }, { tags: ['阅读'] }, { tags: [] }];

  it('counts each document once and intersects every selected exact tag', () => {
    expect(collectTagFacets(entries, ['AI'], false)).toEqual({
      tagFacets: [{ tag: 'AI', count: 3 }, { tag: '工具', count: 2 }, { tag: '开发', count: 1 }, { tag: '阅读', count: 0 }],
      untaggedCount: 1,
    });
    expect(entries.filter(entry => matchesTagFilter(entry.tags, ['AI', '开发'], false))).toEqual([entries[1]]);
    expect(matchesTagFilter(['ai', ' AI'], ['AI'], false)).toBe(false);
  });

  it('offers untagged as an exclusive alternative and keeps named tags available when switching back', () => {
    expect(entries.filter(entry => matchesTagFilter(entry.tags, [], true))).toEqual([entries[4]]);
    expect(collectTagFacets(entries, [], true)).toEqual(collectTagFacets(entries, [], false));
    expect(collectTagFacets(entries, ['missing'], false).tagFacets.every(facet => facet.count === 0)).toBe(true);
  });

  it('does not mutate saved tag arrays or conflate equal-titled physical records', () => {
    const first = { tags: ['共同'] }, second = { tags: ['共同'] };
    const before = structuredClone(entries);
    collectTagFacets(entries, ['AI'], false);
    expect(entries).toEqual(before);
    expect(collectTagFacets([first, second], [], false).tagFacets).toEqual([{ tag: '共同', count: 2 }]);
  });
});
