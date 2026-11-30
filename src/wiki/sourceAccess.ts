import path from 'node:path';
import { realPathClimbing } from '../tools/safety.js';
import { isValidSubpath, type Entry } from './types.js';
import type { QueueJob } from './queue/state.js';
import { z } from 'zod';
import type { QueueStore } from './queue/store.js';
import { importedSourceFile, SourceImportError } from './sourceImport.js';

// Stored on the existing imported QueueJob, not in a parallel permission store.
// The format discriminator leaves unrelated legacy metadata untouched.
export const SourceAccessReceiptSchema = z.object({ format: z.literal('pith-source-access'), version: z.literal(1),
  provider: z.literal('lark'), binding: z.string().regex(/^[a-f0-9]{64}$/),
  documentId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/),
  state: z.enum(['allowed', 'denied']), checkedAt: z.string().datetime(), observationId: z.string().uuid(),
}).strict();

/** Read persisted observations independently of current connection status.
 * A corrupt/unsupported receipt must not silently lift a previous restriction. */
export function sourceAccessFromQueue(wikiRoot: string, queue: QueueStore): SourceAccessInput {
  const jobs = Object.values(queue.load().jobs), deniedSourceFiles: string[] = [];
  for (const job of jobs) {
    const value = job.pithSourceAccess;
    if (!value || typeof value !== 'object' || !('format' in value) || value.format !== 'pith-source-access') continue;
    const parsed = SourceAccessReceiptSchema.safeParse(value);
    if (!parsed.success) throw new SourceImportError('invalid_access_receipt');
    const receipt = parsed.data;
    const expected = importedSourceFile(wikiRoot, receipt.provider, receipt.binding, receipt.documentId);
    if (job.scheduled || job.wikiVersion || job.file !== expected) throw new SourceImportError('invalid_access_binding');
    if (receipt.state === 'denied') deniedSourceFiles.push(expected);
  }
  return { deniedSourceFiles: [...new Set(deniedSourceFiles)], jobs };
}

/** A per-read projection, not a permission store. Callers supply only confirmed
 * denials for exact imported source files; connection status is not evidence. */
export interface SourceAccessInput {
  deniedSourceFiles: readonly string[];
  jobs: readonly QueueJob[];
  /** Lazy, read-only projection of existing JSONL and successful write receipts. */
  sessions?: () => Iterable<SessionSourceAccess>;
  /** Raw aggregate files/trees that may contain several sources (queue, logs,
   * transcripts). Structured services still apply their own per-item checks. */
  privatePaths?: readonly string[];
}

export interface SessionSourceAccess {
  id: string; file: string; references: readonly SourceReference[]; outputs: readonly string[];
  unverifiable?: boolean;
  /** Missing bytes/unknown records may conceal output destinations too. */
  incomplete?: boolean;
}

/** Existing provenance carried by a tool result or a scoped context. */
export interface SourceReference {
  id?: string; collection?: string; wikiPath?: string; sourceJobId?: string; path?: string; sessionId?: string;
}

export class SourceAccessDeniedError extends Error {
  constructor() { super('资料的来源访问权限已撤销，文件已保留。'); this.name = 'SourceAccessDeniedError'; }
}

export function isPrivateSourcePath(file: string, roots: ReadonlySet<string>): boolean {
  for (const root of roots) {
    const relative = path.relative(root, file);
    if (!relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) return true;
  }
  return false;
}

