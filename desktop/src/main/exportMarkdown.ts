import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileRevision } from '@core/wiki/export.js';
import { isBridgeMessage } from '../shared/protocol.js';
import type { FileExportInput, MarkdownExportInput, MarkdownExportResult, OutputExportReference, OutputExportSource } from '../shared/export.js';
import type { shutdownEngine } from './engineShutdown.js';

const LIMIT = 8 * 1024 * 1024;
export function validateMarkdownExport(input: unknown): MarkdownExportInput {
  if (!input || typeof input !== 'object') throw new Error('导出内容无效，请重新预览。');
  const value = input as Record<string, unknown>;
  if (typeof value.content !== 'string' || value.content.includes('\0') || value.content.length > LIMIT
    || Buffer.byteLength(value.content) > LIMIT || typeof value.fileName !== 'string' || value.fileName.length > 1000)
    throw new Error('导出内容无效或超过 8 MB，请重新预览。');
  const name = value.fileName.replace(/\.md$/i, '').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-').replace(/^[. ]+|[. ]+$/g, '');
  let stem = Array.from(name).slice(0, 60).join('') || 'pith-export';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = `pith-${stem}`;
  return { fileName: `${stem}.md`, content: value.content };
}

/** Only called after a native save dialog; atomically publish a NEW copy. */
export async function writeMarkdownExport(input: MarkdownExportInput, destination: string,
  active: () => boolean = () => true): Promise<MarkdownExportResult> {
  const value = validateMarkdownExport(input);
  if (!path.isAbsolute(destination) || !destination.toLowerCase().endsWith('.md') || destination.includes('\0'))
    throw new Error('请选择以 .md 结尾的文件名。');
  return writeExportBytes(Buffer.from(value.content, 'utf8'), destination, active);
}

export function validateFileExport(input: unknown): FileExportInput {
  if (!input || typeof input !== 'object') throw new Error('导出内容无效，请重新预览。');
  const value = input as Record<string, unknown>;
  if (typeof value.fileName !== 'string' || !value.fileName.trim() || value.fileName.length > 1000 ||
      typeof value.base64 !== 'string' || value.base64.length > Math.ceil(LIMIT / 3) * 4 ||
      value.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.base64))
    throw new Error('导出内容无效或超过 8 MB，请重新预览。');
  const bytes = Buffer.from(value.base64, 'base64');
  if (bytes.length > LIMIT || bytes.toString('base64') !== value.base64) throw new Error('导出内容无效，请重新预览。');
  const extension = path.extname(value.fileName);
  const suffix = /^\.[a-zA-Z0-9]{1,16}$/.test(extension) ? extension : '';
  const stem = suffix ? value.fileName.slice(0, -suffix.length) : value.fileName;
  const safe = validateMarkdownExport({ fileName: stem, content: '' }).fileName.slice(0, -3);
  return { fileName: Array.from(safe).slice(0, 54).join('') + suffix, base64: value.base64 };
}

export async function writeFileExport(input: FileExportInput, destination: string,
  active: () => boolean = () => true): Promise<MarkdownExportResult> {
  const value = validateFileExport(input);
  if (!path.isAbsolute(destination) || destination.includes('\0') || path.basename(destination).startsWith('.') ||
      path.extname(destination).toLowerCase() !== path.extname(value.fileName).toLowerCase())
    throw new Error('请选择与原文件格式一致的文件名。');
  return writeExportBytes(Buffer.from(value.base64, 'base64'), destination, active);
}

/** The same no-overwrite transaction serves text and binary exports. */
async function writeExportBytes(bytes: Buffer, destination: string,
  active: () => boolean): Promise<MarkdownExportResult> {
  return publishExport(destination, active, async handle => { await handle.writeFile(bytes); return bytes.length; });
}

