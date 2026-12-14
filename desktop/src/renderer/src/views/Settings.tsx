import { WikiMcp } from './WikiMcp';
import React from 'react';
import { Updates } from './Updates';
import { LocalProfileSettings } from './LocalProfileSettings';
import { WatchFolders } from './WatchFolders';
import { Check, KeyRound, Plus, Settings2, Trash2, UserCircle, Radio, Folder, Info, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Card, Input, Select, SegmentedControl, Switch } from '../ds';
import { Maintenance } from './Maintenance';
import { useMaintenance } from '../maintenanceStore';
import { ProviderModelFields } from './ProviderModelFields';
import { ProviderDiagnostics } from './ProviderDiagnostics';
import { visualTarget, requiresVisualConsent, toDraft, toPayload, settingsDraftChanged, refreshSettingsDraft, sameSettingsDraft, type Draft, type ProviderDraft } from './settingsDraft';
import { useStore, type Theme } from '../store';
import type {
  SettingsDTO,
} from '../../../shared/protocol';

/** Categorized settings share one configuration draft and explicit save. */
const SETTINGS_SECTIONS = [
  ['profile', UserCircle], ['models', Radio],
  ['general', Settings2], ['watch', Folder], ['updates', Info],
] as const;

export function Settings() {
  const { t } = useTranslation();
  const maintenanceBusy = useMaintenance(s => ['running', 'stopping', 'unknown'].includes(s.status));
  const settings = useStore((s) => s.settings);
  const settingsLoading = useStore(s => s.settingsLoading);
  const settingsError = useStore(s => s.settingsError);
  const loadSettings = useStore(s => s.loadSettings);
  const saveSettings = useStore((s) => s.saveSettings);
  const theme = useStore((s) => s.theme);
  const setTheme = useStore((s) => s.setTheme);
  const lang = useStore((s) => s.lang);
  const setLang = useStore((s) => s.setLang);
  const chat = useStore((s) => s.chat);
  const section = useStore(s => s.settingsSection);

  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState(false);
  const [confirmBusy, setConfirmBusy] = React.useState(false);

  const baseline = React.useRef<SettingsDTO | null>(null);
  // Background refresh must not discard unsubmitted edits.
  React.useEffect(() => {
    if (settings) {
      const previous = baseline.current;
      setDraft(current => refreshSettingsDraft(current, previous, settings));
      baseline.current = settings;
    }
  }, [settings]);

  const loadStatus = settingsError ? <div role="alert" className="settings-load-error">
    <p>{settingsError}</p>
    <Button disabled={settingsLoading || saving} onClick={() => void loadSettings().catch(() => {})}>{t('error.reload')}</Button>
  </div> : settingsLoading ? <p role="status" style={{ color: 'var(--text-tertiary)' }}>{t('settings.loading')}</p> : null;
  if (!settings || !draft) return <Shell>{loadStatus}<div className="settings-panel" key="profile" hidden={section !== 'profile'}><LocalProfileSettings/></div></Shell>;

  // Model purposes are part of the same draft; save them atomically with provider edits.
  const visual = draft.visualParsing;
  const target = visualTarget(draft);
  const consentRequired = requiresVisualConsent(draft);
  const dirty = settingsDraftChanged(draft, settings);
  const stale = draft.expectedRevision !== settings.revision;
  const anyBusy = Object.values(chat).some((c) => c.busy);

  const patch = (fn: (d: Draft) => Draft) => {
    setDraft((d) => (d ? fn(d) : d));
    setSaved(false);
    setConfirmBusy(false);
  };

  const doSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await saveSettings(toPayload(draft));
      const latest = useStore.getState().settings;
      // Do not discard text typed while the save request was in flight.
      if (latest) setDraft(current => current && sameSettingsDraft(current, draft) ? toDraft(latest) : current);
      setSaved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
      setConfirmBusy(false);
    }
  };

  const reloadDraft = async () => {
    try {
      await useStore.getState().loadSettings();
      const latest = useStore.getState().settings;
      if (latest) patch(() => toDraft(latest));
      setError(null);
    } catch (err) { setError((err as Error).message); }
  };

  const onSaveClick = () => {
    if (anyBusy && !confirmBusy) {
      setConfirmBusy(true); // 两步确认：保存会中断进行中的会话
      return;
    }
    void doSave();
  };

  const addProvider = () =>
    patch((d) => ({
      ...d,
      providers: [
        ...d.providers,
        { name: '', kind: 'openai', baseURL: 'https://', model: '', supportsJsonMode: true, newApiKey: '', isNew: true },
      ],
    }));

  // ── 三段所需的派生数据 ──
  // 区域 1（Provider）只展示 openai 类（= API key 配置）；claude-code 不是 API 卡片。
  const openaiProviders = draft.providers.filter((p) => p.kind === 'openai' && p.name.trim());
  const chatOptions = openaiProviders.map(p => ({ value: p.name.trim(), label: p.name.trim() }));
  if (!chatOptions.some(option => option.value === draft.activeProvider))
    chatOptions.unshift({ value: draft.activeProvider, label: t('chat.chooseApi') });
  const activeIndex = draft.providers.findIndex((p) => p.name.trim() === draft.activeProvider);
  const active = draft.providers[activeIndex];
  const selectionDisabled = stale || saving || maintenanceBusy || settingsLoading || !!settingsError;
  const onChatChange = (value: string) => {
    if (!selectionDisabled) patch(d => ({ ...d, activeProvider: value }));
  };
  const onHydrationChange = (value: string) => {
    if (!selectionDisabled) patch(d => ({ ...d, hydrationProvider: value }));
  };

  const saveBar = (
<div className="settings-save-bar" hidden={!dirty && !stale && !error && !['models', 'watch'].includes(section)}>
        <Button
          variant={confirmBusy ? 'destructive' : 'primary'}
          disabled={!dirty || selectionDisabled || consentRequired}
          onClick={onSaveClick}
          iconLeft={saved && !dirty ? <Check size={15} /> : undefined}
        >
          {saving
            ? t('settings.saving')
            : confirmBusy
              ? t('settings.confirmBusySave')
              : saved && !dirty
                ? t('settings.saved')
                : t('settings.save')}
        </Button>
        {(dirty || stale || error) && (
          <Button variant="ghost" disabled={saving} onClick={() => void reloadDraft()}>
            {t('settings.reloadDiscard')}
          </Button>
        )}
        {dirty && <span className="settings-unsaved" role="status">{t('settingsSections.unsaved')}</span>}
        {consentRequired && <span role="status">{t('settings.visualPending')}</span>}
        {stale && !error && <span role="status">{t('settings.changedOnDisk')}</span>}
        {anyBusy && dirty && !confirmBusy && (
          <span style={{ fontSize: 'var(--text-caption)', color: 'var(--status-running)' }}>
            {t('settings.busyWarning')}
          </span>
        )}
        {error && <span style={{ fontSize: 'var(--text-subhead)', color: 'var(--status-dead)' }}>{error}</span>}
      </div>
  );

  return (
    <Shell footer={saveBar}>
      {loadStatus}
      <div className="settings-panel" key="profile" hidden={section !== 'profile'}><LocalProfileSettings/></div>
      <div className="settings-panel" hidden={section !== 'models'}>
      {/* ───── 区域 1：Provider（配置 API key） ───── */}
      <Section title={t('settings.provider')}>
        <div style={{ padding: '12px 20px 4px', fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
          {t('settings.providerHint')}
        </div>
        {draft.providers.map((p, i) =>
          p.kind !== 'openai' ? null : (
            <div key={p.isNew ? `new-${i}` : p.name} style={{ padding: '16px 20px', borderTop: '0.5px solid var(--separator)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                {p.isNew ? (
                  <Input
                    size="sm"
                    placeholder={t('settings.providerNamePlaceholder')}
                    value={p.name}
                    onChange={(e) => patch((d) => updateP(d, i, { name: e.target.value }))}
                    wrapStyle={{ width: 160 }}
                  />
                ) : (
                  <span style={{ fontSize: 'var(--text-callout)', fontWeight: 700, color: 'var(--text-primary)' }}>{p.name}</span>
                )}
                <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>{t('settings.jsonMode')}</span>
                  <Switch checked={p.supportsJsonMode} onChange={(v) => patch((d) => updateP(d, i, { supportsJsonMode: v }))} />
                  {(() => {
                    const used = draft.activeProvider === p.name.trim() || draft.hydrationProvider === p.name.trim();
                    return (
                      <button
                        type="button"
                        title={used ? t('settings.deleteActiveHint') : t('settings.deleteProvider')}
                        disabled={used}
                        onClick={() => patch((d) => ({ ...d, providers: d.providers.filter((_, j) => j !== i) }))}
                        style={{
                          display: 'inline-flex',
                          border: 'none',
                          background: 'transparent',
                          cursor: used ? 'default' : 'pointer',
                          color: used ? 'var(--text-quaternary)' : 'var(--status-dead)',
                          opacity: used ? 0.5 : 1,
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    );
                  })()}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 10, marginBottom: 10 }}>
                <Field label={t('settings.baseURL')} flex={1.5}>
                  <Input size="sm" value={p.baseURL} onChange={(e) => patch((d) => updateP(d, i, { baseURL: e.target.value }))} />
                </Field>
                <Field label={t('settings.model')} flex={1}>
                  <Input size="sm" value={p.model} onChange={(e) => patch((d) => updateP(d, i, { model: e.target.value }))} />
                </Field>
              </div>
              <Field label={t('settings.apiKey')}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <Input
                    size="sm"
                    type="password"
                    placeholder={
                      p.keySource === 'literal'
                        ? t('settings.keyLiteralPlaceholder', { masked: p.keyMasked })
                        : p.keySource === 'env'
                          ? t('settings.keyEnvPlaceholder')
                          : t('settings.keyEmptyPlaceholder')
                    }
                    value={p.newApiKey}
                    onChange={(e) => patch((d) => updateP(d, i, { newApiKey: e.target.value }))}
                    iconLeft={<KeyRound size={14} />}
                    wrapStyle={{ flex: 1 }}
                  />
                  {p.keySource === 'env' && (
                    <Badge tone={p.keyResolved ? 'done' : 'dead'} dot>
                      ${p.keyEnvVar}
                    </Badge>
                  )}
                  {p.keySource === 'literal' && <Badge tone={p.keyResolved ? 'done' : 'dead'} dot>literal</Badge>}
                </div>
              </Field>
              <ProviderDiagnostics revision={draft.expectedRevision} disabled={saving || maintenanceBusy || stale}
                draft={{ providerName: p.isNew ? undefined : p.name, baseURL: p.baseURL, model: p.model,
                  newApiKey: p.newApiKey, supportsJsonMode: p.supportsJsonMode }}
                onModel={model => patch(d => updateP(d, i, { model }))}/>
            </div>
          ),
        )}
        <div style={{ padding: '12px 20px', borderTop: '0.5px solid var(--separator)' }}>
          <Button size="sm" variant="ghost" iconLeft={<Plus size={14} />} onClick={addProvider}>
            {t('settings.addProvider')}
          </Button>
        </div>
      </Section>

      {/* ───── 区域 2：知识库水合模型（选择器） ───── */}
      <Section title={t('settings.hydrationTitle')}>
        <Row stacked title={t('settings.hydrationProvider')} desc={t('settings.hydrationHint')}>
          <Select
            aria-label={t('settings.hydrationProvider')}
            disabled={selectionDisabled}
            value={draft.hydrationProvider}
            onChange={onHydrationChange}
            options={[
              { value: '', label: t('settings.hydrationAuto') },
              ...openaiProviders.map((p) => ({ value: p.name.trim(), label: p.name.trim() })),
            ]}
          />
        </Row>
      </Section>

      <Section title={t('settings.visualTitle')}>
        <Row stacked title={t('settings.visualMode')} desc={t(!visual ? 'settings.localHint' :
          visual.mode === 'auto' ? 'settings.autoHint' : 'settings.visionHint')}>
          <Select aria-label={t('settings.visualMode')} disabled={selectionDisabled} value={visual?.mode ?? 'local'}
            onChange={mode => patch(d => ({ ...d, visualParsing: mode === 'local' ? undefined : {
              mode: mode === 'auto' ? 'auto' : 'vision', provider: d.visualParsing?.provider ?? '', baseURL: '', model: '',
            } }))}
            options={[
              { value: 'local', label: t('settings.visualLocal') },
              { value: 'auto', label: t('settings.visualAuto') },
              { value: 'vision', label: t('settings.visualFirst') },
            ]}/>
        </Row>
        {visual && <Row stacked title={t('settings.visualProvider')} desc={t('settings.visualHint')}>
          <Select aria-label={t('settings.visualProvider')} disabled={selectionDisabled} value={visual.provider}
            onChange={provider => patch(d => ({ ...d, visualParsing: { ...visual, provider, baseURL: '', model: '' } }))}
            options={[{ value: '', label: t('settings.visualFollow') },
              ...openaiProviders.map(p => ({ value: p.name.trim(), label: p.name.trim() }))]}/>
          {target ? <label style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'flex-start', fontSize: 'var(--text-caption)', lineHeight: 1.6, overflowWrap: 'anywhere' }}>
            <input type="checkbox" checked={!consentRequired} disabled={selectionDisabled}
              onChange={e => {
                const approved = e.target.checked;
                patch(d => ({ ...d, visualParsing: approved ? { ...visual, ...target } : undefined }));
              }}/>
            {t('settings.visualConsent', target)}
          </label> : <p role="alert">{t('settings.visualMissing')}</p>}
        </Row>}
      </Section>

      {/* ───── 区域 3：默认 API 对话模型 ───── */}
      <Section title={t('settings.chatTitle')}>
        <Row stacked title={t('settings.chatProvider')} desc={t('settings.chatHint')}>
          <Select aria-label={t('settings.chatProvider')} disabled={selectionDisabled}
            value={draft.activeProvider} onChange={onChatChange} options={chatOptions} />
        </Row>
        {active?.kind === 'openai' && <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <ProviderModelFields key={active.name} provider={active} disabled={saving}
            onChange={(fields) => patch((d) => updateP(d, activeIndex, fields))} />
        </div>}
      </Section>

      </div>
      <div className="settings-panel" hidden={section !== 'watch'}>
      {/* ───── Library ───── */}
      <Section title={t('settings.library')}>
        <WatchFolders directories={draft.watchDirs} revision={draft.expectedRevision} disabled={saving || maintenanceBusy || stale}
          onChange={watchDirs => patch(d => ({ ...d, watchDirs }))}/>
        <Row title={t('settings.readOnly')} desc={t('settings.readOnlyDesc')}>
          <Switch checked={draft.readOnly} onChange={(v) => patch((d) => ({ ...d, readOnly: v }))} tone="accent" />
        </Row>
      </Section>

      </div>
      <div className="settings-panel" hidden={section !== 'general'}>
      {/* ───── Appearance（即时生效，不参与保存） ───── */}
      <Section title={t('settings.appearance')}>
        <Row title={t('settings.theme')} desc={t('settings.themeDesc')}>
          <SegmentedControl
            value={theme}
            onChange={(v) => setTheme(v as Theme)}
            size="sm"
            options={[
              { value: 'light', label: t('settings.themeLight') },
              { value: 'dark', label: t('settings.themeDark') },
              { value: 'auto', label: t('settings.themeAuto') },
            ]}
          />
        </Row>
        <Row title={t('settings.language')} desc={t('settings.languageDesc')}>
          <SegmentedControl
            value={lang}
            onChange={(v) => setLang(v as 'zh' | 'en' | 'auto')}
            size="sm"
            options={[
              { value: 'zh', label: t('settings.langZh') },
              { value: 'en', label: t('settings.langEn') },
              { value: 'auto', label: t('settings.langAuto') },
            ]}
          />
        </Row>
      </Section>
      <Section title={t('wikiMcp.title')}>
        <Row title={t('wikiMcp.toggle')} desc={t('wikiMcp.saveHint')}>
          <Switch checked={draft.wikiMcpEnabled} label={t('wikiMcp.toggle')} disabled={selectionDisabled} tone="accent"
            onChange={v => patch(d => ({ ...d, wikiMcpEnabled: v }))}/>
        </Row>
        {section === 'general' && <div style={{ padding: '14px 20px' }}><WikiMcp/></div>}
      </Section>
      <Maintenance disabled={saving} unsaved={dirty || stale} />
      </div>
      <div className="settings-panel" hidden={section !== 'updates'}><Updates /></div>


      <p hidden={!['models', 'watch'].includes(section)} style={{ margin: 0, overflowWrap: 'anywhere', fontSize: 'var(--text-caption)', color: 'var(--text-quaternary)' }}>
        {t('settings.configPathNote', { path: settings.configPath })}
      </p>
    </Shell>
  );
}

