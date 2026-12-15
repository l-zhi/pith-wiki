import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { LibraryService } from './library.js';
import type { Entry } from './types.js';
import type { QueueStore } from './queue/store.js';
import { deriveJobId, pushEvent, WikiVersionJobSchema } from './queue/state.js';
import type { WikiVersionJob } from './queue/state.js';

export type SourceImportResult = {
  status: 'queued' | 'reused' | 'source_changed' | 'needs_review' | 'empty'; jobId?: string; wikiPath?: string;
  candidates?: { wikiPath: string; title: string }[];
};
export class SourceImportError extends Error { constructor(readonly code: string) { super(`Source import ${code}`); } }
const MAX_BYTES = 16 * 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Namespace = 'weread' | 'lark' | 'versions';

export function importedSourceFile(root: string, namespace: Namespace, binding: string, sourceId: string): string {
  if (!['weread', 'lark', 'versions'].includes(namespace) || !/^[a-z0-9-]{1,128}$/.test(binding) || !sourceId || sourceId.length > 512)
    throw new SourceImportError('invalid_source');
  return path.join(fs.realpathSync(root), '.sources', namespace, binding, `${hash(sourceId)}.md`);
}

export function ensureSourceDirectory(root: string, namespace: Namespace | 'local', binding: string): string {
  if (!['weread', 'lark', 'versions', 'local'].includes(namespace) || !/^[a-z0-9-]{1,128}$/.test(binding))
    throw new SourceImportError('invalid_source');
  let parent = root;
  for (const name of ['.sources', namespace, binding]) {
    parent = path.join(parent, name);
    try { fs.mkdirSync(parent, { mode: 0o700 }); syncDirectory(path.dirname(parent)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(parent) !== parent)
      throw new SourceImportError('unsafe_path');
  }
  return parent;
}
export function syncDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function readImportedSource(file: string, validStored: (raw: string) => boolean): string | undefined {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw new SourceImportError('unsafe_path'); }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new SourceImportError('invalid_source');
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length > MAX_BYTES) throw new SourceImportError('limit_exceeded');
    const raw = buffer.subarray(0, length).toString('utf8');
    let valid = false; try { valid = validStored(raw); } catch { /* Invalid existing source stays untouched. */ }
    if (!valid) throw new SourceImportError('invalid_source');
    return raw;
  } finally { fs.closeSync(fd); }
}
function publishSource(file: string, content: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(temporary, file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    syncDirectory(path.dirname(file));
  } finally { fs.unlinkSync(temporary); }
}

/** Shared source publication + existing queue commit. No import database or separate cursor.
 * Existing source/Wiki bytes stay intact; changed remote snapshots only mark the old job.
 * assertCurrent fences authorization and cancellation immediately before local mutation. */
