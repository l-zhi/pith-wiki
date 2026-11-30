import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { defaultConverters, ConverterRegistry } from '../src/wiki/converters/index.js';
import { LibraryService } from '../src/wiki/library.js';
import { HydrationService } from '../src/wiki/hydration.js';
import { processJob } from '../src/wiki/queue/processJob.js';

it.each(defaultConverters())('$name refuses an already-cancelled direct parse before decoding input', async converter => {
  const reason = new Error('Caller cancelled parsing');
  await expect(converter.convert({ filePath: '/unused', bytes: Buffer.from('Unprocessed input') },
    { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
});

it('the email parser refuses a result that arrives after cancellation', async () => {
  const converter = defaultConverters().find(c => c.name === 'eml-mailparser')!;
  const controller = new AbortController(), reason = new Error('Cancelled during MIME parsing');
  const result = converter.convert({ filePath: '/mail.eml', bytes: Buffer.from('Subject: Keep\r\n\r\nOriginal email body') }, { signal: controller.signal });
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
});

it.each(['empty-cache', 'blank-cache', 'cancel-cache-read', 'cancel-conversion'] as const)(
  '%s never reaches the model as empty or cancelled text', async boundary => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-parsing-boundary-'));
    try {
      const file = path.join(dir, 'source.txt'); fs.writeFileSync(file, 'Original bytes');
      const library = new LibraryService(path.join(dir, 'wiki'), { persist: false });
      const hydrator = new HydrationService({ chat: { completions: { create: async () => { throw new Error('No model'); } } } }, 'unused', library);
      const hydrate = vi.spyOn(hydrator, 'hydrate').mockImplementation(async input => ({ id: 'must-not-save', title: 'Unexpected Wiki',
        collection: input.collectionId, content: 'Unexpected result', summary: '', tags: [], links: [], source: input.source, updated: '2026-01-01' }));
      const controller = new AbortController(), registry = new ConverterRegistry();
      const convert = vi.fn(async () => {
        if (boundary === 'cancel-conversion') controller.abort();
        return { content: 'Late or unexpected conversion' };
      });
      registry.register({ name: 'boundary-parser', extensions: ['.txt'], convert });
      const cache = {
        get: vi.fn(async () => {
          if (boundary === 'cancel-cache-read') controller.abort();
          return boundary === 'empty-cache' || boundary === 'blank-cache'
            ? { content: boundary === 'empty-cache' ? '' : '\n\f \t', cachedAt: '2026-01-01' } : null;
        }),
        put: vi.fn(async () => {}),
      };
      const onParsed = vi.fn();
      const pending = processJob(file, { collection: 'work', force: false, library, hydrator,
        existingEntries: [], existingPaths: new Set(), claimedIds: new Set(), cache, converterRegistry: registry,
        signal: controller.signal, onParsed });
      if (boundary.startsWith('cancel')) await expect(pending).rejects.toThrow();
      else expect(await pending).toMatchObject({ status: 'ok', cacheHit: false });
      expect(convert).toHaveBeenCalledTimes(boundary === 'cancel-cache-read' ? 0 : 1);
      if (boundary.startsWith('cancel')) {
        expect(cache.put).not.toHaveBeenCalled();
        expect(onParsed).not.toHaveBeenCalled();
        expect(hydrate).not.toHaveBeenCalled();
        expect(library.list()).toEqual([]);
        expect(fs.existsSync(path.join(library.getWikiRoot(), 'work/.cache'))).toBe(false);
      } else {
        // A corrupt derived cache must not make a readable original unusable.
        expect(cache.put).toHaveBeenCalledOnce();
        expect(onParsed).toHaveBeenCalledOnce();
        expect(hydrate).toHaveBeenCalledOnce();
        expect(hydrate.mock.calls[0][0].rawContent).toBe('Late or unexpected conversion');
        expect(library.list()).toHaveLength(1);
      }
      expect(fs.readFileSync(file, 'utf8')).toBe('Original bytes');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },
);
