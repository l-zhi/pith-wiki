import path from 'node:path';
import type { SourceReference } from '@core/wiki/sourceAccess.js';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => typeof value === 'string' ? value : undefined;
const parse = (value: unknown): unknown => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return undefined; } };
const wikiTools = new Set(['wiki_get', 'wiki_read_source', 'wiki_list', 'wiki_query', 'wiki_grep']);

/** Successful actual write destinations only. Arguments and assistant prose are
 * not receipts, and repeated call IDs cannot manufacture a pairing. */
export function sessionWrittenFiles(messages: readonly unknown[]): { files: string[]; unverifiable: boolean } {
  const pending = new Map<string, string | null>(), files = new Set<string>();
  let unverifiable = false;
  for (const raw of messages) {
    if (!object(raw)) continue;
    if (raw.role === 'user') pending.clear();
    if (raw.role === 'assistant' && Array.isArray(raw.tool_calls)) {
      for (const call of raw.tool_calls) if (object(call) && typeof call.id === 'string' && object(call.function)) {
        const name = text(call.function.name) ?? '';
        if (pending.has(call.id)) {
          if (name === 'write_file' || pending.get(call.id) === 'write_file') unverifiable = true;
          pending.set(call.id, null);
        } else pending.set(call.id, name);
      }
    }
    if (raw.role !== 'tool' || typeof raw.tool_call_id !== 'string') continue;
    const name = pending.get(raw.tool_call_id); pending.delete(raw.tool_call_id);
    if (name !== 'write_file' || raw.isError === true) continue;
    const receipt = parse(raw.content);
    if (object(receipt) && receipt.ok === false) continue;
    if (!object(receipt) || receipt.ok !== true || typeof receipt.path !== 'string' ||
        !path.isAbsolute(receipt.path) || receipt.path.includes('\0')) unverifiable = true;
    else files.add(receipt.path);
  }
  return { files: [...files], unverifiable };
}

function* reference(value: unknown, workspaceRoot: string): Generator<SourceReference> {
  if (!object(value)) return;
  yield { id: text(value.id), collection: text(value.collection), wikiPath: text(value.wiki_path) ?? text(value.wikiPath),
    sourceJobId: text(value.source_job_id) ?? text(value.sourceJobId) };
  for (const file of [value.source_path, value.cache_path]) if (typeof file === 'string' && file) yield { path: path.resolve(workspaceRoot, file) };
  if (object(value.source)) {
    const source = value.source;
    for (const file of [source.type === 'file' ? source.value : undefined, source.cachePath,
      object(source.original) ? source.original.cachePath : undefined])
      if (typeof file === 'string' && file) yield { path: path.resolve(workspaceRoot, file) };
  }
}

/** Read-only provenance from canonical messages. No prose substring matching,
 * rewriting, model interpretation, or new persistent history/source table. */
export function* sessionSourceReferences(messages: readonly unknown[], workspaceRoot: string): Generator<SourceReference> {
  const calls = new Map<string, { name: string; args: unknown }>();
  for (const raw of messages) {
    if (!object(raw)) continue;
    if (raw.role === 'assistant' && Array.isArray(raw.tool_calls)) {
      for (const call of raw.tool_calls) if (object(call) && typeof call.id === 'string' && object(call.function) && typeof call.function.name === 'string')
        calls.set(call.id, { name: call.function.name, args: parse(call.function.arguments) });
    }
    // Only the generated scope preamble has this prefix. Ordinary user text,
    // assistant guesses and failed tool requests are not source provenance.
    if (raw.role === 'user' && typeof raw.content === 'string' && raw.content.startsWith('[Scoped context for this question — ')) {
      for (const match of raw.content.matchAll(/^## [^\n]* \(([^()\n]+)\)\n(?:wiki_path: ([^\n]+))?/gm)) {
        const wikiPath = match[2]?.split(' · ')[0];
        yield wikiPath ? { wikiPath } : { id: match[1] };
      }
    }
    if (raw.role !== 'tool' || raw.isError === true || typeof raw.tool_call_id !== 'string') continue;
    const call = calls.get(raw.tool_call_id);
    if (!call || !wikiTools.has(call.name) && call.name !== 'read_file') continue;
    const result = parse(raw.content);
    if (object(result) && result.ok === false) continue;
    const args = object(call.args) ? call.args : {};
    if (call.name === 'read_file') {
      const file = object(result) ? text(result.path) ?? text(args.path) : text(args.path);
      if (file) yield { path: path.resolve(workspaceRoot, file) };
      else throw new Error('此历史的文件读取来源无法核验，请新建会话；原记录已保留。');
      continue;
    }
    if (call.name === 'wiki_get' || call.name === 'wiki_read_source') yield* reference(args, workspaceRoot);
    if (!object(result)) throw new Error('此历史的资料回执无法核验，请新建会话；原记录已保留。');
    yield* reference(result, workspaceRoot);
    yield* reference(result.entry, workspaceRoot);
    for (const list of [result.references, result.items]) if (Array.isArray(list))
      for (const item of list) yield* reference(item, workspaceRoot);
    // Old wiki_query receipts predate physical references. Retain conservative
    // slug checks only when the precise list is absent, not alongside it.
    if (!Array.isArray(result.references)) {
      const ids = result.referenced_entries ?? result.referencedEntries;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') yield { id };
    }
  }
}
