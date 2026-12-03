import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { SettingsDTO } from '../desktop/src/shared/protocol.js';
import { refreshSettingsDraft, settingsDraftChanged, toDraft, toPayload } from '../desktop/src/renderer/src/views/settingsDraft';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({
  default: { changeLanguage: vi.fn(), t: (key: string) => key }, storedLangPref: () => 'en', resolveLang: () => 'en',
}));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => { request.mockReset(); });

it('loads the existing local nickname independently of the old avatar preference', async () => {
  vi.resetModules();
  const saved = new Map([['pith-local-profile', '{"name":"Existing nickname","avatar":"🌱"}']]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  try {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    expect(useStore.getState().localProfile).toEqual({ name: 'Existing nickname' });
    useStore.getState().saveLocalProfile({ name: '  Updated nickname  ' });
    vi.resetModules();
    const { useStore: reloadedStore } = await import('../desktop/src/renderer/src/store');
    expect(reloadedStore.getState().localProfile).toEqual({ name: 'Updated nickname' });
  } finally {
    vi.resetModules();
    vi.stubGlobal('localStorage', { getItem: () => null });
  }
});

const settings = (revision = 'old'): SettingsDTO => ({
  revision, activeProvider: 'api', hydrationProvider: '', reviewProvider: '', providers: [{
    name: 'api', kind: 'openai', baseURL: 'https://example.test', model: 'test',
    supportsJsonMode: true, keySource: 'none', keyResolved: false,
  }], availableClis: [], watchDirs: [], additionalReadPaths: [], readOnly: false, configPath: '/isolated/config.json',
});

it('a refreshed settings response preserves edits and their original revision', () => {
  const old = settings();
  const draft = toDraft(old);
  draft.providers[0].newApiKey = 'unsaved';
  const incoming = settings('new');
  incoming.providers[0].model = 'external-model';
  const kept = refreshSettingsDraft(draft, old, incoming);
  expect(toPayload(kept).expectedRevision).toBe('old');
  expect(kept.providers[0].newApiKey).toBe('unsaved');
  expect(kept.providers[0].model).toBe('test');
  expect(settingsDraftChanged(kept, incoming)).toBe(true);
});

it('clean forms accept refreshes while unsaved purpose selections retain their revision', () => {
  const old = settings();
  const draft = toDraft(old);
  const incoming = settings('new');
  expect(refreshSettingsDraft(draft, old, incoming)).toEqual(toDraft(incoming));
  expect(toPayload(toDraft(incoming)).expectedRevision).toBe('new');
  draft.activeProvider = 'selected'; draft.hydrationProvider = 'separate';
  expect(settingsDraftChanged(draft, old)).toBe(true);
  expect(refreshSettingsDraft(draft, old, incoming)).toBe(draft);
  expect(toPayload(draft)).toMatchObject({ expectedRevision: 'old', activeProvider: 'selected', hydrationProvider: 'separate' });
});

it('a late settings read cannot replace a newer response', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (result: SettingsDTO) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(settings('new'));
  const first = useStore.getState().loadSettings();
  await useStore.getState().loadSettings();
  finish(settings('old'));
  await first;
  expect(useStore.getState().settings?.revision).toBe('new');
});

it('saving forwards the displayed revision and does not refresh over a rejected draft', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const old = settings();
  useStore.setState({ settings: old });
  request.mockRejectedValueOnce(new Error('conflict'));
  const payload = toPayload(toDraft(old));
  await expect(useStore.getState().saveSettings(payload)).rejects.toThrow('conflict');
  expect(request.mock.calls).toEqual([[{ kind: 'settings.save', payload }]]);
  expect(useStore.getState().settings).toBe(old);
});

it('failed reads retain settings and allow retry without saving or discarding the draft', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const old = settings();
  useStore.setState({ settings: old });
  const draft = toDraft(old); draft.providers[0].model = 'unsaved';
  request.mockRejectedValueOnce(new Error('read failure')).mockResolvedValueOnce(settings('updated'));
  await expect(useStore.getState().loadSettings()).rejects.toThrow('read failure');
  expect(useStore.getState()).toMatchObject({ settings: old, settingsLoading: false, settingsError: 'settings.loadFailed' });
  await useStore.getState().loadSettings();
  expect(useStore.getState()).toMatchObject({ settingsLoading: false, settingsError: null });
  expect(refreshSettingsDraft(draft, old, useStore.getState().settings!)).toBe(draft);
  expect(request.mock.calls.every(([req]) => req.kind === 'settings.get')).toBe(true);
});

