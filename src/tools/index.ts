import { z } from 'zod';
import type { Config } from '../config.js';
import { LibraryService } from '../wiki/library.js';
import { ContextAssembler, type QueryScope } from '../wiki/assembler.js';
import { createHydrationService, type HydrationService } from '../wiki/hydration.js';
import {
  buildConverterPipeline,
  type Converter,
  type ConverterRegistry,
  type ConverterCache,
} from '../wiki/converters/index.js';
import { SkillRegistry } from '../skills/registry.js';
import type { ScheduleService } from '../schedule/service.js';
import type { ScheduledOutputContext } from '../schedule/output.js';
import { readFileTool } from './read_file.js';
import { writeFileTool } from './write_file.js';
import { listDirTool } from './list_dir.js';
import { wikiIngestTool } from './wiki_ingest.js';
import { wikiGetTool } from './wiki_get.js';
import { wikiQueryTool } from './wiki_query.js';
import { wikiGrepTool } from './wiki_grep.js';
import { wikiListTool } from './wiki_list.js';
import { wikiReadSourceTool } from './wiki_read_source.js';
import { wikiQueueAddTool } from './wiki_queue_add.js';
import { wikiQueueStatusTool } from './wiki_queue_status.js';

export type ApprovalAnswer = 'yes' | 'no' | 'always';

/**
 * 本会话的触发来源。`scheduled` = 定时任务无人值守跑的；`interactive` = 用户在
 * REPL/桌面端主动对话。wiki_ingest 据此给产出条目盖来源 tag（scheduled/manual）。
 */
export type RunOrigin = 'scheduled' | 'interactive';

/** Host-owned durable provenance around a synchronous, exclusive publication.
 * The callback must use EEXIST only when the destination was not published. */
export type OutputFingerprint = { sha256: string; bytes: number; sourcePath?: string };
export type OutputPublisher = (file: string, content: Buffer | OutputFingerprint, publish: () => void, stagingPath?: string) => void;

export interface ToolContext {
  /** Lifetime of the current tool invocation; never store on the shared context. */
  signal?: AbortSignal;
  config: Config;
  library: LibraryService;
  assembler: ContextAssembler;
  hydrator: HydrationService;
  /** 会话触发来源；缺省构造（buildContext 不传）视为 interactive。 */
  origin: RunOrigin;
  scheduledOutput?: ScheduledOutputContext;
  publishOutput?: OutputPublisher;
  /** 会话内已放行的命令二进制（run_command 审批答 `a` 后加入）。 */
  approvedCommands: Set<string>;
  /**
   * 命令执行审批通道，由桌面会话宿主注入并接收本次工具的取消信号；缺省 undefined →
   * run_command 直接拒绝 —— 执行命令比写文件危险一级，非交互路径不沿用
   * write_file 的"子命令旁路"先例。
   */
  requestCommandApproval?: (command: string, argvPreview: string, signal?: AbortSignal) => Promise<ApprovalAnswer>;
  /** 转换器注册表。批量 ingest / 队列 worker / wiki_ingest 工具都从这里取。 */
  converterRegistry: ConverterRegistry;
  /** 转换结果缓存（按 cacheConverted 决定是 FS 还是 Null 实现）。 */
  converterCache: ConverterCache;
  /**
   * skill 注册表。`skill` 工具据此把 prompt skill 的正文调进上下文。
   * 缺省（未经 BuildContextExtras 注入）时是一个空 registry —— CLI 子命令这种
   * 不需要 skill 的一次性路径零开销。
   */
  skillRegistry: SkillRegistry;
  /**
   * 定时任务服务。仅桌面 engine 注入（它是触发宿主）；缺省 undefined →
   * schedule_* 工具返回「仅桌面可用」。见 src/schedule/service.ts。
   */
  scheduleService?: ScheduleService;
  /**
   * 本轮检索范围（REPL `@`-mention 解析得到）。仅在该轮的 tool 调用里出现：
   * Agent 把它 spread 进一份 per-turn ctx 副本。wiki_query 据此收窄召回。
   * 缺省 undefined → 整库召回（CLI / 旧路径零影响）。
   */
  scope?: QueryScope;
}

export interface ToolDef<P extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  parameters: P;
  /** Native schema, validated by the handler (e.g. MCP). Do not reduce through Zod. */
  jsonSchema?: Record<string, unknown>;
  handler: (args: z.infer<P>, ctx: ToolContext) => Promise<unknown>;
}

