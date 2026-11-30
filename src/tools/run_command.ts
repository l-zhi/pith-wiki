import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ToolDef } from './index.js';
import { truncatePayload } from './safety.js';
import { resolveExecutable } from '../runtime/commandEnvironment.js';
import { assertUnmanagedLarkCommand } from '../skills/larkAccess.js';

/**
 * run_command:执行已安装 skill 声明过的外部 CLI(weread / lark-cli 之类)。
 *
 * 三层闸门(详见 docs/adr/0004-cli-skill-exec.md):
 *   1. 白名单 —— command 必须 ∈ skillRegistry.allowedCommands()(所有已装 skill
 *      的 frontmatter `commands` 并集)。白名单为空时本工具根本不挂载。
 *   2. 审批 —— 每个新 binary 首次执行经 ctx.requestCommandApproval 询问(y/a/n,
 *      与 write_file 同款语义;`a` 按 binary 粒度入 approvedCommands)。
 *      没有审批通道的路径(CLI 子命令 / queue worker)直接拒绝 —— 执行命令比
 *      写文件危险一级,不沿用 write_file 的"子命令旁路"先例。
 *   3. 兜底 —— spawn(shell:false) 杜绝注入;stdin=ignore(交互式命令立即失败而
 *      不是挂死);超时 SIGTERM→SIGKILL;输出 truncatePayload 截断。
 */

const SIGKILL_GRACE_MS = 5_000;

const params = z.object({
  command: z
    .string()
    .describe('Binary name to run (must be declared in an installed skill\'s `commands`).'),
  args: z.array(z.string()).default([]).describe('Arguments, passed as-is (no shell parsing).'),
  timeout_ms: z
    .number()
    .optional()
    .describe('Override the default command timeout (milliseconds).'),
});

export interface RunCommandResult {
  ok: boolean;
  exitCode?: number | null;
  /** stdout + stderr 合并(stderr 段带前缀标注),truncate 过。 */
  output?: string;
  error?: string;
  timedOut?: boolean;
}

