import type { Notification, NotificationConstructorOptions } from 'electron';

/** Own at most one OS notice; task truth remains in the Engine queue. */
export class TaskNotifications {
  private active?: Notification;
  private stopped = false;
  constructor(private readonly options: {
    create: (options: NotificationConstructorOptions) => Notification;
    supported: () => boolean; focused: () => boolean; chinese: () => boolean;
    openDashboard: () => void; failed: () => void;
  }) {}
  show(count: number, sound: boolean) {
    if (this.stopped || !Number.isSafeInteger(count) || count <= 0) return;
    this.close();
    if (this.options.focused() || !this.options.supported()) return;
    try {
      const amount = count > 9999 ? '9,999+' : String(count);
      const notice = this.options.create({ title: 'Pith', silent: !sound,
        body: this.options.chinese() ? `${amount} 项任务已完成。点击查看仪表盘。` : `${amount} task${count === 1 ? '' : 's'} completed. Open the dashboard to review.` });
      this.active = notice;
      notice.on('click', () => { if (this.active === notice && !this.stopped) { this.close(); this.options.openDashboard(); } });
      notice.on('close', () => { if (this.active === notice) { notice.removeAllListeners(); this.active = undefined; } });
      notice.on('failed', () => { if (this.active === notice) { this.close(); this.options.failed(); } });
      notice.show();
    } catch { this.close(); this.options.failed(); }
  }
  private close() {
    const notice = this.active; this.active = undefined;
    if (notice) { notice.removeAllListeners(); try { notice.close(); } catch { /* Already closed by the OS. */ } }
  }
  stop() { this.stopped = true; this.close(); }
}
