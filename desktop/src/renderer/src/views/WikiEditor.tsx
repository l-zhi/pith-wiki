import React from 'react';
import { X } from 'lucide-react';
import { Button, Input } from '../ds';
import { bridge } from '../bridge';
import type { WikiDraftDTO, WikiHistoryDTO } from '../../../shared/protocol';

const messages: Record<string, string> = {
  conflict: '文件已被其他编辑修改。当前草稿仍保留，请复制草稿或重新载入后再保存。',
  missing: '文件或历史快照已不存在，请重新选择资料。',
  unsafe_path: '此文件位置不能安全编辑，原文件未被覆盖。',
  tag_metadata: '文件中已有无法识别的标签记录，已保留原样。仍可编辑标题和正文，请先核对标签记录。',
  invalid: '标题、标签或文件格式无效，当前修改尚未保存。',
  too_large: '文件超过 8 MB，暂不支持在这里编辑。',
  history_corrupt: '历史快照校验失败，请检查备份；不会用损坏内容覆盖资料。',
  original_source: '这份文件本身就是原文或保留的转换文本。为保留来源，此处不覆盖它。',
  read_only: '当前为只读模式，不能保存修改。',
  output_collection: '输出集合用于生成结果，请选择其他集合保存文档。',
  excluded: '此目录不属于资料索引范围，请选择其他位置。',
};
export function wikiEditErrorText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = /Wiki edit ([a-z_]+)/.exec(message)?.[1];
  return (code && messages[code]) || `操作未完成：${message}`;
}

export function WikiDraftFields({ value, disabled, tagsReadOnly, children, onChange }: { value: Pick<WikiDraftDTO, 'title' | 'tags' | 'content'>;
  disabled: boolean; tagsReadOnly?: boolean; children?: React.ReactNode; onChange: (value: Pick<WikiDraftDTO, 'title' | 'tags' | 'content'>) => void }) {
  return <><label>标题<Input disabled={disabled} value={value.title} onChange={e => onChange({ ...value, title: e.target.value })}/></label>
    <label>标签（每行一个）<textarea disabled={disabled || tagsReadOnly} rows={3} value={value.tags.join('\n')} onChange={e => onChange({ ...value, tags: e.target.value.split('\n') })}/></label>
    {children}
    <label>正文<textarea disabled={disabled} rows={16} value={value.content} onChange={e => onChange({ ...value, content: e.target.value })}/></label></>;
}

/** Decisions are staged with the existing draft and use its revision/history. */
function WikiTagDecisions({ draft, disabled, onChange }: { draft: WikiDraftDTO; disabled: boolean; onChange: (draft: WikiDraftDTO) => void }) {
  const review = draft.tagReview;
  if (!review) return null;
  if (!review.writable) return <p className="ar-dialog-note">已有标签记录无法识别，保留原样；标题和正文仍可编辑。</p>;
  const tags = [...new Set(draft.tags.filter(tag => tag.trim()))];
  const rejected = [...new Set([...review.state.rejected, ...review.state.legacy, ...review.state.manual, ...review.state.suggested,
    ...(draft.tagDecisions ?? []).filter(action => action.decision === 'reject').map(action => action.tag)])].filter(tag => !tags.includes(tag));
  const decide = (tag: string, decision: 'confirm' | 'reject') => onChange({ ...draft,
    tags: decision === 'confirm' ? [...new Set([...tags, tag])] : tags.filter(value => value !== tag),
    tagDecisions: [...(draft.tagDecisions ?? []).filter(action => action.tag !== tag), { tag, decision }],
  });
  return <details className="ar-tag-decisions"><summary>标签来源与已移除标签</summary>
    <p className="ar-dialog-note">确认或移除后点击保存。已移除标签不会由后续整理自动恢复。</p>
    {tags.map(tag => {
      const explicit = draft.tagDecisions?.find(action => action.tag === tag);
      const origin = explicit?.decision === 'confirm' || review.state.manual.includes(tag) ? 'manual'
        : review.state.suggested.includes(tag) ? 'suggested' : review.state.legacy.includes(tag) ? 'legacy' : 'manual';
      return <div key={tag} data-tag={tag} data-tag-origin={origin} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '4px 0' }}>
        <span style={{ overflowWrap: 'anywhere' }}># {tag}</span><small>{origin === 'manual' ? '已确认' : origin === 'suggested' ? '模型建议' : '旧标签'}</small>
        {origin !== 'manual' && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => decide(tag, 'confirm')}>确认</Button>}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => decide(tag, 'reject')}>移除</Button>
      </div>;
    })}
    {rejected.map(tag => <div key={tag} data-tag={tag} data-tag-origin="rejected" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '4px 0' }}>
      <span style={{ overflowWrap: 'anywhere' }}># {tag}</span><small>已移除</small>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => decide(tag, 'confirm')}>恢复并确认</Button>
    </div>)}
  </details>;
}

