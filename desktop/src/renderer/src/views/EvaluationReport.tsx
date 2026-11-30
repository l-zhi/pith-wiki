import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card } from '../ds';
import { maxReportBytes, readEvaluationReport } from './readEvaluationReport';

/** Explicit local file selection only; reports are neither uploaded nor persisted. */
export function EvaluationReport() {
  const { t } = useTranslation();
  const input = React.useRef<HTMLInputElement>(null);
  const generation = React.useRef(0);
  const [report, setReport] = React.useState<ReturnType<typeof readEvaluationReport> | null>(null);
  const [name, setName] = React.useState('');
  const [error, setError] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => () => { generation.current++; }, []);
  const load = async (file: File) => {
    const current = ++generation.current;
    setBusy(true); setReport(null); setError(false); setName('');
    try {
      if (file.size > maxReportBytes) throw new Error('Report too large');
      const next = readEvaluationReport(await file.text());
      if (generation.current === current) { setReport(next); setName(file.name); }
    } catch { if (generation.current === current) setError(true); }
    finally { if (generation.current === current) setBusy(false); }
  };
  return <section className="evaluation-report" aria-label={t('evaluation.title')}><Card style={{ marginTop: 12 }}>
    <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>{t('evaluation.title')}</h2>
    <p style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)' }}>{t('evaluation.description')}</p>
    <input ref={input} type="file" accept=".json,application/json" hidden aria-label={t('evaluation.choose')}
      onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void load(file); }} />
    <Button size="sm" variant="secondary" disabled={busy} onClick={() => input.current?.click()}>{t(busy ? 'evaluation.loading' : 'evaluation.choose')}</Button>
    {error && <p role="alert">{t('evaluation.invalid')}</p>}
    <div role="status" aria-live="polite" style={{ fontSize: 13, lineHeight: 1.7, overflowWrap: 'anywhere' }}>
      {!report && !busy && !error && <p>{t('evaluation.empty')}</p>}
      {report && <>
        <p><strong>{t(`evaluation.kinds.${report.kind}`)}</strong> · {t(`evaluation.statuses.${report.status}`)}</p>
        <p>{name} · {new Date(report.finishedAt).toLocaleString()}</p>
        <p>{t('evaluation.count', { passed: report.passed, total: report.total })}</p>
        {report.model && <p>{t('evaluation.model')}: {report.model}</p>}
        {report.kind !== 'contracts' && <p>Recall@5: {report.recall === null ? t('evaluation.unknown') : `${(report.recall * 100).toFixed(1)}%`} · P95: {report.p95 === null ? t('evaluation.unknown') : `${Math.round(report.p95)} ms`}</p>}
        <p>{t('evaluation.requests', { count: report.requests })} · {t('evaluation.costUnknown')}</p>
        {report.usage && <p>{t('evaluation.tokens', report.usage)}</p>}
        <p style={{ color: 'var(--text-secondary)' }}>{t('evaluation.reportOnly')}</p>
        <details><summary>{t('evaluation.fingerprints')}</summary>
          <p>{t('evaluation.dataset')}: <code>{report.datasetSha256}</code></p>
          <p>{t('evaluation.code')}: <code>{report.codeSha256}</code></p>
        </details>
      </>}
    </div>
  </Card></section>;
}
