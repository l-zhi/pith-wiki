import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionStore } from '../src/engine/sessionStore.js';
import { SessionManager, type AgentLike } from '../src/engine/sessionManager.js';
import { LibraryService } from '../../src/wiki/library.js';
import { writeFileTool } from '../../src/tools/write_file.js';
import type { ToolContext } from '../../src/tools/index.js';

let dir: string, root: string, source: string, store: SessionStore, manager: SessionManager, id: string, history: unknown[];
let publish: (ctx: ToolContext) => Promise<void>;
const content = 'a private generated report';
const reads = (source: string) => [
  { role: 'assistant', content: '', tool_calls: [{ id: 'read', function: { name: 'read_file', arguments: JSON.stringify({ path: source }) } }] },
  { role: 'tool', tool_call_id: 'read', content: JSON.stringify({ ok: true, path: source, content: 'source text' }) },
];
function context(): ToolContext {
  return { config: { wikiRoot: root, workspaceRoot: dir, digestCollection: 'reports', readOnly: false, maxToolPayloadBytes: 10000 },
    publishOutput: (file, bytes, action, staging) => manager.publishOutput(id, dir, file, bytes, action, staging),
  } as ToolContext;
}
const library = () => new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: [source], jobs: [],
  sessions: () => new SessionStore(path.join(dir, 'sessions')).sourceAccessRecords(dir) }) });
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-publication-')));
  root = path.join(dir, 'wiki'); fs.mkdirSync(root);
  source = path.join(dir, 'source.txt'); fs.writeFileSync(source, 'source text');
  store = new SessionStore(path.join(dir, 'sessions')); history = [];
  const agent: AgentLike = {
    async send() { history.push({ role: 'user', content: 'write report' }, ...reads(source)); await publish(context()); return 'done'; },
    exportHistory: () => structuredClone(history), restoreHistory: messages => { history = structuredClone(messages); },
  };
  manager = new SessionManager(store, () => ({ agent, model: 'fake' }), () => {}); id = manager.create().id;
  publish = async ctx => { await writeFileTool.handler({ path: 'result.txt', content }, ctx); };
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('persists actual output provenance before final turn history, without fabricating tool receipts', async () => {
  const file = path.join(root, 'reports/result.txt');
  publish = async ctx => {
    await writeFileTool.handler({ path: 'result.txt', content }, ctx);
    const stored = store.load(id)!;
    expect(stored.messages).toEqual([]);
    expect(stored.outputWrites.map(r => r.phase)).toEqual(['prepared', 'published']);
    expect(store.findOutputSessions(file).sessions).toMatchObject([{ id, relation: 'write' }]);
    expect(() => library().assertReadablePath(file)).toThrow('权限已撤销');
  };
  expect(await manager.send(id, 'write')).toEqual({ error: undefined });
  expect(store.load(id)!.messages).toHaveLength(3);
  expect(fs.readFileSync(file, 'utf8')).toBe(content);
});

it('does not attribute a different existing file when a numbered name is published', async () => {
  const old = path.join(root, 'reports/result.txt'); fs.mkdirSync(path.dirname(old)); fs.writeFileSync(old, 'old public file');
  expect(await manager.send(id, 'write')).toEqual({ error: undefined });
  expect(store.load(id)!.outputWrites.map(r => r.phase)).toEqual(['prepared', 'abandoned', 'prepared', 'published']);
  expect(() => library().assertReadablePath(old)).not.toThrow();
  expect(() => library().assertReadablePath(path.join(root, 'reports/result-2.txt'))).toThrow('权限已撤销');
  expect(fs.readFileSync(old, 'utf8')).toBe('old public file');
});

it('retains reuse evidence without changing existing equal bytes', async () => {
  const file = path.join(root, 'reports/result.txt'); fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, content);
  const before = fs.statSync(file);
  expect(await manager.send(id, 'write')).toEqual({ error: undefined });
  expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
  expect(() => library().assertReadablePath(file)).toThrow('权限已撤销');
});

it('does not create staging content if recording or syncing intent fails', async () => {
  vi.spyOn(store, 'syncDirectory').mockImplementationOnce(() => { throw new Error('sync failed'); });
  expect((await manager.send(id, 'write')).error).toContain('sync failed');
  expect(fs.readdirSync(path.join(root, 'reports'))).toEqual([]);
  expect(store.load(id)!.outputWrites.map(r => r.phase)).toEqual(['prepared']);
});

