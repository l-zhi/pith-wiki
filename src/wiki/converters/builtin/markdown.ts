import type { Converter } from '../types.js';
import { decodeText } from './text.js';

/**
 * `.md` / `.markdown` 默认转换器：按 decodeText 解码（UTF-8 原样保留，兼容 GBK / UTF-16），不做其他处理。
 *
 * 优先级 0 —— 宿主想做"先清洗再 hydrate"只需注册一个 priority>0 的同名/同扩展
 * 转换器，自然覆盖。
 */
export const markdownPassthrough: Converter = {
  name: 'markdown-passthrough',
  version: '2',
  priority: 0,
  extensions: ['.md', '.markdown'],
  async convert({ bytes }, { signal }) {
    signal?.throwIfAborted();
    return { content: decodeText(bytes) };
  },
};
