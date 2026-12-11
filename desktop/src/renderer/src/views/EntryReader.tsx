import React from 'react';
import { ArrowUpRight, FileText, MoreHorizontal, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { LocalLink } from '../components/LocalLink';
import type { EntryDetail, SourcePreviewDTO, OutputOriginsDTO } from '../../../shared/protocol';
import { bridge } from '../bridge';
import { useStore } from '../store';
import { WikiEditor } from './WikiEditor';
import { GenerateWikiVersion } from './GenerateWikiVersion';
import { ExportMarkdown } from './ExportMarkdown';
import { SourceLocation } from './SourceLocation';
import { resolveSourceAnchor, type SourceAnchor } from '../../../../../src/wiki/sourceAnchor.js';
const OutputPdf = React.lazy(() => import('./OutputPdf'));

export function EntryReader() {
  const entry = useStore(s => s.entry);
  const anchor = useStore(s => s.entrySourceAnchor);
  if (entry?.outputFile) return <OutputArticle key={entry.wikiPath} entry={entry} />;
  if (entry?.sourceJobId) return <SourceArticle key={entry.sourceJobId} entry={entry} anchor={anchor} />;
  if (entry) return <Article key={entry.wikiPath ?? `${entry.collection}/${entry.id}`} entry={entry} anchor={anchor} />;
  return <section className="ar-reader"><header className="ar-toolbar"><FileText size={17} /><span>资料阅读</span></header>
    <div className="ar-placeholder"><FileText size={32} /><h2>选择一份资料开始阅读</h2><p>整理后的内容和原文，都在这里。</p></div>
  </section>;
}

function OutputArticle({ entry }: { entry: EntryDetail }) {
  const [exporting, setExporting] = React.useState(false);
  const [showOrigins, setShowOrigins] = React.useState(false);
  const [error, setError] = React.useState('');
  const [imageFailed, setImageFailed] = React.useState(false);
  return <section className="ar-reader">
    <header className="ar-toolbar titlebar-drag"><FileText size={17}/><span>输出</span>
      <div className="ar-toolbar-actions"><button className="ar-source-link" onClick={() => setExporting(true)}>导出副本</button>
        <button className="ar-source-link" onClick={() => {
          setError(''); void window.pith.revealSource(entry.sourceValue!).then(result => {
            if (!result.ok) setError(result.error ?? '无法定位此文件。');
          }).catch(reason => setError((reason as Error).message));
        }}>在文件管理器中查看<ArrowUpRight size={14}/></button></div>
    </header>
    <div className="ar-scroll"><article className="ar-article">
      <header className="ar-article-heading"><h1>{entry.title}</h1><p className="ar-meta">
        {entry.outputFile?.extension || '文件'} · {entry.outputFile?.bytes.toLocaleString()} 字节</p></header>
      {entry.outputPreview?.reason ? <p className="ar-status">{entry.outputPreview.reason}</p>
        : entry.outputPreview?.pdfBase64 ? <React.Suspense fallback={<p role="status">正在加载 PDF 预览…</p>}><OutputPdf base64={entry.outputPreview.pdfBase64}/></React.Suspense>
        : entry.outputPreview?.imageDataUrl ? imageFailed
          ? <p className="ar-status" role="alert">图片无法解码，文件可能已损坏。仍可导出原始文件副本。</p>
          : <img className="ar-output-image" src={entry.outputPreview.imageDataUrl} alt={entry.title}
              onError={() => setImageFailed(true)} style={{ display: 'block', maxWidth: '100%', height: 'auto', margin: '0 auto' }}/>
        : <pre className="ar-original">{entry.content || '文件内容为空。'}</pre>}
      {entry.outputPreview?.truncated && <p className="ar-status">当前仅显示前段，导出副本包含完整文件。</p>}
      {error && <p role="alert">{error}</p>}
      <details className="ar-info" onToggle={event => { if (event.currentTarget.open) setShowOrigins(true); }}>
        <summary>文件信息</summary><dl><dt>位置</dt><dd>{entry.sourceValue}</dd><dt>更新时间</dt><dd>{entry.updated}</dd>
          {showOrigins && entry.wikiPath && <OutputOrigins wikiPath={entry.wikiPath}/>}</dl>
      </details>
    </article></div>
    {exporting && entry.wikiPath && <ExportMarkdown outputFile wikiPath={entry.wikiPath} onClose={() => setExporting(false)}/>}
  </section>;
}

function SourceArticle({ entry, anchor }: { entry: EntryDetail; anchor?: SourceAnchor }) {
  const setNav = useStore(s => s.setNav);
  const controlTask = useStore(s => s.controlTask);
  const canControl = useStore(s => s.queue?.canControl);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const preview = entry.sourcePreview;
  const collected = entry.sourceProcessing === 'source' && entry.sourceStatus === 'completed';
  const statuses: Record<string, string> = { pending: '等待整理', running: '正在处理', dead: '整理失败', paused: '已暂停',
    cancelled: '整理已取消', needs_attention: '需要核对', completed: 'Wiki 结果暂不可用' };
  return <section className="ar-reader">
    <header className="ar-toolbar titlebar-drag"><FileText size={17}/><span>原文阅读</span>
      <div className="ar-toolbar-actions"><button className="ar-source-link" onClick={() => setNav('dashboard')}>查看处理任务</button></div>
    </header>
    <div className="ar-scroll"><article className="ar-article">
      <header className="ar-article-heading"><h1>{entry.title}</h1><p className="ar-meta">原文 · {collected ? '原文已保存，尚未生成 Wiki' : statuses[entry.sourceStatus ?? ''] ?? '尚未生成 Wiki'}</p></header>
      {collected && <div><button disabled={busy || !canControl} onClick={() => {
        setBusy(true); setError(''); void controlTask(entry.sourceJobId!, 'generateWiki')
          .catch(error => setError((error as Error).message)).finally(() => setBusy(false));
      }}>{busy ? '正在提交…' : '生成 Wiki'}</button><p className="ar-source-path">使用保留的完整原文调用已配置的模型，原文保持不变。当前预览可能只显示部分内容。</p></div>}
      <p className="ar-status">{preview?.available ? '这份资料尚未生成可用的 Wiki，已保存的原文可阅读和检索。' : '这份资料尚未生成可用的 Wiki，原文暂不支持文字预览。'}查看原文不会重新执行整理。</p>
      {preview?.available ? <>
        {preview.from === 'cache' && <p className="ar-source-path">已保存的原文解析文本</p>}
        <SourceText preview={preview} anchor={anchor}/>
        {preview.truncated && <p className="ar-status">当前仅显示部分原文，请在原应用中继续阅读。</p>}
      </> : <><p>{preview?.reason ?? '暂无可读文本。'}</p><SourceText preview={preview} anchor={anchor}/></>}
      <details className="ar-info"><summary>资料信息</summary><dl><dt>所属集合</dt><dd>{entry.collection}</dd>
        <dt>来源位置</dt><dd>{entry.sourceValue}</dd><dt>收录时间</dt><dd>{entry.ingestedAt}</dd></dl></details>
      <SourceOpenActions entry={entry}/>
      {error && <p role="alert">{error}</p>}
    </article></div>
  </section>;
}

function Article({ entry, anchor }: { entry: EntryDetail; anchor?: SourceAnchor }) {
  const actions = React.useRef<HTMLDetailsElement>(null);
  const closeActions = (restoreFocus: boolean) => {
    if (!actions.current?.open) return;
    actions.current.open = false;
    if (restoreFocus) actions.current.querySelector('summary')?.focus();
  };
  const [sourceOpen, setSourceOpen] = React.useState(!!anchor);
  React.useEffect(() => { if (anchor) setSourceOpen(true); }, [anchor]);
  const [editing, setEditing] = React.useState<'edit' | 'history' | null>(null);
  const [generating, setGenerating] = React.useState(false);
  const [exporting, setExporting] = React.useState(false);
  const [relocating, setRelocating] = React.useState(false);
  const [showOrigins, setShowOrigins] = React.useState(false);
  const openEntry = useStore(s => s.openEntry);
  const openLibrarySearch = useStore(s => s.openLibrarySearch);
  const openInChat = useStore(s => s.openInChat);
  const setNav = useStore(s => s.setNav);
  const output = useStore(s => s.collections.find(c => c.id === entry.collection)?.output);
  const source = useSourceOpening(entry);
  return <section className="ar-reader">
    <header className="ar-toolbar titlebar-drag"><FileText size={17} /><span>{output ? '输出' : '资料阅读'}</span>
      <div className="ar-toolbar-actions">{!output && <button className="ar-source-link" disabled={source.busy || !source.target} title={!source.target ? '未记录可打开的原文位置' : '用系统默认应用打开原文'} onClick={() => void source.open(false)}>查看原文<ArrowUpRight size={14} /></button>}
        <details ref={actions} className="ar-more" onKeyDown={event => {
          if (event.key === 'Escape' && actions.current?.open) { event.preventDefault(); event.stopPropagation(); closeActions(true); }
        }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) closeActions(false); }}>
          <summary className="ar-icon" aria-label="更多操作" title="更多操作"><MoreHorizontal size={20} /></summary>
          <div className="ar-actions" onClick={event => {
            // Modal effects capture this visible trigger as their return target,
            // rather than a button hidden by the collapsed action list.
            if ((event.target as HTMLElement).closest('button')) closeActions(true);
          }}>{!output && <>
            {source.chooseApp && <button disabled={source.busy} onClick={() => void source.open(true)}>选择应用打开原文…</button>}
            <button onClick={() => setSourceOpen(true)}>预览原文</button>
          </>}{entry.wikiPath && <>
            <button onClick={() => setEditing('edit')}>编辑文章</button>
            <button onClick={() => setEditing('history')}>历史版本</button>
            <button onClick={() => setExporting(true)}>导出 Markdown</button>
            {!output && entry.canRelocateSource && <button onClick={() => setRelocating(true)}>确认原文新位置</button>}
            {!output && <button onClick={() => setGenerating(true)}>生成新版本</button>}
          </>}<button onClick={() => openInChat(entry)}>在聊天中打开</button>
            <button onClick={() => setNav('graph')}>查看知识图谱</button></div>
        </details>
      </div>
    </header>
    {!output && source.error && <p className="ar-status" role="alert">{source.error}</p>}
    <div className="ar-scroll"><article className="ar-article">
      <header className="ar-article-heading"><h1>{entry.title}</h1>
        <p className="ar-meta"><span>{output ? '输出文档' : 'Wiki'}</span>
          {entry.ingestedAt && <span>收录于 {entry.ingestedAt.slice(0, 10)}</span>}
          {entry.date && <span>内容日期 {entry.date}</span>}</p>
        {!!entry.tags.length && <div className="ar-tags" aria-label="文章标签">{[...new Set(entry.tags)].map(tag =>
          <button type="button" key={tag} title={`搜索标签：${tag}`} aria-label={`搜索标签：${tag}`}
            onClick={() => openLibrarySearch([tag])}># {tag}</button>)}</div>}
      </header>
      <div className="pith-md ar-body">{entry.content
        ? <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: LocalLink }}>{entry.content}</ReactMarkdown>
        : <p className="ar-empty-body">这份资料暂无正文。</p>}</div>
      {!!entry.related?.length && <aside className="ar-related"><h2>相关资料</h2>{entry.related.map(item =>
        <button key={item.wikiPath ?? item.id} onClick={() => void openEntry(item.id, item.collection, item.wikiPath)}>{item.title}<ArrowUpRight size={13} /></button>)}</aside>}
      <details className="ar-info" onToggle={event => { if (event.currentTarget.open) setShowOrigins(true); }}><summary>文章信息</summary><dl>
        <dt>所属集合</dt><dd>{output ? '输出' : entry.collection}</dd>
        <dt>来源位置</dt><dd>{entry.sourceValue ?? '未记录单独来源'}</dd>
        <dt>更新时间</dt><dd>{entry.updated}</dd>
        {entry.versionOf && <><dt>基于旧文章</dt><dd>{entry.versionOf.wikiPath}</dd></>}
        {output && showOrigins && entry.wikiPath && <OutputOrigins wikiPath={entry.wikiPath}/>}
      </dl></details>
    </article></div>
    {!output && sourceOpen && <SourceDialog entry={entry} anchor={anchor} onClose={() => setSourceOpen(false)} />}
    {generating && entry.wikiPath && <GenerateWikiVersion wikiPath={entry.wikiPath} sourceType={entry.sourceType} onClose={() => setGenerating(false)}/>}
    {exporting && entry.wikiPath && <ExportMarkdown outputFile={output} wikiPath={entry.wikiPath} onClose={() => setExporting(false)}/>}
    {relocating && entry.wikiPath && <SourceLocation wikiPath={entry.wikiPath} onClose={() => setRelocating(false)}/>}
    {editing && entry.wikiPath && <WikiEditor wikiPath={entry.wikiPath} historyFirst={editing === 'history'} onClose={() => setEditing(null)}
      onSaved={() => openEntry(entry.id, entry.collection, entry.wikiPath)} />}
  </section>;
}

