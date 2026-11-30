import type { Entry } from '@core/wiki/types.js';
import type { GraphDTO } from '../shared/protocol.js';

/** A view of existing files, not a second graph store. Ambiguous slug targets have no edge. */
export function libraryGraph(entries: Entry[]): GraphDTO {
  const byId = new Map<string, Entry[]>();
  for (const entry of entries) byId.set(entry.id, [...(byId.get(entry.id) ?? []), entry]);
  const key = (entry: Entry): string => byId.get(entry.id)!.length === 1
    ? entry.id
    : `wiki:${entry.wikiPath ?? JSON.stringify([entry.collection, entry.subpath, entry.id])}`;
  const nodes = entries.map(entry => ({
    id: key(entry), entryId: entry.id, wikiPath: entry.wikiPath,
    collection: entry.collection, title: entry.title, degree: 0,
  }));
  const nodeByKey = new Map(nodes.map(node => [node.id, node]));
  const edges: GraphDTO['edges'] = [];
  for (const entry of entries) {
    for (const targetId of new Set(entry.links)) {
      const candidates = byId.get(targetId);
      if (candidates?.length !== 1) continue;
      const source = key(entry), target = key(candidates[0]);
      edges.push({ source, target });
      nodeByKey.get(source)!.degree++;
      nodeByKey.get(target)!.degree++;
    }
  }
  return { nodes, edges };
}
