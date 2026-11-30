import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../../src/wiki/library.js';
import { outputReferenceCandidates, outputReferenceReads, resolveOutputReferences } from '../src/engine/outputReferences.js';
import type { SourceDocument } from '../../src/wiki/sourceDocuments.js';

let root: string, library: LibraryService, report: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-output-refs-'));
  library = new LibraryService(path.join(root, 'wiki'), { persist: false });
  report = path.join(root, 'wiki/output/report.md');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const call = (id: string, name: string, args: object = {}) => ({ role: 'assistant', tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] });
const result = (id: string, value: object) => ({ role: 'tool', tool_call_id: id, content: JSON.stringify(value) });
const read = (id: string, name: string, value: object, args = {}) => [call(id, name, args), result(id, value)];
const ref = (id: string) => ({ id, title: `Old ${id}`, collection: 'work', wiki_path: `work/${id}.md` });
const put = (id: string, sourceFile?: string) => library.put({ id, title: `Current ${id}`, collection: 'work',
  content: `Content ${id}`, tags: [], links: [], summary: '', updated: '2026-11-30',
  source: sourceFile ? { type: 'file', value: sourceFile } : { type: 'inline' } });

it('accepts only paired successful directed reads, excluding browse, unknown, ambiguous and cross-turn results', () => {
  const messages = [
    ...read('valid', 'wiki_get', { ok: true, entry: ref('source') }),
    ...read('query', 'wiki_query', { ok: true, references: [ref('query')] }),
    ...read('list', 'wiki_list', { ok: true, items: [ref('browse')] }),
    ...read('grep', 'wiki_grep', { ok: true, items: [ref('browse')] }),
    ...read('unknown', 'other', { ok: true, entry: ref('unknown') }),
    ...read('failed', 'wiki_get', { ok: false, entry: ref('failed') }),
    result('orphan', { ok: true, entry: ref('orphan') }),
    call('duplicate', 'wiki_get'), call('duplicate', 'wiki_get'), result('duplicate', { ok: true, entry: ref('duplicate') }),
    result('order', { ok: true, entry: ref('order') }), call('order', 'wiki_get'),
    call('previous', 'wiki_get'), { role: 'user', content: 'Next turn' }, result('previous', { ok: true, entry: ref('previous') }),
  ];
  const evidence = outputReferenceReads(messages, report, 'summary', root);
  expect(evidence.scope).toBe('session');
  expect(outputReferenceCandidates(evidence.reads).map(item => item.id)).toEqual(['source', 'query']);
});

it('binds a write association to that turn before the actual successful output receipt', () => {
  const messages = [
    ...read('old', 'wiki_get', { ok: true, entry: ref('old') }),
    { role: 'user', content: 'Write report' },
    ...read('used', 'wiki_get', { ok: true, entry: ref('used') }),
    ...read('write', 'write_file', { ok: true, path: report }, { path: 'different-request.md' }),
    ...read('after', 'wiki_get', { ok: true, entry: ref('after') }),
    { role: 'user', content: 'Unrelated next question' },
    ...read('later', 'wiki_get', { ok: true, entry: ref('later') }),
  ];
  for (const relation of ['summary', 'write'] as const) {
    const evidence = outputReferenceReads(messages, report, relation, root);
    expect(evidence.scope).toBe('output');
    expect(outputReferenceCandidates(evidence.reads).map(item => item.id)).toEqual(['used']);
  }
  expect(outputReferenceReads(messages, `${report}-different`, 'write', root).reads).toEqual([]);
});

it('does not infer a successful read or output from assistant prose or failed writes', () => {
  const messages = [
    { role: 'assistant', content: `[source](work/source.md) and wrote ${report}` },
    ...read('failed-write', 'write_file', { ok: false, path: report }),
    ...read('no-path', 'read_file', { ok: true, content: 'work/source.md' }, { path: 'work/source.md' }),
  ];
  expect(outputReferenceReads(messages, report, 'write', root).reads).toEqual([]);
  expect(outputReferenceCandidates(outputReferenceReads(messages, report, 'summary', root).reads)).toEqual([]);
});

