import { describe, expect, it } from 'vitest';
import { ProviderSchema } from '../../src/config.js';
import {
  applyProviderModelSettings,
} from '../src/engine/providerModelSettings.js';

describe('provider model settings', () => {
  it('round-trips model overrides, preserves unmanaged fields, and clears defaults', () => {
    const old = {
      kind: 'codex',
      model: 'old-model',
      binary: '/custom/codex',
      apiKeyEnv: 'KEY',
      custom: true,
    };
    const saved = applyProviderModelSettings(old, {
      kind: 'codex',
      model: ' custom-model ',
      reasoningEffort: 'high',
      verbosity: 'low',
    });
    const parsed = ProviderSchema.parse(JSON.parse(JSON.stringify(saved)));
    expect(parsed).toMatchObject({
      model: 'custom-model',
      reasoningEffort: 'high',
      verbosity: 'low',
      binary: '/custom/codex',
    });
    expect(saved.custom).toBe(true);
    const cleared = applyProviderModelSettings(saved, {
      kind: 'codex',
      model: 'default',
      reasoningEffort: null,
      verbosity: null,
    });
    expect(cleared).not.toHaveProperty('reasoningEffort');
    expect(cleared).not.toHaveProperty('verbosity');
    expect(cleared.apiKeyEnv).toBe('KEY');
    expect(applyProviderModelSettings(saved, { kind: 'codex', model: 'another' })).toMatchObject({
      reasoningEffort: 'high',
      verbosity: 'low',
    });
  });

  it('rejects unsupported provider settings before writing', () => {
    expect(() =>
      applyProviderModelSettings(
        {},
        { kind: 'claude-code', model: 'sonnet', reasoningEffort: 'ultra' },
      ),
    ).toThrow(/reasoningEffort/);
    expect(() =>
      applyProviderModelSettings({}, { kind: 'pi', model: 'default', verbosity: 'high' }),
    ).toThrow(/verbosity/);
    expect(() =>
      applyProviderModelSettings({}, { kind: 'codex', model: 'x', reasoningEffort: 'typo' }),
    ).toThrow();
    expect(() => applyProviderModelSettings({}, { kind: 'codex', model: '  ' })).toThrow();
  });

});
