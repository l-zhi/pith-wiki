import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
// Launch the actual packaged application with synthetic data, never the user's profile.
// Main-process inspection is used only to isolate app paths and hide the test window.
assert.equal(process.platform, 'darwin', 'Packaged launch rehearsal currently targets macOS');
const { build } = JSON.parse(fs.readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
const bundleName = `${build.productName}.app`;
const appBundle = process.argv[2];
assert(
  appBundle && path.isAbsolute(appBundle) && path.basename(appBundle) === bundleName,
  `Pass the absolute path to ${bundleName}`,
);
const executableMetadata = spawnSync('/usr/libexec/PlistBuddy', [
  '-c', 'Print :CFBundleExecutable', path.join(appBundle, 'Contents/Info.plist'),
], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 });
assert.equal(executableMetadata.status, 0, 'Cannot read packaged executable metadata');
const executable = executableMetadata.stdout.trim();
assert(executable && executable !== '.' && executable !== '..' && !/[\\/\u0000-\u001f\u007f]/.test(executable),
  'Invalid CFBundleExecutable in packaged app');
const binary = path.join(appBundle, 'Contents/MacOS', executable);
assert(fs.statSync(binary).isFile());
let modelRequests = 0;
const modelTrap = createServer((_request, response) => {
  modelRequests++;
  response.writeHead(503);
  response.end('Unexpected model request');
});
modelTrap.listen(0, '127.0.0.1');
await once(modelTrap, 'listening');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-packaged-check-')));
const profile = path.join(dir, 'profile');
const userData = path.join(dir, 'app-data');
fs.mkdirSync(path.join(profile, 'wiki/work'), { recursive: true });
fs.mkdirSync(userData);
fs.mkdirSync(path.join(dir, 'home'));
const wikiFile = path.join(profile, 'wiki/work/legacy.md');
const wiki =
  '---\r\nid: legacy\r\ntitle: Packaged legacy note\r\ncustom: keep\r\n---\r\nPackaged source remains unchanged.\r\n';
fs.writeFileSync(wikiFile, wiki);
const configFile = path.join(profile, 'config.json');
const config = JSON.stringify({
  workspaceRoot: profile,
  wikiRoot: path.join(profile, 'wiki'),
  apiKey: '',
  baseURL: `http://127.0.0.1:${modelTrap.address().port}/v1`,
  providers: {},
  skillDirs: [],
  securityRulesFiles: [],
  readOnly: true,
  watchAutoStart: false,
  queueAutoStart: false,
});
fs.writeFileSync(configFile, config);
let log = '',
  main,
  renderer,
  child,
  duplicate,
  stage = 'launch';
