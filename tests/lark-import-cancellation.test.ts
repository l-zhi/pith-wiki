import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { importLarkSelection } from '../src/skills/larkImport.js';
import { LibraryService } from '../src/wiki/library.js';
import { QueueStore } from '../src/wiki/queue/store.js';
import { runQueue } from '../src/wiki/queue/runner.js';
import type { HydrationService, HydrateInput } from '../src/wiki/hydration.js';
import type { LarkCommand } from '../src/skills/lark.js';

let dir: string, library: LibraryService, queue: QueueStore;
const identity = { appId: 'cli_fixture', brand: 'feishu' as const, openId: 'ou_fixture' };
const doc = () => ({ document_id: 'doc1', revision_id: 1, content: '# 原始飞书文档\n\n正文保持完整', reference_map: { comments: { c1: { data: '评论内容' } } } });
let hydrate: ReturnType<typeof vi.fn>;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-lark-import-')));
  fs.mkdirSync(path.join(dir, 'wiki')); fs.mkdirSync(path.join(dir, 'logs'));
  library = new LibraryService(path.join(dir, 'wiki'), { persist: false }); queue = new QueueStore(path.join(dir, 'queue.json'));
  hydrate = vi.fn(async (input: HydrateInput) => ({ id: 'lark-doc', collection: input.collectionId, title: '整理后的文档', summary: '摘要', tags: [], links: [],
    content: '已有 Wiki 内容', source: input.source, updated: '2026-11-11T00:00:00Z' }));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const run = () => runQueue({ store: queue, library, hydrator: { hydrate } as unknown as HydrationService, concurrency: 1,
  maxAttempts: 1, backoffMs: [], signal: new AbortController().signal, logDir: path.join(dir, 'logs'), log: () => {} });

it('keeps the first committed source when cancellation arrives during the next read and resumes without rewriting it', async () => {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ larkConnection: { ...identity, profile: 'pith', enabled: true, capabilities: ['documents'], testedAt: new Date().toISOString() } }));
  fs.writeFileSync(path.join(dir, 'lark-cli'), '', { mode: 0o700 });
  const controller = new AbortController(); let cancelSecond = true;
  const execute = vi.fn(async (req: LarkCommand) => {
    if (req.args.includes('status')) return { code: 0, stderr: '', stdout: JSON.stringify({ ...identity, identity: 'user', identities: { user: { available: true, status: 'ready', openId: identity.openId } } }) };
    const second = req.args.includes('--doc=doc2');
    if (second && cancelSecond) controller.abort();
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'user', data: { document: second ? { ...doc(), document_id: 'doc2', content: '# 第二份文档' } : doc() } }) };
  });
  const options = { cwd: dir, file, env: { PATH: dir }, execute, selected: ['doc1', 'doc2'], collection: '飞书', library, queue, processing: 'source' as const, assertCurrent: () => {} };
  const result = await importLarkSelection({ ...options, signal: controller.signal });
  expect(result).toMatchObject({ items: [{ reference: 'doc1', status: 'queued' }], remaining: ['doc2'], error: 'cancelled' });
  const first = queue.load().jobs[result.items[0].jobId!]; const bytes = fs.readFileSync(first.file!);
  expect(Object.keys(queue.load().jobs)).toHaveLength(1);
  cancelSecond = false;
  const retry = await importLarkSelection(options);
  expect(retry).toMatchObject({ items: [{ reference: 'doc1', status: 'reused', jobId: first.id }, { reference: 'doc2', status: 'queued' }], remaining: [] });
  expect(queue.load().jobs[first.id]).toEqual(first); expect(fs.readFileSync(first.file!)).toEqual(bytes);
  await run(); expect(hydrate).not.toHaveBeenCalled(); expect(Object.keys(queue.load().jobs)).toHaveLength(2);
});
