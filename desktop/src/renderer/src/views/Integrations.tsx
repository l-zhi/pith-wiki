import { WikiMcp } from './WikiMcp';
import React from 'react';
import { Blocks, Plug, Plus, X } from 'lucide-react';
import feishuLogo from '../assets/brands/feishu.png?url';
import wereadLogo from '../assets/brands/weread.png?url';
import { useTranslation } from 'react-i18next';
import type { EngineRequest, McpDraftDTO, McpListDTO, McpInspectionDTO, McpEditDTO, McpServiceDTO, McpTestDTO, WeReadStatusDTO, LarkConnectionDTO } from '../../../shared/protocol';
import { bridge } from '../bridge';
import { useStore } from '../store';
import { Skills } from './Skills';
import { WeRead } from './WeRead';
import { Lark } from './Lark';

function Button({ primary, className = '', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button type="button" {...props} className={`ig-button${primary ? ' primary' : ''} ${className}`} />;
}
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="ig-field"><span>{label}</span>{children}</label>;
}
function Modal({ title, children, close, busy = false }: { title: string; children: React.ReactNode; close: () => void; busy?: boolean }) {
  const { t } = useTranslation(); const ref = React.useRef<HTMLDialogElement>(null);
  const titleId = React.useId();
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const node = ref.current!; node.showModal();
    return () => { node.close(); previous?.focus(); };
  }, []);
  return <dialog ref={ref} className="ig-dialog" aria-labelledby={titleId} onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header><h2 id={titleId}>{title}</h2><button className="ig-close" disabled={busy} aria-label={t('integrations.close')} onClick={close}><X size={18}/></button></header>
    {children}
  </dialog>;
}

function useErrorText() {
  const { t } = useTranslation();
  return (error: unknown) => {
    const code = error instanceof Error ? /MCP ([a-z_]+)/.exec(error.message)?.[1] : undefined;
    const configCode = (['configuration_json', 'configuration_size', 'configuration_wrapper', 'configuration_service',
      'configuration_fields', 'configuration_transport', 'configuration_variables', 'configuration_missing_variable', 'configuration_local',
      'configuration_url', 'configuration_headers'] as const).find(value => value === code);
    if (configCode) return t(`integrations.${configCode}`);
    if (code === 'edit_single') return t('integrations.editSingle');
    if (code === 'config_changed') return t('integrations.configChanged');
    if (code === 'test_expired' || code === 'retest_required' || code === 'catalog_changed') return t('integrations.retest');
    if (code === 'duplicate_name') return t('integrations.duplicate');
    if (code === 'permission_denied') return t('integrations.needTrust');
    if (code === 'configuration') return t('integrations.badConfig');
    if (code === 'invalid_schema') return t('integrations.badSchema');
    if (code === 'cancelled') return t('integrations.cancelled');
    if (code === 'oauth_unsupported') return t('integrations.oauthUnsupported');
    if (code === 'oauth_denied') return t('integrations.oauthDenied');
    if (code === 'oauth_required') return t('integrations.oauthRequired');
    if (code === 'oauth_failed') return t('integrations.oauthFailed');
    return t('integrations.failed');
  };
}

