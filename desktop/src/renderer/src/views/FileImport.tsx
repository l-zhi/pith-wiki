import React from 'react';
import { CheckCircle2, CircleAlert, Import, Plus, Sparkles, X } from 'lucide-react';
import { importBatchBytes, importFileLimit, importLimit, type ImportResult } from '../../../shared/fileImport';
import { bridge } from '../bridge';
import { useStore } from '../store';
import { Button, Spinner } from '../ds';

const PickFiles = React.createContext(() => {});
export function ImportButton() {
  const pick = React.useContext(PickFiles);
  return <button className="fi-trigger" onClick={pick}><Import size={16}/>导入文件</button>;
}

type Draft = { files: File[]; target: string; warning?: string };
type Batch = { ids: string[]; collection: string; reused: number; allReused: boolean };

function destination(event?: DragEvent) {
  const { nav, collection, collections } = useStore.getState();
  const hovered = event?.target instanceof Element
    ? event.target.closest<HTMLElement>('[data-import-collection]')?.dataset.importCollection : undefined;
  const current = hovered ?? (nav === 'library' ? collection : null);
  return collections.find(c => !c.output && c.id === current)?.id ?? '';
}

export function FileImport({ children }: React.PropsWithChildren) {
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [hover, setHover] = React.useState<string | null>(null);
  const [batch, setBatch] = React.useState<Batch | null>(null);
  const [busy, setBusy] = React.useState(false);
  const extensions = useStore(s => s.boot?.importExtensions);
  const receive = React.useCallback((files: File[], target: string) => {
    if (!files.length) return;
    setDraft(current => {
      const all = [...(current?.files ?? []), ...files];
      return { target: current?.target ?? target, files: all.slice(0, importLimit),
        warning: all.length > importLimit ? '一次最多导入 50 份，超出的文件未添加。' : undefined };
    });
  }, []);
  const pick = React.useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = extensions?.join(',') ?? '';
    const target = destination();
    input.onchange = () => receive(Array.from(input.files ?? []), target);
    input.click();
  }, [extensions, receive]);

  React.useEffect(() => {
    let active: HTMLElement | null = null;
    const clear = () => { active?.removeAttribute('data-dropping'); active = null; setHover(null); };
    const drag = (event: DragEvent) => {
      const data = event.dataTransfer;
      if (!data?.types.includes('Files')) return;
      event.preventDefault();
      const blocked = busy || document.querySelector('dialog[open]:not(.fi-dialog), [aria-modal="true"]:not(.fi-dialog)');
      if (blocked) { data.dropEffect = 'none'; clear(); return; }
      data.dropEffect = 'copy';
      const target = destination(event);
      if (event.type === 'drop') {
        clear();
        receive(Array.from(data.files), target);
        return;
      }
      const next = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-import-collection]') : null;
      if (active !== next) { active?.removeAttribute('data-dropping'); active = next; active?.setAttribute('data-dropping', ''); }
      setHover(target);
    };
    const leave = (event: DragEvent) => { if (!event.relatedTarget) clear(); };
    window.addEventListener('dragenter', drag);
    window.addEventListener('dragover', drag);
    window.addEventListener('drop', drag);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('dragenter', drag);
      window.removeEventListener('dragover', drag);
      window.removeEventListener('drop', drag);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
      active?.removeAttribute('data-dropping');
    };
  }, [busy, receive]);

  return <PickFiles.Provider value={pick}>
    {children}
    {hover !== null && !draft && <div className="fi-overlay"><div><Import size={26}/>
      <strong>{hover ? '松开导入到「' + hover + '」' : '松开后选择目标集合'}</strong>
      <span>确认后自动解析并生成 Wiki</span></div></div>}
    {draft && <ConfirmImport draft={draft} setDraft={setDraft} pick={pick} busy={busy} setBusy={setBusy}
      onBatch={setBatch} dragging={hover !== null} />}
    {batch && <ImportStatus batch={batch} close={() => setBatch(null)}/>}
  </PickFiles.Provider>;
}

function sizeLabel(bytes: number) {
  return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.ceil(bytes / 1024) + ' KB';
}

