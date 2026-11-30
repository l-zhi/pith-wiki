import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { QueueStore } from '../src/wiki/queue/store.js';
import { retryDeadJobs } from '../src/wiki/queue/control.js';

it.each(['request-pending', 'response-received', 'graceful-shutdown'] as const)(
  'does not repeat a committed external write after %s and a fresh process restart', async boundary => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-side-effect-recovery-')));
    const children: ChildProcess[] = [];
    const store = new QueueStore(path.join(dir, 'queue.json'));
    const server = createServer();
    const effects = path.join(dir, 'external-service.log');
    const wikiFile = path.join(dir, 'wiki/work/old.md');
    const wikiBytes = Buffer.from('---\r\nid: old\r\ntitle: Existing Wiki\r\ntags: []\r\nlinks: []\r\nupdated: 2025-01-01\r\ncustom: keep\r\n---\r\nManual edits remain.\r\n');
    fs.mkdirSync(path.dirname(wikiFile), { recursive: true }); fs.writeFileSync(wikiFile, wikiBytes);
    const completed = { id: 'done', file: '/missing/original.md', collection: 'work', force: true,
      status: 'completed' as const, attempts: 2, attemptCount: 3, enqueuedAt: '2025-01-01',
      finalEntryId: 'old', finalWikiPath: 'work/old.md', unknownReceipt: { preserve: true } };
    store.mutate(s => {
      s.jobs.done = completed;
      s.jobs.write = { id: 'write', collection: 'output', force: false, status: 'pending', attempts: 1, attemptCount: 2,
        enqueuedAt: '2026-01-01', lastError: 'Preserve previous attempt diagnostic', unknownReceipt: { keep: ['prior'] },
        scheduled: { taskId: 'daily', taskCreatedAt: '2026-01-01', scheduleKey: 'once', fireTime: '2026-01-02',
          input: 'Write a synthetic result', title: 'Synthetic write', outputSubpath: 'daily', requireApproval: false,
          review: false, advance: false, resultStatus: 'ok' } };
    });
    let requests = 0;
    server.on('request', (req, res) => {
      let body = '';
      req.setEncoding('utf8'); req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        requests++;
        // This service survives the worker. Its receipt is independent of queue state.
        fs.appendFileSync(effects, `${body}:committed\n`);
        if (boundary === 'response-received') res.end('external-receipt-1');
      });
    });
    function launch(mode: string, endpoint: string) {
      const child = fork(fileURLToPath(new URL('./fixtures/queue-side-effect-worker.ts', import.meta.url)), [dir, endpoint, mode],
        { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          env: { PATH: process.env.PATH, HOME: dir, TMPDIR: os.tmpdir(), PITH_WIKI_HOME: dir,
            PITH_WIKI_CONFIG_PATH: path.join(dir, 'config.json') } });
      children.push(child);
      const messages: { type: string; summary?: unknown; message?: string }[] = [];
      let stderr = '';
      child.on('message', message => messages.push(message as typeof messages[number]));
      child.stderr!.on('data', chunk => { stderr += chunk; });
      const exited = once(child, 'exit');
      return { child, messages, exited, stderr: () => stderr };
    }
    async function finish(worker: ReturnType<typeof launch>) {
      await expect.poll(() => worker.child.exitCode !== null || worker.child.signalCode !== null, { timeout: 10_000 }).toBe(true);
      return worker.exited;
    }
    try {
      server.listen(0, '127.0.0.1'); await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback port');
      const endpoint = `http://127.0.0.1:${address.port}/write`;
      const worker = launch('execute', endpoint);
      await expect.poll(() => requests, { timeout: 15_000 }).toBe(1);
      if (boundary === 'response-received')
        await expect.poll(() => worker.messages.some(m => m.type === 'response-received'), { timeout: 5_000 }).toBe(true);
      expect(store.load().jobs.write).toMatchObject({ status: 'running', attempts: 1, attemptCount: 3, sessionId: 'retained-session' });
      const startedAt = store.load().jobs.write.startedAt;
      worker.child.kill(boundary === 'graceful-shutdown' ? 'SIGTERM' : 'SIGKILL');
      const [code, signal] = await finish(worker);
      if (boundary === 'graceful-shutdown') {
        expect(code, worker.stderr()).toBe(0);
        expect(store.load().jobs.write.status).toBe('dead');
      } else {
        expect(signal).toBe('SIGKILL');
        expect(store.load().jobs.write.status).toBe('running');
      }
      expect(fs.readFileSync(effects, 'utf8')).toBe('write:committed\n');
      expect(worker.messages.filter(m => m.type === 'execute')).toHaveLength(1);
      expect(worker.messages.some(m => m.type === 'unexpected-model' || m.type === 'error')).toBe(false);

      const restarted = launch('recover', endpoint);
      expect((await finish(restarted))[0], restarted.stderr()).toBe(0);
      expect(restarted.messages).toEqual([{ type: 'done', summary: { ok: 0, dead: 0, cancelled: 0 } }]);
      const recovered = store.load().jobs.write;
      expect(recovered).toMatchObject({ status: 'dead', attempts: boundary === 'graceful-shutdown' ? 2 : 1,
        attemptCount: 3, startedAt, sessionId: 'retained-session', unknownReceipt: { keep: ['prior'] } });
      if (boundary !== 'graceful-shutdown') {
        expect(recovered.lastError).toContain('可能已经产生外部结果');
        expect(recovered.lastError).toContain('Preserve previous attempt diagnostic');
      }
      expect(recovered.status).not.toBe('completed');
      const jobsBeforeBatch = store.load().jobs;
      expect(retryDeadJobs(store, ['write'])).toEqual({ retried: 0, skipped: 1 });
      expect(store.load().jobs).toEqual(jobsBeforeBatch);
      const stateBytes = fs.readFileSync(store.path);
      const again = launch('recover', endpoint);
      expect((await finish(again))[0], again.stderr()).toBe(0);
      expect(again.messages).toEqual([{ type: 'done', summary: { ok: 0, dead: 0, cancelled: 0 } }]);
      expect(fs.readFileSync(store.path)).toEqual(stateBytes);
      expect(store.load().jobs.done).toEqual(completed);
      expect(fs.readFileSync(wikiFile)).toEqual(wikiBytes);
      expect(requests).toBe(1);
      expect(fs.readFileSync(effects, 'utf8')).toBe('write:committed\n');
      expect(fs.existsSync(`${store.path}.lock`)).toBe(false);
      if (boundary === 'response-received') expect(fs.readFileSync(path.join(dir, 'received-receipt.txt'), 'utf8')).toBe('external-receipt-1');
    } finally {
      await Promise.all(children.map(child => new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', () => resolve()); child.kill('SIGKILL');
      })));
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000,
);
