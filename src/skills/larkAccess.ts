import { z } from 'zod';
import { readConfigSnapshot } from '../configFile.js';
import { LarkError, LarkProfileSchema, larkDocumentReference, type LarkCapability } from './lark.js';

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/);
export const LarkConnectionSchema = z.object({ profile: LarkProfileSchema, appId: token, brand: z.enum(['feishu', 'lark']),
  openId: token, userName: z.string().max(4096).optional(), enabled: z.boolean(),
  capabilities: z.array(z.enum(['documents', 'wiki'])).min(1).max(2), testedAt: z.string().datetime(),
}).strict();
export function readLarkConnection(file?: string) {
  try {
    const snapshot = readConfigSnapshot(file);
    const record = snapshot.data.larkConnection === undefined ? undefined : LarkConnectionSchema.parse(snapshot.data.larkConnection);
    return { snapshot, record };
  } catch { throw new LarkError('configuration'); }
}
/** A managed connection never falls back to an unrestricted CLI command. */
export function assertUnmanagedLarkCommand(file?: string) {
  if (readLarkConnection(file).record) throw new LarkError('managed_connection');
}
export function larkDocumentCapability(reference: string): LarkCapability {
  return larkDocumentReference(reference).kind === 'wiki' ? 'wiki' : 'documents';
}

/** Read current persisted policy before, during and after a remote operation. Local
 * source/Wiki reads do not use this gate, so disconnect never hides imported copies. */
export function beginLarkAccess(capability: LarkCapability, options: { file?: string; signal?: AbortSignal } = {}) {
  const initial = readLarkConnection(options.file); const binding = JSON.stringify(initial.record);
  const controller = new AbortController(); const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
  let failure: LarkError | undefined;
  const check = () => {
    if (failure) throw failure;
    if (signal.aborted) throw new LarkError('cancelled');
    const current = readLarkConnection(options.file).record;
    if (!current?.enabled) throw new LarkError('disabled');
    if (!current.capabilities.includes(capability)) throw new LarkError('scope_denied');
    if (JSON.stringify(current) !== binding) throw new LarkError('config_changed');
  };
  check();
  const timer = setInterval(() => { try { check(); } catch (error) {
    failure = error instanceof LarkError ? error : new LarkError('configuration'); controller.abort();
  } }, 100); timer.unref();
  return { record: initial.record!, signal, check, close: () => { clearInterval(timer); controller.abort(); } };
}
