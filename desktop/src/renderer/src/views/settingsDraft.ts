import type { ProviderKindDTO, ModelOptionDTO, SettingsDTO, SettingsSaveDTO, WatchDirDTO } from '../../../shared/protocol';

export interface ProviderDraft {
  name: string;
  kind: ProviderKindDTO;
  baseURL: string;
  model: string;
  reasoningEffort?: string;
  verbosity?: string;
  modelOptions?: ModelOptionDTO[];
  reasoningEfforts?: string[];
  supportsJsonMode: boolean;
  newApiKey: string;
  /** 来自 settings.get 的展示信息（新增的没有） */
  keySource?: 'literal' | 'env' | 'none';
  keyMasked?: string;
  keyEnvVar?: string;
  keyResolved?: boolean;
  isNew?: boolean;
}

export interface Draft {
  visualParsing?: SettingsDTO['visualParsing'];
  wikiMcpEnabled: boolean;
  notifications: { enabled: boolean; sound: boolean };
  expectedRevision: string;
  activeProvider: string;
  hydrationProvider: string;
  reviewProvider: string;
  providers: ProviderDraft[];
  watchDirs: WatchDirDTO[];
  readOnly: boolean;
}

export function toDraft(s: SettingsDTO): Draft {
  return {
    visualParsing: s.visualParsing,
    wikiMcpEnabled: s.wikiMcpEnabled ?? true,
    notifications: { enabled: s.notifications?.enabled ?? false, sound: s.notifications?.sound ?? false },
    expectedRevision: s.revision,
    activeProvider: s.activeProvider,
    hydrationProvider: s.hydrationProvider,
    reviewProvider: s.reviewProvider,
    providers: s.providers.map((p) => ({ ...p, newApiKey: '' })),
    watchDirs: s.watchDirs.map((w) => ({ ...w })),
    readOnly: s.readOnly,
  };
}

export function toPayload(d: Draft): SettingsSaveDTO {
  return {
    visualParsing: d.visualParsing ?? null,
    wikiMcpEnabled: d.wikiMcpEnabled,
    notifications: d.notifications,
    expectedRevision: d.expectedRevision,
    activeProvider: d.activeProvider.trim(),
    hydrationProvider: d.hydrationProvider.trim(),
    providers: d.providers.map((p) => ({
      name: p.name.trim(),
      kind: p.kind,
      baseURL: p.baseURL.trim(),
      model: p.model.trim(),
      reasoningEffort: p.reasoningEffort ?? null,
      verbosity: p.verbosity ?? null,
      supportsJsonMode: p.supportsJsonMode,
      ...(p.newApiKey.trim() ? { newApiKey: p.newApiKey.trim() } : {}),
    })),
    watchDirs: d.watchDirs,
    readOnly: d.readOnly,
  };
}

/** Provider edits and their chat/Wiki purposes are one explicit save. */
export function settingsDraftChanged(draft: Draft, baseline: SettingsDTO): boolean {
  const comparable = (value: Draft) => ({ ...toPayload(value), expectedRevision: '' });
  return JSON.stringify(comparable(draft)) !== JSON.stringify(comparable(toDraft(baseline)));
}

export function refreshSettingsDraft(draft: Draft | null, baseline: SettingsDTO | null, incoming: SettingsDTO): Draft {
  return draft && baseline && settingsDraftChanged(draft, baseline) ? draft : toDraft(incoming);
}

export function sameSettingsDraft(a: Draft, b: Draft): boolean {
  return JSON.stringify(toPayload(a)) === JSON.stringify(toPayload(b));
}

export function visualTarget(d: Draft) {
  const name = d.visualParsing?.provider || d.hydrationProvider.trim() || d.activeProvider.trim();
  const provider = d.providers.find(p => p.kind === 'openai' && p.name.trim() === name);
  if (!provider?.model.trim() || !name) return;
  try {
    const url = new URL(provider.baseURL.trim());
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return;
    return { baseURL: provider.baseURL.trim(), model: provider.model.trim() };
  } catch { return; }
}

export function requiresVisualConsent(d: Draft) {
  const target = visualTarget(d);
  return !!d.visualParsing && (!target || target.baseURL !== d.visualParsing.baseURL || target.model !== d.visualParsing.model);
}
