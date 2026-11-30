import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveSafePath } from '../tools/safety.js';
import type { Source } from './types.js';

export const isImageSource = (file: string) => ['.png', '.jpg', '.jpeg'].includes(path.extname(file).toLowerCase());
export function readImageBytes(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > 64 * 1024 * 1024) throw new Error('图片不可读、为空或超过 64 MiB。');
    const buffer = Buffer.alloc(stat.size + 1); let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null); if (!count) break;
      length += count;
    }
    const after = fs.fstatSync(fd);
    if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      throw new Error('图片仍在变化，请等待同步完成后重试。');
    return buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
}

function readImageReceipt(wikiRoot: string, original: NonNullable<Source['original']>): { file: string; bytes: Buffer } {
  const file = resolveSafePath(original.cachePath, 'read', { workspaceRoot: wikiRoot, wikiRoot, readOnly: true, maxPayloadBytes: 0 });
  if (!isImageSource(file)) throw new Error('保留原图格式不正确。');
  const bytes = readImageBytes(file);
  if (createHash('sha256').update(bytes).digest('hex') !== original.contentHash) throw new Error('保留原图已变化，请先核对资料。');
  return { file, bytes };
}
export function retainedImagePath(wikiRoot: string, original: NonNullable<Source['original']>): string {
  return readImageReceipt(wikiRoot, original).file;
}
export function readRetainedImage(wikiRoot: string, original: NonNullable<Source['original']>): Buffer {
  return readImageReceipt(wikiRoot, original).bytes;
}
