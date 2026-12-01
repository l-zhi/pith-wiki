import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmailAccount } from '../src/main/emailAccount.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-email-session-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const token = 'ABCdef01234'.repeat(4).slice(0, 43);
const email = 'reader+test@example.com';
const user = { email, id: 'account-id', role: 'member', tenant_id: 'pith-test' };
const success = () => Response.json({ user, expires_in: 604800, access_token: token });
function setup() {
  // Reversible fake for testing the Electron safeStorage boundary.
  const safeStorage = { isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((s: string) => Buffer.from(s).reverse()), decryptString: vi.fn((b: Buffer) => Buffer.from(b).reverse().toString()) };
  const transport = vi.fn<typeof fetch>();
  const options = { baseUrl: 'https://service.test/v1/auth/', tenantId: 'pith-test', safeStorage, fetch: transport,
    storePath: path.join(dir, 'session'), now: vi.fn(() => 1000) };
  const app = createEmailAccount(options);
  return { app, options, transport };
}

describe('main-owned email accounts', () => {
  it('opens a local profile without consulting the keychain when the tenant has no session', () => {
    const { options } = setup();
    fs.writeFileSync(path.join(dir, 'pith-test.session'), 'old test session');
    expect(createEmailAccount({ ...options, tenantId: 'pith', storePath: path.join(dir, 'pith.session') }).status()).toBeNull();
    expect(options.safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, 'pith-test.session'), 'utf8')).toBe('old test session');
  });

  it('normalizes the address, preserves leading zeros, and returns the display DTO', async () => {
    const { app, transport, options } = setup();
    transport.mockResolvedValueOnce(Response.json({ expires_in: 300 }, { status: 202 })).mockResolvedValueOnce(success());
    expect(await app.sendCode(' Reader+test@Example.COM ')).toEqual({ expiresIn: 300 });
    expect(await app.login(email, '000123')).toEqual({ email, expiresAt: 604801000 });
    expect(transport.mock.calls.map(([u, init]) => [u, init?.method, JSON.parse(String(init?.body)), init?.redirect])).toEqual([
      ['https://service.test/v1/auth/code', 'POST', { tenant_id: 'pith-test', email }, 'error'],
      ['https://service.test/v1/auth/login', 'POST', { tenant_id: 'pith-test', email, code: '000123' }, 'error'],
    ]);
    expect(options.safeStorage.encryptString).toHaveBeenCalledOnce();
    const stored = fs.readFileSync(options.storePath);
    expect(stored.includes(token)).toBe(false);
    expect(stored.includes(email)).toBe(false);
    expect(createEmailAccount(options).status()).toEqual(app.status());
    options.now.mockReturnValue(604801000);
    expect(app.status()).toBeNull();
    expect(fs.existsSync(options.storePath)).toBe(false);
  });

  it('keeps a valid login in memory when secret storage is unavailable', async () => {
    const { app, options, transport } = setup();
    options.safeStorage.isEncryptionAvailable.mockReturnValue(false);
    transport.mockResolvedValueOnce(success());
    await app.login(email, '123456');
    expect(app.status()?.email).toBe(email);
    expect(options.safeStorage.encryptString).not.toHaveBeenCalled();
    expect(fs.existsSync(options.storePath)).toBe(false);
    expect(createEmailAccount(options).status()).toBeNull();
  });

  it('continues in memory when the OS keychain locks during encryption', async () => {
    const { app, options, transport } = setup();
    options.safeStorage.encryptString.mockImplementation(() => { throw new Error('locked'); });
    transport.mockResolvedValueOnce(success());
    await app.login(email, '123456');
    expect(app.status()?.email).toBe(email);
    expect(fs.existsSync(options.storePath)).toBe(false);
    expect(createEmailAccount(options).status()).toBeNull();
  });

  it.each([true, false])('removes local session on logout with remote success=%s', async ok => {
    const { app, options, transport } = setup();
    transport.mockResolvedValueOnce(success());
    await app.login(email, '123456');
    if (ok) transport.mockResolvedValueOnce(new Response(null, { status: 204 }));
    else transport.mockRejectedValueOnce(new Error('internal transport details'));
    expect(await app.logout()).toEqual({ revoked: ok });
    expect(createEmailAccount(options).status()).toBeNull();
    expect(transport.mock.calls.at(-1)).toMatchObject([
      'https://service.test/v1/auth/logout', { headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ tenant_id: 'pith-test' }) },
    ]);
  });

  it('never resumes a token for a different origin or tenant', async () => {
    const { app, transport, options } = setup();
    transport.mockResolvedValueOnce(success());
    await app.login(email, '123456');
    expect(createEmailAccount({ ...options, tenantId: 'pith' }).status()).toBeNull();
    expect(createEmailAccount({ ...options, baseUrl: 'https://other.test/v1/auth' }).status()).toBeNull();
    expect(() => createEmailAccount({ ...options, baseUrl: 'http://service.test/v1/auth' })).toThrow('unknown_tenant');
  });

  it('rejects overlapping logins and revokes a late login after logout', async () => {
    const { app, transport, options } = setup();
    let finish!: (response: Response) => void;
    transport.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const pending = app.login(email, '123456');
    await expect(app.login(email, '123456')).rejects.toThrow('account_busy');
    await app.logout();
    finish(success());
    await expect(pending).rejects.toThrow('account_busy');
    expect(transport.mock.calls[1][0]).toMatch(/logout$/);
    expect(app.status()).toBeNull();
    expect(fs.existsSync(options.storePath)).toBe(false);
  });

  it('rejects invalid response identity and exposes only allowed server errors', async () => {
    const { app, transport } = setup();
    await expect(app.login(email, '1234')).rejects.toThrow('invalid_code_format');
    await expect(app.sendCode('bad')).rejects.toThrow('invalid_email');
    expect(transport).not.toHaveBeenCalled();
    transport.mockResolvedValueOnce(Response.json({ error: 'rate_limited' }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ error: 'unexpected private detail' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ user: { ...user, email: 'other@example.com' }, access_token: token, expires_in: 10 }));
    await expect(app.sendCode(email)).rejects.toThrow('rate_limited');
    await expect(app.login(email, '123456')).rejects.toThrow('service_unavailable');
    await expect(app.login(email, '123456')).rejects.toThrow('service_unavailable');
    expect(app.status()).toBeNull();
  });

  it('does not persist a malformed session or oversized server response', async () => {
    const { app, transport, options } = setup();
    fs.writeFileSync(options.storePath, 'broken');
    expect(app.status()).toBeNull();
    transport.mockResolvedValueOnce(new Response('a'.repeat(18000)));
    await expect(app.login(email, '123456')).rejects.toThrow('service_unavailable');
    expect(app.status()).toBeNull();
  });
});
