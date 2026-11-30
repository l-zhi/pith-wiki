import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { WeReadClient, WeReadError } from '@core/skills/weread.js';
import { beginWeReadAccess, readWeReadConnection, weReadKeyHash, WeReadCapabilitySchema, type WeReadCapability } from '@core/skills/wereadAccess.js';
import { importWeReadSelection } from '@core/skills/wereadImport.js';
import { configRevision, saveConfigSnapshot } from '@core/configFile.js';
import { applyConfigSecrets, previewConfigFile, resolveConfigSecret } from '@core/config.js';
import type { LibraryService } from '@core/wiki/library.js';
import type { QueueStore } from '@core/wiki/queue/store.js';
import type { EngineRequest, WeReadStatusDTO, WeReadTestDTO } from '../shared/protocol.js';

type Test = Extract<EngineRequest, { kind: 'weread.test' }>;
type Import = Extract<EngineRequest, { kind: 'weread.import' }>;
type Receipt = { token: string; operationId: string; revision: string; baseKey?: string; key: string; accountId: string; label: string; replaceKey: boolean; timer: ReturnType<typeof setTimeout> };

/** One desktop owner of temporary reads/tests; account bindings live in the existing config.
 * Historical binding IDs are retained so switching back never manufactures a new source identity.
 */
export class WeReadConnection {
  private closed = false;
  private receipt?: Receipt;
  private active?: { id: string; controller: AbortController; work: Promise<unknown> };
  private cancelled = new Set<string>();
  constructor(private readonly file: string, private readonly library: LibraryService, private readonly queue: QueueStore,
    private readonly assertWritable: () => void, private readonly fetcher: typeof fetch = fetch) {}

