import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { EmailAccountStatus } from '../shared/protocol.js';

interface SecretStorage {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export interface EmailAccountOptions {
  baseUrl: string;
  tenantId: string;
  storePath: string;
  safeStorage: SecretStorage;
  fetch?: typeof fetch;
  now?: () => number;
}

type Session = { email: string; token: string; expiresAt: number; baseUrl: string; tenantId: string };
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const remoteErrors = new Set(['invalid_email', 'invalid_code_format', 'invalid_code', 'rate_limited',
  'account_disabled', 'unknown_tenant', 'mail_unavailable', 'service_unavailable']);
const responseLimit = 16 * 1024;

function normalizeEmail(value: string) {
  if (typeof value !== 'string' || value.length > 512) throw new Error('invalid_email');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('invalid_email');
  return email;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function jsonBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('service_unavailable');
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > responseLimit) {
        await reader.cancel();
        throw new Error('service_unavailable');
      }
      chunks.push(Buffer.from(value));
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (record(parsed)) return parsed;
  } catch { /* Never propagate response text or a transport error to the UI. */ }
  finally { reader.releaseLock(); }
  throw new Error('service_unavailable');
}

export function createEmailAccount(options: EmailAccountOptions) {
  const { tenantId, storePath, safeStorage } = options;
  const url = new URL(options.baseUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tenantId)) throw new Error('unknown_tenant');
  const baseUrl = url.href.replace(/\/+$/, '');
  const now = options.now ?? Date.now;
  const transport = options.fetch ?? fetch;
  let current: Session | null = null;
  let loaded = false;
  let loginInFlight = false;
  let generation = 0;

  function canPersist() {
    try {
      return safeStorage.isEncryptionAvailable() &&
        (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend?.() !== 'basic_text');
    } catch { return false; }
  }

  function clearDisk() {
    try { fs.rmSync(storePath, { force: true }); }
    catch { throw new Error('session_storage_error'); }
  }

  function session() {
    if (!loaded) {
      if (canPersist()) {
        let bytes: Buffer | undefined;
        try {
          const info = fs.lstatSync(storePath);
          if (info.isFile() && info.size <= responseLimit) bytes = fs.readFileSync(storePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('session_storage_error');
        }
        if (bytes) {
          try {
            const saved: unknown = JSON.parse(safeStorage.decryptString(bytes));
            if (record(saved) && saved.baseUrl === baseUrl && saved.tenantId === tenantId &&
              typeof saved.email === 'string' && saved.email === normalizeEmail(saved.email) &&
              typeof saved.token === 'string' && tokenPattern.test(saved.token) &&
              typeof saved.expiresAt === 'number' && Number.isSafeInteger(saved.expiresAt)) {
              current = { baseUrl, tenantId, email: saved.email, expiresAt: saved.expiresAt, token: saved.token };
            }
          } catch { /* An unreadable or obsolete cache supplies no identity. */ }
        }
      }
      loaded = true;
    }
    if (current && current.expiresAt <= now()) {
      current = null;
      clearDisk();
    }
    return current;
  }

  function persist(value: Session) {
    if (!canPersist()) { clearDisk(); return; }
    let encrypted: Buffer;
    try { encrypted = safeStorage.encryptString(JSON.stringify(value)); }
    catch { clearDisk(); return; } // The OS keychain can lock after the availability check.
    const tmp = storePath + '.' + randomUUID();
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, encrypted, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, storePath);
    } catch { throw new Error('session_storage_error'); }
    finally { try { fs.rmSync(tmp, { force: true }); } catch { /* Encrypted temporary file. */ } }
  }

  async function post(route: 'code' | 'login' | 'logout', body: Record<string, string>, bearer?: string) {
    let response: Response;
    try {
      response = await transport(baseUrl + '/' + route, { method: 'POST', credentials: 'omit',
        headers: { 'content-type': 'application/json', ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) },
        redirect: 'error', signal: AbortSignal.timeout(15000), body: JSON.stringify({ tenant_id: tenantId, ...body }) });
    } catch { throw new Error('network_error'); }
    if (route === 'logout' && response.status === 204) return {};
    const data = await jsonBody(response);
    if (!response.ok) throw new Error(typeof data.error === 'string' && remoteErrors.has(data.error) ? data.error : 'service_unavailable');
    if (route === 'logout' || response.status !== (route === 'code' ? 202 : 200)) throw new Error('service_unavailable');
    return data;
  }

  async function revoke(token: string) {
    try { await post('logout', {}, token); return true; }
    catch { return false; }
  }

  return {
    status(): EmailAccountStatus {
      const active = session();
      return active ? { email: active.email, expiresAt: active.expiresAt } : null;
    },

    async sendCode(input: string) {
      const data = await post('code', { email: normalizeEmail(input) });
      if (typeof data.expires_in !== 'number' || !Number.isSafeInteger(data.expires_in) ||
          data.expires_in <= 0 || data.expires_in > 3600) throw new Error('service_unavailable');
      return { expiresIn: data.expires_in };
    },

    async login(input: string, code: string): Promise<NonNullable<EmailAccountStatus>> {
      const email = normalizeEmail(input);
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new Error('invalid_code_format');
      if (loginInFlight || session()) throw new Error('account_busy');
      const startingGeneration = generation;
      loginInFlight = true;
      try {
        const data = await post('login', { email, code });
        if (!record(data.user) || data.user.tenant_id !== tenantId || data.user.email !== email ||
          typeof data.user.id !== 'string' || !data.user.id || typeof data.access_token !== 'string' ||
          !tokenPattern.test(data.access_token) || typeof data.expires_in !== 'number' ||
          !Number.isSafeInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 7 * 86400) throw new Error('service_unavailable');
        const value = { email, baseUrl, tenantId, expiresAt: now() + data.expires_in * 1000, token: data.access_token };
        try {
          if (startingGeneration !== generation) throw new Error('account_busy');
          persist(value);
        } catch (error) {
          await revoke(value.token);
          throw error;
        }
        current = value;
        return { email, expiresAt: value.expiresAt };
      } finally { loginInFlight = false; }
    },

    async logout() {
      generation++;
      const active = session();
      clearDisk();
      current = null;
      return { revoked: active ? await revoke(active.token) : true };
    },
  };
}