it('resolves current readable identities and deduplicates generic references beneath precise passages', () => {
  put('source');
  const anchor = { version: 1 as const, revision: 'a'.repeat(64), start: 0, end: 5, quote: 'quote' };
  const candidates = outputReferenceCandidates(outputReferenceReads([
    ...read('get', 'wiki_get', { ok: true, entry: ref('source') }),
    ...read('source', 'wiki_read_source', { ok: true, ...ref('source'), source_anchor: anchor }),
    ...read('query', 'wiki_query', { ok: true, references: [ref('source')] }),
  ], report, 'summary', root).reads);
  const bytes = fs.readFileSync(path.join(root, 'wiki/work/source.md'));
  expect(resolveOutputReferences(candidates, library, [], root, report)).toEqual({ references: [{ id: 'source', title: 'Current source',
    collection: 'work', wikiPath: 'work/source.md', sourceAnchor: anchor }], incomplete: false });
  expect(fs.readFileSync(path.join(root, 'wiki/work/source.md'))).toEqual(bytes);
});

it('resolves exact read_file paths, but never guesses between multiple Wikis for an original', () => {
  const original = path.join(root, 'original.md'); fs.writeFileSync(original, 'original');
  put('a', original); put('b', original);
  expect(resolveOutputReferences([{ path: 'wiki/work/a.md' }], library, [], root, report).references).toEqual([
    { id: 'a', title: 'Current a', collection: 'work', wikiPath: 'work/a.md' },
  ]);
  expect(resolveOutputReferences([{ path: original }], library, [], root, report)).toEqual({ references: [], incomplete: true });
});

it('keeps ambiguous old IDs unresolved and respects current read denial without returning historical titles', () => {
  put('same');
  fs.mkdirSync(path.join(root, 'wiki/work/nested'), { recursive: true });
  fs.copyFileSync(path.join(root, 'wiki/work/same.md'), path.join(root, 'wiki/work/nested/same.md'));
  library.invalidate();
  expect(resolveOutputReferences([{ id: 'same', collection: 'work' }], library, [], root, report).references).toEqual([]);
  expect(resolveOutputReferences([{ id: 'same', wikiPath: 'work/nested/same.md' }], library, [], root, report).references[0]?.wikiPath)
    .toBe('work/nested/same.md');
  const denial = vi.spyOn(library, 'assertReadableReferences').mockImplementation(() => { throw new Error('denied'); });
  expect(resolveOutputReferences([{ wikiPath: 'work/same.md' }], library, [], root, report)).toEqual({ references: [], incomplete: true });
  denial.mockRestore();
});

it('retains admitted source-only documents and resolves a source task that later gained a Wiki', () => {
  const source: SourceDocument = { jobId: 'source-job', collection: 'work', title: 'Retained original', status: 'dead',
    enqueuedAt: '2026-11-30', updated: '2026-11-30', source: { type: 'file', value: path.join(root, 'original.md') } };
  fs.writeFileSync(source.source.value!, 'original');
  expect(resolveOutputReferences([{ sourceJobId: source.jobId }], library, [source], root, report).references).toEqual([
    { id: 'source-job', sourceJobId: 'source-job', title: 'Retained original', collection: 'work' },
  ]);
  const entry = put('source', source.source.value);
  expect(resolveOutputReferences([{ sourceJobId: source.jobId }], library, [], root, report, () => entry).references[0]?.wikiPath)
    .toBe('work/source.md');
});

it('bounds references and omits the report itself without changing the stored documents', () => {
  for (let i = 0; i < 101; i++) put(`source-${i}`);
  const candidates = library.list().map(entry => ({ wikiPath: entry.wikiPath }));
  expect(resolveOutputReferences(candidates, library, [], root, report)).toMatchObject({ references: expect.any(Array), incomplete: true });
  expect(resolveOutputReferences(candidates, library, [], root, report).references).toHaveLength(100);
  const self = path.join(root, 'wiki/work/source-0.md');
  expect(resolveOutputReferences([{ wikiPath: 'work/source-0.md' }], library, [], root, self).references).toEqual([]);
});
