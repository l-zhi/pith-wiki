import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewConfigFile, type Config } from '../src/config.js';
import { createBackup, planConfiguredBackup, verifyBackup, restoreBackupCopy, recoveryCopyReport, readRecoverySource, inspectBackup, openRecoveryCopy } from '../src/maintenance/backup.js';

let dir: string, home: string, wiki: string, external: string, config: Config;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-backup-references-')));
  home = path.join(dir, 'home'); wiki = path.join(home, 'wiki'); external = path.join(dir, 'cache');
  fs.mkdirSync(path.join(wiki, 'work'), { recursive: true }); fs.mkdirSync(external);
  vi.stubEnv('PITH_WIKI_HOME', home); vi.stubEnv('PITH_WIKI_CONFIG_PATH', path.join(home, 'config.json'));
  config = previewConfigFile({ skillDirs: [], securityRulesFiles: [], additionalReadPaths: [external] }, { workspaceRoot: home, wikiRoot: wiki });
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });
function note(name: string, cachePath: string, id = 'duplicate'): string {
  const file = path.join(wiki, 'work', name);
  fs.writeFileSync(file, `---\nid: ${id}\ntitle: Old Wiki\nsource:\n  type: file\n  value: /unavailable/original.pdf\n  cachePath: ${JSON.stringify(cachePath)}\ncustom: {preserve: true}\n---\nUser edited body.\n`);
  return file;
}
it('preserves the queue and parsed text of a source without any Wiki in an isolated backup', async () => {
  const { QueueStore } = await import('../src/wiki/queue/store.js');
  const cachePath = path.join(wiki, 'work/.cache/failed.md'); fs.mkdirSync(path.dirname(cachePath), { recursive: true }); fs.writeFileSync(cachePath, '唯一保留的解析原文');
  const queue = new QueueStore(config.queueStatePath);
  queue.mutate(state => { state.jobs.failed = { id: 'failed', collection: 'work', file: path.join(home, 'missing.pdf'), status: 'dead', force: false, attempts: 1,
    enqueuedAt: '2026-11-11T00:00:00Z', parsedSource: { cachePath, convertedBy: 'pdf', sourceHash: 'a'.repeat(64), parsedAt: '2026-11-11T01:00:00Z' } }; });
  const raw = fs.readFileSync(config.queueStatePath);
  const plan = await planConfiguredBackup(config); const destination = path.join(dir, 'failed-source-backup');
  const manifest = await createBackup(plan.paths, destination, [], { plan });
  for (const [file, bytes] of [[cachePath, fs.readFileSync(cachePath)], [config.queueStatePath, raw]] as const) {
    const index = manifest.roots.findIndex(root => file === root.source || file.startsWith(root.source + path.sep));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(fs.readFileSync(path.join(destination, 'data', `root-${index}`, path.relative(manifest.roots[index].source, file)))).toEqual(bytes);
  }
  await expect(verifyBackup(destination)).resolves.toEqual(manifest);
  expect(fs.readFileSync(config.queueStatePath)).toEqual(raw);
});
it('backs up each physical Wiki reference and authorized external sidecar without rewriting or indexing', async () => {
  const first = path.join(external, 'one.md'); const second = path.join(external, 'two.md');
  fs.writeFileSync(first, 'The only readable original'); fs.writeFileSync(second, Buffer.from([0, 255, 1]));
  const a = note('one.md', first); const b = note('two.md', second);
  const original = fs.readFileSync(a);
  const plan = await planConfiguredBackup(config);
  expect(plan.cacheReferences).toEqual([
    { wikiPath: a, cachePath: first, resolvedPath: first },
    { wikiPath: b, cachePath: second, resolvedPath: second },
  ]);
  expect(plan.warnings).toEqual([]);
  expect(plan.paths).not.toContain('/unavailable/original.pdf');
  const backup = path.join(dir, 'backup');
  const manifest = await createBackup(plan.paths, backup, [], { plan });
  expect(manifest.version).toBe(3);
  expect(manifest.roots.some(root => root.source === first && root.entries[0]?.kind === 'file')).toBe(true);
  const restored = path.join(dir, 'restored'); await restoreBackupCopy(backup, restored);
  expect(await verifyBackup(restored)).toEqual(manifest);
  const index = manifest.roots.findIndex(root => root.source === first);
  expect(fs.readFileSync(path.join(restored, 'data', `root-${index}`), 'utf8')).toBe('The only readable original');
  expect(fs.readFileSync(a)).toEqual(original);
  expect(fs.existsSync(path.join(wiki, 'index.json'))).toBe(false);
});
it('resolves relative cache references from the same workspace base as the reader and deduplicates copies', async () => {
  fs.mkdirSync(path.join(home, 'cache')); const file = path.join(home, 'cache', 'text.md'); fs.writeFileSync(file, 'text');
  note('one.md', 'cache/text.md'); note('two.md', file);
  const plan = await planConfiguredBackup(config);
  expect(plan.cacheReferences.map(ref => ref.resolvedPath)).toEqual([file, file]);
  expect(plan.requiredFiles).toEqual([file]);
  expect(plan.paths.filter(item => item === file)).toHaveLength(1);
});
it('records missing caches and preserves Wiki bytes, without silently regenerating them', async () => {
  const missing = path.join(external, 'missing.md'); const file = note('one.md', missing);
  const original = fs.readFileSync(file);
  const plan = await planConfiguredBackup(config);
  expect(plan.warnings).toEqual([expect.objectContaining({ message: expect.stringContaining('missing') })]);
  const manifest = await createBackup(plan.paths, path.join(dir, 'backup'), [], { plan });
  expect(manifest.roots.find(root => root.source === missing)?.entries).toEqual([]);
  expect(manifest).toMatchObject({ version: 3, warnings: plan.warnings });
  expect(fs.existsSync(missing)).toBe(false);
  expect(fs.readFileSync(file)).toEqual(original);
});
it('does not follow unapproved cache paths, URLs, or directories into extra data', async () => {
  const outside = path.join(dir, 'private'); fs.mkdirSync(outside); const secret = path.join(outside, 'secret'); fs.writeFileSync(secret, 'private');
  note('outside.md', secret); note('directory.md', external); note('url.md', 'https://example.test/cache.md');
  const plan = await planConfiguredBackup(config);
  expect(plan.warnings).toHaveLength(3);
  expect(plan.paths).not.toContain(secret);
  expect(plan.paths).not.toContain(external);
  const manifest = await createBackup(plan.paths, path.join(dir, 'backup'), [], { plan });
  expect(manifest.roots.some(root => root.source === outside || root.source.startsWith(outside + path.sep))).toBe(false);
  expect(manifest).toMatchObject({ warnings: expect.any(Array) });
});
it('does not accept an authorized path whose symlink target escapes the read boundary', async () => {
  const outside = path.join(dir, 'secret'); fs.writeFileSync(outside, 'private');
  const alias = path.join(external, 'alias.md'); fs.symlinkSync(outside, alias); note('one.md', alias);
  const plan = await planConfiguredBackup(config);
  expect(plan.warnings).toHaveLength(1);
  expect(plan.paths).not.toContain(outside);
  expect(plan.requiredFiles).toEqual([]);
});
it('keeps malformed, executable and oversized metadata as bytes and reports incomplete reference coverage', async () => {
  const broken = path.join(wiki, 'work', 'broken.md'); fs.writeFileSync(broken, '---\ninvalid: [\n---\nkeep');
  fs.writeFileSync(path.join(wiki, 'work', 'executable.md'), '---js\nthrow new Error("must not run")\n---\nkeep');
  fs.writeFileSync(path.join(wiki, 'work', 'huge.md'), `---\nlong: ${'a'.repeat(150 * 1024)}\n---\nkeep`);
  const before = fs.readFileSync(broken);
  const plan = await planConfiguredBackup(config);
  expect(plan.warnings).toHaveLength(3);
  const backup = path.join(dir, 'backup'); await createBackup(plan.paths, backup, [], { plan });
  expect(fs.readFileSync(broken)).toEqual(before);
  expect(await verifyBackup(backup)).toMatchObject({ version: 3, warnings: plan.warnings });
});
it('binds discovered references to the exact Wiki bytes and rejects stale planning before copying', async () => {
  const original = path.join(external, 'one.md'); fs.writeFileSync(original, 'first'); note('one.md', original);
  const plan = await planConfiguredBackup(config);
  const other = path.join(external, 'other.md'); fs.writeFileSync(other, 'other'); note('one.md', other);
  const destination = path.join(dir, 'backup');
  await expect(createBackup(plan.paths, destination, [], { plan })).rejects.toThrow(/changed since planning/);
  expect(fs.existsSync(destination)).toBe(false);
});
it('does not silently turn a previously present cache into a missing successful copy', async () => {
  const file = path.join(external, 'one.md'); fs.writeFileSync(file, 'cache'); note('one.md', file);
  const plan = await planConfiguredBackup(config); fs.unlinkSync(file);
  const destination = path.join(dir, 'backup');
  await expect(createBackup(plan.paths, destination, [], { plan })).rejects.toThrow(/changed since planning/);
  expect(fs.existsSync(destination)).toBe(false);
});

