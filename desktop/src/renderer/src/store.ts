import { documentMention } from './mentions';
export { parseScopeFromText } from './mentions';
import { create } from 'zustand';
import type { ChatImage } from '../../../../src/llm/chatImages.js';
import type {
  BootstrapDTO,
  CollectionInfo,
  EmailAccountStatus,
  EngineEvent,
  EntryDetail,
  EntryRefDTO,
  EntrySummary,
  GraphDTO,
  MentionTreeDTO,
  QueueDigestDTO,
  QueueRetryResultDTO,
  QueueIgnoreResultDTO,
  ScheduledTaskDTO,
  ScheduleSavePayload,
  ScopeDTO,
  SessionMeta,
  SessionResumeDTO,
  SessionRuntime,
  SettingsDTO,
  SettingsSaveDTO,
  SoulDTO,
  SkillCardDTO,
  SkillsDTO,
  SkillTestResultDTO,
} from '../../shared/protocol';
import { bridge } from './bridge';
import { canAccessNav, isAccountGatedNav, isEmailAccountSignedIn, resolveAccessibleNav, type AccountGatedNav } from './accountAccess';
import { browserPath, collectionBrowseRoot } from './libraryTree';
import i18n, { resolveLang, storedLangPref, type LangPref } from './i18n';

/* ───────── chat item model ───────── */

export type ChatItem =
  | { id: string; kind: 'user'; text: string; images?: ChatImage[] }
  | { id: string; kind: 'assistant'; text: string; runtime?: SessionRuntime; refs?: EntryRefDTO[]; browsed?: EntryRefDTO[] }
  | {
      id: string;
      kind: 'tool';
      name: string;
      argsPreview: string;
      ok: boolean | null;
      preview: string;
    }
  | {
      id: string;
      kind: 'approval';
      approvalId: string;
      approvalKind: 'exec' | 'mcp';
      path: string;
      preview: string;
      decided: 'yes' | 'no' | 'always' | null;
    }
  | { id: string; kind: 'error'; text: string }
  | { id: string; kind: 'note'; text: string }
  | { id: string; kind: 'artifact'; path: string; name: string };

export interface SessionChat {
  items: ChatItem[];
  busy: boolean;
  activity: string | null;
  usage: { inTok: number; outTok: number };
  loaded: boolean;
  readOnly?: boolean;
  runtimeSelection?: SessionMeta['runtimeSelection'];
}

export type Nav =
  | 'chat'
  | 'inbox'
  | 'dashboard'
  | 'library'
  | 'settings'
  | 'graph'
  | 'skills'
  | 'schedule';
export type Theme = 'light' | 'dark' | 'auto';
export type SettingsSection = 'profile' | 'models' | 'general' | 'watch' | 'updates';
export interface LocalProfile { name: string }
function readLocalProfile(): LocalProfile {
  try {
    const value = JSON.parse(localStorage.getItem('pith-local-profile') ?? 'null');
    if (typeof value?.name === 'string' && value.name.length <= 30)
      return { name: value.name.trim() };
  } catch { /* Invalid or unavailable preferences use the local defaults. */ }
  return { name: '' };
}



let seq = 0;
const nid = () => `i${++seq}`;

let bootstrapInFlight: Promise<void> | null = null;
let bootstrapGeneration = -1;

const emptyChat = (): SessionChat => ({
  items: [],
  busy: false,
  activity: null,
  usage: { inTok: 0, outTok: 0 },
  loaded: false,
});

interface PithStore {
  boot: BootstrapDTO | null;
  onboardingDismissed: boolean;
  nav: Nav;
  settingsSection: SettingsSection;
  settingsReturnNav: Nav;
  theme: Theme;
  localProfile: LocalProfile;
  emailAccount: EmailAccountStatus;
  emailAccountLoad: 'idle' | 'loading' | 'ready' | 'error';
  accountGateTarget: AccountGatedNav | null;
  lang: LangPref;

  collections: CollectionInfo[];
  collectionsLoading: boolean;
  collectionsError: string | null;
  collection: string | null;
  entries: EntrySummary[];
  /** 中栏文件夹浏览器：当前集合内的子目录路径（段数组），[] = 集合根。 */
  libraryPath: string[];
  /** Explicit browse/search navigation resets transient folder filters, even at the same path. */
  libraryBrowseRevision: number;
  globalSearchOpen: boolean;
  globalSearchTags: string[];
  libraryLoading: boolean;
  libraryError: string | null;
  entryId: string | null;
  entry: EntryDetail | null;
  entrySourceAnchor?: EntryRefDTO['sourceAnchor'];
  /** `@`-mention 引用选择器的目录树（engine 下发）。null = 未加载 → 不弹选择器。 */
  mentionTree: MentionTreeDTO | null;

  sessions: SessionMeta[];
  sessionsLoading: boolean;
  sessionsError: string | null;
  activeSession: string | null;
  chat: Record<string, SessionChat>;
  /** Reader「在聊天中打开」预填的 composer 草稿。 */
  composerDraft: string | null;

  queue: QueueDigestDTO | null;
  settings: SettingsDTO | null;
  settingsLoading: boolean;
  settingsError: string | null;
  graph: GraphDTO | null;
  graphLoading: boolean;
  graphError: string | null;
  skills: SkillCardDTO[];
  skillsBusy: boolean;
  skillsLoading: boolean;
  skillsError: string | null;
  schedule: ScheduledTaskDTO[];
  scheduleLoading: boolean;
  scheduleError: string | null;
  notices: { id: string; level: string; text: string }[];

