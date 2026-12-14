import { spawn } from 'node:child_process';
import path from 'node:path';
import { z } from 'zod';
import { EmptyConversionError, type Converter } from '@core/wiki/converters/types.js';
import type { CheckSourceAvailability, ReadSourceBytes } from '@core/wiki/queue/processJob.js';
import { isImageSource } from '@core/wiki/imageSource.js';
import { placeholderSourcePath, type ResolveWatchPlaceholder } from '@core/wiki/queue/watcher.js';

const Recognition = z.object({
  width: z.number().int().positive().max(20000), height: z.number().int().positive().max(20000),
  format: z.enum(['png', 'jpeg']), orientation: z.number().int().min(1).max(8), revision: z.number().int(),
  languages: z.array(z.string()).max(32),
  lines: z.array(z.object({ text: z.string().max(100000), confidence: z.number().min(0).max(1),
    box: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]) })).max(100000),
});
const failure: Record<string, string> = {
  invalid_image: '图片不完整、已损坏，或超过 4000 万像素；未送往模型。',
  image_too_large: '图片超过 64 MiB，未送往模型。',
  unsupported_system: '本地图片文字识别需要 macOS 13 或更新版本。',
  recognition_failed: '本地文字识别失败，请稍后重试。',
};

const Availability = z.discriminatedUnion('state', [
  z.object({ state: z.literal('ready') }), z.object({ state: z.literal('waiting_download') }),
  z.object({ state: z.literal('downloading') }),
  z.object({ state: z.literal('unavailable'), reason: z.string().max(100) }),
]);
const availabilityReasons: Record<string, string> = {
  missing: '找不到原文，请确认文件仍在原位置。',
  access_failed: '无法访问原文，请检查文件夹权限。',
  download_failed: 'iCloud 下载失败，请在访达确认下载后重试。',
  unsupported_file: '原文不是可读取的普通文件。',
  unknown_cloud_state: '无法确认 iCloud 文件状态，请在访达检查后重试。',
  source_changed: '原文在读取期间被修改或替换，请等待同步完成后重试。',
  source_size: '原文为空或超过读取上限（图片 64 MiB，其他文件 256 MiB），未开始解析。',
};
const Placeholder = z.object({ source: z.string().max(4096).nullable() });
/** Discovery/preview must use metadata only, and must never request a download. */
export function watchPlaceholderResolver(binary: string, timeoutMs = 15_000): ResolveWatchPlaceholder {
  if (!path.isAbsolute(binary)) throw new Error('Native helper path must be absolute');
  return async (file, signal) => {
    signal?.throwIfAborted();
    const expected = placeholderSourcePath(file);
    if (!path.isAbsolute(file) || !expected || Buffer.byteLength(file) > 4096) return null;
    try {
      const result = Placeholder.parse(await runNativeJson(binary, ['--resolve-placeholder'],
        Buffer.from(JSON.stringify({ path: file, requestDownload: false })), signal, timeoutMs, 'availability'));
      signal?.throwIfAborted();
      if (result.source !== null && result.source !== expected) throw new Error('Unexpected source path');
      return result.source;
    } catch {
      signal?.throwIfAborted();
      throw new Error('无法核实云端占位文件，请检查文件夹权限或本地组件后重试。');
    }
  };
}
/** Metadata check before any source read. The OS deduplicates download requests. */
export function sourceAvailabilityChecker(binary: string, timeoutMs = 15_000): CheckSourceAvailability {
  if (!path.isAbsolute(binary)) throw new Error('Native helper path must be absolute');
  return async (file, signal) => {
    signal?.throwIfAborted();
    if (!path.isAbsolute(file) || file.includes('\0') || Buffer.byteLength(file) > 4096)
      return { state: 'unavailable', reason: '原文路径无效。' };
    try {
      const result = Availability.parse(await runNativeJson(binary, ['--source-availability'],
        Buffer.from(JSON.stringify({ path: file, requestDownload: true })), signal, timeoutMs, 'availability'));
      signal?.throwIfAborted();
      return result.state === 'unavailable' ? { state: 'unavailable',
        reason: availabilityReasons[result.reason] ?? '无法确认原文可用性，请检查文件后重试。' } : result;
    } catch {
      signal?.throwIfAborted();
      return { state: 'unavailable', reason: '文件状态检查失败或超时，请检查本地组件与访问权限后重试。' };
    }
  };
}

const SourceHeader = z.discriminatedUnion('state', [
  z.object({ state: z.literal('ready'), byteLength: z.number().int().positive().max(256 * 1024 * 1024) }),
  z.object({ state: z.literal('waiting_download') }), z.object({ state: z.literal('downloading') }),
  z.object({ state: z.literal('unavailable'), reason: z.string().max(100) }),
]);
/** Cancellable coordinated read in the existing OS helper, never on the Engine's event loop. */
export function sourceBytesReader(binary: string, timeoutMs = 60_000): ReadSourceBytes {
  if (!path.isAbsolute(binary)) throw new Error('Native helper path must be absolute');
  return async (file, signal) => {
    signal?.throwIfAborted();
    if (!path.isAbsolute(file) || file.includes('\0') || Buffer.byteLength(file) > 4096)
      return { state: 'unavailable', reason: '原文路径无效。' };
    const maxBytes = (isImageSource(file) ? 64 : 256) * 1024 * 1024;
    try {
      const output = await runNativeOutput(binary, ['--read-source'], Buffer.from(JSON.stringify({ path: file, maxBytes })),
        signal, timeoutMs, maxBytes + 4096, 'source');
      signal?.throwIfAborted();
      const end = output.indexOf(10);
      if (end < 0 || end > 4095) throw new Error('Invalid source header');
      const header = SourceHeader.parse(JSON.parse(output.subarray(0, end).toString('utf8')));
      const bytes = output.subarray(end + 1);
      if (header.state === 'ready') {
        if (header.byteLength !== bytes.length || bytes.length > maxBytes) throw new Error('Incomplete source payload');
        return { state: 'ready', bytes };
      }
      if (bytes.length) throw new Error('Unexpected source payload');
      return header.state === 'unavailable' ? { state: 'unavailable',
        reason: availabilityReasons[header.reason] ?? '无法完整读取原文，请检查文件后重试。' } : header;
    } catch {
      signal?.throwIfAborted();
      return { state: 'unavailable', reason: '原文读取失败、超时或返回不完整，未开始解析，请检查文件后重试。' };
    }
  };
}