export function projectSourceAccess(root: string, entries: readonly Entry[], input: SourceAccessInput) {
  const files = new Set<string>();
  const wikiPaths = new Set<string>();
  const jobIds = new Set<string>();
  const sessionIds = new Set<string>();
  const knownSessionIds = input.sessions ? new Set<string>() : undefined;
  const privatePaths = new Set<string>();
  const resolved = new Map<string, string>();
  const canonical = (file: string) => {
    if (!path.isAbsolute(file) || file.includes('\0')) throw new Error('Invalid source access path');
    if (!resolved.has(file)) resolved.set(file, realPathClimbing(file));
    return resolved.get(file)!;
  };
  const wikiFile = (relative: string) => {
    if (!relative || !isValidSubpath(relative) || !relative.includes('/'))
      throw new Error('Invalid source access Wiki path');
    return canonical(path.join(root, relative));
  };
  for (const file of input.deniedSourceFiles) files.add(canonical(file));
  if (!files.size) return { files, wikiPaths, jobIds, sessionIds, knownSessionIds, privatePaths };
  privatePaths.add(canonical(path.join(root, 'index.json')));
  for (const file of input.privatePaths ?? []) privatePaths.add(canonical(file));
  const sessionNode = (id: string) => {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid source access session');
    return `\0session:${id}`;
  };
  const referencedSessions = new Set<string>();
  const session = (id: string) => { referencedSessions.add(id); return sessionNode(id); };

  // Propagate along recorded derivation/copy edges only. A link or equal title
  // does not imply shared content. Version relations are one-way: restricting
  // a child must not restrict an independent parent or sibling version.
  const edges = new Map<string, Set<string>>();
  const add = (from: string, to: string) => {
    let targets = edges.get(from);
    if (!targets) edges.set(from, targets = new Set());
    targets.add(to);
  };
  const entryFiles = new Map<string, string>();
  const entriesById = new Map<string, Entry[]>();
  const uniqueIds = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (!entry.wikiPath) continue;
    const file = wikiFile(entry.wikiPath);
    entryFiles.set(entry.wikiPath, file);
    entriesById.set(entry.id, [...(entriesById.get(entry.id) ?? []), entry]);
    let matches = uniqueIds.get(entry.id);
    if (!matches) uniqueIds.set(entry.id, matches = new Set());
    matches.add(file);
    const sources = [entry.source.type === 'file' ? entry.source.value : undefined,
      entry.source.cachePath, entry.source.original?.cachePath].filter((s): s is string => !!s).map(canonical);
    for (const source of sources) {
      if (isPrivateSourcePath(source, privatePaths)) files.add(source);
      add(source, file);
    }
    // A restricted Wiki's retained copies must not remain available via raw paths.
    for (const source of sources) add(file, source);
    if (entry.versionOf) add(wikiFile(entry.versionOf.wikiPath), file);
    if (input.sessions && entry.sourceSessionId) add(session(entry.sourceSessionId), file);
  }
  const jobFiles = new Map<string, string[]>();
  for (const job of input.jobs) {
    const source = job.file ? canonical(job.file) : undefined;
    if (source && isPrivateSourcePath(source, privatePaths)) files.add(source);
    const copies = [job.parsedSource?.cachePath, job.originalSource?.cachePath]
      .filter((s): s is string => !!s).map(canonical);
    // Old slug-only receipts are usable only when physically unambiguous in the
    // complete inventory, never after applying the visibility filter.
    let result = job.finalWikiPath ? wikiFile(job.finalWikiPath) : undefined;
    if (!result && job.finalEntryId) {
      const matches = uniqueIds.get(job.finalEntryId);
      if (matches?.size === 1) result = [...matches][0];
    }
    const paths = [...(source ? [source] : []), ...copies, ...(result ? [result] : [])];
    if (input.sessions && job.sessionId) {
      const node = session(job.sessionId);
      for (const file of paths) add(node, file);
      paths.push(node);
    }
    jobFiles.set(job.id, paths);
    if (source) {
      for (const copy of copies) { add(source, copy); add(copy, source); }
      if (result) add(source, result);
      if (job.wikiVersion) add(wikiFile(job.wikiVersion.parent.wikiPath), source);
    }
  }
  if (input.sessions) {
    const seen = knownSessionIds!;
    for (const record of input.sessions()) {
      if (record.incomplete) throw new Error('会话来源记录不完整，暂时无法核验资料权限；原文件已保留。');
      seen.add(record.id);
      const node = session(record.id), file = canonical(record.file);
      // All retained revisions belong to the same conversation. This is a
      // conservative access relation, not an authorship or byte-version claim.
      add(node, file); add(file, node);
      for (const output of record.outputs) add(node, canonical(output));
      if (record.unverifiable) files.add(node);
      for (const ref of record.references) {
        const sources: string[] = [];
        if (ref.path) sources.push(canonical(ref.path));
        if (ref.wikiPath) {
          sources.push(wikiFile(ref.wikiPath));
          if (!entryFiles.has(ref.wikiPath)) files.add(node);
        }
        else if (ref.id) sources.push(...(entriesById.get(ref.id) ?? []).filter(entry =>
          (!ref.collection || entry.collection === ref.collection)).flatMap(entry => entry.wikiPath ? [wikiFile(entry.wikiPath)] : []));
        if (ref.sourceJobId) sources.push(...(jobFiles.get(ref.sourceJobId) ?? []));
        if (ref.sessionId) sources.push(session(ref.sessionId));
        // An explicit reference whose identity has disappeared cannot be treated
        // as an independently readable source while restrictions are active.
        if (!sources.length && (ref.id || ref.wikiPath || ref.sourceJobId || ref.sessionId)) files.add(node);
        for (const source of sources) {
          if (!source.startsWith('\0') && isPrivateSourcePath(source, privatePaths)) files.add(node);
          add(source, node);
        }
      }
    }
    for (const id of referencedSessions) if (!seen.has(id)) files.add(sessionNode(id));
  }
  // Linear work over file identities/edges; handles cycles and arbitrary version
  // depth without recursion or repeatedly walking the entire library.
  const pending = [...files];
  for (let i = 0; i < pending.length; i++) {
    for (const next of edges.get(pending[i]) ?? []) {
      if (!files.has(next)) { files.add(next); pending.push(next); }
    }
  }
  for (const [wikiPath, file] of entryFiles) if (files.has(file)) wikiPaths.add(wikiPath);
  for (const [id, paths] of jobFiles) if (paths.some(file => files.has(file))) jobIds.add(id);
  for (const id of referencedSessions) if (files.delete(sessionNode(id))) sessionIds.add(id);
  return { files, wikiPaths, jobIds, sessionIds, knownSessionIds, privatePaths };
}
