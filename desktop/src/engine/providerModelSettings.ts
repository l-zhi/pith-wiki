import { ProviderSchema } from '@core/config.js';
import type { SettingsSaveDTO } from '../shared/protocol.js';

/** Preserve unedited fields, explicitly clear defaults, and validate before writing. */
export function applyProviderModelSettings(
  existing: Record<string, unknown>,
  update: Pick<
    SettingsSaveDTO['providers'][number],
    'kind' | 'model' | 'reasoningEffort' | 'verbosity'
  >,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...existing,
    kind: update.kind,
    model: update.model.trim(),
  };
  for (const key of ['reasoningEffort', 'verbosity'] as const) {
    if (update[key] === null) delete next[key];
    else if (update[key] !== undefined) next[key] = update[key];
  }
  ProviderSchema.parse(next);
  return next;
}
