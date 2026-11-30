import React from 'react';
import { X } from 'lucide-react';
import { Button, Input } from '../ds';
import { useStore } from '../store';
import { bridge } from '../bridge';
import type { CreatedWikiDTO, NewWikiDraftDTO } from '../../../shared/protocol';
import { WikiDraftFields, wikiEditErrorText } from './WikiEditor';

export function CreateWiki({ onClose }: { onClose: () => void }) {
  const dialog = React.useRef<HTMLDialogElement>(null); const live = React.useRef(true);
  const active = React.useRef(false); const attempt = React.useRef<NewWikiDraftDTO | null>(null);
  const collections = useStore(s => s.collections);
  const [draft, setDraft] = React.useState<NewWikiDraftDTO>(() => ({ requestId: crypto.randomUUID(),
    collection: collections.find(c => c.id === '文档' && !c.output)?.id ?? (collections.some(c => c.id === '文档' && c.output) ? '笔记' : '文档'),
    subpath: '', title: '', tags: [], content: '' }));
  const [busy, setBusy] = React.useState(false); const [uncertain, setUncertain] = React.useState(false);
  const [error, setError] = React.useState(''); const [discard, setDiscard] = React.useState(false);
  const [created, setCreated] = React.useState<CreatedWikiDTO | null>(null);
  React.useEffect(() => {
    live.current = true; const previous = document.activeElement as HTMLElement | null; const node = dialog.current!; node.showModal();
    return () => { live.current = false; node.close(); previous?.focus(); };
  }, []);
  const close = () => {
    if (active.current) return;
    if (!created && (draft.title || draft.content || draft.tags.length || uncertain)) setDiscard(true); else onClose();
  };
  const open = async (result: CreatedWikiDTO) => {
    await useStore.getState().refreshCollections();
    const opened = await useStore.getState().openEntry(result.id, result.collection, result.draft.wikiPath);
    if (live.current) { if (opened) onClose(); else setError('文档已保存，但打开失败。可以重试打开，不会再次创建。'); }
  };
  const save = async () => {
    if (active.current) return;
    active.current = true; setBusy(true); setError('');
    try {
      if (created) { await open(created); return; }
      // Keep the same payload after a lost/unknown receipt. A retry cannot create
      // a second document or silently change the content of the first attempt.
      attempt.current ??= { ...draft, collection: draft.collection.trim(), subpath: draft.subpath?.trim(), tags: draft.tags.filter(tag => tag.trim()) };
      const result = await bridge.request<CreatedWikiDTO>({ kind: 'library.createDraft', draft: attempt.current });
      if (!live.current) return;
      setCreated(result); setUncertain(false);
      await open(result);
    } catch (e) {
      if (live.current) {
        const code = e instanceof Error ? /Wiki edit ([a-z_]+)/.exec(e.message)?.[1] : undefined;
        const rejected = ['invalid', 'too_large', 'unsafe_path', 'excluded', 'output_collection', 'read_only'].includes(code ?? '');
        if (rejected) attempt.current = null;
        setUncertain(!rejected && !created); setError(wikiEditErrorText(e));
      }
    } finally { active.current = false; if (live.current) setBusy(false); }
  };
  return <dialog ref={dialog} className="ar-dialog ar-source-dialog" aria-labelledby="create-wiki-title" onCancel={e => { e.preventDefault(); close(); }}>
    <header><h2 id="create-wiki-title">新建文档</h2><button className="ar-icon" disabled={busy} aria-label="关闭新建文档" onClick={close}><X size={18}/></button></header>
    <div className="ar-dialog-content ar-editor">
      <label>保存到集合<Input disabled={busy || uncertain || !!created} list="wiki-collections" value={draft.collection} onChange={e => setDraft({ ...draft, collection: e.target.value })}/>
        <datalist id="wiki-collections">{collections.filter(c => !c.output).map(c => <option value={c.id} key={c.id}/>)}</datalist></label>
      <details><summary>子目录（可选）</summary><label>集合内的路径<Input disabled={busy || uncertain || !!created} placeholder="例如：项目/笔记" value={draft.subpath} onChange={e => setDraft({ ...draft, subpath: e.target.value })}/></label></details>
      <WikiDraftFields value={draft} disabled={busy || uncertain || !!created} onChange={value => setDraft({ ...draft, ...value })}/>
      <p className="ar-dialog-note">直接保存为本地 Markdown，不调用模型。输出文件仍在单独的输出区。</p>
      {created && <p role="status">已保存到 {created.draft.wikiPath}</p>}
      {uncertain && !created && <p role="status">保存结果尚未确认。重试会核对同一份文档，不会重复创建。</p>}
      {error && <p role="alert" className="ar-error">{error}</p>}
      <div className="ar-editor-actions"><Button size="sm" disabled={busy || !draft.title.trim() || !draft.collection.trim()} onClick={() => void save()}>
        {busy ? '正在保存…' : created ? '打开已保存文档' : uncertain ? '重试保存' : '保存文档'}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={close}>关闭</Button></div>
      {discard && <div className="ar-status"><p>{uncertain ? '结果尚未确认，关闭后可到资料列表核对。' : '尚未保存的草稿将被放弃。'}</p>
        <div className="ar-editor-actions"><Button size="sm" variant="ghost" onClick={() => setDiscard(false)}>继续</Button><Button size="sm" variant="ghost" onClick={onClose}>关闭并放弃草稿</Button></div></div>}
    </div>
  </dialog>;
}