/* ───────── 布局原子 ───────── */

function Shell({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) {
  const { t } = useTranslation();
  const section = useStore(s => s.settingsSection);
  return <div className="settings-shell">
    <header className="pith-toolbar titlebar-drag settings-header">
      <Settings2 size={17}/><strong>{t(`settingsSections.${section}`)}</strong>
      <span>{t('settings.title')}</span>
      <button type="button" aria-label={t('settingsSections.close')} onClick={() => {
        useStore.getState().closeSettings();
        requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.sidebar-settings')?.focus());
      }}><X size={18}/></button>
    </header>
    <div className="settings-body">
      <nav className="settings-categories" aria-label={t('settingsSections.navigation')}>
        {SETTINGS_SECTIONS.map(([id, Icon]) => <button key={id} type="button" data-section={id}
          aria-current={id === section ? 'page' : undefined} onClick={() => {
            useStore.setState({ settingsSection: id });
            document.querySelector('.settings-scroll')?.scrollTo(0, 0);
          }}><Icon size={16}/>{t(`settingsSections.${id}`)}</button>)}
      </nav>
      <div className="settings-main"><div className="settings-scroll"><div className="settings-content">{children}</div></div>{footer}</div>
    </div>
  </div>;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <span className="pith-eyebrow">{title}</span>
      <Card padding="0" style={{ overflow: 'hidden' }}>
        {children}
      </Card>
    </div>
  );
}

