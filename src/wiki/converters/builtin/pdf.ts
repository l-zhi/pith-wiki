import { PDFParse } from 'pdf-parse';
import type { Converter } from '../types.js';

/**
 * `.pdf` 转换器：用 pdf-parse v2 抽取文字。
 *
 * 实现要点：
 *   - pdf-parse 的 `data` 接受 TypedArray —— 我们把 Buffer 转成 Uint8Array 喂进去
 *   - v2 按物理页顺序保留空页，以 form-feed 分页；原文中的 form-feed 规范成换行
 *   - meta.pages 记录页数；invalid PDF 会让 pdf-parse 抛错，processJob 当失败处理
 *   - 显式调用 `destroy()` 释放底层 worker 句柄，避免 Node 进程因 pdfjs 残留 keep-alive
 *
 * 不做的事（v1 之外）：
 *   - 扫描 PDF 的 OCR：等真有需求再单独写一个 priority 更高的 `pdf-ocr` 转换器覆盖
 *   - 提取图像/表格：pdf-parse 支持 getImage/getTable，但喂给 LLM 用文字就够
 */
export const pdfParseConverter: Converter = {
  name: 'pdf-parse',
  version: '2',
  priority: 0,
  extensions: ['.pdf'],
  async convert({ bytes }, { signal }) {
    signal?.throwIfAborted();
    // 转成 Uint8Array：pdfjs 内部会把数据 transfer 到 worker，传共享 Buffer
    // 可能在某些版本 Node 引发问题
    const data = new Uint8Array(bytes);
    const parser = new PDFParse({ data });
    try {
      const text = await parser.getText();
      signal?.throwIfAborted();
      // Never infer page numbers from concatenated text or discard blank pages.
      if (!Number.isSafeInteger(text.total) || text.total < 1 || text.pages.length !== text.total
        || text.pages.some((page, index) => page.num !== index + 1 || typeof page.text !== 'string'))
        throw new Error('PDF page extraction is incomplete; no paginated source was saved.');
      const content = text.pages.map(page => page.text.replace(/\f/g, '\n')).join('\n\f\n');
      return {
        content,
        meta: {
          pages: text.total,
        },
      };
    } finally {
      await parser.destroy();
    }
  },
};
