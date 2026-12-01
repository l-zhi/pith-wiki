import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card, Input } from '../ds';
import type { EmailAccountStatus } from '../../../shared/protocol';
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

export function EmailAccountSettings() {
  const { t } = useTranslation();
  const api = window.pith.emailAccount;
  const [account, setAccount] = React.useState<EmailAccountStatus>(null);
  const [email, setEmail] = React.useState('');
  const [code, setCode] = React.useState('');
  const [busy, setBusy] = React.useState<'status' | 'send' | 'login' | 'logout' | null>('status');
  const [error, setError] = React.useState<ErrorCode | null>(null);
  const [retryStatus, setRetryStatus] = React.useState(false);
  const [statusAttempt, setStatusAttempt] = React.useState(0);
  const [codeLifetime, setCodeLifetime] = React.useState(0);
  const [resendAt, setResendAt] = React.useState(0);
  const [secondsLeft, setSecondsLeft] = React.useState(0);
  const [logoutPendingOnServer, setLogoutPendingOnServer] = React.useState(false);
  const emailId = React.useId();
  const codeId = React.useId();

  React.useEffect(() => {
    let current = true;
    setBusy('status');
    setRetryStatus(false);
    setError(null);
    api.status().then(result => {
      if (current) setAccount(result);
    }).catch(reason => {
      if (current) { setRetryStatus(true); setError(errorCode(reason)); }
    }).finally(() => { if (current) setBusy(null); });
    return () => { current = false; };
  }, [api, statusAttempt]);

  React.useEffect(() => {
    if (!account) return;
    const timer = window.setTimeout(() => setAccount(null), Math.max(0, account.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [account]);

  React.useEffect(() => {
    if (!resendAt) return;
    const timer = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
      setSecondsLeft(remaining);
      if (!remaining) setResendAt(0);
    }, 500);
    return () => window.clearInterval(timer);
  }, [resendAt]);

  const send = async () => {
    if (busy || secondsLeft) return;
    const input = document.getElementById(emailId) as HTMLInputElement;
    if (!input.reportValidity()) return;
    setError(null); setBusy('send'); setLogoutPendingOnServer(false);
    try {
      const delivery = await api.sendCode(email.trim());
      setCode(''); setCodeLifetime(delivery.expiresIn);
      setResendAt(Date.now() + 60_000); setSecondsLeft(60);
      requestAnimationFrame(() => document.getElementById(codeId)?.focus());
    } catch (reason) { setError(errorCode(reason)); }
    finally { setBusy(null); }
  };

  const login = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null); setBusy('login'); setLogoutPendingOnServer(false);
    try {
      setAccount(await api.login(email.trim(), code));
      setEmail(''); setCode(''); setCodeLifetime(0); setResendAt(0); setSecondsLeft(0);
    } catch (reason) { setError(errorCode(reason)); }
    finally { setBusy(null); }
  };

  const logout = async () => {
    if (busy) return;
    setError(null); setBusy('logout');
    try {
      const result = await api.logout();
      setAccount(null); setLogoutPendingOnServer(!result.revoked);
    } catch (reason) { setError(errorCode(reason)); }
    finally { setBusy(null); }
  };

  return <section className="email-account-settings local-profile-settings" aria-labelledby="email-account-title">
    <h2 id="email-account-title">{t('emailAccount.title')}</h2>
    <Card padding="16px 20px">
      {busy === 'status' ? <p role="status">{t('emailAccount.loading')}</p> : retryStatus ?
        <Button size="sm" onClick={() => setStatusAttempt(n => n + 1)}>{t('emailAccount.retry')}</Button> : account ?
        <div className="email-account-session"><span>{account.email}</span>
          <Button size="sm" disabled={!!busy} onClick={() => void logout()}>{t('emailAccount.logout')}</Button>
        </div> :
        <form onSubmit={login}>
          <p className="email-account-help">{t('emailAccount.hint')}</p>
          <label htmlFor={emailId}>{t('emailAccount.email')}</label>
          <div className="email-account-field">
            <Input id={emailId} type="email" autoComplete="email" required maxLength={254} value={email} disabled={!!busy}
              onChange={event => {
                setEmail(event.target.value); setCode(''); setCodeLifetime(0);
                setResendAt(0); setSecondsLeft(0); setError(null); setLogoutPendingOnServer(false);
              }} />
            <Button size="sm" disabled={!!busy || !email.trim() || secondsLeft > 0} onClick={() => void send()}>
              {busy === 'send' ? t('emailAccount.sending') : secondsLeft ? t('emailAccount.wait', { seconds: secondsLeft }) :
                codeLifetime ? t('emailAccount.resend') : t('emailAccount.send')}
            </Button>
          </div>
          <label htmlFor={codeId}>{t('emailAccount.code')}</label>
          <div className="email-account-field">
            <Input id={codeId} type="text" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6}
              required value={code} disabled={!!busy} onChange={event => { setCode(event.target.value); setError(null); }} />
            <Button type="submit" size="sm" variant="primary" disabled={!!busy || !email.trim() || !/^\d{6}$/.test(code)}>
              {busy === 'login' ? t('emailAccount.signingIn') : t('emailAccount.login')}
            </Button>
          </div>
          {codeLifetime > 0 && <p role="status">{t('emailAccount.sent', { minutes: Math.ceil(codeLifetime / 60) })}</p>}
          {logoutPendingOnServer && <p role="status">{t('emailAccount.localLogout')}</p>}
        </form>}
      {error && <p role="alert" className="email-account-error">{t(`emailAccount.errors.${error}`)}</p>}
    </Card>
  </section>;
}
