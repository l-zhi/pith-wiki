import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ScheduledOutputContextSchema, type ScheduledOutputContext } from '@core/schedule/output.js';
import type { SessionRuntime } from '../shared/protocol.js';
import type { SessionSourceAccess } from '@core/wiki/sourceAccess.js';
import { sessionSourceReferences, sessionWrittenFiles } from './sessionSourceAccess.js';
import { OutputWriteRecordSchema, outputWriteEvidence, type OutputWriteRecord } from './outputWriteRecords.js';

/** JSONL remains authoritative. Reads never repair files; mutations retain opaque
 * records and commit a complete file atomically, including a whole conversation turn. */
export interface StoredMeta {
  id: string;
  title: string;
  createdAt: string;
  model: string;
  provider?: string;
  reviewMode?: boolean;
  scheduledOutput?: ScheduledOutputContext;
  runtime?: SessionRuntime;
}
export interface StoredSession {
  meta: StoredMeta;
  messages: unknown[];
  outputWrites: OutputWriteRecord[];
  revision: string;
  warnings: string[];
  /** Invalid/unsupported headers are visible for inspection, never silently rewritten. */
  readOnly: boolean;
}
export interface SessionListItem extends StoredMeta {
  updatedAt: string;
  msgCount: number;
  warnings?: string[];
  readOnly?: boolean;
}
const FILE_RE = /^[A-Za-z0-9_-]+\.jsonl$/;
const hash = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export function sessionRuntime(value: unknown): SessionRuntime | undefined {
  return object(value) && value.kind === 'api' && typeof value.id === 'string' && /^[a-f0-9]{64}$/.test(value.id)
    && typeof value.provider === 'string' && typeof value.model === 'string'
    ? { kind: 'api', id: value.id, provider: value.provider, model: value.model } : undefined;
}

