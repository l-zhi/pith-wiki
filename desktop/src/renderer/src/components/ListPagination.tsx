import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

export const LIST_PAGE_SIZE = 50;

/** Limit mounted rows while retaining the complete data for counts and filtering. */
export function useListPage(total: number, scope: string, initialPage = 0) {
  const [position, setPosition] = useState<{ scope: string; page: number } | null>(null);
  const pages = Math.max(1, Math.ceil(total / LIST_PAGE_SIZE));
  const page = Math.max(0, Math.min(position?.scope === scope ? position.page : initialPage, pages - 1));
  return { page, start: page * LIST_PAGE_SIZE, end: (page + 1) * LIST_PAGE_SIZE,
    setPage: (page: number) => setPosition({ scope, page }) };
}

/** One-based visible pages, with gaps that never hide a single page. */
export function paginationItems(page: number, pages: number): Array<number | string> {
  const near = page <= 4 ? [1, 2, 3, 4, 5] : page >= pages - 3
    ? [pages - 4, pages - 3, pages - 2, pages - 1, pages] : [page - 1, page, page + 1];
  const numbers = [...new Set([1, ...near, pages])].filter(n => n >= 1 && n <= pages).sort((a, b) => a - b);
  const items: Array<number | string> = [];
  numbers.forEach((n, i) => {
    const previous = numbers[i - 1];
    if (n - previous === 2) items.push(n - 1);
    else if (n - previous > 2) items.push(`gap-${n}`);
    items.push(n);
  });
  return items;
}

export function ListPagination({ total, page, onChange, disabled = false, alwaysShow = false, numbered = false }: {
  total: number; page: number; onChange: (page: number) => void; disabled?: boolean; alwaysShow?: boolean; numbered?: boolean;
}) {
  const { t } = useTranslation();
  const pages = Math.max(1, Math.ceil(total / LIST_PAGE_SIZE));
  const [jump, setJump] = useState('');
  useEffect(() => { setJump(''); }, [page, pages]);
  if (pages <= 1 && !alwaysShow) return null;
  return <nav className="list-pagination" aria-label={t('pagination.label')}>
    <span>{total ? page * LIST_PAGE_SIZE + 1 : 0}–{Math.min(total, (page + 1) * LIST_PAGE_SIZE)} / {total}</span>
    <div className="pagination-controls">
      <button disabled={disabled || page === 0} onClick={() => onChange(page - 1)}>{t('pagination.previous')}</button>
      {numbered ? <div className="pagination-pages">{paginationItems(page + 1, pages).map(item => typeof item === 'number'
        ? <button key={item} aria-label={t('pagination.number', { page: item })} aria-current={item === page + 1 ? 'page' : undefined} disabled={disabled} onClick={() => onChange(item - 1)}>{item}</button>
        : <span className="pagination-gap" key={item} aria-hidden="true">…</span>)}</div> : <select aria-label={t('pagination.page')} disabled={disabled} value={page} onChange={e => onChange(Number(e.target.value))}>
        {Array.from({ length: pages }, (_, i) => <option key={i} value={i}>{i + 1} / {pages}</option>)}
      </select>}
      <button disabled={disabled || page >= pages - 1} onClick={() => onChange(page + 1)}>{t('pagination.next')}</button>
      {numbered && <form className="pagination-jump" onSubmit={event => {
        event.preventDefault();
        const target = Number(jump);
        if (!disabled && /^\d+$/.test(jump) && target >= 1 && target <= pages) { onChange(target - 1); setJump(''); }
      }}><label>{t('pagination.goto')}<input type="number" inputMode="numeric" min={1} max={pages} step={1} required
        aria-label={t('pagination.page')} placeholder={String(page + 1)} disabled={disabled} value={jump} onChange={e => setJump(e.target.value)}/></label>
        <button disabled={disabled || !jump}>{t('pagination.go')}</button>
      </form>}
    </div>
  </nav>;
}