function ConfirmImport({ draft, setDraft, pick, busy, setBusy, onBatch, dragging }: {
  draft: Draft; setDraft: (draft: Draft | null) => void; pick: () => void; busy: boolean;
  setBusy: (value: boolean) => void; onBatch: (batch: Batch) => void; dragging: boolean;
}) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const active = React.useRef(false);
  const collections = useStore(s => s.collections);
  const extensions = useStore(s => s.boot?.importExtensions);
  const queue = useStore(s => s.queue);
  const options = collections.filter(c => !c.output);
  const [choice, setChoice] = React.useState<string | null>(draft.target || (options.length ? '' : null));
  const [name, setName] = React.useState('');
  const [error, setError] = React.useState('');
  const [errors, setErrors] = React.useState(new Map<File, string>());
  const collection = choice ?? name.trim();
  const reason = (file: File) => {
    if (errors.has(file)) return errors.get(file);
    if (file.name.startsWith('.')) return '暂不支持隐藏文件';
    if (extensions && !extensions.some(ext => file.name.toLowerCase().endsWith(ext))) return '不支持此格式';
    if (!file.size) return '文件为空';
    if (file.size > importFileLimit(file.name)) return '文件超过 ' + sizeLabel(importFileLimit(file.name));
  };
  const pending = draft.files.filter(file => !reason(file));
  const total = pending.reduce((n, file) => n + file.size, 0);
  const warning = queue && queue.workerMode !== 'self' ? '后台处理未启动，请在仪表盘检查任务状态。'
    : total > importBatchBytes ? '文件合计超过 512 MB，请分批导入。'
    : collection && collections.some(c => c.output && c.id === collection) ? '请选择资料集合，不能导入到输出区。'
    : choice === null && options.some(c => c.id === collection) ? '集合已存在，请从列表中选择。' : '';
  React.useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  const close = () => { if (!active.current) setDraft(null); };
  const submit = async () => {
    if (active.current || !pending.length || !collection || warning) return;
    active.current = true; setBusy(true); setError('');
    try {
      const results = await bridge.request<ImportResult[]>({ kind: 'library.importFiles', collection, files: pending }, { timeoutMs: 95_000 });
      const failed = new Map(errors);
      const ids = new Set<string>();
      results.forEach((result, i) => {
        if (result.status === 'skipped') failed.set(pending[i], result.reason);
        else ids.add(result.jobId);
      });
      if (ids.size) {
        const reused = results.filter(r => r.status === 'reused').length;
        onBatch({ ids: [...ids], collection, reused, allReused: !results.some(r => r.status === 'queued') });
        if (choice === null && results.some(r => r.status === 'queued')) setChoice(collection);
      }
      const remaining = draft.files.filter(file => reason(file) || failed.has(file));
      if (!remaining.length) setDraft(null);
      else {
        setDraft({ target: collection, files: remaining });
        setErrors(failed);
        setError((ids.size ? ids.size + ' 份已加入任务。' : '') + '以下文件未导入。');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法确认导入结果，请在仪表盘核对。');
    } finally { active.current = false; setBusy(false); }
  };

  return <dialog ref={dialog} className={'ar-dialog fi-dialog' + (dragging ? ' fi-dragging' : '')}
    aria-labelledby="fi-title" onCancel={event => { event.preventDefault(); close(); }}>
    <header><h2 id="fi-title">导入文件</h2><button className="ar-icon" aria-label="关闭" disabled={busy} onClick={close}><X size={18}/></button></header>
    <div className="fi-files">
      {draft.files.map((file, index) => <div className="fi-row" key={index}>
        <span>{file.name.split('.').at(-1)?.slice(0, 5).toUpperCase()}</span>
        <div><strong title={file.name}>{file.name}</strong><small className={reason(file) ? 'ar-error' : ''}>{reason(file) || sizeLabel(file.size)}</small></div>
        <button className="ar-icon" aria-label={'移出 ' + file.name} disabled={busy} onClick={() => {
          const files = draft.files.filter((_, i) => i !== index);
          setDraft(files.length ? { files, target: draft.target } : null); setError('');
        }}><X size={16}/></button>
      </div>)}
    </div>
    <div className="fi-settings">
      <label>目标集合<select value={choice ?? '.new'} disabled={busy} onChange={event => {
        setChoice(event.target.value === '.new' ? null : event.target.value); setError('');
      }}>
        <option disabled value="">选择集合</option>
        {options.map(c => <option key={c.id} value={c.id}>{c.id}</option>)}
        <option value=".new">＋ 新建集合</option>
      </select></label>
      {choice === null && <input aria-label="新集合名称" placeholder="输入新集合名称" maxLength={200} disabled={busy}
        value={name} onChange={event => { setName(event.target.value); setError(''); }}/>}
      <p><Sparkles size={14}/>保存本地副本，自动解析并调用模型生成 Wiki</p>
      {(error || warning || draft.warning) && <div role="alert" className="ar-error">{error || warning || draft.warning}</div>}
    </div>
    <footer><Button variant="ghost" size="sm" iconLeft={<Plus size={15}/>} disabled={busy || draft.files.length >= importLimit} onClick={pick}>添加文件</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={close}>取消</Button>
      <Button variant="primary" size="sm" disabled={busy || !!warning || !collection || !pending.length} onClick={() => void submit()}>
        {busy ? '正在导入…' : '导入 ' + pending.length + ' 份'}</Button></footer>
  </dialog>;
}

function ImportStatus({ batch, close }: { batch: Batch; close: () => void }) {
  const queue = useStore(s => s.queue);
  const error = useStore(s => s.queueError);
  const ids = new Set(batch.ids);
  const jobs = queue?.jobs?.filter(job => ids.has(job.id)) ?? [];
  const done = jobs.filter(job => job.status === 'completed' && job.result);
  const finished = done.length === ids.size;
  const running = jobs.find(job => job.status === 'running');
  const problem = error || queue?.readError || queue?.workerMode !== 'self' || jobs.length !== ids.size ||
    jobs.some(job => !['pending', 'running'].includes(job.status) && !job.result);
  const text = finished ? (batch.allReused ? 'Wiki 已存在' : 'Wiki 已就绪') :
    problem ? '有任务需要检查' : running?.stage || '等待解析';
  const view = () => {
    const result = finished && done[0].result;
    if (result) {
      void useStore.getState().openEntry(result.id, result.collection, result.wikiPath).then(opened => { if (opened) close(); });
    } else {
      useStore.getState().setNav('dashboard');
      close();
    }
  };
  return <aside className="fi-status pith-fade-up" role="status">
    {finished ? <CheckCircle2 size={18}/> : problem ? <CircleAlert size={18}/> : <Spinner/>}
    <div><strong>{text}</strong><small>{batch.collection} · {done.length}/{ids.size} 份
      {batch.reused > 0 && ' · 已跳过 ' + batch.reused + ' 份重复文件'}</small></div>
    <Button variant="ghost" size="sm" onClick={view}>{finished ? '查看' : '仪表盘'}</Button>
    <button className="ar-icon" aria-label="关闭导入提示" onClick={close}><X size={16}/></button>
  </aside>;
}
