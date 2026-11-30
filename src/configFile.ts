/** Settings files with byte-preserving recovery; config.json adds schema-aware parsing. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { pithWikiHome } from './paths.js';

export function configFilePath(): string {
  return path.resolve(process.env.PITH_WIKI_CONFIG_PATH ?? path.join(pithWikiHome(), 'config.json'));
}

export interface SettingsFileSnapshot {
  path: string;
  raw: Buffer | null;
}

export interface ConfigSnapshot extends SettingsFileSnapshot {
  data: Record<string, unknown>;
}

// Opaque process-local token: settings never receive a hash usable to guess secrets.
const revisionKey = randomBytes(32);
export function configRevision(snapshot: SettingsFileSnapshot): string {
  return createHmac('sha256', revisionKey).update(snapshot.path).update('\0')
    .update(snapshot.raw === null ? 'missing' : 'present').update(snapshot.raw ?? Buffer.alloc(0)).digest('hex');
}

export function readConfigForUpdate(expectedRevision: string): ConfigSnapshot {
  const snapshot = readConfigSnapshot();
  if (!expectedRevision || configRevision(snapshot) !== expectedRevision) {
    throw new Error('配置已变化，请重新加载后再保存；当前修改尚未写入。');
  }
  return snapshot;
}

export function configRecoveryPath(snapshot: SettingsFileSnapshot): string | undefined {
  if (snapshot.raw === null) return undefined;
  const hash = createHash('sha256').update(snapshot.raw).digest('hex');
  return path.join(path.dirname(snapshot.path), `${path.basename(snapshot.path)}.history`, `${hash}${path.extname(snapshot.path) || '.bak'}`);
}

function readBytes(file: string): Buffer | null {
  try { return fs.readFileSync(file); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function checkConfigObject(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Config must be a JSON object; the original file has been preserved.');
  }
  const version = (value as Record<string, unknown>).configVersion;
  if (version !== undefined && version !== 1) {
    throw new Error('Unsupported config version; the original file has been preserved.');
  }
}

export function readSettingsSnapshot(file: string): SettingsFileSnapshot {
  // Canonicalize existing ancestors too, so creating a previously absent file does
  // not immediately invalidate its revision on macOS (/var -> /private/var).
  let ancestor = path.resolve(file);
  const tail: string[] = [];
  while (true) {
    try {
      const target = path.join(fs.realpathSync(ancestor), ...tail);
      return { path: target, raw: readBytes(target) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw err;
      tail.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

export function readConfigSnapshot(file = configFilePath()): ConfigSnapshot {
  const { path: target, raw } = readSettingsSnapshot(file);
  let data: unknown = {};
  if (raw !== null) {
    try { data = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error(`Failed to parse ${file}; the original file has been preserved.`); }
  }
  checkConfigObject(data);
  return { path: target, raw, data };
}

function assertCurrent(snapshot: SettingsFileSnapshot): void {
  const actual = readBytes(snapshot.path);
  if (actual === null ? snapshot.raw !== null : !snapshot.raw?.equals(actual)) {
    throw new Error('Config changed on disk; reload settings before saving.');
  }
}

function commit(snapshot: SettingsFileSnapshot, bytes: Buffer | null): void {
  assertCurrent(snapshot);
  if (bytes === null) {
    if (snapshot.raw !== null) fs.unlinkSync(snapshot.path);
    return;
  }
  fs.mkdirSync(path.dirname(snapshot.path), { recursive: true });
  const temp = `${snapshot.path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    assertCurrent(snapshot);
    if (snapshot.raw === null) fs.linkSync(temp, snapshot.path);
    else fs.renameSync(temp, snapshot.path);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
}

export function saveSettingsSnapshot(previous: SettingsFileSnapshot, raw: Buffer | null, options: { history?: boolean } = {}): SettingsFileSnapshot {
  assertCurrent(previous);
  if (previous.raw === null ? raw === null : raw !== null && previous.raw.equals(raw)) return previous;
  if (previous.raw !== null && options.history !== false) {
    const backup = configRecoveryPath(previous)!;
    const existing = readBytes(backup);
    if (existing !== null && !existing.equals(previous.raw)) throw new Error('Config recovery copy conflict.');
    if (existing === null) commit({ path: backup, raw: null }, previous.raw);
  }
  commit(previous, raw);
  return { path: previous.path, raw };
}

export function saveConfigSnapshot(previous: ConfigSnapshot, data: Record<string, unknown>): ConfigSnapshot {
  checkConfigObject(data);
  const next = { ...data, configVersion: 1 };
  const raw = Buffer.from(JSON.stringify(next, null, 2) + '\n');
  return { ...saveSettingsSnapshot(previous, raw), data: next };
}

/** Restore exact old bytes only if nobody has edited the rejected candidate. */
export function restoreConfigSnapshot(current: SettingsFileSnapshot, previous: SettingsFileSnapshot): void {
  if (current.path !== previous.path) throw new Error('Config recovery path mismatch.');
  commit(current, previous.raw);
}
