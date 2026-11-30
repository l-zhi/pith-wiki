import { applyConfigSecrets, previewConfigFile } from '@core/config.js';
import {
  configRevision, readSettingsSnapshot, saveSettingsSnapshot,
  saveConfigSnapshot, restoreConfigSnapshot, type ConfigSnapshot, type SettingsFileSnapshot,
} from '@core/configFile.js';
import { EngineCleanupError } from './requestLifecycle.js';
import type { SoulDTO } from '../shared/protocol.js';

export interface SettingsHost {
  stop: () => Promise<void>;
  start: () => Promise<void>;
  ready: () => void;
}

/** Reconfigure the existing host; requests are serialized by requestLifecycle. */
export async function updateEngineConfig(previous: ConfigSnapshot, next: Record<string, unknown>, host: SettingsHost): Promise<void> {
  previewConfigFile(next);
  await replaceSettings(previous, () => saveConfigSnapshot(previous, next),
    () => applyConfigSecrets(previous.data.secrets), host);
}

function documentView(snapshot: SettingsFileSnapshot): SoulDTO {
  let content: string;
  try { content = snapshot.raw === null ? '' : new TextDecoder('utf-8', { fatal: true }).decode(snapshot.raw); }
  catch { throw new Error('配置文档不是有效的 UTF-8 文本，原文件已保留。'); }
  return { content, path: snapshot.path, revision: configRevision(snapshot) };
}

export function readSettingsDocument(file: string): SoulDTO {
  return documentView(readSettingsSnapshot(file));
}

export async function updateSettingsDocument(file: string, content: string, expectedRevision: string, host: SettingsHost): Promise<SoulDTO> {
  const previous = readSettingsSnapshot(file);
  documentView(previous); // Invalid bytes must not be treated as an empty editable document.
  if (!expectedRevision || configRevision(previous) !== expectedRevision) {
    throw new Error('文档已变化，请重新加载后再保存；当前修改尚未写入。');
  }
  // Preserve non-empty Markdown exactly, including intentional whitespace.
  // Explicitly clearing the editor removes the override after backing it up.
  const raw = content.trim() ? Buffer.from(content, 'utf8') : null;
  if (previous.raw === null ? raw === null : raw !== null && previous.raw.equals(raw)) return documentView(previous);
  const saved = await replaceSettings(previous, () => saveSettingsSnapshot(previous, raw), () => {}, host);
  return documentView(saved);
}

async function replaceSettings(
  previous: SettingsFileSnapshot,
  save: () => SettingsFileSnapshot,
  restoreEnvironment: () => void,
  host: SettingsHost,
): Promise<SettingsFileSnapshot> {
  await host.stop();
  let committed: SettingsFileSnapshot | undefined;
  try {
    committed = save();
    await host.start();
  } catch (startupError) {
    try {
      if (committed) restoreConfigSnapshot(committed, previous);
      const current = readSettingsSnapshot(previous.path);
      if (previous.raw === null ? current.raw !== null : !current.raw?.equals(previous.raw)) {
        throw new Error('Settings changed externally.');
      }
      // Restore the file, but never start a second host while cleanup is uncertain.
      if (startupError instanceof EngineCleanupError) throw startupError;
      restoreEnvironment();
      await host.start();
      host.ready();
    } catch {
      applyConfigSecrets({});
      throw new Error('配置未能生效，自动恢复未完成。请检查配置后重启；已有文件及其恢复副本未被清理。');
    }
    throw new Error('配置未能生效，已恢复原配置和服务。');
  }
  host.ready();
  return committed;
}
