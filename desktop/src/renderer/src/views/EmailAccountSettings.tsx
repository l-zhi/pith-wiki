import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input } from '../ds';
import { isEmailAccountSignedIn } from '../accountAccess';
import { useStore } from '../store';
import type { zh } from '../i18n/zh';

type ErrorCode = keyof typeof zh.emailAccount.errors;

function errorCode(error: unknown): ErrorCode {
  const message = error && typeof error === 'object' && 'message' in error ? error.message : '';
  switch (message) {
    case 'invalid_email':
    case 'invalid_code':
    case 'invalid_code_format':
    case 'rate_limited':
    case 'account_disabled':
    case 'network_error':
    case 'unknown_tenant':
    case 'session_storage_error':
    case 'account_busy':
    case 'mail_unavailable':
      return message;
    default:
      return 'service_unavailable';
  }
}

// Keep the delivery receipt in this window so closing Settings during the cooldown
// does not strand someone who already has a code. The code itself stays in the form.
type Delivery = { email: string; resendAt: number; expiresAt: number; minutes: number };
let lastDelivery: Delivery | null = null;

export function EmailAccountSettings() {
  const { t } = useTranslation();
  const account = useStore(s => s.emailAccount);
  const load = useStore(s => s.emailAccountLoad);
  const refresh = useStore(s => s.refreshEmailAccount);
  const setAccount = useStore(s => s.setEmailAccount);
  const [expanded, setExpanded] = React.useState(false);
  const [loggingOut, setLoggingOut] = React.useState(false);
  const [logoutError, setLogoutError] = React.useState<ErrorCode | null>(null);
  const [localLogout, setLocalLogout] = React.useState(false);
  const actionId = React.useId();
  const formId = React.useId();
  const focusAction = () => requestAnimationFrame(() => document.getElementById(actionId)?.focus());
  const close = () => { setExpanded(false); focusAction(); };

  const logout = async () => {
    setLoggingOut(true); setLogoutError(null);
    try {
      const { revoked } = await window.pith.emailAccount.logout();
      setAccount(null); setLocalLogout(!revoked); focusAction();
    } catch (reason) { setLogoutError(errorCode(reason)); }
    finally { setLoggingOut(false); }
  };

  if (load === 'error') return <>
    <Button size="sm" onClick={() => void refresh()}>{t('emailAccount.retry')}</Button>
    <p className="profile-error" role="alert">{t('emailAccount.readFailed')}</p>
  </>;
  if (load !== 'ready') return <span className="profile-status" role="status">{t('emailAccount.loading')}</span>;
  if (isEmailAccountSignedIn(account)) return <>
    <Button id={actionId} size="sm" disabled={loggingOut} onClick={() => void logout()}>{t('emailAccount.logout')}</Button>
    {logoutError && <p className="profile-error" role="alert">{t(`emailAccount.errors.${logoutError}`)}</p>}
  </>;
  return <>
    {expanded ? <EmailSignInForm id={formId} onClose={close}/> : <>
      <Button id={actionId} size="sm" variant="primary"
        onClick={() => { setExpanded(true); setLocalLogout(false); }}>{t('emailAccount.start')}</Button>
      <p className="profile-account-hint">{t('emailAccount.unlockHint')}</p>
    </>}
    {localLogout && <p className="profile-status" role="status">{t('emailAccount.localLogout')}</p>}
  </>;
}

