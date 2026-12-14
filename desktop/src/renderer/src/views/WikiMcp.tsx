import React from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { WikiMcpStatus } from '../../../shared/protocol';
import { bridge } from '../bridge';
import skill from '../assets/pith/SKILL.md?raw';

function CopyBlock({ value }: { value: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return <div className="wiki-mcp-copy">
    <code>{value}</code>
    <button className="ig-button" type="button" onClick={() => { window.pith.copyText(value); setCopied(true); }}>
      {copied ? <Check size={14}/> : <Copy size={14}/>}
      <span aria-live="polite">{t(copied ? 'wikiMcp.copied' : 'wikiMcp.copy')}</span>
    </button>
  </div>;
}

function downloadSkill() {
  const url = URL.createObjectURL(new Blob([skill], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'SKILL.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function WikiMcp() {
  const { t } = useTranslation();
  const [status, setStatus] = React.useState<WikiMcpStatus>();
  const [client, setClient] = React.useState<'Codex' | 'Claude Code' | 'Cursor'>('Codex');
  React.useEffect(() => {
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      setStatus(undefined);
      void bridge.request<WikiMcpStatus>({ kind: 'wikiMcp.status' }).then(
        next => { if (generation === current) setStatus(next); },
        () => { if (generation === current) setStatus({ state: 'unavailable' }); },
      );
    };
    const unsubscribe = bridge.onEvent(event => {
      if (event.kind === 'engine.ready') refresh();
      if (event.kind === 'engine.disconnected') { generation++; setStatus({ state: 'unavailable' }); }
    });
    refresh();
    return () => { generation++; unsubscribe(); };
  }, []);
  const url = status?.state === 'running' ? status.url : undefined;
  const config = client === 'Codex' ? `codex mcp add pith --url ${url}`
    : client === 'Claude Code' ? `claude mcp add --transport http --scope user pith ${url}`
    : JSON.stringify({ mcpServers: { pith: { url } } }, null, 2);
  return <div className="wiki-mcp">
    <div role="status" className="wiki-mcp-state" data-state={status?.state}>
      {t(`wikiMcp.${status?.state ?? 'checking'}`)}
    </div>
    {url && <>
      <p>{t('wikiMcp.privacy')}</p>
      <CopyBlock value={url}/>
      <div className="ig-tabs" role="group" aria-label={t('wikiMcp.client')}>
        {(['Codex', 'Claude Code', 'Cursor'] as const).map(name =>
          <button key={name} type="button" aria-pressed={client === name} onClick={() => setClient(name)}>{name}</button>)}
      </div>
      <p>{t(client === 'Cursor' ? 'wikiMcp.json' : 'wikiMcp.command')}</p>
      <CopyBlock key={client} value={config}/>
      <strong>{t('wikiMcp.try')}</strong>
      <CopyBlock value={t('wikiMcp.prompt')}/>
      <div className="ig-inline"><strong>{t('wikiMcp.skill')}</strong>
        <button type="button" className="ig-button" onClick={downloadSkill}><Download size={14}/>SKILL.md</button>
      </div>
      <p>{t('wikiMcp.skillHint')}</p>
    </>}
  </div>;
}
