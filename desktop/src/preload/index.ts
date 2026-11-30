/**
 * preload —— renderer 唯一可见的桥：window.pith = { post, onMessage }。
 * contextIsolation 开启；renderer 拿不到 Node / Electron 任何其它能力。
 */
import { clipboard, contextBridge, ipcRenderer } from 'electron';
import type { AppUpdateAction, AppUpdateState } from '../shared/updates.js';
import type { FileExportInput, OutputExportReference, MarkdownExportInput, MarkdownExportResult } from '../shared/export.js';

contextBridge.exposeInMainWorld('pith', {
  recoveryWindow: process.argv.includes('--pith-recovery-window'),
  openRecovery: (directory: string) => ipcRenderer.invoke('recovery.open', directory) as Promise<{ ok: boolean }>,
  post: (msg: unknown) => ipcRenderer.send('bridge', msg),
  onMessage: (cb: (msg: unknown) => void) => {
    ipcRenderer.on('bridge', (_event, msg: unknown) => cb(msg));
  },
  /** 用系统默认应用打开源文件（URL → 浏览器）。 */
  openSource: (target: string) =>
    ipcRenderer.invoke('os.openSource', target) as Promise<{ ok: boolean; error?: string }>,
  canChooseSourceApp: process.platform === 'darwin',
  openSourceWith: (target: string) =>
    ipcRenderer.invoke('os.openSourceWith', target) as Promise<{ ok: boolean; cancelled?: boolean; error?: string }>,
  /** 在系统文件管理器里定位并高亮该文件（本地路径）。 */
  revealSource: (target: string) =>
    ipcRenderer.invoke('os.revealSource', target) as Promise<{ ok: boolean; error?: string }>,
  showFolderContextMenu: (targets: string[], language: string) =>
    ipcRenderer.invoke('os.folderContextMenu', targets, language) as Promise<{ ok: boolean; error?: string }>,
  /** 写系统剪贴板（Electron clipboard，比 web API 在 file:// 下可靠）。 */
  copyText: (text: string) => clipboard.writeText(text),
  /** 系统文件夹选择器（设置 → 添加 watch 目录）。取消返回 null。 */
  pickFolder: (title?: string) => ipcRenderer.invoke('os.pickFolder', title) as Promise<string | null>,
  pickSourceFile: () => ipcRenderer.invoke('os.pickSourceFile') as Promise<string | null>,
  exportMarkdown: (input: MarkdownExportInput) => ipcRenderer.invoke('os.exportMarkdown', input) as Promise<MarkdownExportResult>,
  exportFile: (input: FileExportInput | OutputExportReference) => ipcRenderer.invoke('os.exportFile', input) as Promise<MarkdownExportResult>,
  cancelExport: () => ipcRenderer.invoke('os.cancelExport') as Promise<void>,
  updateAction: (action: AppUpdateAction) => ipcRenderer.invoke('updates.action', action) as Promise<AppUpdateState>,
  onUpdate: (cb: (state: AppUpdateState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: AppUpdateState) => cb(state);
    ipcRenderer.on('updates.changed', listener);
    return () => ipcRenderer.removeListener('updates.changed', listener);
  },
});
