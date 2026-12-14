import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { QueueStore } from '../dist/src/wiki/queue/store.js';
import { ScheduleStore } from '../dist/src/schedule/store.js';
import { ScheduleService } from '../dist/src/schedule/service.js';
import { previewConfigFile } from '../dist/src/config.js';
import { createBackup, planConfiguredBackup, inspectBackup, restoreBackupCopy, verifyBackup } from '../dist/src/maintenance/backup.js';

// Synthetic data only. Never inherit configuration paths, provider keys or skill grants.
const root = fileURLToPath(new URL('../', import.meta.url));
const visualAt = process.argv.indexOf('--visual-output');
const visualOutput = visualAt < 0 ? undefined : process.argv[visualAt + 1];
if (visualAt >= 0) {
  assert(visualOutput && path.isAbsolute(visualOutput), '--visual-output requires a new absolute output directory');
  assert(process.argv.includes('--desktop') && !process.argv.some(arg => arg.startsWith('--write-')), 'Visual review uses the read-only desktop fixture');
  fs.mkdirSync(visualOutput);
}
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-recovery-smoke-')));
const home = path.join(temp, 'original'), wiki = path.join(home, 'wiki');
process.env = { PATH: process.env.PATH ?? '', HOME: os.homedir(), TMPDIR: os.tmpdir(),
  PITH_WIKI_HOME: home, PITH_WIKI_CONFIG_PATH: path.join(home, 'config.json') };