  /* actions */
  setTheme(t: Theme): void;
  saveLocalProfile(profile: LocalProfile): void;
  refreshEmailAccount(): Promise<void>;
  setEmailAccount(account: EmailAccountStatus): void;
  dismissAccountGate(): void;
  setLang(l: LangPref): void;
  setNav(nav: Nav): void;
  openSettings(section: SettingsSection): void;
  closeSettings(): void;
  bootstrap(): Promise<void>;
  skipOnboarding(): Promise<void>;
  refreshCollections(background?: boolean): Promise<void>;
  refreshEntries(background?: boolean): Promise<void>;
  refreshMentionTree(): Promise<void>;
  openCollection(id: string): Promise<void>;
  openLibrarySearch(tags?: string[]): void;
  showCollectionMenu(id: string, language: string): Promise<void>;
  /** 进入当前集合内的一个子目录（中栏文件夹浏览器）。 */
  enterFolder(seg: string): void;
  /** 跳到面包屑的某一层（depth = 保留的段数，0 = 集合根）。 */
  goToPath(depth: number): void;
  openEntry(id: string, collection?: string, wikiPath?: string, sourceJobId?: string, sourceAnchor?: EntryRefDTO['sourceAnchor'], signal?: AbortSignal,
    options?: { preserveBrowsePath?: boolean }): Promise<boolean>;
  openOutput(path: string): Promise<boolean>;
  refreshSessions(): Promise<void>;
  newSession(): Promise<void>;
  selectSession(id: string): Promise<void>;
  selectSessionRuntime(id: string): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  send(text: string, scope?: ScopeDTO, images?: ChatImage[]): Promise<boolean>;
  abort(): void;
  answerApproval(approvalId: string, answer: 'yes' | 'no' | 'always'): void;
  resetSession(): Promise<void>;
  digestSession(collection?: string): Promise<void>;
  refreshQueue(): Promise<void>;
  retryDead(ids?: string[]): Promise<QueueRetryResultDTO>;
  ignoreTasks(ids: string[]): Promise<QueueIgnoreResultDTO>;
  controlTask(id: string, action: 'pause' | 'resume' | 'retry' | 'confirmRetry' | 'markCompleted' | 'cancel' | 'generateWiki'): Promise<void>;
  queueError: string | null;
  refreshDashboard(): Promise<void>;
  loadSettings(): Promise<void>;
  loadGraph(force?: boolean): Promise<void>;
  saveSettings(payload: SettingsSaveDTO): Promise<void>;
  getSoul(): Promise<SoulDTO>;
  saveSoul(content: string, expectedRevision: string): Promise<SoulDTO>;
  switchProvider(name: string): Promise<void>;
  setHydrationProvider(name: string): Promise<void>;
  loadSkills(): Promise<void>;
  installSkill(name: string): Promise<void>;
  removeSkill(name: string): Promise<void>;
  /** 跑 skill 的自测探针，结果直接返给调用组件（不入全局 state）。 */
  testSkill(name: string): Promise<SkillTestResultDTO>;
  setSkillEnv(key: string, value: string): Promise<void>;
  loadSchedule(calendarMonth?: string): Promise<void>;
  createSchedule(payload: ScheduleSavePayload): Promise<void>;
  updateSchedule(id: string, payload: ScheduleSavePayload): Promise<void>;
  deleteSchedule(id: string): Promise<void>;
  runScheduleNow(id: string): Promise<void>;
  saveOnboarding(p: {
    provider: string;
    baseURL: string;
    model: string;
    apiKey: string;
  }): Promise<void>;
  openInChat(entry: EntryDetail): void;
  dismissNotice(id: string): void;
  dismissAllNotices(): void;
  handleEvent(evt: EngineEvent): void;
}

