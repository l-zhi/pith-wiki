import { randomUUID } from 'node:crypto';
import { LarkClient, LarkError, type LarkCommand, type LarkCommandResult } from './lark.js';
import { beginLarkAccess, readLarkConnection } from './larkAccess.js';
import { inspectImportedLarkSource } from './larkImport.js';
import { SourceImportError } from '../wiki/sourceImport.js';
import { SourceAccessReceiptSchema } from '../wiki/sourceAccess.js';
import type { QueueStore } from '../wiki/queue/store.js';

/** Check an already imported object under its original user identity, then save
 * just the explicit permission result on that job. Errors are never denials or
 * grants. Hosts must enable all local access boundaries before exposing this. */
export async function checkImportedLarkPermission(options: {
  wikiRoot: string; queue: QueueStore; jobId: string; cwd: string; file?: string; signal?: AbortSignal;
  assertCurrent: () => void; env?: NodeJS.ProcessEnv; execute?: (command: LarkCommand) => Promise<LarkCommandResult>;
}) {
  options.assertCurrent(); options.signal?.throwIfAborted();
  const initial = options.queue.load().jobs[options.jobId];
  if (!initial?.file || initial.scheduled || initial.wikiVersion) throw new SourceImportError('not_imported');
  const source = inspectImportedLarkSource(options.wikiRoot, initial.file);
  // A retained Wiki-node import still identifies the underlying document. This
  // checks permission only, without resolving an alias or fetching remote content.
  const record = readLarkConnection(options.file).record;
  const gate = beginLarkAccess(record?.capabilities.includes('documents') ? 'documents' : 'wiki', options);
  const client = new LarkClient({ cwd: options.cwd, env: options.env, profile: gate.record.profile, assertCurrent: gate.check }, options.execute);
  try {
    if (source.identity.appId !== gate.record.appId || source.identity.brand !== gate.record.brand || source.identity.openId !== gate.record.openId)
      throw new LarkError('identity_changed');
    const oldReceipt = initial.pithSourceAccess;
    if (oldReceipt !== undefined) {
      const parsed = SourceAccessReceiptSchema.safeParse(oldReceipt);
      if (!parsed.success || parsed.data.binding !== source.binding || parsed.data.documentId !== source.documentId)
        throw new SourceImportError('invalid_access_receipt');
    }
    const check = () => { gate.check(); options.assertCurrent(); options.signal?.throwIfAborted(); };
    check();
    const permission = await client.viewPermission(gate.record, source.documentId, gate.signal);
    check();
    const receipt = SourceAccessReceiptSchema.parse({ format: 'pith-source-access', version: 1, provider: 'lark',
      binding: source.binding, documentId: source.documentId, state: permission.auth_result ? 'allowed' : 'denied',
      checkedAt: new Date().toISOString(), observationId: randomUUID() });
    options.queue.mutate(state => {
      check();
      const current = state.jobs[options.jobId];
      if (!current || current.id !== initial.id || current.file !== source.file || current.scheduled || current.wikiVersion ||
          JSON.stringify(current.pithSourceAccess) !== JSON.stringify(oldReceipt) ||
          Object.values(state.jobs).filter(job => job.file === source.file).length !== 1)
        throw new SourceImportError('permission_conflict');
      const latest = inspectImportedLarkSource(options.wikiRoot, source.file);
      if (latest.sourceHash !== source.sourceHash) throw new SourceImportError('source_changed');
      current.pithSourceAccess = receipt;
      check();
    });
    return { ...permission, jobId: initial.id, checkedAt: receipt.checkedAt };
  } finally { client.close(); gate.close(); }
}
