import { TagDecisionSchema, TagReviewSchema, reviewTags, initialTags, editTagSet, decideTag, tagDecisionKey, type TagReview, type TagDecision } from './tags.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseFrontmatter, stringifyFrontmatter } from '../frontmatter.js';
import type { LibraryService } from './library.js';
import { acquireQueueMutationLock } from './queue/mutationLock.js';
import { EntrySchema, isValidSubpath } from './types.js';

const LIMIT = 8 * 1024 * 1024;
const digest = (raw: string | Buffer) => createHash('sha256').update(raw).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
export interface WikiDraft { wikiPath: string; revision: string; title: string; tags: string[]; content: string; tagReview?: TagReview; tagDecisions?: TagDecision[] }
export interface NewWikiDraft { requestId: string; collection: string; subpath?: string; title: string; tags: string[]; content: string }
export interface CreatedWiki { id: string; collection: string; draft: WikiDraft; reused: boolean }
export interface WikiHistory { versions: { hash: string; capturedAt: string; bytes: number }[]; truncated: boolean }
export class WikiEditError extends Error {
  constructor(readonly code: 'missing' | 'conflict' | 'unsafe_path' | 'invalid' | 'too_large' | 'history_corrupt' | 'original_source' | 'excluded' | 'tag_metadata') { super(`Wiki edit ${code}`); }
}

/** New local Markdown without hydration. The request ID is also the stable file
 * identity; its receipt lives in that file, not in a second document store. */
