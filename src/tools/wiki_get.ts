import { z } from 'zod';
import type { ToolDef } from './index.js';
import { resolveRetrievalScope, inRetrievalScope } from './wikiSources.js';

const params = z.object({
  id: z.string().describe('The wiki entry id (kebab-case ASCII or CJK characters).'),
  collection: z.string().optional(),
  wiki_path: z.string().optional().describe('Physical Wiki path returned by wiki_list or wiki_query; use to disambiguate duplicate IDs.'),
});

export const wikiGetTool: ToolDef<typeof params> = {
  name: 'wiki_get',
  description: 'Fetch a wiki entry by id. Returns frontmatter + Markdown body.',
  parameters: params,
  handler: async (args, ctx) => {
    ctx.signal?.throwIfAborted();
    ctx.library.refreshIfStale();
    const scope = resolveRetrievalScope(ctx);
    const entry = ctx.library.get(args.id, args.collection, args.wiki_path);
    if (!entry || !inRetrievalScope(entry, scope)) return { ok: false, error: `Entry not found, outside current scope, or ambiguous: ${args.id}; use wiki_list and provide wiki_path` };
    const backlinks = ctx.library.linkIndex().get(entry.id)?.backward ?? [];
    return { ok: true, entry, backlinks };
  },
};