function Row({ title, desc, children, stacked = false }: { title: string; desc?: string; children: React.ReactNode; stacked?: boolean }) {
  return (
    <div style={{ display: 'flex', flexDirection: stacked ? 'column' : 'row', alignItems: stacked ? 'stretch' : 'center', gap: stacked ? 10 : 20, padding: '14px 20px', borderBottom: '0.5px solid var(--separator)' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 'var(--text-callout)', fontWeight: 600, color: 'var(--text-primary)' }}>{title}</div>
        {desc && (
          <div
            title={typeof desc === 'string' ? desc : undefined}
            style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: stacked ? 'normal' : 'nowrap' }}
          >
            {desc}
          </div>
        )}
      </div>
      <div style={{ flex: 'none' }}>{children}</div>
    </div>
  );
}

function Field({ label, flex, children }: { label: string; flex?: number; children: React.ReactNode }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: flex ?? 'none', minWidth: 0 }}>
      <span className="pith-eyebrow">{label}</span>
      {children}
    </label>
  );
}

function Labeled({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span title={hint} style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)', cursor: hint ? 'help' : undefined }}>
        {label}
      </span>
      {children}
    </span>
  );
}

function updateP(d: Draft, i: number, patch: Partial<ProviderDraft>): Draft {
  const providers = d.providers.map((p, j) => (j === i ? { ...p, ...patch } : p));
  return { ...d, providers };
}
