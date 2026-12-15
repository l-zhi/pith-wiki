import React from 'react';
import {
  Blocks,
  CalendarClock,
  Folder,
  LayoutDashboard,
  Lock,
  MessageCircle,
  Settings2,
  FileOutput,
  Search,
  Plus,
  Waypoints,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SidebarItem } from '../ds';
import { LogoLockup, LogoMark } from '../Logo';
import { isEmailAccountSignedIn } from '../accountAccess';
import { rendererPlatform } from '../../../shared/revealLabel';
import { useStore } from '../store';
import { ImportButton } from './FileImport';
import { CreateWiki } from './CreateWiki';

/**
 * 玻璃侧边栏：红绿灯留白 + 品牌、统一仪表盘导航、
 * Collections 分区与计数、底部本地资料／已配置模型及设置入口。
 */
export function Sidebar() {
  const [creating, setCreating] = React.useState(false);
  const nav = useStore((s) => s.nav);
  const setNav = useStore((s) => s.setNav);
  const collections = useStore((s) => s.collections);
  const collectionsLoading = useStore(s => s.collectionsLoading);
  const collectionsError = useStore(s => s.collectionsError);
  const refreshCollections = useStore(s => s.refreshCollections);
  const collection = useStore((s) => s.collection);
  const openCollection = useStore((s) => s.openCollection);
  const showCollectionMenu = useStore((s) => s.showCollectionMenu);
  const queue = useStore((s) => s.queue);
  const queueError = useStore(s => s.queueError);
  const searchOpen = useStore(s => s.globalSearchOpen);
  const openLibrarySearch = useStore(s => s.openLibrarySearch);
  const localProfile = useStore(s => s.localProfile);
  const account = useStore(s => s.emailAccount);
  const signedIn = isEmailAccountSignedIn(account);
  const boot = useStore((s) => s.boot);
  const { t, i18n } = useTranslation();
  const darwin = rendererPlatform() === 'darwin';

  const unfinishedCount = !queueError && !queue?.readError
    ? queue?.jobs?.filter(job => job.status !== 'completed' && job.status !== 'cancelled').length ?? 0
    : 0;
  // 输出在集合区内单独分隔，保留实际配置的集合名称。
  const outputCol = collections.find((c) => c.output);
  const normalCols = collections.filter((c) => !c.output);

  return (
    <aside
      style={{
        width: 'var(--sidebar-w)',
        flex: 'none',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--material-glass-thick)',
        WebkitBackdropFilter: 'var(--blur-glass)',
        backdropFilter: 'var(--blur-glass)',
        borderRight: '0.5px solid var(--separator)',
      }}
    >
      {/* macOS hiddenInset 的红绿灯绘制在侧栏顶部；Windows / Linux 使用系统标题栏，无需左侧留白 */}
      <div className={`titlebar-drag sidebar-titlebar${darwin ? ' sidebar-titlebar-darwin' : ''}`}>
        <span className="sidebar-brand"><LogoLockup size={20} fontSize={16} gap={6} /></span>
        <button type="button" className="lb-icon global-search-trigger" aria-label="搜索全部资料" title="搜索全部资料" aria-haspopup="dialog" aria-expanded={searchOpen}
          onClick={() => openLibrarySearch()}><Search size={17} /></button>
      </div>

      <div
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '6px 10px',
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
        }}
      >
        <SidebarItem icon={<MessageCircle size={16} />} selected={nav === 'chat'} onClick={() => setNav('chat')}>
          {t('nav.chat')}
        </SidebarItem>
        <SidebarItem
          icon={<LayoutDashboard size={16} />}
          count={unfinishedCount > 0 ? unfinishedCount : null}
          title={unfinishedCount > 0 ? t('nav.unfinishedTasks', { count: unfinishedCount }) : undefined}
          selected={nav === 'dashboard'}
          onClick={() => setNav('dashboard')}
        >
          {t('nav.dashboard')}
        </SidebarItem>
        <SidebarItem icon={<Waypoints size={16} />} selected={nav === 'graph'} onClick={() => setNav('graph')}>
          {t('nav.graph')}
        </SidebarItem>
        <SidebarItem
          icon={<Blocks size={16} />}
          locked={!signedIn}
          trailing={!signedIn ? <Lock size={13} aria-hidden="true" /> : undefined}
          title={!signedIn ? t('emailAccount.signInRequired') : undefined}
          selected={signedIn && nav === 'skills'}
          onClick={() => setNav('skills')}
        >
          {t('nav.skills')}
        </SidebarItem>
        <SidebarItem
          icon={<CalendarClock size={16} />}
          locked={!signedIn}
          trailing={!signedIn ? <Lock size={13} aria-hidden="true" /> : undefined}
          title={!signedIn ? t('emailAccount.signInRequired') : undefined}
          selected={signedIn && nav === 'schedule'}
          onClick={() => setNav('schedule')}
        >
          {t('nav.schedule')}
        </SidebarItem>
        <div style={{ padding: '14px 8px 5px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}><span className="pith-eyebrow">{t('nav.collections')}</span>
          <button className="lb-icon" title="新建文档" aria-label="新建文档" onClick={() => setCreating(true)}><Plus size={15}/></button></div>
        {collectionsError && <div role="alert" className="sidebar-collections-error" style={{ padding: '8px 10px', fontSize: 'var(--text-caption)', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          <p style={{ margin: '0 0 6px' }}>{collectionsError}</p>
          <button className="lb-search-retry" type="button" disabled={collectionsLoading} onClick={() => void refreshCollections()}>{t('nav.retryCollections')}</button>
        </div>}
        {collectionsLoading && collections.length === 0 && <p role="status" style={{ padding: '8px 10px', fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>{t('nav.loading')}</p>}
        {outputCol && <>
          <SidebarItem icon={<FileOutput size={16} />} count={outputCol.count}
            selected={nav === 'library' && collection === outputCol.id}
            onClick={() => void openCollection(outputCol.id)}>{t('nav.output')}</SidebarItem>
          {normalCols.length > 0 && <div role="separator" style={{ margin: '10px 8px', borderTop: '1px solid var(--separator)' }} />}
        </>}

        {normalCols.map((c) => (
          <SidebarItem
            key={c.id}
            importCollection={c.id}
            icon={<Folder size={16} />}
            count={c.count}
            selected={nav === 'library' && collection === c.id}
            onClick={() => void openCollection(c.id)}
            onContextMenu={(event) => {
              event.preventDefault();
              void showCollectionMenu(c.id, i18n.resolvedLanguage ?? i18n.language);
            }}
          >
            {c.id}
          </SidebarItem>
        ))}
        {!collectionsLoading && !collectionsError && normalCols.length === 0 && <ImportButton />}
        {!collectionsLoading && !collectionsError && normalCols.length === 0 && (
          <p style={{ padding: '8px 10px', fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
            {t('nav.noCollections')}
          </p>
        )}
      </div>

      {/* footer: provider 胶囊 → Settings（设计稿语义；主题控件已迁入设置） */}
      <div style={{ flex: 'none', padding: 10, borderTop: '0.5px solid var(--separator)' }}>
        <button
          type="button"
          className="sidebar-settings"
          aria-label={t('settings.title')}
          onClick={() => useStore.getState().openSettings('profile')}
          aria-current={nav === 'settings' ? 'page' : undefined}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 9,
            width: '100%',
            border: 'none',
            background: nav === 'settings' ? 'var(--surface-hover)' : 'transparent',
            cursor: 'pointer',
            padding: '7px 8px',
            borderRadius: 'var(--radius-sm)',
            textAlign: 'left',
          }}
        >
          <LogoMark size={26} decorative />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span title={signedIn ? account.email : undefined} style={{ display: 'block', fontSize: 'var(--text-subhead)', fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {(signedIn ? account.email : '') || localProfile.name || t('localPreferences.defaultName')}
            </span>
            <span
              style={{
                display: 'block',
                fontSize: 'var(--text-caption)',
                color: 'var(--text-tertiary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {boot ? boot.ready ? `${boot.provider} · ${boot.model}` : `${t('nav.localLibrary')} · ${t('nav.configureModel')}` : t('nav.loading')}
            </span>
          </span>
          <Settings2 size={15} style={{ color: 'var(--text-tertiary)', flex: 'none' }} />
        </button>
      </div>
      {creating && <CreateWiki onClose={() => setCreating(false)}/>}
    </aside>
  );
}
