import { z } from 'zod';

// Official gateway contract: Tencent/WeChatReading, skills/ v1.0.6 (2026-11-29).
export const WEREAD_GATEWAY = 'https://i.weread.qq.com/api/agent/gateway';
export const WEREAD_SKILL_VERSION = '1.0.6';
export type WeReadErrorCode = 'missing_key' | 'invalid_key' | 'unauthorized' | 'forbidden' |
  'rate_limited' | 'upgrade_required' | 'api_error' | 'invalid_response' | 'limit_exceeded' |
  'pagination_changed' | 'credential_changed' | 'cancelled' | 'timeout' | 'network' |
  'disabled' | 'scope_denied' | 'configuration' | 'config_changed' | 'busy' | 'test_expired' | 'env_override' | 'read_only' | 'key_bound' | 'label_used';

export class WeReadError extends Error {
  constructor(readonly code: WeReadErrorCode, readonly retryAfterSeconds?: number) {
    // Never include remote error text, URLs, credentials or response bodies in errors.
    super(`WeRead ${code}`); this.name = 'WeReadError';
  }
}

const count = z.number().int().nonnegative().safe();
const id = z.string().min(1).max(512);
const text = z.string().max(512 * 1024);
const timestamp = count.max(253402300799); // Last representable second in year 9999.
const bookSchema = z.object({
  bookId: id.optional(), title: text, author: text.optional(),
  readerLink: text.optional(), deepLink: text.optional(),
});
const notebookSchema = z.object({
  bookId: id, book: bookSchema, noteCount: count, reviewCount: count, bookmarkCount: count,
  sort: count.optional(), readingProgress: z.number().finite().optional(), markedStatus: z.number().optional(),
});
const notebooksSchema = z.object({
  books: z.array(notebookSchema).max(10000), hasMore: z.union([z.literal(0), z.literal(1)]),
  totalBookCount: count.optional(), totalNoteCount: count.optional(),
});
const highlightSchema = z.object({
  bookmarkId: id, bookId: id, markText: text, type: z.literal(1),
  chapterUid: count.optional(), range: text.optional(), createTime: timestamp.optional(),
});
const reviewSchema = z.object({
  reviewId: id, content: text, abstract: text.optional(), bookId: id.optional(),
  chapterUid: count.optional(), chapterName: text.optional(), range: text.optional(), createTime: timestamp.optional(),
});
const highlightsSchema = z.object({
  updated: z.array(highlightSchema).max(10000), book: bookSchema.optional(),
  chapters: z.array(z.object({ chapterUid: count, title: text })).max(10000).optional(),
});
const reviewsSchema = z.object({
  reviews: z.array(z.object({ review: reviewSchema })).max(10000),
  hasMore: z.union([z.literal(0), z.literal(1)]), synckey: count.optional(), totalCount: count.optional(),
});
const shelfSchema = z.object({
  books: z.array(bookSchema.extend({ bookId: id })).max(10000),
  albums: z.array(z.object({ albumInfo: z.object({ albumId: id, name: text, authorName: text.optional() }) })).max(10000).default([]),
  mp: z.record(z.unknown()).nullish(),
});
const statsSchema = z.object({
  baseTime: timestamp.optional(), totalReadTime: count.optional(), readDays: count.optional(),
  dayAverageReadTime: z.number().finite().nonnegative().optional(), compare: z.number().finite().optional(),
  readStat: z.array(z.object({ stat: text, counts: text })).max(100).optional(),
});
export type WeReadNotebook = z.infer<typeof notebookSchema> & { totalNotes: number };
export type WeReadNotes = { bookId: string; highlights: z.infer<typeof highlightSchema>[];
  reviews: z.infer<typeof reviewSchema>[]; chapters: NonNullable<z.infer<typeof highlightsSchema>['chapters']>;
  book?: z.infer<typeof bookSchema> };
export type WeReadStats = z.infer<typeof statsSchema> & { mode: 'weekly' | 'monthly' | 'annually' | 'overall' };

