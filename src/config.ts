import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { pithWikiHome } from './paths.js';
import { REASONING_EFFORTS, reasoningEffortsFor } from './llm/modelSettings.js';
import { checkConfigObject, readConfigSnapshot } from './configFile.js';

export const DEFAULT_MAX_CONTEXT_TOKENS = 512_000;

// Track only values injected by us. Shell-provided values always take precedence.
const injectedSecrets = new Map<string, string>();

function withConfigSecrets<T>(secrets: unknown, run: () => T, commit: boolean): T {
  if (secrets !== undefined && (!secrets || typeof secrets !== 'object' || Array.isArray(secrets))) {
    throw new Error('Config secrets must be a map of environment names to strings.');
  }
  const entries = Object.entries(secrets ?? {});
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) {
      throw new Error('Invalid config secret name or value.');
    }
  }
  const beforeOwned = new Map(injectedSecrets);
  const keys = new Set([...injectedSecrets.keys(), ...entries.map(([key]) => key)]);
  const before = new Map([...keys].map((key) => [key, process.env[key]]));
  let success = false;
  try {
    for (const [key, value] of injectedSecrets) {
      if (process.env[key] === value) delete process.env[key];
    }
    injectedSecrets.clear();
    for (const [key, value] of entries) {
      if (process.env[key] === undefined) {
        process.env[key] = value as string;
        injectedSecrets.set(key, value as string);
      }
    }
    const result = run();
    success = true;
    return result;
  } finally {
    if (!success || !commit) {
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      injectedSecrets.clear();
      for (const [key, value] of beforeOwned) injectedSecrets.set(key, value);
    }
  }
}

/** Apply a saved secrets map without retaining removed file-owned values. */
export function applyConfigSecrets(secrets: unknown): void {
  withConfigSecrets(secrets, () => {}, true);
}

/** Resolve one current file secret using the same shell precedence, without changing the runtime. */
export function resolveConfigSecret(name: string, secrets: unknown): string | undefined {
  return withConfigSecrets(secrets, () => process.env[name], false);
}

/**
 * 多 provider 配置：每个条目对应一个 OpenAI-compatible endpoint。
 *
 * 用法（在 ~/.pith-wiki/config.json 里）：
 *   {
 *     "providers": {
 *       "deepseek": { "baseURL": "https://api.deepseek.com", "model": "deepseek-chat", "apiKeyEnv": "DEEPSEEK_API_KEY" },
 *       "qwen":     { "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1", "model": "qwen-plus", "apiKeyEnv": "DASHSCOPE_API_KEY" },
 *       "openai":   { "baseURL": "https://api.openai.com/v1", "model": "gpt-4o-mini", "apiKeyEnv": "OPENAI_API_KEY" }
 *     },
 *     "activeProvider": "deepseek"
 *   }
 *
 * 优先级 activeProvider：CLI `--provider` > env `PITH_WIKI_PROVIDER` > 配置文件
 *
 * 字段：
 *   - apiKey:    字面 key（不推荐写在 config.json 里，会被签入 git）
 *   - apiKeyEnv: env 变量名，loadConfig 时取 process.env[apiKeyEnv]
 *   - baseURL / model：照常
 *
 * 切换 provider 时机：
 *   - CLI 调用：传 `--provider <name>`，整个 process 用这个
 *   - REPL 内：用 `/provider <name>` slash 命令，App.tsx 重建 client + agent
 *     （隐式 reset 对话——不同模型不该共享 history）
 */
