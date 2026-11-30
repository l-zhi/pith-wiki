import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SourceReference } from '@core/wiki/sourceAccess.js';

// Facts in the existing session JSONL, never model messages or a second store.
const reference = z.object({ id: z.string().optional(), collection: z.string().optional(),
  wikiPath: z.string().optional(), sourceJobId: z.string().optional(), path: z.string().optional(),
  sessionId: z.string().optional() }).strict();
const base = { type: z.literal('output_write'), version: z.literal(1), id: z.string().uuid() };
export const OutputWriteRecordSchema = z.discriminatedUnion('phase', [
  z.object({ ...base, phase: z.literal('prepared'), path: z.string().refine(p => path.isAbsolute(p) && !p.includes('\0')),
    stagingPath: z.string().refine(p => path.isAbsolute(p) && !p.includes('\0')).optional(),
    sourcePath: z.string().refine(p => path.isAbsolute(p) && !p.includes('\0')).optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().nonnegative().safe(),
    references: z.array(reference), unverifiable: z.boolean() }).strict(),
  z.object({ ...base, phase: z.enum(['published', 'abandoned']) }).strict(),
]);
export type OutputWriteRecord = z.infer<typeof OutputWriteRecordSchema>;

/** A prepared record is not a success receipt. After a crash, accept its path
 * only when the actual complete bytes match; ambiguity never means public. */
export function outputWriteEvidence(records: readonly OutputWriteRecord[]) {
  const writes = new Map<string, Extract<OutputWriteRecord, { phase: 'prepared' }>>();
  const terminal = new Map<string, 'published' | 'abandoned'>();
  const references: SourceReference[] = [], files = new Set<string>(), destinations = new Set<string>();
  let incomplete = false, unverifiable = false, pending = false;
  for (const record of records) {
    if (record.phase === 'prepared') {
      if (writes.has(record.id)) incomplete = true;
      writes.set(record.id, record); references.push(...record.references);
      if (record.sourcePath) { references.push({ path: record.sourcePath }); files.add(record.sourcePath); }
      unverifiable ||= record.unverifiable;
    } else {
      if (!writes.has(record.id) || terminal.has(record.id)) incomplete = true;
      terminal.set(record.id, record.phase);
    }
  }
  for (const [id, record] of writes) {
    // Even an abandoned link attempt can leave a partial staging file on crash.
    if (record.stagingPath) files.add(record.stagingPath);
    if (terminal.get(id) === 'abandoned') continue;
    if (terminal.get(id) === 'published') { files.add(record.path); destinations.add(record.path); continue; }
    pending = true;
    let fd: number | undefined;
    try {
      fd = fs.openSync(record.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const before = fs.fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.size !== BigInt(record.bytes)) { incomplete = true; continue; }
      const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
      let remaining = record.bytes;
      while (remaining > 0) {
        const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
        if (!count) break;
        hash.update(buffer.subarray(0, count)); remaining -= count;
      }
      const fingerprint = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      if (remaining || hash.digest('hex') !== record.sha256 ||
          fingerprint(before) !== fingerprint(fs.fstatSync(fd, { bigint: true })) ||
          fingerprint(before) !== fingerprint(fs.lstatSync(record.path, { bigint: true }))) incomplete = true;
      else { files.add(record.path); destinations.add(record.path); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return { files: [...files], destinations: [...destinations], references, incomplete, unverifiable, pending };
}