/** OS adapter behind the existing Converter interface; bytes never enter a shell or LLM. */
export function imageTextConverter(binary: string, timeoutMs = 60_000): Converter {
  if (!path.isAbsolute(binary)) throw new Error('OCR helper path must be absolute');
  return { name: 'apple-vision-text', version: '1-revision3', priority: 0, extensions: ['.png', '.jpg', '.jpeg'],
    async validateInput({ bytes }, { signal }) { await runImageText(binary, bytes, signal, timeoutMs, true); },
    async convert({ bytes }, { signal, onProgress }) {
      signal?.throwIfAborted();
      if (!bytes.length || bytes.length > 64 * 1024 * 1024) throw new Error(failure.image_too_large);
      onProgress?.({ phase: '本地识别图片文字' });
      const result = await runImageText(binary, bytes, signal, timeoutMs);
      signal?.throwIfAborted();
      const content = result.lines.map(line => line.text).join('\n');
      if (!content.trim()) throw new EmptyConversionError('图片没有识别到文字；原图保留，不生成空 Wiki。');
      return { content, meta: { pages: 1, image: result, parser: 'Apple Vision', parserRevision: result.revision } };
    },
  };
}

async function runImageText(binary: string, bytes: Buffer, signal: AbortSignal | undefined, timeoutMs: number, validate = false) {
  signal?.throwIfAborted();
  if (!bytes.length || bytes.length > 64 * 1024 * 1024) throw new Error(failure.image_too_large);
  try { return Recognition.parse(await runNativeJson(binary, validate ? ['--validate'] : [], bytes, signal, timeoutMs, 'image')); }
  catch (e) { if (e instanceof z.ZodError) throw new Error('本地图片识别返回无效结果，未提交文本。'); throw e; }
}

async function runNativeJson(binary: string, args: string[], bytes: Buffer, signal: AbortSignal | undefined,
  timeoutMs: number, mode: 'image' | 'availability'): Promise<unknown> {
  const output = await runNativeOutput(binary, args, bytes, signal, timeoutMs, mode === 'image' ? 8 * 1024 * 1024 : 16 * 1024, mode);
  try { return JSON.parse(output.toString('utf8')); }
  catch { throw new Error('本地图片识别返回无效结果，未提交文本。'); }
}

async function runNativeOutput(binary: string, args: string[], bytes: Buffer, signal: AbortSignal | undefined,
  timeoutMs: number, maxOutput: number, mode: 'image' | 'availability' | 'source'): Promise<Buffer> {
  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = spawn(binary, args, { shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' } });
    const chunks: Buffer[] = []; let size = 0; let error: Error | undefined;
    let sourceHeaderSeen = mode !== 'source';
    const stop = (reason: Error) => { error ??= reason; child.kill('SIGKILL'); };
    const abort = () => stop(new Error(mode === 'source' ? '原文读取已取消。' : '图片识别已取消。'));
    const timer = setTimeout(() => stop(new Error(mode === 'source' ? '原文读取超时。' : '本地图片识别超时，请重试。')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.on('error', () => { error ??= new Error('本地图片识别组件不可用，请重新安装或构建应用。'); });
    child.stdin.on('error', () => { /* EPIPE is handled by exit/error, without logging input. */ });
    child.stdout.on('data', (chunk: Buffer) => {
      if (error) return;
      if (!sourceHeaderSeen) {
        const end = chunk.indexOf(10);
        if (end >= 0) { if (size + end > 4095) { stop(new Error('Invalid source header')); return; } sourceHeaderSeen = true; }
        else if (size + chunk.length > 4095) { stop(new Error('Invalid source header')); return; }
      }
      size += chunk.length;
      if (size > maxOutput) stop(new Error('图片识别结果过大，未提交文本。'));
      else chunks.push(chunk);
    });
    child.on('close', code => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) { reject(error); return; }
      try {
        const output = Buffer.concat(chunks);
        if (code !== 0) {
          if (mode === 'source') throw new Error('原文读取未正常结束。');
          const data = JSON.parse(output.toString('utf8'));
          if (data?.error === 'invalid_image' || data?.error === 'image_too_large') throw new EmptyConversionError(failure[data.error]);
          throw new Error(failure[data?.error] ?? '本地图片识别失败。');
        }
        resolve(output);
      } catch (e) { reject(e instanceof z.ZodError || e instanceof SyntaxError ? new Error('本地图片识别返回无效结果，未提交文本。') : e); }
    });
    child.stdin.end(bytes);
  });
}
