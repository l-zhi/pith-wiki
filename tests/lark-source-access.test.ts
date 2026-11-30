import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { ContextAssembler } from '../src/wiki/assembler.js';
import { sourceAccessFromQueue } from '../src/wiki/sourceAccess.js';
import { checkImportedLarkPermission } from '../src/skills/larkSourceAccess.js';
import { importLarkDocument } from '../src/skills/larkImport.js';
import type { LarkCommand, LarkIdentity } from '../src/skills/lark.js';

const identity: LarkIdentity = { appId: 'cli_fixture', brand: 'feishu', openId: 'ou_fixture' };
const stamp = '2026-11-11T00:00:00Z';
let dir: string, root: string, config: string, jobId: string, source: string, wikiPath: string;
let library: LibraryService, queue: QueueStore, allowed: boolean;
const ok = (data: unknown) => ({ code: 0, stderr: '', stdout: JSON.stringify(data) });
const status = () => ({ ...identity, identity: 'user', identities: { user: { available: true, verified: true, status: 'ready', openId: identity.openId } } });
const execute = vi.fn(async (_request: LarkCommand) => ok({}));
const connect = (extra: Record<string, unknown> = {}) => fs.writeFileSync(config, JSON.stringify({ unrelated: { preserved: true },
  larkConnection: { ...identity, profile: 'fixture', enabled: true, capabilities: ['documents'], testedAt: stamp, ...extra } }));
const options = () => ({ wikiRoot: root, queue, jobId, cwd: dir, file: config, env: { PATH: dir }, execute, assertCurrent: () => {} });
const reopen = () => {
  queue = new QueueStore(queue.path);
  return new LibraryService(root, { persist: false, sourceAccess: () => sourceAccessFromQueue(root, queue) });
};
const snapshot = () => ({ original: fs.readFileSync(source), wiki: fs.readFileSync(path.join(root, wikiPath)), config: fs.readFileSync(config) });
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-source-access-')));
  root = path.join(dir, 'wiki'); fs.mkdirSync(root); config = path.join(dir, 'config.json'); connect();
  fs.writeFileSync(path.join(dir, 'lark-cli'), '', { mode: 0o700 });
  queue = new QueueStore(path.join(dir, 'queue.json')); library = new LibraryService(root, { persist: false });
  const imported = importLarkDocument({ identity, document: { document_id: 'doc1', content: '# 文档\n\n原始文字' },
    reference: 'https://tenant.feishu.cn/wiki/old-alias', collection: '飞书', library, queue, assertCurrent: () => {} });
  jobId = imported.jobId!; source = queue.load().jobs[jobId].file!;
  const old = library.put({ id: 'old', title: '同名资料', collection: '飞书', content: 'needle 旧 Wiki 手工正文', summary: 'needle',
    tags: [], links: [], source: { type: 'file', value: source }, updated: stamp });
  wikiPath = old.wikiPath!;
  const wiki = path.join(root, wikiPath);
  fs.writeFileSync(wiki, fs.readFileSync(wiki, 'utf8').replace('---\n', '---\nunknown: keep\n').replaceAll('\n', '\r\n'));
  queue.mutate(s => { Object.assign(s.jobs[jobId], { status: 'completed', finalWikiPath: wikiPath, finalEntryId: old.id,
    completedAt: stamp, legacyField: { preserve: ['all', 'fields'] }, lastError: 'old diagnostic' }); });
  allowed = false; execute.mockReset().mockImplementation(async req => {
    if (req.args.includes('status')) return ok(status());
    if (!req.args.includes('permission.members')) throw new Error('No document fetch or model call is allowed');
    return ok({ ok: true, identity: 'user', data: { auth_result: allowed } });
  });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('persists denial on only the existing import job and enforces it after rebuilding services', async () => {
  const before = snapshot(), oldJob = queue.load().jobs[jobId];
  expect(await checkImportedLarkPermission(options())).toMatchObject({ auth_result: false, jobId });
  const current = queue.load().jobs[jobId];
  expect(current.pithSourceAccess).toMatchObject({ format: 'pith-source-access', version: 1, provider: 'lark',
    documentId: 'doc1', state: 'denied', observationId: expect.any(String) });
  const { pithSourceAccess: _receipt, ...rest } = current;
  expect(rest).toEqual(oldJob); expect(Object.keys(queue.load().jobs)).toEqual([jobId]);
  const reader = reopen(); expect(reader.list()).toEqual([]); expect(reader.get('old')).toBeNull();
  expect(new ContextAssembler(reader).query('needle').context).toBe('');
  expect(() => reader.assertReadablePath(source)).toThrow('权限已撤销'); expect(snapshot()).toEqual(before);
  expect(execute.mock.calls[1][0].args).toContain('--type=docx'); expect(execute.mock.calls[1][0].args).toContain('--token=doc1');
  expect(execute.mock.calls).toHaveLength(3);
});

