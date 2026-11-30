import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionStore } from '../src/engine/sessionStore.js';
import { SessionManager, type AgentLike } from '../src/engine/sessionManager.js';
import { ScheduledOutputAgent } from '../src/engine/scheduledOutputAgent.js';
import { LibraryService } from '../../src/wiki/library.js';
import { ScheduledOutputArchive } from '../../src/schedule/output.js';
import type { OutputPublisher } from '../../src/tools/index.js';

const task = { taskId: 'daily', subpath: 'daily', firedAt: '2026-11-11T00:00:00Z' };
const body = 'Private report from the scheduled conversation.';
const read = (source: string) => [
  { role: 'assistant', content: '', tool_calls: [{ id: 'read', function: { name: 'read_file', arguments: JSON.stringify({ path: source }) } }] },
  { role: 'tool', tool_call_id: 'read', content: JSON.stringify({ ok: true, path: source, content: 'private source' }) },
];
let dir: string, root: string, output: string, source: string, store: SessionStore, manager: SessionManager, id: string, history: unknown[];
let generate: () => string, intercept: OutputPublisher | undefined;
const restricted = () => new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: [source], jobs: [],
  sessions: () => new SessionStore(path.join(dir, 'sessions')).sourceAccessRecords(dir) }) });
function create(file: string, bytes: string | Buffer) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return file; }
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-scheduled-publication-')));
  root = path.join(dir, 'wiki'); fs.mkdirSync(root); output = path.join(root, '成果');
  source = create(path.join(dir, 'source.txt'), 'private source');
  store = new SessionStore(path.join(dir, 'sessions')); history = []; generate = () => body; intercept = undefined;
  const library = new LibraryService(root, { persist: false });
  const agent: AgentLike = { exportHistory: () => structuredClone(history), restoreHistory: messages => { history = structuredClone(messages); },
    async send() { history.push({ role: 'user', content: 'generate' }, ...read(source)); const reply = generate(); history.push({ role: 'assistant', content: reply }); return reply; } };
  manager = new SessionManager(store, sessionId => ({ model: 'fake', agent: new ScheduledOutputAgent(agent, library, task, '成果', {
    sessionId, publishOutput: (file, bytes, publish, staging) => {
      if (intercept) intercept(file, bytes, publish, staging);
      else manager.publishOutput(sessionId, dir, file, bytes, publish, staging);
    },
  }) }), () => {});
  id = manager.create(undefined, { origin: 'scheduled', scheduledOutput: task }).id;
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('records a text-only report and normalization without inventing a write tool call', async () => {
  expect(await manager.send(id, 'run')).toEqual({ error: undefined });
  const file = path.join(output, 'daily/2026-11-11.md');
  const stored = store.load(id)!;
  expect(stored.outputWrites.map(r => r.phase)).toEqual(['prepared', 'published', 'prepared', 'published']);
  expect(JSON.stringify(stored.messages)).not.toContain('write_file');
  expect(fs.readFileSync(file, 'utf8')).toContain(`sourceSessionId: ${id}`);
  expect(store.findOutputSessions(file).sessions).toMatchObject([{ id, relation: 'write' }]);
  expect(() => restricted().assertReadablePath(file)).toThrow('权限已撤销');
});

it('moves a large attachment using bounded reads and records its actual numbered destination', async () => {
  const bytes = Buffer.alloc(9 * 1024 * 1024, 37), original = path.join(output, 'attachment.bin');
  const conflict = create(path.join(output, 'daily/attachment.bin'), 'historical attachment');
  let inode: number;
  generate = () => { create(original, bytes); inode = fs.statSync(original).ino; return `${body}\n${original}`; };
  const readSync = fs.readSync, sizes: number[] = [];
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    if (inode !== undefined && fs.fstatSync(fd).ino === inode) sizes.push(length);
    return readSync(fd, buffer, offset, length, position);
  }) as typeof fs.readSync);
  expect(await manager.send(id, 'run')).toEqual({ error: undefined });
  const target = path.join(output, 'daily/attachment-2.bin');
  expect(fs.readFileSync(target).equals(bytes)).toBe(true); expect(fs.existsSync(original)).toBe(false);
  expect(fs.readFileSync(conflict, 'utf8')).toBe('historical attachment');
  expect(sizes.length).toBeGreaterThan(1); expect(Math.max(...sizes)).toBeLessThanOrEqual(64 * 1024);
  expect(store.findOutputSessions(target).sessions).toMatchObject([{ id }]);
  expect(() => restricted().assertReadablePath(target)).toThrow('权限已撤销');
  expect(() => restricted().assertReadablePath(conflict)).not.toThrow();
});

