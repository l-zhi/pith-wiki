import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readEntrySource } from '../src/wiki/sourceRead.js';
import { locateSourceQuote, parseSourceAnchor, resolveSourceAnchor } from '../src/wiki/sourceAnchor.js';

let root: string, file: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-anchors-')); file = path.join(root, 'original.md'); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const preview = (budget?: number) => readEntrySource({ source: { type: 'file', value: file } },
  { workspaceRoot: root, wikiRoot: root, maxPayloadBytes: 10000 }, budget);

it('locates exact Unicode/CRLF excerpts across reading budgets without changing the original', () => {
  const text = '标题\r\n\r\n第一段 🌱\r\n目标段落。\r\n\r\n' + '后文'.repeat(200);
  fs.writeFileSync(file, text); const stat = fs.statSync(file);
  const small = preview(100), large = preview();
  const anchor = locateSourceQuote(small, '🌱\r\n目标段落。')!;
  expect(anchor).toMatchObject({ start: text.indexOf('🌱'), quote: '🌱\r\n目标段落。' });
  expect(small.truncated).toBe(true); expect(large.revision).toBe(small.revision);
  expect(resolveSourceAnchor(large, JSON.parse(JSON.stringify(anchor)))).toBe('matched');
  expect(fs.readFileSync(file, 'utf8')).toBe(text); expect(fs.statSync(file).mtimeMs).toBe(stat.mtimeMs);
});

it('does not guess duplicate, overlapping, absent, whitespace, or oversized quotes', () => {
  fs.writeFileSync(file, 'same same aaaa'); const p = preview();
  for (const quote of ['same', 'aaa', 'missing', ' ', 'x'.repeat(513)]) expect(locateSourceQuote(p, quote)).toBeUndefined();
});

it('detects changes anywhere in the file even when the selected excerpt is unchanged', () => {
  fs.writeFileSync(file, 'quote\nold'); const p = preview(); const anchor = locateSourceQuote(p, 'quote')!;
  fs.writeFileSync(file, 'quote\nnew');
  expect(resolveSourceAnchor(preview(), anchor)).toBe('changed');
  expect(resolveSourceAnchor(p, { ...anchor, quote: 'xxxxx' })).toBe('changed');
});

it('does not relocate a quote to a same-content replacement or a different physical file', () => {
  fs.writeFileSync(file, 'unique quote'); const anchor = locateSourceQuote(preview(), 'quote')!;
  fs.writeFileSync(file + '.tmp', 'unique quote'); fs.renameSync(file + '.tmp', file);
  expect(resolveSourceAnchor(preview(), anchor)).toBe('changed');
  fs.renameSync(file, path.join(root, 'moved.md')); file = path.join(root, 'moved.md');
  expect(resolveSourceAnchor(preview(), anchor)).toBe('changed');
});

it('distinguishes preview coverage, missing sources, and malformed historic locators', () => {
  fs.writeFileSync(file, 'prefix\n\nquote'); const anchor = locateSourceQuote(preview(), 'quote')!;
  expect(resolveSourceAnchor(preview(6), anchor)).toBe('outside_preview');
  for (const value of [null, { ...anchor, version: 2 }, { ...anchor, start: -1 },
    { ...anchor, end: Infinity }, { ...anchor, revision: '../path' }, { ...anchor, quote: '' }]) {
    expect(parseSourceAnchor(value)).toBeUndefined(); expect(resolveSourceAnchor(preview(), value)).toBe('invalid');
  }
  fs.unlinkSync(file); expect(resolveSourceAnchor(preview(), anchor)).toBe('unavailable');
});

it('anchors retained originals after wrapper frontmatter is removed', () => {
  const cache = path.join(root, 'snapshot.md');
  fs.writeFileSync(cache, '---\npithWikiVersion:\n  contentHash: abc\n---\n---\nauthor: original\n---\n原文片段');
  const p = readEntrySource({ source: { type: 'file', value: file, cachePath: cache, convertedBy: 'wiki-version-snapshot' } },
    { workspaceRoot: root, wikiRoot: root, maxPayloadBytes: 10000 });
  expect(p.text).toContain('author: original'); expect(p.text).not.toContain('pithWikiVersion');
  expect(resolveSourceAnchor(p, locateSourceQuote(p, '原文片段'))).toBe('matched');
});

it('rejects a source changed during reading instead of issuing a mixed-version anchor', () => {
  fs.writeFileSync(file, 'original text'); const read = fs.readSync.bind(fs);
  vi.spyOn(fs, 'readSync').mockImplementationOnce(((...args: Parameters<typeof fs.readSync>) => {
    const result = read(...args); fs.writeFileSync(file, 'modified text'); return result;
  }) as typeof fs.readSync);
  const p = preview(); expect(p.available).toBe(false); expect(p.revision).toBeUndefined();
  expect(p.reason).toContain('变化'); expect(locateSourceQuote(p, 'original')).toBeUndefined();
});
