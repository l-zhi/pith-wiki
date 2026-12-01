import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card, Input } from '../ds';
import { emailAvatar, LOCAL_AVATARS, useStore } from '../store';
import { EmailAccountSettings } from './EmailAccountSettings';

export function LocalProfileSettings() {
  const { t } = useTranslation();
  const account = useStore(s => s.emailAccount);
  return <section className="local-profile-settings" aria-label={t('localPreferences.title')}>
    <Card padding="0">
      <div className="profile-card">
        {account ? <div className="profile-identity">
          <span className="profile-avatar" aria-hidden="true">{emailAvatar(account.email)}</span>
          <div className="profile-details">
            <h2 className="local-profile-display">{account.email}</h2>
            <p>{t('emailAccount.title')}</p>
          </div>
        </div> : <LocalIdentity/>}
        {typeof window !== 'undefined' && window.pith?.emailAccount?.available && <EmailAccountSettings/>}
      </div>
    </Card>
  </section>;
}

function LocalIdentity() {
  const { t } = useTranslation();
  const profile = useStore(s => s.localProfile);
  const save = useStore(s => s.saveLocalProfile);
  const [editing, setEditing] = React.useState(false);
  const [name, setName] = React.useState('');
  const [avatarsOpen, setAvatarsOpen] = React.useState(false);
  const [error, setError] = React.useState(false);
  const editButton = React.useRef<HTMLButtonElement>(null);
  const avatarButton = React.useRef<HTMLButtonElement>(null);
  const displayName = profile.name || t('localPreferences.defaultName');
  const closeEdit = () => { setEditing(false); setError(false); requestAnimationFrame(() => editButton.current?.focus()); };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    try { save({ ...profile, name }); closeEdit(); }
    catch { setError(true); }
  };
  return <div className="profile-identity">
    <button type="button" className="profile-avatar local-avatar" ref={avatarButton}
      aria-label={t('localPreferences.changeAvatar')} title={t('localPreferences.changeAvatar')} aria-expanded={avatarsOpen}
      onClick={() => { setAvatarsOpen(!avatarsOpen); setError(false); }}>{profile.avatar}</button>
    <div className="profile-details">
      {editing ? <form onSubmit={submit} className="local-profile-name" onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); closeEdit(); }
      }}>
        <Input wrapStyle={{ flex: '1 1 140px', minWidth: 0 }} aria-label={t('localPreferences.name')} autoFocus maxLength={30}
          value={name} onChange={event => setName(event.target.value)} />
        <Button type="submit" size="sm" disabled={!name.trim()}>{t('localPreferences.saveName')}</Button>
        <Button size="sm" variant="ghost" onClick={closeEdit}>{t('localPreferences.cancel')}</Button>
      </form> : <div className="local-profile-name">
        <h2 className="local-profile-display">{displayName}</h2>
        <button ref={editButton} type="button" className="local-profile-edit"
          onClick={() => { setName(displayName); setEditing(true); setError(false); }}>
          {t('localPreferences.editName')}
        </button>
      </div>}
      <p>{t('localPreferences.hint')}</p>
    </div>
    {avatarsOpen && <div role="group" aria-label={t('localPreferences.chooseAvatar')} className="local-avatar-options"
      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setAvatarsOpen(false); avatarButton.current?.focus(); } }}>
      {LOCAL_AVATARS.map(avatar => <button type="button" key={avatar} aria-label={t('localPreferences.avatarOption', { avatar })}
        aria-pressed={avatar === profile.avatar} onClick={() => {
          try { save({ ...profile, avatar }); setAvatarsOpen(false); setError(false); avatarButton.current?.focus(); }
          catch { setError(true); }
        }}>{avatar}</button>)}
    </div>}
    {error && <p className="profile-error" role="alert">{t('localPreferences.saveError')}</p>}
  </div>;
}