type Operation = { key: string; signal: AbortSignal; bytes: number };
const MAX_RESPONSE = 2 * 1024 * 1024;
const MAX_OPERATION = 16 * 1024 * 1024;
const MAX_PAGES = 100;

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new WeReadError('invalid_response');
  return result.data;
}
function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isFinite(seconds) ? Math.min(3600, Math.max(0, seconds)) : undefined;
}
/** Remote links are display data, never gateway destinations. Do not synthesize book URLs. */
function bookLinks<T extends { readerLink?: string; deepLink?: string }>(book: T): T {
  const safe = (value?: string) => {
    if (!value || /[\x00-\x20]/.test(value)) return undefined;
    try {
      const u = new URL(value);
      return !u.username && !u.password && (u.protocol === 'weread:' ||
        (u.protocol === 'https:' && u.hostname === 'weread.qq.com' && !u.port)) ? value : undefined;
    } catch { return undefined; }
  };
  return { ...book, readerLink: safe(book.readerLink), deepLink: safe(book.deepLink) };
}
function addUnique<T>(map: Map<string, T>, entries: T[], key: (value: T) => string): void {
  for (const entry of entries) {
    const existing = map.get(key(entry));
    if (existing && JSON.stringify(existing) !== JSON.stringify(entry)) throw new WeReadError('pagination_changed');
    map.set(key(entry), entry);
    if (map.size > 10000) throw new WeReadError('limit_exceeded');
  }
}

/** UI-free, read-only adapter. No persistence, background polling, automatic retry or model calls.
 * A complete notes result is returned only after every page validates. The caller owns commit.
 */
export class WeReadClient {
  private readonly lifetime = new AbortController();
  private hasUpdateNotice = false;
  get updateAvailable(): boolean { return this.hasUpdateNotice; }
  constructor(private readonly getKey: () => string | undefined, private readonly fetcher: typeof fetch = fetch) {}
  close(): void { this.lifetime.abort(); }

