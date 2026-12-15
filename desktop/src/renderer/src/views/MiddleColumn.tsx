import React from 'react';
import {
  ChevronRight,
  FileText,
  Folder,
  MessageCircle,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { browserPath, collectionBrowseRoot, folderEntries, folderView, folderLabel, sortOutputReports } from '../libraryTree';
import { collectTagFacets, matchesTagFilter } from '../../../shared/libraryTagFilters';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import { Button, EntryListItem, IconButton, Input, Spinner, StatusDot } from '../ds';
import { useStore } from '../store';
import { ImportButton } from './FileImport';
import { CreateWiki } from './CreateWiki';
import { LIST_PAGE_SIZE, ListPagination, useListPage } from '../components/ListPagination';
import { TagFilter } from '../components/TagFilter';

/**
 * 中栏：nav=library/inbox → 条目列表（设计稿 EntryList.jsx）；
 *      nav=chat          → 会话列表（Claude Code 桌面端布局）。
 * dashboard 不渲染中栏。
 */
export function MiddleColumn() {
  const nav = useStore((s) => s.nav);
  const collection = useStore(s => s.collection);
  const path = useStore(s => s.libraryPath);
  const browseRevision = useStore(s => s.libraryBrowseRevision);
  const focusAfterNavigation = React.useRef(false);
  if (nav !== 'chat' && nav !== 'library') return null;
  return nav === 'chat' ? <SessionList /> : <EntryColumn key={JSON.stringify([collection, path, browseRevision])} focusAfterNavigation={focusAfterNavigation} />;
}

function ColumnShell({ children }: { children: React.ReactNode }) {
  return (
    <section
      style={{
        width: 'var(--list-col-w)',
        flex: 'none',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--surface-window)',
        borderRight: '0.5px solid var(--separator)',
      }}
    >
      {children}
    </section>
  );
}

