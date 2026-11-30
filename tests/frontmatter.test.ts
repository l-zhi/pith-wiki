import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parseFrontmatter, stringifyFrontmatter } from '../src/frontmatter.js';
import { LibraryService } from '../src/wiki/library.js';
import { loadSkill } from '../src/skills/index.js';

let dir: string;
const global = globalThis as unknown as Record<string, unknown>;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-frontmatter-')); global.__pithFrontmatterExecuted = false; });
afterEach(() => { delete global.__pithFrontmatterExecuted; fs.rmSync(dir, { recursive: true, force: true }); });
const code = '(globalThis.__pithFrontmatterExecuted = true, {id: "safe-looking", title: "Title", name: "skill", description: "desc"})';
it.each(['js', 'javascript', 'JavaScript', 'JS'])('refuses executable %s metadata on parse and stringify without side effects', language => {
  const text = `---${language}\n${code}\n---\nbody`;
  expect(() => parseFrontmatter(text)).toThrow(/Executable/);
  expect(() => parseFrontmatter(text)).toThrow(/Executable/);
  expect(() => stringifyFrontmatter(text, { title: 'new' })).toThrow(/Executable/);
  expect(global.__pithFrontmatterExecuted).toBe(false);
});
it('keeps YAML, JSON, BOM, unknown metadata and ordinary body parsing', () => {
  const parsed = parseFrontmatter('\uFEFF---\nsource: {cachePath: /cache/original.md}\ncustom: [one, two]\n---\nbody');
  expect(parsed.data.custom).toEqual(['one', 'two']);
  expect(parsed.content.trim()).toBe('body');
  expect(parseFrontmatter('---json\n{"custom":{"keep":true}}\n---\nbody').data).toEqual({ custom: { keep: true } });
  expect(parseFrontmatter(stringifyFrontmatter('body', parsed.data)).data).toEqual(parsed.data);
});
it('library inspection and skill discovery do not execute metadata and retain original files', () => {
  const text = `---js\n${code}\n---\nbody`;
  fs.mkdirSync(path.join(dir, 'work')); const wiki = path.join(dir, 'work', 'entry.md'); fs.writeFileSync(wiki, text);
  const library = new LibraryService(dir, { persist: false });
  expect(library.inspect().issues).toEqual([expect.objectContaining({ code: 'invalid' })]);
  expect(library.list()).toEqual([]);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  expect(() => loadSkill(dir)).toThrow(/Executable/);
  expect(global.__pithFrontmatterExecuted).toBe(false);
  expect(fs.readFileSync(wiki, 'utf8')).toBe(text);
});
