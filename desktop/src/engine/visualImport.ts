import { createHash } from 'node:crypto';
import { pdfParseConverter } from '@core/wiki/converters/index.js';
import { EmptyConversionError, type Converter, type ConvertInput, type ConvertContext, type ConvertOutput } from '@core/wiki/converters/types.js';
import type { VisionReader } from './visualModel.js';
import { readScanPages } from './visualPdf.js';

// Bound raster allocation before decoding on hosts without the Apple helper.
function dimensions(b: Buffer): [number, number] | undefined {
  if (b.length < 32 || b.length > 64 * 1024 * 1024) return;
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && b.toString('ascii', 12, 16) === 'IHDR'
      && b.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')))
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b.readUInt16BE() !== 0xffd8 || b.readUInt16BE(b.length - 2) !== 0xffd9) return;
  let offset = 2;
  while (offset + 9 < b.length && b[offset++] === 0xff) {
    while (b[offset] === 0xff) offset++;
    if (offset + 8 >= b.length) return;
    const marker = b[offset++];
    const length = b.readUInt16BE(offset);
    if (length < 2 || offset + length > b.length || marker === 0xda) return;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8)
      return [b.readUInt16BE(offset + 5), b.readUInt16BE(offset + 3)];
    offset += length;
  }
}

async function decode(bytes: Buffer) {
  const size = dimensions(bytes);
  if (!size || size.some(n => !n || n > 20000) || size[0] * size[1] > 40_000_000)
    throw new EmptyConversionError('图片损坏、格式不支持或尺寸过大，未发送。');
  const { loadImage } = await import('@napi-rs/canvas');
  try {
    const image = await loadImage(bytes);
    if (!image.width || !image.height || image.width * image.height !== size[0] * size[1]) throw new Error();
    return image;
  } catch { throw new EmptyConversionError('图片无法完整解码，未发送。'); }
}

// Re-encode pixels only. Never send filenames, EXIF, extra frames or original containers.
async function modelImage(bytes: Buffer) {
  const image = await decode(bytes);
  const { createCanvas } = await import('@napi-rs/canvas');
  const ratio = Math.min(1, 2400 / Math.max(image.width, image.height));
  const w = Math.max(1, Math.round(image.width * ratio)), h = Math.max(1, Math.round(image.height * ratio));
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(image, 0, 0, w, h);
  return canvas.encode('jpeg', 92);
}

function needsVision(result: ConvertOutput) {
  const text = result.content.replace(/\s/g, '');
  if (text.length < 12 || text.includes('\ufffd')) return true;
  const image = result.meta?.image as { width: number; height: number; lines: { confidence: number; box: number[] }[] } | undefined;
  if (!image?.lines?.length) return false;
  const score = image.lines.reduce((sum, line) => sum + line.confidence, 0) / image.lines.length;
  const coverage = image.lines.reduce((sum, line) => sum + line.box[2] * line.box[3], 0);
  // Sparse labels on a large canvas often describe a diagram rather than prose.
  return score < 0.8 || (coverage < 0.08 && image.width * image.height >= 400000 && text.length < 180);
}

async function recognize(input: ConvertInput, ctx: ConvertContext, local?: Converter, reader?: VisionReader): Promise<ConvertOutput> {
  let ocr: ConvertOutput | undefined;
  if (local && reader?.mode !== 'vision') {
    try { ocr = await local.convert(input, ctx); }
    catch (err) {
      ctx.signal?.throwIfAborted();
      if (!reader) throw err;
    }
    if (ocr && (!reader || !needsVision(ocr))) return ocr;
  }
  if (!reader) throw new EmptyConversionError('本机无法识别图片，请配置视觉模型。');
  ctx.signal?.throwIfAborted();
  ctx.assertCurrent?.();
  ctx.onProgress?.({ phase: '视觉模型解析' });
  const jpeg = await modelImage(input.bytes);
  ctx.signal?.throwIfAborted();
  ctx.assertCurrent?.();
  const result = await reader.read(jpeg, ctx);
  ctx.signal?.throwIfAborted();
  ctx.assertCurrent?.();
  return { content: result.text || ocr?.content || '', meta: {
    pages: 1, parser: 'vision', visualNotes: result.description, localText: ocr?.content,
  } };
}

/** The public converter remains local even when connected. Only processJob selects wikiVariant. */
export function visualConverters(local?: Converter, reader?: VisionReader): Converter[] {
  if (!local && !reader) return [];
  const baseImage: Converter = local ?? {
    name: 'image-local', extensions: ['.png', '.jpg', '.jpeg'],
    async validateInput({ bytes }) { await decode(bytes); },
    async convert() { throw new EmptyConversionError('仅收集原文不会上传图片，本机没有可用的 OCR。'); },
  };
  const image: Converter = { ...baseImage };
  const version = (vision?: VisionReader) => '1-' + createHash('sha256')
    .update(JSON.stringify([local?.name, local?.version, vision?.version])).digest('hex').slice(0, 16);
  const pdf = (vision?: VisionReader): Converter => ({
    name: 'pdf-ocr', version: version(vision), extensions: ['.pdf'], priority: 100,
    async convert(input, ctx) {
      const text = await pdfParseConverter.convert(input, ctx);
      return readScanPages(input.bytes, text, ctx, async (bytes, progress) => {
        try { return await recognize({ bytes, filePath: 'page.png' }, progress, local, vision); }
        catch (error) {
          // A valid raster with no recognized words must not invalidate other text pages.
          if (!vision && error instanceof EmptyConversionError) return { content: '' };
          throw error;
        }
      });
    },
  });
  const document: Converter = local ? pdf() : { ...pdfParseConverter };
  if (reader) {
    image.wikiVariant = { ...baseImage, name: 'image-vision', version: version(reader),
      async validateInput(input, ctx) {
        if (local?.validateInput) {
          try { return await local.validateInput(input, ctx); }
          catch (err) {
            ctx.signal?.throwIfAborted();
            if (err instanceof EmptyConversionError) throw err;
          }
        }
        await decode(input.bytes);
      },
      convert: (input, ctx) => recognize(input, ctx, local, reader) };
    document.wikiVariant = pdf(reader);
  }
  return [image, document];
}
