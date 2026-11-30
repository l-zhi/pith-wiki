import { dialog, type BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

/** The application is chosen by the user in main, never supplied by renderer. */
export async function openSourceWith(
  owner: BrowserWindow,
  target: unknown,
  active: () => boolean,
): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> {
  if (process.platform !== 'darwin') return { ok: false, error: '当前系统暂不支持选择应用。' };
  if (typeof target !== 'string' || target.length > 32768 || target.includes('\0') || !path.isAbsolute(target))
    return { ok: false, error: '请选择本地原文文件。' };
  try {
    const file = await realpath(target);
    if (!(await stat(file)).isFile()) return { ok: false, error: '原文不是可打开的文件。' };
    if (!active()) return { ok: false, cancelled: true };
    const choice = await dialog.showOpenDialog(owner, {
      title: '选择打开原文的应用', buttonLabel: '用此应用打开', defaultPath: '/Applications',
      properties: ['openFile'], filters: [{ name: '应用程序', extensions: ['app'] }],
    });
    if (choice.canceled || !choice.filePaths.length || !active()) return { ok: false, cancelled: true };
    const application = await realpath(choice.filePaths[0]);
    if (path.extname(application).toLowerCase() !== '.app' || !(await stat(application)).isDirectory())
      return { ok: false, error: '请选择一个有效的 Mac 应用。' };
    // Revalidate after the dialog, which may have stayed open while files changed.
    if (await realpath(target) !== file || !(await stat(file)).isFile())
      return { ok: false, error: '原文位置已变化，请重新打开资料后重试。' };
    if (!active()) return { ok: false, cancelled: true };
    await execute('/usr/bin/open', ['-a', application, file], { shell: false, timeout: 15_000, maxBuffer: 64 * 1024 });
    return { ok: true };
  } catch {
    return { ok: false, error: '无法用所选应用打开原文，请检查文件是否存在、应用是否支持此格式。' };
  }
}