it('preserves an intervening filename collision and the attachment source', async () => {
  const original = path.join(output, 'attachment.bin'), target = path.join(output, 'daily/attachment.bin');
  generate = () => { create(original, body); return original; };
  intercept = (file, bytes, publish, staging) => manager.publishOutput(id, dir, file, bytes, () => {
    if (file === target) create(target, 'arrived during archival');
    publish();
  }, staging);
  expect((await manager.send(id, 'run')).error).toBeDefined();
  expect(fs.readFileSync(original, 'utf8')).toBe(body); expect(fs.readFileSync(target, 'utf8')).toBe('arrived during archival');
  expect(() => restricted().assertReadablePath(target)).not.toThrow();
  expect(store.load(id)!.outputWrites.at(-1)).toMatchObject({ phase: 'abandoned' });
});

it('does not remove an attachment when the completion record fails after publication', async () => {
  const original = path.join(output, 'attachment.bin'), target = path.join(output, 'daily/attachment.bin');
  generate = () => { create(original, body); return original; };
  const append = store.appendOutputWrite.bind(store); let pending = '';
  vi.spyOn(store, 'appendOutputWrite').mockImplementation((sessionId, record, revision) => {
    if (record.phase === 'prepared' && record.path === target) pending = record.id;
    if (record.id === pending && record.phase === 'published') throw new Error('completion unavailable');
    return append(sessionId, record, revision);
  });
  expect((await manager.send(id, 'run')).error).toContain('completion unavailable');
  expect(fs.readFileSync(original, 'utf8')).toBe(body); expect(fs.readFileSync(target, 'utf8')).toBe(body);
  expect(() => restricted().assertReadablePath(target)).toThrow('权限已撤销');
  expect(() => restricted().assertReadablePath(original)).toThrow('权限已撤销');
  expect(store.findOutputSessions(original).sessions).toEqual([]); // copied from is not written by
});

it('detects a changing attachment after fingerprinting without publishing or deleting it', async () => {
  const original = path.join(output, 'attachment.bin'), target = path.join(output, 'daily/attachment.bin');
  generate = () => { create(original, body); return original; };
  intercept = (file, bytes, publish, staging) => manager.publishOutput(id, dir, file, bytes, () => {
    if (file === target) fs.appendFileSync(original, ' changed');
    publish();
  }, staging);
  expect((await manager.send(id, 'run')).error).toContain('changed during archival');
  expect(fs.existsSync(target)).toBe(false); expect(fs.readFileSync(original, 'utf8')).toBe(body + ' changed');
});

it('normalizes new Markdown names and cross-file links while preserving unrelated old files', async () => {
  const original = path.join(output, 'daily/Report File.md'), attachment = path.join(output, 'other.bin');
  const old = create(path.join(output, 'daily/old.md'), '# historical\r\nKeep exact.'); const oldBytes = fs.readFileSync(old);
  generate = () => { create(original, `# Report\n\n${body}\n${attachment}`); create(attachment, 'binary'); return attachment; };
  expect(await manager.send(id, 'run')).toEqual({ error: undefined });
  const entries = new LibraryService(root, { persist: false }).list().filter(e => e.sourceSessionId === id);
  expect(entries).toHaveLength(1);
  const actual = path.join(root, entries[0].wikiPath!);
  expect(fs.readFileSync(actual, 'utf8')).toContain(path.join(output, 'daily/other.bin'));
  expect(fs.existsSync(original)).toBe(false); expect(fs.readFileSync(old)).toEqual(oldBytes);
  expect(() => restricted().assertReadablePath(actual)).toThrow('权限已撤销');
});

it('refuses replacing a Markdown file changed after it was read', async () => {
  const file = path.join(output, 'daily/report.md');
  generate = () => { create(file, '# Original report'); return file; };
  intercept = (target, bytes, publish, staging) => manager.publishOutput(id, dir, target, bytes, () => {
    if (target === file) fs.writeFileSync(file, '# External edit');
    publish();
  }, staging);
  expect((await manager.send(id, 'run')).error).toContain('changed during archival');
  expect(fs.readFileSync(file, 'utf8')).toBe('# External edit');
});

it('historical registration never publishes, rewrites, moves or creates saving records', () => {
  const file = create(path.join(output, 'old.md'), '# old\r\n');
  const publisher = vi.fn(), bytes = fs.readFileSync(file);
  const archive = new ScheduledOutputArchive(new LibraryService(root, { persist: false }), task, '成果', id, publisher);
  expect(archive.archiveFiles([file]).paths).toEqual([file]); expect(publisher).not.toHaveBeenCalled();
  expect(fs.readFileSync(file)).toEqual(bytes); expect(store.load(id)!.outputWrites).toEqual([]);
});

