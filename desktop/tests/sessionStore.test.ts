import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionStore, type StoredMeta } from '../src/engine/sessionStore.js';

let dir: string;
let store: SessionStore;

const meta = (id: string): StoredMeta => ({
  id,
  title: 'New chat',
  createdAt: '2026-06-12T00:00:00.000Z',
  model: 'deepseek-chat',
  provider: 'deepseek',
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-sessions-'));
  store = new SessionStore(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('SessionStore', () => {
  it('create → load 往返：meta 与消息逐字节等价', () => {
    store.create(meta('s1'));
    const msgs = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '你好，整理一下 RAG 笔记' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wiki_query', arguments: '{"q":"RAG"}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"hits":3}' },
      { role: 'assistant', content: '找到 3 条。' },
    ];
    store.appendMessages('s1', msgs);
    const loaded = store.load('s1');
    expect(loaded).not.toBeNull();
    expect(loaded!.meta).toEqual(meta('s1'));
    expect(loaded!.messages).toEqual(msgs);
  });

  it('分批 append 等价于一次性 append', () => {
    store.create(meta('s2'));
    store.appendMessages('s2', [{ role: 'user', content: 'a' }]);
    store.appendMessages('s2', [
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
    ]);
    expect(store.load('s2')!.messages).toHaveLength(3);
  });

  it('损坏行被跳过；其余消息完好', () => {
    store.create(meta('s3'));
    store.appendMessages('s3', [{ role: 'user', content: 'ok' }]);
    fs.appendFileSync(path.join(dir, 's3.jsonl'), '{broken json…\n', 'utf8');
    store.appendMessages('s3', [{ role: 'assistant', content: 'still ok' }]);
    const loaded = store.load('s3')!;
    expect(loaded.messages).toEqual([
      { role: 'user', content: 'ok' },
      { role: 'assistant', content: 'still ok' },
    ]);
  });

  it('首行 meta 损坏仍可见，读取不修改原文件且禁止改写', () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bad.jsonl'), 'not json at all\n', 'utf8');
    expect(store.load('bad')).toMatchObject({ readOnly: true, messages: [] });
    expect(store.load('bad')!.warnings).not.toHaveLength(0);
    expect(store.list().map((s) => s.id)).toContain('bad');
    expect(() => store.updateMeta('bad', { title: 'overwrite' })).toThrow();
    expect(fs.readFileSync(path.join(dir, 'bad.jsonl'), 'utf8')).toBe('not json at all\n');
  });

  it('list 返回 msgCount 并按更新时间倒序', () => {
    store.create(meta('old'));
    store.appendMessages('old', [{ role: 'user', content: 'x' }]);
    // 让 mtime 拉开差距
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, 'old.jsonl'), past, past);
    store.create(meta('new'));
    const list = store.list();
    expect(list.map((s) => s.id)).toEqual(['new', 'old']);
    expect(list.find((s) => s.id === 'old')!.msgCount).toBe(1);
  });

  it('updateMeta 重写标题且保留消息', () => {
    store.create(meta('s4'));
    store.appendMessages('s4', [{ role: 'user', content: 'keep me' }]);
    store.updateMeta('s4', { title: '整理 RAG 笔记' });
    const loaded = store.load('s4')!;
    expect(loaded.meta.title).toBe('整理 RAG 笔记');
    expect(loaded.messages).toEqual([{ role: 'user', content: 'keep me' }]);
  });

  it('delete 幂等；非法 id 拒绝（路径逃逸防御）', () => {
    store.create(meta('s5'));
    expect(store.delete('s5')).toBe(true);
    expect(store.delete('s5')).toBe(false);
    expect(() => store.load('../etc/passwd')).toThrow(/invalid session id/);
  });
});