it('navigation handles an initial read failure without an unhandled rejection', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ settings: null });
  request.mockRejectedValueOnce(new Error('offline'));
  useStore.getState().setNav('settings');
  await vi.waitFor(() => expect(useStore.getState()).toMatchObject({ settings: null, settingsLoading: false, settingsError: 'settings.loadFailed' }));
});

it('a stale failed read cannot replace a newer success, and a disconnect invalidates late success', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let fail!: (error: Error) => void;
  request.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; })).mockResolvedValueOnce(settings('new'));
  const reading = useStore.getState().loadSettings();
  const rejected = expect(reading).rejects.toThrow('stale');
  await useStore.getState().loadSettings(); fail(new Error('stale')); await rejected;
  expect(useStore.getState()).toMatchObject({ settings: settings('new'), settingsLoading: false, settingsError: null });
  let finish!: (value: SettingsDTO) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const disconnected = useStore.getState().loadSettings();
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'offline' });
  finish(settings('obsolete')); await disconnected;
  expect(useStore.getState()).toMatchObject({ settings: settings('new'), settingsLoading: false, settingsError: 'settings.loadFailed' });
});

it('a read begun before a save cannot arrive after it and replace the committed view', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (result: SettingsDTO) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(settings('saved'));
  const first = useStore.getState().loadSettings();
  await useStore.getState().saveSettings(toPayload(toDraft(settings())));
  finish(settings('old'));
  await first;
  expect(useStore.getState().settings?.revision).toBe('saved');
});


it('Soul document saves forward the loaded revision and return the committed revision', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const loaded = { content: 'old', path: '/isolated/document.md', revision: 'before' };
  const committed = { ...loaded, content: 'new', revision: 'after' };
  request.mockResolvedValueOnce(loaded).mockResolvedValueOnce(committed);
  const state = useStore.getState();
  const doc = await state.getSoul();
  expect(await state.saveSoul('new', doc.revision)).toEqual(committed);
  expect(request.mock.calls).toEqual([
    [{ kind: 'settings.getSoul' }],
    [{ kind: 'settings.saveSoul', content: 'new', expectedRevision: 'before' }],
  ]);
});

it('engine bootstrap stays in settings and defers chat creation until the user opens chat', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ nav: 'settings', boot: null, sessions: [], activeSession: null, chat: {} });
  request.mockImplementation(async req => {
    if (req.kind === 'app.bootstrap') return { ready: true, needsOnboarding: false };
    if (req.kind === 'session.create') return { id: 'new-chat', title: 'New chat', model: 'api' };
    return [];
  });
  await useStore.getState().bootstrap();
  expect(useStore.getState()).toMatchObject({ nav: 'settings', activeSession: null });
  expect(request.mock.calls.some(([req]) => req.kind === 'session.create')).toBe(false);
  useStore.getState().setNav('chat');
  await vi.waitFor(() => expect(useStore.getState().activeSession).toBe('new-chat'));
  expect(request.mock.calls.filter(([req]) => req.kind === 'session.create')).toHaveLength(1);
});

it.each(['settings', 'history'])('a late new-chat response cannot replace a later %s selection', async target => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ nav: 'chat', sessions: [], activeSession: null, chat: {} });
  let finish!: (value: unknown) => void;
  request.mockImplementation(req => req.kind === 'session.create' ? new Promise(resolve => { finish = resolve; }) :
    Promise.resolve(req.kind === 'session.resume' ? { display: [], meta: { id: 'chosen' } } : settings()));
  const creating = useStore.getState().newSession();
  if (target === 'settings') useStore.getState().setNav('settings');
  else await useStore.getState().selectSession('chosen');
  finish({ id: 'late-chat', title: 'Created', model: 'api' }); await creating;
  expect(useStore.getState()).toMatchObject(target === 'settings' ? { nav: 'settings', activeSession: null } : { nav: 'chat', activeSession: 'chosen' });
  expect(useStore.getState().sessions[0].id).toBe('late-chat');
});
