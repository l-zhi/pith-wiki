import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({ default: { changeLanguage: vi.fn(), t: (key: string) => key },
  storedLangPref: () => 'en', resolveLang: () => 'en' }));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
const entry = (id: string) => ({ id, collection: 'work', title: id, wikiPath: `work/${id}.md`, browsePath: ['root', 'nested'] });
const deferred = () => {
  let resolve!: (value: unknown) => void, reject!: (error: Error) => void;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject };
};
beforeEach(async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'reset' });
  useStore.setState({ nav: 'library', collection: 'work', entries: [entry('kept')], entry: entry('kept'), entryId: 'kept',
    collections: [{ id: 'work', count: 1 }], collectionsLoading: false, collectionsError: null,
    libraryPath: ['root', 'nested'], libraryLoading: false, libraryError: null, graph: null, notices: [], boot: { recoveryCopy: '/copy' } });
  request.mockReset();
});

it('shows an empty watched collection without reloading the current reader', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockResolvedValueOnce([{ id: 'new', count: 0 }]);
  useStore.getState().handleEvent({ kind: 'library.collectionsChanged' });
  await vi.waitFor(() => expect(useStore.getState().collections).toEqual([{ id: 'new', count: 0 }]));
  expect(request).toHaveBeenCalledTimes(1);
  expect(useStore.getState()).toMatchObject({ collection: 'work', entryId: 'kept', libraryPath: ['root', 'nested'] });
});

it('preserves known collections on failure and distinguishes a successful empty retry', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockRejectedValueOnce(new Error('private failure detail'));
  await useStore.getState().refreshCollections();
  expect(useStore.getState()).toMatchObject({ collections: [{ id: 'work' }], collectionsLoading: false, collectionsError: 'nav.collectionsFailed' });
  request.mockResolvedValueOnce([]); await useStore.getState().refreshCollections();
  expect(useStore.getState()).toMatchObject({ collections: [], collectionsLoading: false, collectionsError: null });
});

it.each([false, true])('ignores stale collection results and errors (failure=%s)', async fail => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const old = deferred(); request.mockReturnValueOnce(old.promise).mockResolvedValueOnce([{ id: 'new', count: 2 }]);
  const pending = useStore.getState().refreshCollections(); await useStore.getState().refreshCollections();
  if (fail) old.reject(new Error('old failure')); else old.resolve([]);
  await pending; expect(useStore.getState()).toMatchObject({ collections: [{ id: 'new' }], collectionsError: null, collectionsLoading: false });
});

it.each([false, true])('keeps the newest list refresh in the same folder (older failure=%s)', async fail => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const old = deferred(); request.mockReturnValueOnce(old.promise).mockResolvedValueOnce([entry('new')]);
  const pending = useStore.getState().refreshEntries(); await useStore.getState().refreshEntries();
  if (fail) old.reject(new Error('old failure')); else old.resolve([entry('old')]);
  await pending;
  expect(useStore.getState()).toMatchObject({ entries: [entry('new')], libraryLoading: false, libraryError: null,
    entry: entry('kept'), libraryPath: ['root', 'nested'] });
});

it('does not let initial collection loading overwrite a later background mutation', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const initial = deferred(); let reads = 0;
  request.mockImplementation(req => req.kind === 'library.entries' ? ++reads === 1 ? initial.promise : Promise.resolve([entry('new')]) : Promise.resolve([]));
  const pending = useStore.getState().openCollection('work');
  useStore.getState().handleEvent({ kind: 'library.changed', wikiPath: 'work/new.md' });
  await vi.waitFor(() => expect(useStore.getState().entries).toEqual([entry('new')]));
  initial.resolve([entry('old')]); await pending;
  expect(useStore.getState()).toMatchObject({ entries: [entry('new')], libraryLoading: false, libraryError: null });
});

