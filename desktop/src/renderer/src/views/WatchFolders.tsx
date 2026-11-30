import React from 'react';
import { Folder, FolderPlus, ChevronLeft, RefreshCw } from 'lucide-react';
import { bridge } from '../bridge';
import type { WatchDirDTO, WatchPreviewDTO } from '../../../shared/protocol';

type Props = { directories: WatchDirDTO[]; revision: string; disabled: boolean; onChange: (directories: WatchDirDTO[]) => void };

export function WatchFolders({ directories, revision, disabled, onChange }: Props) {
  const [editing, setEditing] = React.useState<{ original?: string; draft: WatchDirDTO } | null>(null);
  const [picking, setPicking] = React.useState(false); const [error, setError] = React.useState('');
  const live = React.useRef(true);
  React.useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const add = async () => {
    setPicking(true); setError('');
    try {
      const folder = await window.pith.pickFolder('选择要收集资料的文件夹');
      if (folder && live.current) setEditing({ draft: { path: folder, collection: '收集资料', collectionFromSubdir: false,
        initialScan: true, processing: 'source', enabled: true, recursive: true } });
    } catch (error) { if (live.current) setError((error as Error).message); }
    finally { if (live.current) setPicking(false); }
  };
  if (editing) return <WatchFolderForm key={editing.draft.path} draft={editing.draft} revision={revision} disabled={disabled}
    otherPaths={directories.filter(w => w.path !== editing.original).map(w => w.path)} onClose={() => setEditing(null)}
    onApply={value => { onChange(editing.original ? directories.map(w => w.path === editing.original ? value : w) : [...directories, value]); setEditing(null); }} />;
  return <div className="wf-settings">
    <div className="wf-heading"><div><h3>监听文件夹</h3><p>文件保持原位，按所选方式收集和整理。</p></div>
      <button disabled={disabled || picking} onClick={() => void add()}><FolderPlus size={15}/> {picking ? '正在选择…' : '添加文件夹'}</button></div>
    {!directories.length && <p className="wf-note">还没有监听文件夹。选择本机目录或已同步到电脑的 iCloud 目录。</p>}
    {directories.map(w => <article className="wf-folder" key={w.path}>
      <header><Folder size={18}/><div><strong>{w.path.split(/[\\/]/).filter(Boolean).at(-1)}</strong><p title={w.path}>{w.path}</p></div>
        <label><input type="checkbox" checked={w.enabled !== false} disabled={disabled} onChange={e => onChange(directories.map(item => item.path === w.path ? { ...item, enabled: e.target.checked } : item))}/>启用监听</label></header>
      <p className="wf-note">{w.recursive === false ? '仅此文件夹' : '包含子文件夹'} · {w.extensions?.map(e => e.slice(1).toUpperCase()).join('、') || '所有支持类型'} · {w.processing === 'source' ? '先收集，由我确认' : '自动生成 Wiki'}</p>
      <div className="wf-actions"><button disabled={disabled} onClick={() => setEditing({ original: w.path, draft: { ...w } })}>范围与预览</button>
        <button disabled={disabled} onClick={() => onChange(directories.filter(item => item.path !== w.path))}>移除监听</button></div>
    </article>)}
    <p className="wf-note">调整后点击设置页的“保存”生效。暂停或移除监听只停止发现新文件，已提交任务和已保存资料会保留。pith 完全退出时不监听。</p>
    {error && <p role="alert">{error}</p>}
  </div>;
}

