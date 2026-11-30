import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { createWikiDraft, readWikiDraft, saveWikiDraft, type NewWikiDraft } from '../src/wiki/edit.js';
import { parseFrontmatter } from '../src/frontmatter.js';

let dir: string, root: string, library: LibraryService, draft: NewWikiDraft;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-wiki-create-')); root = path.join(dir, 'wiki'); fs.mkdirSync(root);
  library = new LibraryService(root, { persist: false });
  draft = { requestId: randomUUID(), collection: '文档', subpath: '项目/笔记', title: '我的文档 / 不作为路径', tags: ['人工'], content: '# 正文\n\n中文内容\n' };
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('creates ordinary editable Markdown in a nested collection without hydration or queue work', () => {
  const result = createWikiDraft(library, draft);
  expect(result).toMatchObject({ reused: false, id: `note-${draft.requestId}`, collection: '文档', draft: { title: draft.title, content: draft.content, tags: ['人工'] } });
  const entry = library.get(result.id)!;
  expect(entry).toMatchObject({ subpath: '项目/笔记', source: { type: 'inline' }, title: draft.title });
  expect(entry.ingestedAt).toBe(entry.updated);
  const file = path.join(root, result.draft.wikiPath);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(parseFrontmatter(fs.readFileSync(file, 'utf8')).data.creationRequest.id).toBe(draft.requestId);
  saveWikiDraft(library, { ...result.draft, content: '手动修改' });
  expect(readWikiDraft(library, result.draft.wikiPath).content.trim()).toBe('手动修改');
});
it('retries the same request across restart and returns subsequent explicit edits without overwriting them', () => {
  const created = createWikiDraft(library, draft);
  saveWikiDraft(library, { ...created.draft, title: '之后改过的标题', content: '之后修改' });
  const file = path.join(root, created.draft.wikiPath), bytes = fs.readFileSync(file);
  library = new LibraryService(root, { persist: false });
  const retried = createWikiDraft(library, { content: draft.content, tags: draft.tags, title: draft.title, subpath: draft.subpath, collection: draft.collection, requestId: draft.requestId });
  expect(retried).toMatchObject({ reused: true, id: created.id, draft: { title: '之后改过的标题' } });
  expect(fs.readFileSync(file)).toEqual(bytes); expect(library.list()).toHaveLength(1);
});
it('rejects a changed request payload or destination for the same identity', () => {
  const created = createWikiDraft(library, draft); const file = path.join(root, created.draft.wikiPath), before = fs.readFileSync(file);
  expect(() => createWikiDraft(library, { ...draft, content: '偷偷变更' })).toThrow('conflict');
  expect(() => createWikiDraft(library, { ...draft, collection: '其他集合' })).toThrow('conflict');
  expect(library.list()).toHaveLength(1); expect(fs.readFileSync(file)).toEqual(before);
});
it('same titles from separate explicit creation requests remain separate notes', () => {
  const first = createWikiDraft(library, draft), second = createWikiDraft(library, { ...draft, requestId: randomUUID() });
  expect(first.id).not.toBe(second.id); expect(library.list()).toHaveLength(2);
});
it('does not overwrite an unparseable occupied filename', () => {
  const folder = path.join(root, draft.collection, draft.subpath!); fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `note-${draft.requestId}.md`), raw = '---\ntags: [broken\n---\n必须保留'; fs.writeFileSync(file, raw);
  expect(() => createWikiDraft(library, draft)).toThrow('invalid'); expect(fs.readFileSync(file, 'utf8')).toBe(raw);
});
it('a target claimed during publication wins and is never replaced', () => {
  const link = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    fs.writeFileSync(to, '另一个程序创建的内容'); return link(from, to);
  });
  expect(() => createWikiDraft(library, draft)).toThrow('conflict');
  expect(fs.readFileSync(path.join(root, draft.collection, draft.subpath!, `note-${draft.requestId}.md`), 'utf8')).toBe('另一个程序创建的内容');
});
it('failure after publication can be retried without duplicating or losing the complete document', () => {
  const file = path.join(root, draft.collection, draft.subpath!, `note-${draft.requestId}.md`);
  const sync = fs.fsyncSync; let failed = false;
  const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    sync(fd); if (!failed && fs.existsSync(file)) { failed = true; throw new Error('simulated acknowledgement loss'); }
  });
  expect(() => createWikiDraft(library, draft)).toThrow('acknowledgement loss'); spy.mockRestore();
  const bytes = fs.readFileSync(file);
  library = new LibraryService(root, { persist: false });
  expect(createWikiDraft(library, draft).reused).toBe(true); expect(library.list()).toHaveLength(1); expect(fs.readFileSync(file)).toEqual(bytes);
});
it('rejects invalid paths, symlinks and configured excluded directories', () => {
  for (const value of ['../外面', '.sources', '/tmp', 'a/b', 'a\\b'])
    expect(() => createWikiDraft(library, { ...draft, collection: value })).toThrow('invalid');
  expect(() => createWikiDraft(library, { ...draft, subpath: 'a/../b' })).toThrow('invalid');
  const ignored = new LibraryService(root, { persist: false, ignoredDirs: [path.join(root, '文档', '项目')] });
  expect(() => createWikiDraft(ignored, draft)).toThrow('excluded');
  fs.symlinkSync(dir, path.join(root, '文档'));
  expect(() => createWikiDraft(library, draft)).toThrow('unsafe_path');
  expect(fs.existsSync(path.join(dir, '项目'))).toBe(false);
  fs.unlinkSync(path.join(root, '文档')); fs.writeFileSync(path.join(root, '文档'), '不是目录');
  expect(() => createWikiDraft(library, { ...draft, subpath: '' })).toThrow('unsafe_path');
  expect(fs.readFileSync(path.join(root, '文档'), 'utf8')).toBe('不是目录');
});
it('permits an empty body but requires a title and limits the entire UTF-8 document', () => {
  expect(() => createWikiDraft(library, { ...draft, title: ' ' })).toThrow('invalid');
  expect(() => createWikiDraft(library, { ...draft, content: '中'.repeat(3 * 1024 * 1024) })).toThrow('too_large');
  expect(library.list()).toHaveLength(0);
  expect(createWikiDraft(library, { ...draft, content: '' }).draft.content.trim()).toBe('');
});