export interface BuildContextExtras {
  publishOutput?: OutputPublisher;
  /** Shared Wiki route; never use the chat client for generation. */
  hydrator?: HydrationService;
  /** 宿主注入的额外转换器（priority 默认 100，自然覆盖内置）。 */
  converters?: Converter[];
  /**
   * 已经建好的 registry + cache。如果提供就直接用（用于 REPL/CLI 多处复用同
   * 一份），否则 buildContext 内部会按 config.cacheConverted + extras.converters
   * 现建一份。
   */
  converterRegistry?: ConverterRegistry;
  converterCache?: ConverterCache;
  /**
   * 已建好的 skill 注册表。REPL 在 mount 时 await buildSkillRegistry 后传入；
   * 不传则 buildContext 用一个空 registry 兜底。
   */
  skillRegistry?: SkillRegistry;
  /** 命令执行审批通道（由宿主提供）。见 ToolContext.requestCommandApproval。 */
  requestCommandApproval?: ToolContext['requestCommandApproval'];
  /** 定时任务服务（仅桌面 engine 提供）。见 ToolContext.scheduleService。 */
  scheduleService?: ScheduleService;
  /** 会话触发来源；缺省 'interactive'。见 ToolContext.origin。 */
  origin?: RunOrigin;
  scheduledOutput?: ScheduledOutputContext;
}

