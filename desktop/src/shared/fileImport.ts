// The renderer supplies native File objects. Only preload can add a filesystem path.
export interface ImportSelection { name: string; size: number; lastModified: number }
export type ImportResult =
  | { status: 'queued' | 'reused'; jobId: string }
  | { status: 'skipped'; reason: string };

export const importLimit = 50;
export const importBatchBytes = 512 * 1024 * 1024;
export function importFileLimit(name: string) {
  return (/\.(png|jpe?g)$/i.test(name) ? 64 : 256) * 1024 * 1024;
}