let child;
let modelTrap;
const pending = new Map(); let sequence = 0;
function send(req) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${req.kind}`)); }, 15000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.send({ t: 'req', id, req });
  });
}
async function read(req) { const response = await send(req); assert.equal(response.ok, true, response.error); return response.data; }
try {
  for (const folder of ['wiki/work', 'wiki/output', 'sessions']) fs.mkdirSync(path.join(home, folder), { recursive: true });
  const cache = path.join(home, 'original-text.md'); fs.writeFileSync(cache, 'retained-source-token');
  const raw = `---\r\nid: legacy\r\ntitle: Legacy note\r\nsummary: saved\r\ntags: []\r\nlinks: []\r\nupdated: 2026-01-01T00:00:00Z\r\nsource:\r\n  type: file\r\n  value: /unavailable/original.pdf\r\n  cachePath: ${JSON.stringify(cache)}\r\nunknown: keep\r\n---\r\nOriginal Wiki body.\r\n`;
  fs.writeFileSync(path.join(wiki, 'work/legacy.md'), raw);
  fs.writeFileSync(path.join(wiki, 'output/Report With Spaces.md'), '# Original output\r\n');
  fs.writeFileSync(path.join(home, 'sessions/old.jsonl'), [
    { v: 1, type: 'meta', id: 'old', title: 'Old conversation', model: 'old-model', createdAt: '2026-01-01' },
    { type: 'msg', m: { role: 'user', content: 'Old question' } },
    { type: 'msg', m: { role: 'assistant', content: 'Legacy answer without a recorded model.' } },
    { type: 'msg', m: { role: 'assistant', content: 'Answer from the first archived API.',
      runtime: { kind: 'api', id: 'a'.repeat(64), provider: 'Archived service A', model: 'archived-model-alpha' } } },
    { type: 'msg', m: { role: 'assistant', content: 'Answer from the second archived API.',
      runtime: { kind: 'api', id: 'b'.repeat(64), provider: 'Archived service B', model: 'archived-model-beta-' + 'long-model-name-'.repeat(12) } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const configFile = { workspaceRoot: home, wikiRoot: wiki, skillDirs: [], securityRulesFiles: [],
    queueAutoStart: true, watchAutoStart: true, apiKey: 'synthetic-unused-secret', telemetry: { enabled: true, endpoint: 'http://127.0.0.1:1' } };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(configFile));
  const config = previewConfigFile(configFile);
  const queuedFile = path.join(home, 'queued.txt'); fs.writeFileSync(queuedFile, 'Pending source');
  new QueueStore(config.queueStatePath).mutate(state => { state.jobs.pending = {
    id: 'pending', file: queuedFile, collection: 'work', status: 'pending', attempts: 0, force: true, enqueuedAt: '2020-01-01T00:00:00Z',
  }; });
  new ScheduleService(new ScheduleStore(config.scheduleStatePath)).create({
    id: 'overdue', input: 'Must not run during recovery', schedule: { kind: 'once', at: '2020-01-01T00:00:00Z' }, catchUp: true,
  }, new Date('2019-01-01T00:00:00Z'));
  const plan = await planConfiguredBackup(config), backup = path.join(temp, 'backup'), copy = path.join(temp, 'copy');
  await createBackup(plan.paths, backup, [], { plan }); await restoreBackupCopy(backup, copy);
  const beforeCopy = await inspectBackup([copy]), beforeOriginal = await inspectBackup([home]);
  const offline = path.join(temp, 'offline-original'); fs.renameSync(home, offline);
  if (process.argv.includes('--electron') || process.argv.includes('--desktop')) {
    const desktop = process.argv.includes('--desktop');
    const writeSchedules = desktop && process.argv.includes('--write-schedules');
    const writeTasks = desktop && process.argv.includes('--write-tasks');
    const writeWiki = desktop && process.argv.includes('--write-wiki');
    const writeConnections = desktop && process.argv.includes('--write-connections');
    const writeSessions = desktop && process.argv.includes('--write-sessions');
    const writeSettings = desktop && process.argv.includes('--write-settings');
    assert([writeSchedules, writeTasks, writeWiki, writeConnections, writeSettings, writeSessions].filter(Boolean).length <= 1, 'Choose one writable rehearsal');
    const requireDesktop = createRequire(path.join(root, 'desktop/package.json'));
    const { build } = requireDesktop('esbuild');
    const activeHome = path.join(temp, 'active');
    const larkFixture = path.join(temp, 'lark-cli-fixture');
    if (writeConnections) {
      fs.mkdirSync(larkFixture);
      fs.writeFileSync(path.join(larkFixture, 'lark-cli'), `#!${process.execPath}\nimport(${JSON.stringify(path.join(root, 'tests/fixtures/lark-cli.mjs'))});\n`, { mode: 0o700 });
      fs.writeFileSync(path.join(larkFixture, 'configured'), 'yes');
      fs.writeFileSync(path.join(larkFixture, 'authorized'), 'yes');
    }
    let modelRequests = 0;
    if (desktop) {
      modelTrap = createServer((_req, res) => { modelRequests++; res.writeHead(503); res.end('Unexpected model call'); });
      modelTrap.listen(0, '127.0.0.1'); await once(modelTrap, 'listening');
      fs.mkdirSync(path.join(activeHome, 'wiki/work'), { recursive: true });
      fs.mkdirSync(path.join(temp, 'isolated-home'), { recursive: true });
      const mainWiki = raw.replace('id: legacy', 'id: main').replace('Legacy note', 'Main library').replace('Original Wiki body.', 'Main-only body.')
        .replace('/unavailable/original.pdf', path.join(activeHome, 'sources/Projects/original.pdf'));
      const visualArticle = mainWiki.replace('Main library', 'Main library · 项目资料整理与验收记录：保留原文、引用和历史内容')
        .replace('tags: []', 'tags: [工作, 知识整理, 长标签展示与阅读检查]') +
        '\n## 核心要点\n\n已有 Wiki 保留原样，原文变化只提示。可以继续阅读、搜索与引用，用户主动操作时另生成版本。\n\n' +
        '| 项目 | 验收条件 | 结果 |\n| --- | --- | --- |\n| 旧资料 | 原文与正文保持完整 | 已核对 |\n| 文件目录 | 文件夹与文件同时展示 | 已核对 |\n\n' +
        '```text\n' + 'long-source-path/'.repeat(16) + '\n```\n\n' +
        '[查看保留的来源链接](https://example.invalid/reference)\n';
      fs.writeFileSync(path.join(activeHome, 'wiki/work/main.md'), visualOutput ? visualArticle : mainWiki);
      fs.writeFileSync(path.join(activeHome, 'wiki/work/direct.md'), mainWiki.replace('id: main', 'id: direct').replace('Main library', 'Direct source')
        .replace('Projects/original.pdf', 'direct.pdf').replace('Main-only body.', 'Direct file body.'));
      // Schedule rehearsal also runs the shared search/graph checks before saving.
      if (!(writeTasks || writeWiki)) {
        const graphFolder = path.join(activeHome, 'wiki/graph-samples'); fs.mkdirSync(graphFolder);
        for (let i = 0; i < 53; i++) {
          const id = `graph-${String(i).padStart(2, '0')}`;
          const links = visualOutput ? [`graph-${String((i + 1) % 53).padStart(2, '0')}`] : [];
          fs.writeFileSync(path.join(graphFolder, `${id}.md`), `---\nid: ${id}\ntitle: Graph sample ${i}\ntags: []\nlinks: ${JSON.stringify(links)}\nupdated: 2026-01-01\n---\nGraph sample body.\n`);
        }
        for (const name of ['first', 'second']) fs.writeFileSync(path.join(graphFolder, `z-${name}.md`),
          `---\nid: duplicate\ntitle: Duplicate ${name}\ntags: []\nlinks: []\nupdated: 2026-01-01\n---\nDistinct ${name} graph document.\n`);
      }
      fs.mkdirSync(path.join(activeHome, 'wiki/output'));
      fs.copyFileSync(path.join(root, 'desktop/resources/icon.png'), path.join(activeHome, 'wiki/output/chart.png'));
      fs.writeFileSync(path.join(activeHome, 'wiki/output/broken.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]));
      fs.writeFileSync(path.join(activeHome, 'wiki/output/page.html'), '<script>window.__outputExecuted=true</script><p>Saved output content</p>');
      const pdfFixture = path.join(temp, 'pdf-fixture.mjs');
      await build({ entryPoints: [path.join(root, 'tests/fixtures/pdf.ts')], outfile: pdfFixture, bundle: true, platform: 'node', format: 'esm' });
      const { textPdf } = await import(pathToFileURL(pdfFixture).href);
      fs.writeFileSync(path.join(activeHome, 'wiki/output/report.pdf'), textPdf(['Original first page', '', 'Original third page']));
      fs.writeFileSync(path.join(activeHome, 'wiki/output/large.bin'), Buffer.alloc(9 * 1024 * 1024 + 17, 0xab));
      fs.writeFileSync(path.join(activeHome, 'wiki/output/broken.pdf'), '%PDF-1.7\nbroken');
      const customSkill = path.join(activeHome, 'skills/local-review'); fs.mkdirSync(customSkill, { recursive: true });
      fs.writeFileSync(path.join(customSkill, 'SKILL.md'), '---\nname: local-review\ndescription: Review the local notes\nhttp_allow:\n  - host: example.invalid\n    auth_env: PITH_FIXTURE_SKILL_KEY\n---\nUse only explicitly selected notes.\n');
      fs.writeFileSync(path.join(activeHome, 'config.json'), JSON.stringify({ workspaceRoot: activeHome,
        wikiRoot: path.join(activeHome, 'wiki'), skillDirs: [path.join(activeHome, 'skills')], securityRulesFiles: [], readOnly: !(writeSchedules || writeTasks || writeWiki),
        queueAutoStart: writeTasks, watchAutoStart: false, watchDirs: [{ path: path.join(activeHome, 'sources'), collection: 'work', enabled: false }], apiKey: '', providers: {},
        baseURL: `http://127.0.0.1:${modelTrap.address().port}/v1` }));
      new QueueStore(path.join(activeHome, 'queue/state.json')).mutate(state => {
        for (const [index, status] of ['pending', 'running', 'dead', 'needs_attention', 'completed', 'cancelled', 'paused', 'running'].entries()) {
          const id = index === 7 ? 'approval' : status;
          state.jobs[id] = { id, file: path.join(activeHome, 'sources/Projects/original.pdf'),
            sourceTitle: index === 0 ? `Long task ${'完整任务名称'.repeat(30)}` : `Task ${id}`,
            collection: index < 4 ? 'work' : 'reference', status, approvalPending: index === 7,
            force: false, attempts: index, attemptCount: index + 1, enqueuedAt: '2026-01-01',
            stage: `Step ${id}`, ...(status === 'dead' ? { lastError: 'Readable failure detail' } : {}),
          };
        }
      });
      const schedules = new ScheduleStore(path.join(activeHome, 'schedule/state.json'));
      new ScheduleService(schedules).create({ id: 'calendar-test', title: 'Calendar task', input: 'Preserve this task input',
        enabled: false, schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC', timeZoneMode: 'iana' } });
      schedules.mutate(state => { state.tasks['calendar-test'].runs.push({ runId: 'old-failure', sessionId: '',
        firedAt: new Date().toISOString(), status: 'failed', error: 'Retained run failure' }); });
      new ScheduleService(schedules).create({ id: 'frequent', title: 'Frequent task', input: 'Never execute in read-only preview',
        enabled: !writeTasks,
        schedule: { kind: 'cron', expr: '* * * * *', tz: 'UTC', timeZoneMode: 'iana' } }, new Date('2020-01-01T00:00:00Z'));
      if (writeTasks) new QueueStore(path.join(activeHome, 'queue/state.json')).mutate(state => {
        state.jobs = {};
        for (const [id, status] of [['pause', 'pending'], ['cancel', 'pending'], ['retry', 'dead'], ['done', 'completed']]) {
          state.jobs[id] = { id, status, sourceTitle: `Control ${id}`, file: path.join(activeHome, 'sources/Projects/original.pdf'),
            collection: 'work', force: true, attempts: 2, attemptCount: 3, enqueuedAt: '2026-01-01',
            ...(status === 'pending' ? { nextEarliestRunAt: '2099-01-01T00:00:00Z' } : {}),
            ...(status === 'completed' ? { finalEntryId: 'main', finalWikiPath: 'work/main.md', unknown: 'keep-original' } : {}),
          };
        }
        for (const id of ['recovered', 'uncertain']) {
          state.jobs[id] = { id, status: 'running', sourceTitle: `Control ${id}`,
            file: path.join(activeHome, id === 'recovered' ? 'sources/Projects/original.pdf' : 'sources/missing-original.txt'),
            collection: 'work', force: true, attempts: 2, attemptCount: 3, startedAt: '2026-01-02', enqueuedAt: '2026-01-01',
            lastError: `Retained ${id} error`, unknownReceipt: { preserved: true },
          };
        }
      });
    }
    if (writeSettings || writeSessions) {
      fs.mkdirSync(path.join(activeHome, 'sessions'), { recursive: true });
      fs.copyFileSync(path.join(offline, 'sessions/old.jsonl'), path.join(activeHome, 'sessions/old.jsonl'));
      if (writeSessions) fs.writeFileSync(path.join(activeHome, 'sessions/other.jsonl'), fs.readFileSync(path.join(offline, 'sessions/old.jsonl'), 'utf8').replaceAll('old', 'other').replaceAll('Old', 'Other'));
    }
    const beforeActive = desktop ? await inspectBackup([activeHome]) : undefined;
    const beforeConfig = writeConnections || writeSettings ? fs.readFileSync(path.join(activeHome, 'config.json')) : undefined;
    let savedConnections;
    const oldSchedules = writeSchedules ? new ScheduleStore(path.join(activeHome, 'schedule/state.json')).load().tasks : undefined;
    const oldCompleted = writeTasks ? new QueueStore(path.join(activeHome, 'queue/state.json')).load().jobs.done : undefined;
    const oldTaskSchedule = writeTasks ? new ScheduleStore(path.join(activeHome, 'schedule/state.json')).load() : undefined;
    const taskStartedAt = Date.now();
    const harness = path.join(temp, 'native.mjs');
    await build({ entryPoints: [path.join(root, `desktop/scripts/${desktop ? 'desktop' : 'recovery'}-native.ts`)], outfile: harness,
      bundle: true, platform: 'node', format: 'esm', external: ['electron'] });
    for (const phase of writeSchedules ? ['--write-schedules', '--verify-schedules'] : writeTasks ? ['--write-tasks', '--verify-tasks'] : writeWiki ? ['--write-wiki', '--verify-wiki'] : writeConnections ? ['--write-connections', '--verify-connections'] : writeSettings ? ['--write-settings', '--verify-settings'] : writeSessions ? ['--write-sessions', '--verify-sessions'] : ['']) {
    child = spawn(requireDesktop('electron'), [harness, copy, root, temp, '--node-executable', process.execPath, ...(phase ? [phase] : []), ...(visualOutput ? ['--visual-output', visualOutput] : [])], {
      cwd: root, env: { ...process.env, HOME: path.join(temp, 'isolated-home'), SHELL: '/bin/sh',
        ...(writeConnections ? { PATH: larkFixture, SHELL: path.join(larkFixture, 'no-login-shell'),
          PITH_LARK_FIXTURE: 'auth', PITH_LARK_STATE_DIR: larkFixture } : {}),
        ...(desktop ? { PITH_WIKI_HOME: activeHome, PITH_WIKI_CONFIG_PATH: path.join(activeHome, 'config.json') } : {}) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let nativeLog = '';
    child.stdout.on('data', data => { nativeLog += data; });
    child.stderr.on('data', data => { nativeLog += data; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    try {
      const [code] = await once(child, 'exit');
      assert.equal(code, 0, nativeLog);
      assert(nativeLog.includes(desktop ? 'Native desktop:' : 'Native recovery:'), nativeLog);
      console.log(nativeLog.trim());
      if (beforeActive) {
        const after = await inspectBackup([activeHome]);
        if (writeSessions) {
          assert.deepEqual(after.issues, []);
          for (const entry of beforeActive.roots[0].entries.filter(item => item.kind === 'file' && !['sessions/old.jsonl', 'sessions/other.jsonl'].includes(item.path)))
            assert.deepEqual(after.roots[0].entries.find(item => item.path === entry.path), entry, `Unrelated file changed during session actions: ${entry.path}`);
          const beforePaths = new Set(beforeActive.roots[0].entries.map(item => item.path));
          const removed = beforeActive.roots[0].entries.find(item => item.path === 'sessions/other.jsonl');
          assert(removed?.sha256);
          const retainedPath = `sessions/history/other/${removed.sha256}.jsonl`;
          const retainedPaths = new Set(['sessions/history', 'sessions/history/other', retainedPath]);
          assert(after.roots[0].entries.every(entry => beforePaths.has(entry.path) || retainedPaths.has(entry.path)),
            'Session removal adds only the exact retained history, no other files');
          const retained = after.roots[0].entries.find(item => item.path === retainedPath);
          assert.equal(retained?.sha256, removed.sha256); assert.equal(retained?.bytes, removed.bytes);
          assert(fs.readFileSync(path.join(activeHome, retainedPath)).equals(Buffer.from(
            fs.readFileSync(path.join(offline, 'sessions/old.jsonl'), 'utf8').replaceAll('old', 'other').replaceAll('Old', 'Other'))));
          const original = fs.readFileSync(path.join(offline, 'sessions/old.jsonl'), 'utf8').split('\n');
          const updated = fs.readFileSync(path.join(activeHome, 'sessions/old.jsonl'), 'utf8').split('\n');
          const { title: _title, ...oldMeta } = JSON.parse(original[0]);
          const { title, ...newMeta } = JSON.parse(updated[0]);
          assert.deepEqual(newMeta, oldMeta);
          assert.equal(title, ('Revised session ' + '长标题'.repeat(30)).slice(0, 64));
          assert.deepEqual(updated.slice(1), original.slice(1));
          assert(!fs.existsSync(path.join(activeHome, 'sessions/other.jsonl')));
          if (phase === '--write-sessions') savedConnections = after;
          else assert.deepEqual(after, savedConnections, 'Reading renamed history after restart makes no writes');
        } else if (writeConnections || writeSettings) {
          assert.deepEqual(after.issues, []);
          for (const entry of beforeActive.roots[0].entries.filter(item => item.kind === 'file' && item.path !== 'config.json'))
            assert.deepEqual(after.roots[0].entries.find(item => item.path === entry.path), entry, `Existing file changed during MCP setup: ${entry.path}`);
          const oldPaths = new Set(beforeActive.roots[0].entries.map(item => item.path));
          for (const entry of after.roots[0].entries.filter(item => item.kind === 'file' && !oldPaths.has(item.path))) {
            assert(/^config\.json\.history\/[a-f0-9]{64}\.json$/.test(entry.path), `Unexpected MCP setup file: ${entry.path}`);
            const raw = fs.readFileSync(path.join(activeHome, entry.path));
            assert.equal(path.basename(entry.path, '.json'), createHash('sha256').update(raw).digest('hex'));
          }
          const hash = createHash('sha256').update(beforeConfig).digest('hex');
          assert(fs.readFileSync(path.join(activeHome, 'config.json.history', hash + '.json')).equals(beforeConfig), 'First save preserves the original config bytes');
          if (writeSettings) {
            const { providers, activeProvider, hydrationProvider, additionalReadPaths, ...retained } = JSON.parse(fs.readFileSync(path.join(activeHome, 'config.json'), 'utf8'));
            const { providers: _oldProviders, ...original } = JSON.parse(beforeConfig);
            assert.deepEqual(retained, { ...original, configVersion: 1, wikiMcpEnabled: false, notifications: { enabled: false, sound: false }, watchDirs: original.watchDirs.map(w => ({
              ...w, collectionFromSubdir: false, initialScan: false, recursive: true, processing: 'wiki', subdirAlias: {}, ignore: [],
            })) });
            assert.deepEqual(additionalReadPaths, [path.join(activeHome, 'sources')]);
            assert.equal(activeProvider, 'native-b'); assert.equal(hydrationProvider, 'native-a');
            assert.deepEqual(Object.keys(providers), ['native-a', 'native-b']);
            for (const name of Object.keys(providers)) assert.deepEqual(providers[name], { kind: 'openai', baseURL: original.baseURL, model: name + '-model', apiKey: 'fixture-' + name + '-key' });
          } else {
            const { mcpConnections, secrets, ...retained } = JSON.parse(fs.readFileSync(path.join(activeHome, 'config.json'), 'utf8'));
            assert.deepEqual(retained, { ...JSON.parse(beforeConfig), configVersion: 1 });
            assert.equal(mcpConnections.length, 1); assert.equal(mcpConnections[0].name, 'Native OAuth');
            assert.equal(mcpConnections[0].enabled, true); assert.equal(mcpConnections[0].tools.length, 1);
            assert.equal(Object.keys(secrets).length, 1);
            assert(Object.keys(secrets)[0].endsWith('_OAUTH'));
          }
          if (phase === '--write-connections' || phase === '--write-settings') savedConnections = after;
          else assert.deepEqual(after, savedConnections, 'Restart and configuration inspection make no further writes');
        } else if (writeTasks) {
          assert.deepEqual(after.issues, []);
          for (const entry of beforeActive.roots[0].entries.filter(item => item.kind === 'file' && !['queue/state.json', 'schedule/state.json'].includes(item.path)))
            assert.deepEqual(after.roots[0].entries.find(item => item.path === entry.path), entry, `Existing file changed: ${entry.path}`);
          // The real scheduler records its tick even when every rule is disabled.
          // Permit that one clock field; rules, history and other fields are unchanged.
          const { lastTickAt, ...schedule } = new ScheduleStore(path.join(activeHome, 'schedule/state.json')).load();
          const { lastTickAt: _oldTick, ...oldSchedule } = oldTaskSchedule;
          assert.deepEqual(schedule, oldSchedule);
          assert(Date.parse(lastTickAt) >= taskStartedAt && Date.parse(lastTickAt) <= Date.now());
          const oldPaths = new Set(beforeActive.roots[0].entries.map(item => item.path));
          const allowed = new Set(['wiki/index.json', 'queue/logs/pause.log', 'queue/logs/retry.log']);
          for (const added of after.roots[0].entries.filter(item => item.kind === 'file' && !oldPaths.has(item.path)))
            assert(allowed.has(added.path), `Unexpected file: ${added.path}`);
          const jobs = new QueueStore(path.join(activeHome, 'queue/state.json')).load().jobs;
          assert.deepEqual(Object.keys(jobs).sort(), ['cancel', 'done', 'pause', 'recovered', 'retry', 'uncertain']);
          for (const id of ['recovered', 'uncertain']) {
            assert.equal(jobs[id].status, id === 'recovered' ? 'completed' : 'needs_attention');
            assert.equal(jobs[id].attempts, 2); assert.equal(jobs[id].attemptCount, 3);
            assert.equal(jobs[id].startedAt, '2026-01-02');
            assert(jobs[id].lastError.includes(`Retained ${id} error`));
            assert.deepEqual(jobs[id].unknownReceipt, { preserved: true });
          }
          assert.equal(jobs.recovered.finalWikiPath, 'work/main.md');
          assert.deepEqual(jobs.done, oldCompleted);
          assert.equal(jobs.cancel.status, 'cancelled');
          for (const id of ['pause', 'retry']) {
            assert.equal(jobs[id].status, 'completed'); assert.equal(jobs[id].finalWikiPath, 'work/main.md');
          }
        } else if (writeWiki) {
          assert.deepEqual(after.issues, []);
          for (const entry of beforeActive.roots[0].entries.filter(item => item.kind === 'file'))
            assert.deepEqual(after.roots[0].entries.find(item => item.path === entry.path), entry, `Old file changed during explicit new-document editing: ${entry.path}`);
          const receipt = JSON.parse(fs.readFileSync(path.join(temp, 'wiki-edit-receipt.json'), 'utf8'));
          const hash = value => createHash('sha256').update(value).digest('hex');
          const history = `wiki/.history/wiki/${hash(receipt.wikiPath)}`;
          const expected = [`wiki/${receipt.wikiPath}`, 'wiki/index.json'];
          for (const raw of [receipt.original, receipt.external]) {
            const relative = `${history}/${hash(raw)}.md`; expected.push(relative);
            assert.equal(fs.readFileSync(path.join(activeHome, relative), 'utf8'), raw, 'History retains full bytes');
          }
          assert.equal(fs.readFileSync(path.join(activeHome, 'wiki', receipt.wikiPath), 'utf8'), receipt.saved);
          const oldPaths = new Set(beforeActive.roots[0].entries.map(item => item.path));
          assert.deepEqual(after.roots[0].entries.filter(item => item.kind === 'file' && !oldPaths.has(item.path)).map(item => item.path).sort(), expected.sort());
        } else if (!writeSchedules) assert.deepEqual(after, beforeActive);
        else {
          assert.deepEqual(after.issues, []);
          for (const entry of beforeActive.roots[0].entries.filter(item => item.kind === 'file' && item.path !== 'schedule/state.json'))
            assert.deepEqual(after.roots[0].entries.find(item => item.path === entry.path), entry, `Existing file changed: ${entry.path}`);
          const oldPaths = new Set(beforeActive.roots[0].entries.map(item => item.path));
          assert.deepEqual(after.roots[0].entries.filter(item => item.kind === 'file' && !oldPaths.has(item.path)).map(item => item.path), ['wiki/index.json']);
          const saved = new ScheduleStore(path.join(activeHome, 'schedule/state.json')).load().tasks;
          assert.equal(Object.keys(saved).length, 3);
          for (const [id, task] of Object.entries(oldSchedules)) assert.deepEqual(saved[id], task, `Old rule changed: ${id}`);
          const added = Object.values(saved).find(task => task.title === 'Desktop edited task');
          assert(added && added.input === 'Edited preserved input' && !added.enabled && added.catchUp && !added.requireApproval);
        }
      }
      assert.equal(modelRequests, 0, 'Local browsing must not call a model');
    } finally { clearTimeout(timer); }
    }
  } else {
  const engine = pathToFileURL(path.join(root, 'desktop/out/main/engine.js')).href;
  const shim = `process.parentPort={on:(event,handler)=>process.on('message',data=>handler({data})),postMessage:message=>process.send(message)};
    process.on('disconnect',()=>process.exit());
    globalThis.fetch=()=>{throw new Error('Unexpected network request during recovery')};
    import(${JSON.stringify(engine)}).catch(error=>{console.error(error);process.exit(1)});`;
  child = spawn(process.execPath, ['-e', shim], { cwd: root,
    env: { ...process.env, PITH_WIKI_RECOVERY_COPY: copy, PITH_WIKI_ROOT: '/must-not-use-live-root' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let log = ''; child.stdout.on('data', data => { log += data; }); child.stderr.on('data', data => { log += data; });
  child.on('message', message => {
    if (message.t !== 'res') return;
    const item = pending.get(message.id); if (!item) return;
    pending.delete(message.id); item.resolve(message);
  });
  child.on('error', error => { for (const item of pending.values()) item.reject(error); pending.clear(); });
  child.on('exit', code => { for (const item of pending.values()) item.reject(new Error(`Engine exited ${code}: ${log.slice(-2000)}`)); pending.clear(); });
  const boot = await read({ kind: 'app.bootstrap' }); assert.equal(boot.recoveryCopy, copy); assert.equal(boot.needsOnboarding, false);
  const entry = await read({ kind: 'library.entry', id: 'legacy', collection: 'work', wikiPath: 'work/legacy.md' });
  assert.equal(entry.content.trim(), 'Original Wiki body.');
  const source = await read({ kind: 'library.source', id: 'legacy', collection: 'work', wikiPath: 'work/legacy.md' });
  assert.equal(source.text, 'retained-source-token');
  assert.equal((await read({ kind: 'library.search', query: 'retained-source-token' })).total, 1);
  assert.equal((await read({ kind: 'library.entry', id: '', collection: 'output', wikiPath: 'output/Report With Spaces.md' })).content, '# Original output\r\n');
  assert.equal((await read({ kind: 'session.resume', sessionId: 'old' })).meta.model, 'old-model');
  assert.equal((await read({ kind: 'queue.digest' })).counts.pending, 1);
  assert.equal((await read({ kind: 'schedule.list' }))[0].runCount, 0);
  for (const req of [{ kind: 'session.create' }, { kind: 'queue.retryDead' }, { kind: 'weread.status' }, { kind: 'settings.get' }])
    assert.equal((await send(req)).ok, false);
  await read({ kind: 'app.shutdown' });
  const exited = once(child, 'exit'); child.disconnect(); await exited;
  assert(!log.includes('Unexpected network request'));
  }
  await verifyBackup(copy);
  assert.deepEqual(await inspectBackup([copy]), beforeCopy);
  const afterOriginal = await inspectBackup([offline]);
  assert.deepEqual(afterOriginal.roots.map(item => item.entries), beforeOriginal.roots.map(item => item.entries));
  console.log('Recovery rehearsal passed; copy and original file inventories and bytes are unchanged.');
} finally {
  if (child?.exitCode === null && child?.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
  for (const name of ['mcp-helper.pid', 'mcp-parent.pid', 'mcp-setup.pid']) {
    const file = path.join(temp, name);
    if (fs.existsSync(file)) { try { process.kill(Number(fs.readFileSync(file, 'utf8')), 'SIGKILL'); } catch { /* Already reaped by normal shutdown. */ } }
  }
  for (const item of pending.values()) item.reject(new Error('Rehearsal stopped'));
  if (modelTrap) { modelTrap.closeAllConnections(); await new Promise(resolve => modelTrap.close(resolve)); }
  fs.rmSync(temp, { recursive: true, force: true });
}