it('discovers explicit cache references even in a root-level note or an invalid Entry schema', async () => {
  const cache = path.join(external, 'original.md'); fs.writeFileSync(cache, 'original');
  const file = path.join(wiki, 'legacy.md');
  fs.writeFileSync(file, `---json\n${JSON.stringify({ id: 'INVALID ID', tags: 42, source: { cachePath: cache }, unknown: 'keep' })}\n---\nlegacy body`);
  const plan = await planConfiguredBackup(config);
  expect(plan.requiredFiles).toEqual([cache]);
  expect(plan.cacheReferences).toEqual([{ wikiPath: file, cachePath: cache, resolvedPath: cache }]);
  expect(plan.warnings).toEqual([]);
});

it('rejects a newly added Wiki after planning so its cache cannot be omitted silently', async () => {
  const plan = await planConfiguredBackup(config);
  const cache = path.join(external, 'late.md'); fs.writeFileSync(cache, 'new original'); note('late.md', cache);
  const destination = path.join(dir, 'backup');
  await expect(createBackup(plan.paths, destination, [], { plan })).rejects.toThrow(/changed since planning/);
  expect(fs.existsSync(destination)).toBe(false);
});

it('maps relative and absolute cache references inside a restored copy after all original files are gone', async () => {
  const externalCache = path.join(external, '原文.md'); fs.writeFileSync(externalCache, '外部缓存正文');
  const localCache = path.join(home, '.cache', 'original.md'); fs.mkdirSync(path.dirname(localCache)); fs.writeFileSync(localCache, 'local text');
  const first = note('one.md', externalCache); const second = note('two.md', '.cache/original.md');
  const before = fs.readFileSync(first);
  const plan = await planConfiguredBackup(config);
  const backup = path.join(dir, 'backup'); const restored = path.join(dir, 'restored');
  await createBackup(plan.paths, backup, [], { plan });
  fs.rmSync(home, { recursive: true }); fs.rmSync(external, { recursive: true });
  const manifest = await restoreBackupCopy(backup, restored);
  const report = recoveryCopyReport(restored, manifest);
  expect(report.referenceCoverage).toBe('recorded');
  expect(report.cacheReferences).toHaveLength(2);
  const a = report.cacheReferences.find(ref => ref.wikiPath === first)!;
  const b = report.cacheReferences.find(ref => ref.wikiPath === second)!;
  expect([a.status, b.status]).toEqual(['available', 'available']);
  expect(a.wikiCopyPath).toContain(`${restored}/data/`);
  expect(fs.readFileSync(a.wikiCopyPath!)).toEqual(before);
  expect(fs.readFileSync(a.cacheCopyPath!, 'utf8')).toBe('外部缓存正文');
  expect(fs.readFileSync(b.cacheCopyPath!, 'utf8')).toBe('local text');
  const beforeRead = await inspectBackup([restored]);
  const firstRead = await readRecoverySource(restored, first);
  const secondRead = await readRecoverySource(restored, second);
  expect(firstRead.sourcePreview).toMatchObject({ available: true, text: '外部缓存正文', copyPath: a.cacheCopyPath });
  expect(secondRead.sourcePreview).toMatchObject({ available: true, text: 'local text', cachePath: '.cache/original.md' });
  expect(await inspectBackup([restored])).toEqual(beforeRead);
  expect(fs.existsSync(home)).toBe(false);
  expect(fs.existsSync(external)).toBe(false);
});

