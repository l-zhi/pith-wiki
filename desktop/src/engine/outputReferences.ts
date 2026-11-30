import fs from 'node:fs';
import path from 'node:path';
import type { LibraryService } from '@core/wiki/library.js';
import type { Entry } from '@core/wiki/types.js';
import type { SourceDocument } from '@core/wiki/sourceDocuments.js';
import { parseSourceAnchor } from '@core/wiki/sourceAnchor.js';
import type { EntryRefDTO } from '../shared/protocol.js';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => typeof value === 'string' && value && !value.includes('\0') ? value : undefined;
const parse = (value: unknown): unknown => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return undefined; } };
const identity = (file: string, root: string) => {
  const absolute = path.resolve(root, file);
  try { return fs.realpathSync(absolute); } catch { return absolute; }
};

export interface SuccessfulOutputRead { name: string; args: Record<string, unknown>; result: Record<string, unknown> }

/** Only paired successful tool reads. A historical write associates the reads
 * before that write in the same user turn, never a later unrelated question.
 * Explicit summary origins without a write receipt refer to the source session;
 * they do not prove which sentence or current file version used each source. */
export function outputReferenceReads(messages: readonly unknown[], file: string, relation: 'summary' | 'write', workspaceRoot: string): {
  reads: SuccessfulOutputRead[]; scope: 'output' | 'session';
} {
  const counts = new Map<string, number>();
  for (const message of messages) if (object(message) && message.role === 'assistant' && Array.isArray(message.tool_calls))
    for (const call of message.tool_calls) if (object(call) && typeof call.id === 'string') counts.set(call.id, (counts.get(call.id) ?? 0) + 1);
  const pending = new Map<string, { name: string; args: Record<string, unknown> }>();
  let turn: SuccessfulOutputRead[] = [];
  const all: SuccessfulOutputRead[] = [], matched: SuccessfulOutputRead[] = [];
  let matchedWrite = false;
  const target = identity(file, workspaceRoot);
  for (const message of messages) {
    if (!object(message)) continue;
    if (message.role === 'user') { pending.clear(); turn = []; }
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (!object(call) || typeof call.id !== 'string' || counts.get(call.id) !== 1 || !object(call.function) || typeof call.function.name !== 'string') continue;
        const args = parse(call.function.arguments);
        if (object(args)) pending.set(call.id, { name: call.function.name, args });
      }
    }
    if (message.role !== 'tool' || typeof message.tool_call_id !== 'string') continue;
    const call = pending.get(message.tool_call_id); pending.delete(message.tool_call_id);
    const result = parse(message.content);
    if (!call || message.isError === true || !object(result) || result.ok !== true) continue;
    if (call.name === 'write_file') {
      const written = text(result.path);
      if (written && path.isAbsolute(written) && identity(written, workspaceRoot) === target) {
        matchedWrite = true; matched.push(...turn);
      }
    } else {
      const read = { ...call, result }; turn.push(read); all.push(read);
    }
  }
  return { reads: matchedWrite ? matched : relation === 'summary' ? all : [], scope: matchedWrite ? 'output' : 'session' };
}

export interface OutputReferenceCandidate {
  id?: string; collection?: string; wikiPath?: string; sourceJobId?: string; path?: string;
  sourceAnchor?: EntryRefDTO['sourceAnchor'];
}

/** Browsing catalogues and generic HTTP results are not citations. */
export function outputReferenceCandidates(reads: readonly SuccessfulOutputRead[]): OutputReferenceCandidate[] {
  const candidates: OutputReferenceCandidate[] = [];
  const add = (value: unknown, anchor = false) => {
    if (!object(value)) return;
    const candidate: OutputReferenceCandidate = { id: text(value.id), collection: text(value.collection),
      wikiPath: text(value.wiki_path) ?? text(value.wikiPath), sourceJobId: text(value.source_job_id) ?? text(value.sourceJobId),
      ...(anchor ? { sourceAnchor: parseSourceAnchor(value.source_anchor) } : {}) };
    if (candidate.id || candidate.wikiPath || candidate.sourceJobId) candidates.push(candidate);
  };
  for (const read of reads) {
    if (read.name === 'wiki_get') add(read.result.entry);
    else if (read.name === 'wiki_read_source') add(read.result, true);
    else if (read.name === 'wiki_query' && Array.isArray(read.result.references)) read.result.references.forEach(value => add(value));
    else if (read.name === 'read_file') {
      // The returned path is the actual successful read; never infer from prose
      // or a failed request, and only resolve it to admitted local documents.
      const file = text(read.result.path); if (file) candidates.push({ path: file });
    }
  }
  return candidates;
}