export const ProviderSchema = z
  .object({
    /**
     * provider 类型：
     *   - `openai`（默认）：OpenAI 兼容 HTTP endpoint，走 chat.completions（现有全部）。
     *   - `claude-code`：委托本机 `claude` CLI（headless + pith-mcp），复用订阅额度。
     *   - `codex`：委托本机 `codex` CLI（`codex exec --json` + pith-mcp 经 `-c` 内联注册），
     *     复用 ChatGPT/Codex 订阅额度。与 claude-code 同为「委托型 CLI」provider。
     *   - `pi`：委托本机 `pi` CLI（`pi --mode json`）。pi 无内置 MCP，知识库经 pith 自动生成的
     *     桥接扩展（`-e <home>/pi/pith-mcp-bridge.mjs`）挂上；复用 pi 的 OAuth 订阅
     *     （Claude Pro/Max、GitHub Copilot、xAI 等，`pi` 里 /login 写 ~/.pi/agent/auth.json）。
     *     三者同为「委托型 CLI」provider；桌面端支持三者，CLI REPL 目前支持 codex。
     *     hydration/queue 仍需一个 openai provider。
     */
    kind: z.enum(['openai', 'claude-code', 'codex', 'pi']).default('openai'),
    /** OpenAI 兼容端点。openai 类型必填；claude-code 不需要（可省）。 */
    baseURL: z.string().url().optional(),
    model: z.string().min(1),
    /** CLI model overrides. Omitted values inherit the CLI's defaults. */
    reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
    verbosity: z.enum(['low', 'medium', 'high']).optional(),
    apiKey: z.string().optional(),
    apiKeyEnv: z.string().optional(),
    /**
     * 该 provider 的 endpoint 是否支持 `response_format: { type: 'json_object' }`。
     * 缺省视为 true（DeepSeek 官方 / OpenAI / Qwen 等主流 chat endpoint 都支持）。
     *
     * 已知需要设 false 的场景：
     *   - 火山引擎 Ark `/api/coding/v3` 端点（DeepSeek-V4-Flash 等）—— 直接返回 HTTP 400，
     *     连参数都不接受
     *   - 部分本地推理框架（llama.cpp server / 旧版 vllm）
     *
     * 关掉后 HydrationService 不再传 `response_format`，靠 hydration.ts 内的 extractJson
     * 三级抢救 (直 parse → 剥 markdown fence → 找首{...末}) 兜底解析非严格 JSON 输出。
     */
    supportsJsonMode: z.boolean().optional(),
    /**
     * 该 provider 的对话请求走哪个传输实现（见 src/llm/transport.ts）。缺省 `openai`。
     * `pi-ai` = 经 @earendil-works/pi-ai 出站；仅影响对话，水合永远走 openai SDK。
     */
    transport: z.enum(['openai', 'pi-ai']).optional(),
    /**
     * transport='pi-ai' 且想用 pi-ai 内建 provider（原生 Anthropic/Google/… API）时填其
     * provider id；不填则用本 entry 的 baseURL+apiKey 造一个 openai-completions 自定义 provider。
     */
    piProvider: z.string().optional(),
    /** 委托型 CLI（claude-code/codex/pi）共用：可执行路径（默认 'claude'/'codex'/'pi'，PATH 里能找到就不用填）。 */
    binary: z.string().optional(),
    /** claude-code 专属：走订阅的 OAuth token（`claude setup-token` 生成；设置页填写）。codex 走 `codex login` 写的 ~/.codex/auth.json，不用此字段。 */
    oauthToken: z.string().optional(),
    /**
     * claude-code 专属：与用户自己的 Claude Code 环境的隔离级别。默认 `standard`。
     * `claude -p` 起的是完整 CC harness，会自动加载用户的 skills / plugins / hooks /
     * 其它 MCP / CLAUDE.md —— 那是为编码工作流准备的，与 pith 的知识库助手人设无关
     * （白烧 token，甚至 hook 触发副作用、记忆指令与人设打架）。
     *   - standard：屏蔽 MCP/skills/用户级 settings，**订阅照常可用**（实测）
     *   - bare：连 CLAUDE.md/hooks/plugin 一起屏蔽，但 CC 会强制用 ANTHROPIC_API_KEY，
     *     **放弃订阅额度**
     *   - off：完全继承用户环境
     * 遗留字段仅用于兼容读取，不再启动聊天 CLI。
     */
    isolation: z.enum(['standard', 'bare', 'off']).optional(),
    /** claude-code 专属：从该 env 变量读 OAuth token（oauthToken 的替代，避免明文落 config）。 */
    oauthTokenEnv: z.string().optional(),
    /**
     * 委托型 CLI（claude-code/codex/pi）共用：指向 pith-mcp 的配置文件路径（如 ~/pith-mcp.json）。
     * claude-code 作为 `--mcp-config <file>` 直接传入；codex 读它拿 command/args/env，翻成
     * `-c mcp_servers.pith.*` 内联覆盖（codex 无 --mcp-config 文件标志）；pi 读它把
     * command/args/env 经环境变量交给桥接扩展（pi 完全没有 MCP）。一份配置三个 CLI 共用。
     */
    mcpConfigPath: z.string().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.reasoningEffort && !reasoningEffortsFor(v.kind).includes(v.reasoningEffort)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reasoningEffort'],
        message: `reasoningEffort is not supported by ${v.kind}` });
    }
    if (v.verbosity && v.kind !== 'codex') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['verbosity'],
        message: 'verbosity is only supported by codex' });
    }
    // baseURL 只有「自己发 HTTP」的场景才需要。设了 piProvider 时端点由 pi-ai 的模型目录
    // 决定（如 anthropic → https://api.anthropic.com，走 anthropic-messages 原生协议），
    // 用户不该被迫填一个用不到的 URL。
    if (v.kind === 'openai' && !v.baseURL && !v.piProvider) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'baseURL is required for openai providers (unless piProvider is set)',
        path: ['baseURL'],
      });
    }
  });
export type ProviderConfig = z.infer<typeof ProviderSchema>;

export const WatchDirectorySchema = z.object({
  path: z.string().min(1),
  collection: z.string().optional(),
  collectionFromSubdir: z.boolean().default(false),
  fallbackCollection: z.string().optional(),
  subdirAlias: z.record(z.string(), z.string()).default({}),
  initialScan: z.boolean().default(false),
  processing: z.enum(['source', 'wiki']).optional(),
  enabled: z.boolean().optional(),
  recursive: z.boolean().optional(),
  extensions: z.array(z.string().regex(/^\.[a-zA-Z0-9]+$/)).min(1).max(64).optional(),
  ignore: z.array(z.string()).default([]),
});

