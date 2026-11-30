import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { bridge } from '../bridge';
import { useStore } from '../store';
import { describeCron } from '../cronText';
import { Button, Input } from '../ds';
import type { EntrySummary, EntryDetail, LibrarySearchDTO, SessionResumeDTO, ScheduledTaskDTO, SourcePreviewDTO } from '../../../shared/protocol';

/** A temporary reader uses the same Engine read APIs, with no editing controls. */
export function RecoveryView() {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const { boot, collections, sessions, queue, notices } = useStore();
  const [tab, setTab] = React.useState<'library' | 'history' | 'tasks' | 'schedule'>('library');
  const [collection, setCollection] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [entries, setEntries] = React.useState<EntrySummary[]>([]);
  const [schedules, setSchedules] = React.useState<ScheduledTaskDTO[]>([]);
  const [detail, setDetail] = React.useState<{ title: string; text: string; entry?: EntryDetail; markdown?: boolean }>();
  const [source, setSource] = React.useState<SourcePreviewDTO>();
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const selection = React.useRef(0);
  React.useEffect(() => {
    if (!collection && collections.length) setCollection((collections.find(item => !item.output) ?? collections[0]).id);
  }, [collections, collection]);
  React.useEffect(() => {
    if (!boot?.recoveryCopy || !collection) return;
    let active = true;
    const work = query.trim()
      ? bridge.request<LibrarySearchDTO>({ kind: 'library.search', query, collection }).then(result => result.hits.map(hit => hit.entry))
      : bridge.request<EntrySummary[]>({ kind: 'library.entries', collection });
    void work.then(rows => { if (active) setEntries(rows); }, reason => { if (active) setError((reason as Error).message); });
    return () => { active = false; };
  }, [boot?.recoveryCopy, collection, query]);
  React.useEffect(() => {
    if (tab !== 'schedule' || !boot?.recoveryCopy) return;
    let active = true;
    void bridge.request<ScheduledTaskDTO[]>({ kind: 'schedule.list' }).then(rows => { if (active) setSchedules(rows); }, reason => { if (active) setError((reason as Error).message); });
    return () => { active = false; };
  }, [tab, boot?.recoveryCopy]);
  const select = async (read: () => Promise<NonNullable<typeof detail>>) => {
    const id = ++selection.current; setError(''); setBusy(true); setDetail(undefined); setSource(undefined);
    try { const result = await read(); if (id === selection.current) setDetail(result); }
    catch (reason) { if (id === selection.current) setError((reason as Error).message); }
    finally { if (id === selection.current) setBusy(false); }
  };
  const open = (entry: EntrySummary) => select(async () => {
    const result = await bridge.request<EntryDetail>(entry.sourceJobId ? { kind: 'library.sourceDocument', jobId: entry.sourceJobId }
      : { kind: 'library.entry', id: entry.id, collection: entry.collection, wikiPath: entry.wikiPath });
    return { title: result.title, text: result.content, entry: result, markdown: !result.outputFile && !result.sourceJobId };
  });
  const row = (key: string, title: string, secondary: string, onClick: () => void) => <button key={key} onClick={onClick}
    style={{ display: 'block', width: '100%', textAlign: 'left', padding: '10px 12px', border: 0, borderBottom: '1px solid var(--separator)', background: 'transparent', color: 'inherit', cursor: 'pointer' }}>
    <strong style={{ display: 'block', fontSize: 14, overflowWrap: 'anywhere' }}>{title}</strong>
    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{secondary}</span>
  </button>;
  return <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: 'var(--surface-window)' }}>
    <header style={{ padding: '14px 20px', borderBottom: '1px solid var(--separator)', display: 'flex', alignItems: 'center', gap: 16 }}>
      <div style={{ flex: 1, minWidth: 0 }}><strong>{t('recovery.title')}</strong><div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{t('recovery.hint')}</div>
        <div title={boot?.recoveryCopy} style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{boot?.recoveryCopy}</div></div>
      <Button variant="secondary" onClick={() => window.close()}>{t('recovery.close')}</Button>
    </header>
    <nav aria-label={t('recovery.sections')} style={{ display: 'flex', padding: '10px 20px', gap: 8 }}>
      {(['library', 'history', 'tasks', 'schedule'] as const).map(value => <Button key={value} variant={tab === value ? 'secondary' : 'ghost'} aria-pressed={tab === value}
        onClick={() => { ++selection.current; setTab(value); setDetail(undefined); setSource(undefined); setError(''); setBusy(false); }}>{t(`recovery.${value}`)}</Button>)}
    </nav>
    {(error || notices.some(notice => notice.level !== 'info')) && <p role="alert" style={{ padding: '0 20px' }}>{error || notices.filter(notice => notice.level !== 'info').at(-1)?.text}</p>}
    <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
      <aside style={{ width: 310, flex: 'none', overflowY: 'auto', borderRight: '1px solid var(--separator)' }}>
        {tab === 'library' && <>
          <div style={{ padding: 12, display: 'grid', gap: 8 }}><select aria-label={t('recovery.collection')} value={collection} onChange={event => { ++selection.current; setCollection(event.target.value); setEntries([]); setDetail(undefined); setSource(undefined); setBusy(false); }}>
            {!collections.length && <option value="">{t('recovery.empty')}</option>}
            {collections.map(item => <option key={item.id} value={item.id}>{item.output ? t('nav.output') : item.id} · {item.count}</option>)}</select>
            <Input aria-label={t('recovery.search')} placeholder={t('recovery.search')} value={query} onChange={event => setQuery(event.target.value.slice(0, 500))} /></div>
          {entries.map((entry, index) => row(`${entry.wikiPath ?? entry.sourceJobId ?? entry.id}:${index}`, entry.title, entry.subpath ?? entry.collection, () => void open(entry)))}
        </>}
        {tab === 'history' && sessions.map(session => row(session.id, session.title, session.model, () => void select(async () => {
          const result = await bridge.request<SessionResumeDTO>({ kind: 'session.resume', sessionId: session.id });
          return { title: result.meta.title, text: result.display.map(message => message.role === 'tool'
            ? `${message.name}\n${message.resultPreview}` : `${message.role}\n${message.text}`).join('\n\n') };
        })))}
        {tab === 'tasks' && queue?.jobs?.map(job => row(job.id, job.title || job.file?.split(/[\\/]/).pop() || job.id, t(`recovery.status.${job.status}`, { defaultValue: job.status }), () => void select(async () => ({
          title: job.title || job.file?.split(/[\\/]/).pop() || job.id, text: [t(`recovery.status.${job.status}`, { defaultValue: job.status }), job.stage, job.collection, job.file, job.enqueuedAt, job.error].filter(Boolean).join('\n\n'),
        }))))}
        {tab === 'schedule' && schedules.map(task => row(task.id, task.title || task.id, t('recovery.runs', { count: task.runCount }), () => void select(async () => ({ title: task.title || task.id, text: task.input + '\n\n' + (task.schedule.kind === 'once' ? new Date(task.schedule.at).toLocaleString(locale) : `${describeCron(task.schedule.expr, locale)} · ${task.schedule.tz}`) + '\n\n' + t('recovery.runs', { count: task.runCount }) }))))}
      </aside>
      <main style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: '24px 36px' }}>
        {busy ? <p role="status">{t('recovery.loading')}</p> : !detail ? <p>{t('recovery.choose')}</p> : <article>
          <h1 style={{ fontSize: 25 }}>{detail.title}</h1>
          {detail.entry && <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>{detail.entry.collection} · {detail.entry.tags.map(tag => `#${tag}`).join(' ')} · {detail.entry.updated}</p>}
          {detail.entry && !detail.entry.outputFile && !detail.entry.sourceJobId && <Button variant="ghost" onClick={() => {
            if (source) { setSource(undefined); return; }
            const id = selection.current, entry = detail.entry!; setError('');
            void bridge.request<SourcePreviewDTO>({ kind: 'library.source', id: entry.id, wikiPath: entry.wikiPath, collection: entry.collection })
              .then(result => { if (id === selection.current) setSource(result); }, reason => { if (id === selection.current) setError((reason as Error).message); });
          }}>{source ? t('recovery.wiki') : t('recovery.source')}</Button>}
          <div style={{ fontSize: 15, lineHeight: 1.8, overflowWrap: 'anywhere' }}>
            {source ? <><p>{source.reason}{source.truncated && t('recovery.truncated')}</p><pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{source.text}</pre></>
              : detail.markdown ? <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children }) => <span>{children}</span>, img: ({ alt }) => <span>{alt}</span> }}>{detail.text}</ReactMarkdown>
              : <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{detail.text || detail.entry?.sourcePreview?.reason || detail.entry?.outputPreview?.reason || t('recovery.empty')}</pre>}
          </div>
        </article>}
      </main>
    </div>
  </div>;
}
