import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { ContextAssembler } from '../src/wiki/assembler.js';

let root: string, library: LibraryService, assembler: ContextAssembler;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-assembler-budget-'));
  library = new LibraryService(root, { persist: false }); assembler = new ContextAssembler(library);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const put = (id: string, content: string, collection = 'work') => library.put({ id, title: `budget ${id}`, collection,
  content, summary: '', tags: [], links: [], source: { type: 'inline' }, updated: '2026-11-11' });

it('bounds a huge first match while preserving its physical reference, truncation notice and original bytes', () => {
  const entry = put('large', '😀中文内容'.repeat(30000)); put('other', 'not selected', 'private');
  const file = path.join(root, entry.wikiPath!), before = fs.readFileSync(file);
  const result = assembler.query('budget', 1000, { wikiPaths: [entry.wikiPath!] });
  expect(result.context.length).toBeLessThanOrEqual(2800);
  expect(result.context).toContain('budget large'); expect(result.context).toContain('已截断');
  expect(result.references.map(r => r.wikiPath)).toEqual([entry.wikiPath]);
  expect(result.referencedEntries).toEqual(['large']);
  expect(result.context).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  expect(fs.readFileSync(file)).toEqual(before);
});

it('counts separators in the packed budget and reports only actually included references', () => {
  put('a', 'first'); put('b', 'second'); put('c', 'third');
  const full = assembler.query('budget', 1000);
  const tokens = Math.ceil((full.context.length - 2) / 2.8);
  const result = assembler.query('budget', tokens);
  expect(result.context.length).toBeLessThanOrEqual(Math.floor(tokens * 4 * 0.7));
  expect(result.references.length).toBeGreaterThan(0);
  expect(result.references.every(ref => result.context.includes(`(${ref.id})`))).toBe(true);
});

it.each([0, -1, NaN, Infinity])('does not return an unbounded context for invalid budget %s', budget => {
  put('large', 'body'.repeat(1000));
  expect(assembler.query('budget', budget)).toEqual({ context: '', references: [], referencedEntries: [] });
});

it('keeps ordinary fitting content unchanged and respects a tiny positive budget', () => {
  const entry = put('small', 'short body');
  const result = assembler.query('budget', 1000);
  expect(result.context).toContain('short body'); expect(result.context).not.toContain('已截断');
  expect(result.references[0].wikiPath).toBe(entry.wikiPath);
  expect(assembler.query('budget', 1).context.length).toBeLessThanOrEqual(2);
});