const sockets = [];
const bounded = async (promise, ms, label) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`Timeout: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
const isolatedEnv = {
  PATH: process.env.PATH,
  HOME: path.join(dir, 'home'),
  TMPDIR: os.tmpdir(),
  PITH_WIKI_HOME: profile,
  PITH_WIKI_CONFIG_PATH: configFile,
};
const report = {};
const waitFor = async (read, label, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (v) return v;
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw Error(`Exited: ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error(`Timeout: ${label}`);
};
async function connect(url) {
  const ws = new WebSocket(url);
  await once(ws, 'open');
  sockets.push(ws);
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const p = pending.get(m.id);
      if (p) {
        pending.delete(m.id);
        clearTimeout(p.timer);
        m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result);
      }
    } else events.push(m);
  });
  return {
    events,
    call: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const n = ++id;
        const timer = setTimeout(() => {
          pending.delete(n);
          reject(Error(`CDP timeout: ${method}`));
        }, 15000);
        pending.set(n, { resolve, reject, timer });
        ws.send(JSON.stringify({ id: n, method, params }));
      }),
  };
}
try {
  child = spawn(
    binary,
    ['--inspect-brk=0', '--remote-debugging-port=0', `--user-data-dir=${userData}`, '--lang=en-US'],
    {
      env: isolatedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stderr.on('data', (b) => (log += b));
  child.stdout.on('data', (b) => (log += b));
  const mainUrl = await waitFor(
    () => /Debugger listening on (ws:\/\/[^\s]+)/.exec(log)?.[1],
    'main debugger',
  );
  main = await connect(mainUrl);
  await main.call('Debugger.enable');
  await main.call('Runtime.runIfWaitingForDebugger');
  const paused = await waitFor(
    () => main.events.find((e) => e.method === 'Debugger.paused'),
    'main entry pause',
  );
  stage = 'isolate';
  const expression = `(()=>{const e=process.getBuiltinModule('module').createRequire(process.execPath)('electron');e.app.setPath('userData',${JSON.stringify(userData)});e.app.setPath('sessionData',${JSON.stringify(userData)});e.app.on('browser-window-created',(_event,w)=>w.hide());globalThis.__packageProbeElectron=e;return {packaged:e.app.isPackaged,userData:e.app.getPath('userData'),appPath:e.app.getAppPath()}})()`;
  const isolated = await main.call('Debugger.evaluateOnCallFrame', {
    callFrameId: paused.params.callFrames[0].callFrameId,
    expression,
    returnByValue: true,
  });
  if (isolated.exceptionDetails) throw Error('isolation evaluation failed');
  assert.equal(isolated.result.value.packaged, true);
  assert.equal(isolated.result.value.userData, userData);
  assert(isolated.result.value.appPath.endsWith('app.asar'));
  await main.call('Debugger.resume');
  stage = 'renderer';
  const browserUrl = await waitFor(
    () => /DevTools listening on (ws:\/\/[^\s]+)/.exec(log)?.[1],
    'renderer debugger',
  );
  const port = new URL(browserUrl).port;
  const targets = await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await r.json();
      return list.find((x) => x.type === 'page' && x.url.startsWith('file:'));
    } catch {
      return false;
    }
  }, 'production page');
  renderer = await connect(targets.webSocketDebuggerUrl);
  const js = async (expression) => {
    const r = await renderer.call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw Error('renderer expression failed');
    return r.result.value;
  };
  await waitFor(() => js("!!document.querySelector('#onboarding-title')"), 'onboarding');
  await renderer.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await renderer.call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await waitFor(
    () => js("document.querySelector('.sidebar-settings')?.textContent.includes('Local library')"),
    'local state',
  );
  await js(
    "Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent.startsWith('work')).click()",
  );
  await waitFor(() => js("!!document.querySelector('.lb-item:not(.lb-folder)')"), 'collection');
  await js("document.querySelector('.lb-item:not(.lb-folder)').click()");
  await waitFor(
    () =>
      js(
        "document.querySelector('.ar-body')?.textContent.includes('Packaged source remains unchanged.')",
      ),
    'reader',
  );
  assert.equal(
    await js(
      "typeof window.pith.post==='function' && typeof require==='undefined' && typeof process==='undefined'",
    ),
    true,
  );
  const update = await js("window.pith.updateAction('status')");
  assert.equal(update.phase, 'unsupported');
  assert.equal(update.unavailableReason, 'unsigned_build');
  report.updateStatus = update.phase;
  report.updateUnavailable = update.unavailableReason;
  stage = 'single instance';
  const beforeDuplicate = await main.call('Runtime.evaluate', {
    expression:
      "(()=>{globalThis.__secondInstanceCount=0;__packageProbeElectron.app.on('second-instance',()=>{globalThis.__secondInstanceCount++;for(const w of __packageProbeElectron.BrowserWindow.getAllWindows())w.hide()});return {pid:__packageProbeElectron.app.getAppMetrics().find(x=>x.name==='pith-engine').pid,windows:__packageProbeElectron.BrowserWindow.getAllWindows().length}})()",
    returnByValue: true,
  });
  let duplicateLog = '';
  duplicate = spawn(binary, ['--inspect-brk=0', `--user-data-dir=${userData}`, '--lang=en-US'], {
    env: isolatedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const duplicateClosed = once(duplicate, 'exit');
  duplicate.stderr.on('data', (b) => {
    duplicateLog += b;
    log += b;
  });
  duplicate.stdout.on('data', (b) => {
    duplicateLog += b;
    log += b;
  });
  const duplicateUrl = await waitFor(
    () => /Debugger listening on (ws:\/\/[^\s]+)/.exec(duplicateLog)?.[1],
    'second main debugger',
  );
  const duplicateMain = await connect(duplicateUrl);
  await duplicateMain.call('Debugger.enable');
  await duplicateMain.call('Runtime.runIfWaitingForDebugger');
  const duplicatePaused = await waitFor(
    () => duplicateMain.events.find((e) => e.method === 'Debugger.paused'),
    'second entry pause',
  );
  const duplicateIsolated = await duplicateMain.call('Debugger.evaluateOnCallFrame', {
    callFrameId: duplicatePaused.params.callFrames[0].callFrameId,
    expression,
    returnByValue: true,
  });
  assert.equal(duplicateIsolated.result?.value?.userData, userData);
  assert.equal(duplicateIsolated.result?.value?.packaged, true);
  await duplicateMain.call('Debugger.resume');
  // Detach so the debugger does not keep the rejected second host alive.
  sockets.at(-1).close();
  const [duplicateCode, duplicateSignal] = await bounded(
    duplicateClosed,
    10000,
    'second host exit',
  );
  assert.equal(duplicateCode, 0);
  assert.equal(duplicateSignal, null);
  await waitFor(async () => {
    const r = await main.call('Runtime.evaluate', {
      expression: '__secondInstanceCount',
      returnByValue: true,
    });
    return r.result.value === 1;
  }, 'existing host received second launch');
  const afterDuplicate = await main.call('Runtime.evaluate', {
    expression:
      "({pid:__packageProbeElectron.app.getAppMetrics().find(x=>x.name==='pith-engine').pid,windows:__packageProbeElectron.BrowserWindow.getAllWindows().length})",
    returnByValue: true,
  });
  assert.deepEqual(afterDuplicate.result.value, beforeDuplicate.result.value);
  assert.equal(
    await js(
      "document.querySelector('.ar-body')?.textContent.includes('Packaged source remains unchanged.')",
    ),
    true,
  );
  report.singleInstance = true;
  stage = 'shutdown';
  const state = await main.call('Runtime.evaluate', {
    expression:
      "({packaged:__packageProbeElectron.app.isPackaged,engines:__packageProbeElectron.app.getAppMetrics().filter(x=>x.name==='pith-engine').length,resources:process.resourcesPath})",
    returnByValue: true,
  });
  assert.equal(state.result.value.engines, 1);
  assert.equal(fs.realpathSync(state.result.value.resources), fs.realpathSync(path.join(appBundle, 'Contents/Resources')));
  const closed = once(child, 'exit');
  await main
    .call('Runtime.evaluate', { expression: '__packageProbeElectron.app.quit()' })
    .catch(() => {});
  for (const s of sockets) s.close();
  await bounded(closed, 10000, 'clean quit');
  assert.equal(child.exitCode, 0);
  assert.equal(fs.readFileSync(wikiFile, 'utf8'), wiki);
  assert.equal(fs.readFileSync(configFile, 'utf8'), config);
  assert(!fs.existsSync(`${profile}.desktop-host.write-lock`));
  assert(!fs.existsSync(`${profile}.desktop-host.write-lock.candidates`));
  assert.equal(modelRequests, 0);
  Object.assign(report, {
    passed: true,
    packaged: true,
    asar: true,
    engineCount: 1,
    reader: true,
    preloadIsolation: true,
    oldWikiUnchanged: true,
    configUnchanged: true,
    modelRequests,
    cleanExit: true,
  });
} catch (error) {
  Object.assign(report, { passed: false, stage, error: error.message });
  console.error(log);
  process.exitCode = 1;
} finally {
  for (const s of sockets) s.close();
  let stopped = true;
  for (const proc of [duplicate, child]) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) continue;
    const closed = once(proc, 'exit');
    proc.kill('SIGTERM');
    try {
      await bounded(closed, 3000, 'terminate test host');
    } catch {
      proc.kill('SIGKILL');
      try {
        await bounded(closed, 3000, 'kill test host');
      } catch {
        stopped = false;
      }
    }
  }
  if (stopped) fs.rmSync(dir, { recursive: true, force: true });
  else console.error('Test host did not stop; preserved isolated files at', dir);
  modelTrap.closeAllConnections();
  modelTrap.close();
  console.log(JSON.stringify(report));
}
