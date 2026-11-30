import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueueStore } from '../../src/wiki/queue/store.js';
import { LibraryService } from '../../src/wiki/library.js';
import { readTaskDigest, readTaskImage } from '../src/engine/taskDashboard.js';

let dir: string;
let store: QueueStore;
let library: LibraryService;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-task-digest-'));
  store = new QueueStore(path.join(dir, 'queue.json'));
  library = new LibraryService(path.join(dir, 'wiki'));
});

describe('expanded task image preview', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  function imageJob() {
    const file = path.join(dir, 'original.png'); fs.writeFileSync(file, png);
    const job = { id: 'image', file, collection: 'work', status: 'dead' as const,
      force: false, attempts: 3, enqueuedAt: '2026-11-12' };
    store.mutate(state => { state.jobs.image = job; });
    return job;
  }
  const safety = () => ({ workspaceRoot: dir, wikiRoot: library.getWikiRoot(), readOnly: true, maxPayloadBytes: 10000 });

  it('previews a failed image task without changing the queue or original', async () => {
    const job = imageJob(), before = fs.readFileSync(store.path);
    expect(await readTaskImage(job, library, safety())).toEqual({ dataUrl: `data:image/png;base64,${png.toString('base64')}` });
    expect(fs.readFileSync(store.path)).toEqual(before); expect(fs.readFileSync(job.file)).toEqual(png);
  });

  it('uses the verified retained image even when the original is missing', async () => {
    const job = imageJob(), cachePath = path.join(library.getWikiRoot(), 'work/.cache/original.png');
    fs.mkdirSync(path.dirname(cachePath), { recursive: true }); fs.writeFileSync(cachePath, png); fs.unlinkSync(job.file);
    const retained = { ...job, originalSource: { cachePath, contentHash: createHash('sha256').update(png).digest('hex') } };
    const reader = vi.fn();
    expect((await readTaskImage(retained, library, safety(), reader)).dataUrl).toContain('data:image/png;base64,');
    expect(reader).not.toHaveBeenCalled();
    fs.writeFileSync(cachePath, 'changed');
    expect(await readTaskImage(retained, library, safety(), reader)).toMatchObject({ reason: expect.any(String) });
  });

  it('shows a download hint and can refresh after the image becomes available', async () => {
    const job = imageJob();
    expect(await readTaskImage(job, library, safety(), async () => ({ state: 'waiting_download' })))
      .toMatchObject({ reason: expect.stringContaining('尚未下载') });
    expect((await readTaskImage(job, library, safety(), async () => ({ state: 'ready', bytes: png }))).dataUrl).toBeTruthy();
  });

  it('does not expose files outside the allowed roots or disguised non-images', async () => {
    const job = imageJob();
    expect((await readTaskImage({ ...job, file: '/outside/private.png' }, library, safety())).dataUrl).toBeUndefined();
    fs.writeFileSync(job.file, '<script>not an image</script>');
    expect((await readTaskImage(job, library, safety())).dataUrl).toBeUndefined();
  });
});
afterEach(() => { library.flushIndex(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('dashboard reads real queue state', () => {
  it('includes paused/cancelled jobs without counting them as completed', () => {
    store.mutate(s => {
      for (const status of ['pending', 'paused', 'running', 'completed', 'cancelled', 'dead'] as const) {
        s.jobs[status] = { id: status, file: `/source/${status}.md`, collection: 'work', force: false,
          status, enqueuedAt: '2026-01-01', attempts: 0, stage: status };
      }
    });
    const digest = readTaskDigest(store, library, 'self');
    expect(digest.jobs).toHaveLength(6);
    expect(digest.counts).toEqual({ pending: 1, running: 1, completed: 1, dead: 1 });
    expect(digest.dead.map(j => j.id)).toEqual(['dead']);
    expect(digest.canControl).toBe(true);
    expect(readTaskDigest(store, library, 'external').canControl).toBe(false);
    expect(readTaskDigest(store, library, 'self', undefined, false).canControl).toBe(false);
  });
  it('distinguishes a corrupt queue from an empty queue and disables actions', () => {
    fs.writeFileSync(store.path, '{bad');
    const digest = readTaskDigest(store, library, 'self');
    expect(digest.readError).toContain('无法读取任务');
    expect(digest.canControl).toBe(false);
    fs.unlinkSync(store.path);
    expect(readTaskDigest(store, library, 'self').readError).toBeUndefined();
  });
  it('opens the actual source result even if its Wiki was saved in another collection', () => {
    const entry = library.putNew({ id: 'result', collection: 'old', title: 'Old Wiki', content: 'preserve', summary: '',
      links: [], tags: [], updated: '2026-01-01', source: { type: 'file', value: '/source/same.md' } });
    store.mutate(s => { s.jobs.one = { id: 'one', file: '/source/same.md', collection: 'new', force: false,
      status: 'completed', attempts: 0, enqueuedAt: '2026-01-01', finalEntryId: entry.id }; });
    const digest = readTaskDigest(store, library, 'self');
    expect(digest.jobs?.[0].result).toEqual({ id: 'result', collection: 'old', wikiPath: 'old/result.md' });
    // An ambiguous legacy ID must not open an arbitrary file.
    const original = path.join(dir, 'wiki/old/result.md');
    const duplicate = path.join(dir, 'wiki/other/result.md');
    fs.mkdirSync(path.dirname(duplicate), { recursive: true });
    fs.copyFileSync(original, duplicate);
    library.refreshIfStale();
    expect(readTaskDigest(store, library, 'self').jobs?.[0].result).toBeUndefined();
    store.mutate(s => { s.jobs.one.finalWikiPath = 'other/result.md'; });
    expect(readTaskDigest(store, library, 'self').jobs?.[0].result).toEqual({ id: 'result', collection: 'other', wikiPath: 'other/result.md' });
    // Do not silently fall back to another same-ID file if the recorded result disappeared.
    fs.unlinkSync(duplicate); library.refreshIfStale();
    expect(readTaskDigest(store, library, 'self').jobs?.[0].result).toBeUndefined();
  });
});
