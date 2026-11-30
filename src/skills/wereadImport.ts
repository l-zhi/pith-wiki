import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseFrontmatter, stringifyFrontmatter } from '../frontmatter.js';
import type { LibraryService } from '../wiki/library.js';
import type { Entry } from '../wiki/types.js';
import type { QueueStore } from '../wiki/queue/store.js';
import { commitImportedSource, SourceImportError } from '../wiki/sourceImport.js';
import { WeReadError, type WeReadClient, type WeReadNotebook, type WeReadNotes } from './weread.js';

export type WeReadImportResult = {
  status: 'queued' | 'reused' | 'source_changed' | 'needs_review' | 'empty';
  jobId?: string; wikiPath?: string;
  candidates?: { wikiPath: string; title: string }[];
};
const identitySchema = z.object({ format: z.literal('pith-weread-notes'), version: z.literal(1),
  accountId: z.string().uuid(), bookId: z.string().min(1).max(512) });
const MAX_BYTES = 16 * 1024 * 1024;
const heading = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>#]/g, '\\$&');
const quote = (s: string) => s.split(/\r?\n/).map(line => `> ${line}`).join('\n');
const date = (seconds?: number) => seconds === undefined ? '' : new Date(seconds * 1000).toISOString().slice(0, 10);

/** Stable order and no fetch timestamp: an unchanged remote source has identical bytes. */
export function renderWeReadSource(accountId: string, notebook: WeReadNotebook, notes: WeReadNotes): string {
  const identity = identitySchema.parse({ format: 'pith-weread-notes', version: 1, accountId, bookId: notebook.bookId });
  if (notes.bookId !== notebook.bookId || notes.highlights.some(h => h.bookId !== notebook.bookId) ||
      notes.reviews.some(r => r.bookId && r.bookId !== notebook.bookId)) throw new Error('WeRead import invalid_source');
  const chapters = new Map(notes.chapters.map(c => [c.chapterUid, c.title]));
  const lines = [`# ${heading(notebook.book.title)} · 读书笔记`, '', `作者：${heading(notebook.book.author ?? '')}`, '',
    '来源：微信读书个人划线与想法；不包含整本书正文或书签内容。', '', '## 划线', ''];
  for (const h of [...notes.highlights].sort((a, b) => a.bookmarkId.localeCompare(b.bookmarkId, 'en'))) {
    lines.push(`### ${heading(chapters.get(h.chapterUid ?? -1) ?? '划线')}`, '',
      `划线 ID：${heading(h.bookmarkId)}${h.createTime === undefined ? '' : ` · ${date(h.createTime)}（UTC）`}`, '', quote(h.markText), '');
  }
  lines.push('## 个人想法与点评', '');
  for (const r of [...notes.reviews].sort((a, b) => a.reviewId.localeCompare(b.reviewId, 'en'))) {
    lines.push(`### ${heading(r.chapterName || chapters.get(r.chapterUid ?? -1) || '想法 / 点评')}`, '',
      `想法 ID：${heading(r.reviewId)}${r.createTime === undefined ? '' : ` · ${date(r.createTime)}（UTC）`}`, '');
    if (r.abstract) lines.push('对应原文：', '', quote(r.abstract), '');
    lines.push('想法：', '', r.content, '');
  }
  // Preserve source identities/ranges/timestamps independently of the readable projection.
  const raw = { ...identity, notebook: { bookId: notebook.bookId, title: notebook.book.title, author: notebook.book.author },
    highlights: [...notes.highlights].sort((a, b) => a.bookmarkId.localeCompare(b.bookmarkId, 'en')),
    reviews: [...notes.reviews].sort((a, b) => a.reviewId.localeCompare(b.reviewId, 'en')),
    chapters: [...notes.chapters].sort((a, b) => a.chapterUid - b.chapterUid) };
  // Optional API fields remain absent; gray-matter's YAML dumper rejects explicit undefined.
  const result = stringifyFrontmatter(lines.join('\n'), { ...identity, original: JSON.parse(JSON.stringify(raw)) });
  if (Buffer.byteLength(result) > MAX_BYTES) throw new Error('WeRead import limit_exceeded');
  return result;
}

function legacyCandidates(library: LibraryService, notebook: WeReadNotebook): Entry[] {
  library.refreshIfStale();
  const links = new Set([notebook.book.readerLink, notebook.book.deepLink].filter(Boolean));
  const title = notebook.book.title.replace(/[\s《》·：:—-]/g, '');
  return library.list().filter(entry => {
    if (entry.source.type === 'file' && entry.source.value) {
      const relative = path.relative(fs.realpathSync(library.getWikiRoot()), path.resolve(entry.source.value)).split(path.sep).join('/');
      // Managed account bindings are already known, and must not become title-based legacy matches.
      if (/^\.sources\/weread\/[0-9a-f-]{36}\/[0-9a-f]{64}\.md$/.test(relative)) return false;
    }
    const name = entry.title.replace(/[\s《》·：:—-]/g, '');
    return (entry.source.type === 'url' && links.has(entry.source.value)) ||
      (title && (name === title || name === `${title}读书笔记`));
  });
}

