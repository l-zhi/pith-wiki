import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderDTO } from '../../../shared/protocol';
import { Input } from '../ds';

export function ProviderModelFields({ provider, onChange, disabled }: {
  provider: Pick<ProviderDTO, 'model'>;
  onChange: (fields: Pick<ProviderDTO, 'model'>) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
      <span className="pith-eyebrow">{t('settings.model')}</span>
      <Input aria-label={t('settings.modelId')} disabled={disabled} value={provider.model}
        placeholder={t('settings.modelId')} onChange={e => onChange({ model: e.target.value })}/>
    </label>
    <p style={{ margin: 0, fontSize: 'var(--text-caption)', lineHeight: 1.6, color: 'var(--text-tertiary)' }}>
      {t('settings.apiModelHint')}
    </p>
  </div>;
}
