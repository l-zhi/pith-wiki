/** A locator in the normalized local preview, never a fabricated PDF page. */
export interface SourceAnchor {
  version: 1;
  revision: string;
  start: number;
  end: number;
  quote: string;
  /** Physical PDF page (1-based), only when supplied by a paginated conversion. */
  page?: number;
}

export interface SourcePage { page: number; start: number; end: number }

export function hasPhysicalPages(name?: string, version?: string): boolean {
  return name === 'pdf-parse' && version === '2' || name === 'pdf-ocr' && version?.startsWith('1-') === true;
}

/** Only call for page-preserving converters. Legacy plain text has no page map. */
export function sourcePdfPages(text: string): SourcePage[] {
  const pages: SourcePage[] = [];
  let start = 0, page = 1;
  for (let i = 0; i < text.length; i++) if (text[i] === '\f') {
    pages.push({ page: page++, start, end: i }); start = i + 1;
  }
  pages.push({ page, start, end: text.length });
  return pages;
}

export function parseSourceAnchor(value: unknown): SourceAnchor | undefined {
  if (!value || typeof value !== 'object') return;
  const a = value as Record<string, unknown>;
  if (a.version !== 1 || typeof a.revision !== 'string' || !/^[a-f0-9]{64}$/.test(a.revision)
    || typeof a.start !== 'number' || !Number.isSafeInteger(a.start) || a.start < 0
    || typeof a.end !== 'number' || !Number.isSafeInteger(a.end) || a.end <= a.start
    || typeof a.quote !== 'string' || !a.quote.trim() || a.quote.length > 512
    || a.end - a.start !== a.quote.length
    || a.page !== undefined && (typeof a.page !== 'number' || !Number.isSafeInteger(a.page) || a.page < 1)) return;
  return { version: 1, revision: a.revision, start: a.start, end: a.end, quote: a.quote,
    ...(typeof a.page === 'number' ? { page: a.page } : {}) };
}

export function locateSourceQuote(preview: { text: string; revision?: string; pages?: SourcePage[] }, quote: string, page?: number): SourceAnchor | undefined {
  if (!preview.revision || !quote.trim() || quote.length > 512) return;
  const region = page === undefined ? undefined : preview.pages?.find(p => p.page === page);
  if (page !== undefined && !region) return;
  const text = region ? preview.text.slice(region.start, region.end) : preview.text;
  const position = text.indexOf(quote);
  // Do not choose an arbitrary occurrence, including overlapping matches.
  if (position < 0 || text.indexOf(quote, position + 1) >= 0) return;
  const start = position + (region?.start ?? 0), end = start + quote.length;
  const foundPage = preview.pages?.find(p => p.start <= start && p.end >= end);
  return parseSourceAnchor({ version: 1, revision: preview.revision, start, end, quote, page: foundPage?.page });
}

export function resolveSourceAnchor(preview: { available: boolean; text: string; revision?: string; pages?: SourcePage[] }, value: unknown):
  'matched' | 'unavailable' | 'changed' | 'outside_preview' | 'invalid' {
  const anchor = parseSourceAnchor(value);
  if (!anchor) return 'invalid';
  if (!preview.available) return 'unavailable';
  if (preview.revision !== anchor.revision) return 'changed';
  if (anchor.end > preview.text.length) return 'outside_preview';
  if (anchor.page !== undefined && !preview.pages?.some(p => p.page === anchor.page && p.start <= anchor.start && p.end >= anchor.end)) return 'invalid';
  return preview.text.slice(anchor.start, anchor.end) === anchor.quote ? 'matched' : 'changed';
}
