import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card, Input } from '../ds';
import { LogoMark } from '../Logo';
import { isEmailAccountSignedIn, type AccountGatedNav } from '../accountAccess';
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

export function EmailSignInForm({
  id,
  onClose,
  hideHeading = false,
  hintText,
  onBusyChange,
}: {
  id: string;
  onClose(): void;
  hideHeading?: boolean;
  hintText?: string;
  onBusyChange?: (busy: boolean) => void;
}) {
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

  React.useEffect(() => { onBusyChange?.(Boolean(busy)); }, [busy, onBusyChange]);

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
  return <form id={id} className="email-account-form" onSubmit={submit} aria-labelledby={hideHeading ? undefined : id + '-title'}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); if (!busy) onClose(); } }}>
    {!hideHeading && <div className="email-account-heading">
      <h3 id={id + '-title'}>{t('emailAccount.start')}</h3>
      <Button size="sm" variant="ghost" disabled={!!busy} onClick={onClose}>{t('localPreferences.cancel')}</Button>
    </div>}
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
      <p className="email-account-hint">{hintText ?? t('emailAccount.hint')}</p>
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

export function AccountGateDialog({ target, onClose }: { target: AccountGatedNav; onClose(): void }) {
  const { t } = useTranslation();
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = React.useState(false);
  const load = useStore(s => s.emailAccountLoad);
  const refresh = useStore(s => s.refreshEmailAccount);
  const titleId = React.useId();
  const formId = React.useId();
  const available = Boolean(window.pith?.emailAccount?.available);
  const feature = target === 'skills' ? t('nav.skills') : t('nav.schedule');

  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    return () => {
      if (node?.open) node.close();
      if (!isEmailAccountSignedIn(useStore.getState().emailAccount)) previous?.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className="account-gate-dialog"
      role="dialog"
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={event => {
        if (event.target === dialog.current && !busy) onClose();
      }}
    >
      <Card container padding="0" style={{ width: 460, maxWidth: '100%', maxHeight: '100%', overflowY: 'auto' }}>
        <div className="account-gate-header">
          <div className="account-gate-title-row">
            <LogoMark size={32} decorative />
            <h2 id={titleId}>{t('emailAccount.gateTitle', { feature })}</h2>
          </div>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            {t('localPreferences.cancel')}
          </Button>
        </div>
        <div className="account-gate-body">
          <p className="account-gate-desc">{t('emailAccount.gateDesc', { feature })}</p>
          {!available ? (
            <p className="profile-error" role="alert">{t('emailAccount.unavailable')}</p>
          ) : load === 'error' ? (
            <div className="account-gate-status">
              <p className="profile-error" role="alert">{t('emailAccount.readFailed')}</p>
              <Button size="sm" onClick={() => void refresh()}>{t('emailAccount.retry')}</Button>
            </div>
          ) : load === 'loading' ? (
            <p className="profile-status" role="status">{t('emailAccount.loading')}</p>
          ) : (
            <EmailSignInForm
              id={formId}
              hideHeading
              hintText={t('emailAccount.privacyNote')}
              onBusyChange={setBusy}
              onClose={onClose}
            />
          )}
        </div>
      </Card>
    </dialog>
  );
}
