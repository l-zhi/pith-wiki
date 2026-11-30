import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { readWikiDraft, saveWikiDraft, listWikiHistory, readWikiHistory } from '../src/wiki/edit.js';
import { parseFrontmatter } from '../src/frontmatter.js';
import { createBackup, restoreBackupCopy } from '../src/maintenance/backup.js';

let dir: string, root: string, file: string, library: LibraryService;
const wikiPath = '工作/专题/旧文件名.md';
let original: Buffer;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-wiki-edit-')); root = path.join(dir, 'wiki');
  file = path.join(root, wikiPath); fs.mkdirSync(path.dirname(file), { recursive: true });
  original = Buffer.from('---\r\nid: old-id\r\ntitle: 旧标题\r\n# 人工注释\r\ntags: [旧标签]\r\nlinks: [related]\r\nupdated: 2020-01-01\r\ncustom: {nested: [1, true, 保留]}\r\nsource: {type: file, value: /missing/original.pdf, cachePath: /missing/original.md}\r\n---\r\n\r\n旧正文  \r\n');
  fs.writeFileSync(file, original); library = new LibraryService(root, { persist: false });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('explicit edits preserve exact old bytes, unknown metadata, links, source and ingestion date; refresh search/index', () => {
  const before = readWikiDraft(library, wikiPath); const ingested = library.get('old-id')!.ingestedAt;
  const saved = saveWikiDraft(library, { ...before, title: '新标题', tags: ['人工标签'], content: '新的正文\n' });
  expect(saved).toMatchObject({ title: '新标题', tags: ['人工标签'], content: '新的正文\n' });
  expect(saved.revision).not.toBe(before.revision);
  const after = parseFrontmatter(fs.readFileSync(file, 'utf8'));
  expect(after.data).toMatchObject({ id: 'old-id', custom: { nested: [1, true, '保留'] }, links: ['related'],
    source: { type: 'file', value: '/missing/original.pdf', cachePath: '/missing/original.md' }, ingestedAt: ingested });
  expect(library.get('old-id')).toMatchObject({ title: '新标题', content: '新的正文', wikiPath });
  expect(library.list()).toHaveLength(1);
  const versions = listWikiHistory(library, wikiPath); expect(versions.versions).toHaveLength(1);
  expect(Buffer.from(readWikiHistory(library, wikiPath, versions.versions[0].hash).raw)).toEqual(original);
  expect(fs.existsSync(path.join(root, '工作/专题/old-id.md'))).toBe(false);
});
it('unchanged saves do not rewrite files or create history snapshots', () => {
  const before = readWikiDraft(library, wikiPath); const stat = fs.statSync(file);
  expect(saveWikiDraft(library, before)).toEqual(before);
  expect(fs.readFileSync(file)).toEqual(original); expect(fs.statSync(file).mtimeMs).toBe(stat.mtimeMs);
  expect(listWikiHistory(library, wikiPath).versions).toEqual([]);
});
it('stale drafts from another editor conflict and keep the newer bytes', () => {
  const other = new LibraryService(root, { persist: false });
  const a = readWikiDraft(library, wikiPath), b = readWikiDraft(other, wikiPath);
  const saved = saveWikiDraft(library, { ...a, content: '编辑者 A' }); const bytes = fs.readFileSync(file);
  expect(() => saveWikiDraft(other, { ...b, content: '编辑者 B' })).toThrow('conflict');
  expect(fs.readFileSync(file)).toEqual(bytes); expect(readWikiDraft(other, wikiPath).revision).toBe(saved.revision);
});
it('detects external changes during save and preserves the external edit and recovery snapshot', () => {
  const draft = readWikiDraft(library, wikiPath); const sync = fs.fsyncSync;
  const backup = path.join(root, '.history/wiki', createHash('sha256').update(wikiPath).digest('hex'), createHash('sha256').update(original).digest('hex') + '.md');
  let edited = false;
  vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { sync(fd); if (!edited && fs.existsSync(backup)) { edited = true; fs.writeFileSync(file, Buffer.concat([original, Buffer.from('外部修改')])); } });
  expect(() => saveWikiDraft(library, { ...draft, content: '应用修改' })).toThrow('conflict');
  expect(fs.readFileSync(file, 'utf8')).toContain('外部修改');
  const history = listWikiHistory(library, wikiPath);
  expect(Buffer.from(readWikiHistory(library, wikiPath, history.versions[0].hash).raw)).toEqual(original);
});
it('failed replacement retains the original and a complete history copy, then retries safely', () => {
  const draft = readWikiDraft(library, wikiPath); const rename = fs.renameSync;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to) === fs.realpathSync(file)) throw new Error('disk failure');
    return rename(from, to);
  });
  expect(() => saveWikiDraft(library, { ...draft, content: '修改' })).toThrow('disk failure');
  expect(fs.readFileSync(file)).toEqual(original); expect(listWikiHistory(library, wikiPath).versions).toHaveLength(1);
  spy.mockRestore(); saveWikiDraft(library, { ...draft, content: '修改' });
  expect(listWikiHistory(library, wikiPath).versions).toHaveLength(1);
});
it('two legacy documents with the same ID are edited by physical path only', () => {
  const otherPath = '工作/另一个.md'; fs.writeFileSync(path.join(root, otherPath), original);
  const draft = readWikiDraft(library, wikiPath); saveWikiDraft(library, { ...draft, content: '只改这里' });
  expect(fs.readFileSync(path.join(root, otherPath))).toEqual(original);
  expect(library.list()).toHaveLength(2); expect(listWikiHistory(library, otherPath).versions).toEqual([]);
});
it('history remains available after restart and rejects modified snapshots', () => {
  const draft = readWikiDraft(library, wikiPath); saveWikiDraft(library, { ...draft, content: '第一次' });
  library = new LibraryService(root, { persist: false });
  saveWikiDraft(library, { ...readWikiDraft(library, wikiPath), content: '第二次' });
  const versions = listWikiHistory(library, wikiPath).versions; expect(versions).toHaveLength(2);
  const hash = createHash('sha256').update(original).digest('hex');
  const folder = path.join(root, '.history/wiki', createHash('sha256').update(wikiPath).digest('hex'));
  fs.writeFileSync(path.join(folder, hash + '.md'), '损坏');
  expect(() => readWikiHistory(library, wikiPath, hash)).toThrow('history_corrupt');
  expect(() => readWikiHistory(library, wikiPath, '../x')).toThrow('invalid');
});
it('rejects hidden paths, traversal, symlink targets and symlink history directories', () => {
  for (const name of ['../outside.md', '/tmp/x.md', '工作/../x.md', '工作/.private.md', '工作\\x.md'])
    expect(() => readWikiDraft(library, name)).toThrow('unsafe_path');
  const draft = readWikiDraft(library, wikiPath);
  fs.symlinkSync(dir, path.join(root, '.history'));
  expect(() => saveWikiDraft(library, { ...draft, content: '不能写入' })).toThrow('unsafe_path');
  fs.unlinkSync(path.join(root, '.history')); fs.renameSync(file, path.join(dir, 'external.md')); fs.symlinkSync(path.join(dir, 'external.md'), file);
  expect(() => readWikiDraft(library, wikiPath)).toThrow('unsafe_path');
});
it('invalid UTF-8 and invalid input never rewrite a Wiki', () => {
  const draft = readWikiDraft(library, wikiPath);
  expect(() => saveWikiDraft(library, { ...draft, title: ' ' })).toThrow('invalid');
  expect(() => saveWikiDraft(library, { ...draft, content: 'x'.repeat(8 * 1024 * 1024 + 1) })).toThrow('invalid');
  expect(fs.readFileSync(file)).toEqual(original);
  fs.appendFileSync(file, Buffer.from([0xff]));
  expect(() => readWikiDraft(library, wikiPath)).toThrow('invalid');
});
it('does not edit a Wiki that is itself the original file or retained sidecar', () => {
  const raw = `---\nid: old-id\nsource:\n  type: file\n  value: ${JSON.stringify(file)}\n---\n正文\n`;
  fs.writeFileSync(file, raw);
  expect(() => saveWikiDraft(library, { ...readWikiDraft(library, wikiPath), content: '修改' })).toThrow('original_source');
  expect(fs.readFileSync(file, 'utf8')).toBe(raw);
});