function EmailSignInForm({ id, onClose }: { id: string; onClose(): void }) {
  const { t } = useTranslation();
  const setAccount = useStore(s => s.setEmailAccount);
  const [delivery, setDelivery] = React.useState(() =>
    lastDelivery && Math.max(lastDelivery.expiresAt, lastDelivery.resendAt) > Date.now() ? lastDelivery : null);
  const [email, setEmail] = React.useState(delivery?.email ?? '');
  const [code, setCode] = React.useState('');
  const [busy, setBusy] = React.useState<'send' | 'login' | null>(null);
  const [error, setError] = React.useState<ErrorCode | null>(null);
  const [now, setNow] = React.useState(Date.now);
  const emailId = React.useId();
  const codeId = React.useId();
  const remaining = delivery ? Math.max(0, Math.ceil((delivery.resendAt - now) / 1000)) : 0;
  const expired = !!delivery && now >= delivery.expiresAt;

  const ticking = !!delivery && (!expired || remaining > 0);
  React.useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  const send = async () => {
    if (busy || remaining > 0) return;
    const address = email.trim().toLowerCase();
    setBusy('send'); setError(null);
    try {
      const time = Date.now();
      if (lastDelivery?.email === address && lastDelivery.resendAt > time) {
        setDelivery(lastDelivery); setNow(time);
      } else {
        const { expiresIn } = await window.pith.emailAccount.sendCode(address);
        const sent = Date.now();
        lastDelivery = { email: address, resendAt: sent + 60_000, expiresAt: sent + expiresIn * 1000, minutes: Math.ceil(expiresIn / 60) };
        setDelivery(lastDelivery); setNow(sent);
      }
      setCode('');
      requestAnimationFrame(() => document.getElementById(codeId)?.focus());
    } catch (reason) { setError(errorCode(reason)); }
    finally { setBusy(null); }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!delivery) { await send(); return; }
    if (delivery.expiresAt <= Date.now()) { setNow(Date.now()); return; }
    if (!/^\d{6}$/.test(code)) return;
    setError(null); setBusy('login');
    try {
      const account = await window.pith.emailAccount.login(delivery.email, code);
      lastDelivery = null;
      setAccount(account); onClose();
    } catch (reason) { setError(errorCode(reason)); }
    finally { setBusy(null); }
  };
  return <form id={id} className="email-account-form" onSubmit={submit} aria-labelledby={id + '-title'}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); if (!busy) onClose(); } }}>
    <div className="email-account-heading">
      <h3 id={id + '-title'}>{t('emailAccount.start')}</h3>
      <Button size="sm" variant="ghost" disabled={!!busy} onClick={onClose}>{t('localPreferences.cancel')}</Button>
    </div>
    {delivery ? <>
      <div className="email-recipient">
        <span>{t('emailAccount.recipient', { email: delivery.email })}</span>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => {
          setDelivery(null); setCode(''); setError(null);
        }}>{t('emailAccount.changeEmail')}</Button>
      </div>
      <label htmlFor={codeId}>{t('emailAccount.code')}</label>
      <div className="email-account-field">
        <Input id={codeId} type="text" autoFocus autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6}
          required value={code} disabled={!!busy || expired} invalid={error === 'invalid_code'}
          onChange={event => { setCode(event.target.value.replace(/[^0-9]/g, '')); setError(null); }} />
        <Button size="sm" disabled={!!busy || remaining > 0} onClick={() => void send()}>
          {busy === 'send' ? t('emailAccount.sending') : remaining ? t('emailAccount.wait', { seconds: remaining }) : t('emailAccount.resend')}
        </Button>
      </div>
      <p className="email-account-hint" role="status">{expired ? t('emailAccount.expired') : t('emailAccount.sent', { minutes: delivery.minutes })}</p>
      <Button type="submit" variant="primary" disabled={!!busy || expired || !/^\d{6}$/.test(code)}>
        {t(busy === 'login' ? 'emailAccount.signingIn' : 'emailAccount.login')}
      </Button>
    </> : <>
      <p className="email-account-hint">{t('emailAccount.hint')}</p>
      <label htmlFor={emailId}>{t('emailAccount.email')}</label>
      <div className="email-account-field">
        <Input id={emailId} type="email" autoFocus autoComplete="email" required maxLength={254} value={email}
          disabled={!!busy} invalid={error === 'invalid_email'} placeholder="name@example.com"
          onChange={event => { setEmail(event.target.value); setError(null); }} />
        <Button type="submit" variant="primary" disabled={!!busy || !email.trim()}>
          {t(busy === 'send' ? 'emailAccount.sending' : 'emailAccount.send')}
        </Button>
      </div>
    </>}
    {error && <p role="alert" className="profile-error">{t(`emailAccount.errors.${error}`)}</p>}
  </form>;
}