export function OutputOrigins({ wikiPath }: { wikiPath: string }) {
  const [origins, setOrigins] = React.useState<OutputOriginsDTO | null>(null);
  const [loadError, setLoadError] = React.useState(false);
  const [actionError, setActionError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [retry, setRetry] = React.useState(0);
  const lifetime = React.useRef(0);
  const opening = React.useRef<AbortController | null>(null);
  const selectSession = useStore(s => s.selectSession);
  const openEntry = useStore(s => s.openEntry);
  React.useEffect(() => {
    const version = ++lifetime.current;
    setOrigins(null); setLoadError(false); setActionError(''); setBusy(false);
    void bridge.request<OutputOriginsDTO>({ kind: 'library.outputOrigins', wikiPath })
      .then(value => { if (version === lifetime.current) setOrigins(value); })
      .catch(() => { if (version === lifetime.current) setLoadError(true); });
    return () => { ++lifetime.current; opening.current?.abort(); opening.current = null; };
  }, [wikiPath, retry]);
  const runOpen = async (action: (signal: AbortSignal) => Promise<boolean | void>, message: string) => {
    if (opening.current) return;
    const controller = new AbortController(); opening.current = controller;
    const version = lifetime.current;
    setBusy(true); setActionError('');
    try {
      const ok = await action(controller.signal);
      if (ok === false && version === lifetime.current && !controller.signal.aborted) setActionError(message);
    } catch { if (version === lifetime.current && !controller.signal.aborted) setActionError(message); }
    finally {
      if (opening.current === controller) opening.current = null;
      if (version === lifetime.current) setBusy(false);
    }
  };
  const references = origins?.references ?? [];
  const external = origins?.externalReferences ?? [];
  return <><dt>原文引用</dt><dd>
    {!origins && !loadError && <span role="status">正在查找原文引用…</span>}
    {origins?.referencesScope === 'session' && (references.length > 0 || external.length > 0) &&
      <p className="ar-reference-note">来自关联会话的阅读记录。</p>}
    <ul className="ar-reference-list" aria-label="原文引用">
      {references.map(ref => <li key={`${ref.sourceJobId ? `source:${ref.sourceJobId}` : ref.wikiPath ?? ref.id}:${ref.sourceAnchor?.revision ?? ''}:${ref.sourceAnchor?.start ?? ''}:${ref.sourceAnchor?.end ?? ''}`}>
        <button type="button" className="ar-source-link" disabled={busy} title={ref.sourceAnchor?.quote ?? ref.title}
          onClick={() => void runOpen(signal => openEntry(ref.id, ref.collection, ref.wikiPath, ref.sourceJobId, ref.sourceAnchor, signal), '引用资料暂时无法打开，请重试。')}>
          {ref.title}<ArrowUpRight size={13}/></button>
        <small>{ref.collection === 'output' ? '输出' : ref.collection}{ref.sourceAnchor ? ref.sourceAnchor.page ? ` · PDF 第 ${ref.sourceAnchor.page} 页` : ' · 原文片段' : ref.sourceJobId ? ' · 原文' : ''}</small>
      </li>)}
      {external.map((ref, index) => <li key={`${ref.provider}:${ref.url ?? ref.title}:${index}`}>
        {ref.url ? <button type="button" className="ar-source-link" disabled={busy}
          onClick={() => void runOpen(async () => { const result = await window.pith.openSource(ref.url!); return result.ok; }, '原文链接暂时无法打开，请重试。')}>
          {ref.title}<ArrowUpRight size={13}/></button> : <span>{ref.title}</span>}
        <small>{ref.provider === 'weread' ? '微信读书' : '飞书'}{!ref.url && ' · 未记录原文链接'}</small>
      </li>)}
    </ul>
    {origins && !references.length && !external.length && <span>未找到可核实的原文引用。</span>}
    {loadError && <div role="alert">原文引用暂时无法加载。<button type="button" onClick={() => setRetry(value => value + 1)}>重试</button></div>}
    {actionError && <p role="alert">{actionError}</p>}
  </dd><dt>相关会话</dt><dd>
    {origins?.sessions.map(session => <div key={session.id}><button type="button" className="ar-source-link" disabled={busy}
      onClick={() => void runOpen(() => selectSession(session.id), '关联会话暂时无法打开，请重试。')}>
      {session.title || '未命名会话'}<ArrowUpRight size={13}/></button>
      <span> · {session.relation === 'summary' ? '总结来源' : '曾写入此文件'}</span></div>)}
    {origins && !origins.sessions.length && <span>未找到可核实的会话关联，文件仍可正常使用。</span>}
    {origins && (origins.incomplete || origins.unavailable > 0) && <p>部分历史记录未能检查，结果可能不完整。</p>}
  </dd></>;
}

function useSourceOpening(entry: EntryDetail) {
  const target = entry.sourceOpenPath || entry.sourceValue;
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const chooseApp = Boolean(target?.startsWith('/') && typeof window !== 'undefined' && window.pith.canChooseSourceApp && !window.pith.recoveryWindow);
  const open = async (choose: boolean) => {
    if (!target || busy) return;
    setBusy(true); setError('');
    try {
      const result: { ok: boolean; cancelled?: boolean; error?: string } = choose
        ? await window.pith.openSourceWith(target) : await window.pith.openSource(target);
      if (!result.ok && !result.cancelled) setError(result.error ?? '原文暂时无法打开。');
    } catch { setError('原文暂时无法打开，请稍后重试。'); }
    finally { setBusy(false); }
  };
  return { target, busy, error, chooseApp, open };
}

function SourceOpenActions({ entry }: { entry: EntryDetail }) {
  const { target, busy, error, chooseApp, open } = useSourceOpening(entry);
  if (!target) return null;
  return <div className="ar-source-open">
    <div className="ar-source-open-actions">
      <button className="ar-source-link" disabled={busy} onClick={() => void open(false)}>
        {entry.sourceOpenPath ? '打开保留原图' : /^https?:\/\//i.test(target) ? '在浏览器中打开' : '用默认应用打开'}<ArrowUpRight size={14}/>
      </button>
      {chooseApp && <button className="ar-source-link" disabled={busy} onClick={() => void open(true)}>选择应用打开…</button>}
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

function SourceDialog({ entry, anchor, onClose }: { entry: EntryDetail; anchor?: SourceAnchor; onClose: () => void }) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = React.useState<SourcePreviewDTO | null>(null);
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    let active = true;
    const previous = document.activeElement as HTMLElement | null;
    const node = dialog.current!;
    node.showModal();
    void bridge.request<SourcePreviewDTO>({ kind: 'library.source', id: entry.id, collection: entry.collection, wikiPath: entry.wikiPath })
      .then(result => { if (active) setPreview(result); })
      .catch(error => { if (active) setError((error as Error).message); });
    return () => { active = false; node.close(); previous?.focus(); };
  }, [entry.id, entry.collection, entry.wikiPath]);
  return <dialog ref={dialog} className="ar-dialog ar-source-dialog" aria-labelledby="source-preview-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header><h2 id="source-preview-title">原文</h2><button className="ar-icon" aria-label="关闭原文" onClick={onClose}><X size={18} /></button></header>
    <div className="ar-dialog-content"><p className="ar-source-path">{entry.sourceValue ?? '未记录来源位置'}</p>
      <SourceOpenActions entry={entry}/>
      {!preview && !error && <p role="status">正在读取…</p>}
      {error && <p role="alert">{error}</p>}
      {preview?.available ? <>
        {preview.from === 'cache' && <p className="ar-source-path">保留的原文转换文本</p>}
        <SourceText preview={preview} anchor={anchor}/>
        {preview.truncated && <p className="ar-status">文件较大，当前显示前 1 MB 内容，可打开原文件继续阅读。</p>}
      </> : preview && <><p>{preview.reason}</p><SourceText preview={preview} anchor={anchor}/></>}
      {error && anchor && <p className="ar-status">未能读取引用对应的原文，请稍后重试。</p>}

    </div>
  </dialog>;
}