export function Integrations() {
  const { t } = useTranslation(); const errorText = useErrorText();
  const [tab, setTab] = React.useState<'connections' | 'skills' | 'wikiMcp'>('connections');
  const [list, setList] = React.useState<McpListDTO | null>(null);
  const [weread, setWeRead] = React.useState<WeReadStatusDTO | null>(null);
  const [lark, setLark] = React.useState<LarkConnectionDTO | null>(null);
  const [modal, setModal] = React.useState<{ kind: 'setup' | 'manage'; service?: McpServiceDTO } | { kind: 'lark' | 'weread' } | null>(null);
  const [error, setError] = React.useState(''); const [loading, setLoading] = React.useState(false);
  const generation = React.useRef(0); const alive = React.useRef(true);
  const load = React.useCallback(async () => {
    const current = ++generation.current; setLoading(true);
    void bridge.request<WeReadStatusDTO>({ kind: 'weread.status' }).then(next => { if (alive.current && generation.current === current) setWeRead(next); }, () => { if (alive.current && generation.current === current) setWeRead(null); });
    void bridge.request<LarkConnectionDTO>({ kind: 'lark.status' }).then(next => { if (alive.current && generation.current === current) setLark(next); }, () => { if (alive.current && generation.current === current) setLark(null); });
    try {
      const result = await bridge.request<McpListDTO>({ kind: 'mcp.list' });
      if (alive.current && generation.current === current) { setList(result); setError(''); }
    } catch (e) { if (alive.current && generation.current === current) { setList(null); setError(errorText(e)); } }
    finally { if (alive.current && generation.current === current) setLoading(false); }
  }, [t]);
  React.useEffect(() => {
    alive.current = true; void load(); void useStore.getState().loadSkills();
    const unsubscribe = bridge.onEvent(event => {
      if (event.kind === 'engine.ready') { setModal(null); void load(); }
      if (event.kind === 'engine.disconnected') { ++generation.current; setList(null); setModal(null); setLoading(false); setError(t('integrations.failed')); }
    });
    return () => { alive.current = false; ++generation.current; unsubscribe(); };
  }, [load]);
  const close = () => { setModal(null); void load(); };
  return <section className="ig-hub">
    <header className="ig-toolbar titlebar-drag"><Blocks size={17}/><strong>{t('integrations.title')}</strong>
      <div className="ig-tabs"><button aria-pressed={tab === 'connections'} onClick={() => setTab('connections')}>{t('integrations.connections')}</button>
        <button aria-pressed={tab === 'skills'} onClick={() => setTab('skills')}>{t('integrations.skills')}</button>
        <button aria-pressed={tab === 'wikiMcp'} onClick={() => setTab('wikiMcp')}>{t('wikiMcp.title')}</button></div></header>
    <div className="ig-scroll"><div className="ig-content">
      {tab === 'wikiMcp' ? <><div className="ig-page-heading"><h1>{t('wikiMcp.title')}</h1></div><WikiMcp/></> : tab === 'skills' ? <><h1>{t('integrations.skills')}</h1><Skills section="skills" /></> : <>
        <div className="ig-page-heading"><div><h1>{t('integrations.heading')}</h1><p>{t('integrations.subtitle')}</p></div></div>
        <section><h2 className="ig-section-title">{t('integrations.common')}</h2><div className="ig-services">
          {(['lark', 'weread'] as const).map(kind => {
            return <div className="ig-service" key={kind}><span className="ig-service-icon ig-brand-icon"><img src={kind === 'lark' ? feishuLogo : wereadLogo} alt="" draggable={false}/></span>
              <div className="ig-service-copy"><strong>{t(`integrations.${kind}`)}</strong><p>{t(`integrations.${kind}Description`)}</p></div>
              {kind === 'weread' && weread && <span className="ig-status">{t(`weread.state.${weread.status}`)}</span>}
              {kind === 'lark' && lark && <span className="ig-status">{t(`lark.state.${lark.status}`)}</span>}
              <Button onClick={() => setModal({ kind })}>{t('integrations.configure')}</Button></div>;
          })}
        </div></section>
        <section><h2 className="ig-section-title">{t('integrations.mcp')}<span>{list?.services.length ?? '—'}</span>
          <Button disabled={loading} onClick={() => void load()}>{t('integrations.refresh')}</Button><Button className="ig-add-mcp" disabled={!list} onClick={() => setModal({ kind: 'setup' })}><Plus size={15}/>{t('integrations.add')}</Button></h2>
          {error && <p className="ig-error" role="alert">{error}</p>}
          {loading && <p role="status">{t('integrations.loading')}</p>}
          <div className="ig-services">{list?.services.map(service => <div key={service.id} className="ig-service">
            <span className="ig-service-icon"><Plug size={21}/></span><div className="ig-service-copy"><strong>{service.name}</strong>
              <p>{service.transport} · {service.address}</p><small>{t('integrations.toolCount', { count: service.toolCount })}</small></div>
            <span className={`ig-status ${service.status === 'connected' ? 'ready' : ''}`}>{t(`integrations.${service.status}`)}</span>
            <Button onClick={() => setModal({ kind: 'manage', service })}>{t('integrations.manage')}</Button>
          </div>)}{list?.services.length === 0 && <div className="ig-empty"><Plug size={22}/><div><strong>{t('integrations.empty')}</strong><p>{t('integrations.emptyHint')}</p></div></div>}</div>
        </section><p className="ig-page-note">{t('integrations.stageNote')}</p>
      </>}
    </div></div>
    {modal?.kind === 'setup' && list && <McpSetup revision={list.revision} service={modal.service} close={close} />}
    {modal?.kind === 'manage' && modal.service && list && <Manage revision={list.revision} service={modal.service} close={close}
      configure={() => setModal({ kind: 'setup', service: modal.service })} />}
    {modal?.kind === 'lark' && <Modal title={t('integrations.lark')} close={close}><Lark onStatus={setLark}/></Modal>}
    {modal?.kind === 'weread' && <Modal title={t('integrations.weread')} close={close}><WeRead onStatus={setWeRead}/></Modal>}
  </section>;
}