/** One explicit save path; drafts stay local and survive request failures. */
export function WikiEditor({ wikiPath, historyFirst, onSaved, onClose }: {
  wikiPath: string; historyFirst: boolean; onSaved: () => Promise<boolean>; onClose: () => void;
}) {
  const dialog = React.useRef<HTMLDialogElement>(null); const live = React.useRef(true);
  const active = React.useRef(false);
  const [draft, setDraft] = React.useState<WikiDraftDTO | null>(null);
  const [baseline, setBaseline] = React.useState<WikiDraftDTO | null>(null);
  const [history, setHistory] = React.useState<WikiHistoryDTO | null>(null);
  const [version, setVersion] = React.useState<{ raw: string; draft: WikiDraftDTO } | null>(null);
  const [showHistory, setShowHistory] = React.useState(historyFirst);
  const [busy, setBusy] = React.useState(true); const [error, setError] = React.useState('');
  const [saved, setSaved] = React.useState(false); const [discard, setDiscard] = React.useState(false);
  const dirty = !!draft && !!baseline && JSON.stringify(draft) !== JSON.stringify(baseline);
  const run = async (action: () => Promise<void>) => {
    if (active.current) return;
    active.current = true; setBusy(true); setError(''); setSaved(false);
    try { await action(); } catch (e) { if (live.current) setError(wikiEditErrorText(e)); }
    finally { active.current = false; if (live.current) setBusy(false); }
  };
  const load = () => void run(async () => {
    const value = await bridge.request<WikiDraftDTO>({ kind: 'library.editDraft', wikiPath });
    const versions = await bridge.request<WikiHistoryDTO>({ kind: 'library.history', wikiPath });
    if (live.current) { setDraft(value); setBaseline(value); setHistory(versions); setVersion(null); setDiscard(false); }
  });
  React.useEffect(() => {
    live.current = true; const previous = document.activeElement as HTMLElement | null;
    const node = dialog.current!; node.showModal(); load();
    return () => { live.current = false; node.close(); previous?.focus(); };
  }, []);
  const close = () => { if (active.current) return; if (dirty) setDiscard(true); else onClose(); };
  const save = () => { if (!draft || !dirty) return; void run(async () => {
    const result = await bridge.request<WikiDraftDTO>({ kind: 'library.saveDraft', draft: { ...draft, tags: draft.tags.filter(tag => tag.trim()) } });
    if (!live.current) return;
    setDraft(result); setBaseline(result); setSaved(true); setVersion(null);
    // A refresh failure does not undo the acknowledged save or reset its revision.
    if (!await onSaved()) { if (live.current) setError('修改已保存，但阅读页面刷新失败，请关闭后重新打开资料。'); }
    const versions = await bridge.request<WikiHistoryDTO>({ kind: 'library.history', wikiPath });
    if (live.current) setHistory(versions);
  }); };
  return <dialog ref={dialog} className="ar-dialog ar-source-dialog" aria-labelledby="wiki-editor-title"
    onCancel={e => { e.preventDefault(); close(); }}>
    <header><h2 id="wiki-editor-title">{showHistory ? '历史版本' : '编辑文章'}</h2><button className="ar-icon" aria-label="关闭编辑" disabled={busy} onClick={close}><X size={18}/></button></header>
    <div className="ar-dialog-content">
      <div className="ar-editor-actions"><Button size="sm" variant="ghost" disabled={busy} onClick={() => setShowHistory(false)}>编辑</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setShowHistory(true)}>历史版本（{history?.versions.length ?? '…'}）</Button></div>
      {showHistory ? <>
        <p className="ar-dialog-note">保存前的完整文件快照，仅供查看。原文文件不会被编辑。</p>
        {history && !history.versions.length && <p>还没有编辑历史。</p>}
        <div className="ar-history-list">{history?.versions.map(item => <button type="button" className="ar-source-link" disabled={busy} key={item.hash} onClick={() => void run(async () => {
          const value = await bridge.request<{ raw: string; draft: WikiDraftDTO }>({ kind: 'library.historyVersion', wikiPath, hash: item.hash });
          if (live.current) setVersion(value);
        })}>{new Date(item.capturedAt).toLocaleString()} · {Math.ceil(item.bytes / 1024)} KB · {item.hash.slice(0, 8)}</button>)}</div>
        {history?.truncated && <p>仅显示最近 200 份快照，其他历史文件仍保留。</p>}
        {version && <><pre className="ar-original">{version.raw}</pre><Button size="sm" disabled={busy || dirty || !baseline} onClick={() => {
          setDraft({ ...baseline!, title: version.draft.title, tags: version.draft.tags, content: version.draft.content }); setShowHistory(false); setSaved(false);
        }}>载入此标题、标签和正文为草稿</Button><p className="ar-dialog-note">不会立即覆盖当前文件；确认保存后才生效。</p></>}
      </> : draft && <div className="ar-editor">
        <WikiDraftFields value={draft} disabled={busy} tagsReadOnly={draft.tagReview?.writable === false} onChange={value => {
          // Text edits are explicit decisions too; discard contradictory staged
          // actions when a tag is added/removed again in the textarea.
          const tagDecisions = draft.tagDecisions?.filter(action => value.tags.includes(action.tag) === (action.decision === 'confirm'));
          setDraft({ ...draft, ...value, tagDecisions }); setSaved(false);
        }}>
          <WikiTagDecisions draft={draft} disabled={busy} onChange={value => { setDraft(value); setSaved(false); }}/>
        </WikiDraftFields>
        <p className="ar-dialog-note">只保存本地文章，不调用模型。来源、关联信息和保存前的完整文件会保留。</p>
        <div className="ar-editor-actions"><Button size="sm" disabled={busy || !dirty || !draft.title.trim()} onClick={save}>{busy ? '正在保存…' : '保存'}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={close}>关闭</Button></div>
      </div>}
      {busy && <p role="status">正在处理…</p>}
      {saved && <p role="status">已保存，旧版本已保留。</p>}
      {error && <p className="ar-error" role="alert">{error}</p>}
      {error && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { if (dirty) setDiscard(true); else load(); }}>重新载入</Button>}
      {discard && <div className="ar-status"><p>还有未保存的修改。</p><div className="ar-editor-actions">
        <Button size="sm" variant="ghost" onClick={() => setDiscard(false)}>继续编辑</Button>
        <Button size="sm" variant="ghost" onClick={load}>放弃草稿并重新载入</Button>
        <Button size="sm" variant="ghost" onClick={onClose}>放弃草稿并关闭</Button>
      </div></div>}
    </div>
  </dialog>;
}
