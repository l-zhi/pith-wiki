import React from 'react';
import { useTranslation } from 'react-i18next';
import { bridge } from '../bridge';
import type { LarkAuthorizationDTO, LarkCapabilityDTO, LarkProfileDTO, LarkVerifiedDTO, LarkConnectionDTO } from '../../../shared/protocol';
import { LarkDocuments } from './LarkDocuments';

const Button = (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...props} className={`ig-button ${props.className ?? ''}`}/>;
const capabilities: LarkCapabilityDTO[] = ['documents', 'wiki'];

export function Lark({ onStatus }: { onStatus?: (status: LarkConnectionDTO) => void }) {
  const { t } = useTranslation();
  const [profiles, setProfiles] = React.useState<LarkProfileDTO[] | null>(null);
  const [profile, setProfile] = React.useState(''); const [brand, setBrand] = React.useState<'feishu' | 'lark'>('feishu');
  const [create, setCreate] = React.useState(false); const [custom, setCustom] = React.useState(false);
  const [appId, setAppId] = React.useState(''); const [secret, setSecret] = React.useState('');
  const [selected, setSelected] = React.useState<LarkCapabilityDTO[]>(['documents']);
  const [auth, setAuth] = React.useState<(LarkAuthorizationDTO & { app?: boolean }) | null>(null);
  const [verified, setVerified] = React.useState<LarkVerifiedDTO | null>(null);
  const [connection, setConnection] = React.useState<LarkConnectionDTO | null>(null);
  const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState('');
  const [advanced, setAdvanced] = React.useState(false);
  const [showDocuments, setShowDocuments] = React.useState(false);
  const [checked, setChecked] = React.useState(false);
  const [documentsBusy, setDocumentsBusy] = React.useState(false);
  const live = React.useRef(true); const active = React.useRef<string | null>(null); const pending = React.useRef<string | null>(null);
  const tested = React.useRef<string | null>(null);
  const cleanup = React.useRef<Promise<void> | null>(null);
  const acceptConnection = (value: LarkConnectionDTO) => { setConnection(value); onStatus?.(value); };
  const invalidate = () => {
    setChecked(false); setVerified(null); const id = tested.current; tested.current = null;
    if (id) void bridge.request({ kind: 'lark.cancel', operationId: id }).catch(() => {});
  };
  const errorText = (value: unknown) => {
    const code = value instanceof Error ? /Lark ([a-z_]+)/.exec(value.message)?.[1] : undefined;
    return t(`lark.errors.${code ?? 'unknown'}`, { defaultValue: t('lark.errors.unknown') });
  };
  const run = async <T,>(action: (id: string) => Promise<T>, accept: (value: T, id: string) => void, id: string = crypto.randomUUID()) => {
    if (active.current || cleanup.current) return;
    active.current = id; setBusy(true); setError('');
    try { const value = await action(id); if (live.current && active.current === id) accept(value, id); }
    catch (e) { if (live.current && active.current === id) { setError(errorText(e)); setAuth(null); pending.current = null; } }
    finally { if (active.current === id) { active.current = null; if (live.current) setBusy(false); } }
  };
  const cancel = async () => {
    if (cleanup.current) return cleanup.current;
    const ids = new Set([active.current, pending.current, tested.current].filter((id): id is string => !!id));
    active.current = null; pending.current = null; tested.current = null;
    if (live.current) { setBusy(true); setAuth(null); setVerified(null); }
    const work = Promise.all([...ids].map(operationId => bridge.request({ kind: 'lark.cancel', operationId })))
      .then(() => {}, e => { if (live.current) setError(errorText(e)); });
    cleanup.current = work.finally(() => { cleanup.current = null; if (live.current) setBusy(false); });
    return cleanup.current;
  };
  const load = () => { invalidate(); void run(async id => {
    const state = await bridge.request<LarkConnectionDTO>({ kind: 'lark.status' });
    if (!live.current || active.current !== id) throw new Error('Lark cancelled');
    acceptConnection(state);
    const next = await bridge.request<LarkProfileDTO[]>({ kind: 'lark.profiles', operationId: id }, { timeoutMs: 130000 });
    if (!live.current || active.current !== id) throw new Error('Lark cancelled');
    const chosen = state.profile && next.some(p => p.name === state.profile) ? state.profile : next.find(p => p.active)?.name ?? next[0]?.name ?? '';
    setProfiles(next); setProfile(chosen); setCreate(!next.length); setAdvanced(!next.length);
    if (state.capabilities.length) setSelected(state.capabilities);
    // Only verify an enabled connection. Opening a disconnected account never accesses it remotely.
    if (state.status === 'ready' && state.profile === chosen) {
      const result = await bridge.request<LarkVerifiedDTO>({ kind: 'lark.test', operationId: id, profile: chosen, capabilities: state.capabilities }, { timeoutMs: 130000 });
      if (!live.current || active.current !== id) throw new Error('Lark cancelled');
      tested.current = id;
      if (result.appId !== state.appId || result.openId !== state.openId || result.brand !== state.brand) throw new Error('Lark identity_changed');
      setChecked(true);
    }
  }, () => {});
  };
  React.useEffect(() => {
    live.current = true; load();
    const unsubscribe = bridge.onEvent(event => {
      if (event.kind === 'lark.authorization' && event.operationId === active.current && live.current) setAuth({ ...event.authorization, app: true });
    });
    return () => { live.current = false; unsubscribe(); void cancel(); };
  }, []);
  const open = (url: string) => { void window.pith.openSource(url).then(result => {
    if (live.current && !result.ok) setError(t('lark.errors.browser_failed'));
  }, () => { if (live.current) setError(t('lark.errors.browser_failed')); }); };
  const configure = () => {
    const credentials = custom ? { appId, secret } : undefined; setSecret(''); invalidate(); setAuth(null);
    void run(async id => {
      const result = await bridge.request<{ profile: string }>({ kind: 'lark.configure', operationId: id,
        profile: `pith-${crypto.randomUUID()}`, brand, credentials }, { timeoutMs: 620000 });
      if (!live.current || active.current !== id) throw new Error('Lark cancelled');
      const next = await bridge.request<LarkProfileDTO[]>({ kind: 'lark.profiles', operationId: id }, { timeoutMs: 130000 });
      return { result, next };
    }, ({ result, next }) => { setProfiles(next); setProfile(result.profile); setCreate(false); setAuth(null); });
  };
  const begin = () => { invalidate(); void run(id => bridge.request<LarkAuthorizationDTO>({ kind: 'lark.beginLogin', operationId: id, profile,
    capabilities: selected }, { timeoutMs: 130000 }), (next, id) => { pending.current = id; setAuth(next); }); };
  const complete = () => {
    const id = pending.current; if (!id) return;
    void run(operationId => bridge.request<LarkVerifiedDTO>({ kind: 'lark.completeLogin', operationId }, { timeoutMs: 620000 }), next => {
      pending.current = null; tested.current = id; setAuth(null); setVerified(next);
    }, id);
  };
  const test = () => { invalidate(); void run(id => bridge.request<LarkVerifiedDTO>({ kind: 'lark.test', operationId: id, profile,
    capabilities: selected }, { timeoutMs: 130000 }), (next, id) => { tested.current = id; setVerified(next); }); };
  const save = () => { if (verified) void run(id => bridge.request<LarkConnectionDTO>({ kind: 'lark.save', operationId: id, token: verified.token }, { timeoutMs: 130000 }), next => {
    acceptConnection(next); setChecked(true); setAdvanced(false); setVerified(null); tested.current = null;
  }); };
  const disconnect = () => { if (connection) { invalidate(); void run(() => bridge.request<LarkConnectionDTO>({ kind: 'lark.disconnect', expectedRevision: connection.revision }, { timeoutMs: 130000 }), acceptConnection); } };
  const profileLabel = (p: LarkProfileDTO, index: number) => p.name === p.appId || /^(cli_|pith-[0-9a-f]{8}-)/.test(p.name)
    ? t('lark.applicationNumber', { number: index + 1 }) : p.name;
  if (showDocuments && connection?.status === 'ready') return <div className="ig-form lk-import-view">
    <Button disabled={documentsBusy} onClick={() => setShowDocuments(false)}>{t('lark.backToConnection')}</Button>
    <LarkDocuments key={connection.revision} connection={connection} disabled={false} onBusyChange={setDocumentsBusy}/>
  </div>;
  return <div className="ig-form lk-connection">
    <p className="ig-lead">{t('lark.lead')}</p>
    <div className="lk-account">
      <div className="lk-account-icon" aria-hidden="true">飞</div>
      <div className="lk-account-copy"><strong>{connection?.userName || t('lark.account')}</strong>
        <span role="status">{busy && !profiles ? t('lark.checking') : checked ? t('lark.connected') : connection?.status === 'ready' ? t('lark.needsCheck') : t(`lark.state.${connection?.status ?? 'unconfigured'}`)}</span>
      </div>
      {checked ? <Button className="primary" disabled={busy || !!auth} onClick={() => setShowDocuments(true)}>{t('lark.selectImport')}</Button>
        : !verified && !auth && !create && <Button className="primary" disabled={busy || !profile || !selected.length} onClick={begin}>{t(connection?.status === 'ready' ? 'lark.reauthorize' : 'lark.connect')}</Button>}
    </div>
    <p className="ig-note">{t('lark.accessHint')} {selected.map(cap => t(`lark.scope.${cap}`)).join('、')}</p>
    {verified && <div className="ig-help"><p role="status">{t('lark.verified', { user: verified.userName || verified.openId })}</p><Button className="primary" disabled={busy} onClick={save}>{t('lark.save')}</Button></div>}
    <button type="button" className="lk-advanced-toggle" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>{t('lark.advanced')} <span aria-hidden="true">{advanced ? '⌃' : '⌄'}</span></button>
    {advanced && <div className="lk-advanced">
    <p className="ig-note">{t('lark.advancedHint')}</p>
    <div className="ig-inline"><Button disabled={busy || !!auth} onClick={load}>{t('lark.refresh')}</Button>
      <Button onClick={() => open('https://github.com/larksuite/cli')}>{t('lark.help')}</Button></div>
    {profiles && <fieldset className="ig-fieldset" disabled={busy || documentsBusy || !!auth}>
      {profiles.length > 0 && <label className="ig-field"><span>{t('lark.profile')}</span><select value={create ? '' : profile} onChange={e => { setProfile(e.target.value); setCreate(!e.target.value); invalidate(); }}>
        {profiles.map((p, i) => <option key={p.name} value={p.name}>{profileLabel(p, i)}{p.active ? ` · ${t('lark.currentApp')}` : ''}</option>)}<option value="">{t('lark.newApp')}</option>
      </select></label>}
      {!create && profile && <p className="ig-note lk-app-id">App ID: {profiles.find(p => p.name === profile)?.appId}</p>}
      {create && <>
        <label className="ig-field"><span>{t('lark.region')}</span><select value={brand} onChange={e => setBrand(e.target.value as 'feishu' | 'lark')}><option value="feishu">飞书</option><option value="lark">Lark</option></select></label>
        <label className="ig-checkbox"><input type="checkbox" checked={custom} onChange={e => setCustom(e.target.checked)}/>{t('lark.custom')}</label>
        {custom && <><label className="ig-field"><span>App ID</span><input value={appId} maxLength={256} onChange={e => setAppId(e.target.value)}/></label>
          <label className="ig-field"><span>App Secret</span><input type="password" autoComplete="off" value={secret} maxLength={4096} onChange={e => setSecret(e.target.value)}/></label></>}
        <Button disabled={custom && (!appId.trim() || !secret.trim())} onClick={configure}>{t(custom ? 'lark.configure' : 'lark.guided')}</Button>
        <p className="ig-note">{t('lark.profileHint')}</p>
      </>}
      {!create && profile && <><p>{t('lark.permissions')}</p><div className="ig-permissions">{capabilities.map(cap => <label key={cap}>
        <input type="checkbox" checked={selected.includes(cap)} onChange={e => { invalidate(); setSelected(old => e.target.checked ? [...old, cap] : old.filter(v => v !== cap)); }}/><span>{t(`lark.scope.${cap}`)}</span>
      </label>)}</div><div className="ig-inline"><Button disabled={!selected.length} onClick={test}>{t('lark.test')}</Button></div></>}
    </fieldset>}
    </div>}
    {auth && <div className="ig-help" role="status"><strong>{t(auth.app ? 'lark.authorizeApp' : 'lark.authorizeUser')}</strong>
      <img className="ig-qr" src={auth.qrData} width={200} height={200} alt={t('lark.qr')}/>
      <Button onClick={() => open(auth.url)}>{t('lark.open')}</Button><p className="ig-authorization-url">{auth.url}</p>
      <p className="ig-note">{t('lark.expiry', { time: new Date(auth.expiresAt).toLocaleTimeString() })}</p>
      {!auth.app && <><p className="ig-note">{auth.scopes.join(' · ')}</p><Button disabled={busy} onClick={complete}>{t('lark.complete')}</Button></>}
    </div>}
    {(busy || auth) && <div className="ig-inline"><span role="status">{t(busy ? 'lark.working' : 'lark.waiting')}</span><Button onClick={() => void cancel()}>{t('lark.cancel')}</Button></div>}
    {error && <p className="ig-error" role="alert">{error}</p>}
    <p className="ig-note">{t('lark.stage')}</p>
    {connection?.status === 'ready' && <div className="lk-disconnect"><Button disabled={busy || !!auth} onClick={disconnect}>{t('lark.disconnect')}</Button></div>}
  </div>;
}