it('does not claim a cache is recoverable because it exists now or is only a directory in the copy', async () => {
  const missing = path.join(external, 'missing.md');
  const outside = path.join(dir, 'not-authorized.md'); fs.writeFileSync(outside, 'not allowed');
  const cacheDirectory = path.join(home, 'cache-dir'); fs.mkdirSync(cacheDirectory);
  note('missing.md', missing); note('outside.md', outside); note('directory.md', cacheDirectory);
  const plan = await planConfiguredBackup(config);
  const backup = path.join(dir, 'backup'); await createBackup(plan.paths, backup, [], { plan });
  fs.writeFileSync(missing, 'only exists after backup');
  const report = recoveryCopyReport(backup, await verifyBackup(backup));
  expect(report.cacheReferences.map(ref => ref.status).sort()).toEqual(['not-in-copy', 'not-in-copy', 'unresolved']);
  expect(report.cacheReferences.every(ref => ref.cacheCopyPath === undefined)).toBe(true);
  expect(report.roots.find(root => root.source === missing)).toMatchObject({ kind: 'missing', files: 0, copyPath: undefined });
  const result = await readRecoverySource(backup, path.join(wiki, 'work/missing.md'));
  expect(result.sourcePreview).toMatchObject({ available: false, text: '', reason: expect.stringContaining('未访问原位置') });
});

