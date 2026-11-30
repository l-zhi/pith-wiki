import React from 'react';
import { useTranslation } from 'react-i18next';
import { bridge } from '../bridge';
import { Button, Select } from '../ds';
import type { ProviderProbeDraftDTO, ProviderProbeResultDTO } from '../../../shared/protocol';

export function ProviderDiagnostics({ draft, revision, disabled, onModel }: {
  draft: ProviderProbeDraftDTO; revision: string; disabled: boolean; onModel: (model: string) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = React.useState(false), [error, setError] = React.useState('');
  const [tested, setTested] = React.useState(false);
  const [catalog, setCatalog] = React.useState<Extract<ProviderProbeResultDTO, { kind: 'models' }> | null>(null);
  const live = React.useRef(true), operation = React.useRef<string | null>(null);
  const cleanup = React.useRef<Promise<unknown> | null>(null);
  const connection = JSON.stringify([revision, draft.providerName, draft.baseURL, draft.newApiKey]);
  const signature = JSON.stringify([connection, draft.model, draft.supportsJsonMode]);
  const current = React.useRef(signature); current.current = signature;
  const describe = (value: unknown) => {
    const code = value instanceof Error ? /Provider probe ([a-z_]+)/.exec(value.message)?.[1] : undefined;
    return t(`providerProbe.errors.${code ?? 'network'}`, { defaultValue: t('providerProbe.errors.network') });
  };
  const cancel = () => {
    if (cleanup.current) return cleanup.current;
    const id = operation.current; if (!id) return Promise.resolve();
    operation.current = null;
    cleanup.current = bridge.request({ kind: 'settings.cancelProviderProbe', operationId: id })
      .catch(e => { if (live.current) setError(describe(e)); })
      .finally(() => { cleanup.current = null; });
    return cleanup.current;
  };
  React.useEffect(() => { live.current = true; return () => { live.current = false; void cancel(); }; }, []);
  React.useEffect(() => { setCatalog(null); }, [connection]);
  React.useEffect(() => { setTested(false); setError(''); void cancel(); }, [signature]);
  const run = async (action: 'models' | 'test') => {
    if (busy || cleanup.current || operation.current || disabled) return;
    const id = crypto.randomUUID(), started = signature;
    operation.current = id; setBusy(true); setError(''); setTested(false);
    try {
      const result = await bridge.request<ProviderProbeResultDTO>({ kind: 'settings.probeProvider', operationId: id,
        expectedRevision: revision, action, draft }, { timeoutMs: 30000 });
      if (!live.current || current.current !== started || operation.current !== id) return;
      if (result.kind === 'models') setCatalog(result); else setTested(true);
    } catch (e) {
      if (live.current && current.current === started && operation.current === id) setError(describe(e));
    } finally {
      await cleanup.current;
      if (operation.current === id) operation.current = null;
      if (live.current) setBusy(false);
    }
  };
  return <div className="provider-diagnostics" style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <Button size="sm" variant="ghost" disabled={disabled || busy || !draft.baseURL.trim()} onClick={() => void run('models')}>{t('providerProbe.models')}</Button>
      <Button size="sm" variant="ghost" disabled={disabled || busy || !draft.baseURL.trim() || !draft.model.trim()} onClick={() => void run('test')}>{t('providerProbe.test')}</Button>
      {busy && <Button size="sm" variant="ghost" onClick={() => void cancel()}>{t('providerProbe.cancel')}</Button>}
    </div>
    <small style={{ color: 'var(--text-secondary)' }}>{t('providerProbe.hint')}</small>
    {busy && <p role="status">{t('providerProbe.working')}</p>}
    {tested && <p role="status">{t('providerProbe.passed')}</p>}
    {catalog && <>
      {catalog.models.length ? <Select aria-label={t('providerProbe.choose')} value="" disabled={disabled || busy}
        options={[{ value: '', label: t('providerProbe.choose') }, ...catalog.models.map(id => ({ value: id, label: id }))]}
        onChange={value => { if (value) onModel(value); }}/> : <p role="status">{t('providerProbe.empty')}</p>}
      {catalog.truncated && <small>{t('providerProbe.truncated')}</small>}
    </>}
    {error && <p role="alert" style={{ color: 'var(--status-dead)' }}>{error}</p>}
  </div>;
}