  private check(op: Operation): void {
    if (op.signal.aborted) throw new WeReadError(op.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled');
    if (this.getKey() !== op.key) throw new WeReadError('credential_changed');
  }
  private async operation<T>(signal: AbortSignal | undefined, fn: (op: Operation) => Promise<T>): Promise<T> {
    this.hasUpdateNotice = false;
    const key = this.getKey();
    if (!key) throw new WeReadError('missing_key');
    if (!/^wrk-[\x21-\x7e]{1,4096}$/.test(key)) throw new WeReadError('invalid_key');
    const op: Operation = { key, bytes: 0, signal: AbortSignal.any([
      this.lifetime.signal, AbortSignal.timeout(60000), ...(signal ? [signal] : []),
    ]) };
    try { this.check(op); const result = await fn(op); this.check(op); return result; }
    catch (e) {
      this.check(op);
      if (e instanceof WeReadError) throw e;
      throw new WeReadError('network');
    }
  }
  private async request(op: Operation, api: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.check(op);
    const signal = AbortSignal.any([op.signal, AbortSignal.timeout(15000)]);
    let response: Response;
    try {
      response = await this.fetcher(WEREAD_GATEWAY, {
        method: 'POST', redirect: 'error', credentials: 'omit', signal,
        headers: { Authorization: `Bearer ${op.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...params, api_name: api, skill_version: WEREAD_SKILL_VERSION }),
      });
    } catch {
      this.check(op);
      throw new WeReadError(signal.aborted ? 'timeout' : 'network');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new WeReadError(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' :
        response.status === 429 ? 'rate_limited' : 'api_error', response.status === 429 ? retryAfter(response.headers.get('retry-after')) : undefined);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new WeReadError('invalid_response');
    let size = 0; const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        this.check(op);
        if (done) break;
        size += value.byteLength; op.bytes += value.byteLength;
        if (size > MAX_RESPONSE || op.bytes > MAX_OPERATION) throw new WeReadError('limit_exceeded');
        chunks.push(value);
      }
    } catch (e) {
      await reader.cancel().catch(() => {});
      this.check(op);
      if (e instanceof WeReadError) throw e;
      throw new WeReadError(signal.aborted ? 'timeout' : 'network');
    } finally { reader.releaseLock(); }
    let data: unknown;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new WeReadError('invalid_response'); }
    const envelope = parse(z.object({ errcode: z.number().finite().optional(), upgrade_info: z.unknown().optional() }).passthrough(), data);
    if (envelope.errcode !== undefined && envelope.errcode !== 0) throw new WeReadError('api_error');
    // v1.0.6: update metadata is advisory, not a failed read. Never forward
    // remote update instructions/URLs to the UI/model or execute them.
    const { upgrade_info: _upgrade, ...business } = envelope;
    const hasNotice = Object.hasOwn(envelope, 'upgrade_info');
    if (hasNotice && !Object.keys(business).some(key => key !== 'errcode' && key !== 'errmsg'))
      throw new WeReadError('invalid_response');
    // A misconfigured gateway must not echo the authentication token to the UI or model.
    if (JSON.stringify(business).includes(JSON.stringify(op.key).slice(1, -1))) throw new WeReadError('invalid_response');
    this.hasUpdateNotice ||= hasNotice;
    return hasNotice ? { ...business, upgrade_info: { available: true } } : business;
  }

  /** Personal read, not public /_list: a 200 catalog response alone doesn't verify authorization. */
  async test(signal?: AbortSignal): Promise<void> {
    await this.operation(signal, async op => { parse(notebooksSchema, await this.request(op, '/user/notebooks', { count: 1 })); });
  }
  /** The calling gateway policy restricts endpoints/capabilities before this generic read. */
  async query(api: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.operation(signal, op => this.request(op, api, params));
  }
  async notebooks(signal?: AbortSignal): Promise<WeReadNotebook[]> {
    return this.operation(signal, async op => {
      const books = new Map<string, z.infer<typeof notebookSchema>>();
      const cursors = new Set<number>(); let lastSort: number | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const data = parse(notebooksSchema, await this.request(op, '/user/notebooks', { count: 100, ...(lastSort !== undefined ? { lastSort } : {}) }));
        for (const item of data.books) if (item.book.bookId && item.book.bookId !== item.bookId) throw new WeReadError('invalid_response');
        addUnique(books, data.books, item => item.bookId);
        if (!data.hasMore) return [...books.values()].map(item => ({ ...item, book: bookLinks(item.book), totalNotes: item.noteCount + item.reviewCount + item.bookmarkCount }));
        const next = data.books.at(-1)?.sort;
        if (next === undefined || cursors.has(next) || (lastSort !== undefined && next >= lastSort)) throw new WeReadError('pagination_changed');
        cursors.add(next); lastSort = next;
      }
      throw new WeReadError('limit_exceeded');
    });
  }
  async shelf(signal?: AbortSignal) {
    return this.operation(signal, async op => {
      const data = parse(shelfSchema, await this.request(op, '/shelf/sync'));
      const hasArticles = !!data.mp && Object.keys(data.mp).length > 0;
      return { books: data.books.map(bookLinks), albums: data.albums.map(a => a.albumInfo), hasArticles,
        total: data.books.length + data.albums.length + Number(hasArticles) };
    });
  }
  async notes(bookId: string, signal?: AbortSignal): Promise<WeReadNotes> {
    parse(id, bookId);
    return this.operation(signal, async op => {
      const data = parse(highlightsSchema, await this.request(op, '/book/bookmarklist', { bookId }));
      if (data.book?.bookId && data.book.bookId !== bookId) throw new WeReadError('invalid_response');
      if (data.updated.some(item => item.bookId !== bookId)) throw new WeReadError('invalid_response');
      const highlights = new Map<string, z.infer<typeof highlightSchema>>();
      addUnique(highlights, data.updated, item => item.bookmarkId);
      const reviews = new Map<string, z.infer<typeof reviewSchema>>();
      const cursors = new Set([0]); let synckey = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        // /review/list/mine deliberately uses lower-case bookid; bookmarks uses bookId.
        const result = parse(reviewsSchema, await this.request(op, '/review/list/mine', { bookid: bookId, count: 100, synckey }));
        if (result.reviews.some(item => item.review.bookId && item.review.bookId !== bookId)) throw new WeReadError('invalid_response');
        addUnique(reviews, result.reviews.map(item => item.review), item => item.reviewId);
        if (!result.hasMore) return { bookId, book: data.book ? bookLinks(data.book) : undefined,
          chapters: data.chapters ?? [], highlights: [...highlights.values()], reviews: [...reviews.values()] };
        if (!result.reviews.length || result.synckey === undefined || cursors.has(result.synckey)) throw new WeReadError('pagination_changed');
        cursors.add(result.synckey); synckey = result.synckey;
      }
      throw new WeReadError('limit_exceeded');
    });
  }
  async stats(mode: WeReadStats['mode'] = 'monthly', baseTime = 0, signal?: AbortSignal): Promise<WeReadStats> {
    parse(z.enum(['weekly', 'monthly', 'annually', 'overall']), mode); parse(timestamp, baseTime);
    return this.operation(signal, async op => ({ ...parse(statsSchema, await this.request(op, '/readdata/detail', {
      mode, baseTime: mode === 'overall' ? 0 : baseTime,
    })), mode }));
  }
}