it('bounds recovered text on UTF-8 boundaries without rendering or rewriting raw markup', async () => {
  const cache = path.join(external, 'large.md'), text = '<script>leave as text</script>\n' + '汉'.repeat(200000);
  fs.writeFileSync(cache, text); const file = note('one.md', cache);
  const plan = await planConfiguredBackup(config), backup = path.join(dir, 'backup');
  await createBackup(plan.paths, backup, [], { plan });
  const { sourcePreview } = await readRecoverySource(backup, file);
  expect(sourcePreview).toMatchObject({ available: true, truncated: true, bytesRead: 256 * 1024 });
  expect(text.startsWith(sourcePreview.text)).toBe(true);
  expect(sourcePreview.text).not.toContain('\uFFFD');
  expect(Buffer.byteLength(sourcePreview.text)).toBeLessThanOrEqual(256 * 1024);
  await expect(verifyBackup(backup)).resolves.toBeDefined();
});

it('rejects damaged copies, ambiguous or altered references, and old manifests without guessing paths', async () => {
  const cache = path.join(external, 'one.md'); fs.writeFileSync(cache, 'saved source');
  const file = note('one.md', cache), plan = await planConfiguredBackup(config), backup = path.join(dir, 'backup');
  await createBackup(plan.paths, backup, [], { plan });
  const manifestPath = path.join(backup, 'manifest.json'), original = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(original.toString('utf8'));
  await expect(readRecoverySource(backup, path.join(home, 'config.json'))).rejects.toThrow(/唯一对应/);
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, cacheReferences: [...manifest.cacheReferences, ...manifest.cacheReferences] }));
  await expect(readRecoverySource(backup, file)).rejects.toThrow(/唯一对应/);
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, cacheReferences: [{ ...manifest.cacheReferences[0], cachePath: 'different.md' }] }));
  await expect(readRecoverySource(backup, file)).rejects.toThrow(/不一致/);
  const { warnings: _warnings, cacheReferences: _refs, layout: _layout, ...v1 } = manifest;
  fs.writeFileSync(manifestPath, JSON.stringify({ ...v1, version: 1 }));
  await expect(readRecoverySource(backup, file)).rejects.toThrow(/没有记录/);
  fs.writeFileSync(manifestPath, original);
  const report = recoveryCopyReport(backup, await verifyBackup(backup));
  fs.writeFileSync(report.cacheReferences[0].cacheCopyPath!, 'changed cache');
  await expect(readRecoverySource(backup, file)).rejects.toThrow(/verification failed/);
  expect(fs.readFileSync(cache, 'utf8')).toBe('saved source');
});

it('refuses changed cache bytes between verification and the actual preview read', async () => {
  const cache = path.join(external, 'one.md'); fs.writeFileSync(cache, 'before');
  const file = note('one.md', cache), plan = await planConfiguredBackup(config), backup = path.join(dir, 'backup');
  await createBackup(plan.paths, backup, [], { plan });
  const copy = recoveryCopyReport(backup, await verifyBackup(backup)).cacheReferences[0].cacheCopyPath!;
  const open = fs.promises.open.bind(fs.promises); let reads = 0;
  const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
    if (args[0] === copy && ++reads === 2) fs.writeFileSync(copy, 'after!');
    return open(...args);
  });
  try { await expect(readRecoverySource(backup, file)).rejects.toThrow(/副本内容已变化/); }
  finally { spy.mockRestore(); }
  expect(reads).toBe(2);
  expect(fs.readFileSync(cache, 'utf8')).toBe('before');
});

