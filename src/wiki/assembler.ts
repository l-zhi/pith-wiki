import type { LibraryService } from './library.js';
import type { Entry } from './types.js';
import { scoreEntry, tokenize } from './scoring.js';

interface Scored {
  entry: Entry;
  score: number;
}

/** wiki_query 工具返回给模型的"被引用条目"摘要：让模型看见 source 路径，
 *  能直接判断"要不要 read_file 读原文"。 */
export interface ReferencedEntry {
  id: string;
  wikiPath?: string;
  title: string;
  collection: string;
  /**
   * 原始来源信息。
   *   - type='file' + value=绝对路径：模型可调 wiki_read_source(id) 或 read_file(value) 读原文
   *   - type='url' + value：原始 URL（不会自动 fetch，仅信息）
   *   - type='inline' / 'unknown'：没有更原始的源
   */
  source: { type: string; value?: string };
}

export interface QueryResult {
  /** 拼好的 markdown context block，可直接喂给模型。 */
  context: string;
  /** 被纳入 context 的 entry id 列表（保持 v0 兼容；CLI / 测试都用这个）。 */
  referencedEntries: string[];
  /**
   * 同 referencedEntries 顺序对齐，但每条带 title / collection / source。
   * wiki_query 工具把这块返回给模型，让 LLM 直接看到原始来源路径，
   * 自行判断要不要 read_file / wiki_read_source 读原文。
   */
  references: ReferencedEntry[];
}

/** 子文件夹范围：集合内某个 subpath 前缀（`<wikiRoot>/<collection>/<subpath>/…`）。 */
export interface FolderScope {
  collection: string;
  /** POSIX 相对前缀，无首尾斜杠；命中该目录本身及其所有子目录。 */
  subpath: string;
}

/**
 * 本轮检索范围（来自 `@`-mention）。
 *   - collections：硬过滤——候选池与链接扩展都只在这些集合内（整个集合）
 *   - folders    ：硬过滤——收窄到集合内某个 subpath 前缀（子文件夹粒度）
 *   - entryIds   ：钉死——这些条目强制注入（即使打分 0 / 不在过滤内），且排在最前
 * wikiPaths / sourceJobIds 为具体资料范围，与 collections / folders 取并集。
 * 只有旧 entryIds 时沿用原 pin 语义；没有任何选择 / 未传 → 整库召回。
 */
export interface QueryScope {
  collections?: string[];
  folders?: FolderScope[];
  entryIds?: string[];
  /** Exact desktop selections; unlike legacy slug pins these constrain recall. */
  wikiPaths?: string[];
  sourceJobIds?: string[];
}

/** 条目是否落在某个子文件夹前缀内（目录本身或其子孙）。 */
function underFolder(entry: { collection: string; subpath?: string }, f: FolderScope): boolean {
  if (entry.collection !== f.collection) return false;
  const sp = entry.subpath ?? '';
  return sp === f.subpath || sp.startsWith(f.subpath + '/');
}

const TOKEN_CHARS = 4;


export class ContextAssembler {
  constructor(private readonly library: LibraryService) {}