it('disconnect and reconnect leave a prior denial intact; only a fresh permission grant restores it', async () => {
  const before = snapshot(); await checkImportedLarkPermission(options());
  connect({ enabled: false }); const deniedState = fs.readFileSync(queue.path);
  expect(reopen().list()).toEqual([]);
  await expect(checkImportedLarkPermission(options())).rejects.toMatchObject({ code: 'disabled' });
  expect(fs.readFileSync(queue.path)).toEqual(deniedState);
  connect(); expect(reopen().list()).toEqual([]);
  allowed = true; expect(await checkImportedLarkPermission(options())).toMatchObject({ auth_result: true });
  expect(reopen().list()).toHaveLength(1); expect(queue.load().jobs[jobId]).toMatchObject({ status: 'completed', finalWikiPath: wikiPath });
  expect(queue.load().jobs[jobId].pithSourceAccess).toMatchObject({ state: 'allowed' });
  expect(fs.readFileSync(source)).toEqual(before.original); expect(fs.readFileSync(path.join(root, wikiPath))).toEqual(before.wiki);
});

it('does not infer denial from a disconnected account with no recorded restriction', () => {
  const state = fs.readFileSync(queue.path); connect({ enabled: false });
  expect(reopen().list()).toHaveLength(1); expect(fs.readFileSync(queue.path)).toEqual(state);
});

it.each(['authentication', 'authorization', 'network', 'malformed', 'bot', 'changed-user'] as const)(
  'a failed %s recheck cannot clear an existing denial', async failure => {
    await checkImportedLarkPermission(options()); const state = fs.readFileSync(queue.path); let checks = 0;
    execute.mockImplementation(async req => {
      if (req.args.includes('status')) {
        const result = status(); if (++checks === 2 && failure === 'changed-user') result.identities.user.openId = 'ou_other';
        return ok(result);
      }
      if (failure === 'malformed') return ok({ ok: true, identity: 'user', data: { auth_result: 'true' } });
      if (failure === 'bot') return ok({ ok: true, identity: 'bot', data: { auth_result: true } });
      if (failure === 'changed-user') return ok({ ok: true, identity: 'user', data: { auth_result: true } });
      return { code: 1, stdout: '', stderr: JSON.stringify({ ok: false, error: { type: failure, message: 'private error' } }) };
    });
    await expect(checkImportedLarkPermission(options())).rejects.toThrow();
    expect(fs.readFileSync(queue.path)).toEqual(state); expect(reopen().list()).toEqual([]);
  });

it.each([{ appId: 'cli_other' }, { openId: 'ou_other' }, { brand: 'lark' }])('rejects a different saved identity %j before querying the remote object', async changed => {
  connect(changed); const state = fs.readFileSync(queue.path);
  await expect(checkImportedLarkPermission(options())).rejects.toMatchObject({ code: 'identity_changed' });
  expect(execute).not.toHaveBeenCalled(); expect(fs.readFileSync(queue.path)).toEqual(state);
});

