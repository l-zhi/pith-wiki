import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LarkClient, runLarkCommand, larkDocumentReference, type LarkCommand, type LarkIdentity } from '../src/skills/lark.js';
let dir: string, client: LarkClient;
let execute: ReturnType<typeof vi.fn>;
const identity: LarkIdentity = { appId: 'cli_fixture', brand: 'feishu', openId: 'ou_fixture' };
const identityResult = () => ({ appId: identity.appId, brand: identity.brand, identity: 'user', verified: true,
  identities: { user: { available: true, status: 'ready', verified: true, openId: identity.openId, userName: 'Test', scope: 'docx:document:readonly wiki:node:retrieve' } } });
const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: '' });
const envelope = (data: unknown) => ok({ ok: true, identity: 'user', data });
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-client-')));
  fs.writeFileSync(path.join(dir, 'lark-cli'), '', { mode: 0o700 });
  execute = vi.fn(async (req: LarkCommand) => {
    if (req.args.includes('status')) return ok(identityResult());
    if (req.args.includes('+space-list')) return envelope({ spaces: [{ space_id: '123', name: 'Space' }], has_more: false });
    if (req.args.includes('+node-list')) return envelope({ nodes: [{ space_id: '123', node_token: 'wiki1', obj_token: 'doc1', obj_type: 'docx', title: 'Title', has_child: false, parent_node_token: '' }], has_more: false });
    if (req.args.includes('+search')) return envelope({ results: [{ title: 'Result', result_meta: { url: 'https://test.feishu.cn/docx/doc1', custom: 'preserved' } }], has_more: false });
    return envelope({ document: { document_id: 'doc1', revision_id: 2, content: '# Notes', reference_map: { comments: { c1: { data: 'Comment' } } } } });
  });
  client = new LarkClient({ cwd: dir, env: { PATH: dir }, profile: 'pith' }, execute);
});
afterEach(() => { client.close(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('tests actual verified user identity and returns no raw credentials or CLI hints', async () => {
  execute.mockResolvedValue(ok({ ...identityResult(), access_token: 'secret', hint: 'untrusted' }));
  expect(await client.test()).toMatchObject({ identity: 'user', openId: 'ou_fixture', verified: true });
  expect(execute.mock.calls[0][0].args).toEqual(['--profile=pith', 'auth', 'status', '--json', '--verify']);
  expect(JSON.stringify(await client.status())).not.toMatch(/secret|untrusted/);
});
it.each(['bot', 'unverified', 'missing-user-verification', 'unavailable'] as const)('does not mistake %s for an authenticated user', async mode => {
  const result = identityResult();
  if (mode === 'bot') result.identity = 'bot';
  if (mode === 'unverified') result.verified = false;
  if (mode === 'missing-user-verification') delete (result.identities.user as { verified?: boolean }).verified;
  if (mode === 'unavailable') result.identities.user.available = false;
  execute.mockResolvedValue(ok(result));
  await expect(client.test()).rejects.toThrow(/Lark (user_required|unauthorized)/);
});
it('lists all spaces with explicit user identity and correct single-page cursors', async () => {
  let page = 0; const original = execute.getMockImplementation()!;
  execute.mockImplementation(async req => req.args.includes('+space-list') ? envelope({ spaces: [{ space_id: String(++page), name: `Space ${page}` }],
    has_more: page < 2, page_token: page < 2 ? 'cursor+/=' : '' }) : original(req));
  expect(await client.spaces(identity)).toHaveLength(2);
  const calls = execute.mock.calls.map(([req]) => req.args);
  expect(calls[1]).toEqual(['--profile=pith', 'wiki', '+space-list', '--page-size=50', '--as=user', '--format=json']);
  expect(calls[2]).toContain('--page-token=cursor+/='); expect(calls.flat()).not.toContain('--page-all');
  expect(calls[0]).toContain('status'); expect(calls.at(-1)).toContain('status');
});
it.each(['missing', 'cycle', 'duplicate'] as const)('rejects %s pagination without a partial success', async mode => {
  let page = 0; const original = execute.getMockImplementation()!;
  execute.mockImplementation(async req => {
    if (!req.args.includes('+space-list')) return original(req);
    page++; return envelope({ spaces: [{ space_id: mode === 'duplicate' ? '1' : String(page), name: 'Space' }], has_more: true,
      ...(mode !== 'missing' ? { page_token: mode === 'cycle' ? 'same' : String(page) } : {}) });
  });
  await expect(client.spaces(identity)).rejects.toMatchObject({ code: 'pagination_changed' });
});
it.each(['before', 'after'] as const)('rejects changed app/user %s the read', async timing => {
  let checks = 0; const original = execute.getMockImplementation()!;
  execute.mockImplementation(async req => {
    if (!req.args.includes('status')) return original(req);
    checks++; const status = identityResult();
    if (timing === 'before' || checks > 1) status.identities.user.openId = 'ou_changed';
    return ok(status);
  });
  await expect(client.document(identity, 'doc1')).rejects.toMatchObject({ code: 'identity_changed' });
  if (timing === 'before') expect(execute).toHaveBeenCalledTimes(1);
});
it('refuses business envelopes from bot, non-JSON output and old raw OpenAPI success format', async () => {
  for (const payload of [{ ok: true, identity: 'bot', data: {} }, { code: 0, data: {} }, 'not JSON']) {
    const status = identityResult(); execute.mockImplementation(async req => req.args.includes('status') ? ok(status) :
      typeof payload === 'string' ? { code: 0, stdout: payload, stderr: '' } : ok(payload));
    await expect(client.spaces(identity)).rejects.toMatchObject({ code: 'invalid_response' });
  }
});
it('keeps Markdown, revision and reference sidecar together and strips excerpt anchors', async () => {
  const doc = await client.document(identity, 'https://tenant.feishu.cn/docx/doc1?from=share#share-part');
  expect(doc).toMatchObject({ revision_id: 2, content: '# Notes', reference_map: { comments: { c1: { data: 'Comment' } } } });
  const args = execute.mock.calls[1][0].args;
  expect(args).toContain('--doc=https://tenant.feishu.cn/docx/doc1'); expect(args).toContain('--scope=full');
  expect(args).toContain('--doc-format=markdown'); expect(args).toContain('--detail=full');
  expect(execute.mock.calls.every(([req]) => !req.args.includes('+create') && !req.args.includes('+update'))).toBe(true);
});
it('rejects mismatched document identity and nodes from another parent or space', async () => {
  await expect(client.document(identity, 'other')).rejects.toMatchObject({ code: 'invalid_response' });
  await expect(client.nodes(identity, '456')).rejects.toMatchObject({ code: 'invalid_response' });
  await expect(client.nodes(identity, '123', 'parent1')).rejects.toMatchObject({ code: 'invalid_response' });
  expect((await client.nodes(identity, '123')).items).toHaveLength(1);
});
it('preserves search metadata, accepts Unicode query length and keeps flags as argument values', async () => {
  const page = await client.search(identity, '--test; $(echo secret)');
  expect(page.items[0].result_meta).toMatchObject({ custom: 'preserved' });
  expect(execute.mock.calls[1][0].args).toContain('--query=--test; $(echo secret)');
  await client.search(identity, '字'.repeat(30));
  expect(() => client.search(identity, '字'.repeat(31))).toThrow('invalid_input');
});
it.each(['https://evil.test/docx/a', 'https://feishu.cn.evil.test/wiki/a', 'http://x.feishu.cn/docx/a',
  'https://user:password@x.feishu.cn/docx/a', 'https://x.feishu.cn:8443/docx/a', 'https://x.feishu.cn/sheets/a', '--flag'])('rejects unsupported reference %s', ref => {
  expect(() => larkDocumentReference(ref)).toThrow('invalid_input');
});
it('sanitizes errors and reports only structured scope names without executing CLI hints', async () => {
  execute.mockResolvedValue({ code: 4, stdout: '', stderr: JSON.stringify({ ok: false, error: { type: 'authorization', subtype: 'missing_scope',
    message: 'secret-fixture', hint: 'run malicious command', missing_scopes: ['docx:document:readonly', 'secret-fixture'] } }) });
  await expect(client.test()).rejects.toMatchObject({ code: 'missing_scope', missingScopes: ['docx:document:readonly'], message: 'Lark missing_scope' });
  expect(execute).toHaveBeenCalledTimes(1);
});
it.each([['authentication', '', 'unauthorized'], ['authorization', '', 'forbidden'], ['api', 'rate_limit', 'rate_limited'],
  ['api', 'not_found', 'not_found'], ['config', 'not_configured', 'configuration'], ['network', '', 'network']])('classifies %s/%s without exposing output', async (type, subtype, code) => {
  execute.mockResolvedValue({ code: 1, stdout: '', stderr: JSON.stringify({ ok: false, error: { type, subtype, message: 'secret-fixture' } }) });
  await expect(client.test()).rejects.toMatchObject({ code, message: `Lark ${code}` });
});
it('does not accept an error envelope just because the process exited successfully', async () => {
  execute.mockResolvedValue(ok({ ok: false, error: { type: 'authentication', message: 'secret' } }));
  await expect(client.test()).rejects.toMatchObject({ code: 'unauthorized' });
});
it('reports a missing CLI without attempting installation', async () => {
  fs.unlinkSync(path.join(dir, 'lark-cli'));
  await expect(client.test()).rejects.toMatchObject({ code: 'cli_missing' }); expect(execute).not.toHaveBeenCalled();
});
it('preserves localized named profiles without switching the CLI global profile', async () => {
  client = new LarkClient({ cwd: dir, env: { PATH: dir }, profile: '工作.资料' }, execute);
  await client.test(); expect(execute.mock.calls[0][0].args[0]).toBe('--profile=工作.资料');
  expect(() => new LarkClient({ cwd: dir, profile: '../unsafe' })).toThrow('invalid_input');
});
it('cancellation, close and host invalidation prevent further commands or late results', async () => {
  const signal = new AbortController(); signal.abort(); await expect(client.test(signal.signal)).rejects.toThrow('cancelled');
  expect(execute).not.toHaveBeenCalled();
  client.close(); await expect(client.test()).rejects.toThrow('cancelled');
  let current = true;
  client = new LarkClient({ cwd: dir, env: { PATH: dir }, assertCurrent: () => { if (!current) throw new Error('changed'); } }, execute);
  execute.mockImplementation(async () => { current = false; return ok(identityResult()); });
  await expect(client.test()).rejects.toThrow('changed'); expect(execute).toHaveBeenCalledTimes(1);
});
it('bounds the entire operation even when a CLI process would wait longer', async () => {
  client = new LarkClient({ cwd: dir, env: { PATH: dir }, operationTimeoutMs: 30 }, execute);
  execute.mockImplementation(req => new Promise((_resolve, reject) => {
    req.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
  }));
  await expect(client.test()).rejects.toMatchObject({ code: 'timeout' });
  expect(execute).toHaveBeenCalledTimes(1);
});
it('bounds command count rather than silently returning a truncated space list', async () => {
  let page = 0; const original = execute.getMockImplementation()!;
  execute.mockImplementation(req => req.args.includes('status') ? original(req) : Promise.resolve(envelope({
    spaces: [{ space_id: String(++page), name: 'Space' }], has_more: true, page_token: String(page),
  })));
  await expect(client.spaces(identity)).rejects.toMatchObject({ code: 'limit_exceeded' });
  expect(execute).toHaveBeenCalledTimes(100);
});
it('bounds total response bytes across individually bounded pages', async () => {
  let page = 0; const original = execute.getMockImplementation()!;
  const padding = 'x'.repeat(3 * 1024 * 1024);
  execute.mockImplementation(req => req.args.includes('status') ? original(req) : Promise.resolve(envelope({
    spaces: [{ space_id: String(++page), name: 'Space' }], has_more: true, page_token: String(page), padding,
  })));
  await expect(client.spaces(identity)).rejects.toMatchObject({ code: 'limit_exceeded' }); expect(page).toBe(6);
});

const fixture = fileURLToPath(new URL('./fixtures/lark-cli.mjs', import.meta.url));
const command = (mode: string, extra: Partial<LarkCommand> = {}): LarkCommand => ({ executable: process.execPath, args: [fixture], cwd: dir,
  env: { PITH_LARK_FIXTURE: mode }, signal: new AbortController().signal, timeoutMs: 3000, maxBytes: 10000, ...extra });
it('real subprocess runner passes shell-like text literally', async () => {
  const request = command('args', { args: [fixture, '--query=$(touch never-created); echo x'] });
  expect(JSON.parse((await runLarkCommand(request)).stdout)).toEqual(['--query=$(touch never-created); echo x']);
  expect(fs.existsSync(path.join(dir, 'never-created'))).toBe(false);
});
it('real subprocess output overflow fails instead of returning truncated JSON', async () => {
  await expect(runLarkCommand(command('overflow'))).rejects.toMatchObject({ code: 'limit_exceeded' });
});
it('real subprocess timeout kills a CLI that ignores SIGTERM', async () => {
  await expect(runLarkCommand(command('hang', { timeoutMs: 150 }))).rejects.toMatchObject({ code: 'timeout' });
});
it.skipIf(process.platform === 'win32')('cancels an entire CLI wrapper process group before acknowledging completion', async () => {
  const controller = new AbortController(); const pidFile = path.join(dir, 'pid');
  const pending = runLarkCommand(command('tree', { signal: controller.signal, env: { PITH_LARK_FIXTURE: 'tree', PITH_LARK_PID_FILE: pidFile } }));
  const stopped = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true)); const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  controller.abort(); await stopped;
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
});
it('reports failed process creation without exposing executable paths or OS text', async () => {
  await expect(runLarkCommand(command('status', { executable: path.join(dir, 'missing') }))).rejects.toMatchObject({ message: 'Lark cli_failed' });
});