it.each(['fallback-before-link', 'fallback-after-link', 'normalize-after-rename', 'attachment-before-unlink'] as const)(
  'recovers a real process kill at %s using existing JSONL evidence', stage => {
    const url = (relative: string) => new URL(relative, import.meta.url).href;
    const report = path.join(output, 'daily/2026-11-11.md'), attachment = path.join(output, 'attachment.bin');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import fs from 'node:fs';
      import { SessionStore } from ${JSON.stringify(url('../src/engine/sessionStore.ts'))};
      import { SessionManager } from ${JSON.stringify(url('../src/engine/sessionManager.ts'))};
      import { ScheduledOutputAgent } from ${JSON.stringify(url('../src/engine/scheduledOutputAgent.ts'))};
      import { LibraryService } from ${JSON.stringify(url('../../src/wiki/library.ts'))};
      const root=${JSON.stringify(root)}, dir=${JSON.stringify(dir)}, report=${JSON.stringify(report)}, attachment=${JSON.stringify(attachment)};
      const phase=${JSON.stringify(stage)}, store=new SessionStore(dir+'/child-sessions'), history=[];
      const link=fs.linkSync, rename=fs.renameSync, unlink=fs.unlinkSync;
      fs.linkSync=(a,b)=>{if(b===report&&phase==='fallback-before-link')process.kill(process.pid,'SIGKILL');const r=link(a,b);if(b===report&&phase==='fallback-after-link')process.kill(process.pid,'SIGKILL');return r;};
      fs.renameSync=(a,b)=>{const r=rename(a,b);if(b===report&&phase==='normalize-after-rename')process.kill(process.pid,'SIGKILL');return r;};
      fs.unlinkSync=f=>{if(f===attachment&&phase==='attachment-before-unlink')process.kill(process.pid,'SIGKILL');return unlink(f);};
      const agent={exportHistory:()=>structuredClone(history),restoreHistory:()=>{},async send(){
        history.push(...${JSON.stringify(read(source))});
        if(phase==='attachment-before-unlink'){fs.mkdirSync(${JSON.stringify(output)},{recursive:true});fs.writeFileSync(attachment,${JSON.stringify(body)});}
        const reply=${JSON.stringify(body)}+(phase==='attachment-before-unlink'?' '+attachment:'');history.push({role:'assistant',content:reply});return reply;
      }};
      let manager;
      manager=new SessionManager(store,id=>({model:'fake',agent:new ScheduledOutputAgent(agent,new LibraryService(root,{persist:false}),${JSON.stringify(task)},'成果',{
        sessionId:id,publishOutput:(file,bytes,action,staging)=>manager.publishOutput(id,dir,file,bytes,action,staging)
      })}),()=>{});
      const id=manager.create().id;await manager.send(id,'run');
    `], { env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.node.json', import.meta.url)) }, timeout: 15000 });
    expect(child.error).toBeUndefined(); expect(child.signal, child.stderr.toString()).toBe('SIGKILL');
    const restored = new SessionStore(path.join(dir, 'child-sessions')), session = restored.list()[0], loaded = restored.load(session.id)!;
    expect(loaded.messages).toEqual([]);
    const access = new LibraryService(root, { persist: false, sourceAccess: () => ({ deniedSourceFiles: [source], jobs: [], sessions: () => restored.sourceAccessRecords(dir) }) });
    if (stage === 'fallback-before-link') {
      expect(fs.existsSync(report)).toBe(false);
      const prepare = loaded.outputWrites[0]; if (prepare.phase !== 'prepared') throw new Error('missing intent');
      expect(fs.readFileSync(prepare.stagingPath!, 'utf8')).toBe(body);
      expect(() => access.assertReadablePath(prepare.stagingPath!)).toThrow('权限已撤销');
    } else {
      const actual = stage === 'attachment-before-unlink' ? path.join(output, 'daily/attachment.bin') : report;
      expect(() => access.assertReadablePath(actual)).toThrow('权限已撤销');
      expect(restored.findOutputSessions(actual).sessions).toMatchObject([{ id: session.id }]);
      if (stage === 'attachment-before-unlink') {
        expect(fs.readFileSync(actual)).toEqual(fs.readFileSync(attachment));
        expect(() => access.assertReadablePath(attachment)).toThrow('权限已撤销');
      }
    }
  });