export const runCommandTool: ToolDef<typeof params> = {
  name: 'run_command',
  description:
    'Run an external CLI command that an installed skill has declared (e.g. weread, lark-cli). ' +
    'Only declared binaries are allowed; each binary needs user approval once per session. ' +
    'Args are passed directly to the process — there is NO shell, so pipes/redirection/globbing do not work. ' +
    'The command runs non-interactively (stdin closed) with a timeout; stdout+stderr and the exit code are returned.',
  parameters: params,
  handler: async ({ command, args, timeout_ms }, ctx): Promise<RunCommandResult> => {
    if (ctx.signal?.aborted) return { ok: false, error: 'Command cancelled' };
    if (ctx.config.readOnly) return { ok: false, error: 'Command execution is disabled in read-only mode.' };
    // 闸门 1:白名单(运行时取并集 —— 注册表是会话内不变的,语义等同启动时快照)
    const allowed = ctx.skillRegistry.allowedCommands();
    if (!allowed.has(command)) {
      const list = [...allowed].sort().join(', ') || '(none)';
      return {
        ok: false,
        error: `Command "${command}" is not declared by any installed skill. Allowed: ${list}`,
      };
    }
    const env = { ...process.env };
    const executable = resolveExecutable(command, env, ctx.config.workspaceRoot);
    const official = resolveExecutable('lark-cli', env, ctx.config.workspaceRoot);
    const isLark = path.basename(command).replace(/\.exe$/i, '') === 'lark-cli' ||
      !!(executable && official && fs.realpathSync(executable) === fs.realpathSync(official));
    const checkLark = () => { if (isLark) assertUnmanagedLarkCommand(); };
    try { checkLark(); } catch { return { ok: false, error: 'Lark managed_connection: use lark_read or configure the connection in Skills & Integrations.' }; }

    // 闸门 2:审批。无审批通道 = 非交互路径,拒绝执行。
    if (!ctx.approvedCommands.has(command)) {
      if (!ctx.requestCommandApproval) {
        return {
          ok: false,
          error:
            'Command execution requires an approval channel in the desktop app.',
        };
      }
      const argvPreview = [command, ...args].join(' ');
      let cancelApproval!: () => void;
      const cancelled = new Promise<'no'>(resolve => { cancelApproval = () => resolve('no'); });
      ctx.signal?.addEventListener('abort', cancelApproval, { once: true });
      let answer;
      try {
        answer = await Promise.race([ctx.requestCommandApproval(command, argvPreview, ctx.signal), cancelled]);
      } finally { ctx.signal?.removeEventListener('abort', cancelApproval); }
      if (ctx.signal?.aborted) return { ok: false, error: 'Command cancelled' };
      if (answer === 'no') return { ok: false, error: 'User declined to run the command.' };
      if (answer === 'always') ctx.approvedCommands.add(command);
    }
    try { checkLark(); } catch { return { ok: false, error: 'Lark managed_connection: use lark_read.' }; }
    if (ctx.signal?.aborted) return { ok: false, error: 'Command cancelled' };

    const timeoutMs = timeout_ms ?? ctx.config.commandTimeoutMs;
    const maxBytes = ctx.config.maxToolPayloadBytes;
    if (!executable) return { ok: false, error: `Command not found or not executable: ${command}. Install it or refresh the CLI environment.` };

    return new Promise<RunCommandResult>((resolve) => {
      let child;
      try {
        child = spawn(executable, args, {
          env,
          shell: false,
          cwd: ctx.config.workspaceRoot,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (err) {
        resolve({ ok: false, error: `Failed to spawn ${command}: ${(err as Error).message}` });
        return;
      }

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let collected = 0;
      let timedOut = false;
      let settled = false;
      let policyError: string | undefined;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      const kill = (signal: NodeJS.Signals) => {
        try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* Already exited. */ }
      };
      const stopProcess = (error: string) => {
        if (policyError || settled) return;
        policyError = error; kill('SIGTERM'); escalation = setTimeout(() => kill('SIGKILL'), 250); escalation.unref();
      };
      const abort = () => stopProcess(isLark ? 'Lark cancelled' : 'Command cancelled');
      ctx.signal?.addEventListener('abort', abort, { once: true });
      if (ctx.signal?.aborted) abort();
      // A CLI must not leave helpers running after its owning process exits.
      child.once('exit', () => { if (process.platform !== 'win32') kill('SIGKILL'); });
      const policyTimer = isLark ? setInterval(() => { try { checkLark(); } catch { stopProcess('Lark managed_connection'); } }, 100) : undefined;
      policyTimer?.unref();

      // 收集上限放宽到 2×maxBytes:截断由 truncatePayload 统一做(带说明后缀),
      // 这里只防失控进程把内存打爆。
      const collect = (buf: Buffer[]) => (chunk: Buffer) => {
        if (collected < maxBytes * 2) {
          buf.push(chunk);
          collected += chunk.length;
        }
      };
      child.stdout.on('data', collect(stdout));
      child.stderr.on('data', collect(stderr));

      const killTimer = setTimeout(() => {
        if (policyError || settled) return;
        timedOut = true;
        kill('SIGTERM');
        escalation = setTimeout(() => {
          if (!settled) kill('SIGKILL');
        }, SIGKILL_GRACE_MS);
        escalation.unref();
      }, timeoutMs);

      const finish = (result: RunCommandResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(escalation); clearInterval(policyTimer);
        ctx.signal?.removeEventListener('abort', abort);
        if (process.platform !== 'win32') kill('SIGKILL');
        resolve(result);
      };

      child.on('error', (err) => {
        finish({ ok: false, error: `Found ${executable}, but could not start it (check its runtime and working directory): ${err.message}` });
      });

      child.on('close', (code) => {
        try { checkLark(); } catch { policyError = 'Lark managed_connection'; }
        if (policyError) { finish({ ok: false, error: policyError }); return; }
        const out = Buffer.concat(stdout).toString('utf8');
        const errText = Buffer.concat(stderr).toString('utf8');
        const combined =
          out + (errText ? `${out ? '\n' : ''}--- stderr ---\n${errText}` : '');
        finish({
          ok: !timedOut && code === 0,
          exitCode: code,
          output: truncatePayload(combined, maxBytes),
          ...(timedOut ? { timedOut: true, error: `Timed out after ${timeoutMs}ms` } : {}),
          ...(!timedOut && code !== 0 ? { error: `Exited with code ${code}` } : {}),
        });
      });
    });
  },
};