export function commitImportedSource(options: {
  namespace: Namespace; binding: string; sourceId: string; content: string; collection: string;
  title?: string; processing?: 'source' | 'wiki';
  library: LibraryService; queue: QueueStore; assertCurrent: () => void; reuseWikiPath?: string;
  wikiVersion?: WikiVersionJob;
  validStored: (raw: string) => boolean; legacyCandidates: () => Entry[];
}): SourceImportResult {
  const { namespace, binding, sourceId, content, collection, library, queue, assertCurrent, validStored } = options;
  if ((options.processing !== undefined && !['source', 'wiki'].includes(options.processing)) ||
      (options.wikiVersion && options.processing === 'source')) throw new SourceImportError('invalid_processing');
  const file = importedSourceFile(library.getWikiRoot(), namespace, binding, sourceId);
  if (!collection || collection === '.' || collection.startsWith('.') || /[/\\\x00]/.test(collection))
    throw new SourceImportError('invalid_collection');
  if (Buffer.byteLength(content) > MAX_BYTES) throw new SourceImportError('limit_exceeded');
  assertCurrent();
  const root = fs.realpathSync(library.getWikiRoot());
  assertCurrent();
  ensureSourceDirectory(root, namespace, binding);
  let result: SourceImportResult = { status: 'queued' };
  // Share queue admission lock with all workers/imports; no separate import manifest or DB.
  queue.mutate(state => {
    assertCurrent();
    const existing = Object.values(state.jobs).filter(job => job.file === file);
    if (existing.length > 1) throw new SourceImportError('ambiguous_job');
    const prior = existing[0];
    if (options.wikiVersion && prior && (!prior.wikiVersion ||
        JSON.stringify(WikiVersionJobSchema.parse(prior.wikiVersion)) !== JSON.stringify(WikiVersionJobSchema.parse(options.wikiVersion))))
      throw new SourceImportError('version_conflict');
    let priorWiki: Entry | undefined;
    if (prior?.status === 'completed' && !(prior.processing === 'source' && !prior.finalEntryId && !prior.finalWikiPath)) {
      library.refreshIfStale();
      const results = library.list().filter(entry => prior.finalWikiPath ? entry.wikiPath === prior.finalWikiPath :
        prior.finalEntryId && entry.id === prior.finalEntryId);
      if (results.length !== 1) throw new SourceImportError('missing_or_ambiguous_wiki');
      priorWiki = results[0];
    }
    let wiki = library.findAllBySource({ type: 'file', value: file });
    if (!prior && wiki.length > 1) {
      if (!options.reuseWikiPath) {
        result = { status: 'needs_review', candidates: wiki.map(e => ({ wikiPath: e.wikiPath!, title: e.title })) };
        return;
      }
      wiki = wiki.filter(e => e.wikiPath === options.reuseWikiPath);
      if (!wiki.length) throw new SourceImportError('invalid_match');
    }
    if (!prior && !wiki.length) {
      const candidates = options.legacyCandidates();
      if (candidates.length && !options.reuseWikiPath) {
        result = { status: 'needs_review', candidates: candidates.map(e => ({ wikiPath: e.wikiPath!, title: e.title })) };
        return;
      }
      if (options.reuseWikiPath) {
        const selected = candidates.find(e => e.wikiPath === options.reuseWikiPath);
        if (!selected) throw new SourceImportError('invalid_match');
        wiki.push(selected);
      }
    }
    const original = readImportedSource(file, validStored);
    if (original === undefined && (prior || wiki.some(e => e.source.value === file)))
      throw new SourceImportError('missing_source');
    assertCurrent();
    if (original === undefined) publishSource(file, content);
    const stored = readImportedSource(file, validStored);
    if (stored === undefined) throw new SourceImportError('missing_source');
    const changed = stored !== content;
    if (changed && options.wikiVersion) throw new SourceImportError('version_conflict');
    const ts = new Date().toISOString();
    const jobId = prior?.id ?? deriveJobId(file, collection);
    if (state.jobs[jobId] && state.jobs[jobId].file !== file) throw new SourceImportError('job_collision');
    assertCurrent();
    if (!prior) {
      state.jobs[jobId] = { id: jobId, file, collection, force: false, status: wiki.length ? 'completed' : 'pending',
        ...(options.processing ? { processing: options.processing } : {}),
        ...(options.title ? { sourceTitle: options.title.slice(0, 500) } : {}),
        ...(options.wikiVersion ? { wikiVersion: options.wikiVersion, subpath: options.wikiVersion.subpath } : {}),
        attempts: 0, enqueuedAt: ts, ...(wiki.length ? { completedAt: ts, finalEntryId: wiki[0].id, finalWikiPath: wiki[0].wikiPath } : {}) };
      pushEvent(state, { ts, jobId, kind: wiki.length ? 'skipped' : 'enqueued', msg: wiki.length ? `${namespace}: existing Wiki reused` : `${namespace}: source imported` });
    }
    if (changed) {
      state.jobs[jobId].sourceChangedAt = ts;
      pushEvent(state, { ts, jobId, kind: 'progress', msg: `${namespace}: source changed; existing source and Wiki retained` });
    }
    result = { status: changed ? 'source_changed' : prior || wiki.length ? 'reused' : 'queued', jobId,
      wikiPath: priorWiki?.wikiPath ?? wiki[0]?.wikiPath };
  });
  return result;
}
