import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { LarkClient, LarkError, LARK_READ_SCOPES, type LarkCommand, type LarkCommandResult } from '@core/skills/lark.js';
import { readLarkConnection, LarkConnectionSchema } from '@core/skills/larkAccess.js';
import { configFilePath, configRevision, saveConfigSnapshot } from '@core/configFile.js';
import { previewConfigFile } from '@core/config.js';
import { readLarkData } from '@core/tools/lark_read.js';
import { importLarkSelection } from '@core/skills/larkImport.js';
import type { LibraryService } from '@core/wiki/library.js';
import type { QueueStore } from '@core/wiki/queue/store.js';
import type { EngineRequest, LarkAuthorizationDTO, LarkCapabilityDTO, LarkStatusDTO, LarkConnectionDTO } from '../shared/protocol.js';

/** One owner for desktop authorization and its persisted connection policy. Official
 * CLI still owns credentials. No second account system or token store. */
export class LarkSetup {
  private closed = false;
  private active?: { id: string; client: LarkClient; controller: AbortController; work: Promise<unknown> };
  private pending?: { id: string; client: LarkClient; profile: string; capabilities: LarkCapabilityDTO[]; revision: string; timer: ReturnType<typeof setTimeout> };
  private tested?: { token: string; operationId: string; profile: string; capabilities: LarkCapabilityDTO[]; revision: string; status: LarkStatusDTO; expiresAt: number; timer: ReturnType<typeof setTimeout> };
  private cancelled = new Set<string>();
  constructor(private readonly cwd: string, private readonly notify: (id: string, auth: LarkAuthorizationDTO) => void,
    private readonly env?: NodeJS.ProcessEnv, private readonly execute?: (command: LarkCommand) => Promise<LarkCommandResult>,
    private readonly file = configFilePath(), private readonly imports?: { library: LibraryService; queue: QueueStore; assertWritable: () => void }) {}

