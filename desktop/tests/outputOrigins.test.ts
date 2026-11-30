import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SessionStore } from '../src/engine/sessionStore.js';

let dir: string, sessions: string, file: string, store: SessionStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-output-origins-'));
  sessions = path.join(dir, 'sessions'); store = new SessionStore(sessions);
  file = path.join(dir, 'report-2.md'); fs.writeFileSync(file, 'Legacy output\r\n');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const create = (id: string, messages: unknown[] = []) => {
  store.create({ id, title: `Session ${id}`, createdAt: '2026-11-11', model: 'old' }); store.appendMessages(id, messages);
};
const call = (id = 'c', name = 'write_file') => ({ role: 'assistant', content: '', tool_calls: [
  { id, type: 'function', function: { name, arguments: JSON.stringify({ path: 'report.md' }) } },
] });
const result = (ok: boolean, output: string, id = 'c') => ({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok, path: output }) });

it('uses successful actual write receipts rather than requested filenames and preserves all original bytes', () => {
  create('written', [call(), result(true, file)]);
  create('mentioned', [{ role: 'assistant', content: `[report](${file})` }]);
  create('failed', [call(), result(false, file)]);
  create('unrelated', [call('c', 'read_file'), result(true, file)]);
  create('wrong-path', [call(), result(true, path.join(dir, 'report.md'))]);
  const before = fs.readdirSync(sessions).map(name => [name, fs.readFileSync(path.join(sessions, name))] as const);
  const expected = { sessions: [{ id: 'written', title: 'Session written', relation: 'write' }], incomplete: false, unavailable: 0 };
  expect(store.findOutputSessions(file)).toEqual(expected); expect(new SessionStore(sessions).findOutputSessions(file)).toEqual(expected);
  expect(fs.readFileSync(file, 'utf8')).toBe('Legacy output\r\n');
  for (const [name, raw] of before) expect(fs.readFileSync(path.join(sessions, name))).toEqual(raw);
});

it('does not pair orphaned, ambiguous, out-of-order or previous-turn receipts', () => {
  create('orphan', [result(true, file)]);
  create('ambiguous', [call(), call(), result(true, file)]);
  create('out-of-order', [result(true, file), call()]);
  create('previous-turn', [call(), { role: 'user', content: 'next turn' }, result(true, file)]);
  create('relative', [call(), result(true, 'report-2.md')]);
  expect(store.findOutputSessions(file).sessions).toEqual([]);
});

it('preserves multiple evidenced sessions without guessing a single author, prioritizing explicit summary origin', () => {
  expect(store.findOutputSessions(file, 'summary')).toMatchObject({ sessions: [], unavailable: 1 });
  create('a', [call(), result(true, file)]); create('b', [call(), result(true, file)]); create('summary');
  expect(store.findOutputSessions(file, 'summary').sessions).toEqual([
    { id: 'summary', title: 'Session summary', relation: 'summary' },
    { id: 'b', title: 'Session b', relation: 'write' }, { id: 'a', title: 'Session a', relation: 'write' },
  ]);
  fs.unlinkSync(path.join(sessions, 'summary.jsonl'));
  expect(store.findOutputSessions(file, 'summary')).toMatchObject({ unavailable: 1 });
});

it('bounds archive reads and reports skipped, malformed or linked sessions without repairing them', () => {
  create('valid', [call(), result(true, file)]); create('broken', [call(), result(true, file)]);
  fs.appendFileSync(path.join(sessions, 'broken.jsonl'), 'malformed\n');
  fs.symlinkSync(path.join(sessions, 'valid.jsonl'), path.join(sessions, 'linked.jsonl'));
  fs.writeFileSync(path.join(sessions, 'large.jsonl'), 'x'.repeat(4 * 1024 * 1024 + 1));
  expect(store.findOutputSessions(file)).toMatchObject({ sessions: [{ id: 'valid' }], incomplete: true, unavailable: 3 });
  expect(store.findOutputSessions(file, undefined, { maxBytes: 1 })).toMatchObject({ sessions: [], incomplete: true });
  expect(store.findOutputSessions(file, undefined, { maxFiles: 0 })).toMatchObject({ sessions: [], incomplete: true });
  expect(fs.readFileSync(path.join(sessions, 'broken.jsonl'), 'utf8')).toContain('malformed');
});
