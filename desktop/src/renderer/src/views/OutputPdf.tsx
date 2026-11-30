import React from 'react';
import { getDocument, GlobalWorkerOptions, AnnotationMode, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

/** Read one page at a time. No PDF scripts, forms, links, attachments or external navigation. */
export default function OutputPdf({ base64 }: { base64: string }) {
  const [document, setDocument] = React.useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = React.useState(1);
  const [zoom, setZoom] = React.useState(1);
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState('');
  const [width, setWidth] = React.useState(600);
  const [pixelRatio, setPixelRatio] = React.useState(() => window.devicePixelRatio || 1);
  const container = React.useRef<HTMLDivElement>(null);
  const canvasHost = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    // Moving a window between displays can change pixel density without changing its CSS width.
    const resolution = window.matchMedia(`(resolution: ${pixelRatio}dppx)`);
    const refresh = () => setPixelRatio(window.devicePixelRatio || 1);
    resolution.addEventListener('change', refresh);
    window.addEventListener('resize', refresh);
    return () => {
      resolution.removeEventListener('change', refresh);
      window.removeEventListener('resize', refresh);
    };
  }, [pixelRatio]);
  React.useEffect(() => {
    const node = container.current!;
    const observer = new ResizeObserver(entries => setWidth(Math.max(200, Math.floor(entries[0].contentRect.width))));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  React.useEffect(() => {
    let live = true;
    setError(''); setBusy(true); setDocument(null); setPage(1);
    const assets = new URL('pdf-assets/', window.location.href).href;
    const task = getDocument({ data: Uint8Array.from(atob(base64), char => char.charCodeAt(0)),
      cMapUrl: `${assets}cmaps/`, cMapPacked: true, standardFontDataUrl: `${assets}standard_fonts/`, wasmUrl: `${assets}wasm/`,
      useWorkerFetch: false, isEvalSupported: false, enableXfa: false });
    void task.promise.then(pdf => { if (live) setDocument(pdf); }).catch(reason => {
      if (live) { setError(`PDF 无法预览：${reason.message || String(reason)}。仍可导出原文件。`); setBusy(false); }
    });
    return () => { live = false; void task.destroy().catch(() => {}); };
  }, [base64]);
  React.useEffect(() => {
    if (!document) return;
    let live = true, render: RenderTask | undefined;
    const canvas = window.document.createElement('canvas');
    canvas.setAttribute('aria-label', `PDF 第 ${page} 页`);
    canvasHost.current!.replaceChildren(canvas);
    setBusy(true); setError('');
    void document.getPage(page).then(async pdfPage => {
      if (!live) return;
      const original = pdfPage.getViewport({ scale: 1 });
      // Bound decoded surface size as well as file size; large pages remain viewable at a reduced scale.
      const scale = Math.min(width / original.width * zoom, 4096 / Math.max(original.width, original.height), Math.sqrt(4_000_000 / (original.width * original.height)));
      const viewport = pdfPage.getViewport({ scale });
      // CSS size controls fit/zoom; backing pixels follow the display, within the same memory ceiling.
      const density = Math.min(pixelRatio, 4096 / Math.max(viewport.width, viewport.height), Math.sqrt(4_000_000 / (viewport.width * viewport.height)));
      canvas.width = Math.max(1, Math.floor(viewport.width * density));
      canvas.height = Math.max(1, Math.floor(viewport.height * density));
      canvas.style.width = `${viewport.width}px`; canvas.style.height = `${viewport.height}px`;
      render = pdfPage.render({ canvas, viewport,
        transform: [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0],
        annotationMode: AnnotationMode.DISABLE });
      await render.promise;
      pdfPage.cleanup();
      if (live) setBusy(false);
    }).catch(reason => {
      if (live) { canvas.remove(); setError(`此页无法显示：${reason.message || String(reason)}。可尝试其他页或导出原文件。`); setBusy(false); }
    });
    return () => { live = false; render?.cancel(); canvas.remove(); };
  }, [document, page, width, zoom, pixelRatio]);
  return <section ref={container} aria-label="PDF 预览" style={{ minWidth: 0 }}>
    {document && <div className="ar-output-pdf-controls">
      <button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
      <span aria-live="polite">第 {page} / {document.numPages} 页</span>
      <button disabled={page >= document.numPages} onClick={() => setPage(page + 1)}>下一页</button>
      <label>缩放 <select value={zoom} onChange={event => setZoom(Number(event.target.value))}>
        <option value={1}>适应宽度</option><option value={1.5}>150%</option><option value={2}>200%</option>
      </select></label>
    </div>}
    {busy && <p role="status">正在读取 PDF…</p>}
    {error && <p role="alert">{error}</p>}
    <div ref={canvasHost} className="ar-output-pdf-page" role="region" aria-label="PDF 页面" tabIndex={0} aria-busy={busy}/>
  </section>;
}