/** Resolve again at display time, so stale or restricted historical titles do
 * not leak. Physical identity wins; old ambiguous slugs never pick the first. */
export function resolveOutputReferences(candidates: readonly OutputReferenceCandidate[], library: LibraryService,
  sources: readonly SourceDocument[], workspaceRoot: string, outputFile: string,
  sourceWiki: (jobId: string) => Entry | undefined = () => undefined): { references: EntryRefDTO[]; incomplete: boolean } {
  const entries = library.list();
  const wikiRoot = library.getWikiRoot();
  const output = identity(outputFile, workspaceRoot);
  const byWikiPath = new Map(entries.filter(entry => entry.wikiPath).map(entry => [identity(entry.wikiPath!, wikiRoot), entry]));
  const references = new Map<string, EntryRefDTO>();
  let incomplete = false;
  let bySource: ReturnType<LibraryService['createSourceLookup']> | undefined;
  const sourcePaths = (source: Entry['source']) => [source.type === 'file' ? source.value : undefined, source.cachePath, source.original?.cachePath]
    .filter((file): file is string => !!file).map(file => identity(file, workspaceRoot));
  for (const candidate of candidates) {
    let entry: Entry | undefined, source: SourceDocument | undefined;
    try {
      library.assertReadableReferences(() => [{ ...candidate,
        ...(candidate.path ? { path: identity(candidate.path, workspaceRoot) } : {}) }]);
      if (candidate.sourceJobId) {
        source = sources.find(item => item.jobId === candidate.sourceJobId && (!candidate.collection || item.collection === candidate.collection));
        if (!source) entry = sourceWiki(candidate.sourceJobId);
      } else if (candidate.wikiPath) {
        entry = byWikiPath.get(identity(candidate.wikiPath, wikiRoot));
      } else if (candidate.id) {
        entry = library.get(candidate.id, candidate.collection) ?? undefined;
      } else if (candidate.path) {
        const file = identity(candidate.path, workspaceRoot);
        library.assertReadablePath(file);
        entry = byWikiPath.get(file);
        if (!entry) {
          const originals = (bySource ??= library.createSourceLookup())({ type: 'file', value: file });
          const cached = entries.filter(item => sourcePaths(item.source).includes(file));
          const matches = new Map([...originals, ...cached].map(item => [item.wikiPath, item]));
          const sourceMatches = sources.filter(item => sourcePaths(item.source).includes(file));
          if (matches.size + sourceMatches.length === 1) {
            entry = [...matches.values()][0]; source = sourceMatches[0];
          }
        }
      }
      if (entry) library.assertReadableEntry(entry);
      if (source) library.assertReadableSource(source.source);
    } catch { incomplete = true; continue; }
    if (!entry && !source) { incomplete = true; continue; }
    if (entry?.wikiPath && identity(entry.wikiPath, wikiRoot) === output) continue;
    const ref: EntryRefDTO = source ? { id: source.jobId, title: source.title, collection: source.collection, sourceJobId: source.jobId }
      : { id: entry!.id, title: entry!.title, collection: entry!.collection, wikiPath: entry!.wikiPath };
    if (candidate.sourceAnchor) ref.sourceAnchor = candidate.sourceAnchor;
    const key = ref.sourceJobId ? `source:${ref.sourceJobId}` : `wiki:${ref.wikiPath ?? `${ref.collection}/${ref.id}`}`;
    if (ref.sourceAnchor) {
      references.delete(key);
      references.set(`${key}:passage:${ref.sourceAnchor.revision}:${ref.sourceAnchor.start}:${ref.sourceAnchor.end}`, ref);
    } else if (![...references.keys()].some(item => item.startsWith(`${key}:passage:`))) references.set(key, ref);
  }
  if (references.size > 100) incomplete = true;
  return { references: [...references.values()].slice(0, 100), incomplete };
}