it('does not return a recovered preview after cancellation or follow a replaced cache symlink', async () => {
  const cache = path.join(external, 'one.md'); fs.writeFileSync(cache, 'saved source');
  const file = note('one.md', cache), plan = await planConfiguredBackup(config), backup = path.join(dir, 'backup');
  await createBackup(plan.paths, backup, [], { plan });
  const before = await inspectBackup([backup]), abort = new AbortController();
  await expect(readRecoverySource(backup, file, { signal: abort.signal, onPhase: phase => {
    if (phase === 'verifying') abort.abort();
  } })).rejects.toMatchObject({ name: 'AbortError' });
  expect(await inspectBackup([backup])).toEqual(before);
  const copy = recoveryCopyReport(backup, await verifyBackup(backup)).cacheReferences[0].cacheCopyPath!;
  fs.unlinkSync(copy); fs.symlinkSync(cache, copy);
  await expect(readRecoverySource(backup, file)).rejects.toThrow(/Symbolic|unsupported/);
  expect(fs.readFileSync(cache, 'utf8')).toBe('saved source');
});

it.skipIf(process.platform === 'win32')('rejects a cache replaced by a FIFO after verification without waiting for a writer', async () => {
  const cache = path.join(external, 'one.md'); fs.writeFileSync(cache, 'before');
  const file = note('one.md', cache), plan = await planConfiguredBackup(config), backup = path.join(dir, 'backup');
  await createBackup(plan.paths, backup, [], { plan });
  const copy = recoveryCopyReport(backup, await verifyBackup(backup)).cacheReferences[0].cacheCopyPath!;
  const open = fs.promises.open.bind(fs.promises); let reads = 0;
  const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
    if (args[0] === copy && ++reads === 2) { fs.unlinkSync(copy); execFileSync('mkfifo', [copy]); }
    return open(...args);
  });
  try { await expect(readRecoverySource(backup, file)).rejects.toThrow(/Not a regular file/); }
  finally { spy.mockRestore(); }
  expect(reads).toBe(2);
  const manifest = path.join(backup, 'manifest.json'); fs.unlinkSync(manifest); execFileSync('mkfifo', [manifest]);
  await expect(verifyBackup(backup)).rejects.toThrow(/Invalid backup manifest/);
});

it('records effective paths separately from unchanged configuration bytes and survives missing originals', async () => {
  const configPath = path.join(dir, 'external-config.json');
  const bytes = JSON.stringify({ wikiRoot: '/obsolete/wiki', apiKey: 'fixture-private-credential', unknown: { keep: true } });
  fs.writeFileSync(configPath, bytes);
  vi.stubEnv('PITH_WIKI_CONFIG_PATH', configPath);
  vi.stubEnv('PITH_WIKI_ROOT', wiki);
  config = previewConfigFile(JSON.parse(bytes), { workspaceRoot: home });
  const plan = await planConfiguredBackup(config), backup = path.join(dir, 'layout-backup');
  const manifest = await createBackup(plan.paths, backup, [], { plan });
  expect(manifest.version).toBe(3);
  if (manifest.version !== 3) throw new Error('Expected path-aware backup');
  expect(manifest.layout).toMatchObject({ configFile: configPath, wikiRoot: wiki, workspaceRoot: home });
  expect(JSON.stringify(manifest)).not.toContain('fixture-private-credential');
  const before = recoveryCopyReport(backup, manifest).configuration;
  const copiedConfig = before.bindings.find(binding => binding.field === 'configFile')!;
  expect(fs.readFileSync(copiedConfig.copyPath!, 'utf8')).toBe(bytes);
  fs.rmSync(home, { recursive: true }); fs.unlinkSync(configPath);
  vi.stubEnv('PITH_WIKI_HOME', path.join(dir, 'different-home'));
  vi.stubEnv('PITH_WIKI_ROOT', path.join(dir, 'different-wiki'));
  vi.stubEnv('PITH_WIKI_CONFIG_PATH', path.join(dir, 'different-config'));
  expect(recoveryCopyReport(backup, await verifyBackup(backup)).configuration).toEqual(before);
  const restored = path.join(dir, 'layout-restored');
  await restoreBackupCopy(backup, restored);
  const after = recoveryCopyReport(restored, await verifyBackup(restored)).configuration;
  expect(after.bindings.find(binding => binding.field === 'wikiRoot')).toMatchObject({ source: wiki, status: 'copied' });
  expect(after.bindings.every(binding => !binding.copyPath || binding.copyPath.startsWith(restored + path.sep))).toBe(true);
});

