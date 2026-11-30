import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { OutputPublisher, OutputFingerprint } from '../tools/index.js';
import { parseFrontmatter, stringifyFrontmatter } from '../frontmatter.js';
import { z } from 'zod';
import { LibraryService } from '../wiki/library.js';
import { EntrySchema, ID_RE, SourceSchema, SubpathSchema } from '../wiki/types.js';
import { deriveIdFromFilename } from '../wiki/idDerive.js';
import { resolveSafePath, SafetyError } from '../tools/safety.js';

export const ScheduledOutputContextSchema = z.object({
  taskId: z.string().regex(ID_RE),
  subpath: SubpathSchema.refine((s) => !!s && s.split('/')[0] !== 'transcripts'),
  firedAt: z.string().datetime({ offset: true }).optional(),
});
export type ScheduledOutputContext = z.infer<typeof ScheduledOutputContextSchema>;

/** The configured output collection is a top-level folder, not an arbitrary write root. */
export function configuredOutputRoot(wikiRoot: string, collection = 'output'): string {
  if (!collection || collection.startsWith('.') || /[/\\:\0]/.test(collection))
    throw new SafetyError('Output collection must be a single visible folder name.');
  return path.resolve(wikiRoot, collection);
}

/** write_file 与文件卡片共用同一个路径解释，兼容旧提示词中的 output/ 前缀。 */
export function scheduledOutputPath(
  outputRoot: string,
  context: ScheduledOutputContext,
  input: string,
): string {
  ScheduledOutputContextSchema.parse(context);
  const root = path.resolve(outputRoot);
  const taskRoot = path.join(root, context.subpath);
  let rel = input;
  if (path.isAbsolute(rel)) {
    const underTask = path.relative(taskRoot, rel);
    rel = isRelativeInside(underTask) ? underTask : path.relative(root, rel);
  } else {
    const segments = rel.split(/[/\\]/);
    if (segments[0] === 'output' || segments[0] === path.basename(root)) rel = segments.slice(1).join('/');
    if (rel.startsWith(context.subpath + '/')) rel = rel.slice(context.subpath.length + 1);
  }
  return path.resolve(taskRoot, rel);
}

