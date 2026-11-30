import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card } from '../ds';
import type { AppUpdateAction, AppUpdateState } from '../../../shared/updates';

export function Updates({ installation = false }: { installation?: boolean }) {
  const { t } = useTranslation();
  const [state, setState] = React.useState<AppUpdateState | null>(null);
  const [requesting, setRequesting] = React.useState(false); const [error, setError] = React.useState(false);
  const live = React.useRef(true);
  const dialog = React.useRef<HTMLDialogElement>(null);
  const apply = (value: AppUpdateState) => {
    if (live.current) setState(old => old && old.sequence > value.sequence ? old : value);
  };
  const action = async (value: AppUpdateAction) => {
    setRequesting(true); setError(false);
    try { apply(await window.pith.updateAction(value)); }
    catch { if (live.current) setError(true); }
    finally { if (live.current) setRequesting(false); }
  };
  React.useEffect(() => {
    live.current = true; const off = window.pith.onUpdate(apply); void action('status');
    return () => { live.current = false; off(); };
  }, []);
  const installing = !!state && ['preparing', 'review_backup', 'staging', 'installing', 'recovery'].includes(state.phase);
  React.useEffect(() => {
    const node = dialog.current;
    if (installation && installing && node && !node.open) node.showModal();
    return () => {
      if (node?.open) {
        node.close();
        // The initiating button is recreated when preparation returns to downloaded.
        document.getElementById('install-update')?.focus();
      }
    };
  }, [installation, installing]);
  const busy = requesting || installing || state && ['checking', 'downloading', 'cancelling'].includes(state.phase);
  const content = <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
    <span className="pith-eyebrow">{t('updates.title')}</span>
    <Card padding="20px">
      <p style={{ marginTop: 0, fontWeight: 600 }}>pith {state?.currentVersion ?? '…'}{state?.version ? ` → ${state.version}` : ''}</p>
      <p role="status" style={{ fontSize: 14 }}>{state ? t(`updates.phase.${state.phase}`) : t('updates.loading')}</p>
      {state?.unavailableReason && <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>{t(`updates.unavailable.${state.unavailableReason}`)}</p>}
      {state?.phase === 'downloading' && <progress style={{ width: '100%' }} max={100} value={state.progress?.percent} aria-label={t('updates.progress')}/>}
      {state?.progress && state.phase === 'downloading' && <p style={{ fontSize: 13 }}>{Math.floor(state.progress.percent)}% · {(state.progress.transferred / 1024 / 1024).toFixed(1)} / {(state.progress.total / 1024 / 1024).toFixed(1)} MB</p>}
      {state?.checkedAt && <p style={{ color: 'var(--text-tertiary)', fontSize: 12 }}>{t('updates.checkedAt', { time: new Date(state.checkedAt).toLocaleString() })}</p>}
      {state?.releaseNotes && <details><summary>{t('updates.notes')}</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit', fontSize: 13, lineHeight: 1.7 }}>{state.releaseNotes}</pre></details>}
      {state?.error && <p role="alert" style={{ color: 'var(--status-dead)' }}>{t(`updates.error.${state.error}`)}</p>}
      {state?.backupDirectory && <p style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{t('updates.backup', { path: state.backupDirectory })}</p>}
      {!!state?.backupWarnings?.length && <details open={state.phase === 'review_backup'}><summary>{t('updates.backupWarnings')}</summary>
        <ul style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{state.backupWarnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      </details>}
      {state?.phase === 'downloaded' && <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{t('updates.installHint')}</p>}
      {error && <p role="alert">{t('updates.error.unavailable')}</p>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
        {state && !installing && !['unsupported', 'downloaded'].includes(state.phase) && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void action('check')}>{t('updates.check')}</Button>}
        {state?.version && ['available', 'error'].includes(state.phase) && <Button size="sm" disabled={!!busy} onClick={() => void action('download')}>{t('updates.download')}</Button>}
        {state?.phase === 'downloading' && <Button size="sm" variant="ghost" disabled={requesting} onClick={() => void action('cancel')}>{t('updates.cancel')}</Button>}
        {state?.phase === 'downloaded' && <Button id={installation ? undefined : 'install-update'} size="sm" disabled={!!busy} onClick={() => void action('install')}>{t('updates.install')}</Button>}
        {state?.phase === 'review_backup' && <Button size="sm" disabled={requesting} onClick={() => void action('install')}>{t('updates.continueInstall')}</Button>}
        {state && ['preparing', 'review_backup'].includes(state.phase) && <Button size="sm" variant="ghost" disabled={requesting} onClick={() => void action('cancel')}>{t('updates.cancelPreparation')}</Button>}
        {state?.phase === 'recovery' && <Button size="sm" disabled={requesting} onClick={() => void action('exit')}>{t('updates.exit')}</Button>}
        {error && <Button size="sm" variant="ghost" disabled={requesting} onClick={() => void action('status')}>{t('updates.refresh')}</Button>}
      </div>
    </Card>
  </section>;
  if (!installation) return content;
  return <dialog ref={dialog} aria-label={t('updates.title')} onCancel={event => event.preventDefault()}
    style={{ width: 'min(560px, calc(100vw - 48px))', maxHeight: '80vh', overflow: 'auto', padding: 20, border: '1px solid var(--separator)', borderRadius: 16,
      color: 'var(--text-primary)', background: 'var(--surface-window)' }}>{content}</dialog>;
}