describe('lossless and atomic history persistence', () => {
  it('renaming preserves unknown metadata and every byte after the first line', () => {
    const file = path.join(dir, 'legacy.jsonl');
    const header = JSON.stringify({ v: 1, type: 'meta', ...meta('legacy'), extension: { preserved: true } });
    const body = '\r\n' + '{ "type":"msg", "m":{"role":"user","content":"保留格式"},"opaque":true}\r\n' +
      '{"type":"future-record","payload":42}\n' + 'null\n{broken\n{"type":"msg","m":{"role":"assistant","content":"tail"}}';
    fs.writeFileSync(file, header + '\r\n' + body);
    const before = fs.readFileSync(file);
    const loaded = store.load('legacy')!;
    expect(loaded.warnings).toHaveLength(3);
    expect(fs.readFileSync(file)).toEqual(before);
    store.updateMeta('legacy', { title: 'new title' });
    const after = fs.readFileSync(file);
    expect(after.subarray(after.indexOf(10) + 1)).toEqual(Buffer.from(body));
    expect(JSON.parse(after.subarray(0, after.indexOf(10)).toString()).extension).toEqual({ preserved: true });
    store.appendMessages('legacy', [{ role: 'user', content: 'next turn' }]);
    expect(fs.readFileSync(file).subarray(0, after.length)).toEqual(after);
    expect(store.load('legacy')!.messages).toHaveLength(3);
  });

  it('cannot clobber an existing file on create or create a metadata-less file on append', () => {
    store.create(meta('same'));
    const before = fs.readFileSync(path.join(dir, 'same.jsonl'));
    expect(() => store.create({ ...meta('same'), title: 'overwrite' })).toThrow();
    expect(fs.readFileSync(path.join(dir, 'same.jsonl'))).toEqual(before);
    expect(() => store.appendMessages('missing', [{ role: 'user', content: 'x' }])).toThrow('not found');
    expect(fs.existsSync(path.join(dir, 'missing.jsonl'))).toBe(false);
    expect(fs.readdirSync(dir).some(name => name.endsWith('.tmp'))).toBe(false);
  });

  it('a failed commit leaves the entire previous turn intact; retry appends only once', () => {
    store.create(meta('atomic'));
    store.appendMessages('atomic', [{ role: 'user', content: 'old' }]);
    const before = fs.readFileSync(path.join(dir, 'atomic.jsonl'));
    const revision = store.load('atomic')!.revision;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('commit denied'); });
    const turn = [{ role: 'user', content: 'new' }, { role: 'assistant', content: 'answer' }];
    expect(() => store.appendMessages('atomic', turn, revision)).toThrow('commit denied');
    expect(fs.readFileSync(path.join(dir, 'atomic.jsonl'))).toEqual(before);
    expect(fs.readdirSync(dir).some(name => name.endsWith('.tmp'))).toBe(false);
    rename.mockRestore();
    store.appendMessages('atomic', turn, revision);
    expect(store.load('atomic')!.messages).toHaveLength(3);
  });

  it('detects edits after a session was loaded instead of overwriting external changes', () => {
    store.create(meta('changed'));
    const revision = store.load('changed')!.revision;
    fs.appendFileSync(path.join(dir, 'changed.jsonl'), '{"type":"future","keep":true}\n');
    const changed = fs.readFileSync(path.join(dir, 'changed.jsonl'));
    expect(() => store.appendMessages('changed', [{ role: 'user', content: 'stale' }], revision)).toThrow('changed on disk');
    expect(() => store.replaceMessages('changed', [], revision)).toThrow('changed on disk');
    expect(fs.readFileSync(path.join(dir, 'changed.jsonl'))).toEqual(changed);
  });

  it('reset retains an exact prior snapshot and unknown records without a destructive intermediate state', () => {
    store.create(meta('reset'));
    store.appendMessages('reset', [{ role: 'user', content: 'old' }]);
    fs.appendFileSync(path.join(dir, 'reset.jsonl'), '{"type":"future","keep":true}\n');
    const before = fs.readFileSync(path.join(dir, 'reset.jsonl'));
    const revision = store.load('reset')!.revision;
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('reset denied'); });
    expect(() => store.replaceMessages('reset', [], revision)).toThrow('reset denied');
    expect(fs.readFileSync(path.join(dir, 'reset.jsonl'))).toEqual(before);
    vi.restoreAllMocks();
    store.replaceMessages('reset', [], revision);
    expect(store.load('reset')!.messages).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'reset.jsonl'), 'utf8')).toContain('{"type":"future","keep":true}');
    expect(fs.readFileSync(path.join(dir, 'history', 'reset', `${revision}.jsonl`))).toEqual(before);
    expect(fs.readdirSync(path.join(dir, 'history', 'reset'))).toHaveLength(1);
  });

  it('future metadata versions and wrong IDs remain visible and cannot be rewritten', () => {
    for (const [id, header] of [
      ['future', { ...meta('future'), v: 9 }],
      ['mismatch', { ...meta('another'), v: 1 }],
    ] as const) {
      const file = path.join(dir, `${id}.jsonl`);
      fs.writeFileSync(file, JSON.stringify({ type: 'meta', ...header }) + '\n');
      expect(store.load(id)).toMatchObject({ readOnly: true, meta: { id } });
      expect(() => store.appendMessages(id, [{ role: 'user', content: 'x' }])).toThrow();
    }
    expect(store.list()).toHaveLength(2);
  });
});