export const ConfigSchema = z.object({
  // The approved destination is pinned. Changing provider/model never transfers consent.
  visualParsing: z.object({
    mode: z.enum(['auto', 'vision']), provider: z.string(),
    baseURL: z.string().min(1), model: z.string().min(1),
  }).optional(),
  wikiMcpEnabled: z.boolean().default(true),
  notifications: z.object({ enabled: z.boolean().default(false), sound: z.boolean().default(false) }).default({}),
  /** Optional content-free diagnostics; never enabled by ambient OTEL variables. */
  telemetry: z.object({ enabled: z.boolean().default(false), endpoint: z.string().optional(), apiKeyEnv: z.string().optional() }).optional(),
  apiKey: z.string().default(''),
  baseURL: z.string().url(),
  model: z.string().min(1),
  /**
   * 当前 active provider 是否支持 `response_format: json_object`。默认 true。
   * 由 applyActiveProvider 从 ProviderSchema.supportsJsonMode 折下来；缺省即 true。
   * 顶层（无 provider）的 v0 用法也走默认 true（DeepSeek 官方端点支持）。
   */
  supportsJsonMode: z.boolean().default(true),
  /**
   * 当前 active provider 的类型（由 applyActiveProvider 从 entry.kind 折下来）。
   * claude-code/codex/pi → 桌面端该会话走委托 agent（spawn 对应 CLI），不走 chat.completions。
   */
  providerKind: z.enum(['openai', 'claude-code', 'codex', 'pi']).default('openai'),
  /**
   * LLM 出站传输实现（见 src/llm/transport.ts）：
   *   - `openai`（默认）：OpenAI SDK 直连 OpenAI 兼容端点（现状，行为不变）
   *   - `pi-ai`：经 @earendil-works/pi-ai 走它的 provider 生态（原生 Anthropic/Google/
   *     Mistral/Bedrock API、模型目录、成本核算、统一 thinking 等级）
   * 只影响**对话**链路；水合/队列永远走 openai SDK（pi-ai 没有 JSON 模式）。
   * env: PITH_WIKI_TRANSPORT。
   */
  transport: z.enum(['openai', 'pi-ai']).default('openai'),
  /**
   * Legacy experiment selector, accepted so existing config remains readable.
   * Desktop API conversations now always use pi-agent-core; this value and
   * PITH_WIKI_AGENT_IMPL no longer select a desktop fallback loop.
   * CLI/REPL and structured Wiki generation keep their existing runtime.
   */
  agentImpl: z.enum(['pith', 'pi-core']).default('pith'),
  /**
   * transport='pi-ai' 时可选：pi-ai 内建 provider id（如 `anthropic` / `openai` /
   * `google` / `mistral`），此时 model 按该 provider 的模型 id 解析、鉴权走 pi-ai 的
   * 解析链（env var / credential store）。
   * 不设 → 用 baseURL + apiKey 现造一个 openai-completions 自定义 provider（等价于现状）。
   * env: PITH_WIKI_PI_PROVIDER。
   */
  piProvider: z.string().optional(),
  /** Multi-provider map（可选）。空 → 走顶层 apiKey/baseURL/model（v0 行为）。 */
  providers: z.record(z.string(), ProviderSchema).default({}),
  /**
   * 密钥 map（KEY → 明文值）：唯一持久化源，取代 `.env`。load 时灌进 process.env，
   * 供 provider 的 apiKeyEnv / skill 的 http_request auth_env 在运行时读取。
   * 桌面端 setSkillEnv 与 UI 写入都落到这里。
   */
  secrets: z.record(z.string(), z.string()).default({}),
  /** 当前激活的 provider key（必须出现在 providers 里）。空 → 不切换。聊天用。 */
  activeProvider: z.string().optional(),
  /**
   * 水合（hydration / queue / digest）专用 provider key。空 → 沿用 API 聊天模型，
   * 委托型聊天则选第一个 API provider。显式选择无效时不得切换到其他 provider。
   * 让「聊天切到 claude-code」时，后台水合仍走一个 API provider —— claude-code 不适合
   * 批量 JSON 水合，也会很快耗尽订阅额度。
   */
  hydrationProvider: z.string().optional(),
  /**
   * 审稿模式（ReviewingAgent）专用 reviewer provider key。空 → reviewer 与 writer 同 provider。
   * 可指向 openai（独立 API client）或委托型 CLI（claude-code/codex，每轮 spawn 该 CLI 当 reviewer）。
   */
  reviewProvider: z.string().optional(),
  workspaceRoot: z.string().min(1),
  wikiRoot: z.string().min(1),
  readOnly: z.boolean(),
  /**
   * 单次 LLM 请求的超时（毫秒）。默认 120_000（2 分钟）。
   * OpenAI SDK 自身默认是 10 分钟——对自建 / OpenAI 兼容端点挂起的情况太长，
   * REPL 会一直转圈直到那时才报错。可在 config.json 或 PITH_WIKI_TIMEOUT_MS 调整。
   * SDK 仍会按默认重试策略对超时/网络错误重试。
   */
  requestTimeoutMs: z.number().int().positive(),
  /**
   * agent tool-loop 的最大轮数，默认 25。聚合+写入这类 agentic 任务
   * （如定时日报：查 pith + 飞书 + 微信读书后再 write_file 落盘）轮数消耗大，
   * 太低会在轮到写文件前就触顶，导致模型只描述步骤却没真正写入。
   * 触顶后 Agent 仍会强制收尾出一段文本答复，但副作用（写文件/入库）会丢失。
   * 可在 config.json 或 PITH_WIKI_MAX_STEPS 调整。
   */
  maxSteps: z.number().int().positive(),
  /** Desktop chat input estimate budget; original history is never truncated. */
  maxContextTokens: z.number().int().min(2048).default(DEFAULT_MAX_CONTEXT_TOKENS),
  /** 审稿模式（ReviewingAgent，桌面端）最大打回轮次。默认 2；到顶返回最后一版。 */
  reviewMaxRounds: z.number().int().min(1).max(5).default(2),
  /**
   * run_command 工具的默认超时（毫秒），默认 60_000。单次工具调用可用
   * timeout_ms 参数覆盖。超时先 SIGTERM、5s 后 SIGKILL。
   */
  commandTimeoutMs: z.number().int().positive(),
  /** http_request 工具的默认超时（毫秒），默认 30_000。单次可用 timeout_ms 覆盖。 */
  httpTimeoutMs: z.number().int().positive(),
  maxToolPayloadBytes: z.number().int().positive(),
  historyFile: z.string().min(1),
  /**
   * 额外的可读目录列表（绝对路径）。
   * 仅扩展读权限：read_file / list_dir 工具会接受落在其中任意一条之内的路径。
   * 写工具（write_file）不受此项影响——写仍只能落在 workspaceRoot 或 wikiRoot 内。
   * 目的：让 LLM 能查阅项目外的资料目录（笔记、参考文档等）但不会动到它们。
   */
  additionalReadPaths: z.array(z.string()).default([]),
  /** 持久化 ingest 队列状态文件的绝对路径。 */
  queueStatePath: z.string().min(1),
  /** 每个 job 的独立 log 文件存放目录（绝对路径）。 */
  queueLogDir: z.string().min(1),
  /** 定时任务状态文件的绝对路径（默认 ~/.pith-wiki/schedule/state.json）。 */
  scheduleStatePath: z.string().min(1),
  /** `queue run` 默认并发数。CLI `--concurrency` 可覆盖。 */
  queueConcurrency: z.number().int().positive(),
  /** 队列级别的最大尝试次数。第 N 次失败后 job 标 dead。 */
  queueMaxAttempts: z.number().int().positive(),
  /**
   * REPL 启动时是否自动起队列 worker（`idleBehavior=wait`）。
   * true（默认）：进 REPL 自动开 worker，本会话内 wiki_queue_add 增的 job 立即被处理。
   * 关掉的方式：CLI `--no-auto-queue`，或 ~/.pith-wiki/config.json 里写 false。
   */
  queueAutoStart: z.boolean(),
  /**
   * 监听目录配置：每个条目对应一棵被 watcher 实时跟踪的源目录。
   * 默认为空 → 不监听。配了路径 + watchAutoStart=true → REPL 启动时自动起 watcher。
   *
   * 字段语义（详见 src/wiki/queue/watcher.ts 的注释）：
   *   - path: 源目录绝对路径（支持 `~/`）。绝不能与 wikiRoot 重叠，避免自写循环。
   *   - collection: 固定 collection 名（与 collectionFromSubdir 二选一）。
   *   - collectionFromSubdir: true 时按一级子目录名做 collection。
   *   - fallbackCollection: 文件直接在 watch root 下、或子目录名非法时的兜底。
   *   - subdirAlias: 子目录名 → collection 名的可选映射（改名工具，中文目录可不填）。
   *   - initialScan: 启动时把目录里已有 .md 全部入队（已 ingest 过的会被 dedup 跳过）。
   *   - ignore: 用户额外的 micromatch glob，并入 DEFAULT_IGNORED 一起忽略。
   */
  watchDirs: z.array(WatchDirectorySchema).default([]),
  /**
   * REPL 启动时是否同时起 watcher（前提是 watchDirs 非空）。
   * 关掉的方式：CLI `--no-auto-watch`，或 ~/.pith-wiki/config.json 里写 false。
   */
  watchAutoStart: z.boolean(),
  /**
   * REPL 每次问答自动写入 markdown transcript 的目录。
   * 默认 `<wikiRoot>/output/transcripts/`：和数字化的 wiki 条目同根（digest 落
   * `<wikiRoot>/output/*.md`，被索引）。注意 scanAll 是**递归**的，会一路扫进任意深度
   * 的子目录——所以光放进子目录并不能屏蔽，必须显式跳过：这个路径作为 ignoredDirs
   * 传给 LibraryService，把整棵 transcripts 子树排除在扫描 / 检索 / 新鲜度计算之外
   * （见 src/wiki/library.ts 的 LibraryServiceOptions.ignoredDirs）。
   */
  outputDir: z.string().min(1),
  /** REPL 是否记录 transcript（CLI `--no-transcript` 可关）。默认 true。 */
  transcriptEnabled: z.boolean(),
  /**
   * `/digest` slash 命令默认落地的 collection 名（路径 `<wikiRoot>/<digestCollection>/`）。
   * 默认 `output` —— 跟 transcripts 共享同一个 wiki 子目录，但层级是 collection（被索引）。
   */
  digestCollection: z.string().min(1),
  /**
   * 是否把转换器输出（PDF→md 之类）写入 `<wikiRoot>/.cache/converters/`。
   * 默认 true：避免重复解析。CLI `--no-cache` 可关。
   */
  cacheConverted: z.boolean(),
  /**
   * SOUL.md 路径——显式指定时只读这一份，不再查默认位置。
   *
   * 解析在 src/llm/soul.ts 内做：显式 > PITH_WIKI_SOUL env > 默认双层
   *   (~/.pith-wiki/SOUL.md + <workspaceRoot>/SOUL.md)。
   * 内容拼到 Agent 的 system prompt 末尾作为 voice/style 层。
   */
  soulFile: z.string().optional(),
  /**
   * skill 发现目录列表（绝对路径）。每个目录下的 `<name>/SKILL.md` 会被自动发现。
   *
   * 默认双层（与 soulFile 同构）：`<pithWikiHome>/skills`（跨工作区的"我的技能"）
   * + `<workspaceRoot>/skills`（项目本地）。后者排在后面 → 同名时覆盖前者。
   * 每个 skill 是一份 SKILL.md（纯指令，渐进式披露）。实际扫描在 src/skills/ 内做。
   */
  skillDirs: z.array(z.string()).default([]),
  /**
   * 数据安全模块总开关。开启后所有 LLM 出站请求经过过滤：block 级规则命中
   * 拒发，mask 级命中替换为可还原占位符（响应落盘/展示前还原）。
   * 默认 **true**（安全默认开，显式 opt-out：PITH_WIKI_SECURITY=0 或配置 false）。
   */
  securityEnabled: z.boolean().default(true),
  /**
   * 安全规则文件列表（绝对路径）。默认双层（与 soulFile/skillDirs 同构）：
   * `<pithWikiHome>/security.json` + `<workspaceRoot>/security.json`，union 合并
   * （自定义规则全部生效；preset 冲突时取更严格的）。文件不存在不报错 ——
   * securityEnabled=true 且无文件时只跑内置 PII 预设（全部 mask）。
   * 实际读盘 + 编译在 src/security/rules.ts 内做。
   */
  securityRulesFiles: z.array(z.string()).default([]),
});

