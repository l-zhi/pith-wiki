import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { resolveExecutable } from '../runtime/commandEnvironment.js';

export type LarkErrorCode = 'cli_missing' | 'cli_failed' | 'invalid_response' | 'invalid_input' | 'cancelled' |
  'timeout' | 'limit_exceeded' | 'configuration' | 'user_required' | 'unauthorized' | 'forbidden' |
  'missing_scope' | 'rate_limited' | 'not_found' | 'identity_changed' | 'pagination_changed' | 'network' | 'authorization_expired' | 'busy' |
  'disabled' | 'scope_denied' | 'config_changed' | 'test_expired' | 'managed_connection' | 'read_only';
export class LarkError extends Error {
  constructor(readonly code: LarkErrorCode, readonly missingScopes: string[] = []) { super(`Lark ${code}`); }
}
export type LarkCommand = {
  executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
  timeoutMs: number; maxBytes: number; stdin?: string; onStderr?: (chunk: Buffer) => void;
};
export type LarkCommandResult = { code: number | null; stdout: string; stderr: string };

/** Dedicated bounded CLI transport, not an arbitrary Agent command tool. Await close,
 * including inherited pipes, so cancellation cannot acknowledge a still-running CLI. */
export function runLarkCommand(request: LarkCommand): Promise<LarkCommandResult> {
  if (request.signal.aborted) return Promise.reject(new LarkError('cancelled'));
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(request.executable, request.args, { cwd: request.cwd, env: request.env,
      shell: false, detached: grouped, stdio: [request.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let bytes = 0, failure: LarkError | undefined, finished = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try { if (grouped && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* Already exited. */ }
    };
    const stop = (code: LarkErrorCode) => {
      if (finished || failure) return;
      failure = new LarkError(code); kill('SIGTERM');
      escalation = setTimeout(() => kill('SIGKILL'), 250); escalation.unref();
    };
    const abort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), request.timeoutMs);
    request.signal.addEventListener('abort', abort, { once: true });
    if (request.signal.aborted) abort();
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > request.maxBytes) stop('limit_exceeded');
      else if (!failure) chunks.push(chunk);
    };
    child.stdout!.on('data', collect(stdout)); child.stderr!.on('data', (chunk: Buffer) => {
      collect(stderr)(chunk);
      if (!failure) { try { request.onStderr?.(chunk); } catch { stop('invalid_response'); } }
    });
    if (child.stdin) {
      child.stdin.on('error', () => stop('cli_failed'));
      child.stdin.end(request.stdin);
    }
    child.on('error', () => { failure ??= new LarkError('cli_failed'); });
    child.on('close', code => {
      finished = true; clearTimeout(timer); clearTimeout(escalation); request.signal.removeEventListener('abort', abort);
      if (grouped) kill('SIGKILL'); // Retire any wrapper descendants, even if they detached their pipes.
      if (failure) reject(failure);
      else resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

const text = z.string().max(4096);
const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/);
export const LarkProfileSchema = z.string().min(1).refine(name => [...name].length <= 64 &&
  !/[\x00-\x1f\x7f\s/\\"'`$#!&|;(){}\[\]<>?*~]/u.test(name));
const scopeSchema = z.string().max(256).regex(/^(?:offline_access|[a-z0-9_]+(?::[a-z0-9_.]+){1,4})$/);
export const LARK_READ_SCOPES = {
  documents: ['docx:document:readonly', 'search:docs:read'],
  wiki: ['docx:document:readonly', 'wiki:space:retrieve', 'wiki:node:retrieve'],
} as const;
export type LarkCapability = keyof typeof LARK_READ_SCOPES;
export type LarkAuthorization = { url: string; qrData: string; expiresAt: number; scopes: string[] };
export function larkAuthorizationUrl(value: string, brand: 'feishu' | 'lark'): string {
  let url: URL; try { url = new URL(value); } catch { throw new LarkError('invalid_response'); }
  const domain = brand === 'feishu' ? 'feishu.cn' : 'larksuite.com';
  if (value.length > 8192 || /[\x00-\x20\x7f]/.test(value) || url.protocol !== 'https:' || url.username || url.password || url.port ||
    !(url.hostname === domain || url.hostname.endsWith(`.${domain}`))) throw new LarkError('invalid_response');
  return value; // Opaque CLI URL: never rebuild its query or encoding.
}
const identitySchema = z.object({
  appId: token, brand: z.enum(['feishu', 'lark']), identity: z.enum(['user', 'bot', 'none']), verified: z.boolean().optional(),
  identities: z.object({ user: z.object({ available: z.boolean(), status: text, verified: z.boolean().optional(),
    openId: token.optional(), userName: text.optional(), scope: z.string().max(32000).optional() }) }),
});
export type LarkIdentity = { appId: string; brand: 'feishu' | 'lark'; openId: string };
export type LarkStatus = { appId: string; brand: 'feishu' | 'lark'; identity: 'user' | 'bot' | 'none';
  userAvailable: boolean; verified: boolean; userStatus: string; openId?: string; userName?: string; scopes: string[] };
const spaceSchema = z.object({ space_id: token, name: text, description: text.optional() }).passthrough();
const nodeSchema = z.object({ space_id: token, node_token: token, obj_token: token, obj_type: text,
  title: text, has_child: z.boolean(), parent_node_token: text.optional() }).passthrough();
const documentSchema = z.object({ document_id: token, revision_id: z.number().int().nonnegative(), content: z.string(),
  reference_map: z.record(z.unknown()).optional(), tips: text.optional() }).passthrough();
export type LarkDocument = z.infer<typeof documentSchema>;
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const parsed = schema.safeParse(value); if (!parsed.success) throw new LarkError('invalid_response'); return parsed.data;
};
function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value); if (!parsed.success) throw new LarkError('invalid_input'); return parsed.data;
}
function json(raw: string): unknown { try { return JSON.parse(raw); } catch { throw new LarkError('invalid_response'); } }
function commandError(result: LarkCommandResult): LarkError {
  // Never return CLI stderr, hints, credentials, URLs or arbitrary remote error messages.
  let value: unknown;
  try { value = JSON.parse(result.stderr.trim()); } catch {
    try { value = JSON.parse(result.stdout.trim()); } catch { return new LarkError('cli_failed'); }
  }
  const completed = z.object({ event: z.literal('authorization_complete'), missing: z.array(scopeSchema).max(50) }).safeParse(value);
  if (completed.success && completed.data.missing.length) return new LarkError('missing_scope', completed.data.missing);
  const parsed = z.object({ ok: z.literal(false), error: z.object({ type: z.string().optional(), subtype: z.string().optional(),
    missing_scopes: z.array(z.string()).optional() }) }).safeParse(value);
  if (!parsed.success) return new LarkError('cli_failed');
  const { type, subtype, missing_scopes } = parsed.data.error;
  if (subtype === 'missing_scope' || subtype === 'token_scope_insufficient' || subtype === 'app_scope_not_applied')
    return new LarkError('missing_scope', (missing_scopes ?? []).filter(s => scopeSchema.safeParse(s).success).slice(0, 50));
  if (type === 'authentication') return new LarkError('unauthorized');
  if (type === 'authorization') return new LarkError('forbidden');
  if (subtype === 'rate_limit') return new LarkError('rate_limited');
  if (subtype === 'not_found') return new LarkError('not_found');
  if (type === 'config') return new LarkError('configuration');
  if (type === 'network') return new LarkError('network');
  return new LarkError('cli_failed');
}
export function larkDocumentReference(value: string) {
  if (token.safeParse(value).success) return { kind: 'docx' as const, token: value, value };
  let url: URL; try { url = new URL(value); } catch { throw new LarkError('invalid_input'); }
  const match = /^\/(docx|wiki)\/([A-Za-z0-9_-]{1,256})\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !match ||
    !['feishu.cn', 'larksuite.com', 'doubao.com'].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`)))
    throw new LarkError('invalid_input');
  // A selection anchor would turn a whole-document import into an excerpt.
  url.hash = ''; url.search = '';
  return { kind: match[1] as 'docx' | 'wiki', token: match[2], value: url.toString() };
}

type Operation = { signal: AbortSignal; bytes: number; pages: number };
/** Official CLI owns credentials and refresh. Every read names --as user and checks
 * app + user identity before and after; profile switching is never performed here. */
export class LarkClient {
  private controller = new AbortController();
  private authorizing = false;
  private login?: { code: string; appId: string; brand: 'feishu' | 'lark'; scopes: string[]; expiresAt: number };
  constructor(private readonly options: { cwd: string; profile?: string; env?: NodeJS.ProcessEnv;
    assertCurrent?: () => void; timeoutMs?: number; operationTimeoutMs?: number },
    private readonly execute: (request: LarkCommand) => Promise<LarkCommandResult> = runLarkCommand) {
    if (options.profile !== undefined) input(LarkProfileSchema, options.profile);
  }
  close() { this.login = undefined; this.controller.abort(); }
  private async authorization<T>(action: () => Promise<T>): Promise<T> {
    if (this.authorizing) throw new LarkError('busy');
    this.authorizing = true;
    try { return await action(); } finally { this.authorizing = false; }
  }
  private check(op: Operation) {
    if (op.signal.aborted) throw new LarkError(op.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled');
    this.options.assertCurrent?.();
  }
  private async operation<T>(signal: AbortSignal | undefined, action: (op: Operation) => Promise<T>, timeoutMs = 120_000): Promise<T> {
    const deadline = AbortSignal.timeout(Math.max(0, Math.min(this.options.operationTimeoutMs ?? timeoutMs, timeoutMs)));
    const op: Operation = { signal: AbortSignal.any([this.controller.signal, deadline, ...(signal ? [signal] : [])]), bytes: 0, pages: 0 };
    this.check(op);
    try { const result = await action(op); this.check(op); return result; }
    catch (error) {
      this.check(op);
      if (error instanceof LarkError) throw error;
      throw new LarkError('cli_failed');
    }
  }
  private async command(args: string[], op: Operation, settings: { stdin?: string; onStderr?: (chunk: Buffer) => void; cwd?: string; timeoutMs?: number } = {}) {
    this.check(op);
    if (++op.pages > 100) throw new LarkError('limit_exceeded');
    const env = { ...(this.options.env ?? process.env), LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' };
    const executable = resolveExecutable('lark-cli', env, this.options.cwd);
    if (!executable) throw new LarkError('cli_missing');
    const result = await this.execute({ executable, args: [...(this.options.profile ? [`--profile=${this.options.profile}`] : []), ...args],
      cwd: settings.cwd ?? this.options.cwd, env, signal: op.signal, timeoutMs: this.options.timeoutMs ?? settings.timeoutMs ?? 30_000,
      maxBytes: 4 * 1024 * 1024, ...(settings.stdin !== undefined ? { stdin: settings.stdin } : {}), onStderr: settings.onStderr });
    this.check(op);
    op.bytes += Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
    if (op.bytes > 16 * 1024 * 1024) throw new LarkError('limit_exceeded');
    if (result.code !== 0) throw commandError(result);
    const data = json(result.stdout);
    if (typeof data === 'object' && data !== null && 'ok' in data && data.ok === false) throw commandError({ ...result, stderr: result.stdout });
    return data;
  }
  private async statusIn(op: Operation, verify: boolean): Promise<LarkStatus> {
    const result = parse(identitySchema, await this.command(['auth', 'status', '--json', ...(verify ? ['--verify'] : [])], op));
    const user = result.identities.user;
    return { appId: result.appId, brand: result.brand, identity: result.identity, userAvailable: user.available,
      verified: result.identity === 'user' && result.verified === true && user.verified === true,
      userStatus: user.status, openId: user.openId, userName: user.userName, scopes: user.scope?.split(/\s+/).filter(Boolean) ?? [] };
  }
  status(signal?: AbortSignal) { return this.operation(signal, op => this.statusIn(op, false)); }
  profiles(signal?: AbortSignal) {
    return this.operation(signal, op => this.profilesIn(op));
  }
  private async profilesIn(op: Operation) {
    return parse(z.array(z.object({ name: LarkProfileSchema, appId: token, brand: z.enum(['feishu', 'lark']),
      active: z.boolean(), user: text.optional() })).max(100), await this.command(['profile', 'list'], op));
  }
  private async qr(url: string, op: Operation): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-qr-'));
    try {
      await this.command(['auth', 'qrcode', url, '--output=authorization.png', '--size=256'], op, { cwd: dir });
      const fd = fs.openSync(path.join(dir, 'authorization.png'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let bytes: Buffer;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 128 * 1024) throw new LarkError('invalid_response');
        bytes = fs.readFileSync(fd);
      } finally { fs.closeSync(fd); }
      if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new LarkError('invalid_response');
      this.check(op); return `data:image/png;base64,${bytes.toString('base64')}`;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  /** Creates a NEW named CLI profile; never replaces its global/default profile.
   * The CLI may persist configuration before a later probe fails: no automatic rollback/logout. */
  configureApp(profile: string, brand: 'feishu' | 'lark', options: {
    credentials?: { appId: string; secret: string };
    onAuthorization?: (authorization: LarkAuthorization) => void;
  }, signal?: AbortSignal) {
    input(LarkProfileSchema, profile); input(z.enum(['feishu', 'lark']), brand);
    if (!options.credentials && !options.onAuthorization) throw new LarkError('invalid_input');
    const credentials = options.credentials && input(z.object({ appId: token,
      secret: z.string().trim().min(1).max(4096).regex(/^[^\x00\r\n]+$/) }), options.credentials);
    const stop = new AbortController(); let announcement: Promise<void> | undefined; let announcementError: unknown;
    const expiresAt = Date.now() + 600_000;
    return this.authorization(() => this.operation(AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]), async op => {
      const profiles = await this.profilesIn(op);
      if (profiles.some(p => p.name === profile || (credentials && p.appId === credentials.appId))) throw new LarkError('configuration');
      const decoder = new StringDecoder('utf8'); let partial = ''; let announced = false; let live = true;
      const qrStop = new AbortController();
      const onStderr = (chunk: Buffer) => {
        partial += decoder.write(chunk);
        const lines = partial.split(/\r?\n/); partial = lines.pop()!;
        if (partial.length > 8192) throw new LarkError('invalid_response');
        for (const line of lines) {
          const raw = line.trim(); if (announced || !raw.startsWith('https://') || /\s/.test(raw)) continue;
          const url = larkAuthorizationUrl(raw, brand); announced = true;
          announcement = this.qr(url, { ...op, signal: AbortSignal.any([op.signal, qrStop.signal]) }).then(qrData => {
            this.check(op); if (live) options.onAuthorization!({ url, qrData, expiresAt, scopes: [] });
          }).catch(error => { if (live) { announcementError = error instanceof LarkError ? error : new LarkError('cli_failed'); stop.abort(); } });
        }
      };
      try {
        const raw = await this.command(['config', 'init', `--name=${profile}`, `--brand=${brand}`, '--lang=zh',
          ...(credentials ? [`--app-id=${credentials.appId}`, '--app-secret-stdin'] : ['--new'])], op,
        { ...(credentials ? { stdin: `${credentials.secret}\n` } : { onStderr }), timeoutMs: 600_000 });
        await announcement; if (announcementError) throw announcementError;
        const result = parse(z.object({ appId: token, brand: z.enum(['feishu', 'lark']) }), raw);
        if (result.brand !== brand || (credentials && result.appId !== credentials.appId)) throw new LarkError('identity_changed');
        const saved = (await this.profilesIn(op)).find(p => p.name === profile);
        if (!saved || saved.appId !== result.appId || saved.brand !== result.brand) throw new LarkError('configuration');
        return { profile, ...result };
      } catch (error) { live = false; qrStop.abort(); throw error; }
      finally { live = false; qrStop.abort(); await announcement; }
    }, 600_000).catch(error => { if (announcementError) throw announcementError; throw error; }));
  }
  beginLogin(capabilities: LarkCapability[], signal?: AbortSignal): Promise<LarkAuthorization> {
    const selected = input(z.array(z.enum(['documents', 'wiki'])).min(1).max(2), capabilities);
    return this.authorization(() => { this.login = undefined; return this.operation(signal, async op => {
      const status = await this.statusIn(op, false);
      const scopes = [...new Set(selected.flatMap(capability => [...LARK_READ_SCOPES[capability]]))];
      const result = parse(z.object({ verification_url: z.string(), device_code: z.string().min(1).max(4096).regex(/^[^\x00\r\n]+$/),
        expires_in: z.number().int().positive().max(1800) }), await this.command(['auth', 'login', `--scope=${scopes.join(' ')}`, '--no-wait', '--json'], op));
      const expiresAt = Date.now() + Math.min(result.expires_in, 600) * 1000;
      const url = larkAuthorizationUrl(result.verification_url, status.brand); const qrData = await this.qr(url, op);
      if (expiresAt <= Date.now()) throw new LarkError('authorization_expired');
      this.login = { code: result.device_code, appId: status.appId, brand: status.brand, scopes, expiresAt };
      return { url, qrData, expiresAt, scopes };
    }); });
  }
  completeLogin(signal?: AbortSignal): Promise<LarkStatus> {
    return this.authorization(() => {
    const login = this.login; this.login = undefined;
    if (!login || login.expiresAt <= Date.now()) return Promise.reject(new LarkError('authorization_expired'));
    return this.operation(signal, async op => {
      const before = await this.statusIn(op, false);
      if (before.appId !== login.appId || before.brand !== login.brand) throw new LarkError('identity_changed');
      if (login.expiresAt <= Date.now()) throw new LarkError('authorization_expired');
      const completed = parse(z.object({ event: z.literal('authorization_complete'), user_open_id: token,
        missing: z.array(scopeSchema).max(50), granted: z.array(scopeSchema).max(5000) }),
      await this.command(['auth', 'login', `--device-code=${login.code}`, '--json'], op, { timeoutMs: login.expiresAt - Date.now() }));
      const missing = login.scopes.filter(scope => !completed.granted.includes(scope));
      if (missing.length || completed.missing.length) throw new LarkError('missing_scope', [...new Set([...missing, ...completed.missing])]);
      const status = await this.statusIn(op, true); this.requireUser(status, { appId: login.appId, brand: login.brand, openId: completed.user_open_id });
      if (!status.verified) throw new LarkError('unauthorized');
      const unavailable = login.scopes.filter(scope => !status.scopes.includes(scope));
      if (unavailable.length) throw new LarkError('missing_scope', unavailable);
      return status;
    }, login.expiresAt - Date.now());
    });
  }
  test(signal?: AbortSignal) {
    return this.operation(signal, async op => {
      const status = await this.statusIn(op, true); this.requireUser(status);
      if (!status.verified) throw new LarkError('unauthorized');
      return status;
    });
  }
  private requireUser(status: LarkStatus, expected?: LarkIdentity) {
    if (status.identity !== 'user' || !status.userAvailable || !status.openId) throw new LarkError('user_required');
    if (expected && (status.appId !== expected.appId || status.brand !== expected.brand || status.openId !== expected.openId)) throw new LarkError('identity_changed');
  }
  private read<T>(identity: LarkIdentity, signal: AbortSignal | undefined, action: (op: Operation) => Promise<T>) {
    input(z.object({ appId: token, brand: z.enum(['feishu', 'lark']), openId: token }), identity);
    return this.operation(signal, async op => {
      this.requireUser(await this.statusIn(op, false), identity);
      const result = await action(op);
      this.requireUser(await this.statusIn(op, false), identity); return result;
    });
  }
  private async data(args: string[], op: Operation) {
    const result = parse(z.object({ ok: z.literal(true), identity: z.literal('user'), data: z.unknown() }),
      await this.command([...args, '--as=user', '--format=json'], op));
    return result.data;
  }
  private async page<T>(args: string[], field: string, schema: z.ZodType<T>, cursor: string | undefined, op: Operation) {
    if (cursor !== undefined) input(z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/), cursor);
    const value = await this.data([...args, ...(cursor ? [`--page-token=${cursor}`] : [])], op);
    const data = parse(z.object({ has_more: z.boolean(), page_token: text.nullish() }).passthrough(), value);
    const items = parse(z.array(schema).max(100), data[field]);
    if (data.has_more && (!data.page_token || data.page_token === cursor)) throw new LarkError('pagination_changed');
    return { items, hasMore: data.has_more, nextCursor: data.has_more ? data.page_token! : undefined };
  }
  spaces(identity: LarkIdentity, signal?: AbortSignal) {
    return this.read(identity, signal, async op => {
      const items: z.infer<typeof spaceSchema>[] = []; const seen = new Set<string>(); const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await this.page(['wiki', '+space-list', '--page-size=50'], 'spaces', spaceSchema, cursor, op);
        for (const item of page.items) {
          if (seen.has(item.space_id)) throw new LarkError('pagination_changed'); seen.add(item.space_id); items.push(item);
        }
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) throw new LarkError('pagination_changed');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return items;
    });
  }
  nodes(identity: LarkIdentity, space: string, parent?: string, cursor?: string, signal?: AbortSignal) {
    input(z.string().regex(/^(?:[0-9]{1,30}|my_library)$/), space); if (parent) input(token, parent);
    return this.read(identity, signal, async op => {
      const page = await this.page(['wiki', '+node-list', `--space-id=${space}`, '--page-size=50',
        ...(parent ? [`--parent-node-token=${parent}`] : [])], 'nodes', nodeSchema, cursor, op);
      if (page.items.some(node => (space !== 'my_library' && node.space_id !== space) || (node.parent_node_token ?? '') !== (parent ?? '')))
        throw new LarkError('invalid_response');
      return page;
    });
  }
  search(identity: LarkIdentity, query: string, cursor?: string, signal?: AbortSignal) {
    input(z.string().refine(s => [...s].length <= 30 && !/[\x00-\x1f\x7f]/.test(s)), query);
    const resultSchema = z.object({ title: text.optional(), title_highlighted: text.optional(), entity_type: text.optional(),
      result_meta: z.object({ url: text.optional() }).passthrough().optional() }).passthrough();
    return this.read(identity, signal, op => this.page(['drive', '+search', `--query=${query}`, '--doc-types=docx,wiki', '--page-size=20'],
      'results', resultSchema, cursor, op));
  }
  /** Explicit resource permission, not inferred from a failed fetch or expired token.
   * Identity is checked on both sides; errors remain errors, never `false`.
   * This read does not revoke remote permissions or change local source visibility. */
  viewPermission(identity: LarkIdentity, reference: string, signal?: AbortSignal): Promise<{ auth_result: boolean }> {
    const ref = larkDocumentReference(reference);
    return this.read(identity, signal, async op => parse(z.object({ auth_result: z.boolean() }),
      await this.data(['drive', 'permission.members', 'auth', `--token=${ref.token}`, `--type=${ref.kind}`, '--action=view'], op)));
  }
  document(identity: LarkIdentity, reference: string, signal?: AbortSignal): Promise<LarkDocument> {
    const ref = larkDocumentReference(reference);
    return this.read(identity, signal, async op => {
      const data = parse(z.object({ document: documentSchema }), await this.data(['docs', '+fetch', `--doc=${ref.value}`,
        '--doc-format=markdown', '--detail=full', '--scope=full'], op));
      if (ref.kind === 'docx' && data.document.document_id !== ref.token) throw new LarkError('invalid_response');
      return data.document;
    });
  }
}
