import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, CircleSlash, FileText, Image as ImageIcon, LayoutDashboard, RefreshCw, Search, SlidersHorizontal, ArrowUpDown, ArrowUp, ArrowDown } from 'lucide-react';
import type { QueueImagePreviewDTO, QueueJobDTO } from '../../../shared/protocol';
import { bridge } from '../bridge';
import { useStore } from '../store';
import { SourceLocation } from './SourceLocation';
import { canBatchIgnore, taskSelection } from '../taskSelection';
import { ListPagination, useListPage } from '../components/ListPagination';
import { filterTasks, taskDateKey, taskStatusOptions, type TaskStatusFilter, type TaskFilters } from '../taskFilters';

import { sortTasks, taskSortColumns, taskName, taskCollection, taskStatusLabel, type TaskSort, type TaskSortKey } from '../taskSort';
import { TaskOverview } from '../components/TaskOverview';
import { FilterDatePicker } from '../components/FilterDatePicker';

const emptyFilters: TaskFilters = { keyword: '', source: '', status: '', from: '', to: '' };
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

function TaskDate({ value }: { value?: string }) {
  const day = taskDateKey(value);
  return <span className="td-cell td-date" title={day ? new Date(value!).toLocaleString() : '未记录加入时间'}>
    {day ? <time dateTime={value}>{day.replaceAll('-', '/')} {timeFormat.format(new Date(value!))}</time> : '—'}
  </span>;
}

function TaskImagePreview({ job, name }: { job: QueueJobDTO; name: string }) {
  const [preview, setPreview] = useState<QueueImagePreviewDTO | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    setPreview(null);
    void bridge.request<QueueImagePreviewDTO>({ kind: 'queue.imagePreview', id: job.id })
      .then(result => { if (active) setPreview(result); })
      .catch(() => { if (active) setPreview({ reason: '图片暂时无法读取，请稍后刷新预览。' }); });
    return () => { active = false; };
  }, [job.id, job.file, job.status, refresh]);
  return <figure className="td-image-preview" aria-label={`${name}的图片预览`}>
    <div className="td-image-frame">
      {preview?.dataUrl ? <img src={preview.dataUrl} alt={name} onError={() => setPreview({ reason: '图片无法显示，请检查原文件。' })}/>
        : <div className="td-image-placeholder" role="status"><ImageIcon size={24}/><span>{preview ? preview.reason || '暂无图片预览' : '正在加载图片…'}</span></div>}
    </div>
    <figcaption><span>原图预览</span>{preview && !preview.dataUrl && <button onClick={() => setRefresh(value => value + 1)}>刷新预览</button>}</figcaption>
  </figure>;
}

