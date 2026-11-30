import type { ToolContext } from './index.js';
import type { QueryScope } from '../wiki/assembler.js';
import { QueueStore } from '../wiki/queue/store.js';
import type { QueueJob } from '../wiki/queue/state.js';
import { resolveSourceWiki, listSourceDocuments, type SourceDocument } from '../wiki/sourceDocuments.js';

export function sourceSafety(ctx: ToolContext) {
  return { ...ctx.config, maxPayloadBytes: ctx.config.maxToolPayloadBytes,
    assertReadPath: (file: string) => ctx.library.assertReadablePath(file) };
}

/** Collection/folder union, with explicit Wiki pins as in ContextAssembler.
 * Source job IDs are never treated as Wiki pins or as filesystem permissions. */
export function inRetrievalScope(item: { id?: string; collection: string; subpath?: string; wikiPath?: string; jobId?: string }, scope?: QueryScope): boolean {
  if (!scope?.collections?.length && !scope?.folders?.length && !scope?.wikiPaths?.length && !scope?.sourceJobIds?.length) return true;
  return !!(item.wikiPath && scope.wikiPaths?.includes(item.wikiPath)) || !!(item.jobId && scope.sourceJobIds?.includes(item.jobId)) || !!(item.id && scope.entryIds?.includes(item.id)) || !!scope.collections?.includes(item.collection) ||
    !!scope.folders?.some(folder => item.collection === folder.collection &&
      (item.subpath === folder.subpath || item.subpath?.startsWith(folder.subpath + '/')));
}

export function toolSourceDocuments(ctx: ToolContext, collection?: string): { documents: SourceDocument[]; warning?: string } {
  ctx.signal?.throwIfAborted();
  if (!ctx.config?.queueStatePath) return { documents: [] };
  try {
    const documents = listSourceDocuments(ctx.library, new QueueStore(ctx.config.queueStatePath), sourceSafety(ctx), {
      collection, outputCollection: ctx.config.digestCollection, excludedPaths: ctx.config.outputDir ? [ctx.config.outputDir] : [],
    }).filter(document => inRetrievalScope(document, ctx.scope));
    return { documents };
  } catch {
    return { documents: [], warning: 'Source task records are unreadable. Source-only coverage is incomplete; existing Wikis remain available. Do not regenerate or reset records.' };
  }
}

export function toolSourceWiki(ctx: ToolContext, jobId: string) {
  ctx.signal?.throwIfAborted();
  if (!ctx.config.queueStatePath) return;
  return resolveSourceWiki(ctx.library, new QueueStore(ctx.config.queueStatePath).load().jobs[jobId], ctx.config.digestCollection);
}

/** Per-call read projection: a selected original keeps working after Wiki publication.
 * Never mutate stored/user scope or remove unresolved IDs (which constrain empty results). */
export function resolveRetrievalScope(ctx: ToolContext, scope = ctx.scope): QueryScope | undefined {
  ctx.signal?.throwIfAborted();
  if (!scope?.sourceJobIds?.length || !ctx.config.queueStatePath) return scope;
  let jobs: Record<string, QueueJob>;
  try { jobs = new QueueStore(ctx.config.queueStatePath).load().jobs; }
  catch { return scope; } // Source coverage warnings are reported by toolSourceDocuments.
  const paths = scope.sourceJobIds.flatMap(id => {
    const entry = resolveSourceWiki(ctx.library, jobs[id], ctx.config.digestCollection);
    return entry?.wikiPath ? [entry.wikiPath] : [];
  });
  return paths.length ? { ...scope, wikiPaths: [...new Set([...(scope.wikiPaths ?? []), ...paths])] } : scope;
}
