type ExternalReadReference = { title: string; url?: string; provider: 'weread' | 'lark' };
const MAX_BODY_LENGTH = 2 * 1024 * 1024;
const MAX_TITLE_LENGTH = 200;
const LARK_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function businessFailure(value: Record<string, unknown>): boolean {
  return ['errcode', 'code'].some(key => value[key] != null && value[key] !== 0 && value[key] !== '0') ||
    (value.error != null && value.error !== false && value.error !== '');
}

function title(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...cleaned.slice(0, MAX_TITLE_LENGTH * 2)].slice(0, MAX_TITLE_LENGTH).join('') || undefined;
}

function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 8192 ||
    /[\x00-\x20\x7f]|%0[0-9a-f]|%1[0-9a-f]|%7f/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : undefined;
  } catch { return undefined; }
}

function readerLink(value: unknown): string | undefined {
  const url = httpsUrl(value);
  if (!url || url.hostname !== 'weread.qq.com' || [...url.searchParams.keys()]
    .some(key => /token|key|auth|secret|credential|ticket|code|session|password|pwd|signature/i.test(key))) return undefined;
  url.hash = '';
  return url.toString();
}

function documentLink(value: unknown): { id: string; url: string } | undefined {
  const url = httpsUrl(value);
  if (!url || !['feishu.cn', 'larksuite.com', 'doubao.com']
    .some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) return undefined;
  const match = /^\/docx\/([A-Za-z0-9][A-Za-z0-9_-]{0,255})\/?$/.exec(url.pathname);
  if (!match) return undefined;
  url.search = ''; url.hash = '';
  return { id: match[1], url: url.toString() };
}

/** Projects one paired, successful directed read. The caller bounds and deduplicates
 * the aggregate. Lists/searches and unsupported reads provide no citation evidence. */
export function externalReferenceFromRead(name: string, args: unknown, result: unknown): ExternalReadReference | undefined {
  if (name !== 'weread_gateway' && name !== 'lark_read') return undefined;
  const request = record(args), envelope = record(result);
  if (!request || envelope?.ok !== true || businessFailure(envelope) ||
    typeof envelope.body !== 'string' || envelope.body.length > MAX_BODY_LENGTH) return undefined;
  let body: Record<string, unknown> | undefined;
  try { body = record(JSON.parse(envelope.body)); } catch { return undefined; }
  if (!body || businessFailure(body)) return undefined;

  if (name === 'weread_gateway') {
    if (request.api_name !== '/book/bookmarklist') return undefined;
    const bookId = record(request.params)?.bookId, book = record(body.book);
    if (typeof bookId !== 'string' || !bookId || bookId.length > 512 || book?.bookId !== bookId) return undefined;
    const label = title(book.title);
    if (!label) return undefined;
    const url = readerLink(book.readerLink);
    return { title: label, provider: 'weread', ...(url ? { url } : {}) };
  }

  if (request.action !== 'document' || typeof request.reference !== 'string') return undefined;
  const requestedLink = documentLink(request.reference);
  const requestedId = LARK_TOKEN.test(request.reference) ? request.reference : requestedLink?.id;
  if (!requestedId || body.document_id !== requestedId || typeof body.content !== 'string' ||
    typeof body.revision_id !== 'number' || !Number.isSafeInteger(body.revision_id) || body.revision_id < 0) return undefined;
  // The first heading is a label only; never expose the document body as a fallback title.
  const heading = /^ {0,3}#\s+([^\r\n]+)$/m.exec(body.content.slice(0, 8192))?.[1]
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, '')
    .replace(/[`*_~]/g, '').replace(/\s+#+\s*$/, '');
  const returnedLink = documentLink(body.url);
  const url = requestedLink?.url ?? (returnedLink?.id === requestedId ? returnedLink.url : undefined);
  return { title: title(body.title) ?? title(heading) ?? '飞书文档', provider: 'lark', ...(url ? { url } : {}) };
}