async function publishExport(destination: string, active: () => boolean,
  write: (handle: fs.promises.FileHandle) => Promise<number>): Promise<MarkdownExportResult> {
  if (!active()) return { status: 'cancelled' };
  const parent = await fs.promises.realpath(path.dirname(destination));
  const before = await fs.promises.stat(parent);
  if (!before.isDirectory()) throw new Error('保存目录不可用。');
  const target = path.join(parent, path.basename(destination));
  // Preserve existing documents, symlinks and hard links alike.
  try { await fs.promises.lstat(target); throw new Error('目标文件已存在，请选择其他名称。'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const temp = path.join(parent, `.pith-export-${randomUUID()}.tmp`);
  let opened = false;
  try {
    if (!active()) return { status: 'cancelled' };
    const handle = await fs.promises.open(temp, 'wx', 0o600); opened = true;
    let bytes: number;
    try { bytes = await write(handle); await handle.sync(); }
    finally { await handle.close(); }
    if (!active()) return { status: 'cancelled' };
    const current = await fs.promises.stat(parent);
    if (current.dev !== before.dev || current.ino !== before.ino || await fs.promises.realpath(parent) !== parent)
      throw new Error('保存目录已变化，请重新选择位置。');
    if (!active()) return { status: 'cancelled' };
    try { await fs.promises.link(temp, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('目标文件已存在，请选择其他名称。');
      throw error;
    }
    return { status: 'saved', path: target, bytes };
  } finally {
    // This is only our unpublished/staged temporary file, never an existing document.
    if (opened) await fs.promises.unlink(temp).catch(() => {});
  }
}

export function validateOutputReference(input: unknown): OutputExportReference {
  if (!input || typeof input !== 'object') throw new Error('请重新打开导出。');
  const value = input as Record<string, unknown>;
  if (typeof value.wikiPath !== 'string' || value.wikiPath.length > 4096 || !value.wikiPath ||
    value.wikiPath.includes('\\') || value.wikiPath.split('/').some(part => !part || part.startsWith('.') || part.includes('\0')) ||
    typeof value.revision !== 'string' || value.revision.length > 256 || !/^\d+:\d+:\d+:-?\d+:-?\d+$/.test(value.revision))
    throw new Error('请重新打开导出。');
  return { wikiPath: value.wikiPath, revision: value.revision };
}

/** Path resolution belongs to Engine; the renderer can only name a library-relative output. */
export function requestOutputExport(child: Parameters<typeof shutdownEngine>[0], input: OutputExportReference): Promise<OutputExportSource> {
  return new Promise((resolve, reject) => {
    const clientId = `main-export-${randomUUID()}`;
    const finish = (error?: Error, value?: OutputExportSource) => {
      clearTimeout(timer); child.removeListener('message', message); child.removeListener('exit', exit);
      if (error) reject(error); else resolve(value!);
    };
    const message = (msg: unknown) => {
      if (!isBridgeMessage(msg) || msg.t !== 'res' || msg.clientId !== clientId || msg.id !== -3) return;
      if (msg.ok) finish(undefined, msg.data as OutputExportSource);
      else finish(new Error('输出文件已变化或不可用，请重新打开导出。'));
    };
    const exit = () => finish(new Error('引擎不可用，请重新打开导出。'));
    const timer = setTimeout(exit, 15_000);
    child.on('message', message); child.on('exit', exit);
    try { child.postMessage({ t: 'req', id: -3, clientId, req: { kind: 'library.outputExportSource', ...input } }); }
    catch { exit(); }
  });
}

/** Fixed-size IO keeps large exports out of both the renderer and IPC payloads. */
async function copyVerifiedFile(file: string, expected: string, target: fs.promises.FileHandle, active: () => boolean): Promise<number> {
  const source = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || before.size > Number.MAX_SAFE_INTEGER || fileRevision(before) !== expected || await fs.promises.realpath(file) !== file)
      throw new Error('输出文件已变化，请重新打开导出。');
    const buffer = Buffer.alloc(64 * 1024); let copied = 0;
    while (copied < Number(before.size)) {
      if (!active()) throw new Error('导出已取消。');
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, Number(before.size) - copied), copied);
      if (!bytesRead) throw new Error('输出文件已变化，请重新打开导出。');
      let written = 0;
      while (written < bytesRead) {
        const result = await target.write(buffer, written, bytesRead - written, copied + written);
        if (!result.bytesWritten) throw new Error('无法完整保存导出副本。');
        written += result.bytesWritten;
      }
      copied += bytesRead;
    }
    if (!active()) throw new Error('导出已取消。');
    if (fileRevision(await source.stat({ bigint: true })) !== expected ||
      fileRevision(await fs.promises.lstat(file, { bigint: true })) !== expected || await fs.promises.realpath(file) !== file)
      throw new Error('输出文件已变化，请重新打开导出。');
    return copied;
  } finally { await source.close(); }
}

/** Private temporary snapshot lives only for the native save dialog; no persistent output registry. */
export async function prepareOutputExport(source: OutputExportSource, active: () => boolean = () => true) {
  const fileName = validateFileExport({ fileName: source.fileName, base64: '' }).fileName;
  if (!active()) throw new Error('导出已取消。');
  if (!path.isAbsolute(source.file) || source.file.includes('\0')) throw new Error('输出文件不可用。');
  const directory = await fs.promises.mkdtemp(path.join(await fs.promises.realpath(os.tmpdir()), 'pith-output-export-'));
  const file = path.join(directory, 'snapshot');
  const dispose = () => fs.promises.rm(directory, { recursive: true, force: true });
  try {
    await fs.promises.chmod(directory, 0o700);
    const handle = await fs.promises.open(file, 'wx', 0o600);
    try { await copyVerifiedFile(source.file, source.revision, handle, active); await handle.sync(); }
    finally { await handle.close(); }
    const revision = fileRevision(await fs.promises.stat(file, { bigint: true }));
    return { fileName, dispose, async save(destination: string): Promise<MarkdownExportResult> {
      if (!path.isAbsolute(destination) || destination.includes('\0') || path.basename(destination).startsWith('.') ||
          path.extname(destination).toLowerCase() !== path.extname(fileName).toLowerCase()) throw new Error('请选择与原文件格式一致的文件名。');
      return publishExport(destination, active, handle => copyVerifiedFile(file, revision, handle, active));
    } };
  } catch (error) { await dispose(); throw error; }
}
