import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { resolveSafePath, SafetyError } from './safety.js';
import type { ToolDef } from './index.js';
import { configuredOutputRoot, scheduledOutputPath } from '../schedule/output.js';

const params = z.object({
  path: z
    .string()
    .describe(
      'File name or sub-path INSIDE the wiki output dir (the configured output collection under wikiRoot). Give just the file (e.g. "report.html") or a sub-path (e.g. "books/三体.md") — do NOT prefix with "output/", you are already inside it. Writes are confined here.',
    ),
  content: z.string().describe('Full file content. Existing files are preserved; changed content gets a numbered filename.'),
});

export const writeFileTool: ToolDef<typeof params> = {
  name: 'write_file',
  description:
    "Write a UTF-8 text file into the wiki output directory (the configured output collection under wikiRoot). The `path` is relative to that dir (don't include an \"output/\" prefix) and confined to it. No approval prompt — the output dir is pith-wiki's output area, not the user's working directory. The result has `path` (absolute) and `url` (file://…); when telling the user where the file is, give them the absolute path or the file:// url — NEVER a relative path (the terminal turns it into a broken http:// link).",
  parameters: params,
  handler: async ({ path: inputPath, content }, ctx) => {
    let safe: string;
    try {
      // 写入硬收敛到 <wikiRoot>/output：agent 的产物落在 pith-wiki 自己的输出区，
      // 不污染用户运行 pith-wiki 的当前目录/项目。既然写不出这个受控目录，就不再
      // 逐次审批（审批本是防乱写用户文件；收敛后已无此风险，免审批更顺手）。
      const outputRoot = configuredOutputRoot(ctx.config.wikiRoot, ctx.config.digestCollection);
      const writeRoot = ctx.scheduledOutput ? path.join(outputRoot, ctx.scheduledOutput.subpath) : outputRoot;
      // 防呆：模型/skill 常给 "output/xxx"（以为相对 wiki 根），而写入已在 output 内，
      // 直接拼会得到 output/output/xxx。剥掉相对路径开头与 output 同名的冗余一层。
      let rel = inputPath;
      if (!path.isAbsolute(rel)) {
        const segs = rel.split(/[/\\]+/).filter(Boolean);
        if (segs.length > 1 && (segs[0] === 'output' || segs[0] === ctx.config.digestCollection)) rel = segs.slice(1).join('/');
      }
      if (ctx.scheduledOutput) rel = scheduledOutputPath(outputRoot, ctx.scheduledOutput, inputPath);
      safe = resolveSafePath(rel, 'write', {
        workspaceRoot: ctx.config.workspaceRoot,
        wikiRoot: ctx.config.wikiRoot,
        writeRoot,
        maxPayloadBytes: ctx.config.maxToolPayloadBytes,
        readOnly: ctx.config.readOnly,
      });
    } catch (err) {
      if (err instanceof SafetyError) return { ok: false, error: err.message };
      throw err;
    }

    fs.mkdirSync(path.dirname(safe), { recursive: true });
    const requested = safe;
    const extension = path.extname(requested);
    const stem = requested.slice(0, requested.length - extension.length);
    const tmp = `${safe}.${randomUUID()}.tmp`;
    const bytes = Buffer.from(content, 'utf8');
    let staged = false;
    let ownsStaging = false;
    const publish = (action: () => void) => ctx.publishOutput
      ? ctx.publishOutput(safe, bytes, action, tmp) : action();
    try {
      let version = 2;
      for (;;) {
        ctx.signal?.throwIfAborted();
        try {
          publish(() => {
            // No content exists, even in staging, before the host's write-ahead
            // record is durable. Reuse this private staging file after a clash.
            if (!staged) {
              const fd = fs.openSync(tmp, 'wx', 0o600);
              ownsStaging = true;
              try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
              staged = true;
            }
            if (!fs.lstatSync(tmp).isFile()) throw new Error('Invalid output staging file');
            fs.linkSync(tmp, safe);
            if (process.platform !== 'win32') {
              const boundary = fs.realpathSync(ctx.config.wikiRoot);
              for (let directory = path.dirname(safe); ; directory = path.dirname(directory)) {
                const fd = fs.openSync(directory, fs.constants.O_RDONLY);
                try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
                if (directory === boundary || directory === path.dirname(directory)) break;
              }
            }
          });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          // Do not follow a conflicting symlink when checking for a repeat write.
          if (fs.lstatSync(safe).isFile() && fs.readFileSync(safe, 'utf8') === content) {
            publish(() => {
              if (!fs.lstatSync(safe).isFile() || !fs.readFileSync(safe).equals(bytes))
                throw new Error('Output changed before reuse');
            });
            break;
          }
          safe = `${stem}-${version++}${extension}`;
        }
      }
    } finally {
      if (ownsStaging) try { fs.unlinkSync(tmp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    // 返回实际落点：绝对路径 + file:// URL（可直接在浏览器打开）。模型据此给用户
    // 可打开的链接，而不是会被终端误渲染成 http:// 的相对路径。
    return {
      ok: true,
      path: safe,
      url: pathToFileURL(safe).href,
      bytesWritten: Buffer.byteLength(content, 'utf8'),
    };
  },
};
