export type TagFacet = { tag: string; count: number };

/** Exact, effective tags only. Browsing never normalizes or rewrites saved labels. */
export function matchesTagFilter(tags: readonly string[], selectedTags: readonly string[], untagged: boolean): boolean {
  return untagged ? tags.length === 0 : selectedTags.every(tag => tags.includes(tag));
}

/** Count documents, not repeated labels, before any result-page limit.
 * Untagged is an exclusive alternative to named tags; selecting either replaces
 * the other. Its count and the tags shown while it is active reflect that switch.
 */
export function collectTagFacets(entries: readonly { tags: readonly string[] }[], selectedTags: readonly string[], untagged: boolean): {
  tagFacets: TagFacet[]; untaggedCount: number;
} {
  const base = new Map<string, number>(), matching = new Map<string, number>();
  let untaggedCount = 0;
  for (const entry of entries) {
    if (!entry.tags.length) untaggedCount++;
    const matches = untagged || matchesTagFilter(entry.tags, selectedTags, false);
    for (const tag of new Set(entry.tags)) {
      base.set(tag, (base.get(tag) ?? 0) + 1);
      if (matches) matching.set(tag, (matching.get(tag) ?? 0) + 1);
    }
  }
  return {
    tagFacets: [...base].sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b))
      .map(([tag]) => ({ tag, count: matching.get(tag) ?? 0 })),
    untaggedCount,
  };
}
