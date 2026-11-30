import type { ScopeDTO } from '../shared/protocol.js';
import { toolsForOpenAI, type AnyToolDef, type ToolContext } from '@core/tools/index.js';
import { resolveRetrievalScope } from '@core/tools/wikiSources.js';
import type { PiCoreToolSpec } from './piCoreAgent.js';

/**
 * pith 世界 → pi-agent-core 世界的适配件（路线 A 的宿主装配）。
 *
 * 单独成文件的理由：bootstrap 已经很长，而这两个函数是**接线的核心语义**
 * （工具怎么过去、@-mention 怎么过去），需要被单测和 smoke 脚本直接复用真实实现，
 * 不能靠在别处抄一份等价代码。
 */

/**
 * pith 的 ToolDef（zod 参数 + 返回任意 JSON）→ pi-agent-core 能吃的 PiCoreToolSpec
 * （JSON Schema 参数 + 返回任意 JSON）。
 *
 * 关键点：**execute 里调的是 pith 原来的 handler，ctx 也是原来的那个** —— 于是沙箱
 * （safety.ts 的 realpath 校验）、run_command 的逐 binary 审批、skill 注册表、
 * schedule service 全都原样生效，不需要在 pi 那侧重建任何东西。
 *
 * 参数仍过 zod：pi 用 JSON Schema 做了一遍校验，但 pith 的 handler 拿到的必须是 zod
 * 解析后的值（default 填充、coerce 都在 zod 里）。校验失败按 pith 语义返回错误对象
 * （不 throw）—— 模型据此自我纠正，由 pi 循环继续处理。
 */
export function toToolSpecs(tools: AnyToolDef[], ctx: ToolContext): PiCoreToolSpec[] {
  const declared = toolsForOpenAI(tools);
  return tools.map((def, i) => ({
    name: def.name,
    description: declared[i].function.description ?? '',
    parameters: (declared[i].function.parameters ?? {}) as Record<string, unknown>,
    preserveArguments: !!def.jsonSchema,
    execute: async (args: unknown, signal?: AbortSignal) => {
      let parsed: unknown;
      try {
        parsed = def.parameters.parse(def.jsonSchema ? args : args ?? {});
      } catch (err) {
        return { ok: false, error: `Invalid arguments: ${(err as Error).message}` };
      }
      try {
        signal?.throwIfAborted();
        return await def.handler(parsed as never, { ...ctx, signal });
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    },
  }));
}

/**
 * `@`-mention 的范围钉死：用 scope 预算一段上下文，渲染成一条说明性前置消息。
 * 与工具调用共享同一 ContextAssembler 和范围规则。
 * 返回空串 → 不注入。
 */
export function buildScopePreamble(ctx: ToolContext, question: string, scope: ScopeDTO): string {
  const collections = scope.collections ?? [];
  const folders = scope.folders ?? [];
  const entryIds = scope.entryIds ?? [];
  if (!collections.length && !folders.length && !entryIds.length && !scope.wikiPaths?.length && !scope.sourceJobIds?.length) return '';
  const result = ctx.assembler.query(question, 4000, resolveRetrievalScope(ctx, { collections, folders, entryIds, ...(scope.wikiPaths ? { wikiPaths: scope.wikiPaths } : {}), ...(scope.sourceJobIds ? { sourceJobIds: scope.sourceJobIds } : {}) }));
  if (!result.context && !scope.wikiPaths?.length && !scope.sourceJobIds?.length) return '';
  const hints: string[] = [];
  if (collections.length) hints.push(`collections: ${collections.join(', ')}`);
  if (folders.length) hints.push(`folders: ${folders.map((f) => `${f.collection}/${f.subpath}`).join(', ')}`);
  if (scope.wikiPaths?.length) hints.push(`selected Wiki paths: ${JSON.stringify(scope.wikiPaths)}`);
  if (scope.sourceJobIds?.length) hints.push(`selected source_job_id values: ${JSON.stringify(scope.sourceJobIds)}`);
  if (entryIds.length) hints.push(`pinned entries: ${entryIds.join(', ')}`);
  return (
    `[Scoped context for this question — ${hints.join(' · ')}. ` +
    `Answer primarily from the entries below; use wiki_query (already scoped) only if you need more.]\n\n` +
    (result.context || 'No selected Wiki content is available. Use the scoped wiki_list / wiki_read_source tools for selected originals, or report missing material. Do not broaden the scope or substitute other files.')
  );
}