function ColumnHeader({
  icon,
  title,
  subtitle,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="titlebar-drag" style={{ flex: 'none', padding: '16px 16px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
        <span style={{ display: 'inline-flex', color: 'var(--status-watch)' }}>{icon}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2
            style={{
              margin: 0,
              fontSize: 'var(--text-title-3)',
              fontWeight: 700,
              letterSpacing: 'var(--tracking-tight)',
              color: 'var(--text-primary)',
            }}
          >
            {title}
          </h2>
          {subtitle && <p style={{ margin: 0, fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>{subtitle}</p>}
        </div>
        {action}
      </div>
    </div>
  );
}

/* ───────── entries（library） ───────── */

function EntryColumn({ focusAfterNavigation }: { focusAfterNavigation: React.MutableRefObject<boolean> }) {
  const [creating, setCreating] = React.useState(false);
  const [tags, setTags] = React.useState<string[]>([]);
  const [untagged, setUntagged] = React.useState(false);
  const filtering = tags.length > 0 || untagged;
  const collection = useStore(s => s.collection);
  const entries = useStore(s => s.entries);
  const path = useStore(s => s.libraryPath);
  const selected = useStore(s => s.entry);
  const openEntry = useStore(s => s.openEntry);
  const refreshEntries = useStore(s => s.refreshEntries);
  const enterFolder = useStore(s => s.enterFolder);
  const goToPath = useStore(s => s.goToPath);
  const loading = useStore(s => s.libraryLoading);
  const error = useStore(s => s.libraryError);
  const output = useStore(s => s.collections.find(c => c.id === collection)?.output);
  const subtree = React.useMemo(() => folderEntries(entries, path), [entries, path]);
  const facets = React.useMemo(() => collectTagFacets(subtree, tags, untagged), [subtree, tags, untagged]);
  const browseRoot = React.useMemo(() => collectionBrowseRoot(entries), [entries]);
  const { folders, atLevel } = React.useMemo(() => {
    const view = filtering
      ? { folders: [], atLevel: subtree.filter(entry => matchesTagFilter(entry.tags, tags, untagged)) }
      : folderView(entries, path);
    return output ? { ...view, atLevel: sortOutputReports(view.atLevel) } : view;
  }, [entries, path, output, subtree, filtering, tags, untagged]);
  const isSelected = (entry: typeof entries[number]) => selected?.id === entry.id
    && selected?.wikiPath === entry.wikiPath && selected?.sourceJobId === entry.sourceJobId;
  const selectedIndex = atLevel.findIndex(isSelected);
  const browsePosition = React.useRef<{ page: number; top: number } | null>(null);
  const restoreBrowse = React.useRef(false);
  const skipSelectionReveal = React.useRef(false);
  const filterKey = JSON.stringify([tags, untagged]);
  const paging = useListPage(folders.length + atLevel.length,
    JSON.stringify([collection, path, filterKey, filtering ? null : [selected?.id, selected?.wikiPath, selected?.sourceJobId]]),
    restoreBrowse.current ? browsePosition.current?.page ?? 0
      : filtering || selectedIndex < 0 ? 0 : Math.floor((folders.length + selectedIndex) / LIST_PAGE_SIZE));
  // Folders and files share one page budget; preserve folder-first ordering.
  const [viewport, setViewport] = React.useState({ top: 0, height: 660 });
  const total = folders.length + atLevel.length;
  const rowHeight = filtering ? 62 : 44;
  const start = output ? Math.max(0, Math.min(total - 1, Math.floor(viewport.top / rowHeight) - 6)) : paging.start;
  const end = output ? Math.min(total, Math.ceil((viewport.top + viewport.height) / rowHeight) + 6) : paging.end;
  const visibleFolders = folders.slice(start, end);
  const visibleEntries = atLevel.slice(Math.max(0, start - folders.length), Math.max(0, end - folders.length));
  const list = React.useRef<HTMLDivElement>(null);
  const changeTags = (next: string[], withoutTags: boolean) => {
    if (!filtering && (next.length || withoutTags)) browsePosition.current = { page: paging.page, top: list.current?.scrollTop ?? 0 };
    restoreBrowse.current = filtering && !next.length && !withoutTags;
    setTags(next); setUntagged(withoutTags);
  };
  React.useLayoutEffect(() => {
    if (list.current) {
      list.current.scrollTop = restoreBrowse.current ? browsePosition.current?.top ?? 0 : 0;
      if (restoreBrowse.current) {
        paging.setPage(paging.page);
        skipSelectionReveal.current = true;
        browsePosition.current = null;
      }
      if (output) setViewport({ top: list.current.scrollTop, height: list.current.clientHeight });
      if (focusAfterNavigation.current) (list.current.querySelector<HTMLButtonElement>('button') ?? list.current).focus();
    }
    restoreBrowse.current = false;
    focusAfterNavigation.current = false;
  }, [collection, path, filterKey, output ? 0 : paging.page]);
  React.useLayoutEffect(() => {
    const element = list.current;
    if (!element || !output) return;
    const measure = () => setViewport({ top: element.scrollTop, height: element.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(element); measure();
    return () => observer.disconnect();
  }, [output]);
  React.useLayoutEffect(() => {
    const element = list.current;
    if (!element || !output) return;
    if (!filtering && !skipSelectionReveal.current && selectedIndex >= 0) {
      const top = (folders.length + selectedIndex) * rowHeight;
      if (top < element.scrollTop || top + rowHeight > element.scrollTop + element.clientHeight) {
        element.scrollTop = Math.max(0, top - 88);
      }
    }
    skipSelectionReveal.current = false;
    setViewport({ top: element.scrollTop, height: element.clientHeight });
  }, [output, collection, path, selectedIndex, folders.length, filtering, rowHeight]);
  const retryEntries = async () => {
    const container = list.current;
    if (!container) return;
    // The retry button disappears during refresh. Keep focus within the list,
    // then restore a useful target only if the user has not moved elsewhere.
    container.focus();
    await refreshEntries();
    requestAnimationFrame(() => {
      if (list.current !== container || document.activeElement !== container) return;
      (container.querySelector<HTMLButtonElement>('[role="alert"] button, button[aria-current="true"]')
        ?? container.querySelector<HTMLButtonElement>('.lb-item') ?? container).focus();
    });
  };
  const title = output ? '输出' : collection ?? '资料';
  return <ColumnShell><div className="lb-browser" style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
    <header className="lb-header titlebar-drag"><Folder size={19} /><h2 title={title}>{title}</h2>
      <button className="lb-icon global-search-trigger" title="新建文档" aria-label="新建文档" onClick={() => setCreating(true)}><Plus size={19}/></button></header>
    {!output && <ImportButton />}
    {path.length > 0 && <nav className="lb-breadcrumbs" aria-label="文件夹路径"><div>
      <button onClick={() => { focusAfterNavigation.current = true; goToPath(0); }}>{title}</button>
      {path.map((part, index) => <React.Fragment key={index}><ChevronRight size={12} />
        <button title={part} aria-current={index === path.length - 1 ? 'location' : undefined} onClick={() => { focusAfterNavigation.current = true; goToPath(index + 1); }}>{folderLabel(part)}</button>
      </React.Fragment>)}
    </div></nav>}
    {(facets.tagFacets.length > 0 || facets.untaggedCount > 0 || filtering) && <div className="lb-tag-bar">
      <TagFilter facets={facets.tagFacets} selectedTags={tags} untagged={untagged} untaggedCount={facets.untaggedCount}
        total={filtering ? total : subtree.length} onChange={changeTags} disabled={loading}/>
    </div>}
    {filtering && <div className="lb-tag-filter-count" role="status">找到 {total} 篇 · 含子文件夹</div>}
    {!output && <ListPagination total={folders.length + atLevel.length} page={paging.page} disabled={loading}
      onChange={page => { focusAfterNavigation.current = true; paging.setPage(page); }} />}
    <div className={'lb-items' + (output ? ' lb-continuous' : '')} ref={list} tabIndex={-1} aria-label="当前文件夹内容" aria-busy={loading}
      onScroll={event => { if (output) setViewport({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight }); }}>
      {error && <div className="lb-empty" role="alert"><p>{error}</p><button onClick={() => void retryEntries()}>重新加载</button></div>}
      {output && <div aria-hidden="true" style={{ height: start * rowHeight }}/>}
      {visibleFolders.map(folder => <button className="lb-item lb-folder" key={folder.segment} title={folder.segment} onClick={() => { focusAfterNavigation.current = true; enterFolder(folder.segment); }}>
        <Folder size={19} /><span className="lb-item-text"><strong>{folder.name}</strong></span>
        <span className="lb-folder-count" title="包含子文件夹的资料数">{folder.count}</span><ChevronRight size={14} />
      </button>)}
      {!output && visibleFolders.length > 0 && visibleEntries.length > 0 && <div className="lb-divider" />}
      {visibleEntries.map(entry => <button aria-current={isSelected(entry) ? true : undefined} className={'lb-item' + (filtering ? ' lb-filtered-file' : '') + (isSelected(entry) ? ' selected' : '')}
        key={entry.sourceJobId ? `source:${entry.sourceJobId}` : entry.wikiPath ?? `${entry.collection}/${entry.subpath}/${entry.id}`} title={entry.sourcePath ?? entry.wikiPath}
        onClick={() => void openEntry(entry.id, entry.collection, entry.wikiPath, entry.sourceJobId, undefined, undefined, { preserveBrowsePath: true })}>
        <FileText size={18} /><span className="lb-item-text"><strong>{entry.title}</strong>
          {filtering && <small>{browserPath(entry, browseRoot).slice(path.length).map(folderLabel).join(' / ') || '当前文件夹'}</small>}
        </span><span className="lb-file-type">{entry.outputFile ? entry.outputFile.extension || '文件' : entry.sourceExtension || (entry.sourceJobId ? '原文' : 'MD')}</span>
      </button>)}
      {output && <div aria-hidden="true" style={{ height: Math.max(0, total - end) * rowHeight }}/>}
      {!error && !folders.length && !atLevel.length && <div className="lb-empty"><Folder size={28} />
        <strong>{loading ? '正在加载…' : filtering ? '没有同时符合这些标签的资料' : '这里还没有资料'}</strong>
        {!loading && (filtering ? <div className="lb-tag-filter-empty-actions">
          {tags.length > 1 && <button onClick={() => changeTags(tags.slice(0, -1), false)}>移除最后一个标签</button>}
          <button onClick={() => changeTags([], false)}>清除标签</button>
        </div> : <p>从监听文件夹或已连接的来源收集资料。</p>)}</div>}
    </div>
    <footer className="lb-footer">{filtering ? `${atLevel.length} 份匹配资料` : `${folders.length} 个文件夹 · ${atLevel.length} 份资料`}</footer>
    {creating && <CreateWiki onClose={() => setCreating(false)}/>}
  </div></ColumnShell>;
}

function EmptyNote({ text }: { text: string }) {
  return (
    <p style={{ padding: '24px 14px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 'var(--text-subhead)' }}>
      {text}
    </p>
  );
}

/* ───────── sessions（chat） ───────── */

function SessionList() {
  const sessions = useStore((s) => s.sessions);
  const sessionsLoading = useStore(s => s.sessionsLoading);
  const sessionsError = useStore(s => s.sessionsError);
  const refreshSessions = useStore(s => s.refreshSessions);
  const active = useStore((s) => s.activeSession);
  const selectSession = useStore((s) => s.selectSession);
  const deleteSession = useStore((s) => s.deleteSession);
  const renameSession = useStore((s) => s.renameSession);
  const newSession = useStore((s) => s.newSession);
  const chat = useStore((s) => s.chat);
  const activeIndex = sessions.findIndex(session => session.id === active);
  const rowHeight = 74;
  const [viewport, setViewport] = React.useState(() => ({ top: Math.max(0, activeIndex - 3) * rowHeight, height: 740 }));
  const { t } = useTranslation();

  // 双击标题进入行内重命名；删除是两步确认（再点一次红色 ✓，3s 超时还原）。
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState('');
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const pending = React.useRef(false);
  const cancelled = React.useRef(false);
  const list = React.useRef<HTMLDivElement>(null);
  const restoreFocus = React.useRef<string | null>(null);
  // Keep a small window of rows mounted while exposing one continuous scrollbar.
  const start = Math.max(0, Math.min(sessions.length - 1, Math.floor(viewport.top / rowHeight) - 6));
  const end = Math.min(sessions.length, Math.ceil((viewport.top + viewport.height) / rowHeight) + 6);
  const indices = Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
  const editingIndex = sessions.findIndex(session => session.id === editingId);
  if (editingIndex >= 0 && !indices.includes(editingIndex)) indices.push(editingIndex);
  indices.sort((a, b) => a - b);
  React.useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const measure = () => setViewport({ top: element.scrollTop, height: element.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  React.useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    if (activeIndex >= 0) {
      const top = activeIndex * rowHeight;
      if (top < element.scrollTop || top + rowHeight > element.scrollTop + element.clientHeight) {
        element.scrollTop = Math.max(0, top - rowHeight * 3);
      }
    }
    setViewport({ top: element.scrollTop, height: element.clientHeight });
  }, [active, activeIndex]);
  React.useLayoutEffect(() => {
    const id = restoreFocus.current;
    if (!id || editingId || saving) return;
    restoreFocus.current = null;
    const row = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-session-id]') ?? []).find(item => item.dataset.sessionId === id);
    (row?.querySelector<HTMLButtonElement>('button') ?? list.current?.querySelector<HTMLButtonElement>('button[aria-current="true"]') ?? list.current)?.focus();
  }, [editingId, saving, sessions]);
  const startRename = (id: string, title: string) => {
    if (pending.current) return;
    cancelled.current = false; setActionError(null); setEditingId(id); setDraft(title);
  };
  const [confirmId, setConfirmId] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!confirmId) return;
    const t = setTimeout(() => setConfirmId(null), 3000);
    return () => clearTimeout(t);
  }, [confirmId]);

  const commitRename = async () => {
    if (!editingId || pending.current || cancelled.current) return;
    if (!draft.trim()) { setActionError(t('sessions.emptyTitle')); return; }
    pending.current = true; setSaving(true); setActionError(null);
    try {
      await renameSession(editingId, draft.trim());
      restoreFocus.current = editingId; setEditingId(null);
    } catch { setActionError(t('sessions.renameFailed')); }
    finally { pending.current = false; setSaving(false); }
  };
  const retrySessions = async () => {
    try {
      await refreshSessions();
      (list.current?.querySelector<HTMLButtonElement>('button[aria-current="true"]') ?? list.current)?.focus();
    } catch { /* The list retains the read error for another attempt. */ }
  };
  const remove = async (id: string) => {
    if (pending.current) return;
    pending.current = true; setSaving(true); setActionError(null);
    try { await deleteSession(id); restoreFocus.current = id; }
    catch { setActionError(t('sessions.deleteFailed')); }
    finally { pending.current = false; setSaving(false); }
  };

  return (
    <ColumnShell>
      <ColumnHeader
        icon={<Sparkles size={18} />}
        title={t('sessions.title')}
        subtitle={sessionsError ? t('sessions.unavailable') : sessionsLoading ? t('sessions.loading') : t('sessions.subtitle', { n: sessions.length })}
        action={
          <span style={{ display: 'inline-flex', gap: 4 }}>
            <IconButton title={t('sessions.refresh')} disabled={sessionsLoading || saving} onClick={() => { void refreshSessions().catch(() => {}); }}>
              <RefreshCw size={16} />
            </IconButton>
            <IconButton title={t('sessions.newChat')} onClick={() => void newSession()}>
              <Plus size={17} />
            </IconButton>
          </span>
        }
      />
      {sessionsError && <div className="session-list-error" role="alert" style={{ padding: '0 14px', fontSize: 13 }}>
        <p>{sessionsError}</p>
        <Button size="sm" variant="secondary" disabled={sessionsLoading} onClick={() => { void retrySessions(); }}>{t('sessions.retry')}</Button>
      </div>}
      {actionError && <p className="session-action-error" role="alert" style={{ padding: '0 14px', fontSize: 13, color: 'var(--status-dead)' }}>{actionError}</p>}
      <div className="session-list" ref={list} tabIndex={-1} aria-label={t('sessions.title')} aria-busy={saving || sessionsLoading}
        onScroll={event => { const element = event.currentTarget; setViewport({ top: element.scrollTop, height: element.clientHeight }); }}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowAnchor: 'none', padding: '0 8px 12px' }}>
        <div style={{ position: 'relative', height: sessions.length * rowHeight }}>
        {indices.map(index => {
          const s = sessions[index];
          const rowStyle: React.CSSProperties = { position: 'absolute', top: index * rowHeight, left: 0, right: 0, height: rowHeight - 2 };
          const live = chat[s.id];
          const busy = live?.busy ?? s.busy;
          const pendingApproval = (live?.items.some((i) => i.kind === 'approval' && i.decided === null) ?? false) || Boolean(s.pendingApprovalId);

          if (editingId === s.id) {
            return (
              <div key={s.id} data-session-id={s.id} style={{ ...rowStyle, padding: '8px 10px', boxSizing: 'border-box' }}>
                <Input
                  size="sm"
                  autoFocus
                  aria-label={t('sessions.renameNamed', { title: s.title })}
                  aria-invalid={!!actionError}
                  readOnly={saving}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') { e.preventDefault(); void commitRename(); }
                    if (e.key === 'Escape' && !pending.current) {
                      e.preventDefault(); cancelled.current = true; restoreFocus.current = s.id;
                      setActionError(null); setEditingId(null);
                    }
                  }}
                  onBlur={() => void commitRename()}
                />
              </div>
            );
          }

          const confirming = confirmId === s.id;
          return (
            <div
              key={s.id} data-session-id={s.id} style={rowStyle}
              onDoubleClick={event => { if (!(event.target as HTMLElement).closest('[data-session-action]')) startRename(s.id, s.title); }}
            >
              <EntryListItem
                icon={<MessageCircle size={14} />}
                title={s.title}
                summary={t('sessions.meta', { n: s.msgCount, model: s.model })}
                updated={relDay(s.updatedAt)}
                selected={active === s.id}
                trailing={
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {pendingApproval && <StatusDot tone="running" pulse size={7} />}
                    {busy && <Spinner size={12} />}
                    <button type="button" data-session-action="rename" disabled={saving}
                      aria-label={t('sessions.renameNamed', { title: s.title })}
                      title={t('sessions.rename')}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        startRename(s.id, s.title);
                      }}
                      style={{ display: 'inline-flex', color: 'var(--text-secondary)', cursor: 'pointer', padding: 4, border: 0, background: 'transparent', borderRadius: 4 }}
                    >
                      <Pencil size={13} />
                    </button>
                    <button type="button" data-session-action="delete" disabled={saving || busy}
                      aria-label={t(confirming ? 'sessions.confirmNamed' : 'sessions.deleteNamed', { title: s.title })}
                      title={confirming ? t('sessions.deleteConfirm') : t('sessions.delete')}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        if (confirming) {
                          setConfirmId(null);
                          void remove(s.id);
                        } else {
                          setConfirmId(s.id);
                        }
                      }}
                      style={{
                        padding: 4, border: 0, background: 'transparent', borderRadius: 4,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                        cursor: 'pointer',
                        color: confirming ? 'var(--status-dead)' : 'var(--text-secondary)',
                        fontSize: 'var(--text-caption)',
                        fontWeight: 600,
                      }}
                    >
                      <Trash2 size={13} />
                      {confirming && t('sessions.confirmBadge')}
                    </button>
                  </span>
                }
                onClick={() => { void selectSession(s.id).catch(() => {}); }}
              />
            </div>
          );
        })}
        </div>
        {sessionsLoading && <p role="status" style={{ padding: '12px 14px', fontSize: 13 }}>{t('sessions.loading')}</p>}
        {!sessionsLoading && !sessionsError && sessions.length === 0 && (
          <p style={{ padding: '24px 14px', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 'var(--text-subhead)' }}>
            {t('sessions.empty')}
          </p>
        )}
      </div>
    </ColumnShell>
  );
}

function relDay(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '';
  const m = Math.floor(ms / 60_000);
  if (m < 1) return i18n.t('time.now');
  if (m < 60) return i18n.t('time.minutes', { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return i18n.t('time.hours', { n: h });
  return i18n.t('time.days', { n: Math.floor(h / 24) });
}
