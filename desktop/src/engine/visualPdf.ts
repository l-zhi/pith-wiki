import { createRequire } from 'node:module';
import path from 'node:path';
import { EmptyConversionError, type ConvertContext, type ConvertOutput } from '@core/wiki/converters/types.js';

const MAX_SCAN_PAGES = 30;
const needsCheck = (text: string) => text.replace(/\s/g, '').length < 32 || /\ufffd{3,}/.test(text);

/** Keep the existing extraction for text layers. Only rasterize sparse pages with image operators. */
export async function readScanPages(bytes: Buffer, source: ConvertOutput, ctx: ConvertContext,
  recognize: (png: Buffer, ctx: ConvertContext) => Promise<ConvertOutput>): Promise<ConvertOutput> {
  const pages = source.content.split('\n\f\n');
  if (pages.length !== source.meta?.pages || !pages.some(needsCheck)) return source;
  ctx.signal?.throwIfAborted();
  const canvas = await import('@napi-rs/canvas');
  // Electron's lightweight text-only shim lacks the inverse transforms required by PDF.js rendering.
  const globals = globalThis as Record<string, unknown>;
  if (!(globals.DOMMatrix as { prototype?: { invertSelf?: unknown } })?.prototype?.invertSelf)
    globals.DOMMatrix = canvas.DOMMatrix;
  globals.Path2D ??= canvas.Path2D;
  globals.ImageData ??= canvas.ImageData;
  const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // PDF.js' Node factories read bundled filesystem paths, never remote font or codec URLs.
  const assets = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const task = getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, maxImageSize: 40_000_000,
    useSystemFonts: false, disableFontFace: true, useWorkerFetch: false,
    standardFontDataUrl: path.join(assets, 'standard_fonts') + '/',
    cMapUrl: path.join(assets, 'cmaps') + '/', wasmUrl: path.join(assets, 'wasm') + '/' });
  const abort = () => { void task.destroy().catch(() => {}); };
  ctx.signal?.addEventListener('abort', abort, { once: true });
  try {
    const doc = await task.promise;
    if (doc.numPages !== pages.length) throw new EmptyConversionError('PDF 页码无法核对，未发送页面。');
    const scans: number[] = [];
    for (let i = 0; i < pages.length; i++) {
      if (!needsCheck(pages[i])) continue;
      ctx.signal?.throwIfAborted();
      const page = await doc.getPage(i + 1);
      try {
        const ops = await page.getOperatorList();
        if (ops.fnArray.some(op => [OPS.paintImageXObject, OPS.paintInlineImageXObject,
          OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObject].includes(op))) scans.push(i);
      } finally { page.cleanup(); }
      if (scans.length > MAX_SCAN_PAGES)
        throw new EmptyConversionError('扫描页超过 30 页，请拆分 PDF 后重试。未发送页面。');
    }
    const notes: string[] = [];
    for (const i of scans) {
      ctx.signal?.throwIfAborted();
      ctx.assertCurrent?.();
      const page = await doc.getPage(i + 1);
      const progress = (phase: string) => ctx.onProgress?.({ phase: `PDF 第 ${i + 1} 页 · ${phase}`, cur: i + 1, total: pages.length });
      try {
        progress('渲染扫描页');
        const size = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(3, 2200 / Math.max(size.width, size.height)) });
        const { width, height } = viewport;
        if (![width, height].every(v => Number.isFinite(v) && v >= 1 && v <= 2201)) throw new EmptyConversionError('PDF 页面尺寸异常。');
        const raster = canvas.createCanvas(Math.ceil(width), Math.ceil(height));
        const render = page.render({ canvas: raster as unknown as Parameters<typeof page.render>[0]['canvas'], viewport });
        const cancel = () => render.cancel();
        ctx.signal?.addEventListener('abort', cancel, { once: true });
        try { await render.promise; } finally { ctx.signal?.removeEventListener('abort', cancel); }
        ctx.signal?.throwIfAborted();
        const png = await raster.encode('png');
        const result = await recognize(png, { ...ctx, onProgress: p => progress(p.phase) });
        const text = result.content.replace(/\f/g, '\n').trim();
        if (text) pages[i] = text;
        if (result.meta?.visualNotes) notes.push(`Page ${i + 1}: ${result.meta.visualNotes}`);
      } finally { page.cleanup(); }
    }
    return { content: pages.join('\n\f\n'), meta: { ...source.meta, scanPages: scans.map(i => i + 1),
      ...(notes.length ? { visualNotes: notes.join('\n') } : {}) } };
  } finally {
    ctx.signal?.removeEventListener('abort', abort);
    await task.destroy();
  }
}