  private read(expected?: string) {
    if (this.closed) throw new WeReadError('cancelled');
    const state = readWeReadConnection(this.file);
    if (expected !== undefined && configRevision(state.snapshot) !== expected) throw new WeReadError('config_changed');
    return state;
  }
  status(): WeReadStatusDTO {
    const { snapshot, record, records, key } = this.read();
    return { revision: configRevision(snapshot), keyConfigured: !!key, accountId: record?.accountId, label: record?.label, testedAt: record?.testedAt,
      status: !record ? 'unconfigured' : !record.enabled ? 'disabled' : !key || weReadKeyHash(key) !== record.keyHash ? 'retest' : 'ready',
      capabilities: record?.capabilities ?? [], accounts: records.map(r => ({ accountId: r.accountId, label: r.label })) };
  }
  private clearReceipt() { if (this.receipt) clearTimeout(this.receipt.timer); this.receipt = undefined; }
  private run<T>(id: string, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    z.string().uuid().parse(id);
    if (this.closed || this.cancelled.has(id)) return Promise.reject(new WeReadError('cancelled'));
    if (this.active) return Promise.reject(new WeReadError('busy'));
    const controller = new AbortController();
    const work = Promise.resolve().then(() => { if (controller.signal.aborted) throw new WeReadError('cancelled'); return action(controller.signal); });
    this.active = { id, controller, work };
    void work.then(() => { if (this.active?.work === work) this.active = undefined; }, () => { if (this.active?.work === work) this.active = undefined; });
    return work;
  }
  async cancel(id: string) {
    this.cancelled.add(id);
    if (this.cancelled.size > 128) this.cancelled.delete(this.cancelled.values().next().value!);
    if (this.receipt?.operationId === id) this.clearReceipt();
    if (this.active?.id === id) { this.active.controller.abort(); await this.active.work.catch(() => {}); }
  }
  async close() {
    this.closed = true; this.clearReceipt();
    this.active?.controller.abort(); await this.active?.work.catch(() => {});
  }
  test(req: Test): Promise<WeReadTestDTO> {
    return this.run(req.operationId, async signal => {
      this.clearReceipt();
      const state = this.read(req.expectedRevision);
      const label = z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/).parse(req.label);
      if (req.accountId !== 'new' && !state.records.some(r => r.accountId === req.accountId)) throw new WeReadError('configuration');
      if (req.accountId === 'new' && state.records.length >= 100) throw new WeReadError('configuration');
      const key = req.key?.trim() || state.key;
      if (!key) throw new WeReadError('missing_key');
      const others = state.records.filter(record => record.accountId !== req.accountId);
      if (others.some(record => record.keyHash === weReadKeyHash(key))) throw new WeReadError('key_bound');
      if (others.some(record => record.label === label)) throw new WeReadError('label_used');
      const secrets = { ...(state.snapshot.data.secrets as Record<string, string> | undefined), WEREAD_API_KEY: key };
      if (resolveConfigSecret('WEREAD_API_KEY', secrets) !== key) throw new WeReadError('env_override');
      const check = () => {
        if (signal.aborted || this.closed) throw new WeReadError('cancelled');
        if (this.read(req.expectedRevision).key !== state.key) throw new WeReadError('credential_changed');
      };
      const client = new WeReadClient(() => { check(); return key; }, this.fetcher);
      try { await client.test(signal); check(); }
      finally { client.close(); }
      const token = randomUUID(); const timer = setTimeout(() => this.clearReceipt(), 5 * 60 * 1000); timer.unref();
      this.receipt = { token, operationId: req.operationId, revision: req.expectedRevision, baseKey: state.key, key,
        accountId: req.accountId === 'new' ? randomUUID() : req.accountId, label, replaceKey: !!req.key?.trim(), timer };
      return { token, ...(client.updateAvailable ? { notice: 'update_available' as const } : {}) };
    });
  }
  save(token: string, capabilities: WeReadCapability[]): WeReadStatusDTO {
    const receipt = this.receipt;
    if (!receipt || receipt.token !== token) throw new WeReadError('test_expired');
    const state = this.read(receipt.revision);
    if (state.key !== receipt.baseKey) throw new WeReadError('credential_changed');
    const scopes = [...new Set(z.array(WeReadCapabilitySchema).min(1).max(3).parse(capabilities))];
    const record = { accountId: receipt.accountId, label: receipt.label, enabled: true, capabilities: scopes,
      keyHash: weReadKeyHash(receipt.key), testedAt: new Date().toISOString() };
    const next = { ...state.snapshot.data,
      ...(receipt.replaceKey ? { secrets: { ...(state.snapshot.data.secrets as Record<string, string> | undefined), WEREAD_API_KEY: receipt.key } } : {}),
      wereadConnections: [record, ...state.records.filter(r => r.accountId !== record.accountId).map(r => ({ ...r, enabled: false }))] };
    if (resolveConfigSecret('WEREAD_API_KEY', next.secrets) !== receipt.key) throw new WeReadError('env_override');
    previewConfigFile(next); saveConfigSnapshot(state.snapshot, next); applyConfigSecrets(next.secrets); this.clearReceipt();
    return this.status();
  }
  async setCapabilities(expectedRevision: string, capabilities: WeReadCapability[]): Promise<WeReadStatusDTO> {
    const scopes = [...new Set(z.array(WeReadCapabilitySchema).max(3).parse(capabilities))];
    const state = this.read(expectedRevision);
    if (!state.record) throw new WeReadError('configuration');
    if (!scopes.length) return this.disconnect(expectedRevision);
    // Reuse only the previously verified account/key binding; a replacement key must be tested first.
    if (!state.key || weReadKeyHash(state.key) !== state.record.keyHash) throw new WeReadError('credential_changed');
    this.clearReceipt(); this.active?.controller.abort();
    const next = { ...state.snapshot.data, wereadConnections: [
      { ...state.record, enabled: true, capabilities: scopes }, ...state.records.slice(1).map(record => ({ ...record, enabled: false })),
    ] };
    previewConfigFile(next); saveConfigSnapshot(state.snapshot, next);
    await this.active?.work.catch(() => {});
    return this.status();
  }
  async disconnect(expectedRevision: string): Promise<WeReadStatusDTO> {
    const state = this.read(expectedRevision);
    this.clearReceipt(); this.active?.controller.abort();
    const next = { ...state.snapshot.data, wereadConnections: state.records.map(r => ({ ...r, enabled: false })) };
    previewConfigFile(next); saveConfigSnapshot(state.snapshot, next);
    await this.active?.work.catch(() => {});
    return this.status();
  }
  readData(id: string, revision: string, target: WeReadCapability) {
    WeReadCapabilitySchema.parse(target);
    return this.run(id, async signal => {
      this.read(revision);
      const gate = beginWeReadAccess(target, { file: this.file, signal, requireConnection: true });
      const client = new WeReadClient(() => { gate.check(); return gate.key; }, this.fetcher);
      try {
        const result = target === 'notes' ? (await client.notebooks(gate.signal)).map(book => ({ bookId: book.bookId, title: book.book.title,
          author: book.book.author, noteCount: book.noteCount, reviewCount: book.reviewCount, bookmarkCount: book.bookmarkCount, totalNotes: book.totalNotes })) :
          target === 'shelf' ? await client.shelf(gate.signal) : await client.stats('monthly', 0, gate.signal);
        gate.check(); this.read(revision); return result;
      } finally { client.close(); gate.close(); }
    });
  }
  import(req: Import) {
    return this.run(req.operationId, async signal => {
      this.assertWritable(); const state = this.read(req.expectedRevision);
      const gate = beginWeReadAccess('notes', { file: this.file, signal, requireConnection: true });
      const client = new WeReadClient(() => { gate.check(); return gate.key; }, this.fetcher);
      try {
        return await importWeReadSelection({ client, accountId: state.record!.accountId, selected: req.selected, collection: '微信读书',
          library: this.library, queue: this.queue, reuseWikiPaths: req.reuseWikiPaths, processing: req.processing, signal: gate.signal,
          assertCurrent: () => { gate.check(); this.read(req.expectedRevision); this.assertWritable(); } });
      } finally { client.close(); gate.close(); }
    });
  }
}
