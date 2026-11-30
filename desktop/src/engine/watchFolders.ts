import fs from 'node:fs';
import path from 'node:path';
import { WatchDirectorySchema } from '@core/config.js';
import type { Config } from '@core/config.js';
import type { LibraryService } from '@core/wiki/library.js';
import type { QueueStore } from '@core/wiki/queue/store.js';
import { resolveWatchTarget, scanWatchFiles, resolveCollectionForFile, watchExtensions, watchSourceKey, type ResolveWatchPlaceholder } from '@core/wiki/queue/watcher.js';
import type { WatchDirDTO, WatchPreviewDTO } from '../shared/protocol.js';

/** The same merge feeds preview and save; hidden legacy aliases/ignore patterns survive. */
export function mergeWatchDirectory(old: Record<string, unknown> | undefined, draft: WatchDirDTO) {
  const next: Record<string, unknown> = { ...old };
  for (const key of ['path', 'collectionFromSubdir', 'initialScan', 'processing', 'enabled', 'recursive', 'extensions', 'collection', 'fallbackCollection'] as const)
    if (draft[key] !== undefined) next[key] = draft[key];
  for (const key of ['collection', 'fallbackCollection']) if (next[key] === '') delete next[key];
  if (next.extensions === null) delete next.extensions;
  return WatchDirectorySchema.parse(next);
}

export function assertWatchFolderOverlap(folder: string, others: string[]): void {
  const key = watchSourceKey(folder);
  for (const other of others) {
    const peer = watchSourceKey(other);
    if ([path.relative(peer, key), path.relative(key, peer)].some(rel => rel === '' || rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)))
      throw new Error('与已有监听目录重复或重叠，请直接管理已有监听。');
  }
}

/** Read-only directory inventory, not an ingestion plan or persistent entity.
 * It reports a point-in-time count; startup rechecks files and deduplicates actual admission. */
export async function previewWatchFolder(options: {
  draft: WatchDirDTO; otherPaths: string[]; old?: Record<string, unknown>; config: Config;
  library: LibraryService; queue: QueueStore; supportedExtensions: string[]; signal: AbortSignal;
  resolvePlaceholder?: ResolveWatchPlaceholder;
}): Promise<WatchPreviewDTO> {
  options.signal.throwIfAborted();
  const draft = mergeWatchDirectory(options.old, options.draft);
  if (!path.isAbsolute(draft.path) || options.otherPaths.length > 1000 || options.otherPaths.some(p => typeof p !== 'string' || !path.isAbsolute(p)))
    throw new Error('请选择有效的绝对目录路径。');
  // Choosing a directory authorizes this read-only preview, not a saved read whitelist.
  const target = resolveWatchTarget(draft, { ...options.config, maxPayloadBytes: 0,
    additionalReadPaths: [...options.config.additionalReadPaths, draft.path] });
  assertWatchFolderOverlap(target.realPath, options.otherPaths);
  const selectedExtensions = watchExtensions(target, options.supportedExtensions);
  const result: WatchPreviewDTO = { supportedExtensions: watchExtensions({}, options.supportedExtensions), selectedExtensions,
    examined: 0, newSources: 0, existingTasks: 0, existingWiki: 0, skippedType: 0, skippedCollection: 0, complete: true, samples: [] };
  const tasks = new Set(Object.values(options.queue.load().jobs).flatMap(job => job.file ? [watchSourceKey(job.file)] : []));
  options.library.refreshIfStale();
  const wiki = new Set(options.library.list().flatMap(entry => entry.source.type === 'file' && entry.source.value ? [watchSourceKey(entry.source.value)] : []));
  // No original bytes are read: iCloud placeholders are not downloaded by this preview.
  for await (const file of scanWatchFiles(target, options.signal, options.resolvePlaceholder)) {
    if (result.examined >= 100_000) { result.complete = false; break; }
    result.examined++;
    if (!selectedExtensions.includes(path.extname(file).toLowerCase())) { result.skippedType++; continue; }
    const collection = resolveCollectionForFile(file, target);
    if (!collection) { result.skippedCollection++; continue; }
    const key = watchSourceKey(file);
    const status = tasks.has(key) ? 'task' : wiki.has(key) ? 'wiki' : 'new';
    if (status === 'task') result.existingTasks++;
    else if (status === 'wiki') result.existingWiki++;
    else result.newSources++;
    if (result.samples.length < 30) result.samples.push({ path: path.relative(target.path, file), collection, status });
  }
  options.signal.throwIfAborted();
  if (fs.realpathSync(target.path) !== target.realPath) throw new Error('文件夹位置已变化，请重新选择。');
  return result;
}
