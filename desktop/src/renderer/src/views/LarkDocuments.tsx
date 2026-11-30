import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { bridge } from '../bridge';
import type { LarkConnectionDTO, LarkImportDTO, LarkReadDTO } from '../../../shared/protocol';

const Button = (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...props} className="ig-button"/>;
type Choice = { reference: string; title: string; child?: string; selectable: boolean };
type Node = { node_token: string; title: string; obj_type: string; has_child: boolean };
type Search = { title?: string; result_meta?: { url?: string } };
type Page<T> = { items: T[]; hasMore: boolean; nextCursor?: string };
type Document = { document_id: string; content: string; revision_id: number; tips?: string; reference_map?: Record<string, unknown> };

export function LarkDocuments({ connection, disabled, onBusyChange }: { connection: LarkConnectionDTO; disabled: boolean; onBusyChange: (busy: boolean) => void }) {
  const { t } = useTranslation(); const live = React.useRef(true); const operation = React.useRef<string | null>(null);
  const cancelled = React.useRef<string | null>(null);
  const cleanup = React.useRef<Promise<void> | null>(null);
  const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState('');
  const [query, setQuery] = React.useState(''); const [direct, setDirect] = React.useState('');
  const [spaces, setSpaces] = React.useState<Array<{ space_id: string; name: string }> | null>(null);
  const [location, setLocation] = React.useState<{ space: string; path: Array<{ id: string; title: string }> } | null>(null);
  const [choices, setChoices] = React.useState<Choice[]>([]); const [next, setNext] = React.useState<LarkReadDTO | null>(null);
  const [loaded, setLoaded] = React.useState(false);
  const [selected, setSelected] = React.useState<string[]>([]); const [preview, setPreview] = React.useState<Document | null>(null);
  const [result, setResult] = React.useState<LarkImportDTO | null>(null); const [matches, setMatches] = React.useState<Record<string, string>>({});
  const [processing, setProcessing] = React.useState<'source' | 'wiki'>('source');
  React.useEffect(() => { onBusyChange(busy); return () => onBusyChange(false); }, [busy, onBusyChange]);
  const errorText = (value: unknown) => {
    const code = typeof value === 'string' ? value : value instanceof Error ? /Lark ([a-z_]+)/.exec(value.message)?.[1] : undefined;
    return t(`lark.errors.${code ?? 'unknown'}`, { defaultValue: t('lark.errors.unknown') });
  };
  const cancel = async () => {
    if (cleanup.current) return cleanup.current;
    const id = operation.current; if (!id) return;
    cancelled.current = id;
    cleanup.current = bridge.request({ kind: 'lark.cancel', operationId: id })
      .then(() => {}, e => { if (live.current) setError(errorText(e)); })
      .finally(() => { cleanup.current = null; });
    return cleanup.current;
  };
  React.useEffect(() => { live.current = true; return () => { live.current = false; void cancel(); }; }, []);
  const run = async <T,>(action: (id: string) => Promise<T>, accept: (value: T) => void, acceptCancelled = false) => {
    if (operation.current || disabled) return;
    const id = crypto.randomUUID(); operation.current = id; setBusy(true); setError('');
    try { const value = await action(id); if (live.current && operation.current === id && (acceptCancelled || cancelled.current !== id)) accept(value); }
    catch (e) { if (live.current) setError(errorText(e)); }
    finally {
      await cleanup.current;
      if (operation.current === id) operation.current = null;
      if (live.current) setBusy(false);
    }
  };
  const read = <T,>(id: string, input: LarkReadDTO) => bridge.request<T>({ kind: 'lark.read', operationId: id, expectedRevision: connection.revision, input }, { timeoutMs: 130000 });
  const select = (reference: string) => setSelected(old => old.includes(reference) ? old.filter(r => r !== reference) : old.length < 50 ? [...old, reference] : old);
  const page = (input: LarkReadDTO, append = false) => void run(id => read<Page<Node> | Page<Search>>(id, input), data => {
    const incoming: Choice[] = input.action === 'nodes' ? (data as Page<Node>).items.map(node => ({
      reference: `https://www.${connection.brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/wiki/${node.node_token}`, title: node.title,
      child: node.has_child ? node.node_token : undefined, selectable: node.obj_type === 'docx',
    })) : (data as Page<Search>).items.filter(item => item.result_meta?.url).map(item => ({ reference: item.result_meta!.url!, title: item.title || item.result_meta!.url!, selectable: true }));
    setChoices(old => [...new Map([...(append ? old : []), ...incoming].map(c => [c.reference, c])).values()]);
    setNext(data.hasMore && data.nextCursor ? { ...input, cursor: data.nextCursor } : null);
    setPreview(null); setLoaded(true);
  });
  const search = () => { setLocation(null); setSpaces(null); setChoices([]); setNext(null); setLoaded(false); page({ action: 'search', query }); };
  const loadSpaces = () => void run(id => read<Array<{ space_id: string; name: string }>>(id, { action: 'spaces' }), value => {
    setSpaces(value); setChoices([]); setNext(null); setLocation(null); setPreview(null); setLoaded(false);
  });
  const nodes = (space: string, chain: Array<{ id: string; title: string }> = []) => {
    setLocation({ space, path: chain }); setSpaces(null); setChoices([]); setNext(null); setLoaded(false); page({ action: 'nodes', space, parent: chain.at(-1)?.id });
  };
  const show = (reference: string) => void run(id => read<Document>(id, { action: 'document', reference }), setPreview);
  // A stopped batch can still report documents committed before cancellation.
  const submit = () => void run(id => bridge.request<LarkImportDTO>({ kind: 'lark.import', operationId: id, expectedRevision: connection.revision,
    selected, reuseWikiPaths: matches, processing }, { timeoutMs: 620000 }), value => { setResult(value); setSelected(value.remaining); if (value.error) setError(errorText(value.error)); }, true);
  const locked = disabled || busy;
  return <section className="lk-documents">
    <h3>{t('lark.documents')}</h3>
    <fieldset className="ig-fieldset" disabled={locked}>
      {connection.capabilities.includes('documents') && <label className="ig-field"><span>{t('lark.search')}</span><div className="ig-inline"><input value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); search(); } }}/><Button onClick={search}>{t('lark.searchButton')}</Button></div></label>}
      {connection.capabilities.includes('wiki') && <div className="ig-inline"><Button onClick={loadSpaces}>{t('lark.spaces')}</Button><Button onClick={() => nodes('my_library')}>{t('lark.personalLibrary')}</Button></div>}
      <label className="ig-field"><span>{t('lark.documentUrl')}</span><input value={direct} onChange={e => setDirect(e.target.value)} placeholder="https://…/docx/…"/></label>
      <div className="ig-inline"><Button disabled={!direct.trim()} onClick={() => show(direct.trim())}>{t('lark.preview')}</Button><Button disabled={!direct.trim() || selected.length >= 50} onClick={() => { const ref = direct.trim(); setSelected(old => old.includes(ref) ? old : [...old, ref]); setDirect(''); }}>{t('lark.addSelection')}</Button></div>
      {spaces && <div className="ig-permissions">{spaces.map(space => <Button key={space.space_id} onClick={() => nodes(space.space_id)}>{space.name}</Button>)}{!spaces.length && <p>{t('lark.noSpaces')}</p>}</div>}
      {location && <div className="ig-inline"><Button onClick={() => nodes(location.space)}>{t('lark.root')}</Button>{location.path.map((node, i) => <Button key={node.id} onClick={() => nodes(location.space, location.path.slice(0, i + 1))}>{node.title}</Button>)}</div>}
      <div className="lk-choices">{choices.map(choice => <div key={choice.reference}><label><input type="checkbox" disabled={!choice.selectable || (selected.length >= 50 && !selected.includes(choice.reference))} checked={selected.includes(choice.reference)} onChange={() => select(choice.reference)}/><span>{choice.title}</span></label>
        {choice.selectable && <Button onClick={() => show(choice.reference)}>{t('lark.preview')}</Button>}
        {choice.child && location && <Button onClick={() => nodes(location.space, [...location.path, { id: choice.child!, title: choice.title }])}>{t('lark.children')}</Button>}
      </div>)}</div>
      {loaded && !choices.length && <p>{t('lark.noResults')}</p>}
      {next && <Button onClick={() => page(next, true)}>{t('lark.more')}</Button>}
      {selected.length > 0 && <><details><summary>{t('lark.selected', { count: selected.length })}</summary>{selected.map(reference => <div className="ig-inline" key={reference}><span className="ig-authorization-url">{reference}</span><Button onClick={() => select(reference)}>{t('lark.unselect')}</Button></div>)}</details>
        <label className="ig-field"><span>{t('settings.sourceProcessing')}</span><select value={processing} onChange={e => setProcessing(e.target.value as 'source' | 'wiki')}>
          <option value="source">{t('settings.collectFirst')}</option><option value="wiki">{t('settings.autoWiki')}</option></select><small>{t('settings.importProcessingHint')}</small></label>
        <Button onClick={submit}>{t('lark.importSelected', { count: selected.length })}</Button></>}
    </fieldset>
    {preview && <details className="lk-preview pith-md" open><summary>{t('lark.preview')}</summary><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ img: ({ alt }) => <span>[{alt || t('lark.resource')}]</span>,
      a: ({ href, children }) => <a href={href} onClick={e => { e.preventDefault(); if (href && /^https?:\/\//i.test(href)) void window.pith.openSource(href).then(r => { if (live.current && !r.ok) setError(t('lark.errors.browser_failed')); }, () => { if (live.current) setError(t('lark.errors.browser_failed')); }); }}>{children}</a> }}>{preview.content}</ReactMarkdown>
      {preview.tips && <p className="ig-note">{preview.tips}</p>}<p className="ig-note">{t('lark.resourceHint')}</p></details>}
    {result && <div className="wr-results" role="status">{result.items.map(item => <div key={item.reference}><strong>{choices.find(c => c.reference === item.reference)?.title ?? item.reference}</strong><p>{t(`lark.result.${item.status}`)}</p>
      {item.candidates && <label className="ig-field"><span>{t('lark.match')}</span><select disabled={locked} value={matches[item.reference] ?? ''} onChange={e => setMatches(old => ({ ...old, [item.reference]: e.target.value }))}><option value="">{t('lark.chooseMatch')}</option>{item.candidates.map(c => <option value={c.wikiPath} key={c.wikiPath}>{c.title} · {c.wikiPath}</option>)}</select></label>}
    </div>)}</div>}
    {busy && <div className="ig-inline"><span role="status">{t('lark.working')}</span><Button onClick={cancel}>{t('lark.cancel')}</Button></div>}
    {error && <p className="ig-error" role="alert">{error}</p>}
  </section>;
}
