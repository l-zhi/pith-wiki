/** Writable compatibility rehearsal using the built Engine and synthetic data only. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { previewConfigFile } from '../dist/src/config.js';
import { createBackup, planConfiguredBackup, verifyBackup, configuredRuntimePaths } from '../dist/src/maintenance/backup.js';
import { deriveJobId } from '../dist/src/wiki/queue/state.js';
import { ScheduleStore } from '../dist/src/schedule/store.js';
import { ScheduleService } from '../dist/src/schedule/service.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-upgrade-smoke-')));
const home = path.join(temp, 'profile'), wiki = path.join(home, 'wiki');
process.env = { PATH: process.env.PATH ?? '', HOME: path.join(temp, 'system-home'), TMPDIR: os.tmpdir(), SHELL: '/bin/sh',
  PITH_WIKI_HOME: home, PITH_WIKI_CONFIG_PATH: path.join(home, 'config.json') };
let child, sequence = 0, log = '', modelCalls = 0;
const pending = new Map();
const trap = createServer((_request, response) => {
  modelCalls++; response.writeHead(503); response.end('Unexpected model request in local upgrade rehearsal');
});
async function request(req) {
  const id = ++sequence;
  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${req.kind}; ${log.slice(-2000)}`)); }, 15_000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.send({ t: 'req', id, req });
  });
  assert.equal(response.ok, true, response.error);
  return response.data;
}
async function start() {
  const engine = pathToFileURL(path.join(root, 'desktop/out/main/engine.js')).href;
  const shim = `process.parentPort={on:(_event,handler)=>process.on('message',data=>handler({data})),postMessage:message=>process.send(message)};
    process.on('disconnect',()=>process.exit());import(${JSON.stringify(engine)}).catch(error=>{console.error(error);process.exit(1)});`;
  child = spawn(process.execPath, ['-e', shim], { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.stdout.on('data', data => { log += data; }); child.stderr.on('data', data => { log += data; });
  child.on('message', message => {
    if (message.t !== 'res') return;
    const item = pending.get(message.id); if (item) { pending.delete(message.id); item.resolve(message); }
  });
  const fail = error => { for (const item of pending.values()) item.reject(error); pending.clear(); };
  child.on('error', fail);
  child.on('exit', code => fail(new Error(`Engine exited ${code}; ${log.slice(-2000)}`)));
  const boot = await request({ kind: 'app.bootstrap' });
  assert.equal(boot.wikiRoot, wiki); assert.equal(boot.recoveryCopy, undefined);
}
async function stop() {
  await request({ kind: 'app.shutdown' });
  const exited = once(child, 'exit'); child.disconnect(); await exited;
}
async function until(check, description) {
  const end = Date.now() + 12_000;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error(`Timed out: ${description}; ${log.slice(-2000)}`);
}
try {
  for (const folder of ['wiki/work/nested', 'wiki/output', 'sessions', 'sources', 'queue']) fs.mkdirSync(path.join(home, folder), { recursive: true });
  fs.mkdirSync(process.env.HOME);
  trap.listen(0, '127.0.0.1'); await once(trap, 'listening');
  const source = path.join(home, 'sources/original.txt'), cache = path.join(home, 'cache.md');
  fs.writeFileSync(source, 'Current source differs from the old Wiki.\r\n');
  fs.writeFileSync(cache, 'Retained original source token.\r\n');
  const oldWiki = path.join(wiki, 'work/nested/legacy.md');
  fs.writeFileSync(oldWiki, `---\r\nid: legacy\r\ntitle: Legacy Wiki\r\ntags: [kept]\r\nlinks: []\r\nunknown: {preserve: true}\r\nsource:\r\n  type: file\r\n  value: ${JSON.stringify(source)}\r\n  cachePath: ${JSON.stringify(cache)}\r\n---\r\nOld manually edited Wiki.\r\n`);
  const output = path.join(wiki, 'output/Old Report With Spaces.md'); fs.writeFileSync(output, '# Original output\r\n');
  const history = path.join(home, 'sessions/old.jsonl');
  fs.writeFileSync(history, [
    { v: 1, type: 'meta', id: 'old', title: 'Historical chat', model: 'old-model', createdAt: '2026-01-01', unknown: 'preserve' },
    { type: 'msg', m: { role: 'user', content: 'Saved question' } },
  ].map(row => JSON.stringify(row)).join('\r\n') + '\r\n');
  const configFile = { workspaceRoot: home, wikiRoot: wiki, skillDirs: [], securityRulesFiles: [], securityEnabled: false,
    queueAutoStart: true, watchAutoStart: true, queueConcurrency: 1,
    watchDirs: [{ path: path.dirname(source), collection: 'work', initialScan: true }],
    apiKey: 'synthetic-unused-key', baseURL: `http://127.0.0.1:${trap.address().port}/v1`, requestTimeoutMs: 1000,
    telemetry: { enabled: false } };
  const configPath = path.join(home, 'config.json'); fs.writeFileSync(configPath, JSON.stringify(configFile));
  const config = previewConfigFile(configFile), queuePath = config.queueStatePath;
  const completed = { id: 'completed', file: source, collection: 'other', force: true, status: 'completed', attempts: 4,
    finalEntryId: 'legacy', completedAt: '2026-01-01', enqueuedAt: '2025-01-01', unknown: 'keep' };
  // A retained source has two same-ID Wiki files; its completed receipt selects one.
  const retainedSource = path.join(home, 'retained-original.md'); fs.writeFileSync(retainedSource, 'Retained source for two Wikis.');
  const resultFiles = ['first', 'second'].map(name => {
    const file = path.join(wiki, `work/result-${name}.md`);
    fs.writeFileSync(file, `---\nid: same-result\ntitle: Result ${name}\nunknown: preserve\nsource:\n  type: file\n  value: ${JSON.stringify(retainedSource)}\n---\n${name} retained Wiki.\n`);
    return file;
  });
  const sourceResult = { id: 'source-result', file: retainedSource, collection: 'work', force: false, status: 'completed', attempts: 1,
    finalEntryId: 'same-result', finalWikiPath: 'work/result-second.md', enqueuedAt: '2025-01-01' };
  const pendingId = deriveJobId(source, 'work');
  const queueBytes = Buffer.from(JSON.stringify({ version: 1, unknown: 'keep-root', jobs: {
    completed, [sourceResult.id]: sourceResult,
    [pendingId]: { id: pendingId, file: source, collection: 'work', force: true, status: 'pending', attempts: 2, enqueuedAt: '2025-01-01' },
    interrupted: { id: 'interrupted', file: source, collection: 'other', force: true, status: 'running', attempts: 3, enqueuedAt: '2025-01-01' },
  }, events: [] }) + '\r\n');
  fs.writeFileSync(queuePath, queueBytes);
  const schedules = new ScheduleService(new ScheduleStore(config.scheduleStatePath));
  schedules.create({ id: 'old-task', input: 'Historical disabled task', enabled: false,
    schedule: { kind: 'once', at: '2020-01-01T00:00:00Z' }, catchUp: true }, new Date('2019-01-01T00:00:00Z'));
  const oldSchedule = new ScheduleStore(config.scheduleStatePath).load().tasks['old-task'];
  const preserved = [oldWiki, source, cache, output, history, configPath, retainedSource, ...resultFiles].map(file => [file, fs.readFileSync(file)]);
  const assertPreserved = () => { for (const [file, bytes] of preserved) assert(fs.readFileSync(file).equals(bytes), `Old asset changed: ${path.relative(home, file)}`); };
  const before = path.join(temp, 'before');
  const plan = await planConfiguredBackup(config); await createBackup(plan.paths, before, configuredRuntimePaths(config), { plan });
  await start();
  await until(async () => (await request({ kind: 'queue.digest' })).counts.completed === 4, 'Legacy pending/running reuse');
  assert.equal((await request({ kind: 'library.source', id: 'legacy', collection: 'work', wikiPath: 'work/nested/legacy.md' })).text, fs.readFileSync(cache, 'utf8'));
  const checkSourceResult = async () => {
    const entry = await request({ kind: 'library.sourceDocument', jobId: sourceResult.id });
    assert.equal(entry.wikiPath, sourceResult.finalWikiPath); assert.equal(entry.content.trim(), 'second retained Wiki.');
    const entries = await request({ kind: 'library.entries', collection: 'work' });
    assert(!entries.some(item => item.sourceJobId === sourceResult.id), 'Published source must not duplicate the retained original');
    assert.deepEqual(JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs[sourceResult.id], sourceResult, 'Reading must not rewrite completed receipt');
  };
  await checkSourceResult();
  assert.equal((await request({ kind: 'session.resume', sessionId: 'old' })).meta.model, 'old-model');
  const draft = { requestId: randomUUID(), collection: 'work', title: 'New local note', content: 'Written after upgrade.', tags: ['new'] };
  const created = await request({ kind: 'library.createDraft', draft }); assert.equal(created.reused, false);
  const session = await request({ kind: 'session.create' }); await request({ kind: 'session.rename', sessionId: session.id, title: 'New local conversation' });
  const task = await request({ kind: 'schedule.create', payload: { input: 'New scheduled input', title: 'New disabled task', enabled: false,
    schedule: { kind: 'once', at: '2099-01-01T00:00:00Z' }, catchUp: true, requireApproval: true, review: false } });
  // Exercise the same held-backup contract used by the installed updater, with
  // the real worker and storage. No native installation or download is invoked.
  const preparation = { kind: 'app.prepareUpdate', operationId: randomUUID(), targetVersion: '0.7.0', destination: path.join(temp, 'prepared-update') };
  const prepared = await request(preparation);
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.backup.directory, preparation.destination);
  await verifyBackup(preparation.destination);
  assert.deepEqual(await request(preparation), prepared, 'Repeating preparation must reuse the held backup');
  await assert.rejects(request({ kind: 'session.create' }), /engine is frozen for an update/);
  await assert.rejects(request({ kind: 'library.createDraft', draft: { ...draft, requestId: randomUUID() } }), /engine is frozen for an update/);
  await request({ kind: 'app.resumeUpdate', operationId: preparation.operationId });
  assert.equal((await request({ kind: 'app.bootstrap' })).wikiRoot, wiki);
  assert.equal((await request({ kind: 'queue.digest' })).workerMode, 'self');
  await stop(); assertPreserved();
  assert(fs.readFileSync(`${queuePath}.v1.bak`).equals(queueBytes));
  const queue = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
  assert.equal(queue.version, 2); assert.equal(queue.unknown, 'keep-root'); assert.deepEqual(queue.jobs.completed, completed);
  assert.equal(queue.jobs[pendingId].attempts, 2); assert.equal(queue.jobs.interrupted.attempts, 3);
  const newFile = path.join(wiki, created.draft.wikiPath), newBytes = fs.readFileSync(newFile);
  await start();
  assert.equal((await request({ kind: 'library.createDraft', draft })).reused, true);
  assert.equal((await request({ kind: 'session.resume', sessionId: session.id })).meta.title, 'New local conversation');
  const tasks = await request({ kind: 'schedule.list' }); assert.equal(tasks.length, 2); assert(tasks.some(item => item.id === task.id));
  assert.equal((await request({ kind: 'queue.digest' })).counts.completed, 4);
  await checkSourceResult();
  const finalPreparation = await request({ kind: 'app.prepareUpdate', operationId: randomUUID(), targetVersion: '0.7.0', destination: path.join(temp, 'prepared-exit') });
  assert.equal(finalPreparation.status, 'prepared');
  await verifyBackup(finalPreparation.backup.directory);
  await stop(); assertPreserved(); assert(fs.readFileSync(newFile).equals(newBytes));
  assert.deepEqual(new ScheduleStore(config.scheduleStatePath).load().tasks['old-task'], oldSchedule);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs).length, 4);
  assert.equal(modelCalls, 0, 'Upgrade, watcher reconciliation and local writes must not regenerate old Wikis');
  await verifyBackup(before);
  const afterPlan = await planConfiguredBackup(config);
  await createBackup(afterPlan.paths, path.join(temp, 'after'), configuredRuntimePaths(config), { plan: afterPlan });
  await verifyBackup(path.join(temp, 'after'));
  console.log('Writable upgrade: v1 queue recovery, watcher reuse, new local data, restart idempotency, held update backup/resume/shutdown, old asset bytes and zero model calls passed.');
} finally {
  if (child?.exitCode === null && child?.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
  for (const item of pending.values()) item.reject(new Error('Rehearsal stopped')); pending.clear();
  trap.closeAllConnections(); await new Promise(resolve => trap.close(resolve));
  fs.rmSync(temp, { recursive: true, force: true });
}
