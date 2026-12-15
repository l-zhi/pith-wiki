import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { LibraryService } from '@core/wiki/library.js';
import type { ConverterRegistry } from '@core/wiki/converters/registry.js';
import type { QueueStore } from '@core/wiki/queue/store.js';
import { deriveJobId, pushEvent } from '@core/wiki/queue/state.js';
import { ensureSourceDirectory, syncDirectory } from '@core/wiki/sourceImport.js';
import { realPathClimbing } from '@core/tools/safety.js';
import { importBatchBytes, importFileLimit, importLimit, type ImportResult } from '../shared/fileImport.js';

const selection = z.object({
  path: z.string().max(4096), name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(), lastModified: z.number().int(),
}).strict();
type Selection = z.infer<typeof selection>;
interface Context {
  library: LibraryService;
  store: QueueStore;
  registry: ConverterRegistry;
  output: string;
  outputDir: string;
  signal: AbortSignal;
  writable: () => boolean;
}

function check(ctx: Context) {
  ctx.signal.throwIfAborted();
  if (!ctx.writable()) throw new Error('当前资料库只读或后台处理未启动，请检查仪表盘。');
}

function within(root: string, file: string) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

class Rejected extends Error {}

// Bound the read even if the source grows during the copy. Never follow a leaf link or
// let a device, FIFO, or a replaced selection become an import.
async function digest(file: string, ctx: Context, selected?: Selection, output?: fs.promises.FileHandle) {
  const before = await fs.promises.lstat(file);
  if (!before.isFile() || !before.size || before.size > importFileLimit(file))
    throw new Rejected('请选择非空的普通文件，图片上限 64 MB，其他文件上限 256 MB。');
  if (selected && (before.size !== selected.size || Math.abs(before.mtimeMs - selected.lastModified) >= 2))
    throw new Rejected('文件已经变化，请重新选择。');
  const input = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const unchanged = async () => {
      const stat = await input.stat();
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size ||
          stat.ctimeMs !== before.ctimeMs || stat.mtimeMs !== before.mtimeMs || fs.realpathSync(file) !== file)
        throw new Rejected('文件已经变化，请重新选择。');
    };
    await unchanged();
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(before.size, 1024 * 1024));
    for (let left = before.size; left > 0;) {
      check(ctx);
      const { bytesRead } = await input.read(buffer, 0, Math.min(left, buffer.length), null);
      if (!bytesRead) throw new Rejected('文件读取不完整。');
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      if (output) await output.writeFile(chunk);
      left -= bytesRead;
    }
    await unchanged();
    return hash.digest('hex');
  } finally { await input.close(); }
}