export type Config = z.infer<typeof ConfigSchema>;

export interface ConfigOverrides {
  wikiMcpEnabled?: boolean;
  notifications?: { enabled: boolean; sound: boolean };
  apiKey?: string;
  baseURL?: string;
  model?: string;
  providers?: Record<string, ProviderConfig>;
  activeProvider?: string;
  workspaceRoot?: string;
  wikiRoot?: string;
  readOnly?: boolean;
  requestTimeoutMs?: number;
  maxSteps?: number;
  maxContextTokens?: number;
  commandTimeoutMs?: number;
  httpTimeoutMs?: number;
  maxToolPayloadBytes?: number;
  additionalReadPaths?: string[];
  queueStatePath?: string;
  queueLogDir?: string;
  scheduleStatePath?: string;
  queueConcurrency?: number;
  queueMaxAttempts?: number;
  queueAutoStart?: boolean;
  watchDirs?: Array<{
    path: string;
    collection?: string;
    collectionFromSubdir?: boolean;
    fallbackCollection?: string;
    subdirAlias?: Record<string, string>;
    initialScan?: boolean;
    processing?: 'source' | 'wiki';
    enabled?: boolean;
    recursive?: boolean;
    extensions?: string[];
    ignore?: string[];
  }>;
  watchAutoStart?: boolean;
  outputDir?: string;
  transcriptEnabled?: boolean;
  digestCollection?: string;
  cacheConverted?: boolean;
  soulFile?: string;
  skillDirs?: string[];
  securityEnabled?: boolean;
  securityRulesFiles?: string[];
}