function isRelativeInside(rel: string): boolean {
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** 只扫描产物文件，跳过 transcripts、隐藏目录、符号链接和临时文件。 */
function filesUnder(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((e) => {
    if (e.name.startsWith('.') || e.name === 'transcripts' || e.name.endsWith('.tmp')) return [];
    const file = path.join(root, e.name);
    return e.isDirectory() ? filesUnder(file) : e.isFile() ? [file] : [];
  });
}

export interface ArchivedOutput {
  paths: string[];
  moved: Map<string, string>;
}

/**
 * 一轮定时任务的产物归档。pith 工具和委托 CLI 共用：按任务目录接收，补齐 Markdown
 * 元数据，保留正文直接入 Wiki；只归档本轮新建且被回复/写工具引用的文件。
 * 历史输出原位登记，完成回调不得移动、重写或重新整理它们。
 * 不通过 LLM 再水合，避免对已有日报二次压缩或引入额外模型调用。
 */
export class ScheduledOutputArchive {
  readonly outputRoot: string;
  readonly taskRoot: string;
  private readonly before = new Set<string>();
  private readonly idPaths = new Map<string, string>();
  private finished: ArchivedOutput | undefined;

  constructor(
    private readonly library: LibraryService,
    readonly context: ScheduledOutputContext,
    private readonly collection = 'output',
    private readonly sourceSessionId?: string,
    private readonly publishOutput?: OutputPublisher,
  ) {
    ScheduledOutputContextSchema.parse(context);
    const root = configuredOutputRoot(library.getWikiRoot(), collection);
    this.outputRoot = resolveSafePath(root, 'write', {
      workspaceRoot: library.getWikiRoot(),
      wikiRoot: library.getWikiRoot(),
      writeRoot: root,
      readOnly: false,
      maxPayloadBytes: 0,
    });
    this.taskRoot = this.safe(path.join(this.outputRoot, context.subpath));
    for (const file of filesUnder(this.outputRoot)) this.before.add(file);
    for (const e of library.list()) {
      this.idPaths.set(e.id, path.resolve(library.getWikiRoot(),
        e.wikiPath ?? path.join(e.collection, e.subpath ?? '', e.id + '.md')));
    }
  }

  finish(
    reply: string,
    writtenPaths: string[] = [],
    fallbackName = (this.context.firedAt ?? new Date().toISOString()).slice(0, 10),
  ): ArchivedOutput {
    if (this.finished) return this.finished;
    const candidates = filesUnder(this.outputRoot).filter((file) => {
      // Existing files are never normalized, moved or rewritten by task completion.
      if (this.before.has(file)) return false;
      const own = isRelativeInside(path.relative(this.taskRoot, file));
      return (
        own ||
        writtenPaths.includes(file) ||
        reply.includes(file) ||
        reply.includes(encodeURI(file))
      );
    });
    // 没有 Markdown 产物时，保存最终答复，让仅返回文字的任务同样能被后续检索。
    if (!candidates.some((f) => path.extname(f).toLowerCase() === '.md') && reply.trim()) {
      fs.mkdirSync(this.taskRoot, { recursive: true });
      const id = deriveIdFromFilename(fallbackName) || 'result';
      const file = unusedPath(path.join(this.taskRoot, id + '.md'));
      this.writeOutput(file, Buffer.from(reply));
      candidates.push(file);
    }
    this.finished = this.archiveNewFiles(candidates);
    return this.finished;
  }

  /** Historical outputs are registered at their original paths; even malformed files remain untouched. */
  archiveFiles(files: string[]): ArchivedOutput {
    const paths = [...new Set(files)].map(file => this.safe(file)).filter(file => fs.statSync(file).isFile());
    this.library.rebuildIndex();
    this.library.flushIndex();
    return { paths, moved: new Map() };
  }

  /** Normalize only files created during this run, never historical output. */
  private archiveNewFiles(files: string[]): ArchivedOutput {
    const result: ArchivedOutput = { paths: [], moved: new Map() };
    for (const input of [...new Set(files)]) {
      const file = this.safe(input);
      this.library.assertReadablePath(file);
      if (!fs.statSync(file).isFile()) continue;
      const ownRelative = path.relative(this.taskRoot, file);
      const relative = isRelativeInside(ownRelative) ? ownRelative : path.basename(file);
      let target = this.safe(path.join(this.taskRoot, relative));
      if (file !== target) target = unusedPath(target);
      if (path.extname(file).toLowerCase() === '.md') {
        const st = fs.statSync(file);
        const original = fs.readFileSync(file);
        const parsed = parseFrontmatter(original.toString('utf8'));
        let id = path.basename(target, path.extname(target));
        if (!ID_RE.test(id)) id = deriveIdFromFilename(id) || 'result';
        if (
          this.idPaths.has(id) &&
          this.idPaths.get(id) !== file &&
          this.idPaths.get(id) !== target
        ) {
          const suffix = createHash('sha256').update(this.context.taskId).digest('hex').slice(0, 8);
          id = `${id}-${suffix}`;
        }
        target = this.safe(path.join(path.dirname(target), id + '.md'));
        if (target !== file) target = unusedPath(target);
        id = path.basename(target, '.md');
        const subpath = path
          .relative(this.outputRoot, path.dirname(target))
          .split(path.sep)
          .join('/');
        const old = this.idPaths.get(id) === file ? this.library.get(id) : null;
        const data = parsed.data;
        const source = SourceSchema.safeParse(data.source);
        const heading = parsed.content.match(/^#\s+(.+)$/m)?.[1];
        const strings = (v: unknown): string[] =>
          Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
        const date = id.match(/\d{4}-\d{2}-\d{2}/)?.[0];
        const entry = EntrySchema.parse({
          ...data,
          id,
          collection: this.collection,
          subpath,
          scheduledTaskId: this.context.taskId,
          ...(this.sourceSessionId ? { sourceSessionId: this.sourceSessionId } : {}),
          title: typeof data.title === 'string' && data.title ? data.title : heading || id,
          summary:
            typeof data.summary === 'string'
              ? data.summary
              : parsed.content
                  .replace(/[#*`\n]+/g, ' ')
                  .trim()
                  .slice(0, 240),
          tags: [...new Set([...strings(data.tags), 'scheduled'])],
          links: strings(data.links),
          content: parsed.content.trim(),
          source:
            source.success && source.data.type !== 'unknown'
              ? source.data
              : { type: 'file', value: target },
          updated: st.mtime.toISOString(),
          ingestedAt: old?.ingestedAt ?? st.birthtime.toISOString(),
          date: typeof data.date === 'string' ? data.date : date,
        });
        if (entry.source.type === 'file' && entry.source.value === file)
          entry.source.value = target;
        const { content, ...meta } = entry;
        this.writeOutput(target, Buffer.from(stringifyFrontmatter(
            content,
            Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)),
          )), file === target ? original : undefined, file);
        if (file !== target) {
          this.safe(file);
          if (!fs.readFileSync(file).equals(original)) throw new Error('Output changed during archival; both files were kept.');
          fs.unlinkSync(file);
        }
        this.idPaths.set(id, target);
      } else if (file !== target) {
        this.moveAttachment(file, target);
      }
      result.paths.push(target);
      if (target !== file) result.moved.set(file, target);
    }
    // 同轮多份产物互相引用时，来源路径和正文链接也跟随归档，避免遗留失效路径。
    for (const file of result.paths.filter((f) => f.endsWith('.md'))) {
      const original = fs.readFileSync(file, 'utf8');
      let text = original;
      for (const [from, to] of result.moved)
        text = text.split(from).join(to).split(encodeURI(from)).join(encodeURI(to));
      const parsed = parseFrontmatter(text);
      const source = parsed.data.source as
        | { type?: string; value?: string; cachePath?: string }
        | undefined;
      if (source?.type === 'file') {
        for (const key of ['value', 'cachePath'] as const) {
          const value = source[key];
          const mapped = value && result.moved.get(path.resolve(this.library.getWikiRoot(), value));
          if (mapped) source[key] = mapped;
        }
      }
      if (
        text !== original ||
        JSON.stringify(parsed.data.source) !== JSON.stringify(parseFrontmatter(original).data.source)
      ) {
        this.writeOutput(file, Buffer.from(stringifyFrontmatter(parsed.content, parsed.data)), Buffer.from(original));
      }
    }
    this.library.rebuildIndex();
    this.library.flushIndex();
    return result;
  }

  /** Only this run's new Markdown may be replaced, and only at the bytes read.
   * Staging is recorded before content exists; a late name collision never
   * overwrites a different file. Historical registration never calls this. */
  private writeOutput(target: string, bytes: Buffer, previous?: Buffer, sourcePath?: string): void {
    const content = sourcePath ? { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, sourcePath } : bytes;
    this.publish(target, content, fd => fs.writeFileSync(fd, bytes), previous);
  }

  private publish(target: string, content: Buffer | OutputFingerprint, stage: (fd: number) => void, previous?: Buffer): void {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${randomUUID()}.tmp`;
    let stagingStarted = false;
    const action = () => {
      this.safe(target);
      const fd = fs.openSync(tmp, 'wx', 0o600);
      stagingStarted = true;
      try { stage(fd); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (previous !== undefined) {
        if (!fs.readFileSync(this.safe(target)).equals(previous)) throw new Error('Output changed during archival; original file was kept.');
        fs.renameSync(tmp, target);
      } else fs.linkSync(tmp, target);
      if (process.platform !== 'win32') {
        const boundary = fs.realpathSync(this.library.getWikiRoot());
        for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
          const fd = fs.openSync(dir, fs.constants.O_RDONLY);
          try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          if (dir === boundary || dir === path.dirname(dir)) break;
        }
      }
    };
    try {
      if (this.publishOutput) this.publishOutput(target, content, action, tmp);
      else action();
    } finally {
      if (stagingStarted) try { fs.unlinkSync(tmp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }

  /** Large attachments are hashed/copied in fixed chunks, never read in full.
   * Keep the old name until publication and its durable receipt both succeed. */
  private moveAttachment(file: string, target: string): void {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const original = fs.fstatSync(fd, { bigint: true });
      if (!original.isFile()) throw new Error('Invalid output attachment');
      const stamp = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      const check = () => {
        if (stamp(fs.fstatSync(fd, { bigint: true })) !== stamp(original) ||
            stamp(fs.lstatSync(file, { bigint: true })) !== stamp(original)) throw new Error('Output changed during archival; original file was kept.');
      };
      const transfer = (destination?: number): OutputFingerprint => {
        const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
        let position = 0;
        while (position < Number(original.size)) {
          const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(original.size) - position), position);
          if (!count) throw new Error('Incomplete output attachment');
          const chunk = buffer.subarray(0, count); hash.update(chunk);
          if (destination !== undefined) fs.writeFileSync(destination, chunk);
          position += count;
        }
        check(); return { sha256: hash.digest('hex'), bytes: position };
      };
      const fingerprint = { ...transfer(), sourcePath: file };
      this.publish(target, fingerprint, destination => {
        const copied = transfer(destination);
        if (copied.sha256 !== fingerprint.sha256) throw new Error('Output changed during archival; original file was kept.');
      });
      check(); fs.unlinkSync(file);
    } finally { fs.closeSync(fd); }
  }

  private safe(file: string): string {
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink())
      throw new Error('Output registration does not follow symbolic links.');
    const resolved = resolveSafePath(file, 'write', {
      workspaceRoot: this.library.getWikiRoot(),
      wikiRoot: this.library.getWikiRoot(),
      writeRoot: this.outputRoot,
      readOnly: false,
      maxPayloadBytes: 0,
    });
    const parts = path.relative(this.outputRoot, resolved).split(path.sep);
    if (parts.some(part => part.startsWith('.') || part === 'transcripts'))
      throw new Error('Transcripts and hidden files are not output artifacts.');
    return resolved;
  }
}

function unusedPath(file: string): string {
  const ext = path.extname(file);
  let candidate = file;
  for (let n = 2; occupiedPath(candidate); n++)
    candidate = (ext ? file.slice(0, -ext.length) : file) + `-${n}` + ext;
  return candidate;
}

function occupiedPath(file: string): boolean {
  try { fs.lstatSync(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