export function buildContext(
  config: Config,
  /**
   * 可选传入一个已经构造好的 LibraryService。
   *
   * 默认（不传）会自己 new 一个，用于 CLI 子命令这种"一次调用 → 退出"的场景。
   * REPL 会传入它自己持有的实例，这样 agent 工具的 library 和队列 worker /
   * watcher 的 library 共用同一份 in-memory cache，避免：
   *   - 两个 cache 互不感知（worker put → agent 的 wiki_list 拿不到新条目）
   *   - 两份 index.json 写入互相覆盖
   */
  library?: LibraryService,
  extras: BuildContextExtras = {},
): ToolContext {
  const lib = library ?? new LibraryService(config.wikiRoot, { ignoredDirs: [config.outputDir] });
  const assembler = new ContextAssembler(lib);
  const hydrator = extras.hydrator ?? createHydrationService(config, lib);
  let registry: ConverterRegistry;
  let cache: ConverterCache;
  if (extras.converterRegistry && extras.converterCache) {
    registry = extras.converterRegistry;
    cache = extras.converterCache;
  } else {
    const built = buildConverterPipeline({
      wikiRoot: config.wikiRoot,
      cacheConverted: config.cacheConverted,
      extras: extras.converters,
    });
    registry = extras.converterRegistry ?? built.registry;
    cache = extras.converterCache ?? built.cache;
  }
  return {
    config,
    library: lib,
    assembler,
    hydrator,
    origin: extras.origin ?? 'interactive',
    scheduledOutput: extras.scheduledOutput,
    publishOutput: extras.publishOutput,
    approvedCommands: new Set(),
    requestCommandApproval: extras.requestCommandApproval,
    converterRegistry: registry,
    converterCache: cache,
    skillRegistry: extras.skillRegistry ?? new SkillRegistry(),
    scheduleService: extras.scheduleService,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolDef = ToolDef<any>;

export const ALL_TOOLS: AnyToolDef[] = [
  readFileTool,
  writeFileTool,
  listDirTool,
  wikiIngestTool,
  wikiGetTool,
  wikiQueryTool,
  wikiGrepTool,
  wikiListTool,
  wikiReadSourceTool,
  wikiQueueAddTool,
  wikiQueueStatusTool,
];

/** Inspect Zod 3 definitions, not instanceof: desktop has its own Zod copy. */
function acceptsUndefined(schema: z.ZodTypeAny): boolean {
  const def = schema._def;
  switch (def.typeName) {
    case 'ZodOptional': case 'ZodDefault': case 'ZodAny': case 'ZodUnknown': return true;
    case 'ZodNullable': return acceptsUndefined(def.innerType);
    case 'ZodUnion': return def.options.some(acceptsUndefined);
    default: return false;
  }
}

function zodToJsonSchema(schema: z.ZodTypeAny, location: string): Record<string, unknown> {
  const def = schema._def;
  const unsupported = (detail = String(def.typeName)) => {
    throw new Error(`Unsupported tool parameter schema at ${location}: ${detail}. Supply an explicit JSON Schema with runtime validation.`);
  };
  if (def.coerce) unsupported('coercion');
  let result: Record<string, unknown>;
  switch (def.typeName) {
    case 'ZodString': {
      result = { type: 'string' };
      const patterns: string[] = [];
      for (const check of def.checks) {
        switch (check.kind) {
          case 'min': result.minLength = Math.max(Number(result.minLength ?? 0), check.value); break;
          case 'max': result.maxLength = Math.min(Number(result.maxLength ?? Infinity), check.value); break;
          case 'length':
            result.minLength = Math.max(Number(result.minLength ?? 0), check.value);
            result.maxLength = Math.min(Number(result.maxLength ?? Infinity), check.value); break;
          case 'regex':
            if (check.regex.flags) unsupported('regular-expression flags');
            patterns.push(check.regex.source); break;
          case 'url': result.format = 'uri'; break;
          default: unsupported(`string ${check.kind}`);
        }
      }
      if (patterns.length === 1) result.pattern = patterns[0];
      if (patterns.length > 1) result.allOf = patterns.map(pattern => ({ pattern }));
      break;
    }
    case 'ZodNumber': {
      result = { type: 'number' };
      for (const check of def.checks) {
        if (check.kind === 'int') result.type = 'integer';
        else if (check.kind === 'min' || check.kind === 'max') {
          if (!Number.isFinite(check.value)) unsupported('non-finite bound');
          const key = check.kind === 'min' ? check.inclusive ? 'minimum' : 'exclusiveMinimum' : check.inclusive ? 'maximum' : 'exclusiveMaximum';
          result[key] = check.kind === 'min' ? Math.max(Number(result[key] ?? -Infinity), check.value)
            : Math.min(Number(result[key] ?? Infinity), check.value);
        } else if (check.kind === 'multipleOf') {
          if (!Number.isFinite(check.value) || check.value <= 0) unsupported('non-positive or non-finite multipleOf');
          const constraints = (result.allOf ??= []) as Record<string, unknown>[];
          constraints.push({ multipleOf: check.value });
        } else if (check.kind !== 'finite') unsupported(`number ${check.kind}`);
      }
      break;
    }
    case 'ZodBoolean': result = { type: 'boolean' }; break;
    case 'ZodNull': result = { type: 'null' }; break;
    case 'ZodAny': case 'ZodUnknown': result = {}; break; // Intentional unrestricted JSON.
    case 'ZodLiteral':
      if (def.value !== null && !['string', 'number', 'boolean'].includes(typeof def.value) || typeof def.value === 'number' && !Number.isFinite(def.value)) unsupported('non-JSON literal');
      result = { const: def.value }; break;
    case 'ZodEnum': result = { type: 'string', enum: def.values }; break;
    case 'ZodOptional': case 'ZodDefault':
      // Defaults apply when the handler parses input; never run a default factory here.
      result = zodToJsonSchema(def.innerType, location); break;
    case 'ZodNullable': result = { anyOf: [zodToJsonSchema(def.innerType, location), { type: 'null' }] }; break;
    case 'ZodUnion': case 'ZodDiscriminatedUnion':
      result = { anyOf: def.options.map((option: z.ZodTypeAny, i: number) => zodToJsonSchema(option, `${location}[${i}]`)) }; break;
    case 'ZodArray':
      result = { type: 'array', items: zodToJsonSchema(def.type, `${location}[]`) };
      if (def.minLength) result.minItems = def.minLength.value;
      if (def.maxLength) result.maxItems = def.maxLength.value;
      if (def.exactLength) {
        result.minItems = Math.max(Number(result.minItems ?? 0), def.exactLength.value);
        result.maxItems = Math.min(Number(result.maxItems ?? Infinity), def.exactLength.value);
      }
      break;
    case 'ZodRecord': {
      result = { type: 'object', additionalProperties: zodToJsonSchema(def.valueType, `${location}.*`) };
      const keys = zodToJsonSchema(def.keyType, `${location}.<key>`);
      if (Object.keys(keys).some(key => key !== 'type') || keys.type !== 'string') result.propertyNames = keys;
      break;
    }
    case 'ZodObject': {
      const shape = def.shape() as Record<string, z.ZodTypeAny>;
      const properties: Record<string, unknown> = Object.create(null);
      const required: string[] = [];
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = zodToJsonSchema(value, `${location}.${key}`);
        if (!acceptsUndefined(value)) required.push(key);
      }
      result = { type: 'object', properties, required,
        additionalProperties: def.catchall?._def.typeName !== 'ZodNever'
          ? zodToJsonSchema(def.catchall, `${location}.*`) : def.unknownKeys === 'passthrough' };
      break;
    }
    default: return unsupported();
  }
  return schema.description === undefined ? result : { ...result, description: schema.description };
}

/**
 * 把工具列表转成 OpenAI Chat Completions API 期待的 tool 描述结构。
 *
 * 不传参数 → 使用内置 ALL_TOOLS。Agent 在合并 `extraTools` 时显式传入
 * 合并后的列表，让宿主追加的工具一起被喂给 LLM。
 */
export function toolsForOpenAI(tools: AnyToolDef[] = ALL_TOOLS) {
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.jsonSchema ?? zodToJsonSchema(t.parameters, `${t.name}.parameters`),
    },
  }));
}

export const TOOL_REGISTRY: Map<string, AnyToolDef> = new Map(ALL_TOOLS.map((t) => [t.name, t]));
