import React from 'react';
import { X } from 'lucide-react';
import { Button } from '../ds';
import { bridge } from '../bridge';
import { useStore } from '../store';
import type { WikiVersionPreviewDTO, WikiVersionRequestDTO, WikiVersionResultDTO, WikiVersionSourceDTO } from '../../../shared/protocol';

const errorText = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const code = /Wiki version ([a-z_]+)/.exec(message)?.[1];
  const messages: Record<string, string> = {
    missing_source: '所选原文已不存在。可以明确改用保留的文本或当前 Wiki。',
    source_unavailable: '没有记录这种来源。请选择其他输入。',
    source_changed: '预览后原文发生变化，请重新预览。', wiki_changed: '预览后文章发生变化，请重新预览。',
    truncation_required: '原文较长，请确认仅整理前段内容，或关闭后缩小原文范围。',
    too_large: '原文或转换结果过大，暂不能通过这里整理。', invalid_text: '文件不是有效的 UTF-8 文本。',
    empty_source: '所选输入没有可整理的文字。', read_only: '当前为只读模式或任务执行器不可用。',
    output_collection: '输出区保留生成结果，请在资料集合中生成 Wiki 版本。',
    snapshot_changed: '已保存的原文快照发生变化，请在仪表盘核对任务。', invalid_snapshot: '原文快照校验失败，请在仪表盘核对任务。',
    request_conflict: '此请求与已有记录不一致，请在仪表盘核对；旧 Wiki 不受影响。',
  };
  return (code && messages[code]) || `操作未完成：${message}`;
};

export function GenerateWikiVersion({ wikiPath, sourceType, onClose }: { wikiPath: string; sourceType: string; onClose: () => void }) {
  const dialog = React.useRef<HTMLDialogElement>(null); const live = React.useRef(true); const active = React.useRef(false);
  const attempt = React.useRef<WikiVersionRequestDTO | null>(null);
  const [mode, setMode] = React.useState<WikiVersionSourceDTO>(sourceType === 'file' ? 'source' : 'wiki');
  const [preview, setPreview] = React.useState<WikiVersionPreviewDTO | null>(null);
  const [allowTruncation, setAllowTruncation] = React.useState(false);
  const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState('');
  const [uncertain, setUncertain] = React.useState(false); const [result, setResult] = React.useState<WikiVersionResultDTO | null>(null);
  const run = async (action: () => Promise<void>) => {
    if (active.current) return;
    active.current = true; setBusy(true); setError('');
    try { await action(); } catch (e) { if (live.current) setError(errorText(e)); }
    finally { active.current = false; if (live.current) setBusy(false); }
  };
  const load = () => void run(async () => {
    setPreview(null); setAllowTruncation(false);
    const value = await bridge.request<WikiVersionPreviewDTO>({ kind: 'library.versionPreview', wikiPath, sourceMode: mode });
    if (live.current) setPreview(value);
  });
  React.useEffect(() => {
    live.current = true; const previous = document.activeElement as HTMLElement | null; const node = dialog.current!; node.showModal();
    return () => { live.current = false; node.close(); previous?.focus(); };
  }, []);
  const submit = () => void run(async () => {
    if (!preview) return;
    attempt.current ??= { requestId: crypto.randomUUID(), wikiPath, wikiRevision: preview.wikiRevision,
      sourceMode: preview.sourceMode, sourceRevision: preview.sourceRevision, allowTruncation };
    try {
      const value = await bridge.request<WikiVersionResultDTO>({ kind: 'library.generateVersion', input: attempt.current });
      if (live.current) { setResult(value); setUncertain(false); }
    } catch (e) {
      const code = e instanceof Error ? /Wiki version ([a-z_]+)/.exec(e.message)?.[1] : undefined;
      const rejected = ['source_changed', 'wiki_changed', 'truncation_required', 'source_unavailable', 'missing_source',
        'too_large', 'invalid_text', 'empty_source', 'read_only', 'output_collection', 'excluded'].includes(code ?? '');
      if (rejected) { attempt.current = null; if (live.current) setPreview(null); }
      if (live.current) setUncertain(!rejected);
      throw e;
    }
  });
  const close = () => { if (!active.current) onClose(); };
  const dashboard = () => { onClose(); useStore.getState().setNav('dashboard'); };
  const frozen = busy || uncertain || !!result;
  return <dialog ref={dialog} className="ar-dialog ar-source-dialog" aria-labelledby="wiki-version-title" onCancel={e => { e.preventDefault(); close(); }}>
    <header><h2 id="wiki-version-title">生成新版本</h2><button className="ar-icon" disabled={busy} aria-label="关闭生成新版本" onClick={close}><X size={18}/></button></header>
    <div className="ar-dialog-content ar-editor">
      <p className="ar-dialog-note">整理结果另存为新文章。现有 Wiki、链接和原文保留，新文章沿用现有标签。</p>
      <label>使用的内容<select disabled={frozen} value={mode} onChange={e => { setMode(e.target.value as WikiVersionSourceDTO); setPreview(null); setError(''); setAllowTruncation(false); }}>
        <option value="source">本地原文文件</option><option value="cache">保留的原文文本</option><option value="wiki">当前 Wiki 正文</option>
      </select></label>
      <p className="ar-dialog-note">飞书和微信读书资料使用已导入的本地副本，不会在这里获取远端最新内容。</p>
      {!result && !uncertain && <Button size="sm" variant="ghost" disabled={busy} onClick={load}>{preview ? '重新预览' : '预览输入'}</Button>}
      {preview && <><p>{preview.sourceLabel} · {preview.characters.toLocaleString()} 字符</p><pre className="ar-original">{preview.excerpt}{preview.characters > preview.excerpt.length ? '\n…（这里只预览前 2,000 字符）' : ''}</pre>
        {preview.strippedImages && <p className="ar-dialog-note">内嵌图片数据会跳过，仅整理可提取的文字。</p>}
        {preview.truncated && <label className="ar-version-consent"><input type="checkbox" disabled={frozen} checked={allowTruncation} onChange={e => setAllowTruncation(e.target.checked)}/>原文较长，确认仅整理前 60,000 字符的可用文字；完整原文快照仍保留。</label>}
      </>}
      {busy && <p role="status">正在读取或提交…</p>}
      {error && <p role="alert" className="ar-error">{error}</p>}
      {uncertain && <p role="status">提交结果尚未确认。重试会核对同一个请求；也可以到仪表盘查看，避免重复发起。</p>}
      {result && <p role="status">{result.status === 'queued' ? '已加入任务列表。' : '已找到此请求对应的任务。'}进度、取消和失败重试均在仪表盘中查看。</p>}
      <div className="ar-editor-actions">
        {!result && <Button size="sm" disabled={busy || !preview || (preview.truncated && !allowTruncation)} onClick={submit}>{uncertain ? '核对并重试提交' : '生成新版本'}</Button>}
        {(result || uncertain) && <Button size="sm" disabled={busy} onClick={dashboard}>查看仪表盘</Button>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={close}>关闭</Button>
      </div>
    </div>
  </dialog>;
}