export function createWikiDraft(library: LibraryService, draft: NewWikiDraft): CreatedWiki {
  const input = z.object({ requestId: z.string().uuid(), collection: z.string().min(1).max(200).refine(c => isValidSubpath(c) && !c.includes('/')),
    subpath: z.string().max(1000).refine(isValidSubpath).optional(), title: z.string().min(1).max(1000).refine(t => !!t.trim()),
    tags: z.array(z.string().min(1).max(200)).max(200), content: z.string().max(LIMIT) }).strict().safeParse(draft);
  if (!input.success) throw new WikiEditError('invalid');
  const value = { ...input.data, requestId: input.data.requestId.toLowerCase(), subpath: input.data.subpath || '' };
  const id = `note-${value.requestId}`;
  const parts = [value.collection, ...(value.subpath ? value.subpath.split('/') : [])];
  const wikiPath = [...parts, `${id}.md`].join('/');
  if (!library.acceptsWikiPath(wikiPath)) throw new WikiEditError('excluded');
  const root = fs.realpathSync(library.getWikiRoot());
  const locks = checkedPath(root, ['.history', 'wiki'], true);
  const lock = acquireQueueMutationLock(path.join(locks, 'create'));
  let temp: string | undefined;
  try {
    // Key order is fixed; JSON transport object order must not change retry identity.
    const payloadHash = digest(JSON.stringify([value.collection, value.subpath, value.title, value.tags, value.content]));
    const file = checkedPath(root, [...parts, `${id}.md`]);
    library.refreshIfStale();
    if (library.list().some(e => e.id === id && e.wikiPath !== wikiPath)) throw new WikiEditError('conflict');
    let original: Buffer | undefined;
    try { original = read(file); } catch (e) { if (!(e instanceof WikiEditError && e.code === 'missing')) throw e; }
    if (original) {
      const metadata = parsed(original).data;
      if (metadata.id !== id || metadata.creationRequest?.id !== value.requestId || metadata.creationRequest?.payloadHash !== payloadHash)
        throw new WikiEditError('conflict');
      syncDirectory(path.dirname(file)); library.rebuildIndex();
      return { id, collection: value.collection, draft: readWikiDraft(library, wikiPath), reused: true };
    }
    const now = new Date().toISOString();
    const { content, ...metadata } = EntrySchema.parse({ id, collection: value.collection, subpath: value.subpath || undefined,
      title: value.title, tags: value.tags, pithTags: initialTags(value.tags, 'manual'), content: value.content, source: { type: 'inline' }, updated: now, ingestedAt: now });
    const body = Buffer.from(stringifyFrontmatter(content, { ...Object.fromEntries(Object.entries(metadata).filter(([, v]) => v !== undefined)),
      creationRequest: { id: value.requestId, payloadHash } }));
    if (body.length > LIMIT) throw new WikiEditError('too_large');
    const result = view(wikiPath, body);
    const folder = checkedPath(root, parts, true);
    temp = path.join(folder, `.${id}.${randomUUID()}.tmp`);
    write(temp, body, 0o600);
    lock.assertOwned(); checkedPath(root, parts);
    try { fs.linkSync(temp, file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new WikiEditError('conflict'); throw e; }
    fs.unlinkSync(temp); temp = undefined; syncDirectory(folder);
    library.rebuildIndex();
    return { id, collection: value.collection, draft: result, reused: false };
  } finally {
    if (temp) try { fs.unlinkSync(temp); } catch { /* Only uncommitted staging files may remain. */ }
    lock.release();
  }
}

/** Resolve only registered physical Wiki files. Reject dot paths, links and aliases;
 * an Entry ID alone cannot identify one of several legacy files. */
function target(library: LibraryService, wikiPath: string) {
  if (typeof wikiPath !== 'string' || !wikiPath.endsWith('.md') || /[\\\0]/.test(wikiPath) ||
      wikiPath.split('/').length < 2 || wikiPath.split('/').some(p => !p || p.startsWith('.')))
    throw new WikiEditError('unsafe_path');
  const root = fs.realpathSync(library.getWikiRoot());
  const file = checkedPath(root, wikiPath.split('/'));
  library.refreshIfStale();
  const entry = library.list().find(e => e.wikiPath === wikiPath);
  if (!entry) throw new WikiEditError('missing');
  return { root, file, entry };
}
function checkedPath(root: string, parts: string[], create = false): string {
  let file = root;
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part);
    if (create) {
      try { fs.mkdirSync(file, { mode: 0o700 }); syncDirectory(path.dirname(file)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    }
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || ((create || index < parts.length - 1) && !stat.isDirectory()) || fs.realpathSync(file) !== file) throw new WikiEditError('unsafe_path');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !create) continue;
      throw e;
    }
  }
  return file;
}
function read(file: string): Buffer {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new WikiEditError('missing'); throw e; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new WikiEditError('unsafe_path');
    if (stat.size > LIMIT) throw new WikiEditError('too_large');
    const buffer = Buffer.alloc(LIMIT + 1); let count = 0;
    while (count < buffer.length) {
      const n = fs.readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count > LIMIT) throw new WikiEditError('too_large');
    return buffer.subarray(0, count);
  } finally { fs.closeSync(fd); }
}
function parsed(raw: Buffer) {
  try { return parseFrontmatter(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { throw new WikiEditError('invalid'); }
}
const revision = (wikiPath: string, raw: Buffer) => digest(Buffer.concat([Buffer.from(wikiPath + '\0'), raw]));
function view(wikiPath: string, raw: Buffer): WikiDraft {
  const p = parsed(raw);
  const fields = z.object({ title: z.string().min(1), tags: z.array(z.string()) }).safeParse({ title: p.data.title ?? p.data.id ?? path.basename(wikiPath, '.md'), tags: p.data.tags ?? [] });
  if (!fields.success) throw new WikiEditError('invalid');
  return { wikiPath, revision: revision(wikiPath, raw), ...fields.data, content: p.content, tagReview: reviewTags(fields.data.tags, p.data.pithTags) };
}
const historyParts = (wikiPath: string) => ['.history', 'wiki', digest(wikiPath)];

export function readWikiDraft(library: LibraryService, wikiPath: string): WikiDraft {
  const { file } = target(library, wikiPath);
  return view(wikiPath, read(file));
}

/** Explicit human edit only. No hydration, no source writes, no implicit move.
 * Previous full bytes are durable before replacement. Cooperating editors share
 * the existing filesystem lock; external changes are checked again before rename. */
export function saveWikiDraft(library: LibraryService, draft: WikiDraft): WikiDraft {
  const input = z.object({ wikiPath: z.string(), revision: z.string().regex(hashPattern), title: z.string().min(1).max(1000).refine(t => !!t.trim()),
    tags: z.array(z.string().min(1).max(200)).max(200), content: z.string().max(LIMIT),
    tagReview: TagReviewSchema.optional(), tagDecisions: z.array(TagDecisionSchema).max(200).optional() }).strict().safeParse(draft);
  if (!input.success) throw new WikiEditError('invalid');
  const { root, file, entry } = target(library, draft.wikiPath);
  if (entry.source.type === 'file') for (const source of [entry.source.value, entry.source.cachePath]) {
    if (!source) continue;
    let actual: string;
    try { actual = fs.realpathSync(source); } catch { actual = path.resolve(source); }
    if (actual === file) throw new WikiEditError('original_source');
  }
  const folder = checkedPath(root, historyParts(draft.wikiPath), true);
  const lock = acquireQueueMutationLock(path.join(folder, 'edit'));
  let temp: string | undefined;
  try {
    const original = read(target(library, draft.wikiPath).file);
    if (revision(draft.wikiPath, original) !== draft.revision) throw new WikiEditError('conflict');
    const current = view(draft.wikiPath, original);
    const next = input.data;
    const metadata = parsed(original).data;
    const review = reviewTags(current.tags, metadata.pithTags);
    const tagsChanged = JSON.stringify(current.tags) !== JSON.stringify(next.tags);
    if ((tagsChanged || next.tagDecisions?.length) && !review.writable) throw new WikiEditError('tag_metadata');
    let tagState = editTagSet(review.state, next.tags);
    for (const action of next.tagDecisions ?? []) {
      if (next.tags.includes(action.tag) !== (action.decision === 'confirm')) throw new WikiEditError('invalid');
      tagState = decideTag(tagState, action);
    }
    const decisionsChanged = tagDecisionKey(tagState) !== tagDecisionKey(review.state);
    if (current.title === next.title && !tagsChanged && !decisionsChanged && current.content === next.content) return current;
    if (tagsChanged || decisionsChanged) metadata.pithTags = tagState;
    // Preserve unknown metadata, original source, links and collection. Missing
    // ingestion time must not silently become the explicit edit's timestamp.
    if (current.title !== next.title) metadata.title = next.title;
    if (JSON.stringify(current.tags) !== JSON.stringify(next.tags)) metadata.tags = next.tags;
    if (metadata.ingestedAt === undefined) metadata.ingestedAt = entry.ingestedAt ?? entry.updated;
    metadata.updated = new Date().toISOString();
    const bytes = Buffer.from(stringifyFrontmatter(next.content, metadata));
    if (bytes.length > LIMIT) throw new WikiEditError('too_large');
    const result = view(draft.wikiPath, bytes);
    const backup = checkedPath(root, [...historyParts(draft.wikiPath), `${digest(original)}.md`]);
    let existing: Buffer | undefined;
    try { existing = read(backup); } catch (e) { if (!(e instanceof WikiEditError && e.code === 'missing')) throw e; }
    if (existing && !existing.equals(original)) throw new WikiEditError('history_corrupt');
    if (!existing) {
      temp = path.join(folder, `.${randomUUID()}.tmp`);
      write(temp, original, 0o600);
      fs.linkSync(temp, backup); fs.unlinkSync(temp); temp = undefined;
      syncDirectory(folder);
    }
    temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    write(temp, bytes, fs.statSync(file).mode & 0o777);
    lock.assertOwned();
    if (!read(target(library, draft.wikiPath).file).equals(original)) throw new WikiEditError('conflict');
    fs.renameSync(temp, file); temp = undefined;
    syncDirectory(path.dirname(file));
    library.rebuildIndex();
    return result;
  } finally {
    if (temp) try { fs.unlinkSync(temp); } catch { /* Keep original/recovery files even if cleanup fails. */ }
    lock.release();
  }
}
function write(file: string, raw: Buffer, mode: number) {
  const fd = fs.openSync(file, 'wx', mode);
  try { fs.writeFileSync(fd, raw); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function syncDirectory(dir: string) {
  // Windows does not expose directory fsync through Node; macOS is v1's verified platform.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function listWikiHistory(library: LibraryService, wikiPath: string): WikiHistory {
  const { root } = target(library, wikiPath);
  const folder = checkedPath(root, historyParts(wikiPath));
  let names: string[];
  try { names = fs.readdirSync(folder); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { versions: [], truncated: false }; throw e; }
  const versions = names.filter(n => /^[a-f0-9]{64}\.md$/.test(n)).map(name => {
    const file = checkedPath(root, [...historyParts(wikiPath), name]);
    const stat = fs.lstatSync(file); if (!stat.isFile()) throw new WikiEditError('history_corrupt');
    return { hash: name.slice(0, -3), capturedAt: stat.mtime.toISOString(), bytes: stat.size };
  }).sort((a, b) => b.capturedAt.localeCompare(a.capturedAt) || a.hash.localeCompare(b.hash));
  return { versions: versions.slice(0, 200), truncated: versions.length > 200 };
}
export function readWikiHistory(library: LibraryService, wikiPath: string, hash: string): { raw: string; draft: WikiDraft } {
  if (!hashPattern.test(hash)) throw new WikiEditError('invalid');
  const { root } = target(library, wikiPath);
  const raw = read(checkedPath(root, [...historyParts(wikiPath), `${hash}.md`]));
  if (digest(raw) !== hash) throw new WikiEditError('history_corrupt');
  return { raw: new TextDecoder('utf-8', { fatal: true }).decode(raw), draft: view(wikiPath, raw) };
}
