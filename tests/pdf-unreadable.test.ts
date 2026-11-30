import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PDFParse, PasswordException } from 'pdf-parse';
import { pdfParseConverter } from '../src/wiki/converters/builtin/pdf.js';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { enqueueFromWatch } from '../src/wiki/queue/watcher.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import type { HydrationService } from '../src/wiki/hydration.js';

const fixture = (name: string) => fs.readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)));
let root: string, library: LibraryService, queue: QueueStore;
const hydrate = vi.fn(async () => { throw new Error('Model must not run'); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-unreadable-pdf-')));
  library = new LibraryService(path.join(root, 'wiki'), { persist: false });
  queue = new QueueStore(path.join(root, 'queue.json')); hydrate.mockClear();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('the encrypted fixture contains valid text with its public fixture password, but the converter cannot read it', async () => {
  const bytes = fixture('password-protected.pdf');
  const parser = new PDFParse({ data: new Uint8Array(bytes), password: 'fixture-password' });
  try { expect((await parser.getText()).pages[0].text).toContain('Protected synthetic text'); }
  finally { await parser.destroy(); }
  await expect(pdfParseConverter.convert({ filePath: '/fixture.pdf', bytes }, {})).rejects.toBeInstanceOf(PasswordException);
});

it('the image-only fixture has an actual raster image but no text layer', async () => {
  const bytes = fixture('image-only.pdf'), parser = new PDFParse({ data: new Uint8Array(bytes) });
  try {
    const images = await parser.getImage({ imageThreshold: 0, imageDataUrl: false });
    expect(images.pages[0].images).toHaveLength(1);
    expect((await parser.getText()).pages[0].text.trim()).toBe('');
  } finally { await parser.destroy(); }
});

it.each(['password-protected.pdf', 'image-only.pdf', 'broken.pdf'])('%s fails without parsed receipt, model calls or changes to existing Wiki', async name => {
  const file = path.join(root, name), bytes = name === 'broken.pdf' ? Buffer.from('%PDF-1.4\ninvalid') : fixture(name);
  fs.writeFileSync(file, bytes);
  library.put({ id: 'keep', title: 'Keep', content: 'Old Wiki remains readable', summary: '', tags: [], links: [],
    collection: 'work', updated: '2020-01-01', source: { type: 'inline', value: 'Original' } });
  const wiki = path.join(library.getWikiRoot(), 'work/keep.md'), before = fs.readFileSync(wiki);
  enqueueFromWatch(queue, file, 'work', 'add', undefined, 'wiki');
  await runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService,
    concurrency: 1, maxAttempts: 1, backoffMs: [], signal: new AbortController().signal,
    logDir: path.join(root, 'logs'), log: () => {} });
  const job = Object.values(queue.load().jobs)[0];
  expect(job.status).toBe('dead'); expect(job.parsedSource).toBeUndefined();
  expect(job.lastError).toMatch(name === 'password-protected.pdf' ? /password/i : name === 'image-only.pdf' ? /empty/i : /PDF/i);
  expect(hydrate).not.toHaveBeenCalled(); expect(library.list()).toHaveLength(1);
  expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.readFileSync(wiki)).toEqual(before);
  queue = new QueueStore(queue.path);
  expect(Object.values(queue.load().jobs)[0]).toEqual(job);
});
