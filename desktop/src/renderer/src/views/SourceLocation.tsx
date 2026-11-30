import React from 'react';
import { X } from 'lucide-react';
import { bridge } from '../bridge';
import { Button } from '../ds';
import type { SourceLocationPreviewDTO } from '../../../shared/protocol';

export function SourceLocation({ wikiPath, initialTarget, onClose }: { wikiPath: string; initialTarget?: string; onClose: () => void }) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const live = React.useRef(true), active = React.useRef(false);
  const [preview, setPreview] = React.useState<SourceLocationPreviewDTO | null>(null);
  const [busy, setBusy] = React.useState(false), [error, setError] = React.useState('');
  React.useEffect(() => {
    live.current = true;
    const previous = document.activeElement as HTMLElement | null, node = dialog.current!;
    node.showModal();
    if (initialTarget) {
      active.current = true; setBusy(true);
      void bridge.request<SourceLocationPreviewDTO>({ kind: 'library.locationPreview', wikiPath, target: initialTarget })
        .then(value => { if (live.current) setPreview(value); })
        .catch(e => { if (live.current) setError((e as Error).message); })
        .finally(() => { active.current = false; if (live.current) setBusy(false); });
    }
    return () => { live.current = false; node.close(); previous?.focus(); };
  }, [wikiPath, initialTarget]);
  const run = async (confirm: boolean) => {
    if (active.current || confirm && !preview) return;
    active.current = true; setBusy(true); setError('');
    try {
      if (confirm && preview) {
        await bridge.request({ kind: 'library.confirmLocation', wikiPath, target: preview.to, revision: preview.revision });
        if (live.current) onClose();
      } else {
        const target = await window.pith.pickSourceFile();
        if (!target || !live.current) return;
        setPreview(null);
        const result = await bridge.request<SourceLocationPreviewDTO>({ kind: 'library.locationPreview', wikiPath, target });
        if (live.current) setPreview(result);
      }
    } catch (e) { if (live.current) { setError((e as Error).message); setPreview(null); } }
    finally { active.current = false; if (live.current) setBusy(false); }
  };
  return <dialog ref={dialog} className="ar-dialog ar-source-dialog" aria-labelledby="source-location-title"
    onCancel={event => { event.preventDefault(); if (!active.current) onClose(); }}>
    <header><h2 id="source-location-title">确认原文新位置</h2><button className="ar-icon" disabled={busy} aria-label="关闭位置确认" onClick={onClose}><X size={18}/></button></header>
    <div className="ar-dialog-content">
      <p>原文件移动或改名后，选择它现在的位置，继续使用已有 Wiki。</p>
      <p>请确认选择的是原文件。这里不比较文件内容，也不会搬动文件或重新整理 Wiki；已保存的原文副本继续保留。</p>
      {preview && <div><p>原位置</p><p className="ar-source-path">{preview.from}</p><p>新位置 · {preview.bytes.toLocaleString()} 字节</p><p className="ar-source-path">{preview.to}</p></div>}
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">正在核对位置…</p>}
      <div className="ar-dialog-actions"><Button size="sm" variant={preview ? 'ghost' : 'primary'} disabled={busy} onClick={() => void run(false)}>{preview ? '重新选择' : '选择原文件'}</Button>
        {preview && <Button size="sm" disabled={busy} onClick={() => void run(true)}>确认这是原文的新位置</Button>}</div>
    </div>
  </dialog>;
}
