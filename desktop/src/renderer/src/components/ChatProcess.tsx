import React from 'react';
import { AlertTriangle, Check, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toolFailureHintKey, toolLabelKey, type ToolItem } from '../chatProcess';
import '../theme/chat-process.css';

export function ChatProcess({ items }: { items: ToolItem[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const failures = items.filter(item => item.ok === false).length;
  const id = React.useId();
  return <section className="chat-process">
    <button type="button" className="chat-process-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <ChevronRight size={13} className={open ? 'expanded' : ''}/>
      {failures > 0 && <AlertTriangle size={13} className="chat-process-failed"/>}
      <span>{t('chat.processSummary', { count: items.length })}</span>
      {failures > 0 && <span className="chat-process-failed">{t('chat.processFailures', { count: failures })}</span>}
    </button>
    <div id={id} hidden={!open}>{open && <ol className="chat-process-steps">
      {items.map(item => <ProcessStep key={item.id} item={item}/>)}</ol>}</div>
  </section>;
}

function ProcessStep({ item }: { item: ToolItem }) {
  const { t } = useTranslation();
  const [technical, setTechnical] = React.useState(false);
  const failureHint = toolFailureHintKey(item);
  return <li>
    <div className="chat-process-step">
      {item.ok === true ? <Check size={13}/> : item.ok === false ? <AlertTriangle size={13} className="chat-process-failed"/> : <span className="chat-process-marker"/>}
      <span>{t(`chat.processLabels.${toolLabelKey(item)}`)}</span>
      <small className={item.ok === false ? 'chat-process-failed' : ''}>{t(item.ok === true ? 'chat.processDone' : item.ok === false ? 'chat.processFailed' : 'chat.processRecorded')}</small>
    </div>
    {failureHint && <p className="chat-process-hint">{t(`chat.processFailureHints.${failureHint}`)}</p>}
    <details className="chat-process-technical" onToggle={event => setTechnical(event.currentTarget.open)}>
      <summary>{t('chat.processTechnical')}</summary>
      {technical && <><div>{item.name}</div><pre>{item.argsPreview}</pre><pre>{item.preview || t('chat.emptyResult')}</pre></>}
    </details>
  </li>;
}
