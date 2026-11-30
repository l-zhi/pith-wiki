import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const safePath = file => typeof file === 'string' && !path.isAbsolute(file)
  && !file.split(/[\\/]/).some(part => part === '..' || !part);

/** Frozen cases reference existing synthetic fixtures and independent assertions. */
export function validateCatalog(catalog, read = file => fs.readFileSync(path.join(root, file))) {
  if (catalog.version !== 2 || catalog.id !== 'desktop-v1-contracts'
    || !Array.isArray(catalog.cases) || catalog.cases.length !== 80)
    throw new Error('Expected the versioned 80-case desktop contract catalog');
  const counts = { retrieval: 25, tools: 20, compatibility: 15, parsing: 10, recovery: 10 };
  const ids = new Set(), selectors = new Set();
  for (const item of catalog.cases) {
    if (!Object.hasOwn(counts, item.category) || !safePath(item.file)
      || !/^(tests|desktop\/tests)\/.+\.test\.tsx?$/.test(item.file)
      || typeof item.id !== 'string' || !item.id || ids.has(item.id)
      || typeof item.test !== 'string' || !item.test || typeof item.expected !== 'string' || !item.expected)
      throw new Error('Invalid or duplicate contract case');
    const selector = `${item.file}\0${item.test}`;
    if (selectors.has(selector)) throw new Error('Duplicate contract selector');
    ids.add(item.id); selectors.add(selector); counts[item.category]--;
    if (!Object.hasOwn(catalog.oracleFiles ?? {}, item.file)) throw new Error('Missing oracle fingerprint');
  }
  if (Object.values(counts).some(count => count !== 0)) throw new Error('Contract category counts changed');
  if (catalog.budget?.timeoutMs !== 180000 || catalog.budget?.remoteModelCalls !== 0)
    throw new Error('Contract budget changed');
  for (const [file, expected] of Object.entries(catalog.oracleFiles ?? {})) {
    if (!safePath(file) || !/^(tests|desktop\/tests)\//.test(file) || !/^[a-f0-9]{64}$/.test(expected)
      || sha(read(file)) !== expected)
      throw new Error(`Frozen oracle changed: ${file}. Review expectations and version the catalog explicitly.`);
  }
}

export function summarize(catalog, vitest, repositoryRoot = root) {
  const actual = new Map();
  for (const suite of vitest.testResults ?? []) {
    const file = path.relative(repositoryRoot, suite.name).split(path.sep).join('/');
    for (const result of suite.assertionResults ?? []) {
      const key = `${file}\0${result.fullName}`;
      actual.set(key, [...(actual.get(key) ?? []), result]);
    }
  }
  const cases = catalog.cases.map(item => {
    const matches = actual.get(`${item.file}\0${item.test}`) ?? [];
    const result = matches[0];
    const status = matches.length === 0 ? 'missing' : matches.length !== 1 ? 'ambiguous' : result.status;
    return { id: item.id, category: item.category, expected: item.expected, status,
      durationMs: matches.length === 1 && Number.isFinite(result.duration) ? result.duration : null };
  });
  const passed = cases.filter(item => item.status === 'passed').length;
  return { status: vitest.success === true && passed === cases.length ? 'passed' : 'failed',
    passed, total: cases.length, cases,
    realModelEvaluation: { status: 'not_run', reason: 'Synthetic contract tests do not measure model quality, token usage or provider cost.',
      model: null, tokenUsage: null, cost: null },
  };
}

/** Include dirty/untracked implementation bytes; a Git commit alone is insufficient. */
export function codeFingerprint() {
  const files = [];
  const walk = directory => {
    for (const item of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const file = `${directory}/${item.name}`;
      if (item.isDirectory()) walk(file);
      else if (item.isFile() && /\.(ts|tsx|js|jsx|mjs|json|swift|css)$/.test(item.name)) files.push(file);
    }
  };
  for (const directory of ['src', 'desktop/src', 'tests', 'desktop/tests', 'scripts']) walk(directory);
  files.push('package.json', 'package-lock.json', 'desktop/package.json', 'desktop/package-lock.json', 'vitest.config.ts');
  return sha(files.sort().map(file => `${file}\0${sha(fs.readFileSync(path.join(root, file)))}`).join('\n'));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--output') throw new Error('Usage: npm run eval:contracts -- --output /absolute/path/report.json');
  const output = path.resolve(args[1]);
  // Each run produces a separate artifact; do not silently replace a baseline.
  if (fs.existsSync(output)) throw new Error('Report already exists; choose a new output path');
  const raw = fs.readFileSync(path.join(root, 'evals/contracts-v2.json'));
  const catalog = JSON.parse(raw);
  validateCatalog(catalog);
  const codeHash = codeFingerprint();
  const startedAt = new Date().toISOString();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-contract-eval-'));
  let timedOut = false;
  try {
    const reportPath = path.join(temp, 'vitest.json');
    const profile = path.join(temp, 'profile'); fs.mkdirSync(profile);
    const regex = '^(?:' + catalog.cases.map(item => item.test.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$';
    const env = { PATH: process.env.PATH ?? '', HOME: profile, TMPDIR: temp, NODE_ENV: 'test',
      PITH_WIKI_HOME: profile, PITH_WIKI_CONFIG_PATH: path.join(profile, 'config.json'),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
    const child = spawn(process.execPath, [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run',
      ...new Set(catalog.cases.map(item => item.file)), '--testNamePattern', regex,
      '--reporter=json', '--outputFile', reportPath], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    // Keep bounded diagnostics; fixture output never goes into the committed report.
    let diagnostics = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-8192); });
    const stop = signal => {
      try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal); } catch { /* Already exited. */ }
    };
    let hardStop;
    let interrupted = false;
    const terminate = () => { stop('SIGTERM'); hardStop ??= setTimeout(() => stop('SIGKILL'), 1500); };
    const interrupt = () => { interrupted = true; terminate(); };
    process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
    const timer = setTimeout(() => { timedOut = true; terminate(); }, catalog.budget.timeoutMs);
    let exitCode;
    try { exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }); }
    finally {
      if (timedOut || interrupted) stop('SIGKILL');
      clearTimeout(timer); clearTimeout(hardStop);
      process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    }
    let vitest = {};
    try { vitest = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch { /* Missing report is a failure, never a pass. */ }
    const report = summarize(catalog, vitest);
    const codeUnchanged = codeFingerprint() === codeHash;
    if (exitCode !== 0 || timedOut || interrupted || !codeUnchanged) report.status = 'failed';
    Object.assign(report, { dataset: catalog.id, datasetVersion: catalog.version, datasetSha256: sha(raw),
      startedAt, finishedAt: new Date().toISOString(), codeSha256: codeHash, codeUnchanged,
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
      environment: { node: process.version, platform: process.platform, arch: process.arch, release: os.release() },
      budget: catalog.budget, timedOut, interrupted, exitCode });
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`${report.status}: ${report.passed}/${report.total} fixed contracts; real model evaluation not run. Report: ${output}`);
    if (report.status !== 'passed') { console.error(diagnostics); process.exitCode = 1; }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
