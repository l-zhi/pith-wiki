import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isValidSubpath } from '../types.js';

/**
 * 转换器 sidecar：把非 markdown 源（PDF / DOCX / HTML / TXT …）转换后的 .md
 * 落地到 entry 所在目录下的 `.cache/` 子目录，供 wiki_read_source 直接读取。
 *
 * 布局规则（贴着 entry 走）：
 *   - entry 在 `<wikiRoot>/<collection>/<id>.md`        → sidecar `<wikiRoot>/<collection>/.cache/<basename>.md`
 *   - entry 在 `<wikiRoot>/<collection>/<sub>/<id>.md`  → sidecar `<wikiRoot>/<collection>/<sub>/.cache/<basename>.md`
 *
 * 设计意图：sidecar 永远就在 entry 旁边，浏览文件夹时一眼看出来源；
 * `.cache/` 内部不再嵌套子目录，扁平存放当前层级 entry 的所有原文转写。
 *
 * 与 `cache.ts`（sha-keyed JSON cache，纯性能层）的关系：
 *   - sha cache：避免重跑 pdf-parse 之类昂贵转换（按字节内容键控，单库一份）
 *   - sidecar：给 LLM / 人类一份可读 markdown，并作为 entry.source.cachePath 的目标
 *
 * 命名规则：
 *   - 文件名 = 源文件 basename 去掉扩展名后加 `.md`（无扩展名直接补 .md）
 *   - 中文 / 空格 / 标点都允许，与 LibraryService 同等宽松
 *
 * 独立 batch 可跳过 passthrough；持久队列仍保存文本副本，供 Wiki 失败时阅读。
 */

const CACHE_DIR_NAME = '.cache';

export interface SidecarPathInput {
  wikiRoot: string;
  collection: string;
  /** Entry 在 collection 内的相对子路径（POSIX 形式）。空 / 缺省 = collection 根。 */
  subpath?: string;
  /** 原始源文件绝对路径（PDF / DOCX / …），仅用其 basename + 扩展名。 */
  absFile: string;
}

/**
 * 纯函数：给定参数返回 sidecar 应落地的绝对路径。不创建目录、不写文件。
 */
export function cacheSidecarPath(input: SidecarPathInput): string {
  const ext = path.extname(input.absFile);
  const stem = ext ? path.basename(input.absFile, ext) : path.basename(input.absFile);
  const fileName = `${stem}.md`;
  const segs = input.subpath ? input.subpath.split('/').filter(Boolean) : [];
  const dir = path.join(input.wikiRoot, input.collection, ...segs, CACHE_DIR_NAME);
  return path.join(dir, fileName);
}

export interface WriteSidecarInput extends SidecarPathInput {
  /** 转换器产出的 markdown / 文本内容。 */
  content: string;
}

/**
 * 原子发布：写完临时文件再 link，不替换任何旧副本。
 * 同一 sidecar 路径多并发写：tmp 名带 pid + 时间戳 + 随机数避碰，与 FileSystemConverterCache 同思路。
 * 返回写入的绝对路径。
 */
export function writeCacheSidecar(input: WriteSidecarInput): string {
  return writePreservedFile(input, cacheSidecarPath(input), Buffer.from(input.content, 'utf8'));
}

/** Keep received image bytes separately from recognized text, including failed OCR. */
export function writeImageSidecar(input: SidecarPathInput & { bytes: Buffer }): string {
  const extension = path.extname(input.absFile).toLowerCase();
  if (!['.png', '.jpg', '.jpeg'].includes(extension)) throw new Error('Unsupported retained image type');
  const hash = createHash('sha256').update(input.bytes).digest('hex');
  const dir = path.dirname(cacheSidecarPath(input));
  return writePreservedFile(input, path.join(dir, `image-${hash}${extension}`), input.bytes);
}

function writePreservedFile(input: SidecarPathInput, initialTarget: string, content: Buffer): string {
  if (!input.collection || input.collection.includes('/') || !isValidSubpath(input.collection) ||
      !isValidSubpath(input.subpath ?? '')) throw new Error('Invalid sidecar location');
  let target = initialTarget;
  // Only the configured root may be an alias. Child links must not redirect
  // preserved text outside the library or into another collection.
  fs.mkdirSync(input.wikiRoot, { recursive: true });
  let parent = input.wikiRoot;
  for (const segment of [input.collection, ...(input.subpath?.split('/') ?? []), CACHE_DIR_NAME]) {
    parent = path.join(parent, segment);
    try { fs.mkdirSync(parent); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Sidecar directory is not a real directory');
  }
  const matches = (file: string): boolean | undefined => {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Sidecar is not a regular file');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile()) throw new Error('Sidecar is not a regular file');
      return opened.size === content.length && fs.readFileSync(fd).equals(content);
    } finally { fs.closeSync(fd); }
  };
  // A sidecar can be the only remaining readable original. Keep legacy bytes
  // and store changed conversions separately instead of replacing them.
  const existing = matches(target);
  if (existing !== undefined) {
    if (existing) return target;
    const hash = createHash('sha256').update(input.absFile).update('\0').update(content).digest('hex');
    const extension = path.extname(target);
    target = target.slice(0, -extension.length) + `-${hash}${extension}`;
  }
  const unique = `${process.pid}.${Date.now().toString(36)}.${Math.floor(
    Math.random() * 1e9,
  ).toString(36)}`;
  const tmp = `${target}.${unique}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content); fs.fsyncSync(fd);
    // Link a completed temporary file atomically; unlike rename, never replace
    // a concurrently created version. Both paths are on the same filesystem.
    fs.linkSync(tmp, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' ||
        !matches(target)) throw error;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(tmp);
  }
  return target;
}