  query(text: string, maxTokens = 4000, scope?: QueryScope): QueryResult {
    const budgetChars = Math.floor(maxTokens * TOKEN_CHARS * 0.7);
    if (!Number.isFinite(budgetChars) || budgetChars <= 0) {
      return { context: '', referencedEntries: [], references: [] };
    }
    const queryTokens = new Set(tokenize(text));
    const pinnedIds = scope?.entryIds ?? [];
    const pinnedPaths = new Set(scope?.wikiPaths ?? []);
    const collSet =
      scope?.collections && scope.collections.length > 0 ? new Set(scope.collections) : null;
    const folders = scope?.folders ?? [];
    const hasScope = collSet !== null || folders.length > 0 || pinnedPaths.size > 0 || !!scope?.sourceJobIds?.length;
    // 集合 scope ∪ 子文件夹 scope 的硬过滤谓词。
    const inScope = (e: { collection: string; subpath?: string; wikiPath?: string }): boolean =>
      !!(e.wikiPath && pinnedPaths.has(e.wikiPath)) || (collSet?.has(e.collection) ?? false) || folders.some((f) => underFolder(e, f));

    // 没有 query token 时通常直接返回空——但若有钉死条目（用户只 @文件 不提问），
    // 仍要把它们渲染出来。
    if (queryTokens.size === 0 && pinnedIds.length === 0 && pinnedPaths.size === 0) {
      return { context: '', referencedEntries: [], references: [] };
    }

    // 候选池：有范围时只取范围内条目，否则全量。
    const all = hasScope ? this.library.list().filter(inScope) : this.library.list();
    const scored: Scored[] = [];
    for (const entry of all) {
      const score = queryTokens.size > 0 ? scoreEntry(entry, queryTokens) : 0;
      if (score > 0) scored.push({ entry, score });
    }

    scored.sort((a, b) => b.score - a.score);
    const seeds = scored.slice(0, 5);

    const linkIndex = this.library.linkIndex();
    const ordered: Entry[] = [];
    const seen = new Set<string>();
    const add = (entry: Entry): void => {
      const key = entry.wikiPath ?? JSON.stringify([entry.collection, entry.subpath, entry.id]);
      if (seen.has(key)) return;
      ordered.push(entry);
      seen.add(key);
    };
    // Ambiguous slug-only pins and links are not resolved to an arbitrary file.
    for (const entry of all) if (entry.wikiPath && pinnedPaths.has(entry.wikiPath)) add(entry);
    for (const id of pinnedIds) {
      const entry = this.library.get(id);
      if (entry) add(entry);
    }
    for (const s of seeds) {
      add(s.entry);
      for (const linkId of linkIndex.get(s.entry.id)?.forward ?? []) {
        const target = this.library.get(linkId);
        if (target && (!hasScope || inScope(target))) add(target);
      }
    }

    const separator = '\n\n---\n\n';
    const parts: string[] = [];
    const referencedIds: string[] = [];
    const references: ReferencedEntry[] = [];
    let used = 0;
    for (const entry of ordered) {
      let block = this.renderEntry(entry);
      const separatorChars = parts.length ? separator.length : 0;
      const remaining = budgetChars - used - separatorChars;
      if (block.length > remaining) {
        if (parts.length) break;
        const notice = '\n\n[内容已截断，请使用 wiki_get 按需读取。]';
        const suffix = remaining >= notice.length ? notice : '…';
        let end = remaining - suffix.length;
        // Do not split a surrogate pair at the clipping boundary.
        if (end > 0 && /[\uD800-\uDBFF]/.test(block[end - 1])) end--;
        block = block.slice(0, end) + suffix;
      }
      parts.push(block);
      referencedIds.push(entry.id);
      references.push({
        id: entry.id,
        wikiPath: entry.wikiPath,
        title: entry.title,
        collection: entry.collection,
        source: {
          type: entry.source.type,
          ...(entry.source.value ? { value: entry.source.value } : {}),
        },
      });
      used += separatorChars + block.length;
      if (used >= budgetChars) break;
    }

    return {
      context: parts.join(separator),
      referencedEntries: referencedIds,
      references,
    };
  }

  private renderEntry(entry: Entry): string {
    const tagLine = entry.tags.length ? `tags: ${entry.tags.join(', ')}` : '';
    const linkLine = entry.links.length ? `links: ${entry.links.join(', ')}` : '';
    const location = entry.wikiPath ? `wiki_path: ${entry.wikiPath}` : '';
    const meta = [location, tagLine, linkLine].filter(Boolean).join(' · ');
    const header = `## ${entry.title} (${entry.id})`;
    return [header, meta, entry.summary, '', entry.content].filter(Boolean).join('\n');
  }
}
