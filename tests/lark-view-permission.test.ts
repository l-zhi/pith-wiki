import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LarkClient, type LarkCommand, type LarkIdentity } from '../src/skills/lark.js';
import { readLarkData } from '../src/tools/lark_read.js';

let root: string, client: LarkClient, config: string;
const identity: LarkIdentity = { appId: 'cli_fixture', brand: 'feishu', openId: 'ou_fixture' };
const status = () => ({ ...identity, identity: 'user', verified: true,
  identities: { user: { available: true, verified: true, status: 'ready', openId: identity.openId } } });
const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
const execute = vi.fn(async (_req: LarkCommand) => ok({}));
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-permission-')));
  fs.writeFileSync(path.join(root, 'lark-cli'), '', { mode: 0o700 });
  config = path.join(root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ larkConnection: { ...identity, profile: 'fixture', enabled: true,
    capabilities: ['documents'], testedAt: '2026-11-11T00:00:00Z' } }));
  execute.mockReset().mockImplementation(async req => ok(req.args.includes('status') ? status() :
    { ok: true, identity: 'user', data: { auth_result: false } }));
  client = new LarkClient({ cwd: root, env: { PATH: root }, profile: 'fixture' }, execute);
});
afterEach(() => { client.close(); fs.rmSync(root, { recursive: true, force: true }); });

it.each([true, false])('returns only a validated explicit view permission result: %s', async allowed => {
  execute.mockImplementation(async req => ok(req.args.includes('status') ? status() :
    { ok: true, identity: 'user', data: { auth_result: allowed, token: 'not-returned', hint: 'not-returned' } }));
  expect(await client.viewPermission(identity, 'https://example.feishu.cn/docx/doc1#selection')).toEqual({ auth_result: allowed });
  expect(execute.mock.calls.map(([req]) => req.args)).toEqual([
    ['--profile=fixture', 'auth', 'status', '--json'],
    ['--profile=fixture', 'drive', 'permission.members', 'auth', '--token=doc1', '--type=docx', '--action=view', '--as=user', '--format=json'],
    ['--profile=fixture', 'auth', 'status', '--json'],
  ]);
});

it.each([
  ['authentication', '', 'unauthorized'], ['authorization', 'missing_scope', 'missing_scope'],
  ['authorization', '', 'forbidden'], ['network', '', 'network'], ['api', 'rate_limit', 'rate_limited'],
] as const)('does not turn %s/%s into an explicit document denial', async (type, subtype, code) => {
  execute.mockImplementation(async req => req.args.includes('status') ? ok(status()) :
    { code: 3, stdout: '', stderr: JSON.stringify({ ok: false, identity: 'user', error: { type, subtype, message: 'untrusted secret' } }) });
  await expect(client.viewPermission(identity, 'doc1')).rejects.toMatchObject({ code, message: `Lark ${code}` });
  expect(execute).toHaveBeenCalledTimes(2);
});

it.each([{}, { auth_result: 'false' }, { auth_result: null }, { auth_result: 0 }])('rejects malformed permission data %j', async data => {
  execute.mockImplementation(async req => ok(req.args.includes('status') ? status() : { ok: true, identity: 'user', data }));
  await expect(client.viewPermission(identity, 'doc1')).rejects.toMatchObject({ code: 'invalid_response' });
});

it('rejects a bot response and a changed user instead of attaching their denial to the saved user', async () => {
  execute.mockImplementation(async req => ok(req.args.includes('status') ? status() : { ok: true, identity: 'bot', data: { auth_result: false } }));
  await expect(client.viewPermission(identity, 'doc1')).rejects.toMatchObject({ code: 'invalid_response' });
  let checks = 0;
  execute.mockImplementation(async req => {
    if (!req.args.includes('status')) return ok({ ok: true, identity: 'user', data: { auth_result: false } });
    const value = status(); if (++checks > 1) value.identities.user.openId = 'ou_different';
    return ok(value);
  });
  await expect(client.viewPermission(identity, 'doc1')).rejects.toMatchObject({ code: 'identity_changed' });
});

it('rejects a permission result that arrives after cancellation', async () => {
  const controller = new AbortController();
  execute.mockImplementation(async req => {
    if (req.args.includes('status')) return ok(status());
    controller.abort(); return ok({ ok: true, identity: 'user', data: { auth_result: false } });
  });
  await expect(client.viewPermission(identity, 'doc1', controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
});

it('uses the same persisted capability and disconnect gates as document reading without mutating local data', async () => {
  const before = fs.readFileSync(config);
  const options = { cwd: root, file: config, env: { PATH: root }, execute };
  expect(await readLarkData({ action: 'permission', reference: 'doc1' }, options)).toEqual({ auth_result: false });
  expect(fs.readFileSync(config)).toEqual(before);
  await expect(readLarkData({ action: 'permission', reference: 'https://example.feishu.cn/wiki/wiki1' }, options)).rejects.toMatchObject({ code: 'scope_denied' });
  execute.mockClear();
  const disabled = JSON.parse(before.toString()); disabled.larkConnection.enabled = false;
  fs.writeFileSync(config, JSON.stringify(disabled)); const disconnected = fs.readFileSync(config);
  await expect(readLarkData({ action: 'permission', reference: 'doc1' }, options)).rejects.toMatchObject({ code: 'disabled' });
  expect(execute).not.toHaveBeenCalled(); expect(fs.readFileSync(config)).toEqual(disconnected);
});

it('uses wiki token and type together when wiki capability was explicitly enabled', async () => {
  const data = JSON.parse(fs.readFileSync(config, 'utf8')); data.larkConnection.capabilities = ['wiki'];
  fs.writeFileSync(config, JSON.stringify(data));
  await readLarkData({ action: 'permission', reference: 'https://example.feishu.cn/wiki/wiki1' },
    { cwd: root, file: config, env: { PATH: root }, execute });
  const args = execute.mock.calls.find(([req]) => req.args.includes('permission.members'))![0].args;
  expect(args).toContain('--type=wiki'); expect(args).toContain('--token=wiki1');
});
