import fs from 'node:fs';
import path from 'node:path';
import type { LibraryService } from './library.js';
import type { QueueStore } from './queue/store.js';
import type { QueueJob } from './queue/state.js';
import type { Source } from './types.js';
import { resolveSafePath, type SafetyOptions } from '../tools/safety.js';
import { readEntrySource } from './sourceRead.js';
import { SourceAccessDeniedError } from './sourceAccess.js';

/** A read projection of admitted source files. No synthetic Wiki is persisted. */
export interface SourceDocument {
  jobId: string; collection: string; subpath?: string; title: string;
  processing?: 'source' | 'wiki';
  status: QueueJob['status']; enqueuedAt: string; updated: string; source: Source;
}
function canonical(file: string, base: string) {
  const absolute = path.resolve(base, file);
  let current = absolute; const tail: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...tail); }
    catch {
      const parent = path.dirname(current); if (parent === current) return absolute;
      tail.unshift(path.basename(current)); current = parent;
    }
  }
}

/** A retained source selection can resolve to its published Wiki without changing either.
 * Receipts must match the source; absent or ambiguous legacy matches never guess a result. */
export function resolveSourceWiki(library: LibraryService, job: QueueJob | undefined, outputCollection?: string,
  findBySource = (source: Source) => library.findAllBySource(source)) {
  if (!job?.file || job.scheduled || job.wikiVersion || job.collection === outputCollection) return;
  try { library.assertReadablePath(job.file); }
  catch (error) { if (error instanceof SourceAccessDeniedError) return; throw error; }
  const candidates = findBySource({ type: 'file', value: job.file }).filter(entry =>
    entry.collection !== outputCollection &&
    (!job.finalWikiPath || entry.wikiPath === job.finalWikiPath) &&
    (!job.finalEntryId || entry.id === job.finalEntryId));
  const entry = candidates.length === 1 ? candidates[0] : undefined;
  return entry ? library.get(entry.id, entry.collection, entry.wikiPath) ?? undefined : undefined;
}

export function listSourceDocuments(library: LibraryService, queue: QueueStore, safety: SafetyOptions,
  options: { collection?: string; outputCollection?: string; excludedPaths?: string[] } = {}): SourceDocument[] {
  library.refreshIfStale();
  const entries = library.list();
  const identify = (file: string) => safety.sourceIdentity?.(file) ?? canonical(file, safety.workspaceRoot);
  const registeredSources = new Set(entries.filter(e => e.source.type === 'file' && e.source.value)
    .map(e => identify(e.source.value!)));
  const excluded = (options.excludedPaths ?? []).map(p => identify(p));
  const seen = new Set<string>(); const result: SourceDocument[] = [];
  let sourceLookup: ReturnType<LibraryService['createSourceLookup']> | undefined;
  const findBySource = (source: Source) => (sourceLookup ??= library.createSourceLookup())(source);
  for (const job of Object.values(queue.load().jobs)) {
    if (!job.file || job.scheduled || job.wikiVersion || job.collection === options.outputCollection ||
        options.collection && job.collection !== options.collection) continue;
    if (!library.acceptsWikiPath([job.collection, job.subpath, 'source.md'].filter(Boolean).join('/'))) continue;
    const file = identify(job.file);
    try { library.assertReadablePath(file); }
    catch (error) { if (error instanceof SourceAccessDeniedError) continue; throw error; }
    if (registeredSources.has(file) || (job.finalWikiPath || job.finalEntryId) && resolveSourceWiki(library, job, options.outputCollection, findBySource) ||
        excluded.some(root => file === root || file.startsWith(root + path.sep))) continue;
    // Duplicate queue rows for one physical source in one collection do not
    // create duplicate documents; unrelated same-content files stay separate.
    const key = JSON.stringify([file, job.collection]); if (seen.has(key)) continue;
    const source: Source = { type: 'file', value: job.file,
      ...(job.originalSource ? { original: job.originalSource } : {}),
      ...(job.parsedSource ? { cachePath: job.parsedSource.cachePath, convertedBy: job.parsedSource.convertedBy,
        convertedVersion: job.parsedSource.convertedVersion } : {}) };
    try {
      const readable = resolveSafePath(source.cachePath ?? source.original?.cachePath ?? file, 'read', safety);
      if (excluded.some(root => identify(readable) === root || identify(readable).startsWith(root + path.sep))) continue;
    } catch {
      // In a recovery copy, a missing original remains a saved queue record.
      // Keep its metadata visible; the reader still refuses access to the old path.
      if (!safety.sourceIdentity) continue;
    }
    seen.add(key);
    result.push({ jobId: job.id, collection: job.collection, subpath: job.subpath,
      processing: job.processing,
      title: job.sourceTitle || path.basename(job.file), status: job.status,
      enqueuedAt: job.enqueuedAt, updated: job.parsedSource?.parsedAt ?? job.enqueuedAt, source });
  }
  return result.sort((a, b) => b.updated.localeCompare(a.updated) || a.jobId.localeCompare(b.jobId));
}

export function readSourceDocument(document: SourceDocument, safety: SafetyOptions, maxBytes?: number) {
  return readEntrySource(document, safety, maxBytes);
}

export function searchSourceDocuments(documents: SourceDocument[], query: string, safety: SafetyOptions, includeOriginals = true,
  maxHits = query.trim() ? 100 : 10) {
  const needle = query.trim().toLocaleLowerCase();
  const hits: { document: SourceDocument; snippet: string; score: number }[] = [];
  let sourceUnavailable = 0, sourceTruncated = 0, remaining = 16 * 1024 * 1024;
  if (!needle) return { hits: [...documents].sort((a, b) => b.enqueuedAt.localeCompare(a.enqueuedAt)).slice(0, maxHits)
    .map(document => ({ document, snippet: '', score: 0 })), total: documents.length, sourceUnavailable, sourceTruncated };
  for (const document of documents) {
    const titleMatch = document.title.toLocaleLowerCase().includes(needle);
    let body = document.title, position = titleMatch ? body.toLocaleLowerCase().indexOf(needle) : -1;
    if (!titleMatch) {
      if (!includeOriginals) continue;
      if (remaining <= 0) { sourceTruncated++; continue; }
      const preview = readSourceDocument(document, safety, Math.min(2 * 1024 * 1024, remaining));
      remaining -= preview.bytesRead;
      if (!preview.available) { sourceUnavailable++; continue; }
      if (preview.truncated) sourceTruncated++;
      body = preview.text; position = body.toLocaleLowerCase().indexOf(needle);
    }
    if (position < 0) continue;
    const start = Math.max(0, position - 50);
    hits.push({ document, score: titleMatch ? 3 : 1,
      snippet: (start ? '…' : '') + body.slice(start, position + needle.length + 110).replace(/\s+/g, ' ') });
  }
  hits.sort((a, b) => b.score - a.score || b.document.enqueuedAt.localeCompare(a.document.enqueuedAt));
  return { hits: hits.slice(0, maxHits), total: hits.length, sourceUnavailable, sourceTruncated };
}