it('checks an already imported Wiki-node document with the selected wiki capability without fetching its body', async () => {
  connect({ capabilities: ['wiki'] });
  await checkImportedLarkPermission(options()); expect(reopen().list()).toEqual([]);
  expect(execute.mock.calls[1][0].args).toContain('--token=doc1');
  expect(execute.mock.calls.some(([req]) => req.args.includes('+fetch'))).toBe(false);
});

it.each(['cancel', 'disconnect', 'identity', 'host-closed'] as const)('rejects a result after %s without a late queue write', async change => {
  const controller = new AbortController(); let closed = false;
  execute.mockImplementation(async req => {
    if (req.args.includes('status')) return ok(status());
    if (change === 'cancel') controller.abort();
    if (change === 'disconnect') connect({ enabled: false });
    if (change === 'identity') connect({ openId: 'ou_other' });
    if (change === 'host-closed') closed = true;
    return ok({ ok: true, identity: 'user', data: { auth_result: false } });
  });
  const state = fs.readFileSync(queue.path);
  await expect(checkImportedLarkPermission({ ...options(), signal: controller.signal,
    assertCurrent: () => { if (closed) throw new Error('host closed'); } })).rejects.toThrow();
  expect(fs.readFileSync(queue.path)).toEqual(state); expect(reopen().list()).toHaveLength(1);
});

it('refuses a read-only host before any remote check or mutation', async () => {
  const state = fs.readFileSync(queue.path);
  await expect(checkImportedLarkPermission({ ...options(), assertCurrent: () => { throw new Error('read only'); } })).rejects.toThrow('read only');
  expect(execute).not.toHaveBeenCalled(); expect(fs.readFileSync(queue.path)).toEqual(state);
});

it('a stale grant cannot replace a newer denial even when both timestamps are identical', async () => {
  vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(stamp);
  await checkImportedLarkPermission(options());
  let release!: () => void, started = false;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const stale = checkImportedLarkPermission({ ...options(), execute: async req => {
    if (req.args.includes('status')) return ok(status());
    started = true; await waiting; return ok({ ok: true, identity: 'user', data: { auth_result: true } });
  } });
  const settled = stale.then(() => 'unexpected success', error => error.code);
  try {
    await vi.waitFor(() => expect(started).toBe(true));
    await checkImportedLarkPermission(options()); const newer = fs.readFileSync(queue.path);
    release(); expect(await settled).toBe('permission_conflict'); expect(fs.readFileSync(queue.path)).toEqual(newer);
    expect(reopen().list()).toEqual([]);
  } finally { release(); await settled; }
});

it('merges into the current job so worker changes made during the remote check survive', async () => {
  execute.mockImplementation(async req => {
    if (req.args.includes('status')) return ok(status());
    queue.mutate(s => { s.jobs[jobId].lastError = 'updated by worker'; s.jobs[jobId].newWorkerField = { retained: true }; });
    return ok({ ok: true, identity: 'user', data: { auth_result: false } });
  });
  await checkImportedLarkPermission(options());
  expect(queue.load().jobs[jobId]).toMatchObject({ status: 'completed', lastError: 'updated by worker', newWorkerField: { retained: true },
    legacyField: { preserve: ['all', 'fields'] } });
});

it.each(['body-changed', 'job-rebound', 'duplicate-job'] as const)('does not commit when %s during the check', async changed => {
  let current!: Buffer;
  execute.mockImplementation(async req => {
    if (req.args.includes('status')) return ok(status());
    if (changed === 'body-changed') fs.appendFileSync(source, '\nlocal modification');
    if (changed === 'job-rebound') queue.mutate(s => { s.jobs[jobId].file = path.join(dir, 'other.md'); });
    if (changed === 'duplicate-job') queue.mutate(s => { s.jobs.copy = { ...s.jobs[jobId], id: 'copy' }; });
    current = fs.readFileSync(queue.path);
    return ok({ ok: true, identity: 'user', data: { auth_result: false } });
  });
  await expect(checkImportedLarkPermission(options())).rejects.toMatchObject({ code: changed === 'body-changed' ? 'source_changed' : 'permission_conflict' });
  expect(fs.readFileSync(queue.path)).toEqual(current);
});

