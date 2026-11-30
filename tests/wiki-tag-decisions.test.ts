import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, expect, it } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { readWikiDraft, saveWikiDraft, listWikiHistory, readWikiHistory } from '../src/wiki/edit.js';
import { initialTags } from '../src/wiki/tags.js';
import { parseFrontmatter, stringifyFrontmatter } from '../src/frontmatter.js';

let root: string, library: LibraryService, file: string;
const wikiPath = 'work/old.md';
const raw = '---\r\nid: old\r\ntitle: Old\r\ntags: [旧标签, 建议]\r\nlinks: [kept]\r\ncustom: {keep: true}\r\nupdated: 2020-01-01\r\n---\r\nOriginal body.\r\n';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-tag-decisions-'));
  fs.mkdirSync(path.join(root, 'work')); file = path.join(root, wikiPath); fs.writeFileSync(file, raw);
  library = new LibraryService(root, { persist: false });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('projects old tags as legacy without touching the file during reads, scans or no-op saves', () => {
  const before = fs.statSync(file).mtimeMs;
  library.rebuildIndex(); const draft = readWikiDraft(library, wikiPath);
  expect(draft.tagReview).toEqual({ writable: true, state: initialTags(['旧标签', '建议'], 'legacy') });
  saveWikiDraft(library, draft); library.rebuildIndex();
  expect(fs.readFileSync(file, 'utf8')).toBe(raw); expect(fs.statSync(file).mtimeMs).toBe(before);
  expect(listWikiHistory(library, wikiPath).versions).toHaveLength(0);
});

it('confirms and rejects in the existing atomic edit, preserves metadata and recovers after restart', () => {
  const draft = readWikiDraft(library, wikiPath);
  const saved = saveWikiDraft(library, { ...draft, tags: ['旧标签'], tagDecisions: [
    { tag: '旧标签', decision: 'confirm' }, { tag: '建议', decision: 'reject' },
  ] });
  const expected = { format: 'pith-tags-v1', legacy: [], manual: ['旧标签'], suggested: [], rejected: ['建议'] };
  expect(saved.tagReview?.state).toEqual(expected);
  expect(parseFrontmatter(fs.readFileSync(file, 'utf8')).data).toMatchObject({ custom: { keep: true }, links: ['kept'], pithTags: expected });
  const reopened = new LibraryService(root, { persist: false });
  expect(readWikiDraft(reopened, wikiPath).tagReview?.state).toEqual(expected);
  expect(reopened.list()[0].tags).toEqual(['旧标签']);
  const history = listWikiHistory(reopened, wikiPath).versions;
  expect(history).toHaveLength(1); expect(readWikiHistory(reopened, wikiPath, history[0].hash).raw).toBe(raw);
  expect(() => saveWikiDraft(reopened, { ...draft, tags: [] })).toThrow('conflict');
  expect(readWikiDraft(reopened, wikiPath).tagReview?.state).toEqual(expected);
});

it('records a confirmation even when the active tags do not change, and requires explicit restoration', () => {
  let draft = readWikiDraft(library, wikiPath);
  draft = saveWikiDraft(library, { ...draft, tagDecisions: [{ tag: '建议', decision: 'confirm' }] });
  expect(draft.tagReview?.state).toMatchObject({ legacy: ['旧标签'], manual: ['建议'] });
  draft = saveWikiDraft(library, { ...draft, tags: ['旧标签'] });
  expect(draft.tagReview?.state.rejected).toEqual(['建议']);
  draft = saveWikiDraft(library, { ...draft, content: 'Later body' });
  expect(draft.tagReview?.state.rejected).toEqual(['建议']);
  draft = saveWikiDraft(library, { ...draft, tags: ['旧标签', '建议'], tagDecisions: [{ tag: '建议', decision: 'confirm' }] });
  expect(draft.tagReview?.state).toMatchObject({ legacy: ['旧标签'], manual: ['建议'], rejected: [] });
});

it('keeps unknown colliding metadata readable and intact, rejecting only tag changes', () => {
  const original = raw.replace('custom:', 'pithTags: {foreign: retain}\r\ncustom:'); fs.writeFileSync(file, original);
  library.rebuildIndex(); expect(library.list()).toHaveLength(1);
  const draft = readWikiDraft(library, wikiPath); expect(draft.tagReview?.writable).toBe(false);
  expect(() => saveWikiDraft(library, { ...draft, tags: [] })).toThrow('tag_metadata');
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
  saveWikiDraft(library, { ...draft, content: 'Edited body' });
  expect(parseFrontmatter(fs.readFileSync(file, 'utf8')).data.pithTags).toEqual({ foreign: 'retain' });
});

it('recognizes explicit external tag edits without changing their bytes on read', () => {
  const state = initialTags(['旧标签', '建议'], 'suggested');
  const parsed = parseFrontmatter(raw); parsed.data.pithTags = state; parsed.data.tags = ['旧标签', '人工新增'];
  const external = stringifyFrontmatter(parsed.content, parsed.data); fs.writeFileSync(file, external);
  library.rebuildIndex();
  expect(readWikiDraft(library, wikiPath).tagReview?.state).toMatchObject({ suggested: ['旧标签'], manual: ['人工新增'], rejected: ['建议'] });
  expect(fs.readFileSync(file, 'utf8')).toBe(external);
});

it('does not trust client-supplied provenance or accept contradictory decisions', () => {
  const draft = readWikiDraft(library, wikiPath);
  expect(() => saveWikiDraft(library, { ...draft, tagDecisions: [{ tag: '旧标签', decision: 'reject' }] })).toThrow('invalid');
  saveWikiDraft(library, { ...draft, title: 'Edited title', tagReview: { writable: true, state: initialTags([], 'manual') } });
  expect(readWikiDraft(library, wikiPath).tagReview?.state).toEqual(initialTags(['旧标签', '建议'], 'legacy'));
  expect(parseFrontmatter(fs.readFileSync(file, 'utf8')).data.pithTags).toBeUndefined();
});
