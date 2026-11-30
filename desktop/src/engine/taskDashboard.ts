import fs from 'node:fs';
import path from 'node:path';
import type { Entry } from '@core/wiki/types.js';
import type { QueueStore } from '@core/wiki/queue/store.js';
import type { QueueJob } from '@core/wiki/queue/state.js';
import { SourceAccessDeniedError } from '@core/wiki/sourceAccess.js';
import type { LibraryService } from '@core/wiki/library.js';
import { isImageSource, readImageBytes, readRetainedImage } from '@core/wiki/imageSource.js';
import { outputImageDataUrl } from '@core/wiki/outputFiles.js';
import { resolveSafePath, type SafetyOptions } from '@core/tools/safety.js';
import type { ReadSourceBytes } from '@core/wiki/queue/processJob.js';
import type { QueueDigestDTO, QueueJobDTO, QueueImagePreviewDTO } from '../shared/protocol.js';

export function assertTaskAccess(job: QueueJob, library: LibraryService, assertSessionReadable?: (id: string) => void): void {
  library.assertReadableReferences(() => [{ sourceJobId: job.id, path: job.file },
    { wikiPath: job.finalWikiPath, id: job.finalEntryId }, { wikiPath: job.wikiVersion?.parent.wikiPath }]);
  if (job.sessionId) assertSessionReadable?.(job.sessionId);
}

/** On-demand preview only: no OCR, model calls, queue mutation or cloud download. */
export async function readTaskImage(job: QueueJob, library: LibraryService, safety: SafetyOptions,
  readSource?: ReadSourceBytes, signal?: AbortSignal): Promise<QueueImagePreviewDTO> {
  assertTaskAccess(job, library);
  if (!job.file || job.scheduled || !isImageSource(job.file)) return { reason: '此任务没有可预览的图片。' };
  try {
    let bytes: Buffer;
    if (job.originalSource) {
      library.assertReadablePath(job.originalSource.cachePath);
      bytes = readRetainedImage(library.getWikiRoot(), job.originalSource);
    } else {
      const file = resolveSafePath(job.file, 'read', safety);
      library.assertReadablePath(file);
      if (readSource) {
        const result = await readSource(file, signal);
        if (result.state !== 'ready') return { reason: result.state === 'unavailable' ? result.reason
          : '图片尚未下载到本机，请在访达下载后刷新预览。' };
        bytes = result.bytes;
      } else bytes = readImageBytes(file);
    }
    signal?.throwIfAborted();
    assertTaskAccess(job, library);
    const dataUrl = outputImageDataUrl(bytes);
    return dataUrl ? { dataUrl } : { reason: '图片格式无法预览，请检查原文件。' };
  } catch {
    return { reason: '图片暂时无法读取，请确认文件已下载且仍在原位置。' };
  }
}

/** A read projection of the existing queue, not a second task store. */
export function readTaskDigest(store: QueueStore, library: LibraryService,
  workerMode: QueueDigestDTO['workerMode'], workerError?: string, writable = true, identifySource?: (input: string) => string,
  assertSessionReadable?: (id: string) => void): QueueDigestDTO {
  const digest: QueueDigestDTO = {
    counts: { pending: 0, running: 0, completed: 0, dead: 0 }, jobs: [], dead: [],
    workerMode, workerError, canControl: writable && workerMode === 'self',
  };
  try {
    const jobs = Object.values(store.load().jobs).sort((a, b) => b.enqueuedAt.localeCompare(a.enqueuedAt) || a.id.localeCompare(b.id));
    // Build from the existing index once; never rescan the whole Wiki for every task poll.
    const results = new Map<string, Entry[]>();
    const byPath = new Map<string, Entry>();
    if (jobs.some(job => job.status === 'completed' && job.finalEntryId || job.sourceLocationReview)) {
      for (const entry of library.list()) {
        results.set(entry.id, [...(results.get(entry.id) ?? []), entry]);
        if (entry.wikiPath) byPath.set(entry.wikiPath, entry);
      }
    }
    const sourcePath = (value: string) => {
      if (identifySource) return identifySource(value);
      const absolute = path.resolve(value);
      try { return fs.realpathSync(absolute); } catch { return absolute; }
    };
    for (const job of jobs) {
      if (job.status === 'needs_attention') digest.counts.dead++;
      if (job.status in digest.counts) digest.counts[job.status as keyof typeof digest.counts]++;
      try { assertTaskAccess(job, library, assertSessionReadable); }
      catch (error) {
        if (!(error instanceof SourceAccessDeniedError)) throw error;
        const row: QueueJobDTO = { id: job.id, title: '受限任务', collection: '—', status: job.status,
          accessRestricted: true, enqueuedAt: job.enqueuedAt, completedAt: job.completedAt,
          stage: '来源权限已撤销', error: error.message };
        digest.jobs!.push(row);
        if (job.status === 'dead' || job.status === 'needs_attention') digest.dead.push(row);
        continue;
      }
      const row: QueueJobDTO = {
        ...(job.status === 'needs_attention' && job.sourceLocationReview ? { sourceLocationReview: { revision: job.sourceLocationReview.revision,
          candidates: job.sourceLocationReview.wikiPaths.flatMap(wikiPath => {
            const entry = byPath.get(wikiPath);
            return entry ? [{ id: entry.id, title: entry.title, collection: entry.collection, wikiPath }] : [];
          }) } } : {}),
        sourceReady: !job.scheduled && !job.wikiVersion && !job.finalEntryId && !job.finalWikiPath &&
          job.processing === 'source' && job.status === 'completed' && Boolean(job.parsedSource?.contentHash),
        id: job.id, file: job.file, title: job.scheduled?.title ?? (job.wikiVersion ? `${job.wikiVersion.title} · 新版本` : job.sourceTitle), scheduled: Boolean(job.scheduled), sessionId: job.sessionId, collection: job.collection, status: job.approvalPending && job.status === 'running' ? 'waiting_approval' : job.status,
        error: job.lastError, attempts: job.attempts, attemptCount: job.attemptCount,
        stage: job.stage, enqueuedAt: job.enqueuedAt, startedAt: job.startedAt,
        completedAt: job.completedAt, cancelRequestedAt: job.cancelRequestedAt,
        ignoredAt: job.ignoredAt, verifiedAt: job.verifiedAt,
        sourceChangedAt: job.sourceChangedAt,
      };
      if (job.status === 'completed' && job.finalEntryId) {
        let candidates = results.get(job.finalEntryId) ?? [];
        if (job.finalWikiPath) candidates = candidates.filter(entry => entry.wikiPath === job.finalWikiPath);
        if (candidates.length > 1) candidates = candidates.filter(entry =>
          entry.source?.type === 'file' && entry.source.value && sourcePath(entry.source.value) === sourcePath(job.file!));
        const entry = candidates.length === 1 ? candidates[0] : undefined;
        if (entry) row.result = { id: entry.id, collection: entry.collection, wikiPath: entry.wikiPath };
      }
      digest.jobs!.push(row);
      if (job.status === 'dead' || job.status === 'needs_attention') digest.dead.push(row);
    }
  } catch (error) {
    digest.jobs = []; digest.dead = []; digest.counts = { pending: 0, running: 0, completed: 0, dead: 0 };
    digest.readError = '无法读取任务或核验资料权限，请稍后重试。';
    digest.canControl = false;
  }
  return digest;
}