async function admit(ctx: Context, collection: string, item: Selection, known: Set<string>): Promise<ImportResult> {
  const { library, store } = ctx;
  if (!path.isAbsolute(item.path) || item.path.includes('\0') || item.name !== path.basename(item.path) ||
      /[\\/:\x00-\x1f]/.test(item.name) || item.name.startsWith('.') || fs.lstatSync(item.path).isSymbolicLink())
    throw new Rejected('请选择本机文件，不能导入隐藏文件或符号链接。');
  try { ctx.registry.resolve(item.name); } catch { throw new Rejected('当前系统不支持此格式。'); }
  if (!item.size || item.size > importFileLimit(item.name)) throw new Rejected('文件为空或超过大小限制。');
  const source = fs.realpathSync(item.path);
  const root = fs.realpathSync(library.getWikiRoot());
  if (within(root, source) || within(realPathClimbing(ctx.outputDir), source))
    throw new Rejected('不能再次导入资料库或输出目录中的文件。');
  library.assertReadablePath(source);
  if (known.has(source)) throw new Rejected('已有对应的 Wiki。');
  const binding = createHash('sha256').update(source).digest('hex');
  const dir = ensureSourceDirectory(root, 'local', binding);
  const file = path.join(dir, path.basename(source));
  const jobId = deriveJobId(file, collection);
  const temp = path.join(dir, '.' + randomUUID() + '.tmp');
  const retained = fs.lstatSync(file, { throwIfNoEntry: false });
  if (retained && !retained.isFile()) throw new Rejected('本地副本路径不可用。');
  library.assertReadablePath(file);
  const output = retained ? undefined : await fs.promises.open(temp, 'wx', 0o600);
  try {
    const copy = retained ?? await output!.stat();
    if (fs.realpathSync(output ? temp : file) !== (output ? temp : file)) throw new Rejected('副本目录已改变。');
    const hash = await digest(source, ctx, item, output);
    await output?.sync();
    const changed = retained && hash !== await digest(file, ctx);
    check(ctx);
    library.assertReadablePath(source);
    library.assertReadablePath(file);
    let result: ImportResult = { status: 'queued', jobId };
    store.mutate(state => {
      check(ctx);
      ensureSourceDirectory(root, 'local', binding);
      const current = fs.lstatSync(output ? temp : file);
      if (!current.isFile() || current.ino !== copy.ino || current.dev !== copy.dev ||
          (retained && current.ctimeMs !== retained.ctimeMs) || (output && current.size !== item.size))
        throw new Rejected('本地副本已变化，请重新选择。');
      const jobs = Object.values(state.jobs);
      if (jobs.some(job => job.file === source || job.file === item.path)) throw new Rejected('原文件已有任务，请在仪表盘查看。');
      const prior = jobs.find(job => job.file === file);
      const ts = new Date().toISOString();
      if (prior) {
        if (!retained) throw new Rejected('已有任务的副本缺失或正在导入，请在仪表盘核对。');
        if (changed) {
          prior.sourceChangedAt = ts;
          pushEvent(state, { ts, jobId: prior.id, kind: 'progress', msg: 'local: source changed; existing copy retained' });
          result = { status: 'skipped', reason: '原文件已变化，保留了已有副本和 Wiki。' };
        } else if (prior.collection !== collection) {
          result = { status: 'skipped', reason: '该文件已在其他集合中。' };
        } else result = { status: 'reused', jobId: prior.id };
        return;
      }
      if (changed || known.has(file) || state.jobs[jobId]) throw new Rejected('已有资料需要核对，未覆盖。');
      if (output) {
        fs.linkSync(temp, file); // Never replace an existing copy, even on concurrent admission.
        syncDirectory(dir);
      }
      state.jobs[jobId] = { id: jobId, file, sourceTitle: item.name, collection, processing: 'wiki',
        status: 'pending', force: false, attempts: 0, enqueuedAt: ts };
      pushEvent(state, { ts, jobId, kind: 'enqueued', msg: 'local: source imported' });
    });
    return result;
  } finally {
    if (output) {
      await output.close();
      try {
        if (fs.realpathSync(temp) === temp) fs.unlinkSync(temp);
      } catch { /* Never follow a replaced temporary path. */ }
    }
  }
}

export async function importFiles(ctx: Context, collection: string, files: unknown): Promise<ImportResult[]> {
  check(ctx);
  const parsed = z.array(selection).min(1).max(importLimit).safeParse(files);
  if (!parsed.success || parsed.data.reduce((n, file) => n + file.size, 0) > importBatchBytes)
    throw new Error('请选择有效文件，每次最多 50 份、合计 512 MB。');
  if (typeof collection !== 'string' || !collection.trim() || collection !== collection.trim() ||
      /[/:\x00-\x1f]/.test(collection) || Buffer.byteLength(collection) > 255 ||
      collection.toLowerCase() === ctx.output.toLowerCase() || !ctx.library.acceptsWikiPath(collection + '/source.md'))
    throw new Error('请选择有效的资料集合，不能导入到输出区。');
  const target = fs.lstatSync(path.join(ctx.library.getWikiRoot(), collection), { throwIfNoEntry: false });
  if (target && !target.isDirectory()) throw new Error('目标集合目录不可用。');
  ctx.library.refreshIfStale();
  const known = new Set(ctx.library.list().flatMap(entry =>
    entry.source.type === 'file' && entry.source.value ? [realPathClimbing(entry.source.value)] : []));
  const results: ImportResult[] = [];
  for (const item of parsed.data) {
    check(ctx);
    try { results.push(await admit(ctx, collection, item, known)); }
    catch (error) {
      check(ctx);
      results.push({ status: 'skipped', reason: error instanceof Rejected ? error.message : '无法保存文件，请检查权限、磁盘空间和仪表盘。' });
    }
  }
  return results;
}
