import { z } from 'zod';
import { readEntrySource } from '../wiki/sourceRead.js';
import { readSourceDocument } from '../wiki/sourceDocuments.js';
import { resolveRetrievalScope, inRetrievalScope, sourceSafety, toolSourceDocuments } from './wikiSources.js';
import type { ToolContext, ToolDef } from './index.js';
import type { Entry } from '../wiki/types.js';

const params = z.object({
  /**
   * 要查找的字面串 / 正则数组。pattern 之间是 **OR** 语义：一条命中即算该行命中。
   *
   * 对"同一内容有多种写法"的固定值（日期、标识符、缩写），请把所有可能的写法
   * 一次性列进来，让一次调用扫完——不要分多轮 grep。例如要找 2026-06-04，
   * 传 ["2026-06-04", "2026/06/04", "06/04/2026", "2026年6月4日", "June 4"]，
   * 或用 regex:true 传一条覆盖式正则。
   */
  patterns: z.array(z.string()).describe('Literal substrings (OR). List all surface forms of fixed values like dates/IDs.'),
  /** true → 把每个 pattern 当正则编译；false（默认）→ 当字面子串。编译失败的正则会整体报错。 */
  regex: z.boolean().default(false),
  /** 大小写不敏感（默认 true）。 */
  ignore_case: z.boolean().default(true),
  /** 限定 collection（不传 = 全库）。 */
  collection: z.string().optional(),
  /** 每条 entry 最多回多少命中行；默认 5。 */
  max_matches_per_entry: z.number().int().positive().max(50).default(5),
  /** 最多回多少条命中的 entry；默认 50。 */
  max_entries: z.number().int().positive().max(200).default(50),
});

/** 单个 pattern 编译成一个 (text) => boolean 测试器。literal 走 includes，regex 走 RegExp。 */
type Matcher = { pattern: string; test: (text: string) => boolean };

function buildMatchers(
  patterns: string[],
  regex: boolean,
  ignoreCase: boolean,
): { matchers: Matcher[]; error?: string } {
  const matchers: Matcher[] = [];
  for (const p of patterns) {
    if (regex) {
      let re: RegExp;
      try {
        re = new RegExp(p, ignoreCase ? 'i' : '');
      } catch (err) {
        return { matchers: [], error: `Invalid regex ${JSON.stringify(p)}: ${(err as Error).message}` };
      }
      matchers.push({ pattern: p, test: (text) => re.test(text) });
    } else {
      const needle = ignoreCase ? p.toLowerCase() : p;
      matchers.push({
        pattern: p,
        test: (text) => (ignoreCase ? text.toLowerCase() : text).includes(needle),
      });
    }
  }
  return { matchers };
}

/** 第一个命中该行的 pattern；都不中返回 null。 */
function firstHit(text: string, matchers: Matcher[]): string | null {
  for (const m of matchers) {
    if (m.test(text)) return m.pattern;
  }
  return null;
}

const MAX_LINE_CHARS = 300;

type BodyField = 'content' | 'source';

interface GrepMatch {
  /** body（content / source）命中的 1-based 行号；title/summary/tags 元数据命中为 null。 */
  line: number | null;
  field: BodyField | 'title' | 'summary' | 'tags';
  text: string;
  pattern: string;
}

/**
 * 决定一条 entry 的"正文"从哪取：
 *   - source.type==='file' 且能读到原文 → 读 `cachePath ?? value`（markdown 笔记落 value，
 *     PDF/EML/HTML 落 cachePath 的 sidecar），field='source'，行号是原文行号。
 *   - 否则（url/inline、二进制无 sidecar、越界沙箱、缺失、读失败）→ 回退内存压缩 content，
 *     field='content'（保证不回退功能）。
 */
function resolveBody(entry: Entry, ctx: ToolContext, maxBytes: number) {
  const source = readEntrySource(entry, sourceSafety(ctx), maxBytes);
  return { text: source.available ? source.text : entry.content,
    field: source.available ? 'source' as const : 'content' as const,
    sourcePath: source.available ? entry.source.cachePath ?? entry.source.value : undefined,
    bytesRead: source.bytesRead, truncated: source.truncated,
    unavailable: entry.source.type === 'file' && !source.available };
}

function grepEntry(
  entry: Pick<Entry, 'title' | 'summary' | 'tags'>,
  body: { text: string; field: BodyField },
  matchers: Matcher[],
  maxPerEntry: number,
): GrepMatch[] {
  const hits: GrepMatch[] = [];

  // 元数据字段：始终在内存里搜（便宜、权威），整体作为单行匹配（无行号）。
  const meta: Array<{ field: GrepMatch['field']; text: string }> = [
    { field: 'title', text: entry.title },
    { field: 'summary', text: entry.summary },
    { field: 'tags', text: entry.tags.join(' ') },
  ];
  for (const { field, text } of meta) {
    if (!text) continue;
    const pattern = firstHit(text, matchers);
    if (pattern) {
      hits.push({ line: null, field, text: text.slice(0, MAX_LINE_CHARS), pattern });
      if (hits.length >= maxPerEntry) return hits;
    }
  }

  // 正文（原文 source 或回退的压缩 content）：逐行扫，带 1-based 行号。
  const lines = body.text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const pattern = firstHit(lines[i], matchers);
    if (pattern) {
      hits.push({ line: i + 1, field: body.field, text: lines[i].slice(0, MAX_LINE_CHARS), pattern });
      if (hits.length >= maxPerEntry) break;
    }
  }
  return hits;
}

