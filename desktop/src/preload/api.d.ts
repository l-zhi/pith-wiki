/** renderer 侧的 window.pith 类型（preload contextBridge 暴露）。 */
import type { NativeTheme } from 'electron';
import type { AppUpdateAction, AppUpdateState } from '../shared/updates.js';
import type { FileExportInput, OutputExportReference, MarkdownExportInput, MarkdownExportResult } from '../shared/export.js';

import type { EmailAccountAPI } from '../shared/protocol.js';

declare global {
  interface Window {
    pith: {
      recoveryWindow: boolean;
      setNativeTheme(source: NativeTheme['themeSource']): void;
      emailAccount: EmailAccountAPI;
      openRecovery(directory: string): Promise<{ ok: boolean }>;
      post(msg: unknown): void;
      onMessage(cb: (msg: unknown) => void): void;
      openSource(target: string): Promise<{ ok: boolean; error?: string }>;
      canChooseSourceApp: boolean;
      openSourceWith(target: string): Promise<{ ok: boolean; cancelled?: boolean; error?: string }>;
      revealSource(target: string): Promise<{ ok: boolean; error?: string }>;
      showFolderContextMenu(targets: string[], language: string): Promise<{ ok: boolean; error?: string }>;
      copyText(text: string): void;
      pickFolder(title?: string): Promise<string | null>;
      pickSourceFile(): Promise<string | null>;
      exportMarkdown(input: MarkdownExportInput): Promise<MarkdownExportResult>;
      exportFile(input: FileExportInput | OutputExportReference): Promise<MarkdownExportResult>;
      cancelExport(): Promise<void>;
      updateAction(action: AppUpdateAction): Promise<AppUpdateState>;
      onUpdate(cb: (state: AppUpdateState) => void): () => void;
    };
  }
}