/** Text-only rendering: stored excerpts never become HTML or an assumed page. */
export function SourceText({ preview, anchor }: { preview?: SourcePreviewDTO; anchor?: SourceAnchor }) {
  const selected = React.useRef<HTMLElement>(null);
  const status = anchor ? resolveSourceAnchor(preview ?? { available: false, text: '' }, anchor) : undefined;
  React.useEffect(() => {
    if (status === 'matched') {
      selected.current?.scrollIntoView({ block: 'center' });
      selected.current?.focus({ preventScroll: true });
    }
  }, [anchor, status]);
  const messages = {
    changed: '原文版本已变化，无法确认旧引用位置。以下为当前内容，未自动定位。',
    unavailable: '引用对应的原文暂不可读取，已有 Wiki 和会话仍保留。',
    outside_preview: '引用位置超出当前预览范围，可在原应用中继续查看。',
    invalid: '这条引用的位置记录不可用，已保留资料打开方式。',
  };
  const range = (start: number, end: number) => {
    const text = preview?.text ?? '';
    if (status !== 'matched' || !anchor || anchor.end <= start || anchor.start >= end) return text.slice(start, end);
    const from = Math.max(start, anchor.start), to = Math.min(end, anchor.end);
    return <>{text.slice(start, from)}<mark className="ar-source-highlight"
      ref={anchor.start >= start ? selected : undefined} tabIndex={-1} aria-label="引用的原文片段">{text.slice(from, to)}</mark>{text.slice(to, end)}</>;
  };
  return <>
    {status && status !== 'matched' && <div className="ar-status" role="status"><p>{messages[status]}</p>
      {anchor && <blockquote>当时引用：{anchor.quote}</blockquote>}</div>}
    {preview?.available && (preview.pages ? preview.pages.map(page => <section className="ar-pdf-page" key={page.page} aria-label={`PDF 第 ${page.page} 页`}>
      <h3>PDF 第 {page.page} 页</h3><pre className="ar-original">{range(page.start, page.end)}</pre>
      {!preview.text.slice(page.start, page.end).trim() && <p className="ar-source-path">{preview.truncated && page.end === preview.text.length
        ? '此页文字尚未完整读取，可在原应用中继续查看。' : '此页未提取到文字，可能为空白页或图片页。'}</p>}
    </section>) : <pre className="ar-original">{range(0, preview.text.length)}</pre>)}
  </>;
}