it('preserves unrelated metadata at the receipt key and refuses to overwrite it', async () => {
  queue.mutate(s => { s.jobs[jobId].pithSourceAccess = { userDefined: 'legacy metadata' }; });
  const state = fs.readFileSync(queue.path);
  expect(reopen().list()).toHaveLength(1);
  await expect(checkImportedLarkPermission(options())).rejects.toMatchObject({ code: 'invalid_access_receipt' });
  expect(execute).not.toHaveBeenCalled(); expect(fs.readFileSync(queue.path)).toEqual(state);
});

it.each(['unsupported-version', 'invalid-binding', 'invalid-state'] as const)('fails closed on a recognized %s receipt without resetting it', async broken => {
  await checkImportedLarkPermission(options());
  queue.mutate(s => { const record = s.jobs[jobId].pithSourceAccess as Record<string, unknown>;
    if (broken === 'unsupported-version') record.version = 2;
    if (broken === 'invalid-binding') record.documentId = 'other';
    if (broken === 'invalid-state') record.state = 'unknown';
  });
  const state = fs.readFileSync(queue.path);
  expect(() => reopen().list()).toThrow(); expect(fs.readFileSync(queue.path)).toEqual(state);
});

it('retains denial when the imported source goes missing instead of clearing it on recheck failure', async () => {
  await checkImportedLarkPermission(options()); fs.unlinkSync(source); const state = fs.readFileSync(queue.path);
  expect(reopen().list()).toEqual([]);
  await expect(checkImportedLarkPermission(options())).rejects.toMatchObject({ code: 'missing_source' });
  expect(fs.readFileSync(queue.path)).toEqual(state);
});

it('does not use a queue path that points outside imported snapshots or follows a substituted symlink', async () => {
  const outside = path.join(dir, 'outside.md'); fs.copyFileSync(source, outside); fs.unlinkSync(source); fs.symlinkSync(outside, source);
  const state = fs.readFileSync(queue.path);
  await expect(checkImportedLarkPermission(options())).rejects.toMatchObject({ code: 'invalid_source' });
  queue.mutate(s => { s.jobs[jobId].file = outside; }); const rebound = fs.readFileSync(queue.path);
  await expect(checkImportedLarkPermission(options())).rejects.toMatchObject({ code: 'invalid_source' });
  expect(execute).not.toHaveBeenCalled(); expect(fs.readFileSync(queue.path)).toEqual(rebound); expect(rebound).not.toEqual(state);
});

it('leaves the same remote object imported under another account readable and unchanged', async () => {
  const other = importLarkDocument({ identity: { ...identity, openId: 'ou_other' }, document: { document_id: 'doc1', content: '# 文档\n\n另一个账号' },
    reference: 'doc1', collection: '飞书', library, queue, assertCurrent: () => {} });
  const second = queue.load().jobs[other.jobId!]; expect(second).toBeDefined();
  const otherWiki = library.put({ id: 'other', title: '同名资料', collection: '飞书', content: '另一个账号的内容', summary: '', tags: [], links: [],
    source: { type: 'file', value: second.file }, updated: stamp });
  const bytes = fs.readFileSync(second.file!); await checkImportedLarkPermission(options());
  expect(reopen().list().map(e => e.wikiPath)).toEqual([otherWiki.wikiPath]);
  expect(queue.load().jobs[other.jobId!]).toEqual(second); expect(fs.readFileSync(second.file!)).toEqual(bytes);
});