it.each(['modified', 'appeared', 'retargeted'] as const)('rejects a %s configuration after planning without creating a destination', async change => {
  const configPath = path.join(home, 'config.json'), aliasTarget = path.join(home, 'config-target');
  if (change === 'modified') fs.writeFileSync(configPath, '{}');
  if (change === 'retargeted') { fs.writeFileSync(aliasTarget, '{}'); fs.symlinkSync(aliasTarget, configPath); }
  const plan = await planConfiguredBackup(config), destination = path.join(dir, 'stale-config');
  if (change === 'retargeted') {
    fs.unlinkSync(configPath); const target = path.join(home, 'new-target'); fs.writeFileSync(target, '{}'); fs.symlinkSync(target, configPath);
  } else fs.writeFileSync(configPath, '{"changed":true}');
  await expect(createBackup(plan.paths, destination, [], { plan })).rejects.toThrow();
  expect(fs.existsSync(destination)).toBe(false);
});

it('keeps file read grants, missing locations and wrong-kind paths distinct without copying unrelated originals', async () => {
  const file = path.join(home, 'readable.md'), missing = path.join(external, 'not-saved');
  fs.writeFileSync(file, 'original'); fs.writeFileSync(path.join(external, 'unrelated.md'), 'outside');
  config.additionalReadPaths = [file, external, missing];
  config.skillDirs = [file]; // Preserve and flag a misconfigured path rather than silently repairing it.
  const plan = await planConfiguredBackup(config), backup = path.join(dir, 'path-kinds');
  const manifest = await createBackup(plan.paths, backup, [], { plan });
  const report = recoveryCopyReport(backup, manifest).configuration;
  expect(report.bindings).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: 'additionalReadPaths[0]', expectedKind: 'either', source: file, status: 'copied' }),
    expect.objectContaining({ field: 'additionalReadPaths[1]', source: external, status: 'not-in-copy' }),
    expect.objectContaining({ field: 'additionalReadPaths[2]', source: missing, status: 'not-in-copy' }),
    expect.objectContaining({ field: 'skillDirs[0]', source: file, status: 'wrong-type', copyPath: undefined }),
  ]));
  expect(manifest.roots.some(root => root.source === external)).toBe(false);
});

it('freezes planned metadata before asynchronous copying begins', async () => {
  const plan = await planConfiguredBackup(config), expected = structuredClone(plan.layout);
  const manifest = await createBackup(plan.paths, path.join(dir, 'immutable-plan'), [], { plan, onPhase: phase => {
    if (phase === 'copying') { plan.layout.wikiRoot = external; plan.warnings.push({ path: external, message: 'late mutation' }); }
  } });
  expect(manifest).toMatchObject({ version: 3, layout: expected, warnings: [] });
});

it('supports v1/v2 copies without inferring their configuration and rejects malformed v3 layout metadata', async () => {
  const cache = path.join(external, 'old.md'); fs.writeFileSync(cache, 'old source');
  const file = note('old.md', cache), plan = await planConfiguredBackup(config), backup = path.join(dir, 'versions');
  const manifest = await createBackup(plan.paths, backup, [], { plan });
  if (manifest.version !== 3) throw new Error('Expected v3');
  const manifestPath = path.join(backup, 'manifest.json');
  for (const layout of [{ ...manifest.layout, wikiRoot: 'relative/path' }, { ...manifest.layout, secrets: { key: 'must-not-be-here' } }]) {
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, layout }));
    await expect(verifyBackup(backup)).rejects.toThrow();
  }
  const { layout: _layout, ...v2 } = manifest;
  fs.writeFileSync(manifestPath, JSON.stringify({ ...v2, version: 2 }));
  expect(recoveryCopyReport(backup, await verifyBackup(backup)).configuration).toEqual({ coverage: 'unknown', bindings: [] });
  expect((await readRecoverySource(backup, file)).sourcePreview.text).toBe('old source');
  const { warnings: _warnings, cacheReferences: _refs, ...v1 } = v2;
  fs.writeFileSync(manifestPath, JSON.stringify({ ...v1, version: 1 }));
  const restored = path.join(dir, 'v1-restored'); await restoreBackupCopy(backup, restored);
  expect(recoveryCopyReport(restored, await verifyBackup(restored)).configuration).toEqual({ coverage: 'unknown', bindings: [] });
});


