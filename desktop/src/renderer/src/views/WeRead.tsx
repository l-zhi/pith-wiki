import React from 'react';
import { useTranslation } from 'react-i18next';
import { bridge } from '../bridge';
import type { WeReadImportDTO, WeReadNotebookDTO, WeReadStatusDTO, WeReadTestDTO } from '../../../shared/protocol';

type Scope = 'shelf' | 'notes' | 'stats';
const scopes: Scope[] = ['shelf', 'notes', 'stats'];
const Button = (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...props} className="ig-button"/>;

export function WeRead({ onStatus }: { onStatus: (status: WeReadStatusDTO) => void }) {
  const { t } = useTranslation();
  const [status, setStatus] = React.useState<WeReadStatusDTO | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [key, setKey] = React.useState(''); const [accountId, setAccountId] = React.useState('');
  const [label, setLabel] = React.useState(''); const [capabilities, setCapabilities] = React.useState<Scope[]>(['notes']);
  const [saved, setSaved] = React.useState(false);
  const [updateAvailable, setUpdateAvailable] = React.useState(false);
  const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState('');
  const [books, setBooks] = React.useState<WeReadNotebookDTO[] | null>(null);
  const [selected, setSelected] = React.useState<string[]>([]); const [filter, setFilter] = React.useState('');
  const [matches, setMatches] = React.useState<Record<string, string>>({});
  const [result, setResult] = React.useState<WeReadImportDTO | null>(null);
  const [processing, setProcessing] = React.useState<'source' | 'wiki'>('source');

  const alive = React.useRef(true); const operation = React.useRef<string | null>(null);
  const receiptOperation = React.useRef<string | null>(null);
  const running = React.useRef(false);
  const cleanup = React.useRef<Promise<void> | null>(null);
  const cancelledOperation = React.useRef<string | null>(null);
  const loadGeneration = React.useRef(0);
  const errorText = (value: unknown) => {
    const code = typeof value === 'string' ? value : value instanceof Error ? /WeRead (?:import )?([a-z_]+)/.exec(value.message)?.[1] : undefined;
    return t(`weread.errors.${code ?? 'unknown'}`, { defaultValue: t('weread.errors.unknown') });
  };
  const accept = (next: WeReadStatusDTO) => { setStatus(next); onStatus(next); };
  const load = async () => {
    const generation = ++loadGeneration.current;
    setSaved(false); setUpdateAvailable(false); setKey(''); setBooks(null); setSelected([]); setMatches({}); setResult(null);
    await cancel();
    if (!alive.current || generation !== loadGeneration.current) return;
    const next = await bridge.request<WeReadStatusDTO>({ kind: 'weread.status' });
    if (!alive.current || generation !== loadGeneration.current) return;
    accept(next); setEditing(next.status === 'unconfigured' || next.status === 'retest'); setLabel(next.label ?? t('weread.defaultLabel'));
    setAccountId(next.accountId ?? (next.accounts.length ? '' : 'new')); setCapabilities(next.status === 'disabled' ? [] : next.capabilities.length ? next.capabilities : ['notes']);
  };
  const cancel = async () => {
    if (cleanup.current) return cleanup.current;
    const ids = new Set([operation.current, receiptOperation.current].filter((id): id is string => !!id));
    cancelledOperation.current = operation.current;
    receiptOperation.current = null;
    if (alive.current) setSaved(false);
    if (!ids.size) return;
    if (alive.current) setBusy(true);
    cleanup.current = Promise.all([...ids].map(operationId => bridge.request({ kind: 'weread.cancel', operationId })))
      .then(() => {})
      .finally(() => {
        cleanup.current = null;
        if (alive.current && !running.current) setBusy(false);
      });
    return cleanup.current;
  };
  const invalidate = () => { setSaved(false); setUpdateAvailable(false); setError(''); void cancel().catch(() => {}); };
  React.useEffect(() => {
    alive.current = true; void load().catch(e => { if (alive.current) setError(errorText(e)); });
    return () => { alive.current = false; ++loadGeneration.current; void cancel().catch(() => {}); };
  }, []);
  const run = async (action: () => Promise<void>) => {
    if (running.current || cleanup.current) return;
    running.current = true;
    setBusy(true); setError('');
    try { await action(); } catch (e) { if (alive.current) setError(errorText(e)); }
    finally {
      try { await cleanup.current; } catch (e) { if (alive.current) setError(errorText(e)); }
      running.current = false; operation.current = null;
      if (alive.current) setBusy(false);
    }
  };
  const connect = () => void run(async () => {
    const id = crypto.randomUUID(); operation.current = id; setSaved(false); setUpdateAvailable(false);
    const tested = await bridge.request<WeReadTestDTO>({ kind: 'weread.test', operationId: id, expectedRevision: status!.revision,
      key: key || undefined, accountId, label }, { timeoutMs: 70000 });
    if (!alive.current || cancelledOperation.current === id) return;
    receiptOperation.current = id;
    const next = await bridge.request<WeReadStatusDTO>({ kind: 'weread.save', token: tested.token, capabilities });
    receiptOperation.current = null;
    if (!alive.current) return;
    accept(next); setAccountId(next.accountId!); setKey(''); setEditing(false); setSaved(true); setUpdateAvailable(tested.notice === 'update_available');
    setBooks(null); setSelected([]); setResult(null);
  });
  const changeCapabilities = (scope: Scope, enabled: boolean) => {
    if (running.current || cleanup.current) return;
    const next = enabled ? [...capabilities, scope] : capabilities.filter(value => value !== scope);
    setSaved(false); setUpdateAvailable(false);
    // A new account needs its key checked once. Existing bindings apply each toggle immediately.
    if (!status?.accountId || status.status === 'retest' || !!key || accountId !== status.accountId) { setCapabilities(next); return; }
    void run(async () => {
      const updated = await bridge.request<WeReadStatusDTO>({ kind: 'weread.capabilities', expectedRevision: status.revision, capabilities: next });
      if (!alive.current) return;
      accept(updated); setCapabilities(updated.status === 'disabled' ? [] : updated.capabilities); setSaved(true);
      setBooks(null); setSelected([]); setMatches({}); setResult(null);
    });
  };
  const read = (target: Scope) => void run(async () => {
    const id = crypto.randomUUID(); operation.current = id;
    const data = await bridge.request<any>({ kind: 'weread.read', operationId: id, expectedRevision: status!.revision, target }, { timeoutMs: 70000 });
    if (!alive.current || cancelledOperation.current === id) return;
    if (target === 'notes') { setBooks(data); setSelected([]); setMatches({}); setResult(null); }
  });
  const submit = () => void run(async () => {
    const id = crypto.randomUUID(); operation.current = id;
    const next = await bridge.request<WeReadImportDTO>({ kind: 'weread.import', operationId: id, expectedRevision: status!.revision,
      selected, reuseWikiPaths: matches, processing }, { timeoutMs: 620000 });
    if (!alive.current) return;
    setResult(next); setSelected(next.remaining); if (next.error) setError(errorText(next.error));
  });
  const visible = books?.filter(book => `${book.title} ${book.author ?? ''}`.toLowerCase().includes(filter.toLowerCase())) ?? [];
  return <div className="ig-form">
    {!status ? <>{!error && <p>{t('integrations.loading')}</p>}{error && <Button disabled={busy} onClick={() => void run(load)}>{t('integrations.refresh')}</Button>}</> : <>
      <div className="ig-inline"><strong>{status.label ?? t('weread.defaultLabel')}</strong><span className="ig-status">{t(`weread.state.${status.status}`)}</span></div>
      <p className="ig-note">{t('weread.instantHint')}</p>
      <fieldset className="ig-fieldset wr-permissions" disabled={busy}>
        <div className="ig-permissions">{scopes.map(scope => <label key={scope}>
          <input type="checkbox" checked={capabilities.includes(scope)} onChange={e => changeCapabilities(scope, e.target.checked)}/>
          <span>{t(`weread.scope.${scope}`)}<small>{t(`weread.scopeHint.${scope}`)}</small></span>
        </label>)}</div>
      </fieldset>
      {saved && <p className="ig-note" role="status">{t('weread.applied')}</p>}
      {saved && updateAvailable && <p className="ig-note" role="status">{t('weread.updateAvailable')}</p>}
      <details className="wr-settings" open={editing} onToggle={e => { const open = e.currentTarget.open; if (!busy) { setEditing(open); if (!open && status.accountId) { setKey(''); setAccountId(status.accountId); setLabel(status.label ?? ''); setCapabilities(status.status === 'disabled' ? [] : status.capabilities); } } }}>
        <summary>{t('weread.credentials')}</summary>
        <p className="ig-lead">{t('weread.setup')}</p>
        <div className="ig-help"><Button onClick={() => { void window.pith.openSource('https://weread.qq.com/r/weread-skills').then(r => { if (alive.current && !r.ok) setError(t('weread.errors.browser_failed')); }).catch(() => { if (alive.current) setError(t('weread.errors.browser_failed')); }); }}>{t('weread.getKey')}</Button></div>
        <fieldset className="ig-fieldset" disabled={busy}>
          <label className="ig-field"><span>API Key</span><input type="password" value={key} autoComplete="off" placeholder={status.keyConfigured ? t('weread.keepKey') : 'wrk-…'} onChange={e => { invalidate(); setKey(e.target.value); }}/></label>
          {status.accounts.length > 0 && <label className="ig-field"><span>{t('weread.account')}</span><select value={accountId} onChange={e => { invalidate(); setAccountId(e.target.value); setLabel(status.accounts.find(a => a.accountId === e.target.value)?.label ?? t('weread.defaultLabel')); }}>
            <option value="" disabled>{t('weread.chooseAccount')}</option>
            {status.accounts.map(a => <option key={a.accountId} value={a.accountId}>{t('weread.sameAccount', { name: a.label })}</option>)}
            <option value="new">{t('weread.newAccount')}</option></select><small>{t('weread.accountHint')}</small></label>}
          <label className="ig-field"><span>{t('weread.label')}</span><input value={label} maxLength={100} onChange={e => { invalidate(); setLabel(e.target.value); }}/></label>
          <Button disabled={!accountId || !label.trim() || !capabilities.length || (!key && !status.keyConfigured)} onClick={connect}>{t('weread.connect')}</Button>
        </fieldset>
      </details>
      {status.status === 'ready' && !editing && status.capabilities.includes('notes') && <details className="wr-settings wr-import" onToggle={e => { if (e.currentTarget.open && !books && !busy) read('notes'); }}>
        <summary>{t('weread.optionalImport')}</summary>
        {!books && !busy && error && <Button onClick={() => read('notes')}>{t('integrations.refresh')}</Button>}
        {books && <><label className="ig-field"><span>{t('weread.selectBooks')}</span><input value={filter} placeholder={t('weread.filter')} onChange={e => setFilter(e.target.value)}/></label>
          <div className="ig-permissions wr-books">{visible.map(book => <label key={book.bookId}><input type="checkbox" checked={selected.includes(book.bookId)} disabled={busy || (selected.length >= 50 && !selected.includes(book.bookId))} onChange={e => setSelected(old => e.target.checked ? [...old, book.bookId] : old.filter(id => id !== book.bookId))}/>
            <span><strong>{book.title}</strong><small>{book.author} · {t('weread.counts', { highlights: book.noteCount, thoughts: book.reviewCount, bookmarks: book.bookmarkCount })}</small></span></label>)}</div>
          {!visible.length && <p>{t('weread.empty')}</p>}
          <label className="ig-field"><span>{t('settings.sourceProcessing')}</span><select disabled={busy} value={processing} onChange={e => setProcessing(e.target.value as 'source' | 'wiki')}>
            <option value="source">{t('settings.collectFirst')}</option><option value="wiki">{t('settings.autoWiki')}</option></select><small>{t('settings.importProcessingHint')}</small></label>
          <p className="ig-note">{t('weread.importHint')}</p><Button disabled={busy || !selected.length} onClick={submit}>{t('weread.import', { count: selected.length })}</Button>
        </>}
        {result && <div className="wr-results" role="status">{result.items.map(item => <div key={item.bookId}><strong>{books?.find(book => book.bookId === item.bookId)?.title ?? item.bookId}</strong><p>{t(`weread.result.${item.status}`)}</p>
          {item.candidates && <label className="ig-field"><span>{t('weread.match')}</span><select value={matches[item.bookId] ?? ''} disabled={busy} onChange={e => setMatches(old => ({ ...old, [item.bookId]: e.target.value }))}>
            <option value="">{t('weread.chooseMatch')}</option>{item.candidates.map(c => <option key={c.wikiPath} value={c.wikiPath}>{c.title} · {c.wikiPath}</option>)}</select></label>}
        </div>)}</div>}
      </details>}
      <p className="ig-note">{t('weread.retention')}</p>
    </>}
    {busy && <div className="ig-inline" role="status"><span>{t('weread.working')}</span>{operation.current && <Button onClick={() => { void cancel().catch(e => { if (alive.current) setError(errorText(e)); }); }}>{t('weread.cancel')}</Button>}</div>}
    {error && <p className="ig-error" role="alert">{error}</p>}
  </div>;
}