export const DEFAULTS = {
  baseURL: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  requestTimeoutMs: 120_000,
  maxSteps: 25,
  maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
  reviewMaxRounds: 2,
  commandTimeoutMs: 60_000,
  httpTimeoutMs: 30_000,
  maxToolPayloadBytes: 100_000,
  queueConcurrency: 2,
  queueMaxAttempts: 3,
  queueAutoStart: true,
  watchAutoStart: true,
  transcriptEnabled: true,
  digestCollection: 'output',
  cacheConverted: true,
};

/**
 * 三态布尔 env 解析：'true'/'1' → true，'false'/'0' → false，其余（含未设置）→ undefined。
 * undefined 让优先级链继续往下落（file → 默认值）。默认开的开关需要显式 off 入口，
 * 单靠 truthy 判断做不到。
 */
function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return undefined;
}

/**
 * 把 `~` 或 `~/foo` 展开成 `<homedir>/foo`。
 * 注意：仅识别字面量 `~` 开头，不展开任意 user 的 home（不支持 `~user/`）。
 */
function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * 把环境变量里的"路径列表"解析成数组。
 *
 * 支持两种语法（自动判别）：
 *   1. JSON 数组：以 `[` 开头，例 `["~/notes", "~/papers"]`
 *   2. 分隔符串：用 path.delimiter 分隔（POSIX 是 `:`，Windows 是 `;`），
 *      例 `~/notes:/Users/me/papers`
 *
 * 两种语法都自动做 `~/` 展开，便于 `.env` 里跨机器复用配置。
 *
 * 导出供 tests/config.test.ts 直接单元测试，loadConfig 内部只用环境变量值喂它。
 */
export function parseReadPathsFromEnv(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let items: string[];
  // 既识别 `[`（数组）也识别 `{`（对象）作为"JSON 入口"，对象会被立即拒绝。
  // 这样用户写错语法时拿到的是清晰错误，而不是被悄悄按分隔符切片成奇怪 paths。
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `PITH_WIKI_READ_PATHS looks like JSON but failed to parse: ${(err as Error).message}`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        `PITH_WIKI_READ_PATHS JSON value must be a string array, got ${typeof parsed}`,
      );
    }
    items = parsed.map((v) => {
      if (typeof v !== 'string') {
        throw new Error(`PITH_WIKI_READ_PATHS array entry is not a string: ${JSON.stringify(v)}`);
      }
      return v;
    });
  } else {
    items = trimmed.split(path.delimiter);
  }

  const cleaned = items.map((s) => expandHome(s.trim())).filter(Boolean);
  return cleaned.length ? cleaned : undefined;
}

/**
 * 解析 env 里的正整数（如超时毫秒）。空 / 非数字 / 非正 → undefined（交给后续兜底链），
 * 不抛错：env 写歪不该让整个 CLI 起不来，静默回落到默认更稳妥。
 */
export function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * CLI 入口的配置加载：读 `~/.pith-wiki/config.json`（或 `PITH_WIKI_CONFIG_PATH` 指向的文件）、
 * env 变量，再叠加显式 overrides，zod 校验后返回。config.json 的 `secrets` map
 * 会先灌进 process.env（密钥唯一源，取代旧 `.env`）。
 */
export function loadConfigFromEnv(overrides: ConfigOverrides = {}): Config {
  return resolveConfigFile(readConfigSnapshot().data, overrides, true);
}

/** Validate a candidate using the normal precedence rules without changing runtime credentials. */
export function previewConfigFile(file: Record<string, unknown>, overrides: ConfigOverrides = {}): Config {
  return resolveConfigFile(file, overrides, false);
}

function resolveConfigFile(data: Record<string, unknown>, overrides: ConfigOverrides, commit: boolean): Config {
  checkConfigObject(data);
  return withConfigSecrets(data.secrets, () => resolveConfig(data as Partial<Config>, overrides), commit);
}

