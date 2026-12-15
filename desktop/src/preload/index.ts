/**
 * preload —— renderer 通过 window.pith 调用桌面能力。
 * contextIsolation 开启；renderer 拿不到 Node / Electron 任何其它能力。
 */
import { clipboard, contextBridge, ipcRenderer, webUtils, type NativeTheme } from 'electron';
import type { AppUpdateAction, AppUpdateState } from '../shared/updates.js';
import type { FileExportInput, OutputExportReference, MarkdownExportInput, MarkdownExportResult } from '../shared/export.js';

import { importLimit } from '../shared/fileImport.js';
import type { BridgeMessage, EmailAccountAPI } from '../shared/protocol.js';

async function accountRequest<T>(action: string, ...args: string[]): Promise<T> {
  const result = await ipcRenderer.invoke('account.request', action, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

const recoveryWindow = process.argv.includes('--pith-recovery-window');
const emailAccount: EmailAccountAPI = {
  available: !recoveryWindow,
  status: () => accountRequest('status'),
  sendCode: email => accountRequest('sendCode', email),
  login: (email, code) => accountRequest('login', email, code),
  logout: () => accountRequest('logout'),
};

contextBridge.exposeInMainWorld('pith', {
  emailAccount,
  recoveryWindow,
  setNativeTheme: (source: NativeTheme['themeSource']) => ipcRenderer.send('appearance.setNativeTheme', source),
  openRecovery: (directory: string) => ipcRenderer.invoke('recovery.open', directory) as Promise<{ ok: boolean }>,
  post: (msg: BridgeMessage) => {
    if (msg.t !== 'req' || msg.req.kind !== 'library.importFiles') return ipcRenderer.send('bridge', msg);
    if (recoveryWindow || !Array.isArray(msg.req.files) || msg.req.files.length > importLimit) throw new Error('无法导入文件。');
    // Ignore caller-supplied paths. Synthetic Files have no native backing file.
    const files = Array.from(msg.req.files, file => ({
      name: file.name, size: file.size, lastModified: file.lastModified, path: webUtils.getPathForFile(file as File),
    }));
    ipcRenderer.send('bridge.importFiles', { t: 'req', id: msg.id, clientId: msg.clientId,
      req: { kind: 'library.importFiles', collection: msg.req.collection, files } });
  },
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
