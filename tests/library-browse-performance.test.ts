import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { listSourceDocuments } from '../src/wiki/sourceDocuments.js';

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-browse-')); roots.push(root);
  const wikiRoot = path.join(root, 'wiki'); fs.mkdirSync(path.join(wikiRoot, 'output'), { recursive: true });
  const output = path.join(wikiRoot, 'output', 'AI Output.md');
  fs.writeFileSync(output, '# Existing output, preserved exactly\n');
  const warnings: string[] = [];
  const library = new LibraryService(wikiRoot, { persist: false, onWarn: message => warnings.push(message) });
  const queue = new QueueStore(path.join(root, 'queue.json'));
  return { root, wikiRoot, output, warnings, library, queue };
}

it('does not repeat an unchanged legacy output warning on every source lookup', () => {
  const { library, warnings, output } = fixture();
  const before = fs.readFileSync(output);
  for (let i = 0; i < 10; i++) library.findAllBySource({ type: 'file', value: `/missing/${i}.md` });
  expect(warnings).toHaveLength(1);
  expect(fs.readFileSync(output)).toEqual(before);
});

it('browses retained queue receipts without rereading every Wiki for every job', () => {
  const { root, wikiRoot, library, queue, output } = fixture();
  queue.mutate(state => {
    for (let i = 0; i < 30; i++) {
      const file = path.join(root, `original-${i}.pdf`); fs.writeFileSync(file, 'original');
      state.jobs[`job-${i}`] = { id: `job-${i}`, file, collection: 'work', status: 'completed',
        finalEntryId: `legacy-${i}`, attempts: 1, force: false, enqueuedAt: '2026-11-11T00:00:00Z' };
    }
  });
  library.list();
  const read = vi.spyOn(fs, 'readFileSync');
  const documents = listSourceDocuments(library, queue, { workspaceRoot: root, wikiRoot, maxPayloadBytes: 10000, readOnly: true });
  expect(documents).toHaveLength(30);
  expect(read.mock.calls.filter(([file]) => file === output).length).toBeLessThanOrEqual(1);
});
