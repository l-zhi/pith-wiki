import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
vi.mock('../src/renderer/src/bridge', () => ({ bridge: { request: vi.fn() } }));
vi.mock('../src/renderer/src/store', () => ({ useStore: vi.fn() }));
import { SourceText, EntryReader } from '../src/renderer/src/views/EntryReader';
import { useStore } from '../src/renderer/src/store';
import { locateSourceQuote, sourcePdfPages } from '../../src/wiki/sourceAnchor.js';

const text = '前段\n\n<script>引用🌱</script>\n\n后段';
const quote = '<script>引用🌱</script>';
const anchor = { version: 1 as const, revision: 'a'.repeat(64), start: text.indexOf(quote), end: text.indexOf(quote) + quote.length, quote };
const preview = { available: true, text, revision: anchor.revision, bytesRead: 80, truncated: false };

it('renders HTML/SVG outputs as escaped source with export controls, without Wiki mutation actions', () => {
  vi.mocked(useStore).mockReturnValueOnce({ title: 'page.html', wikiPath: 'results/page.html', content: '<script>run()</script><svg onload="run()"/>',
    outputFile: { bytes: 50, extension: 'HTML' }, outputPreview: { truncated: true }, updated: '2026-11-11' }).mockReturnValueOnce(undefined);
  const html = renderToStaticMarkup(<EntryReader/>);
  expect(html).toContain('&lt;script&gt;run()&lt;/script&gt;'); expect(html).not.toContain('<script>'); expect(html).not.toContain('<svg onload');
  expect(html).toContain('导出副本'); expect(html).toContain('当前仅显示前段');
  expect(html).not.toContain('生成 Wiki'); expect(html).not.toContain('编辑文章');
});

it('renders raster output as an image with its file title and keeps export available', () => {
  vi.mocked(useStore).mockReturnValueOnce({ title: 'chart.png', wikiPath: 'results/chart.png', content: '',
    outputFile: { bytes: 8, extension: 'PNG' }, outputPreview: { truncated: false, imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=' }, updated: '2026-11-11' }).mockReturnValueOnce(undefined);
  const html = renderToStaticMarkup(<EntryReader/>);
  expect(html).toContain('class="ar-output-image"');
  expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  expect(html).toContain('alt="chart.png"');
  expect(html).toContain('导出副本');
  expect(html).not.toContain('文件内容为空');
});

it('highlights only the verified passage and renders source text as escaped text', () => {
  const html = renderToStaticMarkup(<SourceText preview={preview} anchor={anchor}/>);
  expect(html).toContain('<mark'); expect(html).toContain('&lt;script&gt;引用🌱&lt;/script&gt;');
  expect(html).not.toContain('<script>'); expect(html).toContain('前段'); expect(html).toContain('后段');
});

it('keeps old citations as plain source reads', () => {
  const html = renderToStaticMarkup(<SourceText preview={preview}/>);
  expect(html).not.toContain('<mark'); expect(html).not.toContain('role="status"'); expect(html).toContain('前段');
});

it.each([
  [{ ...preview, revision: 'b'.repeat(64) }, '版本已变化'],
  [{ ...preview, text: '前段', truncated: true }, '超出当前预览'],
  [{ ...preview, available: false, text: '' }, '暂不可读取'],
])('shows the stored excerpt without highlighting an unverified current location', (value, message) => {
  const html = renderToStaticMarkup(<SourceText preview={value} anchor={anchor}/>);
  expect(html).not.toContain('<mark'); expect(html).toContain(message); expect(html).toContain('当时引用');
  expect(html).not.toContain('<script>');
});

it('shows physical PDF pages including blank pages and highlights the selected page excerpt', () => {
  const text = 'same\n\f\n\n\f\nsame';
  const p = { ...preview, text, pages: sourcePdfPages(text) };
  const a = locateSourceQuote(p, 'same', 3)!;
  const html = renderToStaticMarkup(<SourceText preview={p} anchor={a}/>);
  expect(html).toContain('PDF 第 1 页'); expect(html).toContain('PDF 第 2 页'); expect(html).toContain('PDF 第 3 页');
  expect(html).toContain('可能为空白页或图片页');
  expect(html.match(/<mark/g)).toHaveLength(1);
  expect(html.indexOf('<mark')).toBeGreaterThan(html.indexOf('PDF 第 3 页'));
});

it('does not call a preview cut off at a page boundary an empty PDF page', () => {
  const text = 'first\n\f';
  const html = renderToStaticMarkup(<SourceText preview={{ ...preview, text, truncated: true, pages: sourcePdfPages(text) }}/>);
  expect(html).toContain('此页文字尚未完整读取'); expect(html).not.toContain('可能为空白页');
});
