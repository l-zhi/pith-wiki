import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card, Input } from '../ds';
import { EmailAccountSettings } from './EmailAccountSettings';
import { LOCAL_AVATARS, useStore } from '../store';

/** Local display preferences stay independent of the optional email account. */
export function LocalProfileSettings() {
  const { t } = useTranslation();
  const profile = useStore(s => s.localProfile);
  const save = useStore(s => s.saveLocalProfile);
  const [editing, setEditing] = React.useState(false);
  const [name, setName] = React.useState('');
  const [avatarsOpen, setAvatarsOpen] = React.useState(false);
  const [error, setError] = React.useState(false);
  const editButton = React.useRef<HTMLButtonElement>(null);
  const avatarButton = React.useRef<HTMLButtonElement>(null);
  const closeEdit = () => { setEditing(false); setError(false); requestAnimationFrame(() => editButton.current?.focus()); };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    try { save({ ...profile, name }); closeEdit(); }
    catch { setError(true); }
  };
  return <>
    {typeof window !== 'undefined' && window.pith?.emailAccount?.available && <EmailAccountSettings/>}
    <section className="local-profile-settings" aria-labelledby="local-profile-title">
    <h2 id="local-profile-title">{t('localPreferences.title')}</h2>
    <p>{t('localPreferences.hint')}</p>
    <Card padding="0">
      <div className="local-preference-row">
        <span>{t('localPreferences.avatar')}</span>
        <div className="local-avatar-controls">
          <button type="button" className="local-avatar" ref={avatarButton}
            aria-label={t('localPreferences.changeAvatar')} aria-expanded={avatarsOpen}
            onClick={() => { setAvatarsOpen(!avatarsOpen); setError(false); }}>{profile.avatar}</button>
          {avatarsOpen && <div role="group" aria-label={t('localPreferences.chooseAvatar')} className="local-avatar-options"
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setAvatarsOpen(false); avatarButton.current?.focus(); } }}>
            {LOCAL_AVATARS.map(avatar => <button type="button" key={avatar} aria-label={t('localPreferences.avatarOption', { avatar })}
              aria-pressed={avatar === profile.avatar} onClick={() => {
                try { save({ ...profile, avatar }); setAvatarsOpen(false); setError(false); avatarButton.current?.focus(); }
                catch { setError(true); }
              }}>{avatar}</button>)}
          </div>}
        </div>
      </div>
      <div className="local-preference-row">
        <span>{t('localPreferences.name')}</span>
        {editing ? <form onSubmit={submit} className="local-profile-name" onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); closeEdit(); }
        }}>
          <Input wrapStyle={{ flex: '1 1 160px', minWidth: 0 }} aria-label={t('localPreferences.name')} autoFocus maxLength={30} value={name} onChange={event => setName(event.target.value)} />
          <Button type="submit" size="sm" disabled={!name.trim()}>{t('localPreferences.saveName')}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={closeEdit}>{t('localPreferences.cancel')}</Button>
        </form> : <div className="local-profile-name">
          <span className="local-profile-display">{profile.name || t('localPreferences.defaultName')}</span>
        </div>}
        <button ref={editButton} type="button" className="local-profile-edit" hidden={editing}
          onClick={() => { setName(profile.name || t('localPreferences.defaultName')); setEditing(true); setError(false); }}>
          {t('localPreferences.editName')}
        </button>
      </div>
      {error && <p className="local-preference-error" role="alert">{t('localPreferences.saveError')}</p>}
    </Card>
  </section></>;
}
