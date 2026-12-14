import fs from 'node:fs';
import { hasPhysicalPages } from './sourceAnchor.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseFrontmatter, stringifyFrontmatter } from '../frontmatter.js';
import { resolveSafePath, type SafetyOptions } from '../tools/safety.js';
import { readWikiDraft } from './edit.js';
import { sanitizeHydrationInput } from './hydration.js';
import type { LibraryService } from './library.js';
import type { ConverterRegistry } from './converters/registry.js';
import type { QueueStore } from './queue/store.js';
import { WikiVersionInputSchema, WikiVersionJobSchema, type WikiVersionJob } from './queue/state.js';
import { commitImportedSource, importedSourceFile } from './sourceImport.js';

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const MAX_TEXT = 8 * 1024 * 1024;
const modeSchema = z.enum(['source', 'cache', 'wiki']);
export type WikiVersionSource = z.infer<typeof modeSchema>;
export interface WikiVersionPreview {
  wikiPath: string; wikiRevision: string; sourceMode: WikiVersionSource; sourceRevision: string;
  title: string; sourceLabel: string; characters: number; excerpt: string; truncated: boolean; strippedImages: boolean;
}
export const WikiVersionRequestSchema = z.object({
  requestId: z.string().uuid(), wikiPath: z.string().min(1), wikiRevision: z.string().regex(/^[a-f0-9]{64}$/),
  sourceMode: modeSchema, sourceRevision: z.string().regex(/^[a-f0-9]{64}$/), allowTruncation: z.boolean(),
}).strict();
export type WikiVersionRequest = z.infer<typeof WikiVersionRequestSchema>;
export class WikiVersionError extends Error { constructor(readonly code: string) { super(`Wiki version ${code}`); } }
interface Context {
  library: LibraryService; converters: ConverterRegistry; safety: SafetyOptions; signal?: AbortSignal;
  assertCurrent?: () => void;
}
function check(ctx: Context) { ctx.signal?.throwIfAborted(); ctx.assertCurrent?.(); }
function read(file: string, limit: number): Buffer {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new WikiVersionError('missing_source'); throw e; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new WikiVersionError('unsafe_path');
    if (stat.size > limit) throw new WikiVersionError('too_large');
    const buffer = Buffer.alloc(limit + 1); let length = 0;
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length > limit) throw new WikiVersionError('too_large');
    return buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
}
function decode(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new WikiVersionError('invalid_text'); }
}
const snapshotPath = (root: string, parent: string, requestId: string) => importedSourceFile(root, 'versions', hash(parent), requestId);
/** Reject aliases at every level, including a replaced .sources directory. */
function checkedSnapshotPath(root: string, file: string) {
  let current = fs.realpathSync(root);
  const relative = path.relative(current, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new WikiVersionError('unsafe_path');
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink() || fs.realpathSync(current) !== current) throw new WikiVersionError('unsafe_path');
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
}
function snapshot(raw: string) {
  try {
    const parsed = parseFrontmatter(raw);
    const metadata = WikiVersionInputSchema.parse(parsed.data.pithWikiVersion);
    if (hash(parsed.content) !== metadata.contentHash || !parsed.content.trim()) throw new Error('content');
    const clean = sanitizeHydrationInput(parsed.content);
    if (clean.truncated !== metadata.truncated || clean.strippedImages !== metadata.strippedImages ||
        (clean.truncated && !metadata.allowTruncation)) throw new Error('coverage');
    return { metadata, content: parsed.content, raw };
  } catch { throw new WikiVersionError('invalid_snapshot'); }
}
/** Worker input is immutable and bound to one explicit request and destination. */
export function readWikiVersionSnapshot(root: string, file: string, job: WikiVersionJob) {
  const value = WikiVersionJobSchema.parse(job);
  if (file !== snapshotPath(root, value.parent.wikiPath, value.requestId)) throw new WikiVersionError('unsafe_path');
  checkedSnapshotPath(root, file);
  const raw = decode(read(file, MAX_TEXT + 1024 * 1024));
  const result = snapshot(raw);
  if (hash(raw) !== value.snapshotHash || JSON.stringify({ ...result.metadata, snapshotHash: hash(raw) }) !== JSON.stringify(value))
    throw new WikiVersionError('snapshot_changed');
  return result;
}