it('retries in the same folder while retaining the selected reader and known rows', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockRejectedValueOnce(new Error('offline'));
  await useStore.getState().refreshEntries();
  expect(useStore.getState()).toMatchObject({ entries: [entry('kept')], entry: entry('kept'), libraryError: 'nav.entriesFailed', libraryPath: ['root', 'nested'] });
  request.mockResolvedValueOnce([entry('kept'), entry('new')]); await useStore.getState().refreshEntries();
  expect(useStore.getState()).toMatchObject({ entryId: 'kept', libraryError: null, libraryPath: ['root', 'nested'] });
  expect(useStore.getState().entries).toHaveLength(2);
});

it.each([false, true])('settles collection refresh after folder navigation (failure=%s)', async fail => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const result = deferred(); request.mockReturnValueOnce(result.promise);
  const pending = useStore.getState().refreshEntries();
  useStore.getState().goToPath(1);
  useStore.getState().enterFolder('another');
  if (fail) result.reject(new Error('offline')); else result.resolve([entry('new')]);
  await pending;
  expect(useStore.getState()).toMatchObject({ libraryPath: ['root', 'another'], entryId: 'kept',
    entries: [entry(fail ? 'kept' : 'new')], libraryLoading: false,
    libraryError: fail ? 'nav.entriesFailed' : null });
});

it('does not revive a list refresh after leaving and returning to the library', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const result = deferred(); request.mockReturnValueOnce(result.promise);
  const pending = useStore.getState().refreshEntries();
  useStore.getState().setNav('chat'); useStore.getState().setNav('library');
  result.resolve([entry('stale')]); await pending;
  expect(useStore.getState().entries).toEqual([entry('kept')]);
});

it('discards disconnected list, collection and entry responses without losing visible data', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const lists = deferred(), collections = deferred(), detail = deferred();
  request.mockImplementation(req => req.kind === 'library.collections' ? collections.promise : req.kind === 'library.entry' ? detail.promise : lists.promise);
  const list = useStore.getState().refreshEntries(), sidebar = useStore.getState().refreshCollections();
  const open = useStore.getState().openEntry('late', 'work');
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'offline' });
  lists.resolve([]); collections.resolve([]); detail.resolve(entry('late'));
  await Promise.all([list, sidebar, open]);
  expect(useStore.getState()).toMatchObject({ entries: [entry('kept')], entryId: 'kept', collections: [{ id: 'work' }],
    libraryLoading: false, collectionsLoading: false, libraryError: 'nav.entriesFailed', collectionsError: 'nav.collectionsFailed' });
});

it('refreshes an open folder on engine ready without resetting its selected document', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockImplementation(req => Promise.resolve(req.kind === 'app.bootstrap' ? { recoveryCopy: '/copy' }
    : req.kind === 'library.entries' ? [entry('kept'), entry('new')]
    : req.kind === 'library.collections' ? [{ id: 'work', count: 2 }] : []));
  useStore.getState().handleEvent({ kind: 'engine.ready' });
  await vi.waitFor(() => expect(useStore.getState().entries).toHaveLength(2));
  await vi.waitFor(() => expect(useStore.getState().collections[0].count).toBe(2));
  expect(useStore.getState()).toMatchObject({ entryId: 'kept', libraryPath: ['root', 'nested'], libraryError: null, collectionsError: null });
});

it('lets folder loading finish while background queue updates continue', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const initial = deferred(), trailing = deferred(); let reads = 0;
  request.mockImplementation(req => req.kind === 'library.entries'
    ? ++reads === 1 ? initial.promise : trailing.promise : Promise.resolve([]));
  const opening = useStore.getState().openCollection('work');
  for (let i = 0; i < 20; i++) useStore.getState().handleEvent({ kind: 'queue.update', digest: {} as never });
  initial.resolve([entry('visible')]); await opening;
  expect(useStore.getState()).toMatchObject({ libraryLoading: false, entries: [entry('visible')] });
  expect(reads).toBeLessThanOrEqual(2);
  trailing.resolve([entry('latest')]);
  await vi.waitFor(() => expect(useStore.getState().entries).toEqual([entry('latest')]));
});

it('keeps one visible notice for repeated identical engine warnings', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  for (let i = 0; i < 30; i++) useStore.getState().handleEvent({ kind: 'engine.notice', level: 'warning', text: 'library: skipped unchanged legacy output' });
  expect(useStore.getState().notices).toHaveLength(1);
});
