import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseFrontmatter, stringifyFrontmatter } from '../frontmatter.js';
import { commitImportedSource, importedSourceFile, readImportedSource, SourceImportError, type SourceImportResult } from '../wiki/sourceImport.js';
import { realPathClimbing } from '../tools/safety.js';
import type { LibraryService } from '../wiki/library.js';
import type { QueueStore } from '../wiki/queue/store.js';
import { LarkClient, LarkError, larkDocumentReference, type LarkDocument, type LarkIdentity, type LarkCommand, type LarkCommandResult } from './lark.js';
import { beginLarkAccess, larkDocumentCapability } from './larkAccess.js';

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/);
const identitySchema = z.object({ appId: token, brand: z.enum(['feishu', 'lark']), openId: token });
const snapshotSchema = z.object({ format: z.literal('pith-lark-document'), version: z.literal(1), identity: identitySchema, documentId: token });
const binding = (identity: LarkIdentity) => createHash('sha256').update(JSON.stringify([identity.brand, identity.appId, identity.openId])).digest('hex');

/** Inspect only our account/object-bound imported snapshot, never an arbitrary
 * queue path or a legacy Wiki guessed from its title. No source bytes are changed. */
export function inspectImportedLarkSource(wikiRoot: string, file: string) {
  const root = fs.realpathSync(wikiRoot), absolute = path.resolve(file);
  const relative = path.relative(root, absolute).split(path.sep).join('/');
  const safe = () => {
    if (!/^\.sources\/lark\/[a-f0-9]{64}\/[a-f0-9]{64}\.md$/.test(relative) || realPathClimbing(absolute) !== absolute)
      throw new SourceImportError('invalid_source');
  };
  safe();
  const raw = readImportedSource(absolute, text => {
    const stored = snapshotSchema.safeParse(parseFrontmatter(text).data);
    return stored.success && importedSourceFile(root, 'lark', binding(stored.data.identity), stored.data.documentId) === absolute;
  });
  safe();
  if (raw === undefined) throw new SourceImportError('missing_source');
  const stored = snapshotSchema.parse(parseFrontmatter(raw).data);
  return { file: absolute, identity: stored.identity, documentId: stored.documentId, binding: binding(stored.identity),
    sourceHash: createHash('sha256').update(raw).digest('hex') };
}
// Stable object order without altering Markdown, reference keys or array ordering.
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([k, v]) => [k, stable(v)]));
  return value;
}
export function renderLarkSource(identity: LarkIdentity, document: LarkDocument) {
  identitySchema.parse(identity); token.parse(document.document_id);
  return stringifyFrontmatter(document.content, { format: 'pith-lark-document', version: 1, identity: identitySchema.parse(identity),
    documentId: document.document_id, original: stable(document) });
}
export function importLarkDocument(options: {
  identity: LarkIdentity; document: LarkDocument; reference: string; collection: string; library: LibraryService; queue: QueueStore;
  assertCurrent: () => void; reuseWikiPath?: string; processing?: 'source' | 'wiki';
}): SourceImportResult {
  const { identity, document, library } = options; const source = larkDocumentReference(options.reference);
  identitySchema.parse(identity);
  if (source.kind === 'docx' && source.token !== document.document_id) throw new LarkError('invalid_response');
  const content = renderLarkSource(identity, document); options.assertCurrent();
  const title = /^#\s+(.+)$/m.exec(document.content)?.[1]?.trim();
  return commitImportedSource({ ...options, namespace: 'lark', binding: binding(identity), sourceId: document.document_id, content, title,
    validStored: raw => {
      const stored = snapshotSchema.safeParse(parseFrontmatter(raw).data);
      return stored.success && binding(stored.data.identity) === binding(identity) && stored.data.documentId === document.document_id;
    },
    legacyCandidates: () => {
      library.refreshIfStale();
      return library.list().filter(entry => {
        if (entry.source.type === 'file' && entry.source.value) {
          const relative = path.relative(fs.realpathSync(library.getWikiRoot()), path.resolve(entry.source.value)).split(path.sep).join('/');
          if (/^\.sources\/lark\/[a-f0-9]{64}\/[a-f0-9]{64}\.md$/.test(relative)) return false;
        }
        if (entry.source.type === 'url' && entry.source.value) {
          try { const old = larkDocumentReference(entry.source.value);
            if ((old.kind === 'docx' && old.token === document.document_id) || (old.kind === source.kind && old.token === source.token)) return true;
          } catch { /* Another source type. */ }
        }
        return !!title && entry.title.trim() === title;
      });
    } });
}
export type LarkImportBatch = { items: (SourceImportResult & { reference: string; documentId: string })[]; remaining: string[]; error?: string };

/** Refresh each selected document under the saved identity, then publish a complete
 * snapshot and queue record. Failed/cancelled items stay in remaining; retries reuse commits. */
export async function importLarkSelection(options: {
  cwd: string; file?: string; selected: string[]; collection: string; library: LibraryService; queue: QueueStore;
  signal?: AbortSignal; assertCurrent: () => void; reuseWikiPaths?: Record<string, string>; processing?: 'source' | 'wiki';
  env?: NodeJS.ProcessEnv; execute?: (command: LarkCommand) => Promise<LarkCommandResult>;
}): Promise<LarkImportBatch> {
  const selected = z.array(z.string().min(1).max(4096)).min(1).max(50).parse(options.selected);
  z.enum(['source', 'wiki']).optional().parse(options.processing);
  if (new Set(selected).size !== selected.length) throw new LarkError('invalid_input');
  const signal = AbortSignal.any([AbortSignal.timeout(600_000), ...(options.signal ? [options.signal] : [])]);
  const result: LarkImportBatch = { items: [], remaining: [...selected] };
  try {
    for (const reference of selected) {
      signal.throwIfAborted(); options.assertCurrent();
      const gate = beginLarkAccess(larkDocumentCapability(reference), { file: options.file, signal });
      const client = new LarkClient({ cwd: options.cwd, env: options.env, profile: gate.record.profile, assertCurrent: gate.check }, options.execute);
      try {
        const document = await client.document(gate.record, reference, gate.signal);
        const check = () => { gate.check(); signal.throwIfAborted(); options.assertCurrent(); };
        check();
        const item = { ...importLarkDocument({ ...options, identity: gate.record, document, reference, assertCurrent: check,
          reuseWikiPath: options.reuseWikiPaths?.[reference] }), reference, documentId: document.document_id };
        result.items.push(item);
        if (item.status !== 'needs_review') result.remaining = result.remaining.filter(r => r !== reference);
      } finally { client.close(); gate.close(); }
    }
  } catch (error) {
    result.error = signal.aborted ? signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled' :
      error instanceof LarkError || error instanceof SourceImportError ? error.code : 'commit_failed';
  }
  return result;
}
