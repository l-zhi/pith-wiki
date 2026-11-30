import fs from 'node:fs';
import { z } from 'zod';
import { resolveSafePath } from './safety.js';
import type { ToolDef } from './index.js';
import type { Entry } from '../wiki/types.js';
import type { SourceDocument } from '../wiki/sourceDocuments.js';
import { readEntrySource } from '../wiki/sourceRead.js';
import { locateSourceQuote } from '../wiki/sourceAnchor.js';
import { resolveRetrievalScope, toolSourceWiki, inRetrievalScope, sourceSafety, toolSourceDocuments } from './wikiSources.js';

const params = z.object({
  id: z.string().optional().describe('Wiki entry id. Provide either id or source_job_id, never both.'),
  source_job_id: z.string().optional().describe('Source task identity returned by wiki_list/wiki_grep for an original with no Wiki. This is not a Wiki id.'),
  collection: z.string().optional(),
  wiki_path: z.string().optional().describe('Physical Wiki path returned by wiki_list/wiki_query to disambiguate a Wiki id. Not used with source_job_id.'),
  quote: z.string().optional().describe('Optional exact original-text quote, 1–512 characters, previously read in this source. Must occur exactly once in this bounded preview. Returns a version-checked source_anchor for opening the passage; do not invent quotes or page numbers.'),
  page: z.number().optional().describe('Optional 1-based physical PDF page from the returned pages map, used with quote to disambiguate repeated text on different pages. Legacy sources may not have page information. Does not fetch beyond the bounded preview.'),
});

/** Read one authorized local source; never regenerate a missing sidecar or Wiki. */
export const wikiReadSourceTool: ToolDef<typeof params> = {
  name: 'wiki_read_source',
  description: 'Read bounded original text behind a Wiki (id, optional wiki_path) or an admitted source with no Wiki (source_job_id from wiki_list/wiki_grep). Prefer the preserved converter text for PDFs and other binary formats. Returns truncated/bytes_read so partial coverage is explicit. No remote fetch, parsing, model call or retry is triggered. A missing original or sidecar does not authorize regenerating or deleting an existing Wiki.',
  parameters: params,
  handler: async ({ id, source_job_id, collection, wiki_path, quote, page }, ctx) => {
    ctx.signal?.throwIfAborted();
    if (quote !== undefined && (!quote.trim() || quote.length > 512)) return { ok: false, error: 'quote must contain 1–512 characters of exact original text.' };
    if (page !== undefined && (!Number.isSafeInteger(page) || page < 1 || quote === undefined)) return { ok: false, error: 'page must be a positive integer and requires quote.' };
    if (Boolean(id) === Boolean(source_job_id) || source_job_id && wiki_path)
      return { ok: false, error: 'Provide either a Wiki id (and optional wiki_path) or source_job_id, never both.' };
    ctx.library.refreshIfStale();
    const scope = resolveRetrievalScope(ctx);
    let entry: Entry | SourceDocument | undefined;
    if (source_job_id) {
      const sources = toolSourceDocuments(ctx, collection);
      if (sources.warning) return { ok: false, error: sources.warning };
      entry = sources.documents.find(document => document.jobId === source_job_id);
      // The selected source may have become a real Wiki since the search.
      if (!entry) {
        const candidate = toolSourceWiki(ctx, source_job_id);
        if (candidate && (!collection || candidate.collection === collection) && inRetrievalScope(candidate, scope)) entry = candidate;
      }
    } else {
      entry = ctx.library.get(id!, collection, wiki_path) ?? undefined;
      if (entry && !inRetrievalScope(entry, scope)) entry = undefined;
    }
    if (!entry) return { ok: false, error: `Source or entry not found, outside current scope, or ambiguous. Use wiki_list to select it again.` };
    if (entry.source.type !== 'file' || !entry.source.value && !entry.source.cachePath)
      return { ok: false, error: `source.type=${entry.source.type} — no readable source file. Existing Wiki content remains available via wiki_get.` };

    const cachePath = entry.source.cachePath;
    const readPath = cachePath ?? entry.source.value!;
    const safety = sourceSafety(ctx);
    let safe: string;
    try { safe = resolveSafePath(readPath, 'read', safety); }
    catch { return { ok: false, error: 'Source path is outside the read sandbox. Explicit read authorization is required.' }; }
    let bytes: number;
    try {
      const stat = fs.statSync(safe);
      if (!stat.isFile()) return { ok: false, error: 'Source path is not a regular file.' };
      bytes = stat.size;
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      return { ok: false, error: (missing ? cachePath ? 'Cache sidecar missing.' : 'Source file no longer exists.' : 'Source file is unreadable.') +
        ' Preserve the existing Wiki and source records. Do not re-ingest automatically.' };
    }
    const preview = readEntrySource(entry, safety, ctx.config.maxToolPayloadBytes);
    if (!preview.available) return { ok: false, error: preview.reason ?? 'No readable source text.' };
    const anchor = quote === undefined ? undefined : locateSourceQuote(preview, quote, page);
    ctx.signal?.throwIfAborted();
    return { ok: true,
      ...('id' in entry ? { id: entry.id, wiki_path: entry.wikiPath } : {}),
      ...(source_job_id ? { source_job_id } : {}),
      ...('status' in entry ? { status: entry.status, wiki_generated: false, processing: entry.processing } : {}),
      title: entry.title, collection: entry.collection, source_path: entry.source.value, cache_path: cachePath,
      read_from: preview.from, converted_by: entry.source.convertedBy, bytes, bytes_read: preview.bytesRead,
      truncated: preview.truncated, content: preview.text,
      ...(preview.pages ? { pages: preview.pages } : {}),
      ...(anchor ? { source_anchor: anchor } : quote !== undefined ? { anchor_warning: 'Quote was not found uniquely in the requested preview/page, or verified page information is unavailable. No passage locator was created; use a longer unique quote and only page numbers from the returned pages map.' } : {}) };
  },
};