it('verifies complete bytes when publication succeeded but its completion record could not be saved', async () => {
  const append = store.appendOutputWrite.bind(store);
  vi.spyOn(store, 'appendOutputWrite').mockImplementation((sessionId, record, revision) => {
    if (record.phase === 'published') throw new Error('receipt disk full');
    return append(sessionId, record, revision);
  });
  expect((await manager.send(id, 'write')).error).toContain('receipt disk full');
  const file = path.join(root, 'reports/result.txt'), before = fs.readFileSync(path.join(dir, 'sessions', id + '.jsonl'));
  expect(() => library().assertReadablePath(file)).toThrow('权限已撤销');
  expect(fs.readFileSync(file, 'utf8')).toBe(content);
  expect(fs.readFileSync(path.join(dir, 'sessions', id + '.jsonl'))).toEqual(before);
  // No cache may hide a destination change when the JSONL has not changed.
  const records = new SessionStore(path.join(dir, 'sessions'));
  expect(records.sourceAccessRecords(dir)[0].incomplete).toBeUndefined();
  fs.writeFileSync(file, 'changed content');
  expect(records.sourceAccessRecords(dir)[0].incomplete).toBe(true);
  expect(() => library().list()).toThrow('记录不完整');
});

it('rejects writes against an externally changed session instead of replacing its bytes', async () => {
  const file = path.join(dir, 'sessions', id + '.jsonl');
  fs.appendFileSync(file, '{"type":"future","keep":true}\n'); const before = fs.readFileSync(file);
  await expect(manager.send(id, 'write')).rejects.toThrow('changed on disk');
  expect(fs.readFileSync(file)).toEqual(before); expect(fs.existsSync(path.join(root, 'reports'))).toBe(false);
});

it.each(['before-link', 'after-link', 'after-receipt'] as const)('recovers real process termination %s without replaying a tool', stage => {
  const moduleURL = (relative: string) => new URL(relative, import.meta.url).href;
  const output = path.join(root, 'reports/result.txt');
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs';
    import { SessionStore } from ${JSON.stringify(moduleURL('../src/engine/sessionStore.ts'))};
    import { SessionManager } from ${JSON.stringify(moduleURL('../src/engine/sessionManager.ts'))};
    import { writeFileTool } from ${JSON.stringify(moduleURL('../../src/tools/write_file.ts'))};
    const store = new SessionStore(${JSON.stringify(path.join(dir, 'child-sessions'))});
    const history = []; let manager, id;
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (to === ${JSON.stringify(output)} && ${JSON.stringify(stage)} === 'before-link') process.kill(process.pid, 'SIGKILL');
      const result = link(from, to);
      if (to === ${JSON.stringify(output)} && ${JSON.stringify(stage)} === 'after-link') process.kill(process.pid, 'SIGKILL');
      return result;
    };
    const agent = { exportHistory: () => structuredClone(history), restoreHistory: () => {}, async send() {
      history.push(...${JSON.stringify(reads(source))});
      await writeFileTool.handler({ path: 'result.txt', content: ${JSON.stringify(content)} }, {
        config: { wikiRoot: ${JSON.stringify(root)}, workspaceRoot: ${JSON.stringify(dir)}, digestCollection: 'reports', readOnly: false, maxToolPayloadBytes: 10000 },
        publishOutput: (file, bytes, action, staging) => manager.publishOutput(id, ${JSON.stringify(dir)}, file, bytes, action, staging),
      });
      process.kill(process.pid, 'SIGKILL');
    }};
    manager = new SessionManager(store, () => ({ agent, model: 'fake' }), () => {});
    id = manager.create().id;
    await manager.send(id, 'write');
  `], { env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.node.json', import.meta.url)) }, timeout: 15000 });
  expect(child.error).toBeUndefined(); expect(child.signal, child.stderr.toString()).toBe('SIGKILL');
  const restarted = new SessionStore(path.join(dir, 'child-sessions'));
  const session = restarted.list()[0], loaded = restarted.load(session.id)!;
  expect(loaded.messages).toEqual([]);
  const record = loaded.outputWrites[0]; expect(record.phase).toBe('prepared');
  const protectedLibrary = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: [source], jobs: [], sessions: () => restarted.sourceAccessRecords(dir) }) });
  const before = fs.readFileSync(path.join(dir, 'child-sessions', session.id + '.jsonl'));
  if (record.phase !== 'prepared') throw new Error('missing prepare');
  if (stage === 'before-link') {
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.readFileSync(record.stagingPath!, 'utf8')).toBe(content);
    expect(() => protectedLibrary.assertReadablePath(record.stagingPath!)).toThrow('权限已撤销');
  } else {
    expect(fs.readFileSync(output, 'utf8')).toBe(content);
    expect(() => protectedLibrary.assertReadablePath(output)).toThrow('权限已撤销');
    expect(restarted.findOutputSessions(output).sessions).toMatchObject([{ id: session.id }]);
  }
  expect(fs.readFileSync(path.join(dir, 'child-sessions', session.id + '.jsonl'))).toEqual(before);
});
