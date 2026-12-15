import React from 'react';
import { RecoveryView } from './views/RecoveryView';
import { GlobalLibrarySearch } from './views/LibrarySearch';
import { FileImport } from './views/FileImport';
import { Sidebar } from './views/Sidebar';
import { MiddleColumn } from './views/MiddleColumn';
import { ChatPane } from './views/ChatPane';
import { EntryReader } from './views/EntryReader';
import { Inbox } from './views/Inbox';
import { Dashboard } from './views/Dashboard';
import { Settings } from './views/Settings';
import { Updates } from './views/Updates';
import { GraphView } from './views/GraphView';
import { Integrations } from './views/Integrations';
import { Schedule } from './views/Schedule';
import { Onboarding } from './views/Onboarding';
import { AccountGateDialog } from './views/EmailAccountSettings';
import { ErrorBoundary } from './ErrorBoundary';
import { NoticeCenter } from './components/NoticeCenter';
import { isEmailAccountSignedIn } from './accountAccess';
import { useStore } from './store';

/** pith 桌面壳：三栏布局（设计稿 App.jsx）+ 主题 + 通知 toast。 */
export function App() {
  const nav = useStore((s) => s.nav);
  const theme = useStore((s) => s.theme);
  const boot = useStore((s) => s.boot);
  const onboardingDismissed = useStore((s) => s.onboardingDismissed);
  const notices = useStore((s) => s.notices);
  const dismissNotice = useStore((s) => s.dismissNotice);
  const dismissAllNotices = useStore((s) => s.dismissAllNotices);
  const refreshQueue = useStore((s) => s.refreshQueue);
  const refreshCollections = useStore((s) => s.refreshCollections);
  const emailAccount = useStore(s => s.emailAccount);
  const signedIn = isEmailAccountSignedIn(emailAccount);
  const refreshEmailAccount = useStore(s => s.refreshEmailAccount);
  const accountGateTarget = useStore(s => s.accountGateTarget);
  const dismissAccountGate = useStore(s => s.dismissAccountGate);

  React.useEffect(() => { void refreshEmailAccount(); }, [refreshEmailAccount]);

  React.useEffect(() => {
    if (!emailAccount) return;
    const expireIfNeeded = () => {
      const state = useStore.getState();
      if (state.emailAccount === emailAccount && !isEmailAccountSignedIn(emailAccount)) state.setEmailAccount(null);
    };
    const timeout = window.setTimeout(expireIfNeeded, Math.max(0, emailAccount.expiresAt - Date.now()));
    const onVisibility = () => { if (!document.hidden) expireIfNeeded(); };
    window.addEventListener('focus', expireIfNeeded);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener('focus', expireIfNeeded);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [emailAccount]);

  // 主窗口同步原生边框。副本窗口继承应用外观，无需独立保存偏好。
  React.useLayoutEffect(() => {
    const root = document.documentElement;
    if (!window.pith.recoveryWindow) {
      window.pith.setNativeTheme(theme === 'auto' ? 'system' : theme);
      if (theme !== 'auto') {
        root.dataset.theme = theme;
        return;
      }
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => { root.dataset.theme = mq.matches ? 'dark' : 'light'; };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [theme]);

  // 队列状态由 Engine 的 queue.update 事件推送（见 store.handleEvent）；
  // 这里只留一个低频兜底轮询，覆盖事件丢失/Engine 重启的缝隙。
  React.useEffect(() => {
    if (window.pith.recoveryWindow) return;
    const t = setInterval(() => {
      void refreshQueue();
      // collection 计数兜底刷新：捕捉 write_file 等绕过队列的直接写盘（如定时任务写 output）
      void refreshCollections();
    }, 30000);
    return () => clearInterval(t);
  }, [refreshQueue, refreshCollections]);

  if (window.pith.recoveryWindow) return <ErrorBoundary><RecoveryView /></ErrorBoundary>;

  return (
    <ErrorBoundary>
      <div style={{ display: 'flex', height: '100%', width: '100%', overflow: 'hidden' }}>
        <FileImport>
          <Sidebar />
          <MiddleColumn />
        </FileImport>
      <main style={{ flex: 1, minWidth: 0, height: '100%' }}>
        {nav === 'chat' && <ChatPane />}
        {nav === 'library' && <EntryReader />}
        {nav === 'inbox' && <Inbox />}
        {nav === 'dashboard' && <Dashboard />}
        {nav === 'settings' && <Settings />}
        {nav === 'graph' && <GraphView />}
        {signedIn && nav === 'skills' && <Integrations />}
        {signedIn && nav === 'schedule' && <Schedule />}
      </main>

      <GlobalLibrarySearch />
      {boot?.needsOnboarding && !onboardingDismissed && <Onboarding />}
      {accountGateTarget && !signedIn && <AccountGateDialog target={accountGateTarget} onClose={dismissAccountGate} />}
      <Updates installation />

      {/* engine notices → 右下角 toast；超过三条时默认折叠，可展开或批量关闭。 */}
      <NoticeCenter
        notices={notices}
        onDismiss={dismissNotice}
        onDismissAll={dismissAllNotices}
      />
      </div>
    </ErrorBoundary>
  );
}
