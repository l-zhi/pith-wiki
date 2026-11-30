import { describe, expect, it } from 'vitest';
import { libraryGraph } from '../src/engine/libraryGraph.js';
import type { Entry } from '../../src/wiki/types.js';

const entry = (id: string, wikiPath: string, links: string[] = []): Entry => ({
  id, wikiPath, collection: wikiPath.split('/')[0], title: wikiPath,
  content: '', summary: '', tags: [], links, updated: '', source: { type: 'inline' },
});

describe('physical Wiki graph projection', () => {
  it('keeps duplicate files and their resolvable outgoing links without inventing an ambiguous target', () => {
    const graph = libraryGraph([
      entry('same', 'work/a.md', ['unique']), entry('same', 'work/b.md', ['unique']),
      entry('unique', 'work/unique.md', ['same', 'missing']),
    ]);
    expect(graph.nodes).toHaveLength(3);
    expect(new Set(graph.nodes.map(n => n.id)).size).toBe(3);
    expect(graph.nodes.filter(n => n.entryId === 'same').map(n => n.wikiPath))
      .toEqual(['work/a.md', 'work/b.md']);
    expect(graph.edges).toEqual([
      { source: 'wiki:work/a.md', target: 'unique' },
      { source: 'wiki:work/b.md', target: 'unique' },
    ]);
    expect(graph.nodes.find(n => n.id === 'unique')?.degree).toBe(2);
  });

  it('preserves unique legacy node IDs and deduplicates repeated links', () => {
    const graph = libraryGraph([entry('a', 'work/a.md', ['b', 'b']), entry('b', 'work/b.md')]);
    expect(graph.nodes.map(n => n.id)).toEqual(['a', 'b']);
    expect(graph.edges).toEqual([{ source: 'a', target: 'b' }]);
    expect(graph.nodes.map(n => n.degree)).toEqual([1, 1]);
  });
});
