import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveSafePath } from '../../tools/safety.js';
import type { QueueJob } from './state.js';

/** Verify the existing sidecar before first-time Wiki generation; no new store. */
export function readParsedSource(wikiRoot: string, source: NonNullable<QueueJob['parsedSource']>): string {
  if (!source.contentHash) throw new Error('保留文本缺少校验记录，不能自动用于生成 Wiki。');
  const file = resolveSafePath(source.cachePath, 'read', { workspaceRoot: wikiRoot, wikiRoot, readOnly: true, maxPayloadBytes: 0 });
  if (path.extname(file).toLowerCase() !== '.md') throw new Error('保留文本格式不正确。');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('保留文本不可读或超过处理上限。');
    // Bound the read itself too: a concurrently growing file must not bypass fstat's limit.
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length > stat.size) throw new Error('保留文本已变化，请先核对资料；没有生成 Wiki。');
    const bytes = buffer.subarray(0, length);
    if (createHash('sha256').update(bytes).digest('hex') !== source.contentHash) throw new Error('保留文本已变化，请先核对资料；没有生成 Wiki。');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally { fs.closeSync(fd); }
}
