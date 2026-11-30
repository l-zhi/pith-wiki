import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card } from '../ds';
import { useMaintenance } from '../maintenanceStore';

function newCopyPath(parent: string, label: string): string {
  return `${parent.replace(/[\\/]$/, '')}/pith-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
}
function size(bytes: number): string {
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/** Advanced tools stay folded; only actual filesystem results are shown. */
export function Maintenance({ disabled = false, unsaved = false }: { disabled?: boolean; unsaved?: boolean }) {
  const { t } = useTranslation();
  const state = useMaintenance();
  const [picking, setPicking] = React.useState(false);
  const [pickerError, setPickerError] = React.useState<string | null>(null);
  const busy = ['running', 'stopping', 'unknown'].includes(state.status);
  const blocked = disabled || picking || busy;
  const select = async (action: 'backup' | 'restoreCopy') => {
    setPicking(true); setPickerError(null);
    try {
      const directory = await window.pith.pickFolder(t(action === 'backup' ? 'maintenance.chooseDestination' : 'maintenance.chooseBackup'));
      if (!directory) return;
      if (action === 'backup') await state.run({ kind: 'maintenance.backup', destination: newCopyPath(directory, 'backup') });
      else {
        const parent = await window.pith.pickFolder(t('maintenance.chooseDestination'));
        if (parent) await state.run({ kind: 'maintenance.restoreCopy', directory, destination: newCopyPath(parent, 'recovery') });
      }
    } catch (error) { setPickerError((error as Error).message); }
    finally { setPicking(false); }
  };
  const inspection = state.result?.inspection;
  const recovery = state.result?.recovery;
  const sourcePreview = state.result?.sourcePreview;
  const files = inspection?.roots.reduce((sum, root) => sum + root.files, 0) ?? state.result?.files;
  const bytes = inspection?.roots.reduce((sum, root) => sum + root.bytes, 0) ?? state.result?.bytes;
  return <details>
    <summary style={{ cursor: 'pointer', fontSize: 14, fontWeight: 600 }}>{t('maintenance.advanced')}</summary>
    <Card style={{ marginTop: 12 }}>
      <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>{t('maintenance.title')}</h2>
      <p style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)' }}>{t('maintenance.description')}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button size="sm" variant="secondary" disabled={blocked} onClick={() => void state.run({ kind: 'maintenance.inspect' })}>{t('maintenance.inspect')}</Button>
        <Button size="sm" variant="secondary" disabled={blocked || unsaved} onClick={() => void select('backup')}>{t('maintenance.backup')}</Button>
        <Button size="sm" variant="secondary" disabled={blocked} onClick={() => void select('restoreCopy')}>{t('maintenance.restoreCopy')}</Button>
      </div>
      <p style={{ fontSize: 12, lineHeight: 1.7, color: 'var(--text-tertiary)' }}>{unsaved ? t('maintenance.saveFirst') : t('maintenance.destinationHint')}</p>
      {state.status !== 'idle' && <div role="status" aria-live="polite" style={{ fontSize: 13, lineHeight: 1.7, overflowWrap: 'anywhere' }}>
        {state.status === 'running' && t(`maintenance.phases.${state.phase}`)}
        {state.status === 'stopping' && t('maintenance.stopping')}
        {state.status === 'cancelled' && t('maintenance.cancelled')}
        {state.status === 'unknown' && t('maintenance.unknown')}
        {state.status === 'success' && state.action && <>
          <strong>{state.result?.warnings?.length || recovery?.unavailableCaches ? t('maintenance.reviewCaches') : t(`maintenance.completed.${state.action}`)}</strong>
          {!!state.result?.warnings?.length && <details><summary>{t('maintenance.cacheWarnings', { count: state.result.warnings.length })}</summary><ul style={{ paddingLeft: 20 }}>{state.result.warnings.map((warning, i) => <li key={i}>{warning.path}: {warning.message}</li>)}</ul></details>}
          {files !== undefined && <p>{t('maintenance.count', { files, size: size(bytes ?? 0) })}</p>}
          {state.result?.directory && <p>{state.result.directory}</p>}
          {recovery && <details style={{ marginTop: 8 }}>
            <summary>{t('maintenance.recoveryMap')}</summary>
            <p>{t('maintenance.recoveryHint')}</p>
            <ul style={{ paddingLeft: 20 }}>{recovery.roots.map(root => <li key={root.source} style={{ marginBottom: 8 }}>
              <div>{root.source}</div>
              <div>{root.copyPath ? `→ ${root.copyPath}` : t('maintenance.notSaved')}</div>
              {root.copyPath && <div style={{ color: 'var(--text-secondary)' }}>{t('maintenance.count', { files: root.files, size: size(root.bytes) })}</div>}
            </li>)}</ul>
            {recovery.roots.length < recovery.rootCount && <p>{t('maintenance.previewLimit', { shown: recovery.roots.length, total: recovery.rootCount })}</p>}
            <details><summary>{t('maintenance.configurationPaths')}</summary>
              <p>{t('maintenance.configurationHint')}</p>
              <p>{recovery.configuration.coverage === 'unknown' ? t('maintenance.unknownConfiguration')
                : t('maintenance.configurationCoverage', { total: recovery.configuration.bindingCount, copied: recovery.configuration.copiedCount })}</p>
              {recovery.configuration.digestCollection && <p>{t('maintenance.outputCollection', { name: recovery.configuration.digestCollection })}</p>}
              <ul style={{ paddingLeft: 20 }}>{recovery.configuration.bindings.map(binding => <li key={binding.field} style={{ marginBottom: 8 }}>
                <strong>{binding.field}</strong>
                <div>{binding.source}</div>
                <div>→ {binding.copyPath ?? t(`maintenance.configurationStatus.${binding.status}`)}</div>
              </li>)}</ul>
              {recovery.configuration.bindings.length < recovery.configuration.bindingCount && <p>{t('maintenance.previewLimit', {
                shown: recovery.configuration.bindings.length, total: recovery.configuration.bindingCount })}</p>}
            </details>
            <p>{recovery.referenceCoverage === 'unknown' ? t('maintenance.unknownReferences')
              : t('maintenance.cacheCoverage', { total: recovery.cacheCount, available: recovery.availableCaches, unavailable: recovery.unavailableCaches })}</p>
            {recovery.caches.length > 0 && <details><summary>{t('maintenance.cachePaths')}</summary>
              <ul style={{ paddingLeft: 20 }}>{recovery.caches.map((ref, i) => <li key={i} style={{ marginBottom: 8 }}>
                <div>{ref.wikiPath}</div>
                <div>{ref.cachePath} → {ref.cacheCopyPath ?? t(`maintenance.cacheStatus.${ref.status}`)}</div>
                {!ref.wikiCopyPath && <div>{t('maintenance.wikiNotSaved')}</div>}
                {ref.status === 'available' && state.result?.directory && <Button size="sm" variant="ghost" disabled={blocked}
                  onClick={() => void state.run({ kind: 'maintenance.readSource', directory: state.result!.directory!, wikiPath: ref.wikiPath })}>
                  {t('maintenance.readSource')}
                </Button>}
              </li>)}</ul>
              {recovery.caches.length < recovery.cacheCount && <p>{t('maintenance.previewLimit', { shown: recovery.caches.length, total: recovery.cacheCount })}</p>}
            </details>}
          </details>}
          {sourcePreview && <section aria-label={t('maintenance.sourcePreview')} style={{ marginTop: 12 }}>
            <strong>{sourcePreview.title}</strong>
            <p>{t('maintenance.sourcePreviewHint')}</p>
            <div style={{ color: 'var(--text-secondary)' }}>{sourcePreview.copyPath ?? sourcePreview.cachePath}</div>
            {sourcePreview.available ? <>
              {sourcePreview.truncated && <p>{t('maintenance.sourceTruncated')}</p>}
              <pre tabIndex={0} style={{ margin: '8px 0', padding: 12, maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere', fontFamily: 'inherit', fontSize: 14, lineHeight: 1.7, background: 'var(--surface-sunken)' }}>{sourcePreview.text}</pre>
            </> : <p>{sourcePreview.reason}</p>}
          </section>}
          {inspection && inspection.issues.length > 0 && <p>{t('maintenance.issues', { count: inspection.issues.length })}</p>}
          {inspection && <details style={{ marginTop: 8 }}><summary>{t('maintenance.details')}</summary>
            <ul style={{ paddingLeft: 20 }}>{inspection.roots.map(root => <li key={root.source}>
              {root.source} — {root.missing ? t('maintenance.missing') : t('maintenance.count', { files: root.files, size: size(root.bytes) })}
            </li>)}</ul>
            {inspection.issues.length > 0 && <><p>{t('maintenance.issues', { count: inspection.issues.length })}</p>
              <ul style={{ paddingLeft: 20 }}>{inspection.issues.map((issue, i) => <li key={i}>{issue.path}: {issue.message}</li>)}</ul></>}
          </details>}
        </>}
      </div>}
      {(state.error || pickerError) && <p role="alert" style={{ color: 'var(--status-dead)', fontSize: 13, overflowWrap: 'anywhere' }}>{pickerError ?? state.error}</p>}
      {state.status === 'unknown' && <Button size="sm" variant="ghost" onClick={() => void state.refresh()}>{t('maintenance.refresh')}</Button>}
      {['running', 'unknown'].includes(state.status) && <Button size="sm" variant="ghost" onClick={() => void state.cancel()}>{t('maintenance.stop')}</Button>}
    </Card>
  </details>;
}
