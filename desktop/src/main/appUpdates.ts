import type { AppUpdater, CancellationToken, UpdateInfo } from 'electron-updater';
import type { AppUpdateAction, AppUpdateState } from '../shared/updates.js';
import { UpdateInstallError, verifyUpdatePackage } from './installUpdate.js';
import type { MaintenanceResultDTO } from '../shared/protocol.js';

type Driver = Pick<AppUpdater, 'autoDownload' | 'autoInstallOnAppQuit' | 'allowDowngrade' | 'allowPrerelease' | 'logger' |
  'checkForUpdates' | 'downloadUpdate'> & { on(event: string, listener: (...args: any[]) => void): unknown };
export interface UpdateDriver { updater: Driver; cancellation: () => CancellationToken }

/** One transient owner over electron-updater's own metadata/cache. No second update store.
 * Checking, downloading and installation admission are separate explicit actions. */
export class AppUpdates {
  private state: AppUpdateState;
  private driver?: UpdateDriver;
  private pending?: Promise<void>;
  private token?: CancellationToken;
  private closed = false;
  private cancelled = false;
  private releaseHashes: string[] = [];
  private packageFile?: string;
  private installController?: AbortController;
  private backupDecision?: (proceed: boolean) => void;
  constructor(private readonly options: {
    version: string; unavailableReason?: AppUpdateState['unavailableReason'];
    load: () => Promise<UpdateDriver>; changed: (state: AppUpdateState) => void;
    install?: (options: { version: string; signal: AbortSignal; verifyPackage: () => Promise<void>;
      reviewBackup: (backup: MaintenanceResultDTO) => Promise<boolean>;
      phase: (phase: 'preparing' | 'staging' | 'installing', backup?: MaintenanceResultDTO) => void;
    }) => Promise<'busy' | 'cancelled' | 'installing'>;
    quit?: () => void;
  }) {
    this.state = { sequence: 0, phase: options.unavailableReason ? 'unsupported' : 'idle', currentVersion: options.version,
      ...(options.unavailableReason ? { unavailableReason: options.unavailableReason } : {}) };
  }
  status(): AppUpdateState { return structuredClone(this.state); }
  /** Actions acknowledge admission immediately. Progress/terminal state is observable even if the settings page closes. */
  action(action: AppUpdateAction): AppUpdateState {
    if (action === 'status') return this.status();
    if (this.closed || this.state.phase === 'unsupported') return this.status();
    if (action === 'exit' && this.state.phase === 'recovery') { this.options.quit?.(); return this.status(); }
    if (action === 'install' && this.state.phase === 'review_backup') {
      this.backupDecision?.(true); this.backupDecision = undefined;
      this.patch({ phase: 'preparing' }); return this.status();
    }
    if (action === 'cancel') {
      if (this.state.phase === 'downloading') {
        this.cancelled = true; this.patch({ phase: 'cancelling' }); this.token?.cancel();
      }
      if (['preparing', 'review_backup'].includes(this.state.phase)) {
        this.installController?.abort(); this.backupDecision?.(false); this.backupDecision = undefined;
        this.patch({ phase: 'preparing' });
      }
      return this.status();
    }
    if (action === 'install' && this.state.phase === 'downloaded' && !this.pending && this.options.install) {
      this.startInstall(); return this.status();
    }
    if (this.pending || ['checking', 'downloading', 'cancelling', 'downloaded', 'preparing', 'review_backup', 'staging', 'installing', 'recovery'].includes(this.state.phase)) return this.status();
    if (action === 'check') this.startCheck();
    else if (action === 'download' && this.state.version && ['available', 'error'].includes(this.state.phase)) this.startDownload();
    return this.status();
  }
  async settled(): Promise<void> { await this.pending; }
  engineLost(): void {
    // During installing, shutdownEngine owns the expected exit/ack distinction.
    if (!['preparing', 'review_backup', 'staging'].includes(this.state.phase)) return;
    this.installController?.abort(); this.backupDecision?.(false); this.backupDecision = undefined;
    this.patch({ phase: 'recovery', error: 'recovery_required' });
  }
  close(): void {
    this.closed = true; this.cancelled = true; this.token?.cancel(); this.installController?.abort();
    this.backupDecision?.(false); this.backupDecision = undefined;
  }
  private patch(value: Partial<AppUpdateState>) {
    if (this.closed) return;
    this.state = { ...this.state, ...value, sequence: this.state.sequence + 1 };
    this.options.changed(this.status());
  }
  private async load(): Promise<UpdateDriver> {
    if (this.driver) return this.driver;
    const driver = await this.options.load();
    driver.updater.autoDownload = false;
    // In the pinned MacUpdater, false keeps the ZIP out of native Squirrel staging.
    // Neither an ordinary app quit nor a completed download initiates installation.
    driver.updater.autoInstallOnAppQuit = false;
    driver.updater.allowPrerelease = false; driver.updater.allowDowngrade = false;
    driver.updater.logger = { info() {}, warn() {}, error() {} };
    // Promise results own state. Do not trust late/broadcast events as successful receipts.
    driver.updater.on('error', () => {
      if (this.state.phase === 'staging' || this.state.phase === 'installing') {
        this.installController?.abort();
        this.patch({ phase: 'recovery', error: 'recovery_required' });
      }
    });
    driver.updater.on('download-progress', progress => {
      if (this.state.phase !== 'downloading' || this.cancelled) return;
      const { percent, transferred, total } = progress;
      if (![percent, transferred, total].every(Number.isFinite) || total <= 0 || transferred < 0) return;
      this.patch({ progress: { percent: Math.min(100, Math.max(0, percent)), transferred, total } });
    });
    this.driver = driver;
    return driver;
  }
  private startCheck() {
    this.patch({ phase: 'checking', error: undefined, version: undefined, releaseNotes: undefined, releaseDate: undefined, progress: undefined });
    this.pending = (async () => {
      try {
        const { updater } = await this.load();
        if (this.closed) return;
        const result = await updater.checkForUpdates();
        if (this.closed) return;
        if (!result) throw new Error('check_failed');
        const details = releaseDetails(result.updateInfo);
        this.releaseHashes = result.updateInfo.files?.map(file => file.sha512).filter(hash => typeof hash === 'string') ?? [];
        this.patch({ phase: result.isUpdateAvailable ? 'available' : 'current', checkedAt: new Date().toISOString(),
          ...(result.isUpdateAvailable ? details : { version: undefined, releaseDate: undefined, releaseNotes: undefined }) });
      } catch (error) {
        this.patch({ phase: 'error', error: error instanceof Error && error.message === 'invalid_metadata' ? 'invalid_metadata' : 'check_failed' });
      }
    })().finally(() => { this.pending = undefined; });
  }
  private startDownload() {
    this.cancelled = false;
    this.patch({ phase: 'downloading', error: undefined, progress: undefined });
    this.pending = (async () => {
      try {
        const { updater, cancellation } = await this.load();
        if (this.closed) return;
        this.token = cancellation();
        if (this.cancelled) this.token.cancel();
        const files = await updater.downloadUpdate(this.token);
        this.packageFile = files[0];
        if (this.cancelled) this.patch({ phase: 'available', progress: undefined });
        else this.patch({ phase: 'downloaded', progress: { percent: 100, transferred: this.state.progress?.total ?? 0, total: this.state.progress?.total ?? 0 } });
      } catch (error) {
        if (this.cancelled) this.patch({ phase: 'available', error: undefined, progress: undefined });
        else this.patch({ phase: 'error', error: (error as { code?: string })?.code === 'ERR_CHECKSUM_MISMATCH' ? 'checksum_failed' : 'download_failed' });
      } finally { this.token = undefined; }
    })().finally(() => { this.pending = undefined; });
  }
  private startInstall() {
    const controller = new AbortController(); this.installController = controller;
    this.patch({ phase: 'preparing', error: undefined, backupDirectory: undefined, backupWarnings: undefined });
    this.pending = (async () => {
      try {
        const result = await this.options.install!({ version: this.state.version!, signal: controller.signal,
          reviewBackup: backup => {
            if (controller.signal.aborted) return Promise.resolve(false);
            return new Promise(resolve => {
              this.backupDecision = resolve;
              this.patch({ phase: 'review_backup', backupDirectory: backup.directory,
                backupWarnings: backup.warnings?.slice(0, 50).map(warning => warning.message.slice(0, 500)) });
            });
          },
          verifyPackage: async () => {
            if (!this.packageFile) throw new Error('missing_package');
            await verifyUpdatePackage(this.packageFile, this.releaseHashes, controller.signal);
          },
          phase: (phase, backup) => this.patch({ phase, ...(backup?.directory ? { backupDirectory: backup.directory } : {}) }),
        });
        if (result !== 'installing') this.patch({ phase: 'downloaded', error: result === 'busy' ? 'update_busy' : undefined });
      } catch (error) {
        const recovery = error instanceof UpdateInstallError && error.recoveryRequired;
        this.patch({ phase: recovery ? 'recovery' : 'downloaded', error: recovery ? 'recovery_required' : 'prepare_failed' });
      } finally { this.installController = undefined; }
    })().finally(() => { this.pending = undefined; });
  }
}

function releaseDetails(info: UpdateInfo) {
  if (typeof info.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(info.version) || info.version.length > 100)
    throw new Error('invalid_metadata');
  const notes = typeof info.releaseNotes === 'string' ? info.releaseNotes : Array.isArray(info.releaseNotes)
    ? info.releaseNotes.map(note => typeof note.note === 'string' ? note.note : '').join('\n\n') : '';
  return { version: info.version, releaseNotes: notes.slice(0, 8000),
    releaseDate: typeof info.releaseDate === 'string' && Number.isFinite(Date.parse(info.releaseDate)) ? info.releaseDate : undefined };
}