it('opens a verified offline configuration and maps retained references without loading ambient credentials', async () => {
  const cache = path.join(external, 'unique.md'); fs.writeFileSync(cache, 'retained source text');
  note('one.md', cache);
  fs.mkdirSync(path.join(home, 'cache')); fs.writeFileSync(path.join(home, 'cache/relative.md'), 'relative source');
  note('relative.md', 'cache/relative.md');
  const plan = await planConfiguredBackup(config), backup = path.join(dir, 'offline-copy');
  await createBackup(plan.paths, backup, [], { plan });
  const { readEntrySource } = await import('../src/wiki/sourceRead.js');
  const before = await inspectBackup([backup]);
  fs.rmSync(home, { recursive: true }); fs.rmSync(external, { recursive: true });
  vi.stubEnv('PITH_WIKI_HOME', path.join(dir, 'not-the-copy'));
  vi.stubEnv('PITH_WIKI_ROOT', path.join(dir, 'not-the-wiki'));
  vi.stubEnv('DEEPSEEK_API_KEY', 'must-not-load');
  const recovery = await openRecoveryCopy(backup);
  expect(recovery.config).toMatchObject({ readOnly: true, queueAutoStart: false, watchAutoStart: false,
    apiKey: '', providers: {}, secrets: {}, telemetry: { enabled: false }, skillDirs: [] });
  expect(recovery.home.startsWith(backup + path.sep)).toBe(true);
  const safety = { ...recovery.config, maxPayloadBytes: 4096, mapReadPath: recovery.mapReadPath };
  for (const [value, text] of [[cache, 'retained source text'], ['cache/relative.md', 'relative source']]) {
    expect(readEntrySource({ source: { type: 'file', value: '/absent-original', cachePath: value } }, safety)).toMatchObject({ available: true, text });
  }
  const unrelated = path.join(dir, 'unrelated.md'); fs.writeFileSync(unrelated, 'live text');
  expect(() => recovery.mapReadPath(unrelated)).toThrow();
  expect(readEntrySource({ source: { type: 'file', value: unrelated } }, safety).available).toBe(false);
  expect(await inspectBackup([backup])).toEqual(before);
  expect(process.env.DEEPSEEK_API_KEY).toBe('must-not-load');
});

it('refuses recovery startup without recorded layout or with corrupt files and rejects symlink replacement after verification', async () => {
  const cache = path.join(external, 'one.md'); fs.writeFileSync(cache, 'source'); note('one.md', cache);
  const plan = await planConfiguredBackup(config), backup = path.join(dir, 'blocked-copy');
  const manifest = await createBackup(plan.paths, backup, [], { plan });
  if (manifest.version !== 3) throw new Error('Expected v3');
  const recovery = await openRecoveryCopy(backup), copiedCache = recovery.mapReadPath(cache);
  fs.unlinkSync(copiedCache); fs.symlinkSync(cache, copiedCache);
  expect(() => recovery.mapReadPath(cache)).toThrow(/路径已变化/);
  await expect(openRecoveryCopy(backup)).rejects.toThrow();
  fs.unlinkSync(copiedCache); fs.writeFileSync(copiedCache, 'source');
  const { layout: _layout, ...v2 } = manifest;
  fs.writeFileSync(path.join(backup, 'manifest.json'), JSON.stringify({ ...v2, version: 2 }));
  await expect(openRecoveryCopy(backup)).rejects.toThrow(/未记录/);
});

it('records configured root aliases so copied passthrough sources work after the alias disappears', async () => {
  const alias = path.join(dir, 'home-alias'); fs.symlinkSync(home, alias);
  const source = path.join(home, 'raw.txt'); fs.writeFileSync(source, 'passthrough text');
  config.workspaceRoot = alias;
  const plan = await planConfiguredBackup(config), backup = path.join(dir, 'alias-copy');
  await createBackup(plan.paths, backup, [], { plan });
  fs.unlinkSync(alias); fs.rmSync(home, { recursive: true });
  const recovery = await openRecoveryCopy(backup);
  const { readEntrySource } = await import('../src/wiki/sourceRead.js');
  expect(recovery.identity(path.join(alias, 'raw.txt'))).toBe(source);
  expect(readEntrySource({ source: { type: 'file', value: path.join(alias, 'raw.txt') } },
    { ...recovery.config, maxPayloadBytes: 4096, mapReadPath: recovery.mapReadPath }))
    .toMatchObject({ available: true, text: 'passthrough text' });
});