function resolveConfig(file: Partial<Config>, overrides: ConfigOverrides): Config {
  const cwd = process.cwd();
  const workspaceRoot =
    overrides.workspaceRoot ?? process.env.PITH_WIKI_WORKSPACE ?? file.workspaceRoot ?? cwd;
  // wikiRoot 默认放在 ~/.pith-wiki/wiki-data：与队列状态、命令历史、配置同源在
  // 用户 home 下。这样多个 workspace 共享同一份 wiki，且 git 不会无意把数据
  // 提交进项目仓库（旧默认 <workspaceRoot>/wiki-data 容易误入版本控制）。
  // 想把 wiki 跟 workspace 绑在一起的用户可设 PITH_WIKI_ROOT 或配置文件。
  const wikiRoot =
    overrides.wikiRoot ??
    process.env.PITH_WIKI_ROOT ??
    file.wikiRoot ??
    path.join(pithWikiHome(), 'wiki-data');
  const resolvedWikiRoot = path.resolve(wikiRoot);

  // additionalReadPaths：CLI flag > env > 配置文件 > 空数组。
  // 一旦提供，所有路径都先做 `~/` 展开，再规范化为绝对路径（相对路径相对 cwd）。
  const additionalReadPathsRaw =
    overrides.additionalReadPaths ??
    parseReadPathsFromEnv(process.env.PITH_WIKI_READ_PATHS) ??
    file.additionalReadPaths ??
    [];
  const additionalReadPaths = additionalReadPathsRaw.map((p) => path.resolve(expandHome(p)));

  // skillDirs：CLI flag > env (PITH_WIKI_SKILLS) > 配置文件 > 默认双层。
  // 默认与 soulFile 同构：user-global 在前、project-local 在后（同名覆盖）。
  // 所有路径做 `~/` 展开 + 绝对化（相对路径相对 cwd）。
  const defaultSkillDirs = [
    path.join(pithWikiHome(), 'skills'),
    path.join(path.resolve(workspaceRoot), 'skills'),
  ];
  const skillDirsRaw =
    overrides.skillDirs ??
    parseReadPathsFromEnv(process.env.PITH_WIKI_SKILLS) ??
    file.skillDirs ??
    defaultSkillDirs;
  const skillDirs = skillDirsRaw.map((p) => path.resolve(expandHome(p)));

  // securityRulesFiles：CLI flag > env (PITH_WIKI_SECURITY_RULES) > 配置文件 > 默认双层。
  // 与 skillDirs 同构：user-global 在前、project-local 在后；合并语义在 rules.ts（union）。
  const defaultSecurityRulesFiles = [
    path.join(pithWikiHome(), 'security.json'),
    path.join(path.resolve(workspaceRoot), 'security.json'),
  ];
  const securityRulesFilesRaw =
    overrides.securityRulesFiles ??
    parseReadPathsFromEnv(process.env.PITH_WIKI_SECURITY_RULES) ??
    file.securityRulesFiles ??
    defaultSecurityRulesFiles;
  const securityRulesFiles = securityRulesFilesRaw.map((p) => path.resolve(expandHome(p)));

  // 队列相关默认路径都在 ~/.pith-wiki/queue/ 下。
  // 优先级与其他字段一致：CLI flag > 配置文件 > 默认。env 暂不引入，避免接口表面过大。
  const defaultQueueDir = path.join(pithWikiHome(), 'queue');
  const queueStatePath = path.resolve(
    expandHome(
      overrides.queueStatePath ?? file.queueStatePath ?? path.join(defaultQueueDir, 'state.json'),
    ),
  );
  const queueLogDir = path.resolve(
    expandHome(overrides.queueLogDir ?? file.queueLogDir ?? path.join(defaultQueueDir, 'logs')),
  );
  const scheduleStatePath = path.resolve(
    expandHome(
      overrides.scheduleStatePath ??
        file.scheduleStatePath ??
        path.join(pithWikiHome(), 'schedule', 'state.json'),
    ),
  );

  const merged = {
    apiKey: overrides.apiKey ?? process.env.DEEPSEEK_API_KEY ?? file.apiKey ?? '',
    baseURL:
      overrides.baseURL ?? process.env.PITH_WIKI_BASE_URL ?? file.baseURL ?? DEFAULTS.baseURL,
    model: overrides.model ?? process.env.PITH_WIKI_MODEL ?? file.model ?? DEFAULTS.model,
    workspaceRoot: path.resolve(workspaceRoot),
    wikiRoot: resolvedWikiRoot,
    readOnly:
      overrides.readOnly ??
      (process.env.PITH_WIKI_READ_ONLY === 'true' ? true : undefined) ??
      file.readOnly ??
      false,
    requestTimeoutMs:
      overrides.requestTimeoutMs ??
      parsePositiveIntEnv(process.env.PITH_WIKI_TIMEOUT_MS) ??
      file.requestTimeoutMs ??
      DEFAULTS.requestTimeoutMs,
    maxContextTokens: overrides.maxContextTokens ??
      (process.env.PITH_WIKI_MAX_CONTEXT_TOKENS ? Number(process.env.PITH_WIKI_MAX_CONTEXT_TOKENS) : undefined) ??
      file.maxContextTokens ?? DEFAULTS.maxContextTokens,
    maxSteps:
      overrides.maxSteps ??
      parsePositiveIntEnv(process.env.PITH_WIKI_MAX_STEPS) ??
      file.maxSteps ??
      DEFAULTS.maxSteps,
    reviewMaxRounds: file.reviewMaxRounds ?? DEFAULTS.reviewMaxRounds,
    commandTimeoutMs:
      overrides.commandTimeoutMs ?? file.commandTimeoutMs ?? DEFAULTS.commandTimeoutMs,
    httpTimeoutMs: overrides.httpTimeoutMs ?? file.httpTimeoutMs ?? DEFAULTS.httpTimeoutMs,
    maxToolPayloadBytes:
      overrides.maxToolPayloadBytes ?? file.maxToolPayloadBytes ?? DEFAULTS.maxToolPayloadBytes,
    historyFile: path.join(pithWikiHome(), 'history'),
    additionalReadPaths,
    queueStatePath,
    queueLogDir,
    scheduleStatePath,
    queueConcurrency:
      overrides.queueConcurrency ?? file.queueConcurrency ?? DEFAULTS.queueConcurrency,
    queueMaxAttempts:
      overrides.queueMaxAttempts ?? file.queueMaxAttempts ?? DEFAULTS.queueMaxAttempts,
    queueAutoStart: overrides.queueAutoStart ?? file.queueAutoStart ?? DEFAULTS.queueAutoStart,
    // watchDirs：CLI overrides > 配置文件 > []。环境变量先不引入（结构太复杂，
    // 不像单条路径列表那么自然）；CLI 也只在 `pith-wiki watch` 命令里用 flag 覆盖。
    // 路径里的 ~/ 在 schema parse 之后再展开（loadConfig 末尾统一处理）。
    watchDirs: overrides.watchDirs ?? file.watchDirs ?? [],
    watchAutoStart: overrides.watchAutoStart ?? file.watchAutoStart ?? DEFAULTS.watchAutoStart,
    visualParsing: file.visualParsing,
    wikiMcpEnabled: overrides.wikiMcpEnabled ?? file.wikiMcpEnabled,
    notifications: overrides.notifications ?? file.notifications,
    // 默认放在 <wikiRoot>/output/transcripts/：raw transcripts 和 digest 条目共享 wiki 树根。
    // scanAll 递归扫描，子目录挡不住——这个路径会作为 ignoredDirs 传给 LibraryService 显式跳过。
    outputDir: path.resolve(
      expandHome(
        overrides.outputDir ??
          file.outputDir ??
          path.join(resolvedWikiRoot, 'output', 'transcripts'),
      ),
    ),
    transcriptEnabled:
      overrides.transcriptEnabled ?? file.transcriptEnabled ?? DEFAULTS.transcriptEnabled,
    digestCollection:
      overrides.digestCollection ?? file.digestCollection ?? DEFAULTS.digestCollection,
    cacheConverted: overrides.cacheConverted ?? file.cacheConverted ?? DEFAULTS.cacheConverted,
    // SOUL.md：显式 CLI 覆盖 > env > file（指定 file 也算"explicit"，不再走默认双层）
    // 实际读盘 + ~/展开在 src/llm/soul.ts 内，避免 config schema 持有读盘副作用
    soulFile: overrides.soulFile ?? process.env.PITH_WIKI_SOUL ?? file.soulFile ?? undefined,
    skillDirs,
    securityEnabled:
      overrides.securityEnabled ??
      parseBoolEnv(process.env.PITH_WIKI_SECURITY) ??
      file.securityEnabled ??
      true,
    securityRulesFiles,
    // 顶层 supportsJsonMode 仅在没用 provider map 的 v0 场景下直接生效；
    // 用了 activeProvider 时会被 applyActiveProvider 用 entry 的同名字段覆盖。
    // 这里走 file 字段（无 CLI/env 入口，结构小且改动频率低）。
    supportsJsonMode: file.supportsJsonMode,
    // 传输实现：env > file > 默认 openai。与 supportsJsonMode 同理，用了 provider map 时
    // 会被 applyActiveProvider 用 entry 的同名字段覆盖（一个 provider 一种传输）。
    transport: process.env.PITH_WIKI_TRANSPORT ?? file.transport,
    agentImpl: process.env.PITH_WIKI_AGENT_IMPL ?? file.agentImpl,
    piProvider: process.env.PITH_WIKI_PI_PROVIDER ?? file.piProvider,
    // multi-provider：providers 表来自 file（不接受 env，结构复杂），activeProvider
    // 走 CLI > env > file。Zod 校验之后再 overlay 到顶层 apiKey/baseURL/model。
    providers: overrides.providers ?? file.providers ?? {},
    activeProvider:
      overrides.activeProvider ?? process.env.PITH_WIKI_PROVIDER ?? file.activeProvider,
    // hydrationProvider 之前漏进 merged，导致 config.hydrationProvider 恒为 undefined、
    // pickHydrationProvider 永远回退到第一个 openai（水合选择器形同虚设）。一并补上。
    hydrationProvider: file.hydrationProvider,
    reviewProvider: file.reviewProvider,
    secrets: file.secrets ?? {},
    telemetry: file.telemetry,
  };

  const parsed = ConfigSchema.parse(merged);
  // schema 校验后统一对 watchDirs 的 path 做 ~/ 展开 + 绝对化。放在这里而不是 schema
  // transform 里，是为了让 ZodError 报错时显示用户原写的路径，便于排查。
  parsed.watchDirs = parsed.watchDirs.map((wd) => ({
    ...wd,
    path: path.resolve(expandHome(wd.path)),
  }));
  // 应用 active provider：把对应 entry 的 apiKey/baseURL/model 覆盖到顶层，
  // 让现有调用方（agent / hydrator）继续读 config.apiKey 等字段不需要改。
  return applyActiveProvider(parsed);
}