function parse(raw: Buffer, id: string): StoredSession {
  const lines = raw.toString('utf8').split('\n');
  const warnings: string[] = [];
  let header: Record<string, unknown> = {};
  try { const value: unknown = JSON.parse(lines[0].replace(/^\uFEFF/, '')); if (object(value)) header = value; } catch { /* report below */ }
  const valid = header.type === 'meta' && header.id === id && typeof header.title === 'string' &&
    typeof header.createdAt === 'string' && typeof header.model === 'string';
  const supported = header.v === undefined || header.v === 1;
  if (!valid) warnings.push('会话首行元数据损坏或编号与文件名不符；原文件已保留，仅供查看。');
  if (!supported) warnings.push(`暂不支持会话格式版本 ${String(header.v)}；原文件已保留，仅供查看。`);
  const messages: unknown[] = [];
  const outputWrites: OutputWriteRecord[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    let record: unknown;
    try { record = JSON.parse(lines[i]); }
    catch { warnings.push(`第 ${i + 1} 行无法解析，原始字节已保留。`); continue; }
    if (object(record) && record.type === 'msg' && Object.hasOwn(record, 'm')) {
      messages.push(record.m);
      if (!object(record.m) || !['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(String(record.m.role))) {
        warnings.push(`第 ${i + 1} 行消息格式暂不支持显示，原始记录已保留。`);
      }
    }
    else if (object(record) && record.type === 'output_write') {
      const output = OutputWriteRecordSchema.safeParse(record);
      if (output.success) outputWrites.push(output.data);
      else warnings.push(`第 ${i + 1} 行输出记录无法核验，原始字节已保留。`);
    } else warnings.push(`第 ${i + 1} 行为未知记录，原始字节已保留。`);
  }
  return {
    meta: {
      id, title: typeof header.title === 'string' ? header.title : id,
      createdAt: typeof header.createdAt === 'string' ? header.createdAt : '',
      model: typeof header.model === 'string' ? header.model : 'unknown',
      ...(typeof header.provider === 'string' ? { provider: header.provider } : {}),
      ...(header.reviewMode === true ? { reviewMode: true } : {}),
      ...(sessionRuntime(header.runtime) ? { runtime: sessionRuntime(header.runtime) } : {}),
      ...(ScheduledOutputContextSchema.safeParse(header.scheduledOutput).success
        ? { scheduledOutput: ScheduledOutputContextSchema.parse(header.scheduledOutput) } : {}),
    },
    messages, outputWrites, revision: hash(raw), warnings, readOnly: !valid || !supported,
  };
}
function encodeMessages(messages: unknown[]): Buffer {
  return Buffer.from(messages.map(m => {
    if (m === undefined) throw new Error('cannot persist an undefined message');
    return JSON.stringify({ type: 'msg', m });
  }).join('\n') + (messages.length ? '\n' : ''), 'utf8');
}

export class SessionStore {
  private readonly sourceAccessCache = new Map<string, { stamp: string; workspace: string; record: SessionSourceAccess }>();
  constructor(private readonly dir: string) {}
  private file(id: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`invalid session id: ${id}`);
    return path.join(this.dir, `${id}.jsonl`);
  }
  ensureDir(): void { fs.mkdirSync(this.dir, { recursive: true }); }
  newId(now = new Date()): string {
    return `${now.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)}_${randomUUID().slice(0, 8)}`;
  }
  private read(id: string): Buffer | null {
    try { return fs.readFileSync(this.file(id)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  private writable(id: string, expectedRevision?: string): Buffer {
    const raw = this.read(id);
    if (!raw) throw new Error(`session not found: ${id}`);
    const stored = parse(raw, id);
    if (stored.readOnly) throw new Error(stored.warnings.join('\n'));
    if (expectedRevision !== undefined && stored.revision !== expectedRevision) throw new Error('session changed on disk; reload before saving');
    return raw;
  }

  /** Exclusive creation cannot truncate an existing session on an ID collision. */
  create(meta: StoredMeta): void {
    this.ensureDir();
    this.commit(this.file(meta.id), Buffer.from(JSON.stringify({ v: 1, type: 'meta', ...meta }) + '\n'), null);
  }
  appendMessages(id: string, messages: unknown[], expectedRevision?: string): string {
    const raw = this.writable(id, expectedRevision);
    if (!messages.length) return hash(raw);
    const separator = raw.length && raw[raw.length - 1] !== 10 ? Buffer.from('\n') : Buffer.alloc(0);
    const next = Buffer.concat([raw, separator, encodeMessages(messages)]);
    this.commit(this.file(id), next, raw);
    return hash(next);
  }
  appendOutputWrite(id: string, record: OutputWriteRecord, expectedRevision: string): string {
    const valid = OutputWriteRecordSchema.parse(record), raw = this.writable(id, expectedRevision);
    const separator = raw.length && raw[raw.length - 1] !== 10 ? Buffer.from('\n') : Buffer.alloc(0);
    const next = Buffer.concat([raw, separator, Buffer.from(JSON.stringify(valid) + '\n')]);
    this.commit(this.file(id), next, raw);
    return hash(next);
  }
  /** Called after a write-ahead append and before publishing any output bytes. */
  syncDirectory(): void {
    if (process.platform === 'win32') return;
    for (const directory of [this.dir, path.dirname(this.dir)]) {
      const fd = fs.openSync(directory, fs.constants.O_RDONLY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  }
  /** Change only the first line. Preserve every following byte, even unknown/broken records. */
  updateMeta(id: string, patch: Partial<Omit<StoredMeta, 'id'>>, expectedRevision?: string): StoredMeta {
    const raw = this.writable(id, expectedRevision);
    const end = raw.indexOf(10);
    const first = raw.subarray(0, end < 0 ? raw.length : end).toString('utf8');
    const header = JSON.parse(first.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const meta = { ...header, ...patch, id };
    const newline = first.endsWith('\r') ? '\r\n' : '\n';
    const next = Buffer.concat([Buffer.from((first.startsWith('\uFEFF') ? '\uFEFF' : '') + JSON.stringify(meta) + newline),
      end < 0 ? Buffer.alloc(0) : raw.subarray(end + 1)]);
    this.commit(this.file(id), next, raw);
    return parse(next, id).meta;
  }

  /** Explicit reset / history replacement is one transaction. The exact prior file
   * is retained by hash, and non-message records survive in the active file too. */
  replaceMessages(id: string, messages: unknown[], expectedRevision?: string): string {
    const raw = this.writable(id, expectedRevision);
    const chunks: Buffer[] = [];
    let start = 0;
    let line = 0;
    while (start < raw.length) {
      const lf = raw.indexOf(10, start);
      const end = lf < 0 ? raw.length : lf + 1;
      const bytes = raw.subarray(start, end);
      let message = false;
      try { const record: unknown = JSON.parse(bytes.toString('utf8')); message = object(record) && record.type === 'msg' && Object.hasOwn(record, 'm'); } catch { /* preserve */ }
      if (line === 0 || !message) chunks.push(bytes);
      start = end; line++;
    }
    const prefix = Buffer.concat(chunks);
    const next = Buffer.concat([prefix, prefix.length && prefix[prefix.length - 1] !== 10 ? Buffer.from('\n') : Buffer.alloc(0), encodeMessages(messages)]);
    if (next.equals(raw)) return hash(raw);
    this.retainHistory(id, raw);
    this.commit(this.file(id), next, raw);
    return hash(next);
  }

  load(id: string): StoredSession | null {
    const raw = this.read(id);
    return raw === null ? null : parse(raw, id);
  }

  /** Complete physical inventory for access projection, unlike the bounded UI
   * origins lookup. Cache only identities/edges, never private message bodies.
   * Large or invalid individual files are explicit unknowns, not omitted rows. */
  sourceAccessRecords(workspaceRoot: string, maxFileBytes = 16 * 1024 * 1024): SessionSourceAccess[] {
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) throw new Error('Invalid session read bound');
    const inventory: Array<{ id: string; file: string }> = [];
    const readDir = (dir: string) => {
      try {
        if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Session directory cannot be a symlink');
        return fs.readdirSync(dir, { withFileTypes: true });
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    };
    for (const item of readDir(this.dir)) if (FILE_RE.test(item.name))
      inventory.push({ id: item.name.slice(0, -6), file: path.join(this.dir, item.name) });
    const history = path.join(this.dir, 'history');
    for (const item of readDir(history)) {
      if (!/^[A-Za-z0-9_-]+$/.test(item.name)) continue;
      if (!item.isDirectory() || item.isSymbolicLink()) throw new Error('Invalid session history directory');
      for (const revision of readDir(path.join(history, item.name))) if (/^[a-f0-9]{64}\.jsonl$/.test(revision.name))
        inventory.push({ id: item.name, file: path.join(history, item.name, revision.name) });
    }
    const retained = new Set(inventory.map(item => item.file));
    for (const file of this.sourceAccessCache.keys()) if (!retained.has(file)) this.sourceAccessCache.delete(file);
    return inventory.map(({ id, file }) => {
      const unknown = (): SessionSourceAccess => ({ id, file, references: [], outputs: [], unverifiable: true, incomplete: true });
      let fd: number | undefined;
      try {
        const before = fs.lstatSync(file, { bigint: true });
        if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(maxFileBytes)) return unknown();
        const fingerprint = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':');
        const stamp = `${maxFileBytes}:${fingerprint(before)}`, cached = this.sourceAccessCache.get(file);
        if (cached?.stamp === stamp && cached.workspace === workspaceRoot) return structuredClone(cached.record);
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        if (fingerprint(fs.fstatSync(fd, { bigint: true })) !== fingerprint(before)) return unknown();
        const raw = Buffer.alloc(Number(before.size) + 1);
        let length = 0, count: number;
        while (length < raw.length && (count = fs.readSync(fd, raw, length, raw.length - length, null)) > 0) length += count;
        if (length !== Number(before.size) || fingerprint(fs.fstatSync(fd, { bigint: true })) !== fingerprint(before) ||
            fingerprint(fs.lstatSync(file, { bigint: true })) !== fingerprint(before)) return unknown();
        const stored = parse(raw.subarray(0, length), id), written = sessionWrittenFiles(stored.messages);
        const evidence = outputWriteEvidence(stored.outputWrites);
        const incomplete = stored.readOnly || stored.warnings.length > 0 || written.unverifiable || evidence.incomplete;
        let references: SessionSourceAccess['references'] = [], unverifiable = incomplete;
        try { references = [...evidence.references, ...sessionSourceReferences(stored.messages, workspaceRoot)]; }
        catch { unverifiable = true; }
        unverifiable ||= evidence.unverifiable;
        const record = { id, file, references, outputs: [...new Set([...written.files, ...evidence.files])], ...(unverifiable ? { unverifiable: true } : {}),
          ...(incomplete ? { incomplete: true } : {}) };
        if (!evidence.pending) this.sourceAccessCache.set(file, { stamp, workspace: workspaceRoot, record });
        else this.sourceAccessCache.delete(file); // pending destinations can change without a JSONL append
        return structuredClone(record);
      } catch { return unknown(); }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    });
  }
  /** Read-only provenance projection. Never infer authorship from assistant prose,
   * filenames, or a task shared by several sessions. Bounds keep old archives cheap. */
  findOutputSessions(file: string, sourceSessionId?: string, limits: {
    maxFiles?: number; maxBytes?: number;
    /** Reuse only bounded, validated sessions already matched to this output. */
    onMatch?: (session: StoredSession, relation: 'summary' | 'write') => void;
  } = {}) {
    const sessions: Array<{ id: string; title: string; relation: 'summary' | 'write' }> = [];
    let incomplete = false, unavailable = 0, remaining = limits.maxBytes ?? 32 * 1024 * 1024;
    const normalize = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    const target = normalize(file);
    let names: string[];
    try { names = fs.readdirSync(this.dir).filter(name => FILE_RE.test(name)).sort().reverse(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sessions, incomplete, unavailable: sourceSessionId ? 1 : 0 };
      throw error;
    }
    const explicit = sourceSessionId && /^[A-Za-z0-9_-]+$/.test(sourceSessionId) ? `${sourceSessionId}.jsonl` : undefined;
    if (explicit && names.includes(explicit)) names = [explicit, ...names.filter(name => name !== explicit)];
    if (sourceSessionId && (!explicit || !names.includes(explicit))) unavailable++;
    const selected = names.slice(0, limits.maxFiles ?? 1000);
    incomplete = selected.length < names.length;
    for (const name of selected) {
      if (sessions.length >= 20 || remaining <= 0) { incomplete = true; break; }
      const absolute = path.join(this.dir, name);
      let fd: number | undefined;
      try {
        const before = fs.lstatSync(absolute);
        if (!before.isFile() || before.isSymbolicLink() || before.size > 4 * 1024 * 1024 || before.size > remaining) {
          incomplete = true; unavailable++; continue;
        }
        fd = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) throw new Error('session changed');
        const raw = Buffer.alloc(stat.size + 1);
        let length = 0, count: number;
        while (length < raw.length && (count = fs.readSync(fd, raw, length, raw.length - length, null)) > 0) length += count;
        remaining -= length;
        const after = fs.fstatSync(fd);
        if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('session changed');
        const stored = parse(raw.subarray(0, length), name.slice(0, -6));
        if (stored.readOnly || stored.warnings.length) { unavailable++; incomplete = true; continue; }
        if (name === explicit) {
          limits.onMatch?.(stored, 'summary');
          sessions.push({ id: stored.meta.id, title: stored.meta.title, relation: 'summary' }); continue;
        }
        const evidence = outputWriteEvidence(stored.outputWrites);
        if (evidence.incomplete) { incomplete = true; unavailable++; }
        const pending = new Map<string, string | null>();
        let wrote = evidence.destinations.some(p => normalize(p) === target);
        for (const message of stored.messages) {
          if (!object(message)) continue;
          if (message.role === 'user') pending.clear();
          if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
            for (const call of message.tool_calls) {
              if (!object(call) || typeof call.id !== 'string' || !object(call.function)) continue;
              pending.set(call.id, pending.has(call.id) ? null : String(call.function.name));
            }
          }
          if (message.role !== 'tool' || typeof message.tool_call_id !== 'string') continue;
          const tool = pending.get(message.tool_call_id); pending.delete(message.tool_call_id);
          if (tool !== 'write_file') continue;
          let receipt: unknown;
          try { receipt = typeof message.content === 'string' ? JSON.parse(message.content) : message.content; } catch { continue; }
          if (object(receipt) && receipt.ok === true && typeof receipt.path === 'string' && path.isAbsolute(receipt.path) &&
              !receipt.path.includes('\0') && normalize(receipt.path) === target) wrote = true;
        }
        if (wrote) {
          limits.onMatch?.(stored, 'write');
          sessions.push({ id: stored.meta.id, title: stored.meta.title, relation: 'write' });
        }
      } catch { unavailable++; incomplete = true; }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    return { sessions, incomplete, unavailable };
  }
  list(): SessionListItem[] {
    let files: string[];
    try { files = fs.readdirSync(this.dir).filter(f => FILE_RE.test(f)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const items: SessionListItem[] = [];
    for (const f of files) {
      const loaded = this.load(f.slice(0, -6));
      if (!loaded) continue;
      const updatedAt = fs.statSync(path.join(this.dir, f)).mtime.toISOString();
      items.push({ ...loaded.meta, createdAt: loaded.meta.createdAt || updatedAt, updatedAt,
        msgCount: loaded.messages.length, warnings: loaded.warnings, readOnly: loaded.readOnly });
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  /** Remove from the conversation list, retaining the exact history used by
   * output provenance. A failed backup must never remove the active file. */
  delete(id: string, expectedRevision?: string): boolean {
    const file = this.file(id);
    let fd: number;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    let raw: Buffer;
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('Invalid session file');
      raw = fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
    if (expectedRevision !== undefined && hash(raw) !== expectedRevision)
      throw new Error('session changed on disk; reload before saving');
    this.retainHistory(id, raw);
    if (fs.lstatSync(file).isSymbolicLink() || !fs.readFileSync(file).equals(raw))
      throw new Error('session changed on disk; reload before saving');
    fs.unlinkSync(file);
    return true;
  }

  private retainHistory(id: string, raw: Buffer): void {
    // Reuse reset history; do not introduce an output registry or rewrite old
    // messages. Directory syncs make the retained copy durable before unlink.
    const dirs = [this.dir, path.join(this.dir, 'history'), path.join(this.dir, 'history', id)];
    for (const dir of dirs) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid session history directory');
    }
    const backup = path.join(dirs[2], `${hash(raw)}.jsonl`);
    try { this.commit(backup, raw, null); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const fd = fs.openSync(backup, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (!fs.fstatSync(fd).isFile() || !fs.readFileSync(fd).equals(raw))
          throw new Error('Session history does not match the original file');
      } finally { fs.closeSync(fd); }
    }
    // Node does not expose directory fsync on Windows; macOS is the v1
    // durability acceptance platform, as for Wiki edits and source imports.
    if (process.platform === 'win32') return;
    for (const dir of dirs.reverse()) {
      const fd = fs.openSync(dir, fs.constants.O_RDONLY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  }

  private commit(file: string, next: Buffer, previous: Buffer | null): void {
    const tmp = `${file}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, next);
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      if (previous === null) fs.linkSync(tmp, file);
      else {
        if (!fs.readFileSync(file).equals(previous)) throw new Error('session changed on disk; reload before saving');
        fs.renameSync(tmp, file);
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(tmp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
}
