/**
 * 纯文本 / Markdown 转换器的编码兼容：中文 Windows 记事本保存的 GBK（ANSI）和
 * UTF-16（Unicode）文件要解出原文，不能整篇乱码后再交给模型；UTF-8 行为保持不变。
 */
import { describe, expect, it } from 'vitest';
import { markdownPassthrough, textPassthrough } from '../src/wiki/converters/index.js';

const text = '成本1500，估值1000万？复盘笔记。\r\n第二行 English mixed.\r\n';
// `iconv -f UTF-8 -t GBK` of `text`; Node has no built-in GBK encoder.
const gbk = Buffer.from('b3c9b1be31353030a3acb9c0d6b531303030cdf2a3bfb8b4c5ccb1cabcc7a1a30d0a'
  + 'b5dab6fed0d020456e676c697368206d697865642e0d0a', 'hex');

describe('passthrough 转换器的文本编码', () => {
  it('decodes GBK and UTF-16 text saved by Windows Notepad instead of producing mojibake', async () => {
    expect(gbk.toString('utf8')).not.toBe(text);
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    const utf16be = Buffer.from(utf16le).swap16();
    for (const [converter, bytes] of [
      [textPassthrough, gbk], [markdownPassthrough, gbk], [textPassthrough, utf16le], [textPassthrough, utf16be],
    ] as const) {
      const out = await converter.convert({ filePath: '/x.txt', bytes }, {});
      expect(out.content).toBe(text);
    }
  });

  it('keeps UTF-8, its BOM and lenient decoding of damaged UTF-8 unchanged', async () => {
    const bom = Buffer.from('\ufeff# 标题\n', 'utf8');
    expect((await markdownPassthrough.convert({ filePath: '/x.md', bytes: bom }, {})).content).toBe(bom.toString('utf8'));
    // Truncated or slightly damaged UTF-8 Chinese must not be reread as GBK.
    const truncated = Buffer.concat([Buffer.from('中文笔记', 'utf8'), Buffer.from([0xe4, 0xb8])]);
    const damaged = Buffer.from('复盘：成本与估值', 'utf8');
    damaged[22] = 0xc4; // Strictly valid GB18030 now, but still mostly UTF-8.
    for (const bytes of [truncated, damaged])
      expect((await textPassthrough.convert({ filePath: '/x.txt', bytes }, {})).content).toBe(bytes.toString('utf8'));
  });

  it('keeps a UTF-8 BOM file on lenient UTF-8 even when damaged bytes would make it valid GB18030', async () => {
    // BOM + "a" + 0xC4 0xE3 ("你" in GBK): mostly replacement characters as UTF-8, strictly valid GB18030.
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xc4, 0xe3]);
    for (const converter of [textPassthrough, markdownPassthrough])
      expect((await converter.convert({ filePath: '/x.txt', bytes }, {})).content).toBe(bytes.toString('utf8'));
  });
});
