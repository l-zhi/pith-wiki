import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readConfigSnapshot } from '../configFile.js';
import { resolveConfigSecret } from '../config.js';
import { WeReadError } from './weread.js';

export const WeReadCapabilitySchema = z.enum(['shelf', 'notes', 'stats']);
export type WeReadCapability = z.infer<typeof WeReadCapabilitySchema>;
export const WeReadConnectionSchema = z.object({
  accountId: z.string().uuid(), label: z.string().trim().min(1).max(100), enabled: z.boolean(),
  capabilities: z.array(WeReadCapabilitySchema).min(1).max(3),
  keyHash: z.string().regex(/^[a-f0-9]{64}$/), testedAt: z.string().datetime(),
}).strict();
export const weReadKeyHash = (key: string) => createHash('sha256').update(key).digest('hex');

export function readWeReadConnection(file?: string) {
  try {
    const snapshot = readConfigSnapshot(file);
    const records = z.array(WeReadConnectionSchema).max(100).parse(snapshot.data.wereadConnections ?? []);
    if (new Set(records.map(r => r.accountId)).size !== records.length || records.slice(1).some(r => r.enabled)) throw new Error('invalid bindings');
    const record = records[0];
    const key = resolveConfigSecret('WEREAD_API_KEY', snapshot.data.secrets);
    return { snapshot, record, records, key };
  } catch { throw new WeReadError('configuration'); }
}

const endpoints: Record<string, WeReadCapability> = {
  '/shelf/sync': 'shelf', '/store/search': 'shelf', '/book/info': 'shelf', '/book/chapterinfo': 'shelf',
  '/book/readprogress': 'shelf', '/store/recommend': 'shelf', '/review/list': 'shelf',
  '/user/notebooks': 'notes', '/book/bookmarklist': 'notes', '/review/list/mine': 'notes',
  '/book/bestbookmarks': 'notes', '/book/underlines': 'notes', '/book/readreviews': 'notes', '/review/single': 'notes',
  '/readdata/detail': 'stats',
};
export function weReadCapability(api: string): WeReadCapability | 'discovery' {
  if (api === '/_list') return 'discovery';
  if (!Object.hasOwn(endpoints, api)) throw new WeReadError('scope_denied');
  return endpoints[api];
}

/** Shared by desktop and the legacy MCP subprocess. Poll only while a request is active,
 * so disconnect/config changes abort already-dispatched reads too; never use stale startup env.
 */
export function beginWeReadAccess(capability: WeReadCapability | 'discovery', options: {
  file?: string; signal?: AbortSignal; requireConnection?: boolean;
} = {}) {
  const initial = readWeReadConnection(options.file);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
  const binding = JSON.stringify(initial.record);
  let failure: WeReadError | undefined;
  const check = () => {
    if (failure) throw failure;
    if (signal.aborted) throw new WeReadError('cancelled');
    const current = readWeReadConnection(options.file);
    if (!current.key) throw new WeReadError('missing_key');
    if (current.record) {
      if (!current.record.enabled) throw new WeReadError('disabled');
      if (current.record.keyHash !== weReadKeyHash(current.key)) throw new WeReadError('credential_changed');
      if (capability !== 'discovery' && !current.record.capabilities.includes(capability)) throw new WeReadError('scope_denied');
    } else if (options.requireConnection) throw new WeReadError('disabled');
    if (JSON.stringify(current.record) !== binding || current.key !== initial.key) throw new WeReadError('credential_changed');
  };
  check();
  const timer = setInterval(() => {
    try { check(); }
    catch (error) { failure = error instanceof WeReadError ? error : new WeReadError('configuration'); controller.abort(); }
  }, 100);
  timer.unref();
  return { key: initial.key!, signal, check, close: () => { clearInterval(timer); controller.abort(); } };
}
