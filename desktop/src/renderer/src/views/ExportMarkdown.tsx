import React from 'react';
import { X } from 'lucide-react';
import { bridge } from '../bridge';
import { Button } from '../ds';
import type { WikiExportDTO, OutputExportDTO } from '../../../shared/protocol';

export function ExportMarkdown({ wikiPath, onClose, outputFile = false }: { wikiPath: string; onClose: () => void; outputFile?: boolean }) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const live = React.useRef(true), active = React.useRef(false);
  const [snapshot, setSnapshot] = React.useState<WikiExportDTO | OutputExportDTO | null>(null);
  const [busy, setBusy] = React.useState(false), [error, setError] = React.useState(''), [saved, setSaved] = React.useState('');
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null; const node = dialog.current!;
    live.current = true; node.showModal();
    void bridge.request<WikiExportDTO | OutputExportDTO>({ kind: outputFile ? 'library.outputExport' : 'library.exportPreview', wikiPath })
      .then(value => { if (live.current) setSnapshot(value); }).catch(e => { if (live.current) setError((e as Error).message); });
    return () => { live.current = false; node.close(); previous?.focus(); };
  }, [wikiPath, outputFile]);
  const save = async () => {
    if (!snapshot || active.current) return;
    active.current = true; setBusy(true); setError(''); setSaved('');
    try {
      const result = 'wikiPath' in snapshot
        ? await window.pith.exportFile({ wikiPath: snapshot.wikiPath, revision: snapshot.revision })
        : 'base64' in snapshot
        ? await window.pith.exportFile({ fileName: snapshot.fileName, base64: snapshot.base64 })
        : await window.pith.exportMarkdown({ fileName: snapshot.fileName, content: snapshot.content });
      if (!live.current) return;
      if (result.status === 'saved') setSaved(result.path);
      else if (result.status === 'error') setError(result.message);
    } catch (e) { if (live.current) setError((e as Error).message); }
    finally { active.current = false; if (live.current) setBusy(false); }
  };
  const preview = snapshot && ('content' in snapshot ? snapshot.content : snapshot.preview);
  const truncated = snapshot && ('content' in snapshot ? snapshot.content.length > 64000 : snapshot.truncated);
  const dismiss = async () => {
    if (active.current) {
      try { await window.pith.cancelExport(); }
      catch { if (live.current) setError('无法取消导出，请稍后重试。'); return; }
    }
    onClose();
  };
  return <dialog ref={dialog} className="ar-dialog ar-source-dialog" aria-labelledby="export-title"
    onCancel={event => { event.preventDefault(); void dismiss(); }}>
    <header><h2 id="export-title">{outputFile ? '导出文件副本' : '导出 Markdown'}</h2><button className="ar-icon" aria-label={busy ? '取消并关闭导出' : '关闭导出'} onClick={() => void dismiss()}><X size={18}/></button></header>
    <div className="ar-dialog-content">
      <p className="ar-source-path">保存当前预览的文件副本，保留原有元数据与正文。资料库中的文件保持不变。</p>
      {!snapshot && !error && <p role="status">正在读取…</p>}
      {snapshot && <><p>{snapshot.fileName} · {snapshot.bytes.toLocaleString()} 字节</p>
        {typeof preview === 'string' ? <pre className="ar-original">{preview.slice(0, 64000)}</pre>
          : <p>{'wikiPath' in snapshot ? '文件超过预览大小限制，将核对文件版本并保存完整副本。' : '此文件不支持文本预览，将按原始格式保存完整副本。'}</p>}
        {truncated && <p className="ar-status">预览仅显示前段，导出文件包含全部内容。</p>}</>}
      {error && <p role="alert">{error}</p>}
      {saved && <p role="status" className="ar-source-path">已导出到 {saved}</p>}
      <div className="ar-dialog-actions"><Button size="sm" disabled={!snapshot || busy} onClick={() => void save()}>{busy ? '正在导出…' : saved ? '另存一份副本' : '选择位置并导出'}</Button></div>
    </div>
  </dialog>;
}