/**
 * wiki_grep：在条目**原文** + 元数据里做精确子串 / 正则查找，返回命中位置（id + 行号）。
 *
 * 默认搜原文（`source.cachePath ?? source.value`）而非内存里的压缩摘要——hydrate 常把原文
 * 压到 <10%，精确搜压缩体会大量假阴性。markdown 笔记落到原始 .md，PDF/EML/HTML 落到 .cache
 * 里转换出的 .md sidecar。读不到原文的条目（url/inline、二进制无 sidecar、越界沙箱、缺失）
 * 自动回退搜内存 content。每条结果用 `searched` 标明命中的是 'source' 还是 'content'。
 *
 * 与 wiki_query 的分工：query 是 bigram 打分 + 压缩摘要（模糊定向）；grep 是零容错精确匹配
 * （确切标识符 / 原话 / URL / 全量普查）。命中给 id + 行号，模型可据此 wiki_read_source 下钻。
 */
export const wikiGrepTool: ToolDef<typeof params> = {
  name: 'wiki_grep',
  description:
    'Exact substring/regex search across wiki entries — by DEFAULT over each entry\'s ORIGINAL source text (the raw .md, or the converted .md sidecar for PDF/EML/HTML), plus title/summary/tags. This finds verbatim words even when hydration compressed them out of the digest. Falls back to the in-memory compressed body when an entry has no readable file source (url/inline/binary). Use this — NOT wiki_query — when you have an exact literal to find (an identifier like `json_object`, a verbatim phrase, a URL, an error string), or need EVERY entry mentioning something (a census). patterns is OR-combined: for fixed values with multiple surface forms (dates, IDs) list ALL forms in one call (e.g. ["2026-06-04","2026/06/04","2026年6月4日"]) or pass one covering regex with regex:true. Returns matched ids + 1-based line numbers; each item\'s `searched` says whether the original source or the compressed content was matched. Also searches admitted originals with no Wiki, including failed or pending tasks. These have source_job_id instead of a Wiki id; read them with wiki_read_source(source_job_id). Reads are bounded: inspect source_unavailable, source_truncated and source_warning before claiming a complete census. Match line numbers refer to the displayed text, not PDF page numbers.',
  parameters: params,
  handler: async (args, ctx) => {
    if (args.patterns.length === 0) {
      return { ok: false, error: 'patterns is empty — provide at least one substring or regex.' };
    }

    const { matchers, error } = buildMatchers(args.patterns, args.regex, args.ignore_case);
    if (error) return { ok: false, error };

    ctx.signal?.throwIfAborted();
    ctx.library.refreshIfStale();
    const scope = resolveRetrievalScope(ctx);
    const all = ctx.library.list(args.collection).filter(entry => inRetrievalScope(entry, scope));
    // 最新的优先（与 wiki_list 一致：用户更可能记得最近写的）
    all.sort((a, b) => b.updated.localeCompare(a.updated));

    const items: Array<{
      id?: string;
      source_job_id?: string;
      wiki_generated?: false;
      processing?: 'source' | 'wiki';
      status?: string;
      wiki_path?: string;
      title: string;
      collection: string;
      searched: BodyField;
      source: { type: string; value?: string };
      source_path?: string;
      match_count: number;
      matches: GrepMatch[];
    }> = [];
    let totalMatched = 0, sourceUnavailable = 0, sourceTruncated = 0;
    let remaining = 32 * 1024 * 1024;

    for (const entry of all) {
      ctx.signal?.throwIfAborted();
      const body = resolveBody(entry, ctx, Math.min(ctx.config.maxToolPayloadBytes, 2 * 1024 * 1024, remaining));
      remaining -= body.bytesRead;
      if (body.unavailable) sourceUnavailable++;
      if (body.truncated) sourceTruncated++;
      const matches = grepEntry(entry, body, matchers, args.max_matches_per_entry);
      if (matches.length === 0) continue;
      totalMatched++;
      if (items.length < args.max_entries) {
        items.push({
          id: entry.id,
          wiki_path: entry.wikiPath,
          title: entry.title,
          collection: entry.collection,
          searched: body.field,
          source: {
            type: entry.source.type,
            ...(entry.source.value ? { value: entry.source.value } : {}),
          },
          ...(body.sourcePath ? { source_path: body.sourcePath } : {}),
          match_count: matches.length,
          matches,
        });
      }
    }

    const sources = toolSourceDocuments(ctx, args.collection);
    for (const document of sources.documents) {
      ctx.signal?.throwIfAborted();
      const preview = readSourceDocument(document, sourceSafety(ctx), Math.min(ctx.config.maxToolPayloadBytes, 2 * 1024 * 1024, remaining));
      remaining -= preview.bytesRead;
      if (!preview.available) sourceUnavailable++;
      if (preview.truncated) sourceTruncated++;
      const matches = grepEntry({ title: document.title, summary: '', tags: [] },
        { text: preview.text, field: 'source' }, matchers, args.max_matches_per_entry);
      if (!matches.length) continue;
      totalMatched++;
      if (items.length < args.max_entries) items.push({ source_job_id: document.jobId, status: document.status,
        wiki_generated: false, processing: document.processing,
        title: document.title, collection: document.collection, searched: 'source', source: document.source,
        source_path: document.source.cachePath ?? document.source.value, match_count: matches.length, matches });
    }

    return {
      ok: true,
      source_unavailable: sourceUnavailable, source_truncated: sourceTruncated, source_warning: sources.warning,
      mode: args.regex ? 'regex' : 'literal',
      patterns: args.patterns,
      total_matched: totalMatched,
      returned: items.length,
      truncated: totalMatched > items.length,
      items,
    };
  },
};