/**
 * @deprecated 改用 `loadConfigFromEnv`。本别名只为旧调用方兼容保留，将在
 * v0.3 移除。语义没变。
 */
export const loadConfig = loadConfigFromEnv;

/**
 * 把 entry.apiKey / apiKeyEnv 折成最终的 apiKey 字符串。
 * 优先级：字面 apiKey > env[apiKeyEnv]。两者都没给 → 空串。
 */
export function resolveProviderEntry(entry: ProviderConfig): {
  apiKey: string;
  baseURL: string;
  model: string;
  supportsJsonMode: boolean;
  transport?: 'openai' | 'pi-ai';
  piProvider?: string;
} {
  const fromEnv = entry.apiKeyEnv ? (process.env[entry.apiKeyEnv] ?? '') : '';
  const apiKey = entry.apiKey && entry.apiKey.length > 0 ? entry.apiKey : fromEnv;
  // entry 未声明视为支持 —— 主流 chat endpoint 都支持，关掉是例外不是默认
  const supportsJsonMode = entry.supportsJsonMode ?? true;
  // 委托型 CLI（claude-code/codex/pi）不走 HTTP，但顶层 baseURL 必须是合法 URL（createClient
  // 会 new OpenAI，即便该 client 从不被调用）——给占位地址兜底。pi 是 provider-agnostic
  // （真实端点由 pi 自己按 --model / auth.json 决定），故用一个明显不可达的占位域名。
  const baseURL =
    entry.baseURL ??
    (entry.kind === 'claude-code'
      ? 'https://api.anthropic.com'
      : entry.kind === 'codex'
        ? 'https://api.openai.com'
        : entry.kind === 'pi'
          ? 'https://pi.invalid'
          : // piProvider：真实端点由 pi-ai 的模型目录决定，顶层 baseURL 只是占位
            // （ConfigSchema 要求它是合法 URL；这条路径上没人会去连它）。
            entry.piProvider
            ? 'https://pi-provider.invalid'
            : '');
  return {
    apiKey,
    baseURL,
    model: entry.model,
    supportsJsonMode,
    ...(entry.transport ? { transport: entry.transport } : {}),
    ...(entry.piProvider ? { piProvider: entry.piProvider } : {}),
  };
}