function McpSetup({ revision: initialRevision, service, close }: { revision: string; service?: McpServiceDTO; close: () => void }) {
  const { t } = useTranslation(); const errorText = useErrorText();
  const [form, setForm] = React.useState(false);
  const [revision, setRevision] = React.useState(initialRevision);
  const [json, setJson] = React.useState('');
  const [inspection, setInspection] = React.useState<McpInspectionDTO | null>(null);
  const [active, setActive] = React.useState(0);
  const [variables, setVariables] = React.useState<Record<string, string>>({});
  const [replace, setReplace] = React.useState(false); const [trusted, setTrusted] = React.useState(false);
  const [oauthOptions, setOAuthOptions] = React.useState<McpDraftDTO['oauth']>({});
  const [oauth, setOAuth] = React.useState(false); const [keepOAuth, setKeepOAuth] = React.useState(false);
  const [result, setResult] = React.useState<McpTestDTO | null>(null);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [saved, setSaved] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(''); const [error, setError] = React.useState('');
  const [authorization, setAuthorization] = React.useState<{ url: string; issuer: string; scope: string } | null>(null);
  const operation = React.useRef<string | null>(null); const alive = React.useRef(true);
  const sequence = React.useRef(0); const cleanup = React.useRef<Promise<unknown>>(Promise.resolve());
  const fileInput = React.useRef<HTMLInputElement>(null);
  const cancel = () => {
    const id = operation.current; operation.current = null;
    if (id) cleanup.current = cleanup.current.catch(() => {}).then(() => bridge.request({ kind: 'mcp.cancelTest', operationId: id }));
    return cleanup.current;
  };
  const resetTest = () => {
    ++sequence.current; setResult(null); setSelected([]); setAuthorization(null); setError('');
    void cancel().catch(() => {});
  };
  const edit = (value: string) => {
    resetTest(); setJson(value); setInspection(null); setVariables({}); setTrusted(false); setReplace(false); setSaved([]);
  };
  React.useEffect(() => {
    alive.current = true;
    const unsub = bridge.onEvent(event => {
      if (alive.current && event.kind === 'mcp.authorization' && event.operationId === operation.current)
        setAuthorization({ url: event.url, issuer: event.issuer, scope: event.scope });
    });
    if (service) {
      setBusy('load');
      void bridge.request<McpEditDTO>({ kind: 'mcp.edit', id: service.id, expectedRevision: initialRevision }).then(async value => {
        if (!alive.current) return;
        setJson(value.json); setKeepOAuth(value.oauth);
        const checked = await bridge.request<McpInspectionDTO>({ kind: 'mcp.inspect', json: value.json, id: service.id, expectedRevision: initialRevision });
        if (alive.current) setInspection(checked);
      }).catch(e => { if (alive.current) setError(errorText(e)); }).finally(() => { if (alive.current) setBusy(''); });
    }
    return () => { alive.current = false; ++sequence.current; unsub(); void cancel().catch(() => {}); };
  }, []);
  const check = async () => {
    resetTest(); const generation = sequence.current; setBusy('check');
    try {
      await cancel();
      const checked = await bridge.request<McpInspectionDTO>({ kind: 'mcp.inspect', json, expectedRevision: revision, id: service?.id });
      if (service && checked.services.length !== 1) { setInspection(null); throw new Error('MCP edit_single'); }
      if (alive.current && sequence.current === generation) { setInspection(checked); setActive(0); setReplace(false); setTrusted(false); }
    } catch (e) { if (alive.current && sequence.current === generation) setError(errorText(e)); }
    finally { if (alive.current && sequence.current === generation) setBusy(''); }
  };
  const entry = inspection?.services[active];
  const targetId = service?.id ?? (replace ? entry?.existingId : undefined);
  const test = async () => {
    if (!entry) return;
    resetTest(); const generation = sequence.current; setBusy('test');
    try {
      await cancel(); if (!alive.current || sequence.current !== generation) return;
      const parsed = JSON.parse(json); const config = (parsed.mcpServers ?? parsed.servers)[entry.name];
      const id = crypto.randomUUID(); operation.current = id;
      const value = await bridge.request<McpTestDTO>({ kind: 'mcp.test', operationId: id, expectedRevision: revision,
        id: targetId, trusted, variables, keepOAuth, ...(oauth ? { oauth: oauthOptions } : {}),
        json: JSON.stringify({ mcpServers: { [entry.name]: config } }) }, { timeoutMs: 330_000 });
      if (alive.current && sequence.current === generation && operation.current === id) {
        setResult(value); setSelected(value.tools.filter(tool => tool.selected).map(tool => tool.key)); setAuthorization(null); setError('');
      }
    } catch (e) { if (alive.current && sequence.current === generation) { setError(errorText(e)); await cancel().catch(() => {}); } }
    finally { if (alive.current && sequence.current === generation) { ++sequence.current; setBusy(''); } }
  };
  const save = async () => {
    if (!result || !entry) return;
    setBusy('save'); setError('');
    try {
      const list = await bridge.request<McpListDTO>({ kind: 'mcp.save', token: result.token, selected });
      operation.current = null;
      if (alive.current) {
        setRevision(list.revision); setSaved(previous => [...previous, entry.name]); setResult(null); setSelected([]);
        setVariables({}); setTrusted(false); setReplace(false);
        if (service) close();
      }
    } catch (e) { if (alive.current) { setError(errorText(e)); setResult(null); } }
    finally { if (alive.current) setBusy(''); }
  };
  const stop = async () => {
    resetTest(); const generation = sequence.current; setBusy('cancel');
    try { await cancel(); if (alive.current && sequence.current === generation) setError(t('integrations.cancelled')); } catch (e) { if (alive.current && sequence.current === generation) setError(errorText(e)); }
    finally { if (alive.current && sequence.current === generation) setBusy(''); }
  };
  const choose = (index: number) => {
    resetTest(); setActive(index); setVariables({}); setTrusted(false); setReplace(false); setOAuth(false); setOAuthOptions({});
  };
  const template = (local: boolean) => edit(JSON.stringify({ mcpServers: local
    ? { example: { command: 'node', args: ['/absolute/path/to/mcp-server.js'], env: { API_KEY: '${env:SERVICE_API_KEY}' } } }
    : { example: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${env:SERVICE_API_KEY}' } } } }, null, 2));
  if (form) return <Setup revision={revision} close={close} onJson={() => setForm(false)}/>;
  const missing = entry?.variables.some(variable => !variable.available && !Object.hasOwn(variables, variable.name));
  return <Modal title={service ? t('integrations.reconfigure') : t('integrations.add')} close={close} busy={busy === 'save'}>
    <div className="ig-form">
      <fieldset disabled={!!busy} className="ig-fieldset">
        <p className="ig-lead">{t('integrations.jsonLead')}</p>
        {service && <p className="ig-note">{t('integrations.preserveCredentials')}</p>}
        <div className="ig-json-actions">
          <Button onClick={() => fileInput.current?.click()}>{t('integrations.importFile')}</Button>
          {!service && <><Button onClick={() => template(false)}>{t('integrations.httpExample')}</Button><Button onClick={() => template(true)}>{t('integrations.localExample')}</Button>
            <Button onClick={() => { resetTest(); setForm(true); }}>{t('integrations.useForm')}</Button></>}
          <input ref={fileInput} type="file" accept=".json,application/json" hidden aria-label={t('integrations.importFile')} onChange={event => {
            const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
            if (file.size > 256 * 1024) { setError(t('integrations.configuration_size')); return; }
            resetTest(); const generation = sequence.current; setBusy('file');
            void file.text().then(value => { if (alive.current && sequence.current === generation) edit(value); }, () => {
              if (alive.current && sequence.current === generation) setError(t('integrations.fileFailed'));
            }).finally(() => { if (alive.current) setBusy(''); });
          }}/>
        </div>
        <Field label={t('integrations.json')}><textarea className="ig-json-editor" rows={9} autoComplete="off" spellCheck={false} value={json}
          placeholder={'{\n  "mcpServers": {\n    "my-service": { "url": "https://…/mcp" }\n  }\n}'} onChange={event => edit(event.target.value)}/></Field>
        <p className="ig-note">{t('integrations.jsonHint')}</p>
        <Button disabled={!json.trim()} onClick={() => void check()}>{t('integrations.checkConfig')}</Button>
      </fieldset>
      {inspection && <div className="ig-batch">
        <div className="ig-batch-list" aria-label={t('integrations.services')}>
          {inspection.services.map((item, index) => <button type="button" disabled={!!busy} key={index} aria-pressed={active === index} onClick={() => choose(index)}>
            <Plug size={16}/><strong>{item.name}</strong><small>{saved.includes(item.name) ? t('integrations.saved') : item.error ? t('integrations.invalid') : item.transport}</small>
          </button>)}
        </div>
        {entry && !saved.includes(entry.name) && <fieldset className="ig-fieldset" disabled={!!busy}>
          {entry.error ? <p className="ig-error" role="alert">{errorText(new Error(`MCP ${entry.error}`))}</p> : <>
            {entry.existingId && !service && <label className="ig-checkbox"><input type="checkbox" checked={replace} onChange={e => { resetTest(); setReplace(e.target.checked); }}/>{t('integrations.replaceExisting')}</label>}
            {entry.variables.map(variable => <Field key={variable.name} label={variable.name.startsWith('PITH_MCP_') ? t('integrations.savedCredential') : variable.name}>
              <input type="password" autoComplete="off" value={variables[variable.name] ?? ''} placeholder={variable.available ? t('integrations.keepValue') : t('integrations.enterValue')}
                onChange={event => { resetTest(); const value = event.target.value; setVariables(previous => {
                  const next = { ...previous }; if (value) next[variable.name] = value; else delete next[variable.name]; return next;
                }); }}/>
            </Field>)}
            {entry.transport === 'stdio' ? <label className="ig-checkbox"><input type="checkbox" checked={trusted} onChange={e => { resetTest(); setTrusted(e.target.checked); }}/>{t('integrations.trust')}</label>
              : <label className="ig-checkbox"><input type="checkbox" checked={oauth} onChange={e => { resetTest(); setOAuth(e.target.checked); setKeepOAuth(!e.target.checked && !!service?.authentication); }}/>{t(keepOAuth ? 'integrations.reauthorize' : 'integrations.useOAuth')}</label>}
            {oauth && entry.transport !== 'stdio' && <details className="ig-advanced"><summary>{t('integrations.oauthOptions')}</summary>
              <Field label="Client ID"><input value={oauthOptions?.clientId ?? ''} onChange={e => { resetTest(); setOAuthOptions(old => ({ ...old, clientId: e.target.value || undefined })); }}/></Field>
              <Field label={t('integrations.oauthScope')}><input value={oauthOptions?.scope ?? ''} onChange={e => { resetTest(); setOAuthOptions(old => ({ ...old, scope: e.target.value || undefined })); }}/></Field>
              <Field label={t('integrations.oauthPort')}><input type="number" min={0} max={65535} value={oauthOptions?.redirectPort ?? ''} onChange={e => { resetTest(); setOAuthOptions(old => ({ ...old, redirectPort: e.target.value ? Number(e.target.value) : undefined })); }}/></Field>
            </details>}
            <Button disabled={!!missing || (!!entry.existingId && !targetId) || (entry.transport === 'stdio' && !trusted)} onClick={() => void test()}>
              {busy === 'test' ? t('integrations.testing') : t('integrations.test')}
            </Button>
          </>}
        </fieldset>}
        {entry && saved.includes(entry.name) && <p className="ig-note" role="status">{t('integrations.savedNext')}</p>}
      </div>}
      {(busy === 'test' || busy === 'cancel') && <div className="ig-test"><span role="status">{t('integrations.testing')}</span><Button disabled={busy === 'cancel'} onClick={() => void stop()}>{t('integrations.cancel')}</Button></div>}
      {authorization && busy === 'test' && <div className="ig-help"><p>{t('integrations.oauthWaiting')} · {authorization.issuer}<br/>{authorization.scope || t('integrations.oauthNoScope')}</p><Button onClick={() => {
        const generation = sequence.current;
        void window.pith.openSource(authorization.url).then(value => { if (!value.ok && alive.current && sequence.current === generation && operation.current) setError(t('integrations.oauthBrowserFailed')); }, () => {
          if (alive.current && sequence.current === generation && operation.current) setError(t('integrations.oauthBrowserFailed'));
        });
      }}>{t('integrations.oauthOpen')}</Button></div>}
      {result && <div className="ig-tools"><h3>{t('integrations.tested', { count: result.tools.length })}</h3><p className="ig-note">{t('integrations.capabilitiesHint')}</p>
        <div className="ig-permissions">{result.tools.map(tool => <label key={tool.key}><input type="checkbox" disabled={!!busy} checked={selected.includes(tool.key)} onChange={e => setSelected(old => e.target.checked ? [...old, tool.key] : old.filter(key => key !== tool.key))}/>
          <span><strong>{tool.name}</strong><small>{tool.description}</small></span></label>)}</div>
        {!result.tools.length && <p>{t('integrations.noTools')}</p>}
      </div>}
      {error && <p role="alert" className="ig-error">{error}</p>}
    </div>
    <footer className="ig-form-footer"><span>{t('integrations.secretHint')}</span><div><Button disabled={!!busy} onClick={close}>{t('integrations.done')}</Button>
      <Button primary disabled={!result || !!busy} onClick={() => void save()}>{t(busy === 'save' ? 'integrations.saving' : 'integrations.saveService')}</Button></div></footer>
  </Modal>;
}

function Setup({ revision, service, close, onJson }: { revision: string; service?: McpServiceDTO; close: () => void; onJson?: () => void }) {
  const { t } = useTranslation(); const errorText = useErrorText();
  const [name, setName] = React.useState(service?.name ?? '');
  const [transport, setTransport] = React.useState<McpDraftDTO['transport']>(service?.transport ?? 'http');
  const [url, setUrl] = React.useState(''); const [command, setCommand] = React.useState('');
  const [args, setArgs] = React.useState('[]'); const [env, setEnv] = React.useState('{}');
  const [auth, setAuth] = React.useState('none'); const [secret, setSecret] = React.useState('');
  const [clientId, setClientId] = React.useState(''); const [scope, setScope] = React.useState('');
  const [redirectPort, setRedirectPort] = React.useState('');
  const [authorization, setAuthorization] = React.useState<{ url: string; issuer: string; scope: string } | null>(null);
  const [header, setHeader] = React.useState('Authorization'); const [scheme, setScheme] = React.useState('Bearer');
  const [cwd, setCwd] = React.useState('');
  const [trusted, setTrusted] = React.useState(false); const [result, setResult] = React.useState<McpTestDTO | null>(null);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState<'test' | 'save' | 'cancel' | null>(null); const [error, setError] = React.useState('');
  const operation = React.useRef<string | null>(null); const live = React.useRef(true);
  const sequence = React.useRef(0);
  const cleanup = React.useRef<Promise<unknown> | null>(null);
  const cancel = async () => {
    const id = operation.current; operation.current = null;
    if (live.current) setAuthorization(null);
    // A retest, Stop and unmount may all be waiting on the same cleanup.
    // Clearing the operation ID must not make later callers skip that wait.
    const pending = id ? (cleanup.current ?? Promise.resolve()).catch(() => {}).then(() =>
      bridge.request({ kind: 'mcp.cancelTest', operationId: id })) : cleanup.current;
    if (!pending) return;
    cleanup.current = pending;
    try { await pending; }
    finally { if (cleanup.current === pending) cleanup.current = null; }
  };
  React.useEffect(() => {
    live.current = true;
    const unsubscribe = bridge.onEvent(event => {
      if (event.kind === 'mcp.authorization' && event.operationId === operation.current && live.current)
        setAuthorization({ url: event.url, issuer: event.issuer, scope: event.scope });
    });
    return () => { live.current = false; ++sequence.current; unsubscribe(); void cancel().catch(() => {}); };
  }, []);
  const invalidate = () => { ++sequence.current; setResult(null); setSelected([]); setTrusted(false); setError(''); void cancel().catch(() => {}); };
  const field = (setter: (value: string) => void) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    invalidate(); setter(event.target.value);
  };
  const test = async () => {
    const current = ++sequence.current;
    const isCurrent = () => live.current && sequence.current === current;
    setBusy('test'); setError(''); setResult(null);
    try {
      await cancel();
      if (!isCurrent()) return;
      const id = crypto.randomUUID(); operation.current = id;
      const draft: McpDraftDTO = { name, transport, ...(transport === 'stdio'
        ? { command, args: JSON.parse(args), env: JSON.parse(env), ...(cwd.trim() ? { cwd: cwd.trim() } : {}) }
        : { url, ...(auth === 'key' ? { auth: { header, value: scheme ? `${scheme} ${secret}` : secret } } : {}),
          ...(auth === 'oauth' ? { oauth: { ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
            ...(scope.trim() ? { scope: scope.trim() } : {}), ...(redirectPort ? { redirectPort: Number(redirectPort) } : {}) } } : {}) }) };
      const value = await bridge.request<McpTestDTO>({ kind: 'mcp.test', operationId: id, expectedRevision: revision,
        id: service?.id, trusted, draft }, { timeoutMs: 330_000 });
      if (isCurrent() && operation.current === id) { setResult(value); setSelected([]); setAuthorization(null); setError(''); }
    } catch (e) { if (isCurrent()) { setError(e instanceof SyntaxError ? t('integrations.badConfig') : errorText(e)); await cancel().catch(() => {}); } }
    finally { if (isCurrent()) { ++sequence.current; setBusy(null); } }
  };
  const stop = async () => {
    const current = ++sequence.current;
    const isCurrent = () => live.current && sequence.current === current;
    setBusy('cancel'); setResult(null); setSelected([]);
    try { await cancel(); if (isCurrent()) setError(t('integrations.cancelled')); }
    catch (e) { if (isCurrent()) setError(errorText(e)); }
    finally { if (isCurrent()) setBusy(null); }
  };
  const save = async () => {
    if (!result) return; setBusy('save'); setError('');
    try { await bridge.request({ kind: 'mcp.save', token: result.token, selected }); operation.current = null; if (live.current) close(); }
    catch (e) { if (live.current) { setError(errorText(e)); setResult(null); } }
    finally { if (live.current) setBusy(null); }
  };
  return <Modal title={service ? t('integrations.reconfigure') : t('integrations.add')} close={close} busy={busy === 'save'}>
    <div className="ig-form">
      <div className="ig-json-actions"><Button disabled={!!busy} onClick={onJson}>{t('integrations.json')}</Button></div>
      <fieldset disabled={!!busy} className="ig-fieldset">
          <Field label={t('integrations.name')}><input value={name} onChange={field(setName)} maxLength={128}/></Field>
          <Field label={t('integrations.transport')}><select value={transport} onChange={field(value => setTransport(value as McpDraftDTO['transport']))}>
            <option value="http">Streamable HTTP</option><option value="stdio">stdio</option><option value="sse">SSE</option></select></Field>
          {transport === 'stdio' ? <>
            <Field label={t('integrations.command')}><input value={command} onChange={field(setCommand)}/></Field>
            <Field label={t('integrations.cwd')}><input value={cwd} onChange={field(setCwd)} placeholder="/absolute/path"/></Field>
            <Field label={t('integrations.args')}><textarea rows={3} value={args} onChange={field(setArgs)} spellCheck={false}/></Field>
            <details className="ig-advanced"><summary>{t('integrations.env')}</summary><Field label={t('integrations.env')}><textarea rows={3} autoComplete="off" spellCheck={false} value={env} onChange={field(setEnv)}/></Field></details>
          </> : <>
            <Field label={t('integrations.url')}><input value={url} onChange={field(setUrl)} placeholder="https://example.com/mcp" autoComplete="off"/></Field>
            <Field label={t('integrations.auth')}><select value={auth} onChange={field(setAuth)}><option value="none">{t('integrations.noAuth')}</option><option value="key">API Key / Token</option><option value="oauth">OAuth</option></select></Field>
            {auth === 'oauth' && <><p className="ig-note">{t('integrations.oauthHint')}</p><details className="ig-advanced"><summary>{t('integrations.oauthOptions')}</summary>
              <Field label="Client ID"><input value={clientId} onChange={field(setClientId)} autoComplete="off"/></Field>
              <Field label={t('integrations.oauthScope')}><input value={scope} onChange={field(setScope)}/></Field>
              <Field label={t('integrations.oauthPort')}><input type="number" min={0} max={65535} value={redirectPort} onChange={field(setRedirectPort)}/></Field>
            </details></>}
            {auth === 'key' && <><Field label="API Key / Token"><input type="password" autoComplete="off" value={secret} onChange={field(setSecret)}/></Field>
              <details className="ig-advanced"><summary>{t('integrations.authHeader')}</summary><Field label={t('integrations.authHeader')}><input value={header} onChange={field(setHeader)}/></Field>
                <Field label={t('integrations.prefix')}><input value={scheme} onChange={field(setScheme)}/></Field></details></>}
          </>}
        {transport === 'stdio'  && <label className="ig-checkbox"><input type="checkbox" checked={trusted} onChange={event => { setTrusted(event.target.checked); setResult(null); void cancel().catch(() => {}); }}/>{t('integrations.trust')}</label>}
      </fieldset>
      {result && <><p className="ig-lead">{result?.name}</p><p className="ig-note">{t('integrations.capabilitiesHint')}</p>
        <div className="ig-permissions">{result?.tools.map(tool => <label key={tool.key}><input type="checkbox" disabled={!!busy} checked={selected.includes(tool.key)}
          onChange={event => setSelected(previous => event.target.checked ? [...previous, tool.key] : previous.filter(key => key !== tool.key))}/>
          <span><strong>{tool.name}</strong><small>{tool.description}</small></span></label>)}</div>
        {result?.tools.length === 0 && <p>{t('integrations.noTools')}</p>}</>}
      {<div className="ig-test"><Button disabled={!!busy || (transport === 'stdio' && !trusted)} onClick={() => void test()}>{busy === 'test' ? t('integrations.testing') : t('integrations.test')}</Button>
        {(busy === 'test' || busy === 'cancel') && <Button disabled={busy === 'cancel'} onClick={() => void stop()}>{t('integrations.cancel')}</Button>}
        {result && <span role="status">{t('integrations.tested', { count: result.tools.length })}</span>}</div>}
      {authorization && busy === 'test' && <div className="ig-note" role="status">
        <p>{t('integrations.oauthWaiting')}<br/>{authorization.issuer}<br/>{authorization.scope || t('integrations.oauthNoScope')}</p>
        <Button onClick={() => {
          const current = sequence.current; const id = operation.current;
          const failed = () => { if (live.current && sequence.current === current && operation.current === id) setError(t('integrations.oauthBrowserFailed')); };
          setError('');
          void window.pith.openSource(authorization.url).then(result => { if (!result.ok) failed(); }).catch(failed);
        }}>{t('integrations.oauthOpen')}</Button>
      </div>}
      {error && <p className="ig-error" role="alert">{error}</p>}
    </div><footer className="ig-form-footer"><span>{t('integrations.secretHint')}</span><div>
      <Button primary disabled={!result || !!busy} onClick={() => void save()}>{busy === 'save' ? t('integrations.saving') : t('integrations.save')}</Button>
    </div></footer>
  </Modal>;
}

function Manage({ service, revision, close, configure }: { service: McpServiceDTO; revision: string; close: () => void; configure: () => void }) {
  const { t } = useTranslation(); const errorText = useErrorText();
  const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState('');
  const [remove, setRemove] = React.useState(false);
  const [connecting, setConnecting] = React.useState(false);
  const sequence = React.useRef(0);
  React.useEffect(() => () => { ++sequence.current; }, []);
  const run = async (kind: 'mcp.connect' | 'mcp.disconnect' | 'mcp.remove') => {
    const current = ++sequence.current;
    setBusy(true); setConnecting(kind === 'mcp.connect'); setError('');
    try {
      await bridge.request<McpListDTO>({ kind, id: service.id, expectedRevision: revision } satisfies EngineRequest, { timeoutMs: 90_000 });
      if (sequence.current === current) close();
    } catch (e) { if (sequence.current === current) setError(errorText(e)); }
    finally { if (sequence.current === current) { setBusy(false); setConnecting(false); } }
  };
  const exportConfig = async () => {
    const current = ++sequence.current; setBusy(true); setError('');
    try {
      const value = await bridge.request<McpEditDTO>({ kind: 'mcp.edit', id: service.id, expectedRevision: revision, portable: true });
      if (sequence.current !== current) return;
      const url = URL.createObjectURL(new Blob([value.json], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = 'mcp-config.json';
      link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { if (sequence.current === current) setError(errorText(e)); }
    finally { if (sequence.current === current) setBusy(false); }
  };
  return <Modal title={service.name} close={close} busy={busy}>
    <div className="ig-form"><dl className="ig-metadata"><dt>{t('integrations.status')}</dt><dd>{t(`integrations.${service.status}`)}</dd>
      <dt>{t('integrations.transport')}</dt><dd>{service.transport}</dd><dt>{t('integrations.url')}</dt><dd>{service.address}</dd>
      <dt>{t('integrations.capabilities')}</dt><dd>{t('integrations.toolCount', { count: service.toolCount })}</dd></dl>
      <p className="ig-note">{t('integrations.retain')}</p><div className="ig-inline">
        <Button disabled={busy} onClick={() => void exportConfig()}>{t('integrations.exportConfig')}</Button>
        <Button disabled={busy} onClick={configure}>{t('integrations.reconfigure')}</Button>
        <Button disabled={busy} onClick={() => void run(service.status === 'connected' ? 'mcp.disconnect' : 'mcp.connect')}>{busy ? t('integrations.working') : service.status === 'connected' ? t('integrations.disconnect') : t('integrations.connect')}</Button>
        <Button disabled={busy} onClick={() => setRemove(true)}>{t('integrations.remove')}</Button>
        {connecting && <Button onClick={() => void run('mcp.disconnect')}>{t('integrations.cancel')}</Button>}
      </div><p className="ig-note">{t('integrations.exportHint')}</p>{remove && <div className="ig-help"><p>{t('integrations.removeHint')}</p><div className="ig-inline"><Button disabled={busy} onClick={() => setRemove(false)}>{t('integrations.cancel')}</Button>
        <Button disabled={busy} onClick={() => void run('mcp.remove')}>{t('integrations.confirmRemove')}</Button></div></div>}
      {error && <p role="alert" className="ig-error">{error}</p>}
    </div>
  </Modal>;
}