async function prepare(ctx: Context, wikiPath: string, sourceMode: WikiVersionSource) {
  check(ctx); modeSchema.parse(sourceMode);
  const draft = readWikiDraft(ctx.library, wikiPath);
  const entry = ctx.library.list().find(e => e.wikiPath === wikiPath)!;
  let content: string, sourceRevision: string, sourceLabel: string;
  let textFormat: 'pdf-pages-v2' | undefined;
  if (sourceMode === 'wiki') {
    content = draft.content; sourceRevision = hash(content); sourceLabel = '当前 Wiki 正文';
  } else {
    const value = sourceMode === 'cache' ? entry.source.cachePath : entry.source.type === 'file' ? entry.source.value : undefined;
    if (!value) throw new WikiVersionError('source_unavailable');
    const file = resolveSafePath(value, 'read', ctx.safety);
    const bytes = read(file, sourceMode === 'cache' ? MAX_TEXT : 64 * 1024 * 1024);
    sourceRevision = hash(Buffer.concat([Buffer.from(file + '\0'), bytes]));
    sourceLabel = sourceMode === 'cache' ? '保留的原文文本' : '本地原文文件';
    if (sourceMode === 'source' && entry.source.convertedBy === 'wiki-version-snapshot') {
      const previous = snapshot(decode(bytes));
      content = previous.content; textFormat = previous.metadata.textFormat; sourceLabel = '上次整理所用的原文快照';
    } else if (sourceMode === 'cache' || /\.(md|txt|markdown)$/i.test(file)) {
      content = decode(bytes);
      if (sourceMode === 'cache' && hasPhysicalPages(entry.source.convertedBy, entry.source.convertedVersion)) textFormat = 'pdf-pages-v2';
    } else {
      const converter = ctx.converters.resolve(file);
      content = (await converter.convert({ filePath: file, bytes }, { signal: ctx.signal })).content;
      if (hasPhysicalPages(converter.name, converter.version)) textFormat = 'pdf-pages-v2';
    }
    check(ctx);
    if (resolveSafePath(value, 'read', ctx.safety) !== file || !read(file, 64 * 1024 * 1024).equals(bytes)) throw new WikiVersionError('source_changed');
  }
  check(ctx);
  if (readWikiDraft(ctx.library, wikiPath).revision !== draft.revision) throw new WikiVersionError('wiki_changed');
  if (!content.trim()) throw new WikiVersionError('empty_source');
  if (Buffer.byteLength(content) > MAX_TEXT) throw new WikiVersionError('too_large');
  const { truncated, strippedImages } = sanitizeHydrationInput(content);
  const preview: WikiVersionPreview = { wikiPath, wikiRevision: draft.revision, sourceMode, sourceRevision,
    title: draft.title, sourceLabel, characters: content.length, excerpt: content.slice(0, 2000), truncated, strippedImages };
  return { draft, entry, content, preview, textFormat };
}
export async function previewWikiVersion(ctx: Context, wikiPath: string, sourceMode: WikiVersionSource): Promise<WikiVersionPreview> {
  return (await prepare(ctx, wikiPath, sourceMode)).preview;
}

/** A retry reuses the captured source even if the original changed or went away.
 * Queue state and source file are the receipt; no second job database is needed. */
export async function enqueueWikiVersion(ctx: Context & { queue: QueueStore }, input: WikiVersionRequest) {
  const request = WikiVersionRequestSchema.parse(input);
  check(ctx);
  if (ctx.safety.readOnly) throw new WikiVersionError('read_only');
  const root = ctx.library.getWikiRoot();
  // Validate the physical parent before computing any snapshot path.
  readWikiDraft(ctx.library, request.wikiPath);
  const file = snapshotPath(root, request.wikiPath, request.requestId);
  checkedSnapshotPath(root, file);
  let raw: string | undefined;
  try { raw = decode(read(file, MAX_TEXT + 1024 * 1024)); }
  catch (e) { if (!(e instanceof WikiVersionError && e.code === 'missing_source')) throw e; }
  if (raw === undefined) {
    const { draft, content, preview, textFormat } = await prepare(ctx, request.wikiPath, request.sourceMode);
    if (preview.wikiRevision !== request.wikiRevision) throw new WikiVersionError('wiki_changed');
    if (preview.sourceRevision !== request.sourceRevision) throw new WikiVersionError('source_changed');
    if (preview.truncated && !request.allowTruncation) throw new WikiVersionError('truncation_required');
    const parts = request.wikiPath.split('/');
    const metadata = WikiVersionInputSchema.parse({ requestId: request.requestId, parent: { wikiPath: request.wikiPath, revision: draft.revision },
      sourceMode: request.sourceMode, sourceRevision: request.sourceRevision, contentHash: hash(content), title: draft.title, tags: draft.tags, tagState: draft.tagReview?.state,
      collection: parts[0], ...(parts.length > 2 ? { subpath: parts.slice(1, -1).join('/') } : {}),
      truncated: preview.truncated, strippedImages: preview.strippedImages, allowTruncation: request.allowTruncation,
      ...(textFormat ? { textFormat } : {}) });
    // Stringify only the header: stringifying source content would consume its own frontmatter.
    raw = stringifyFrontmatter('', { pithWikiVersion: metadata }).replace(/\n$/, '') + content;
  }
  const stored = snapshot(raw);
  if (stored.metadata.requestId !== request.requestId || stored.metadata.parent.wikiPath !== request.wikiPath ||
      stored.metadata.parent.revision !== request.wikiRevision || stored.metadata.sourceMode !== request.sourceMode ||
      stored.metadata.sourceRevision !== request.sourceRevision || stored.metadata.allowTruncation !== request.allowTruncation)
    throw new WikiVersionError('request_conflict');
  const job = WikiVersionJobSchema.parse({ ...stored.metadata, snapshotHash: hash(raw) });
  if (!ctx.library.acceptsWikiPath([job.collection, job.subpath, `version-${job.requestId}.md`].filter(Boolean).join('/')))
    throw new WikiVersionError('excluded');
  check(ctx);
  return commitImportedSource({ namespace: 'versions', binding: hash(request.wikiPath), sourceId: request.requestId,
    content: raw, collection: job.collection, library: ctx.library, queue: ctx.queue, wikiVersion: job,
    assertCurrent: () => check(ctx), validStored: candidate => hash(candidate) === job.snapshotHash,
    legacyCandidates: () => [] });
}