/** Commit one complete book using the existing source files, QueueStore and LibraryService.
 * The host owns remote reads/account confirmation. assertCurrent fences cancel/disconnect/config
 * changes immediately before local mutation; there is no async gap during the commit.
 */
export function importWeReadNotes(options: {
  accountId: string; notebook: WeReadNotebook; notes: WeReadNotes; collection: string;
  processing?: 'source' | 'wiki';
  library: LibraryService; queue: QueueStore; assertCurrent: () => void;
  /** User explicitly matched a legacy Wiki; never infer ownership from a shared book URL. */
  reuseWikiPath?: string;
}): WeReadImportResult {
  const { accountId, notebook, notes, collection, library, queue, assertCurrent } = options;
  z.string().uuid().parse(accountId);
  if (!collection || collection === '.' || collection.startsWith('.') || /[/\\\x00]/.test(collection))
    throw new Error('WeRead import invalid_collection');
  const content = renderWeReadSource(accountId, notebook, notes);
  assertCurrent();
  if (!notes.highlights.length && !notes.reviews.length) return { status: 'empty' };
  try {
    return commitImportedSource({ ...options, namespace: 'weread', binding: accountId, sourceId: notebook.bookId, content, title: notebook.book.title,
      legacyCandidates: () => legacyCandidates(library, notebook), validStored: raw => {
        const parsed = identitySchema.safeParse(parseFrontmatter(raw).data);
        return parsed.success && parsed.data.accountId === accountId && parsed.data.bookId === notebook.bookId;
      } });
  } catch (error) { if (error instanceof SourceImportError) throw new Error(`WeRead import ${error.code}`); throw error; }
}

export type WeReadImportBatch = {
  items: (WeReadImportResult & { bookId: string })[];
  remaining: string[];
  error?: string;
};

/** Each selected book commits independently. A stopped batch explicitly reports its completed
 * items and uncommitted remainder; retrying the selection reuses sources/jobs instead of replaying
 * hydration. No independent cursor/checkpoint is persisted ahead of the existing queue commit.
 */
export async function importWeReadSelection(options: {
  client: WeReadClient; accountId: string; selected: string[]; collection: string;
  processing?: 'source' | 'wiki';
  library: LibraryService; queue: QueueStore; assertCurrent: () => void;
  reuseWikiPaths?: Record<string, string>; signal?: AbortSignal;
  onProgress?: (item: WeReadImportBatch['items'][number]) => void;
}): Promise<WeReadImportBatch> {
  const selected = z.array(z.string().min(1).max(512)).min(1).max(50).parse(options.selected);
  z.enum(['source', 'wiki']).optional().parse(options.processing);
  z.string().uuid().parse(options.accountId);
  if (new Set(selected).size !== selected.length) throw new Error('WeRead import duplicate_selection');
  const signal = AbortSignal.any([AbortSignal.timeout(10 * 60 * 1000), ...(options.signal ? [options.signal] : [])]);
  const result: WeReadImportBatch = { items: [], remaining: [...selected] };
  const check = () => { signal.throwIfAborted(); options.assertCurrent(); };
  try {
    check();
    // Refresh the authorized catalog, not a renderer-supplied title or remote object payload.
    const notebooks = await options.client.notebooks(signal);
    check();
    const byId = new Map(notebooks.map(book => [book.bookId, book]));
    if (selected.some(bookId => !byId.has(bookId))) throw new Error('WeRead import unknown_selection');
    for (const bookId of selected) {
      check();
      const notes = await options.client.notes(bookId, signal);
      check();
      const item = { ...importWeReadNotes({ ...options, notebook: byId.get(bookId)!, notes,
        reuseWikiPath: options.reuseWikiPaths?.[bookId], assertCurrent: check }), bookId };
      result.items.push(item);
      if (item.status !== 'needs_review') result.remaining = result.remaining.filter(id => id !== bookId);
      options.onProgress?.(item);
    }
  } catch (error) {
    result.error = signal.aborted ? signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled' :
      error instanceof WeReadError ? error.code :
      error instanceof Error && /^WeRead import [a-z_]+$/.test(error.message) ? error.message.slice(14) : 'commit_failed';
  }
  return result;
}