export const useStore = create<PithStore>((set, get) => {
  let libraryNavigation = 0;
  let libraryListRequest = 0;
  let collectionsRequest = 0;
  let collectionsActive: number | undefined;
  let collectionsRefreshPending = false;
  let libraryListActive: { request: number; collection: string } | undefined;
  let libraryRefreshPending = false;
  let sessionsRequest = 0;
  let settingsRequest = 0;
  let emailAccountRequest = 0;
  let queueRequest = 0;
  let skillsRequest = 0;
  let scheduleRequest = 0;
  let graphRequest = 0;
  let graphLoadedAt = 0;
  let graphRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduleMonth: string | undefined;
  let runtimeGeneration = 0;
  const sessionAccessVersions = new Map<string, number>();
  const restrictedSessions = new Set<string>();
  const sessionRequestCurrent = (id: string) => {
    const generation = runtimeGeneration, access = sessionAccessVersions.get(id) ?? 0;
    return () => generation === runtimeGeneration && access === (sessionAccessVersions.get(id) ?? 0) && !restrictedSessions.has(id);
  };
  /** 不可变地更新某个会话的 chat 切片。 */
  const patchChat = (sessionId: string, fn: (c: SessionChat) => SessionChat) =>
    set((s) => ({ chat: { ...s.chat, [sessionId]: fn(s.chat[sessionId] ?? emptyChat()) } }));

  const pushItem = (sessionId: string, item: ChatItem) =>
    patchChat(sessionId, (c) => ({ ...c, items: [...c.items, item] }));

  const storedTheme = localStorage.getItem('pith-theme');
  return {
    boot: null,
    nav: 'chat',
    settingsSection: 'profile',
    settingsReturnNav: 'chat',
    onboardingDismissed: localStorage.getItem('pith-onboarding-dismissed') === '1',
    theme: storedTheme === 'light' || storedTheme === 'auto' ? storedTheme : 'dark',
    localProfile: readLocalProfile(),
    emailAccount: null,
    emailAccountLoad: 'idle',
    accountGateTarget: null,
    lang: storedLangPref(),

    collections: [],
    collectionsLoading: false,
    collectionsError: null,
    collection: null,
    entries: [],
    libraryPath: [],
    libraryBrowseRevision: 0,
    globalSearchOpen: false,
    globalSearchTags: [],
    libraryLoading: false,
    libraryError: null,
    entryId: null,
    entry: null,
    mentionTree: null,

    sessions: [],
    sessionsLoading: false,
    sessionsError: null,
    activeSession: null,
    chat: {},
    composerDraft: null,

    queue: null,
    queueError: null,
    settings: null,
    settingsLoading: false,
    settingsError: null,
    graph: null,
    graphLoading: false,
    graphError: null,
    skills: [],
    skillsBusy: false,
    skillsLoading: false,
    skillsError: null,
    schedule: [],
    scheduleLoading: false,
    scheduleError: null,
    notices: [],

    setTheme(t) {
      localStorage.setItem('pith-theme', t);
      set({ theme: t });
    },

    saveLocalProfile(profile) {
      const name = profile.name.trim();
      if (name.length > 30) throw new Error('Invalid local profile');
      const localProfile = { name };
      // Commit before updating the view; storage failure must not look saved.
      localStorage.setItem('pith-local-profile', JSON.stringify(localProfile));
      set({ localProfile });
    },

    async refreshEmailAccount() {
      if (get().emailAccountLoad === 'loading' || !window.pith?.emailAccount?.available) return;
      const request = ++emailAccountRequest;
      set({ emailAccountLoad: 'loading' });
      try {
        const account = await window.pith.emailAccount.status();
        if (request === emailAccountRequest) get().setEmailAccount(account);
      } catch {
        if (request === emailAccountRequest) set({ emailAccountLoad: 'error' });
      }
    },

    setEmailAccount(account) {
      emailAccountRequest++;
      const activeAccount = isEmailAccountSignedIn(account) ? account : null;
      if (activeAccount) {
        const pendingTarget = get().accountGateTarget;
        set({ emailAccount: activeAccount, emailAccountLoad: 'ready', accountGateTarget: null });
        if (pendingTarget) get().setNav(pendingTarget);
        return;
      }
      const currentNav = get().nav;
      const nextReturnNav = resolveAccessibleNav(get().settingsReturnNav, null, 'chat');
      ++skillsRequest;
      ++scheduleRequest;
      set({
        emailAccount: null,
        emailAccountLoad: 'ready',
        accountGateTarget: null,
        settingsReturnNav: nextReturnNav,
        skills: [],
        skillsLoading: false,
        skillsError: null,
        schedule: [],
        scheduleLoading: false,
        scheduleError: null,
      });
      if (isAccountGatedNav(currentNav)) get().setNav('chat');
    },

    dismissAccountGate() {
      if (get().accountGateTarget !== null) set({ accountGateTarget: null });
    },

    setLang(l) {
      localStorage.setItem('pith-lang', l);
      set({ lang: l });
      void i18n.changeLanguage(resolveLang(l));
    },

    openSettings(settingsSection) { set({ settingsSection }); get().setNav('settings'); },
    closeSettings() { get().setNav(get().settingsReturnNav); },

    setNav(nav) {
      if (nav === 'inbox') nav = 'dashboard';
      const currentAccount = get().emailAccount;
      if (currentAccount && !isEmailAccountSignedIn(currentAccount)) get().setEmailAccount(null);
      const activeAccount = get().emailAccount;
      if (isAccountGatedNav(nav) && !isEmailAccountSignedIn(activeAccount)) {
        const currentNav = get().nav;
        set({
          nav: resolveAccessibleNav(currentNav, activeAccount, 'chat'),
          accountGateTarget: nav,
          libraryLoading: false,
        });
        return;
      }
      const target = resolveAccessibleNav(nav, activeAccount, 'chat');
      if (target === 'settings' && get().nav !== 'settings') {
        set({ settingsReturnNav: resolveAccessibleNav(get().nav, activeAccount, 'chat') });
      }
      libraryNavigation++;
      libraryListRequest++;
      set({ nav: target, accountGateTarget: null, libraryLoading: false });
      if (target === 'dashboard') void get().refreshDashboard();
      if (target === 'settings') void get().loadSettings().catch(() => {});
      if (target === 'graph') void get().loadGraph();
      if (target === 'skills') void get().loadSkills();
      if (target === 'schedule') void get().loadSchedule();
      if (target === 'chat' && get().boot?.ready && !get().boot?.needsOnboarding)
        void get().bootstrap().catch((error: Error) => get().handleEvent({ kind: 'engine.notice', level: 'error', text: error.message }));
    },

    async bootstrap() {
      // Share startup reads only within one Engine generation. A rebuild must
      // not wait for old responses or let them restore obsolete configuration.
      const generation = runtimeGeneration;
      if (bootstrapInFlight && bootstrapGeneration === generation) return bootstrapInFlight;
      bootstrapGeneration = generation;
      bootstrapInFlight = (async () => {
        try {
          const boot = await bridge.request<BootstrapDTO>({ kind: 'app.bootstrap' });
          if (generation !== runtimeGeneration) return;
          set({ boot });
          await Promise.all([
            get().refreshCollections(),
            get().refreshSessions(),
            get().refreshQueue(),
          ]);
          if (generation !== runtimeGeneration) return;
          if (boot.recoveryCopy) return;
          if (boot.needsOnboarding) {
            if (get().onboardingDismissed && !get().collection && get().nav === 'chat') {
              const collection = get().collections.find(item => !item.output) ?? get().collections[0];
              if (collection) await get().openCollection(collection.id);
              else get().setNav('library');
            }
            return;
          }
          // A configuration rebuild must not navigate away from settings or
          // discard a reader. Restore/create chat only while chat is visible.
          if (get().nav !== 'chat') return;
          // 默认进入聊天：没有会话则建一个
          if (get().sessions.length === 0 && !boot.needsOnboarding) {
            await get().newSession();
          } else if (get().sessions.length > 0 && !get().activeSession) {
            await get().selectSession(get().sessions[0].id);
          } else {
            const active = get().activeSession;
            if (active && !get().chat[active]?.loaded && get().sessions.some(session => session.id === active)) {
              await get().selectSession(active);
            }
          }
        } catch (error) {
          if (generation === runtimeGeneration) throw error;
        } finally {
          if (bootstrapGeneration === generation) bootstrapInFlight = null;
        }
      })();
      return bootstrapInFlight;
    },

    async refreshCollections(background = false) {
      if (background && collectionsActive === collectionsRequest) {
        collectionsRefreshPending = true; return;
      }
      const request = ++collectionsRequest;
      collectionsActive = request; collectionsRefreshPending = false;
      set({ ...(background ? {} : { collectionsLoading: true }), collectionsError: null });
      try {
        const collections = await bridge.request<CollectionInfo[]>({ kind: 'library.collections' });
        if (request !== collectionsRequest) return;
        set({ collections, collectionsLoading: false });
        if (!get().boot?.recoveryCopy) void get().refreshMentionTree();
      } catch {
        if (request === collectionsRequest) set({ collectionsLoading: false, collectionsError: i18n.t('nav.collectionsFailed') });
      } finally {
        if (collectionsActive === request) {
          collectionsActive = undefined;
          const pending = collectionsRefreshPending; collectionsRefreshPending = false;
          if (pending && request === collectionsRequest) void get().refreshCollections(true);
        }
      }
    },

    async refreshEntries(background = false) {
      const collection = get().collection;
      if (!collection || get().nav !== 'library') return;
      if (background && libraryListActive?.request === libraryListRequest && libraryListActive.collection === collection) {
        libraryRefreshPending = true; return;
      }
      // This response covers the whole collection. Folder/reader navigation
      // must not discard it; collection switches and runtime resets invalidate it.
      const request = ++libraryListRequest;
      const active = { request, collection }; libraryListActive = active; libraryRefreshPending = false;
      const current = () => request === libraryListRequest &&
        get().collection === collection && get().nav === 'library';
      set({ ...(background ? {} : { libraryLoading: true }), libraryError: null });
      try {
        const entries = await bridge.request<EntrySummary[]>({ kind: 'library.entries', collection });
        if (current()) set({ entries, libraryLoading: false });
      } catch {
        if (current()) set({ libraryLoading: false, libraryError: i18n.t('nav.entriesFailed') });
      } finally {
        if (libraryListActive === active) {
          libraryListActive = undefined;
          const pending = libraryRefreshPending; libraryRefreshPending = false;
          if (pending && current()) void get().refreshEntries(true);
        }
      }
    },

    async refreshMentionTree() {
      try {
        const mentionTree = await bridge.request<MentionTreeDTO>({ kind: 'library.mentionTree' });
        set({ mentionTree });
      } catch {
        /* 非致命：拉不到树时选择器不弹，@ 仍可手打并在提交时解析 scope */
      }
    },

    async openCollection(id) {
      libraryNavigation++;
      set({ collection: id, nav: 'library', libraryPath: [], libraryBrowseRevision: get().libraryBrowseRevision + 1, entries: [], entry: null, entrySourceAnchor: undefined,
        entryId: null, libraryLoading: true, libraryError: null });
      await get().refreshEntries();
    },

    openLibrarySearch(tags = []) {
      set({ globalSearchOpen: true, globalSearchTags: [...new Set(tags.filter(tag => tag.trim()))] });
    },

    enterFolder(seg) {
      libraryNavigation++;
      set((s) => ({ libraryPath: [...s.libraryPath, seg], libraryLoading: false }));
    },

    goToPath(depth) {
      libraryNavigation++;
      set((s) => ({ libraryPath: s.libraryPath.slice(0, depth), libraryLoading: false }));
    },

    async openOutput(path) {
      const version = ++libraryNavigation;
      try {
        const entry = await bridge.request<EntrySummary>({ kind: 'library.resolveOutput', path });
        if (version !== libraryNavigation) return false;
        return get().openEntry(entry.id, entry.collection, entry.wikiPath);
      } catch (error) {
        if (version === libraryNavigation) set(s => ({ notices: [...s.notices, { id: nid(), level: 'warning', text: (error as Error).message }] }));
        return false;
      }
    },

    async openEntry(id, collection, wikiPath, sourceJobId, sourceAnchor, signal, options) {
      if (signal?.aborted) return false;
      const version = ++libraryNavigation;
      const cancel = () => {
        if (version !== libraryNavigation) return;
        libraryNavigation++;
        set({ libraryLoading: false });
      };
      signal?.addEventListener('abort', cancel, { once: true });
      set({ libraryLoading: true, libraryError: null });
      try {
        const entry = await bridge.request<EntryDetail>(sourceJobId ? { kind: 'library.sourceDocument', jobId: sourceJobId } : { kind: 'library.entry', id, collection, wikiPath });
        if (version !== libraryNavigation) return false;
        const sameRow = (item: EntrySummary) => entry.sourceJobId ? item.sourceJobId === entry.sourceJobId
          : entry.wikiPath ? !item.sourceJobId && item.wikiPath === entry.wikiPath
          : !item.sourceJobId && !item.wikiPath && item.id === entry.id && item.collection === entry.collection;
        const entries = entry.collection !== get().collection || sourceJobId && !entry.sourceJobId
          ? await bridge.request<EntrySummary[]>({ kind: 'library.entries', collection: entry.collection })
          : get().entries.some(sameRow)
            ? get().entries.map(item => sameRow(item) ? entry : item)
            : [entry, ...get().entries];
        if (version !== libraryNavigation) return false;
        const targetPath = browserPath(entry, collectionBrowseRoot(entries));
        // Folder tag results may include descendants. Reading one keeps the
        // active folder/filter, while search and cross-folder links locate it.
        const preserveBrowsePath = options?.preserveBrowsePath && get().nav === 'library'
          && entry.collection === get().collection
          && get().libraryPath.every((segment, index) => targetPath[index] === segment);
        if (entry.collection !== get().collection) ++libraryListRequest;
        set({ entry, entrySourceAnchor: sourceAnchor ? { ...sourceAnchor } : undefined, entryId: entry.id, nav: 'library', collection: entry.collection, entries,
          libraryPath: preserveBrowsePath ? get().libraryPath : targetPath,
          libraryBrowseRevision: get().libraryBrowseRevision + (preserveBrowsePath ? 0 : 1), libraryLoading: false });
        return true;
      } catch (error) {
        if (version === libraryNavigation) set((s) => ({ libraryLoading: false,
          notices: [...s.notices, { id: nid(), level: 'warning', text: (error as Error).message }],
        }));
        return false;
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    },

    async showCollectionMenu(id, language) {
      try {
        const folders = get().collections.find((c) => c.id === id)?.folderPaths ?? [];
        const result = await window.pith.showFolderContextMenu(folders, language);
        if (!result.ok) throw new Error(result.error);
      } catch (err) {
        set((s) => ({ notices: [...s.notices, { id: nid(), level: 'warning', text: (err as Error).message }] }));
      }
    },

    async refreshSessions() {
      const request = ++sessionsRequest, generation = runtimeGeneration;
      set({ sessionsLoading: true, sessionsError: null });
      try {
        const sessions = await bridge.request<SessionMeta[]>({ kind: 'session.list' });
        if (request === sessionsRequest && generation === runtimeGeneration) set({ sessions, sessionsLoading: false });
      } catch (error) {
        if (request === sessionsRequest && generation === runtimeGeneration)
          set({ sessionsLoading: false, sessionsError: i18n.t('sessions.loadFailed') });
        throw error;
      }
    },

    async newSession() {
      const navigation = ++libraryNavigation, generation = runtimeGeneration;
      const meta = await bridge.request<SessionMeta>({ kind: 'session.create' }).catch((error: Error) => {
        set(s => ({ notices: [...s.notices, { id: nid(), level: 'error', text: error.message }] }));
        return null;
      });
      if (!meta || generation !== runtimeGeneration) return;
      ++sessionsRequest;
      set((s) => ({
        sessions: [meta, ...s.sessions], sessionsLoading: false,
        ...(navigation === libraryNavigation ? { activeSession: meta.id, nav: 'chat' as const } : {}),
        chat: { ...s.chat, [meta.id]: { ...emptyChat(), loaded: true } },
      }));
    },

    async selectSession(id) {
      ++libraryNavigation;
      const generation = runtimeGeneration;
      const accessVersion = sessionAccessVersions.get(id) ?? 0;
      set({ activeSession: id, nav: 'chat' });
      if (get().chat[id]?.loaded) return;
      const before = get().chat[id];
      const { display, meta, pendingApproval } = await bridge.request<SessionResumeDTO>({
        kind: 'session.resume',
        sessionId: id,
      }).catch(error => {
        if (generation !== runtimeGeneration || accessVersion !== (sessionAccessVersions.get(id) ?? 0)) throw error;
        // Navigation has already switched to chat: keep the failure visible there,
        // including when an output points to a session removed since discovery.
        patchChat(id, c => ({ ...c, loaded: false, readOnly: true, busy: false,
          items: [...c.items, { id: nid(), kind: 'note', text: `无法打开会话：${error instanceof Error ? error.message : String(error)}` }],
        }));
        throw error;
      });
      if (generation !== runtimeGeneration || accessVersion !== (sessionAccessVersions.get(id) ?? 0)) return;
      const items: ChatItem[] = display.map((d) =>
        d.role === 'user'
          ? { id: nid(), kind: 'user', text: d.text, ...(d.images?.length ? { images: d.images } : {}) }
          : d.role === 'assistant'
            ? { id: nid(), kind: 'assistant', text: d.text, runtime: d.runtime, refs: d.refs, browsed: d.browsed }
            : {
                id: nid(),
                kind: 'tool',
                name: d.name,
                argsPreview: d.argsPreview,
                ok: null,
                preview: d.resultPreview,
              },
      );
      for (const warning of meta.warnings ?? []) items.push({ id: nid(), kind: 'note', text: warning });
      const changed = get().chat[id] !== before;
      patchChat(id, c => {
        const approvals = c.items.filter((item): item is Extract<ChatItem, { kind: 'approval' }> => item.kind === 'approval');
        if (pendingApproval && !approvals.some(item => item.approvalId === pendingApproval.id)) {
          approvals.push({ id: nid(), kind: 'approval', approvalId: pendingApproval.id,
            approvalKind: pendingApproval.kind, path: pendingApproval.path, preview: pendingApproval.preview, decided: null });
        }
        return { ...c, items: [...items, ...approvals], loaded: true, readOnly: meta.readOnly,
          runtimeSelection: meta.runtimeSelection, busy: changed ? c.busy : Boolean(meta.busy) };
      });
    },

    async selectSessionRuntime(id) {
      const current = sessionRequestCurrent(id);
      const selection = get().chat[id]?.runtimeSelection;
      if (!selection?.available || get().chat[id]?.busy) return;
      const generation = runtimeGeneration;
      try {
        const result = await bridge.request<SessionResumeDTO>({ kind: 'session.selectRuntime', sessionId: id,
          runtimeId: selection.available.id, expectedRevision: selection.revision });
        if (generation !== runtimeGeneration || !current()) return;
        patchChat(id, c => ({ ...c, runtimeSelection: result.meta.runtimeSelection }));
        set(s => ({ sessions: s.sessions.map(meta => meta.id === id ? result.meta : meta) }));
      } catch (error) {
        if (generation !== runtimeGeneration || !current()) return;
        set(s => ({ notices: [...s.notices, { id: nid(), level: 'error', text: (error as Error).message }] }));
        patchChat(id, c => ({ ...c, loaded: false }));
        if (get().activeSession === id) await get().selectSession(id);
      }
    },

    async renameSession(id, title) {
      const current = sessionRequestCurrent(id);
      const generation = runtimeGeneration;
      const saved = await bridge.request<{ ok: boolean; title: string }>({ kind: 'session.rename', sessionId: id, title });
      if (generation !== runtimeGeneration || !current()) return;
      ++sessionsRequest;
      set((s) => ({
        sessions: s.sessions.map((x) => (x.id === id ? { ...x, title: saved.title } : x)), sessionsLoading: false,
      }));
    },

    async deleteSession(id) {
      const generation = runtimeGeneration;
      await bridge.request({ kind: 'session.delete', sessionId: id });
      if (generation !== runtimeGeneration) return;
      ++sessionsRequest;
      let next: string | null = null;
      set((s) => {
        const sessions = s.sessions.filter((x) => x.id !== id);
        const chat = { ...s.chat };
        delete chat[id];
        if (s.activeSession === id && s.nav === 'chat') next = sessions[0]?.id ?? null;
        return {
          sessions, sessionsLoading: false,
          chat,
          activeSession: s.activeSession === id ? null : s.activeSession,
        };
      });
      if (next) await get().selectSession(next).catch(() => {});
    },

    async send(text, scope, images) {
      const sessionId = get().activeSession;
      if (!sessionId || get().chat[sessionId]?.busy || get().chat[sessionId]?.readOnly || get().chat[sessionId]?.runtimeSelection) return false;
      const current = sessionRequestCurrent(sessionId);
      const itemId = nid();
      const attachments = images?.length ? { images } : {};
      pushItem(sessionId, { id: itemId, kind: 'user', text, ...attachments });
      patchChat(sessionId, (c) => ({ ...c, busy: true, activity: null }));
      try {
        await bridge.request({ kind: 'session.send', sessionId, text, scope, ...attachments });
        void get().refreshSessions().catch(() => {});
        return true;
      } catch (error) {
        if (!current()) return false;
        patchChat(sessionId, c => ({ ...c, busy: false, loaded: false, activity: null,
          items: [...(attachments.images ? c.items.filter(item => item.id !== itemId) : c.items),
            { id: nid(), kind: 'error', text: (error as Error).message }] }));
        return false;
      }
    },

    abort() {
      const sessionId = get().activeSession;
      if (sessionId) void bridge.request({ kind: 'session.abort', sessionId });
    },

    answerApproval(approvalId, answer) {
      void bridge.request({ kind: 'approval.answer', approvalId, answer }).catch(() => {});
      // 乐观更新卡片状态；approvalSettled 事件会再对齐一次
      const sessionId = get().activeSession;
      if (!sessionId) return;
      patchChat(sessionId, (c) => ({
        ...c,
        items: c.items.map((it) =>
          it.kind === 'approval' && it.approvalId === approvalId ? { ...it, decided: answer } : it,
        ),
      }));
    },

    async resetSession() {
      const sessionId = get().activeSession;
      if (!sessionId || get().chat[sessionId]?.readOnly) return;
      const current = sessionRequestCurrent(sessionId);
      await bridge.request({ kind: 'session.reset', sessionId });
      if (!current()) return;
      patchChat(sessionId, () => ({ ...emptyChat(), loaded: true }));
      pushItem(sessionId, { id: nid(), kind: 'note', text: i18n.t('chat.noteReset') });
    },

    async digestSession(collection) {
      const sessionId = get().activeSession;
      if (!sessionId || get().chat[sessionId]?.readOnly) return;
      const current = sessionRequestCurrent(sessionId);
      pushItem(sessionId, { id: nid(), kind: 'note', text: i18n.t('chat.noteDigesting') });
      try {
        const r = await bridge.request<{ id: string; collection: string; title: string }>({
          kind: 'session.digest',
          sessionId,
          collection,
        });
        if (!current()) return;
        pushItem(sessionId, {
          id: nid(),
          kind: 'note',
          text: i18n.t('chat.noteDigestSaved', { path: `${r.collection}/${r.id}`, title: r.title }),
        });
        void get().refreshCollections();
      } catch (err) {
        if (!current()) return;
        pushItem(sessionId, {
          id: nid(),
          kind: 'error',
          text: i18n.t('chat.noteDigestFailed', { error: (err as Error).message }),
        });
      }
    },

    async refreshQueue() {
      const request = ++queueRequest;
      try {
        const queue = await bridge.request<QueueDigestDTO>({ kind: 'queue.digest' });
        if (request === queueRequest) set({ queue, queueError: null });
      } catch (error) {
        if (request === queueRequest) set({ queueError: (error as Error).message });
      }
    },

    async ignoreTasks(ids) {
      ++queueRequest;
      const generation = runtimeGeneration;
      try { return await bridge.request<QueueIgnoreResultDTO>({ kind: 'queue.ignore', ids }); }
      finally { if (generation === runtimeGeneration) await get().refreshQueue(); }
    },

    async retryDead(ids) {
      ++queueRequest;
      const generation = runtimeGeneration;
      try { return await bridge.request<QueueRetryResultDTO>({ kind: 'queue.retryDead', ...(ids ? { ids } : {}) }); }
      finally { if (generation === runtimeGeneration) await get().refreshQueue(); }
    },

    async controlTask(id, action) {
      ++queueRequest;
      const generation = runtimeGeneration;
      try { await bridge.request<QueueDigestDTO>({ kind: 'queue.action', id, action }); }
      finally {
        // The action's snapshot may predate a worker update or another action.
        // Read current state after acknowledgement; never replay the mutation.
        if (generation === runtimeGeneration) await get().refreshQueue();
      }
    },

    async loadSchedule(calendarMonth) {
      if (calendarMonth !== undefined) scheduleMonth = calendarMonth;
      const request = ++scheduleRequest;
      set({ scheduleLoading: true, scheduleError: null });
      try {
        const schedule = await bridge.request<ScheduledTaskDTO[]>({ kind: 'schedule.list', calendarMonth: scheduleMonth });
        if (request === scheduleRequest) set({ schedule, scheduleLoading: false });
      } catch (error) {
        if (request === scheduleRequest) set({ scheduleLoading: false, scheduleError: (error as Error).message });
      }
    },

    async createSchedule(payload) {
      await bridge.request({ kind: 'schedule.create', payload });
      await get().loadSchedule();
    },

    async updateSchedule(id, payload) {
      await bridge.request({ kind: 'schedule.update', id, payload });
      await get().loadSchedule();
    },

    async deleteSchedule(id) {
      await bridge.request({ kind: 'schedule.delete', id });
      await get().loadSchedule();
    },

    async runScheduleNow(id) {
      await bridge.request({ kind: 'schedule.runNow', id });
      get().setNav('dashboard');
    },

    async refreshDashboard() {
      await get().refreshQueue();

    },

    async loadGraph(force = false) {
      if (!force && (get().graphLoading || get().graph && !get().graphError && Date.now() - graphLoadedAt < 5000)) return;
      clearTimeout(graphRefreshTimer); graphRefreshTimer = undefined;
      const request = ++graphRequest;
      set({ graphLoading: true, graphError: null });
      try {
        const graph = await bridge.request<GraphDTO>({ kind: 'library.graph' });
        if (request === graphRequest) {
          graphLoadedAt = Date.now();
          set({ graph, graphLoading: false });
        }
      } catch {
        if (request === graphRequest) {
          graphLoadedAt = 0;
          set({ graphLoading: false, graphError: i18n.t('graph.loadFailed') });
        }
      }
    },

    async loadSettings() {
      const request = ++settingsRequest;
      set({ settingsLoading: true, settingsError: null });
      try {
        const settings = await bridge.request<SettingsDTO>({ kind: 'settings.get' });
        if (request === settingsRequest) set({ settings, settingsLoading: false });
      } catch (error) {
        if (request === settingsRequest) set({ settingsLoading: false, settingsError: i18n.t('settings.loadFailed') });
        throw error;
      }
    },

    async saveSettings(payload) {
      ++settingsRequest;
      set({ settingsLoading: false });
      // 保存 = Engine 全量重建：busy 轮次被中断，落盘会话随 engine.ready 自动恢复
      await bridge.request({ kind: 'settings.save', payload });
      await get().loadSettings();
    },

    async getSoul() {
      return bridge.request<SoulDTO>({ kind: 'settings.getSoul' });
    },

    async saveSoul(content, expectedRevision) {
      // 保存 SOUL = Engine 全量重建（soul 烘焙在 system prompt 里）：同 saveSettings 语义
      return bridge.request<SoulDTO>({ kind: 'settings.saveSoul', content, expectedRevision });
    },

    async switchProvider(name) {
      ++settingsRequest;
      // 即时切聊天 provider：改 activeProvider + Engine 全量重建（engine.ready 后刷新 boot）。
      // 失败要显式冒泡成通知——否则请求 reject 后 select 会静默弹回原值，看起来"切不动"。
      try {
        await bridge.request({ kind: 'settings.setActiveProvider', name });
      } catch (err) {
        set((s) => ({
          notices: [...s.notices, { id: nid(), level: 'error', text: `切换 provider 失败：${(err as Error).message}` }],
        }));
      } finally {
        await get().loadSettings(); // 同步设置页选择器到持久化值（失败时即回滚乐观更新）
      }
    },

    async setHydrationProvider(name) {
      ++settingsRequest;
      // 即时切水合 provider（设置「水合模型」选择器）：写 hydrationProvider + Engine 全量重建。
      try {
        await bridge.request({ kind: 'settings.setHydrationProvider', name });
      } catch (err) {
        set((s) => ({
          notices: [...s.notices, { id: nid(), level: 'error', text: `切换水合 provider 失败：${(err as Error).message}` }],
        }));
      } finally {
        await get().loadSettings();
      }
    },

    async skipOnboarding() {
      // A display preference only: do not invent model readiness or write config.
      try { localStorage.setItem('pith-onboarding-dismissed', '1'); } catch { /* Still allow browsing this window. */ }
      set({ onboardingDismissed: true });
      const collection = get().collections.find(item => !item.output) ?? get().collections[0];
      if (collection) await get().openCollection(collection.id);
      else get().setNav('library');
    },

    async saveOnboarding(p) {
      await bridge.request({ kind: 'app.saveOnboarding', ...p });
      await get().bootstrap();
    },

    async loadSkills() {
      const request = ++skillsRequest;
      set({ skillsLoading: true });
      try {
        const dto = await bridge.request<SkillsDTO>({ kind: 'skills.list' });
        if (request === skillsRequest) set({ skills: dto.skills, skillsError: null });
      } catch {
        if (request === skillsRequest) set({ skillsError: i18n.t('skills.loadFailed') });
      } finally {
        if (request === skillsRequest) set({ skillsLoading: false });
      }
    },

    async installSkill(name) {
      // 安装 = Engine 全量重建（同 settings.save）：当前会话被中断、随 engine.ready 自动恢复
      if (get().skillsBusy) return;
      ++skillsRequest;
      set({ skillsBusy: true, skillsLoading: false, skillsError: null });
      try {
        await bridge.request({ kind: 'skills.install', name });
        await get().loadSkills();
      } catch {
        ++skillsRequest;
        set({ skillsLoading: false, skillsError: i18n.t('skills.actionFailed') });
      } finally {
        set({ skillsBusy: false });
      }
    },

    async removeSkill(name) {
      if (get().skillsBusy) return;
      ++skillsRequest;
      set({ skillsBusy: true, skillsLoading: false, skillsError: null });
      try {
        await bridge.request({ kind: 'skills.remove', name });
        await get().loadSkills();
      } catch {
        ++skillsRequest;
        set({ skillsLoading: false, skillsError: i18n.t('skills.actionFailed') });
      } finally {
        set({ skillsBusy: false });
      }
    },

    async testSkill(name) {
      // The probe refreshes Engine PATH; refresh dependency badges even on failure.
      try {
        return await bridge.request<SkillTestResultDTO>({ kind: 'skills.test', name });
      } finally {
        await get().loadSkills();
      }
    },

    async setSkillEnv(key, value) {
      // 配置 appkey：写 config.json secrets + process.env，立即生效，无需重建
      await bridge.request({ kind: 'skills.setEnv', key, value });
      await get().loadSkills();
    },

    openInChat(entry) {
      set({ nav: 'chat', composerDraft: `${documentMention(entry)} ` });
      const { sessions } = get();
      if (get().activeSession === null && sessions.length > 0)
        void get().selectSession(sessions[0].id);
      if (sessions.length === 0) void get().newSession();
    },

    dismissNotice(id) {
      set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }));
    },

    dismissAllNotices() {
      set({ notices: [] });
    },

    handleEvent(evt) {
      if ('sessionId' in evt && restrictedSessions.has(evt.sessionId) &&
          ['session.thinking', 'session.assistantText', 'session.toolRound', 'session.artifact',
            'session.refs', 'session.approvalRequest', 'session.turnDone'].includes(evt.kind)) return;
      // 重拉侧边栏 Collections + 图谱 + 当前打开的 collection 条目列表。
      // 后台写入 wiki（队列水合、定时任务产物）后调用，让新文件即时可见。
      const reloadLibraryView = (background = false) => {
        void get().refreshCollections(background);
        if (get().graph || get().nav === 'graph') {
          // Batch queue events, but keep a trailing refresh: a cached graph must
          // not permanently miss the final write in a burst.
          graphLoadedAt = 0;
          if (!graphRefreshTimer) graphRefreshTimer = setTimeout(() => {
            graphRefreshTimer = undefined;
            void get().loadGraph(true);
          }, 250);
        }
        if (get().nav === 'library') void get().refreshEntries(background);
      };
      switch (evt.kind) {
        case 'session.accessChanged': {
          sessionAccessVersions.set(evt.sessionId, (sessionAccessVersions.get(evt.sessionId) ?? 0) + 1);
          ++sessionsRequest;
          if (evt.warning) restrictedSessions.add(evt.sessionId); else restrictedSessions.delete(evt.sessionId);
          patchChat(evt.sessionId, () => ({ ...emptyChat(), loaded: Boolean(evt.warning), readOnly: Boolean(evt.warning),
            items: evt.warning ? [{ id: nid(), kind: 'note', text: evt.warning }] : [] }));
          if (evt.warning) set(s => ({ sessionsLoading: false, sessions: s.sessions.map(meta => meta.id === evt.sessionId
            ? { id: meta.id, title: '受限会话', createdAt: meta.createdAt, updatedAt: meta.updatedAt,
              model: meta.model, msgCount: 0, readOnly: true, warnings: [evt.warning!] } : meta) }));
          else {
            void get().refreshSessions().catch(() => {});
            if (get().activeSession === evt.sessionId) void get().selectSession(evt.sessionId).catch(() => {});
          }
          return;
        }
        case 'library.collectionsChanged':
          void get().refreshCollections(true);
          return;
        case 'library.changed':
          reloadLibraryView();
          return;
        case 'engine.ready':
          ++libraryNavigation; ++libraryListRequest; ++collectionsRequest;
          if (get().nav === 'library') void get().refreshEntries();
          ++graphRequest; graphLoadedAt = 0;
          clearTimeout(graphRefreshTimer); graphRefreshTimer = undefined;
          set({ graphLoading: false });
          if (get().nav === 'graph') void get().loadGraph(true);
          ++runtimeGeneration;
          ++queueRequest;
          ++skillsRequest;
          if (get().nav === 'skills' && canAccessNav('skills', get().emailAccount)) void get().loadSkills();
          set(s => ({ chat: Object.fromEntries(Object.entries(s.chat).map(([id, chat]) => [id, { ...chat, loaded: false }])) }));
          if (get().nav === 'settings') void get().loadSettings().catch(() => {});
          void get().bootstrap().catch((error: Error) => get().handleEvent({ kind: 'engine.notice', level: 'error', text: error.message }));
          return;
        case 'engine.disconnected':
          sessionAccessVersions.clear(); restrictedSessions.clear();
          ++libraryNavigation; ++libraryListRequest; ++collectionsRequest;
          ++graphRequest; graphLoadedAt = 0;
          clearTimeout(graphRefreshTimer); graphRefreshTimer = undefined;
          ++runtimeGeneration;
          ++settingsRequest;
          ++queueRequest;
          ++skillsRequest;
          set((s) => ({
            collectionsLoading: false, collectionsError: i18n.t('nav.collectionsFailed'),
            libraryLoading: false, libraryError: s.nav === 'library' ? i18n.t('nav.entriesFailed') : s.libraryError,
            graphLoading: false, graphError: i18n.t('graph.loadFailed'),
            skillsLoading: false, skillsError: i18n.t('skills.loadFailed'),
            settingsLoading: false, settingsError: i18n.t('settings.loadFailed'),
            queueError: evt.reason,
            chat: Object.fromEntries(Object.entries(s.chat).map(([id, chat]) => [id, {
              ...chat, busy: false, activity: null, loaded: false,
              items: chat.items.map(item => item.kind === 'approval' && !item.decided
                ? { id: item.id, kind: 'note' as const, text: `${evt.reason} · ${item.path}` } : item),
            }])),
            sessions: s.sessions.map(session => ({ ...session, busy: false, pendingApprovalId: undefined })),
            sessionsLoading: false, sessionsError: i18n.t('sessions.loadFailed'),
            notices: [...s.notices, { id: nid(), level: 'warning', text: evt.reason }],
          }));
          return;
        case 'queue.update': {
          // Admitted/failed sources are visible before a Wiki completes too.
          ++queueRequest;
          set({ queue: evt.digest, queueError: null });
          reloadLibraryView(true);
          const current = get().entry;
          const version = libraryNavigation;
          if (current?.sourceJobId && get().nav === 'library') {
            void bridge.request<EntryDetail>({ kind: 'library.sourceDocument', jobId: current.sourceJobId })
              .then(entry => {
                if (version === libraryNavigation && get().entry === current && get().nav === 'library') set({ entry, entryId: entry.id });
              }).catch(() => {});
          }
          return;
        }
        case 'app.showDashboard':
          get().setNav('dashboard'); return;
        case 'tasks.completed':
          set(s => ({ notices: [...s.notices, { id: nid(), level: 'info', text: i18n.t('taskNotifications.completed', { count: evt.count }) }] }));
          return;
        case 'schedule.update':
          // tick 触发 / run 完成 / CRUD → 若正在看 Schedule 视图就重拉。
          // run 完成可能已写入 wiki（如定时日报写 output），故顺带刷新 library 视图，
          // 让产物无需手动切换 collection 即可显现。
          if (get().nav === 'schedule' && canAccessNav('schedule', get().emailAccount)) void get().loadSchedule();
          reloadLibraryView();
          return;
        case 'engine.notice':
          if (get().notices.some(notice => notice.level === evt.level && notice.text === evt.text)) return;
          set((s) => ({
            notices: [...s.notices, { id: nid(), level: evt.level, text: evt.text }],
          }));
          return;
        case 'session.thinking':
          patchChat(evt.sessionId, (c) => ({ ...c, activity: 'thinking…' }));
          return;
        case 'session.assistantText':
          if (evt.final) {
            pushItem(evt.sessionId, { id: nid(), kind: 'assistant', text: evt.text, runtime: evt.runtime });
            patchChat(evt.sessionId, (c) => ({ ...c, activity: null }));
          } else {
            patchChat(evt.sessionId, (c) => ({ ...c, activity: evt.text.slice(0, 120) }));
          }
          return;
        case 'session.toolRound':
          pushItem(evt.sessionId, {
            id: nid(),
            kind: 'tool',
            name: evt.name,
            argsPreview: evt.argsPreview,
            ok: evt.ok,
            preview: evt.preview,
          });
          patchChat(evt.sessionId, (c) => ({
            ...c,
            activity: `${evt.name} ${evt.ok ? '✓' : '✗'}`,
          }));
          return;
        case 'session.artifact':
          // 去重：同一路径的产物卡片在一个会话里只保留一张（Write 后 Edit 会重复上报）
          patchChat(evt.sessionId, (c) =>
            c.items.some((it) => it.kind === 'artifact' && it.path === evt.path)
              ? c
              : {
                  ...c,
                  items: [
                    ...c.items,
                    { id: nid(), kind: 'artifact', path: evt.path, name: evt.name },
                  ],
                },
          );
          return;
        case 'session.refs':
          // 把本回合引用到的条目挂到最后一条助手消息上
          patchChat(evt.sessionId, (c) => {
            const items = [...c.items];
            for (let i = items.length - 1; i >= 0; i--) {
              if (items[i].kind === 'assistant') {
                items[i] = { ...items[i], refs: evt.refs, browsed: evt.browsed } as ChatItem;
                break;
              }
            }
            return { ...c, items };
          });
          return;
        case 'session.usage':
          patchChat(evt.sessionId, (c) => ({
            ...c,
            usage: {
              inTok: c.usage.inTok + evt.inputTokens,
              outTok: c.usage.outTok + evt.outputTokens,
            },
          }));
          return;
        case 'session.busy':
          patchChat(evt.sessionId, (c) => ({ ...c, busy: evt.busy }));
          return;
        case 'session.turnDone':
          patchChat(evt.sessionId, (c) => ({ ...c, busy: false, activity: null }));
          if (evt.error && evt.error !== 'cancelled') {
            pushItem(evt.sessionId, { id: nid(), kind: 'error', text: evt.error });
          } else if (evt.error === 'cancelled') {
            pushItem(evt.sessionId, {
              id: nid(),
              kind: 'note',
              text: i18n.t('chat.noteCancelled'),
            });
          }
          void get().refreshSessions().catch(() => {});
          reloadLibraryView();
          return;
        case 'session.approvalRequest':
          pushItem(evt.sessionId, {
            id: nid(),
            kind: 'approval',
            approvalId: evt.approvalId,
            approvalKind: evt.approvalKind,
            path: evt.path,
            preview: evt.preview,
            decided: null,
          });
          void get().refreshSessions().catch(() => {});
          return;
        case 'session.approvalSettled':
          patchChat(evt.sessionId, (c) => ({
            ...c,
            items: c.items.map((it) =>
              it.kind === 'approval' && it.approvalId === evt.approvalId
                ? { ...it, decided: evt.answer as 'yes' | 'no' | 'always' }
                : it,
            ),
          }));
          void get().refreshSessions().catch(() => {});
          return;
      }
    },
  };
});