/**
 * 把 activeProvider 指向的 entry 覆盖到顶层 apiKey/baseURL/model。
 * 没设 activeProvider，或 providers map 里找不到该 key → 原样返回（v0 单一 provider 行为）。
 *
 * 显式找不到 entry 但 activeProvider 非空 → 抛 Error。这是用户明确选择的 provider
 * 不存在；silent fallback 容易让人 debug 半天。
 */
export function applyActiveProvider(parsed: Config): Config {
  const name = parsed.activeProvider;
  if (!name) return parsed;
  const entry = parsed.providers[name];
  if (!entry) {
    throw new Error(
      `activeProvider="${name}" not found in providers map. ` +
        `Configured: ${Object.keys(parsed.providers).join(', ') || '(empty)'}`,
    );
  }
  const resolved = resolveProviderEntry(entry);
  return {
    ...parsed,
    apiKey: resolved.apiKey,
    baseURL: resolved.baseURL,
    model: resolved.model,
    supportsJsonMode: resolved.supportsJsonMode,
    providerKind: entry.kind ?? 'openai',
    // entry 没声明 transport/piProvider → 保留顶层值（env / file 的全局设定）
    transport: resolved.transport ?? parsed.transport,
    ...(resolved.piProvider ? { piProvider: resolved.piProvider } : {}),
  };
}

/**
 * 选水合用的 provider entry：显式 `hydrationProvider` > 第一个 openai 类 provider。
 * 都没有 → undefined。显式选择无效时报错，不偷偷使用其他 provider。
 * 委托型 CLI（claude-code/codex/pi）永不入选（它们不能做批量 JSON 水合）。
 */
export function pickHydrationProvider(config: Config): ProviderConfig | undefined {
  const isOpenai = (e: ProviderConfig) => (e.kind ?? 'openai') === 'openai';
  if (config.hydrationProvider) {
    const e = config.providers[config.hydrationProvider];
    if (!e) throw new Error(`Wiki provider "${config.hydrationProvider}" not found in providers map.`);
    if (!isOpenai(e)) throw new Error(`Wiki provider "${config.hydrationProvider}" must be an OpenAI-compatible API provider.`);
    return e;
  }
  for (const e of Object.values(config.providers)) {
    if (isOpenai(e)) return e;
  }
  return undefined;
}

/** Resolve Wiki generation independently from chat; preserve legacy Auto routing. */
export function resolveHydrationConfig(config: Config): Config {
  if (!config.hydrationProvider && config.providerKind === 'openai') return config;
  const entry = pickHydrationProvider(config);
  if (!entry) throw new Error('No API provider available for Wiki generation. Configure a Wiki model in settings.');
  const resolved = resolveProviderEntry(entry);
  const name = config.hydrationProvider || Object.entries(config.providers).find(([, value]) => value === entry)?.[0];
  return { ...config, ...resolved, activeProvider: name, providerKind: 'openai', transport: resolved.transport ?? 'openai' };
}

export function ensureWikiRoot(config: Config): void {
  if (!config.readOnly) fs.mkdirSync(config.wikiRoot, { recursive: true });
}

export function ensureHistoryDir(config: Config): void {
  fs.mkdirSync(path.dirname(config.historyFile), { recursive: true });
}

/** 创建持久化队列需要的目录（state 文件父目录、log 目录）。 */
export function ensureQueueDirs(config: Config): void {
  fs.mkdirSync(path.dirname(config.queueStatePath), { recursive: true });
  fs.mkdirSync(config.queueLogDir, { recursive: true });
}

/** 创建 transcript 输出目录。 */
export function ensureOutputDir(config: Config): void {
  fs.mkdirSync(config.outputDir, { recursive: true });
}

/**
 * 创建 skill 发现目录（默认双层的第一条 = user-global，作为 `skill add` 的落地目标）。
 * skillDirs 为空时 no-op。其余目录不强制创建——用户没建就当没有 skill。
 */
export function ensureSkillsDir(config: Config): void {
  const first = config.skillDirs[0];
  if (first) fs.mkdirSync(first, { recursive: true });
}

export function requireApiKey(config: Config): void {
  // API-backed commands (ingest / queue hydration) cannot use delegated CLI providers.
  // Chat has its own validation below and can delegate to Codex without an API key.
  if (config.providerKind !== 'openai') {
    const name = config.activeProvider ?? config.providerKind;
    throw new Error(
      `provider "${name}" (kind: ${config.providerKind}) cannot run this API-backed command. ` +
        `Switch to an OpenAI-compatible provider: pass --provider <name>, set PITH_WIKI_PROVIDER=<name>, ` +
        `or change "activeProvider" in the config.json under your pith-wiki home.`,
    );
  }
  if (config.apiKey) return;
  // 报出"当前激活的 provider 真正需要哪个 env"，而不是永远硬编码 DEEPSEEK_API_KEY。
  // 例如 activeProvider=doubao 时缺的是 DOUBAO_API_KEY——硬编码文案会把用户引向错的变量。
  const name = config.activeProvider;
  const entry = name ? config.providers?.[name] : undefined;
  const envVar = entry?.apiKeyEnv ?? 'DEEPSEEK_API_KEY';
  const who = name ? `provider "${name}"` : 'this command';
  throw new Error(
    `No API key for ${who}. Add a literal "apiKey" to its providers entry in config.json` +
      (entry ? '' : ` (under your pith-wiki home)`) +
      `, or put "${envVar}" in config.json's "secrets" map.`,
  );
}

/** Validate the interactive REPL's provider route. Codex delegates to the local binary. */
export function requireChatProvider(config: Config): void {
  if (config.providerKind === 'codex') return;
  requireApiKey(config);
}