function TaskRow({ job, canControl, editing, selected, onSelect }: {
  job: QueueJobDTO; canControl: boolean; editing: boolean; selected: boolean; onSelect: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [log, setLog] = useState<string | null>(null);
  const [location, setLocation] = useState<string | null>(null);
  const controlTask = useStore(s => s.controlTask);
  const selectSession = useStore(s => s.selectSession);
  const openEntry = useStore(s => s.openEntry);
  const name = taskName(job);
  const image = !job.scheduled && /\.(png|jpe?g)$/i.test(job.file ?? '');
  const cancelling = job.status === 'running' && Boolean(job.cancelRequestedAt);
  const label = taskStatusLabel(job);
  const action = job.accessRestricted ? undefined : job.status === 'needs_attention' && !job.sourceLocationReview ? 'confirmRetry' : job.status === 'dead' ? 'retry' : job.status === 'paused' ? 'resume' : undefined;
  const actionLabel = job.sourceLocationReview ? '核对来源' : action === 'confirmRetry' ? '核对结果' : action === 'retry' ? '重试' : action === 'resume' ? '继续' : job.sessionId ? '打开会话' : job.sourceReady ? '查看原文' : job.result ? '查看结果' : '查看详情';
  const run = async (action: 'pause' | 'resume' | 'retry' | 'confirmRetry' | 'markCompleted' | 'cancel') => {
    if (busy) return;
    if (action === 'cancel' && job.status === 'needs_attention' && !window.confirm('结束此任务，不再重试。已有会话和产物会保留，已发生的外部操作不会撤回。')) return;
    if (action === 'confirmRetry' && !job.sourceLocationReview && !window.confirm(job.scheduled
      ? '此任务可能已经写入外部系统。请先打开会话核对已有结果；确认重新执行可能产生重复内容，仍要继续吗？'
      : '上次处理结果尚未确认。请先核对已有资料与运行日志；重试会优先复用已有 Wiki，未找到时会调用模型处理原文。继续吗？')) return;
    setBusy(true); setError('');
    try { await controlTask(job.id, action); }
    catch (error) { setError((error as Error).message); setExpanded(true); }
    finally { setBusy(false); }
  };
  const locationAction = async (action: 'refreshLocation' | 'confirmIndependent') => {
    if (busy || !job.sourceLocationReview || !canControl) return;
    if (action === 'confirmIndependent' && !window.confirm('确认这是独立资料，按原处理方式继续？如果任务设置了自动整理，将生成新的 Wiki，旧 Wiki 会保留。')) return;
    setBusy(true); setError('');
    try {
      await bridge.request({ kind: 'queue.action', id: job.id, action, sourceRevision: job.sourceLocationReview.revision });
      await useStore.getState().refreshQueue();
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  const primary = async () => {
    if (action === 'confirmRetry') { setExpanded(true); return; }
    if (action) { await run(action); return; }
    if (job.sessionId) { await selectSession(job.sessionId); return; }
    if (job.sourceReady) { await openEntry(job.id, job.collection, undefined, job.id); return; }
    if (job.result) {
      const found = await openEntry(job.result.id, job.result.collection, job.result.wikiPath);
      if (!found) { setError('结果暂时无法打开，请检查资料是否仍在原位置。'); setExpanded(true); }
    } else setExpanded(!expanded);
  };
  const loadLog = async () => {
    setBusy(true);
    try { const result = await bridge.request<{ log: string }>({ kind: 'queue.jobLog', id: job.id }); setLog(result.log); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  return <li className={'td-task' + (expanded ? ' expanded' : '') + (selected ? ' selected' : '')}>
    <div className="td-task-row">
      {editing && <label className="td-check" title={canBatchIgnore(job) ? `选择 ${name}` : '此任务不支持批量重试或忽略'}>
        <input type="checkbox" aria-label={`选择 ${name}`} checked={selected}
          disabled={!canControl || busy || !canBatchIgnore(job)} onChange={onSelect}/>
      </label>}
      <button className="td-task-title" aria-expanded={expanded} aria-controls={`task-${job.id}`} onClick={() => setExpanded(!expanded)}>
        <span className="td-file-icon">{image ? <ImageIcon size={15}/> : <FileText size={15}/>}</span><span><strong title={job.file}>{name}</strong></span><ChevronDown size={14} className="td-chevron"/>
      </button>
      <span className="td-cell" title={job.collection}>{taskCollection(job)}</span>
      <TaskDate value={job.enqueuedAt}/>
      <span className="td-cell" title={job.stage}>{job.stage || label}</span>
      <div className="td-task-status"><span className={'td-status ' + (['dead', 'needs_attention', 'waiting_approval'].includes(job.status) ? 'attention' : job.status === 'running' ? 'active' : job.status === 'completed' ? 'done' : '')}>{label}</span>
        {job.status === 'running' && <progress aria-label={`${name}：${label}`}/>}
      </div>
      <span className="td-attempt" title={`已记录失败 ${job.attempts ?? 0} 次；旧任务可能没有累计尝试记录`}>{job.attemptCount === undefined ? '—' : `${job.attemptCount} 次`}</span>
      <button className="td-row-action" disabled={busy || job.accessRestricted || Boolean(action && !canControl)} onClick={() => void primary()}>{job.accessRestricted ? '访问受限' : busy ? '处理中…' : actionLabel}</button>
    </div>
    {expanded && <div className="td-detail" id={`task-${job.id}`}>
      <div className="td-detail-layout">
      {image && !job.accessRestricted && <TaskImagePreview job={job} name={name}/>}
      <div className="td-detail-info">
      <p className="td-detail-stage">{job.stage || label}</p>
      {job.file && <p>原文：{job.file}</p>}
      {job.scheduled && <p>定时执行 · 运行使用入队时保存的任务内容。</p>}
      {job.enqueuedAt && <p>加入时间：{new Date(job.enqueuedAt).toLocaleString()}{job.completedAt && ` · ${job.status === 'completed' ? '完成' : '结束'}时间：${new Date(job.completedAt).toLocaleString()}`}</p>}
      {job.sourceChangedAt && <p>原文已更新。已有 Wiki 保留，重新整理需要主动另生成版本。</p>}
      {job.verifiedAt && <p>已于 {new Date(job.verifiedAt).toLocaleString()} 人工验证通过，标记为完成；没有重新执行。</p>}
      {job.error && <p>{job.verifiedAt ? '上次运行记录：' : ''}{job.error}</p>}
      {job.status === 'needs_attention' && !job.sourceLocationReview && <p>请查看已有结果。结果符合预期可标记完成；需要重新处理时，选择重新执行。</p>}
      {!job.accessRestricted && error && <p className="td-error" role="alert">{error}</p>}
      {job.sourceLocationReview && <section aria-label="核对已有资料">
        <p>可能对应以下已有资料。确认移动可复用旧 Wiki；内容相同不代表是同一个来源。</p>
        {job.sourceLocationReview.candidates.map(candidate => <div className="td-detail-actions" key={candidate.wikiPath}>
          <button onClick={() => void openEntry(candidate.id, candidate.collection, candidate.wikiPath)}>{candidate.title} · {candidate.collection}</button>
          <button disabled={busy || !canControl} onClick={() => setLocation(candidate.wikiPath)}>确认新位置</button>
        </div>)}
        {!job.sourceLocationReview.candidates.length && <p>关联资料暂时无法读取，请核对资料库后重试。</p>}
        <div className="td-detail-actions">
          <button disabled={busy || !canControl} onClick={() => void locationAction('refreshLocation')}>重新核对文件</button>
          <button disabled={busy || !canControl} onClick={() => void run('confirmRetry')}>检查已确认位置</button>
          <button disabled={busy || !canControl} onClick={() => void locationAction('confirmIndependent')}>作为独立资料继续</button>
        </div>
      </section>}
      {!job.accessRestricted && <div className="td-detail-actions">
        {job.sessionId && <button onClick={() => void selectSession(job.sessionId!)}>打开运行会话</button>}
        {job.status === 'pending' && <button disabled={busy || !canControl} onClick={() => void run('pause')}>暂停任务</button>}
        {job.status === 'needs_attention' && !job.sourceLocationReview && <><button disabled={busy || !canControl} onClick={() => void run('markCompleted')}>验证通过，标记完成</button><button disabled={busy || !canControl} onClick={() => void run('confirmRetry')}>重新执行</button></>}
        {!cancelling && (job.status !== 'needs_attention' || Boolean(job.sourceLocationReview)) && ['pending', 'running', 'paused', 'dead', 'needs_attention', 'waiting_approval'].includes(job.status) && <button disabled={busy || !canControl} onClick={() => void run('cancel')}>{job.status === 'needs_attention' ? '不再处理' : '取消任务'}</button>}
        <button disabled={busy} onClick={() => log === null ? void loadLog() : setLog(null)}>{log === null ? '查看运行日志' : '收起日志'}</button>
        <span>失败次数 {job.attempts ?? 0}</span>
      </div>}
      {!job.accessRestricted && log !== null && <pre className="td-log">{log}</pre>}
      </div></div>
    </div>}
    {!job.accessRestricted && location && <SourceLocation key={location} wikiPath={location} initialTarget={job.file} onClose={() => setLocation(null)}/>}
  </li>;
}

export function Dashboard() {
  const queue = useStore(s => s.queue);
  const queueError = useStore(s => s.queueError);
  const refresh = useStore(s => s.refreshQueue);
  const retryDead = useStore(s => s.retryDead);
  const ignoreTasks = useStore(s => s.ignoreTasks);
  const [sort, setSort] = useState<TaskSort>({ key: 'enqueuedAt', direction: 'desc' });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [source, setSource] = useState('');
  const [keyword, setKeyword] = useState('');
  const [status, setStatus] = useState<TaskStatusFilter>('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [applied, setApplied] = useState<TaskFilters>(emptyFilters);
  const [refreshing, setRefreshing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [ignoring, setIgnoring] = useState(false);
  const [batchMessage, setBatchMessage] = useState('');
  const [batchError, setBatchError] = useState('');
  const [editing, setEditing] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const batchPending = useRef(false);
  const selectAll = useRef<HTMLInputElement>(null);
  const jobs = queue?.jobs ?? [];
  const sources = [...new Set(jobs.map(j => j.collection))].sort();
  const scoped = filterTasks(jobs, { ...applied, status: '' });
  const tasks = sortTasks(filterTasks(scoped, { keyword: '', source: '', status: applied.status, from: '', to: '' }), sort);
  const filterScope = JSON.stringify([applied, sort]);
  const hasFilters = Object.values(applied).some(Boolean);
  const hasDraft = Boolean(source || keyword || status || from || to);
  const invalidDates = Boolean(from && to && from > to);
  const paging = useListPage(tasks.length, filterScope);
  const visibleTasks = tasks.slice(paging.start, paging.end);
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; }, [paging.page, filterScope]);
  const { selectable, selected, retryable, ignorable } = taskSelection(visibleTasks, selectedIds);
  const error = queueError || queue?.readError;
  const batchBusy = retrying || ignoring;
  const canSelect = Boolean(queue?.canControl && !error);
  const selectedSet = new Set(selected.map(job => job.id));
  useEffect(() => {
    const visible = new Set(visibleTasks.filter(canBatchIgnore).map(j => j.id));
    setSelectedIds(previous => {
      const next = new Set([...previous].filter(id => canSelect && visible.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [queue, filterScope, canSelect, paging.page]);
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selected.length > 0 && selected.length < selectable.length;
  }, [editing, selected.length, selectable.length]);
  const clearSelection = () => { setSelectedIds(new Set()); setBatchMessage(''); setBatchError(''); };
  const filterChanged = () => { paging.setPage(0); clearSelection(); };
  const changeSort = (key: TaskSortKey) => {
    if (batchPending.current) return;
    setSort(previous => ({ key, direction: previous.key === key ? (previous.direction === 'asc' ? 'desc' : 'asc') : key === 'enqueuedAt' || key === 'attemptCount' ? 'desc' : 'asc' }));
    filterChanged();
  };
  const resetFilters = () => { setSource(''); setKeyword(''); setStatus(''); setFrom(''); setTo(''); setApplied(emptyFilters); filterChanged(); };
  const toggleSelection = (id: string) => {
    if (batchPending.current || !canSelect) return;
    setSelectedIds(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  };
  const retryBatch = async () => {
    if (batchPending.current || !editing || !canSelect || !retryable.length) return;
    batchPending.current = true;
    const ids = retryable.map(job => job.id);
    setRetrying(true); setBatchMessage(''); setBatchError('');
    try {
      const result = await retryDead(ids);
      setSelectedIds(previous => new Set([...previous].filter(id => !ids.includes(id))));
      setBatchMessage(`已将 ${result.retried} 个失败任务重新加入队列。${result.skipped ? `另有 ${result.skipped} 个任务状态已变化或需单独核对，已跳过。` : ''}`);
    } catch (error) { setBatchError((error as Error).message); }
    finally { setRetrying(false); batchPending.current = false; }
  };
  const ignoreBatch = async () => {
    if (batchPending.current || !editing || !canSelect || !ignorable.length) return;
    batchPending.current = true;
    const ids = ignorable.map(job => job.id);
    setIgnoring(true); setBatchMessage(''); setBatchError('');
    try {
      const result = await ignoreTasks(ids);
      setSelectedIds(previous => new Set([...previous].filter(id => !ids.includes(id))));
      setBatchMessage(`已忽略 ${result.ignored} 个任务，原文件和已有 Wiki 保留，可在“全部任务”查看记录。${result.skipped ? `另有 ${result.skipped} 个任务状态已变化，已跳过。` : ''}`);
    } catch (error) { setBatchError((error as Error).message); }
    finally { setIgnoring(false); batchPending.current = false; }
  };
  const workerNote = queue?.workerMode === 'external' ? '任务由其他进程执行，此处仅查看。' : queue?.workerMode === 'off' ? '任务执行器已关闭，可在设置中开启；只读模式下无法执行。' : queue?.workerMode === 'error' ? `任务执行器异常：${queue.workerError || '请检查设置'}` : '';
  return <section className="td-dashboard">
    <header className="td-toolbar titlebar-drag"><LayoutDashboard size={17}/><strong>仪表盘</strong>
      <button disabled={refreshing} onClick={async () => { setRefreshing(true); try { await refresh(); } finally { setRefreshing(false); } }}><RefreshCw size={14}/>{refreshing ? '刷新中…' : '刷新'}</button>
    </header>
    <div className="td-content">
      {error && <p className="td-error" role="alert">{error}，请刷新重试。</p>}
      {workerNote && <p className="td-footnote" role="status">{workerNote}</p>}
      <TaskOverview jobs={jobs} unavailable={!queue || Boolean(error)} status={applied.status} source={applied.source} disabled={batchBusy}
        onStatus={value => { setStatus(value); setApplied(previous => ({ ...previous, status: value })); filterChanged(); }}
        onSource={value => { setSource(value); setApplied(previous => ({ ...previous, source: value })); filterChanged(); }}/>
      <form className="td-filters" role="search" aria-label="筛选任务" onSubmit={event => {
        event.preventDefault();
        if (batchBusy || invalidDates) return;
        setApplied({ keyword, source, status, from, to }); filterChanged();
      }}>
        <label className="td-search"><Search size={15}/><input type="search" aria-label="任务关键词" placeholder="搜索任务名称、文件路径…" value={keyword} disabled={batchBusy} onChange={e => setKeyword(e.target.value)}/></label>
        <button type="button" className="td-filter-toggle" aria-expanded={filtersOpen} aria-controls="task-filter-fields" disabled={batchBusy} onClick={() => setFiltersOpen(!filtersOpen)}><SlidersHorizontal size={14}/>筛选{[applied.status, applied.source, applied.from || applied.to].filter(Boolean).length > 0 && <span>{[applied.status, applied.source, applied.from || applied.to].filter(Boolean).length}</span>}</button>
        <button className="td-apply" type="submit" disabled={batchBusy || invalidDates}>查询</button>
        {(hasFilters || hasDraft) && <button type="button" className="td-reset" disabled={batchBusy} onClick={resetFilters}>重置</button>}
        <div className="td-list-actions">
          {editing && <><button type="button" className="td-batch-retry" disabled={batchBusy || !canSelect || !retryable.length}
            title="仅重试勾选的失败任务；需要核对的任务请单独处理" onClick={() => void retryBatch()}>
            <RefreshCw size={13}/>{retrying ? '正在加入队列…' : `重试所选（${retryable.length}）`}
          </button>
          <button type="button" className="td-batch-retry" disabled={batchBusy || !canSelect || !ignorable.length}
            title="仅忽略勾选的任务，保留原文件、已有 Wiki 和任务记录" onClick={() => void ignoreBatch()}>
            <CircleSlash size={13}/>{ignoring ? '正在忽略…' : `忽略所选（${ignorable.length}）`}
          </button></>}
          <button type="button" className="td-batch-retry" aria-pressed={editing} disabled={batchBusy || (!editing && (!canSelect || !tasks.length))}
            onClick={() => { setEditing(!editing); clearSelection(); }}>{editing ? '完成' : '批量编辑'}</button>
        </div>
        {filtersOpen && <div className="td-filter-fields" id="task-filter-fields">
        <select aria-label="按状态筛选" value={status} disabled={batchBusy} onChange={e => setStatus(e.target.value as TaskStatusFilter)}><option value="">全部状态</option>{taskStatusOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
        <select aria-label="按来源集合筛选" disabled={batchBusy} value={source} onChange={e => setSource(e.target.value)}><option value="">全部来源集合</option>{sources.map(s => <option key={s} value={s}>{s}</option>)}</select>
        <div className="td-date-range" role="group" aria-label="按加入日期筛选"><span>加入日期</span>
          <FilterDatePicker label="加入日期起始" value={from} max={to || undefined} disabled={batchBusy} onChange={setFrom}/><span>至</span>
          <FilterDatePicker label="加入日期结束" value={to} min={from || undefined} disabled={batchBusy} onChange={setTo}/>
        </div>
        </div>}
      </form>
      {invalidDates && <p className="td-error" role="alert">开始日期不能晚于结束日期。</p>}
      {editing && <div className="td-selection-bar"><strong role="status">已选择 {selected.length} 项</strong>
        <button disabled={batchBusy || !selected.length} onClick={() => setSelectedIds(new Set())}>取消选择</button>
        <span>{selectable.length ? '全选仅包含本页可操作任务；翻页会清空选择，待核对任务不能批量重试。' : '本页没有可批量操作的任务。'}</span>
      </div>}
      {batchMessage && <p className="td-footnote" role="status">{batchMessage}</p>}
      {batchError && <p className="td-error" role="alert">{batchError}</p>}
      <div className="td-table-scroll" ref={scroll} role="region" aria-label="任务列表，可上下及横向滚动" tabIndex={0}><div className={'td-list' + (editing ? ' editing' : '')}>
        <div className="td-list-labels">{editing && <label className="td-check" title="全选本页可操作任务"><input ref={selectAll} type="checkbox" aria-label="全选本页可操作任务"
          checked={selectable.length > 0 && selected.length === selectable.length} disabled={batchBusy || !canSelect || !selectable.length}
          onChange={e => setSelectedIds(new Set(e.target.checked ? selectable.map(j => j.id) : []))}/></label>}{taskSortColumns.map(([key, label]) => {
            const active = sort.key === key;
            const Icon = active ? sort.direction === 'asc' ? ArrowUp : ArrowDown : ArrowUpDown;
            return <span key={key} role="columnheader" aria-sort={active ? sort.direction === 'asc' ? 'ascending' : 'descending' : 'none'}>
              <button className={'td-sort' + (active ? ' active' : '')} disabled={batchBusy} onClick={() => changeSort(key)}
                aria-label={`${label}排序`} title={`${label}：${active ? sort.direction === 'asc' ? '当前升序，点击降序' : '当前降序，点击升序' : '点击排序'}`}>
                {label}<Icon size={13} aria-hidden="true"/>
              </button>
            </span>;
          })}<span>操作</span></div>
        {!queue || error ? <div className="td-empty">{error ? '任务数据暂不可用' : '正在读取任务…'}</div> : tasks.length ? <ul>{visibleTasks.map(j => <TaskRow key={j.id} job={j} canControl={Boolean(queue.canControl) && !batchBusy}
          editing={editing} selected={selectedSet.has(j.id)} onSelect={() => toggleSelection(j.id)}/>)}</ul> : <div className="td-empty"><strong>{hasFilters ? '没有符合条件的任务' : '暂无任务'}</strong><p>{hasFilters ? '试试其他关键词、状态或日期范围。' : '收集资料后，处理记录会显示在这里。'}</p>{hasFilters && <button onClick={resetFilters}>清除筛选，查看全部任务</button>}</div>}
      </div></div>
      <footer className="td-list-footer">
        {!error && <ListPagination numbered alwaysShow total={tasks.length} page={paging.page} disabled={batchBusy} onChange={page => { clearSelection(); paging.setPage(page); }}/>}</footer>
    </div>
  </section>;
}
