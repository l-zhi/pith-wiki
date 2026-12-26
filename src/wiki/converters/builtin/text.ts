import type { Converter } from '../types.js';

/**
 * 把纯文本字节解码成字符串，兼容中文 Windows 上常见的非 UTF-8 编码。
 *
 * 旧版记事本默认按 ANSI（简体中文系统即 GBK）保存，另存为“Unicode”则是带 BOM 的
 * UTF-16。直接 utf8 解码会把这类文件整篇变成乱码再交给模型整理。
 *
 *   1. UTF-16 LE/BE BOM → 按对应 UTF-16 解码（合法 UTF-8 不会以 FF FE / FE FF 开头）
 *   2. UTF-8 BOM → 宽松 utf8，与原来一样（BOM 已表明编码，个别坏字节不改按 GB18030 解读）
 *   3. 合法 UTF-8（允许末尾字符被截断）→ 与原来一样用 Buffer#toString('utf8')
 *   4. 按 UTF-8 解码时坏字符多于正常的非 ASCII 字符，且能按 GB18030（GBK 超集）
 *      严格解码 → 用 GB18030
 *   5. 其余情况 → 宽松 utf8，与原行为一致
 *
 * GBK 中文几乎每个汉字都不是合法 UTF-8；个别字节损坏的 UTF-8 中文仍以正常字符为主，
 * 不会被整篇改按 GBK 解读。运行时缺少 GB18030 解码器（精简 ICU）时直接回退。
 */
export function decodeText(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.toString('utf8');
  try {
    // stream: 末尾被截断的多字节字符不算失败——短的截断 UTF-8 中文可能恰好是合法 GB18030。
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: true });
    return bytes.toString('utf8');
  } catch { /* 不是合法 UTF-8，继续尝试 GB18030 */ }
  const utf8 = bytes.toString('utf8');
  // 只有少量坏字节、其余非 ASCII 都能按 UTF-8 正常解出的，按损坏的 UTF-8 处理。
  let invalid = 0, valid = 0;
  for (const ch of utf8) {
    if (ch === '\ufffd') invalid++;
    else if (ch.codePointAt(0)! > 0x7f) valid++;
  }
  if (invalid <= valid) return utf8;
  try { return new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
  catch { return utf8; }
}

/**
 * `.txt` / `.text` 转换器：按 decodeText 解码（UTF-8 为主，兼容 GBK / UTF-16）。
 *
 * 与 markdown-passthrough 实质相同，分开是为了让 `.txt` 落到一个明确的转换器名上，
 * 缓存 key 不会被 markdown 复用，将来也方便在这里追加"剥离 ANSI 颜色码"之类的处理。
 */
export const textPassthrough: Converter = {
  name: 'text-passthrough',
  version: '2',
  priority: 0,
  extensions: ['.txt', '.text'],
  async convert({ bytes }, { signal }) {
    signal?.throwIfAborted();
    return { content: decodeText(bytes) };
  },
};