function WatchFolderForm({ draft, revision, otherPaths, disabled, onApply, onClose }: {
  draft: WatchDirDTO; revision: string; otherPaths: string[]; disabled: boolean;
  onApply: (draft: WatchDirDTO) => void; onClose: () => void;
}) {
  const [value, setValue] = React.useState(draft);
  const [preview, setPreview] = React.useState<WatchPreviewDTO | null>(null);
  const [supported, setSupported] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState('');
  const active = React.useRef<string | null>(null); const live = React.useRef(true);
  const cancel = () => {
    const operationId = active.current; active.current = null;
    if (operationId) void bridge.request({ kind: 'watch.cancelPreview', operationId }).catch(() => {});
  };
  React.useEffect(() => { live.current = true; return () => { live.current = false; cancel(); }; }, []);
  React.useEffect(() => { cancel(); setPreview(null); setBusy(false); }, [revision, JSON.stringify(otherPaths)]);
  const change = (fields: Partial<WatchDirDTO>) => { cancel(); setValue(old => ({ ...old, ...fields })); setPreview(null); setError(''); };
  const inspect = async () => {
    const operationId = crypto.randomUUID(); active.current = operationId; setBusy(true); setError(''); setPreview(null);
    try {
      const result = await bridge.request<WatchPreviewDTO>({ kind: 'watch.preview', operationId, expectedRevision: revision, target: value, otherPaths }, { timeoutMs: 50000 });
      if (live.current && active.current === operationId) { setPreview(result); setSupported(result.supportedExtensions); }
    } catch (error) { if (live.current && active.current === operationId) setError((error as Error).message); }
    finally { if (live.current && active.current === operationId) { active.current = null; setBusy(false); } }
  };
  const selected = value.extensions ?? supported;
  const locked = disabled || busy;
  return <section className="wf-settings wf-editor">
    <button className="wf-back" onClick={onClose}><ChevronLeft size={15}/>返回监听文件夹</button>
    <div className="wf-heading"><div><h3>确认收集范围</h3><p className="wf-path">{value.path}</p></div></div>
    <fieldset disabled={locked}>
      <label className="wf-check"><input type="checkbox" checked={value.initialScan} onChange={e => change({ initialScan: e.target.checked })}/>同时收集已有资料，并在启动时补查</label>
      {!value.initialScan && <p className="wf-note">当前已有文件不入队；只接收之后放入或发生变化的文件。预览仍显示当前目录情况。</p>}
      <label className="wf-check"><input type="checkbox" checked={value.recursive !== false} onChange={e => change({ recursive: e.target.checked })}/>包含子文件夹</label>
      <label className="wf-field"><span>资料归属</span><select value={value.collectionFromSubdir ? 'subdir' : 'fixed'} onChange={e => change(e.target.value === 'subdir'
        ? { collectionFromSubdir: true, collection: '', fallbackCollection: value.fallbackCollection || '收集资料' }
        : { collectionFromSubdir: false, collection: value.collection || '收集资料' })}>
        <option value="fixed">归入一个集合</option><option value="subdir">按一级子文件夹划分集合</option></select></label>
      {value.collectionFromSubdir && <p className="wf-note">{value.recursive === false ? '勾选“包含子文件夹”，即可按一级子文件夹显示集合。' : '一级子文件夹会自动出现在左侧集合中，空文件夹显示为 0 份资料。更深层的资料归入所属集合。'}</p>}
      {value.collectionFromSubdir ? <label className="wf-field"><span>根目录文件归入</span><input value={value.fallbackCollection ?? ''} placeholder="留空则跳过根目录文件" onChange={e => change({ fallbackCollection: e.target.value })}/></label>
        : <label className="wf-field"><span>集合名称</span><input value={value.collection ?? ''} onChange={e => change({ collection: e.target.value })}/></label>}
      <label className="wf-field"><span>收集之后</span><select value={value.processing ?? 'wiki'} onChange={e => change({ processing: e.target.value as 'source' | 'wiki' })}>
        <option value="source">先收集，由我确认</option><option value="wiki">自动生成 Wiki</option></select></label>
      <p className="wf-note">{value.processing === 'source' ? '保存可读文本，不调用整理模型。之后可以在原文页生成 Wiki。' : '新资料会发送给已配置的模型 API，可能产生调用费用。'}已有任务和 Wiki 保持不变。</p>
      {!!supported.length && <div className="wf-types"><span>文件类型</span>{supported.map(ext => <label key={ext}><input type="checkbox" checked={selected.includes(ext)} onChange={e => change({ extensions: e.target.checked ? [...selected, ext] : selected.filter(item => item !== ext) })}/>{ext.slice(1).toUpperCase()}</label>)}
        <button type="button" onClick={() => change({ extensions: null })}>所有支持类型</button></div>}
      <button type="button" disabled={value.extensions?.length === 0} onClick={() => void inspect()}><RefreshCw size={14}/>{busy ? '正在预览…' : preview ? '重新预览' : '预览收集范围'}</button>
    </fieldset>
    {busy && <button onClick={() => { cancel(); setBusy(false); }}>取消预览</button>}
    {error && <p className="wf-error" role="alert">{error}</p>}
    {preview && <div className="wf-preview" role="status">
      <div className="wf-counts"><span>新增资料 <strong>{preview.newSources}</strong></span><span>已有任务 <strong>{preview.existingTasks}</strong></span><span>已有 Wiki <strong>{preview.existingWiki}</strong></span><span>跳过 <strong>{preview.skippedType + preview.skippedCollection}</strong></span></div>
      <p className="wf-note">已有任务不重置，已有 Wiki 直接复用。{preview.skippedType > 0 && `${preview.skippedType} 份不在所选类型中。`}{preview.skippedCollection > 0 && `${preview.skippedCollection} 份没有目标集合。`}</p>
      {!preview.complete && <p className="wf-note">已检查 100,000 个文件，以上为部分统计。可选择更小的文件夹获得完整预览。</p>}
      {!!preview.samples.length && <div className="wf-table"><table><thead><tr><th>文件（最多展示 30 份）</th><th>集合</th><th>处理</th></tr></thead><tbody>{preview.samples.map(row => <tr key={row.path}><td>{row.path}</td><td>{row.collection}</td><td>{{ new: '新增', task: '保留任务', wiki: '复用 Wiki' }[row.status]}</td></tr>)}</tbody></table></div>}
      <p className="wf-note">预览只查看目录与登记信息，不保存设置、不入队，也不会下载 iCloud 文件。文件可能继续变化，实际收集时重新检查。隐藏文件、缓存目录和符号链接不扫描。</p>
    </div>}
    <p className="wf-note">修改范围后，请先预览，再点击“应用到设置”，最后在设置页点击“保存”。</p>
    <div className="wf-actions"><button onClick={onClose}>取消</button><button disabled={locked || !preview} onClick={() => onApply(value)}>应用到设置</button></div>
  </section>;
}
