import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, expect, vi } from 'vitest';
import { runWatcher } from '../src/wiki/queue/watcher.js';
import { QueueStore } from '../src/wiki/queue/store.js';

// macOS can drop writes immediately after fs.watch/chokidar report readiness.
// Exercise native delivery and reconciliation together, without a warm-up sleep.
it.concurrent.each(Array.from({ length: 16 }, (_, n) => n))('collects files written immediately after ready (%i)', async n => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-watch-ready-'));
  const root = path.join(dir, 'notes'), wikiRoot = path.join(dir, 'wiki');
  fs.mkdirSync(root); fs.mkdirSync(wikiRoot);
  if (n % 2) fs.mkdirSync(path.join(root, 'sub'));
  const store = new QueueStore(path.join(dir, 'queue.json')), ac = new AbortController();
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const work = runWatcher({ store, signal: ac.signal, onReady: ready, cooldownMs: 0,
    extensions: ['.md', '.txt'], targets: [{ path: root, collection: 'work', recursive: false,
      processing: 'source', extensions: ['.md'], ignore: ['**/skip-{a,b}.md', '**/draft[0-9].md'] }],
    safety: { workspaceRoot: dir, wikiRoot, maxPayloadBytes: 1024, readOnly: false } });
  try {
    await started;
    for (const file of ['keep.MD', 'keep.txt', 'skip-a.md', 'draft1.md', ...(n % 2 ? ['sub/deep.md'] : [])])
      fs.writeFileSync(path.join(root, file), 'unchanged original');
    await vi.waitFor(() => expect(Object.values(store.load().jobs).map(job => job.file)).toEqual([path.join(root, 'keep.MD')]), { timeout: 4000 });
  } finally { ac.abort(); await work; fs.rmSync(dir, { recursive: true, force: true }); }
}, 8000);