it('restores history and current bytes through the existing backup workflow without indexing old snapshots', async () => {
  fs.writeFileSync(file, '没有 frontmatter 的旧笔记');
  const draft = readWikiDraft(library, wikiPath);
  saveWikiDraft(library, { ...draft, title: '编辑后的标题', content: '现在的正文' });
  const backup = path.join(dir, 'backup'), recovery = path.join(dir, 'recovered');
  await createBackup([root], backup); await restoreBackupCopy(backup, recovery);
  const restored = new LibraryService(path.join(recovery, 'data/root-0'), { persist: false });
  expect(restored.list()).toHaveLength(1); expect(restored.list()[0].title).toBe('编辑后的标题');
  const history = listWikiHistory(restored, wikiPath);
  const old = readWikiHistory(restored, wikiPath, history.versions[0].hash);
  expect(old.raw).toBe('没有 frontmatter 的旧笔记'); expect(old.draft.title).toBe('旧文件名');
  const baseline = readWikiDraft(restored, wikiPath);
  saveWikiDraft(restored, { ...baseline, title: old.draft.title, tags: old.draft.tags, content: old.draft.content });
  expect(listWikiHistory(restored, wikiPath).versions).toHaveLength(2);
  expect(readWikiDraft(restored, wikiPath).content.trim()).toBe('没有 frontmatter 的旧笔记');
});
