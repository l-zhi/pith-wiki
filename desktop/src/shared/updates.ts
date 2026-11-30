/** Main-process updater projection. Only the user-visible backup directory is
 * exposed; package/cache paths, credentials and feed URLs stay in main. */
export interface AppUpdateState {
  sequence: number;
  phase: 'unsupported' | 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'cancelling' | 'downloaded' | 'error' |
    'preparing' | 'review_backup' | 'staging' | 'installing' | 'recovery';
  currentVersion: string;
  version?: string;
  releaseDate?: string;
  releaseNotes?: string;
  checkedAt?: string;
  progress?: { percent: number; transferred: number; total: number };
  error?: 'check_failed' | 'download_failed' | 'invalid_metadata' | 'checksum_failed' | 'prepare_failed' | 'update_busy' | 'recovery_required';
  backupDirectory?: string;
  backupWarnings?: string[];
  unavailableReason?: 'development' | 'platform' | 'unsigned_build';
}
export type AppUpdateAction = 'status' | 'check' | 'download' | 'cancel' | 'install' | 'exit';
