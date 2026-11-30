import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LarkClient, LarkError, LARK_READ_SCOPES, larkAuthorizationUrl, type LarkCommand } from '../src/skills/lark.js';

let dir: string, client: LarkClient;
let execute: ReturnType<typeof vi.fn>;
let profiles: Array<{ name: string; appId: string; brand: string; active: boolean }>;
const scopes = [...LARK_READ_SCOPES.documents];
const url = 'https://accounts.feishu.cn/authorize?code=opaque%2F%2B%3D&x=a+b';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1cAAAAASUVORK5CYII=', 'base64');
const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
const status = () => ({ appId: 'cli_fixture', brand: 'feishu', identity: 'user', verified: true,
  identities: { user: { available: true, status: 'ready', verified: true, openId: 'ou_fixture', scope: scopes.join(' ') } } });
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-auth-'));
  fs.writeFileSync(path.join(dir, 'lark-cli'), '', { mode: 0o700 }); profiles = [];
  execute = vi.fn(async (req: LarkCommand) => {
    if (req.args.includes('list')) return ok(profiles);
    if (req.args.includes('status')) return ok(status());
    if (req.args.includes('qrcode')) { fs.writeFileSync(path.join(req.cwd, 'authorization.png'), png); return ok({ ok: true, file_path: 'untrusted.png' }); }
    if (req.args.includes('--no-wait')) return ok({ verification_url: url, device_code: 'private-device-code', expires_in: 600 });
    if (req.args.some(a => a.startsWith('--device-code='))) return ok({ event: 'authorization_complete', user_open_id: 'ou_fixture', missing: [], granted: [...scopes, 'offline_access'], access_token: 'private-token' });
    if (req.args.includes('init')) { profiles = [{ name: '新应用', appId: 'cli_fixture', brand: 'feishu', active: true }]; return ok({ appId: 'cli_fixture', brand: 'feishu', appSecret: 'private-secret' }); }
    throw new Error('Unexpected fixture command');
  });
  client = new LarkClient({ cwd: dir, env: { PATH: dir }, profile: '新应用' }, execute);
});
afterEach(() => { client.close(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('creates only a new profile, sends the secret through stdin, and verifies persisted identity', async () => {
  const result = await client.configureApp('新应用', 'feishu', { credentials: { appId: 'cli_fixture', secret: 'private-secret' } });
  expect(result).toEqual({ profile: '新应用', appId: 'cli_fixture', brand: 'feishu' });
  const init = execute.mock.calls.map(([r]) => r).find(r => r.args.includes('init'))!;
  expect(init.stdin).toBe('private-secret\n'); expect(init.args.join(' ')).not.toContain('private-secret');
  expect(init.args).toContain('--app-secret-stdin'); expect(init.args).toContain('--name=新应用');
  expect(execute.mock.calls.flatMap(([r]) => r.args)).not.toContain('switch');
});
it.each(['name', 'appId'])('refuses to overwrite an existing %s before submitting credentials', async field => {
  profiles = [{ name: field === 'name' ? '新应用' : '已有应用', appId: field === 'appId' ? 'cli_fixture' : 'cli_other', brand: 'feishu', active: true }];
  await expect(client.configureApp('新应用', 'feishu', { credentials: { appId: 'cli_fixture', secret: 'secret' } })).rejects.toMatchObject({ code: 'configuration' });
  expect(execute).toHaveBeenCalledTimes(1);
});
it('does not roll back CLI configuration when its post-save probe fails', async () => {
  const original = execute.getMockImplementation()!;
  execute.mockImplementation(async req => {
    if (!req.args.includes('init')) return original(req);
    await original(req); return { code: 1, stdout: '', stderr: JSON.stringify({ ok: false, error: { type: 'network' } }) };
  });
  await expect(client.configureApp('新应用', 'feishu', { credentials: { appId: 'cli_fixture', secret: 'secret' } })).rejects.toMatchObject({ code: 'network' });
  expect((await client.profiles())[0].name).toBe('新应用');
  expect(execute.mock.calls.flatMap(([r]) => r.args)).not.toContain('logout');
});
it('publishes a streamed app authorization URL and PNG before waiting for completion', async () => {
  const original = execute.getMockImplementation()!; const onAuthorization = vi.fn();
  execute.mockImplementation(async req => {
    if (!req.args.includes('init')) return original(req);
    req.onStderr!(Buffer.from('scan\n  ' + url.slice(0, 25))); req.onStderr!(Buffer.from(url.slice(25) + '\n\nwaiting\n'));
    await vi.waitFor(() => expect(onAuthorization).toHaveBeenCalledTimes(1));
    return original(req);
  });
  await client.configureApp('新应用', 'feishu', { onAuthorization });
  expect(onAuthorization.mock.calls[0][0]).toMatchObject({ url, qrData: `data:image/png;base64,${png.toString('base64')}`, scopes: [] });
  const qrDir = execute.mock.calls.map(([r]) => r).find(r => r.args.includes('qrcode'))!.cwd;
  expect(fs.existsSync(qrDir)).toBe(false);
});
it('cancels QR work and emits no late event if app creation fails first', async () => {
  const original = execute.getMockImplementation()!; const notify = vi.fn(); let qrStopped = false;
  execute.mockImplementation(async req => {
    if (req.args.includes('qrcode')) return new Promise((_resolve, reject) => req.signal.addEventListener('abort', () => { qrStopped = true; reject(new LarkError('cancelled')); }, { once: true }));
    if (!req.args.includes('init')) return original(req);
    req.onStderr!(Buffer.from(`  ${url}\n`));
    return { code: 1, stdout: '', stderr: JSON.stringify({ ok: false, error: { type: 'network' } }) };
  });
  await expect(client.configureApp('新应用', 'feishu', { onAuthorization: notify })).rejects.toMatchObject({ code: 'network' });
  expect(qrStopped).toBe(true); expect(notify).not.toHaveBeenCalled();
});
it('stops application creation if QR generation fails, returning only a stable error', async () => {
  const original = execute.getMockImplementation()!; const notify = vi.fn(); let stopped = false;
  execute.mockImplementation(async req => {
    if (req.args.includes('qrcode')) throw new Error('private internal diagnostic');
    if (!req.args.includes('init')) return original(req);
    req.onStderr!(Buffer.from(`  ${url}\n`));
    return new Promise((_resolve, reject) => req.signal.addEventListener('abort', () => { stopped = true; reject(new LarkError('cancelled')); }, { once: true }));
  });
  await expect(client.configureApp('新应用', 'feishu', { onAuthorization: notify })).rejects.toMatchObject({ code: 'cli_failed', message: 'Lark cli_failed' });
  expect(stopped).toBe(true); expect(notify).not.toHaveBeenCalled();
});
it('returns only public device-flow fields, preserves the opaque URL and consumes the receipt once', async () => {
  const result = await client.beginLogin(['documents']);
  expect(result).toMatchObject({ url, qrData: `data:image/png;base64,${png.toString('base64')}`, scopes });
  expect(JSON.stringify(result)).not.toContain('private-device-code');
  expect(execute.mock.calls.find(([r]) => r.args.includes('--no-wait'))![0].args).toContain(`--scope=${scopes.join(' ')}`);
  expect(await client.completeLogin()).toMatchObject({ verified: true, openId: 'ou_fixture' });
  await expect(client.completeLogin()).rejects.toMatchObject({ code: 'authorization_expired' });
  expect(execute.mock.calls.every(([r]) => r.args[0] === '--profile=新应用')).toBe(true);
});
it.each(['app', 'user', 'verified', 'scopes', 'granted'])('rejects changed or incomplete %s after user authorization', async mode => {
  await client.beginLogin(['documents']); const original = execute.getMockImplementation()!;
  execute.mockImplementation(async req => {
    if (req.args.includes('status')) {
      const next = status();
      if (mode === 'app') next.appId = 'cli_other';
      if (req.args.includes('--verify')) {
        if (mode === 'user') next.identities.user.openId = 'ou_other';
        if (mode === 'verified') next.verified = false;
        if (mode === 'scopes') next.identities.user.scope = '';
      }
      return ok(next);
    }
    if (mode === 'granted' && req.args.some(a => a.startsWith('--device-code='))) return ok({ event: 'authorization_complete', user_open_id: 'ou_fixture', missing: [], granted: [] });
    return original(req);
  });
  await expect(client.completeLogin()).rejects.toMatchObject({ code: mode === 'app' || mode === 'user' ? 'identity_changed' : mode === 'verified' ? 'unauthorized' : 'missing_scope' });
});
it('reports missing scopes from a completed authorization that exited nonzero', async () => {
  await client.beginLogin(['documents']); const original = execute.getMockImplementation()!;
  execute.mockImplementation(async req => req.args.some(a => a.startsWith('--device-code=')) ?
    { code: 1, stdout: JSON.stringify({ event: 'authorization_complete', missing: ['search:docs:read'], warning: { message: 'secret' } }), stderr: 'diagnostic text' } : original(req));
  await expect(client.completeLogin()).rejects.toMatchObject({ code: 'missing_scope', missingScopes: ['search:docs:read'], message: 'Lark missing_scope' });
});
it('rejects an expired receipt before polling and clears it on close', async () => {
  await client.beginLogin(['documents']); const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 601_000);
  await expect(client.completeLogin()).rejects.toMatchObject({ code: 'authorization_expired' });
  vi.restoreAllMocks(); await client.beginLogin(['documents']); client.close();
  await expect(client.completeLogin()).rejects.toMatchObject({ code: 'authorization_expired' });
  expect(execute.mock.calls.some(([r]) => r.args.some(a => a.startsWith('--device-code=')))).toBe(false);
});
it('serializes authorization attempts rather than exchanging device receipts', async () => {
  const original = execute.getMockImplementation()!; let finish!: () => void;
  execute.mockImplementation(async req => { if (req.args.includes('--no-wait')) await new Promise<void>(resolve => { finish = resolve; }); return original(req); });
  const first = client.beginLogin(['documents']);
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  await expect(client.beginLogin(['wiki'])).rejects.toMatchObject({ code: 'busy' });
  finish(); await first;
  expect(await client.completeLogin()).toMatchObject({ verified: true });
});
it.each(['not-png', 'oversized', 'symlink'])('rejects %s QR output and cleans its private directory', async mode => {
  const original = execute.getMockImplementation()!; let qrDir = '';
  execute.mockImplementation(async req => {
    if (!req.args.includes('qrcode')) return original(req);
    qrDir = req.cwd; const file = path.join(qrDir, 'authorization.png');
    if (mode === 'symlink') { fs.writeFileSync(path.join(dir, 'other.png'), png); fs.symlinkSync(path.join(dir, 'other.png'), file); }
    else fs.writeFileSync(file, mode === 'oversized' ? Buffer.alloc(128 * 1024 + 1) : Buffer.from('html'));
    return ok({ ok: true });
  });
  await expect(client.beginLogin(['documents'])).rejects.toBeInstanceOf(LarkError);
  expect(fs.existsSync(qrDir)).toBe(false);
});
it.each(['http://accounts.feishu.cn/x', 'https://accounts.feishu.cn.evil.test/x', 'https://user:secret@accounts.feishu.cn/x',
  'https://accounts.feishu.cn:8443/x', 'https://accounts.larksuite.com/x', 'https://accounts.feishu.cn/\nx'])('rejects an unexpected authorization URL: %s', value => {
  expect(() => larkAuthorizationUrl(value, 'feishu')).toThrow('invalid_response');
});
