import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginLarkAccess } from '../src/skills/larkAccess.js';
import { readLarkData, larkReadTool } from '../src/tools/lark_read.js';
import { runCommandTool } from '../src/tools/run_command.js';
import type { ToolContext } from '../src/tools/index.js';

let dir: string, file: string, ctx: ToolContext;
let lifetime: AbortController, pending: Promise<unknown>[];
const record = () => ({ appId: 'cli_fixture', brand: 'feishu', openId: 'ou_fixture', profile: 'pith-fixture', enabled: true,
  capabilities: ['documents'], testedAt: new Date().toISOString() });
const store = (value = record()) => fs.writeFileSync(file, JSON.stringify({ larkConnection: value }));
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-access-')); file = path.join(dir, 'config.json');
  const fixture = fileURLToPath(new URL('./fixtures/lark-cli.mjs', import.meta.url));
  fs.writeFileSync(path.join(dir, 'lark-cli'), `#!${process.execPath}\nimport(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'authorized'), 'yes'); fs.writeFileSync(file, '{}');
  lifetime = new AbortController(); pending = [];
  vi.stubEnv('PITH_WIKI_CONFIG_PATH', file); vi.stubEnv('PATH', dir); vi.stubEnv('PITH_LARK_FIXTURE', 'auth'); vi.stubEnv('PITH_LARK_STATE_DIR', dir);
  ctx = { signal: lifetime.signal, config: { workspaceRoot: dir, maxToolPayloadBytes: 100000, commandTimeoutMs: 10000 }, approvedCommands: new Set(['lark-cli']),
    skillRegistry: { allowedCommands: () => new Set(['lark-cli', 'alias']) } } as unknown as ToolContext;
});
afterEach(async () => { lifetime.abort(); await Promise.allSettled(pending); vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

it('uses the saved profile and user for chat reads and refuses unselected capabilities', async () => {
  store(); expect(await larkReadTool.handler({ action: 'document', reference: 'doc1' }, ctx)).toMatchObject({ ok: true, body: expect.stringContaining('原始正文') });
  await expect(readLarkData({ action: 'spaces' }, { cwd: dir })).rejects.toMatchObject({ code: 'scope_denied' });
  store({ ...record(), openId: 'ou_other' });
  expect(await larkReadTool.handler({ action: 'document', reference: 'doc1' }, ctx)).toMatchObject({ ok: false, error: 'Lark identity_changed' });
});
it.each([true, false])('managed connection enabled=%s blocks unrestricted CLI and its symlink alias', async enabled => {
  store({ ...record(), enabled }); fs.symlinkSync(path.join(dir, 'lark-cli'), path.join(dir, 'alias'));
  for (const command of ['lark-cli', 'alias']) expect(await runCommandTool.handler({ command, args: ['docs', '+fetch', '--doc=doc1'] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('managed_connection') });
  expect(fs.existsSync(path.join(dir, 'reading'))).toBe(false);
});
it('unmanaged existing CLI use retains its normal approval behavior', async () => {
  expect(await runCommandTool.handler({ command: 'lark-cli', args: ['auth', 'status', '--json'] }, ctx)).toMatchObject({ ok: true });
  ctx.approvedCommands.clear();
  expect(await runCommandTool.handler({ command: 'lark-cli', args: ['auth', 'status', '--json'] }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining('approval') });
});
it('changing configuration aborts an already-running managed read and discards its result', async () => {
  store(); fs.writeFileSync(path.join(dir, 'hold-read'), 'yes');
  const work = readLarkData({ action: 'document', reference: 'doc1' }, { cwd: dir, signal: lifetime.signal }); pending.push(work);
  const rejected = expect(work).rejects.toThrow(/Lark (cancelled|disabled)/);
  await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'reading'))).toBe(true), { timeout: 5000 });
  store({ ...record(), enabled: false }); await rejected;
});
it('installing a managed policy aborts an already-approved legacy CLI read', async () => {
  fs.writeFileSync(path.join(dir, 'hold-read'), 'yes');
  const work = runCommandTool.handler({ command: 'lark-cli', args: ['docs', '+fetch', '--doc=doc1'] }, ctx); pending.push(work);
  await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'reading'))).toBe(true), { timeout: 5000 });
  store({ ...record(), enabled: false });
  expect(await work).toMatchObject({ ok: false, error: 'Lark managed_connection' });
});
it('cannot reuse a gate after identity policy changes or after close', () => {
  store(); const gate = beginLarkAccess('documents');
  store({ ...record(), openId: 'ou_changed' }); expect(() => gate.check()).toThrow('config_changed'); gate.close();
  expect(() => gate.check()).toThrow('cancelled');
});
it('invalid configuration fails closed rather than restoring unrestricted CLI use', async () => {
  fs.writeFileSync(file, '{broken');
  expect(await runCommandTool.handler({ command: 'lark-cli', args: [] }, ctx)).toMatchObject({ ok: false });
  expect(await larkReadTool.handler({ action: 'search', query: 'hi' }, ctx)).toMatchObject({ ok: false, error: 'Lark configuration' });
});
