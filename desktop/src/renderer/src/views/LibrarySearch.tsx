import React from 'react';
import { FileText, X } from 'lucide-react';
import type { LibrarySearchDTO } from '../../../shared/protocol';
import { bridge } from '../bridge';
import { useStore } from '../store';
import { folderLabel } from '../libraryTree';
import { TagFilter } from '../components/TagFilter';

export function GlobalLibrarySearch() {
  const open = useStore(s => s.globalSearchOpen);
  return open ? <SearchDialog /> : null;
}

export function SearchDialog() {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const collections = useStore(s => s.collections);
  const openEntry = useStore(s => s.openEntry);
  const [query, setQuery] = React.useState('');
  const [includeOriginals, setIncludeOriginals] = React.useState(false);
  const [collection, setCollection] = React.useState('');
  const [tags, setTags] = React.useState<string[]>(() => useStore.getState().globalSearchTags);
  const [untagged, setUntagged] = React.useState(false);
  const recent = !query.trim() && !tags.length && !untagged;
  const [offset, setOffset] = React.useState(0);
  const [result, setResult] = React.useState<LibrarySearchDTO | null>(null);
  const [facets, setFacets] = React.useState<Pick<LibrarySearchDTO, 'tagFacets' | 'untaggedCount' | 'total'> | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [opening, setOpening] = React.useState(false);
  const [error, setError] = React.useState<'search' | 'open' | null>(null);
  const [retry, setRetry] = React.useState(0);
  const requestVersion = React.useRef(0);
  const debounceNext = React.useRef(false);
  const items = React.useRef<HTMLDivElement>(null);
  const openingRequest = React.useRef<AbortController | null>(null);
  const cancelOpening = () => { openingRequest.current?.abort(); setOpening(false); };
  const close = () => { ++requestVersion.current; cancelOpening(); useStore.setState({ globalSearchOpen: false, globalSearchTags: [] }); };
  const changeFilters = (clearResults = false) => {
    ++requestVersion.current;
    cancelOpening(); setIncludeOriginals(false); setOffset(0); setError(null);
    setResult(null);
    if (clearResults) setFacets(null);
    if (items.current) items.current.scrollTop = 0;
  };
  const changeTags = (value: string[], withoutTags: boolean) => {
    changeFilters(); setTags(value); setUntagged(withoutTags);
  };
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const node = dialog.current!;
    node.showModal();
    node.querySelector('input')?.focus();
    return () => { ++requestVersion.current; openingRequest.current?.abort(); node.close(); previous?.focus(); };
  }, []);
  React.useEffect(() => bridge.onEvent(event => {
    if (!['library.changed', 'engine.ready', 'engine.disconnected', 'session.accessChanged'].includes(event.kind)) return;
    ++requestVersion.current;
    openingRequest.current?.abort(); setOpening(false); setResult(null); setFacets(null); setOffset(0);
    setIncludeOriginals(false); setRetry(value => value + 1);
  }), []);
  React.useEffect(() => {
    const version = ++requestVersion.current;
    setError(null);
    setLoading(true);
    const delay = debounceNext.current && query.trim() ? 250 : 0;
    debounceNext.current = false;
    const timer = setTimeout(() => {
      void bridge.request<LibrarySearchDTO>({ kind: 'library.search', query, collection: collection || undefined,
        tags, untagged, offset, includeOriginals }, { timeoutMs: includeOriginals ? 60_000 : 15_000 })
        .then(value => {
          if (version !== requestVersion.current) return;
          setFacets({ tagFacets: value.tagFacets, untaggedCount: value.untaggedCount, total: value.total });
          setResult(previous => {
            if (!offset || !previous) return value;
            const identity = (hit: LibrarySearchDTO['hits'][number]) => hit.entry.sourceJobId
              ? `source:${hit.entry.sourceJobId}` : hit.entry.wikiPath ?? `${hit.entry.collection}/${hit.entry.id}`;
            const existing = new Set(previous.hits.map(identity));
            return { ...value, hits: [...previous.hits, ...value.hits.filter(hit => !existing.has(identity(hit)))] };
          });
        })
        .catch(() => { if (version === requestVersion.current) setError('search'); })
        .finally(() => { if (version === requestVersion.current) setLoading(false); });
    }, delay);
    return () => { ++requestVersion.current; clearTimeout(timer); };
  }, [query, collection, tags, untagged, includeOriginals, offset, retry]);
  return <dialog ref={dialog} className="global-library-search" aria-labelledby="global-search-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <div className="lb-search">
      <div className="lb-search-controls">
        <div className="lb-search-heading"><strong id="global-search-title">搜索资料</strong>
          <button className="lb-icon" aria-label="关闭搜索" onClick={close}><X size={18} /></button></div>
        <input className="library-search-input" aria-label="搜索关键词" maxLength={500} placeholder="搜索标题、标签或 Wiki 内容…"
          value={query} onChange={event => { changeFilters(true); debounceNext.current = true; setQuery(event.target.value); }} />
        <div className="lb-search-filter-row">
          <label className="lb-search-scope"><span>路径</span><select aria-label="搜索路径" value={collection}
            onChange={event => { changeFilters(true); setCollection(event.target.value); }}>
            <option value="">全部资料</option>{collections.map(c => <option key={c.id} value={c.id}>{c.output ? '输出' : c.id}</option>)}
          </select></label>
          <TagFilter compact facets={facets?.tagFacets ?? []} selectedTags={tags} untagged={untagged} untaggedCount={facets?.untaggedCount ?? 0}
            total={facets?.total ?? 0} onChange={changeTags} disabled={opening} />
        </div>
        <div className="lb-result-count" role="status">{opening ? '正在打开资料…' : loading ? offset ? '正在加载更多…' : recent ? '正在加载最近资料…' : includeOriginals ? '正在搜索可读原文…' : '正在筛选资料…' : error === 'search' ? '搜索未完成' : result ? recent ? `最近收录 · ${result.hits.length} 篇` : `${result.total} 条结果${result.total > result.hits.length ? ` · 已显示 ${result.hits.length} 条` : ''}` : recent ? '最近收录' : '筛选结果'}</div>
      </div>
      <div className="lb-items" ref={items} aria-label="搜索结果" aria-busy={loading || opening}>
        {error && <div role="alert" className="lb-empty"><strong>{error === 'search' ? '搜索暂时不可用' : '资料未能打开'}</strong>
          <p>{error === 'search' ? '本次查询未完成，请稍后重试或缩小搜索范围。' : '请再次选择资料，或调整关键词重新搜索。'}</p>
          {error === 'search' && <button className="lb-search-retry" type="button" onClick={() => setRetry(value => value + 1)}>重试搜索</button>}
        </div>}

        {result?.hits.map(hit => <button type="button" className="lb-item" key={hit.entry.sourceJobId ? `source:${hit.entry.sourceJobId}` : hit.entry.wikiPath ?? `${hit.entry.collection}/${hit.entry.id}`}
          disabled={opening || loading} onClick={() => {
            openingRequest.current?.abort();
            const controller = new AbortController(); openingRequest.current = controller;
            setOpening(true); setError(null);
            void openEntry(hit.entry.id, hit.entry.collection, hit.entry.wikiPath, hit.entry.sourceJobId, undefined, controller.signal).then(ok => {
              if (controller.signal.aborted) return;
              if (ok) close(); else setError('open');
            }).finally(() => { if (!controller.signal.aborted) setOpening(false); });
          }}><FileText size={18} /><span className="lb-item-text"><strong>{hit.entry.title}</strong>
            <small title={hit.entry.sourcePath ?? hit.entry.wikiPath}>{hit.entry.collection}{hit.entry.browsePath?.length ? ` / ${hit.entry.browsePath.map(folderLabel).join('/')}` : hit.entry.subpath ? ` / ${hit.entry.subpath}` : ''} · {hit.entry.outputFile ? '输出文件' : hit.entry.sourceJobId ? '原文 · 尚无 Wiki' : recent ? 'Wiki' : hit.matchedIn === 'source' ? '原文匹配' : 'Wiki 匹配'}</small>
            {hit.snippet && <span className="library-search-snippet">{hit.snippet}</span>}</span></button>)}
        {!loading && result?.total === 0 && <div className="lb-empty"><strong>{recent ? '当前范围暂无资料' : '没有找到匹配资料'}</strong>
          <p>{recent ? '切换路径，或添加资料后再来查看。' : tags.length || untagged ? '减少标签条件，或调整关键词和路径。' : '试试其他关键词，或继续搜索原文。'}</p>
          {(tags.length > 0 || untagged) && <div className="lb-search-empty-actions">
            {tags.length > 1 && <button type="button" className="lb-search-retry" onClick={() => changeTags(tags.slice(0, -1), false)}>移除最后一个标签</button>}
            <button type="button" className="lb-search-retry" onClick={() => changeTags([], false)}>清除标签</button>
          </div>}
        </div>}
        {!recent && error !== 'search' && result && result.hits.length < result.total && <div className="lb-search-load-more">
          <button type="button" className="lb-search-retry" disabled={loading || opening} onClick={() => {
            if (offset === result.hits.length) setRetry(value => value + 1); else setOffset(result.hits.length);
          }}>{loading && offset ? '正在加载…' : '加载更多'}</button>
        </div>}
      </div>
      <footer className="lb-footer">
        {recent ? '输入关键词或选择标签查找资料。最近资料按收录时间排列，输出文件按修改时间排列。' : query.trim() ? <div className="library-search-coverage">
          <span>{includeOriginals ? '包含可读原文；云端文件可能需要更长时间。' : '查找标题、标签和 Wiki 内容，原文全文可按需搜索。'}</span>
          {!includeOriginals && !loading && <button type="button" className="lb-search-retry" onClick={() => {
            ++requestVersion.current; setOffset(0); setIncludeOriginals(true);
          }}>继续搜索原文</button>}
        </div> : '筛选当前范围内的资料，多个标签同时匹配。'}
        {result?.sourceWarning && <div role="status">{result.sourceWarning}</div>}
        {!!result && (result.sourceUnavailable > 0 || result.sourceTruncated > 0) && <div>
          原文覆盖不完整：{result.sourceUnavailable} 份暂不可读，{result.sourceTruncated} 份仅搜索部分内容。Wiki 正文仍参与检索。
        </div>}
      </footer>
    </div>
  </dialog>;
}