  private clearPending() { if (this.pending) { clearTimeout(this.pending.timer); this.pending.client.close(); this.pending = undefined; } }
  private clearTest() { if (this.tested) clearTimeout(this.tested.timer); this.tested = undefined; }
  private read(expected?: string) {
    if (this.closed) throw new LarkError('cancelled');
    const state = readLarkConnection(this.file);
    if (expected !== undefined && configRevision(state.snapshot) !== expected) throw new LarkError('config_changed');
    return state;
  }
  status(): LarkConnectionDTO {
    const { snapshot, record } = this.read();
    return { revision: configRevision(snapshot), status: !record ? 'unconfigured' : record.enabled ? 'ready' : 'disabled',
      ...(record ? { profile: record.profile, appId: record.appId, brand: record.brand, openId: record.openId, userName: record.userName,
        testedAt: record.testedAt } : {}), capabilities: record?.capabilities ?? [] };
  }
  private verified(id: string, profile: string, capabilities: LarkCapabilityDTO[], revision: string, status: LarkStatusDTO) {
    this.read(revision);
    if (!status.verified || !status.openId || !status.userAvailable || status.identity !== 'user') throw new LarkError('user_required');
    const missing = [...new Set(capabilities.flatMap(c => [...LARK_READ_SCOPES[c]]))].filter(scope => !status.scopes.includes(scope));
    if (missing.length) throw new LarkError('missing_scope', missing);
    this.clearTest(); const token = randomUUID();
    const timer = setTimeout(() => this.clearTest(), 300_000); timer.unref();
    this.tested = { token, operationId: id, profile, capabilities, revision, status, timer, expiresAt: Date.now() + 300_000 };
    return { ...status, token };
  }
  private run<T>(id: string, profile: string | undefined, action: (client: LarkClient, signal: AbortSignal) => Promise<T>, reuse?: LarkClient): Promise<T> {
    z.string().uuid().parse(id);
    if (this.closed || this.cancelled.has(id)) return Promise.reject(new LarkError('cancelled'));
    if (this.active) return Promise.reject(new LarkError('busy'));
    const client = reuse ?? new LarkClient({ cwd: this.cwd, profile, env: this.env }, this.execute);
    const controller = new AbortController();
    const work = Promise.resolve().then(() => {
      if (this.closed || this.cancelled.has(id)) throw new LarkError('cancelled');
      return action(client, controller.signal);
    });
    this.active = { id, client, controller, work };
    const done = () => { if (this.active?.work === work) this.active = undefined; if (this.pending?.client !== client) client.close(); };
    void work.then(done, done); return work;
  }
  async cancel(id: string) {
    z.string().uuid().parse(id); this.cancelled.add(id);
    if (this.cancelled.size > 128) this.cancelled.delete(this.cancelled.values().next().value!);
    if (this.pending?.id === id) this.clearPending();
    if (this.tested?.operationId === id) this.clearTest();
    if (this.active?.id === id) { this.active.controller.abort(); this.active.client.close(); await this.active.work.catch(() => {}); }
  }
  async close() {
    this.closed = true; this.clearPending(); this.clearTest(); this.active?.controller.abort(); this.active?.client.close(); await this.active?.work.catch(() => {});
  }
  profiles(id: string) { return this.run(id, undefined, client => client.profiles()); }
  configure(req: Extract<EngineRequest, { kind: 'lark.configure' }>) {
    return this.run(req.operationId, undefined, client => {
      this.clearPending(); this.clearTest();
      return client.configureApp(req.profile, req.brand, { credentials: req.credentials,
        onAuthorization: auth => { if (!this.closed && !this.cancelled.has(req.operationId)) this.notify(req.operationId, auth); } });
    });
  }
  begin(req: Extract<EngineRequest, { kind: 'lark.beginLogin' }>) {
    return this.run(req.operationId, req.profile, async client => {
      this.clearPending(); this.clearTest(); const revision = configRevision(this.read().snapshot);
      const auth = await client.beginLogin(req.capabilities);
      if (this.closed || this.cancelled.has(req.operationId)) throw new LarkError('cancelled');
      this.read(revision);
      const timer = setTimeout(() => { if (this.pending?.client === client) this.clearPending(); }, Math.max(0, auth.expiresAt - Date.now())); timer.unref();
      this.pending = { id: req.operationId, client, profile: req.profile, capabilities: [...new Set(req.capabilities)], revision, timer }; return auth;
    });
  }
  complete(id: string) {
    if (this.active) return Promise.reject(new LarkError('busy'));
    if (this.pending?.id !== id) return Promise.reject(new LarkError('authorization_expired'));
    const pending = this.pending; const client = pending.client;
    clearTimeout(pending.timer); this.pending = undefined;
    return this.run(id, undefined, async client => {
      this.read(pending.revision);
      return this.verified(id, pending.profile, pending.capabilities, pending.revision, await client.completeLogin());
    }, client);
  }
  test(req: Extract<EngineRequest, { kind: 'lark.test' }>) {
    const capabilities = z.array(z.enum(['documents', 'wiki'])).min(1).max(2).parse(req.capabilities);
    return this.run(req.operationId, req.profile, async client => {
      this.clearPending(); this.clearTest(); const revision = configRevision(this.read().snapshot);
      return this.verified(req.operationId, req.profile, [...new Set(capabilities)], revision, await client.test());
    });
  }
  save(id: string, token: string) {
    const tested = this.tested;
    if (!tested || tested.token !== token || Date.now() >= tested.expiresAt) return Promise.reject(new LarkError('test_expired'));
    return this.run(id, tested.profile, async client => {
      this.read(tested.revision);
      const status = await client.test();
      if (status.appId !== tested.status.appId || status.brand !== tested.status.brand || status.openId !== tested.status.openId) throw new LarkError('identity_changed');
      const missing = tested.capabilities.flatMap(c => [...LARK_READ_SCOPES[c]]).filter(scope => !status.scopes.includes(scope));
      if (missing.length) throw new LarkError('missing_scope', [...new Set(missing)]);
      if (this.tested !== tested || Date.now() >= tested.expiresAt) throw new LarkError('test_expired');
      const state = this.read(tested.revision);
      const record = LarkConnectionSchema.parse({ profile: tested.profile, appId: status.appId, brand: status.brand, openId: status.openId,
        userName: status.userName, capabilities: tested.capabilities, enabled: true, testedAt: new Date().toISOString() });
      const next = { ...state.snapshot.data, larkConnection: record }; previewConfigFile(next); saveConfigSnapshot(state.snapshot, next);
      this.clearTest(); return this.status();
    });
  }
  async disconnect(revision: string) {
    const state = this.read(revision); this.clearTest(); this.clearPending();
    this.active?.controller.abort(); this.active?.client.close();
    if (state.record) {
      const next = { ...state.snapshot.data, larkConnection: { ...state.record, enabled: false } };
      previewConfigFile(next); saveConfigSnapshot(state.snapshot, next);
    }
    await this.active?.work.catch(() => {}); return this.status();
  }
  readData(req: Extract<EngineRequest, { kind: 'lark.read' }>) {
    const state = this.read(req.expectedRevision);
    return this.run(req.operationId, state.record?.profile, async (_client, signal) => {
      this.read(req.expectedRevision);
      const result = await readLarkData(req.input, { cwd: this.cwd, file: this.file, env: this.env, execute: this.execute, signal });
      this.read(req.expectedRevision); return result;
    });
  }
  import(req: Extract<EngineRequest, { kind: 'lark.import' }>) {
    if (!this.imports) return Promise.reject(new LarkError('read_only'));
    const imports = this.imports; this.read(req.expectedRevision);
    return this.run(req.operationId, undefined, async (_client, signal) => {
      const check = () => { this.read(req.expectedRevision); imports.assertWritable(); if (signal.aborted) throw new LarkError('cancelled'); };
      check();
      return importLarkSelection({ cwd: this.cwd, file: this.file, env: this.env, execute: this.execute, signal,
        selected: req.selected, reuseWikiPaths: req.reuseWikiPaths, processing: req.processing,
        collection: '飞书', library: imports.library, queue: imports.queue, assertCurrent: check });
    });
  }
}
