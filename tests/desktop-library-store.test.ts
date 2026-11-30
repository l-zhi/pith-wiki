import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({
  default: { changeLanguage: vi.fn(), t: (key: string) => key }, storedLangPref: () => 'en', resolveLang: () => 'en',
}));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => { request.mockReset(); });
const entry = (id: string) => ({ id, collection: 'work', subpath: 'nested', wikiPath: `work/nested/${id}.md`, title: id });

describe('library navigation', () => {
  it('opens tag search without leaving the reader and resets tags for an ordinary search', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const current = entry('reading');
    const path = ['Projects'];
    useStore.setState({ nav: 'library', collection: 'work', libraryPath: path, entry: current, globalSearchOpen: false });
    const tags = ['Claude Code', '多智能体', 'Claude Code'];
    useStore.getState().openLibrarySearch(tags);
    tags.push('later mutation');
    expect(useStore.getState()).toMatchObject({ globalSearchOpen: true, globalSearchTags: ['Claude Code', '多智能体'],
      nav: 'library', collection: 'work', entry: current });
    expect(useStore.getState().libraryPath).toBe(path);
    useStore.getState().openLibrarySearch();
    expect(useStore.getState()).toMatchObject({ globalSearchOpen: true, globalSearchTags: [] });
    expect(request).not.toHaveBeenCalled();
  });
  it('keeps the filtered parent folder when reading a descendant and still locates an ordinary search result', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const root = ['/sources/notes', 'work'];
    const chosen = { ...entry('same'), browseRoot: root, browsePath: [...root, 'Projects', 'Design'] };
    const duplicate = { ...chosen, wikiPath: 'work/another/same.md', title: 'same ID, another physical file' };
    const path = ['Projects'];
    useStore.setState({ nav: 'library', collection: 'work', libraryPath: path, entries: [chosen, duplicate] });
    request.mockResolvedValueOnce({ ...chosen, title: 'Updated chosen' });
    expect(await useStore.getState().openEntry(chosen.id, 'work', chosen.wikiPath, undefined, undefined, undefined,
      { preserveBrowsePath: true })).toBe(true);
    expect(useStore.getState().libraryPath).toBe(path);
    expect(useStore.getState().entries.map(row => row.title)).toEqual(['Updated chosen', duplicate.title]);
    request.mockResolvedValueOnce(chosen);
    expect(await useStore.getState().openEntry(chosen.id, 'work', chosen.wikiPath)).toBe(true);
    expect(useStore.getState().libraryPath).toEqual(['Projects', 'Design']);
  });
  it('does not retain a folder with only a string-prefix match when opening another folder', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const chosen = { ...entry('outside'), subpath: '20240/notes' };
    useStore.setState({ nav: 'library', collection: 'work', libraryPath: ['2024'], entries: [chosen] });
    request.mockResolvedValueOnce(chosen);
    await useStore.getState().openEntry(chosen.id, 'work', chosen.wikiPath, undefined, undefined, undefined,
      { preserveBrowsePath: true });
    expect(useStore.getState().libraryPath).toEqual(['20240', 'notes']);
  });
  it('resets folder filters for a same-folder search or collection re-entry, but keeps them while reading filtered results', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const chosen = entry('same-folder');
    useStore.setState({ nav: 'library', collection: 'work', libraryPath: ['nested'], libraryBrowseRevision: 10, entries: [chosen] });
    request.mockResolvedValueOnce(chosen);
    await useStore.getState().openEntry(chosen.id, 'work', chosen.wikiPath, undefined, undefined, undefined,
      { preserveBrowsePath: true });
    expect(useStore.getState()).toMatchObject({ libraryPath: ['nested'], libraryBrowseRevision: 10 });
    request.mockResolvedValueOnce(chosen);
    await useStore.getState().openEntry(chosen.id, 'work', chosen.wikiPath);
    expect(useStore.getState()).toMatchObject({ libraryPath: ['nested'], libraryBrowseRevision: 11 });
    request.mockResolvedValueOnce([chosen]);
    await useStore.getState().openCollection('work');
    expect(useStore.getState()).toMatchObject({ libraryPath: [], libraryBrowseRevision: 12 });
  });
  it('locates the new collection even when an open requested preserving the old folder', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const chosen = { ...entry('other'), collection: 'other', subpath: 'Projects/Design', wikiPath: 'other/one.md' };
    useStore.setState({ nav: 'library', collection: 'work', libraryPath: ['Projects'], entries: [] });
    request.mockResolvedValueOnce(chosen).mockResolvedValueOnce([chosen]);
    await useStore.getState().openEntry(chosen.id, 'other', chosen.wikiPath, undefined, undefined, undefined,
      { preserveBrowsePath: true });
    expect(useStore.getState()).toMatchObject({ collection: 'other', libraryPath: ['Projects', 'Design'], entries: [chosen] });
  });
  it('updates only the selected source job when source rows share a legacy ID', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const first = { ...entry('shared'), wikiPath: undefined, sourceJobId: 'job-one' };
    const second = { ...first, sourceJobId: 'job-two', title: 'Second source' };
    useStore.setState({ nav: 'library', collection: 'work', libraryPath: [], entries: [first, second] });
    request.mockResolvedValueOnce({ ...second, title: 'Updated second source' });
    await useStore.getState().openEntry(second.id, 'work', undefined, second.sourceJobId, undefined, undefined,
      { preserveBrowsePath: true });
    expect(useStore.getState().entries).toEqual([first, { ...second, title: 'Updated second source' }]);
    expect(useStore.getState().libraryPath).toEqual([]);
  });
  it('does not restore a filtered folder after a later folder navigation', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ nav: 'library', collection: 'work', libraryPath: ['Projects'], entries: [] });
    let finish!: (value: unknown) => void;
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = useStore.getState().openEntry('late', 'work', 'work/late.md', undefined, undefined, undefined,
      { preserveBrowsePath: true });
    useStore.getState().enterFolder('Other');
    finish({ ...entry('late'), subpath: 'Projects/Design' });
    expect(await pending).toBe(false);
    expect(useStore.getState().libraryPath).toEqual(['Projects', 'Other']);
  });
  it('opens a nested source at its collection-relative level and returns to the collection root', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ collection: 'work', entries: [] });
    const sourceEntry = { ...entry('old'), browseRoot: ['/sources/notes', 'work'], browsePath: ['/sources/notes', 'work', 'Projects', 'Design'] };
    request.mockResolvedValueOnce(sourceEntry);
    expect(await useStore.getState().openEntry('old', 'work', 'work/nested/old.md')).toBe(true);
    expect(useStore.getState().libraryPath).toEqual(['Projects', 'Design']);
    useStore.getState().goToPath(1);
    expect(useStore.getState().libraryPath).toEqual(['Projects']);
    useStore.getState().goToPath(0);
    expect(useStore.getState().libraryPath).toEqual([]);
  });
  it('locates a search selection in its source folder while opening the exact Wiki identity', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ collection: 'work', entries: [] });
    const sourceEntry = { ...entry('old'), browsePath: ['/sources/notes', 'Projects'] };
    request.mockResolvedValueOnce(sourceEntry);
    expect(await useStore.getState().openEntry('old', 'work', 'work/nested/old.md')).toBe(true);
    expect(request.mock.calls[0][0]).toEqual({ kind: 'library.entry', id: 'old', collection: 'work', wikiPath: 'work/nested/old.md' });
    expect(useStore.getState().libraryPath).toEqual(['/sources/notes', 'Projects']);
    expect(useStore.getState().entry?.wikiPath).toBe('work/nested/old.md');
  });
  it('opens a chat output through the physical-file resolver and ignores a late result after navigation', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const output = { ...entry('file:results/report.html'), collection: 'results', wikiPath: 'results/report.html', subpath: '', outputFile: { bytes: 20, extension: 'HTML' } };
    useStore.setState({ nav: 'chat', collection: 'results', entries: [output], notices: [] });
    request.mockResolvedValueOnce(output).mockResolvedValueOnce({ ...output, content: '<p>report</p>' });
    expect(await useStore.getState().openOutput('/wiki/results/report.html')).toBe(true);
    expect(useStore.getState().entry?.wikiPath).toBe('results/report.html'); expect(useStore.getState().nav).toBe('library');
    expect(request.mock.calls.map(call => call[0].kind)).toEqual(['library.resolveOutput', 'library.entry']);
    let finish!: (value: unknown) => void;
    request.mockReset().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = useStore.getState().openOutput('/wiki/results/late.html');
    useStore.getState().setNav('chat'); finish(output); expect(await pending).toBe(false);
    expect(useStore.getState().nav).toBe('chat'); expect(request).toHaveBeenCalledOnce();
  });

  it('refreshes an open output list when a background conversation finishes writing files', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ nav: 'library', collection: 'results', entries: [], graph: null });
    const output = { ...entry('file:results/report.html'), collection: 'results', wikiPath: 'results/report.html' };
    request.mockImplementation(req => Promise.resolve(req.kind === 'library.entries' ? [output] : []));
    useStore.getState().handleEvent({ kind: 'session.turnDone', sessionId: 'writer' });
    await vi.waitFor(() => expect(useStore.getState().entries).toEqual([output]));
  });

  it('shows a missing related session error in chat and allows a subsequent successful retry', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ nav: 'library', activeSession: null, chat: {} });
    request.mockRejectedValueOnce(new Error('session no longer exists'));
    await expect(useStore.getState().selectSession('origin')).rejects.toThrow('session no longer exists');
    expect(useStore.getState().nav).toBe('chat');
    expect(useStore.getState().chat.origin).toMatchObject({ loaded: false, readOnly: true, busy: false,
      items: [expect.objectContaining({ kind: 'note', text: expect.stringContaining('session no longer exists') })] });
    request.mockResolvedValueOnce({ meta: { id: 'origin' }, display: [{ role: 'assistant', text: 'Restored' }] });
    await useStore.getState().selectSession('origin');
    expect(useStore.getState().chat.origin).toMatchObject({ loaded: true, readOnly: undefined,
      items: [expect.objectContaining({ kind: 'assistant', text: 'Restored' })] });
  });

  it('keeps the selected excerpt when a source becomes Wiki and clears it on ordinary navigation', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const anchor = { version: 1 as const, revision: 'a'.repeat(64), start: 2, end: 7, quote: 'quote' };
    useStore.setState({ collection: 'work', entries: [] });
    request.mockResolvedValueOnce(entry('generated')).mockResolvedValueOnce([entry('generated')]);
    await useStore.getState().openEntry('job', 'work', undefined, 'job', anchor);
    expect(useStore.getState().entrySourceAnchor).toEqual(anchor);
    request.mockResolvedValueOnce(entry('generated'));
    await useStore.getState().openEntry('generated', 'work', 'work/nested/generated.md');
    expect(useStore.getState().entrySourceAnchor).toBeUndefined();
    useStore.setState({ entrySourceAnchor: anchor }); request.mockResolvedValueOnce([]);
    await useStore.getState().openCollection('other');
    expect(useStore.getState().entrySourceAnchor).toBeUndefined();
  });

  it('does not attach a late citation to a later selected document', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ collection: 'work', entries: [] });
    let complete!: (value: unknown) => void;
    request.mockReturnValueOnce(new Promise(resolve => { complete = resolve; })).mockResolvedValueOnce(entry('later'));
    const old = useStore.getState().openEntry('old', 'work', undefined, undefined,
      { version: 1, revision: 'a'.repeat(64), start: 0, end: 5, quote: 'quote' });
    await useStore.getState().openEntry('later', 'work'); complete(entry('old')); await old;
    expect(useStore.getState().entry?.id).toBe('later'); expect(useStore.getState().entrySourceAnchor).toBeUndefined();
  });

  it('refreshes failed-source rows even with no completed tasks and ignores a reading refresh after navigation', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const raw = { ...entry('job-1'), wikiPath: undefined, sourceJobId: 'job-1' };
    const digest = { counts: { pending: 0, running: 0, completed: 0, dead: 1 }, dead: [], workerMode: 'self' as const };
    useStore.setState({ collection: 'work', nav: 'library', entry: raw, entries: [], graph: null, queue: digest });
    let complete!: (value: unknown) => void;
    request.mockImplementation(req => req.kind === 'library.sourceDocument'
      ? new Promise(resolve => { complete = resolve; }) : Promise.resolve(req.kind === 'library.entries' ? [raw] : []));
    useStore.getState().handleEvent({ kind: 'queue.update', digest });
    await vi.waitFor(() => expect(useStore.getState().entries).toEqual([raw]));
    useStore.getState().setNav('chat'); complete(entry('finished')); await Promise.resolve();
    expect(useStore.getState().nav).toBe('chat'); expect(useStore.getState().entry).toEqual(raw);
  });
  it('opens a source by job identity and replaces its stale row when a real Wiki is ready', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const raw = { ...entry('job-1'), wikiPath: undefined, sourceJobId: 'job-1' };
    useStore.setState({ collection: 'work', entries: [raw] });
    request.mockResolvedValueOnce(raw);
    expect(await useStore.getState().openEntry('job-1', 'work', undefined, 'job-1')).toBe(true);
    expect(request.mock.calls[0][0]).toEqual({ kind: 'library.sourceDocument', jobId: 'job-1' });
    const wiki = entry('finished'); request.mockResolvedValueOnce(wiki).mockResolvedValueOnce([wiki]);
    expect(await useStore.getState().openEntry('job-1', 'work', undefined, 'job-1')).toBe(true);
    expect(useStore.getState().entries).toEqual([wiki]); expect(useStore.getState().entry).toEqual(wiki);
  });
  it('shows a newly created document in the current collection before the background list refresh arrives', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ collection: 'work', entries: [entry('old')] });
    request.mockResolvedValueOnce(entry('created'));
    await useStore.getState().openEntry('created', 'work', 'work/nested/created.md');
    expect(useStore.getState().entries.map(e => e.id)).toEqual(['created', 'old']);
  });
  it('updates the row after an explicit edit without changing collection', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const old = entry('edited'); useStore.setState({ collection: 'work', entries: [old] });
    request.mockResolvedValueOnce({ ...old, title: '已保存标题' });
    await useStore.getState().openEntry(old.id, old.collection, old.wikiPath);
    expect(useStore.getState().entries[0].title).toBe('已保存标题');
  });
  it('ignores an edit-triggered list refresh after switching collections', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ nav: 'library', collection: 'old', entries: [], graph: null });
    let complete!: (rows: unknown[]) => void;
    request.mockImplementation(req => req.kind === 'library.entries' && req.collection === 'old'
      ? new Promise(resolve => { complete = resolve; }) : Promise.resolve([]));
    useStore.getState().handleEvent({ kind: 'library.changed', wikiPath: 'old/one.md' });
    await useStore.getState().openCollection('new');
    complete([entry('old')]); await Promise.resolve();
    expect(useStore.getState()).toMatchObject({ collection: 'new', entries: [] });
  });
  it('does not open an arbitrary first article when entering a collection', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    request.mockResolvedValue([entry('a')]);
    await useStore.getState().openCollection('work');
    expect(request).toHaveBeenCalledTimes(1);
    expect(useStore.getState()).toMatchObject({ collection: 'work', entry: null, libraryPath: [], libraryLoading: false });
  });

  it('ignores a stale collection response after later navigation', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    let complete!: (entries: unknown[]) => void;
    request.mockReturnValueOnce(new Promise(resolve => { complete = resolve; })).mockResolvedValueOnce([]);
    const first = useStore.getState().openCollection('old');
    await useStore.getState().openCollection('new');
    complete([entry('old')]);
    await first;
    expect(useStore.getState()).toMatchObject({ collection: 'new', entries: [] });
  });

  it('opens the chosen physical result and locates its folder', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const chosen = entry('same');
    request.mockResolvedValueOnce(chosen).mockResolvedValueOnce([chosen]);
    expect(await useStore.getState().openEntry('same', 'work', chosen.wikiPath)).toBe(true);
    expect(request.mock.calls[0][0]).toEqual({ kind: 'library.entry', id: 'same', collection: 'work', wikiPath: chosen.wikiPath });
    expect(useStore.getState()).toMatchObject({ entry: chosen, collection: 'work', libraryPath: ['nested'], nav: 'library' });
  });

  it('does not reopen an article when the user has already left for chat', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    let complete!: (value: unknown) => void;
    request.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const opening = useStore.getState().openEntry('late');
    useStore.getState().setNav('chat');
    complete(entry('late'));
    expect(await opening).toBe(false);
    expect(useStore.getState().nav).toBe('chat');
  });
});

describe('opening a scheduled conversation', () => {
  it('restores an active approval and current busy state from the engine snapshot', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ chat: {} });
    request.mockResolvedValue({ meta: { busy: true }, display: [{ role: 'user', text: 'scheduled input' }],
      pendingApproval: { id: 'approval-1', kind: 'exec', path: 'tool', preview: 'operation' } });
    await useStore.getState().selectSession('scheduled');
    expect(useStore.getState().chat.scheduled).toMatchObject({ loaded: true, busy: true });
    expect(useStore.getState().chat.scheduled.items).toContainEqual(expect.objectContaining({ kind: 'approval', approvalId: 'approval-1', decided: null }));
  });
  it('preserves an approval already received while loading the conversation', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ chat: {} });
    let finish!: (value: unknown) => void;
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([]);
    const loading = useStore.getState().selectSession('scheduled');
    useStore.getState().handleEvent({ kind: 'session.approvalRequest', sessionId: 'scheduled', approvalId: 'later', approvalKind: 'exec', path: 'tool', preview: 'operation' });
    finish({ meta: { busy: false }, display: [] });
    await loading;
    expect(useStore.getState().chat.scheduled.items).toContainEqual(expect.objectContaining({ kind: 'approval', approvalId: 'later' }));
  });
});

describe('explicit API continuation', () => {
  const available = { kind: 'api' as const, id: 'a'.repeat(64), provider: 'a', model: 'model-a' };
  const runtimeSelection = { revision: 'old-revision', available };
  it('keeps recorded reply models across selection, incoming replies and history reload', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const previous = { ...available, id: 'b'.repeat(64), provider: 'previous', model: 'previous-model' };
    const display = [
      { role: 'assistant', text: 'legacy response' },
      { role: 'assistant', text: 'earlier API response', runtime: previous },
    ];
    useStore.setState({ chat: {}, notices: [] });
    request.mockResolvedValueOnce({ meta: { runtimeSelection }, display });
    await useStore.getState().selectSession('models');
    request.mockResolvedValueOnce({ meta: { id: 'models', runtime: available }, display });
    await useStore.getState().selectSessionRuntime('models');
    useStore.getState().handleEvent({ kind: 'session.assistantText', sessionId: 'models', text: 'new API response', final: true, runtime: available });
    const models = () => useStore.getState().chat.models.items.filter(item => item.kind === 'assistant').map(item => item.runtime);
    expect(models()).toEqual([undefined, previous, available]);
    useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'restart' });
    request.mockResolvedValueOnce({ meta: { runtime: available }, display: [...display, { role: 'assistant', text: 'new API response', runtime: available }] });
    await useStore.getState().selectSession('models');
    expect(models()).toEqual([undefined, previous, available]);
  });
  it('keeps history readable, blocks premature input and sends the selected runtime and revision', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ chat: {}, notices: [] });
    request.mockResolvedValueOnce({ meta: { runtimeSelection }, display: [{ role: 'assistant', text: 'old response' }] });
    await useStore.getState().selectSession('legacy');
    const before = useStore.getState().chat.legacy.items;
    request.mockClear(); await useStore.getState().send('premature');
    expect(request).not.toHaveBeenCalled(); expect(useStore.getState().chat.legacy.items).toEqual(before);
    request.mockResolvedValueOnce({ meta: { id: 'legacy', runtime: available }, display: [] });
    await useStore.getState().selectSessionRuntime('legacy');
    expect(request).toHaveBeenCalledWith({ kind: 'session.selectRuntime', sessionId: 'legacy', runtimeId: available.id, expectedRevision: 'old-revision' });
    expect(useStore.getState().chat.legacy.runtimeSelection).toBeUndefined();
    expect(useStore.getState().chat.legacy.items).toEqual(before);
  });
  it('ignores a selection receipt from an engine that has disconnected', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ chat: {}, notices: [] });
    request.mockResolvedValueOnce({ meta: { runtimeSelection }, display: [] });
    await useStore.getState().selectSession('legacy');
    let finish!: (result: unknown) => void;
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = useStore.getState().selectSessionRuntime('legacy');
    useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'restarting' });
    useStore.getState().setNav('settings');
    finish({ meta: { id: 'legacy' }, display: [] }); await pending;
    expect(useStore.getState().chat.legacy).toMatchObject({ loaded: false, runtimeSelection });
    expect(useStore.getState().nav).toBe('settings');
  });
  it('does not overwrite reloaded history with a late failed resume from an old engine', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ chat: {} });
    let fail!: (error: Error) => void;
    request.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    const first = useStore.getState().selectSession('legacy');
    const rejected = expect(first).rejects.toThrow('old engine stopped');
    useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'restarting' });
    request.mockResolvedValueOnce({ meta: { runtimeSelection }, display: [{ role: 'assistant', text: 'restored' }] });
    await useStore.getState().selectSession('legacy');
    fail(new Error('old engine stopped')); await rejected;
    expect(useStore.getState().chat.legacy).toMatchObject({ loaded: true, runtimeSelection });
    expect(useStore.getState().chat.legacy.items).toEqual([expect.objectContaining({ kind: 'assistant', text: 'restored' })]);
  });
});

describe('engine disconnection', () => {
  it('ends stale busy and approval UI without discarding visible conversation text', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ chat: { running: { items: [
      { id: 'answer', kind: 'assistant', text: 'already visible' },
      { id: 'approve', kind: 'approval', approvalId: 'a1', approvalKind: 'exec', path: 'tool', preview: 'command', decided: null },
    ], busy: true, loaded: true, activity: 'working', usage: { inTok: 1, outTok: 1 } } } });
    useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'Engine crashed; review unfinished work.' });
    const chat = useStore.getState().chat.running;
    expect(chat).toMatchObject({ busy: false, loaded: false, activity: null });
    expect(chat.items[0]).toEqual({ id: 'answer', kind: 'assistant', text: 'already visible' });
    expect(chat.items[1]).toMatchObject({ kind: 'note' });
    expect(request).not.toHaveBeenCalled();
  });
});

it('shows preservation warnings and prevents sending from read-only legacy history', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ chat: {} });
  request.mockResolvedValueOnce({ meta: { readOnly: true, warnings: ['原始记录已保留'] }, display: [{ role: 'user', text: 'recoverable' }] });
  await useStore.getState().selectSession('legacy-readonly');
  expect(useStore.getState().chat['legacy-readonly']).toMatchObject({ readOnly: true, loaded: true });
  expect(useStore.getState().chat['legacy-readonly'].items).toContainEqual(expect.objectContaining({ kind: 'note', text: '原始记录已保留' }));
  request.mockClear();
  await useStore.getState().send('must not send');
  expect(request).not.toHaveBeenCalled();
});

it('clears busy after a rejected turn receipt and preserves the visible unsent input', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ activeSession: 'rejected', chat: {} });
  request.mockRejectedValueOnce(new Error('session changed on disk'));
  await useStore.getState().send('keep this input');
  expect(useStore.getState().chat.rejected).toMatchObject({ busy: false, loaded: false });
  expect(useStore.getState().chat.rejected.items).toContainEqual(expect.objectContaining({ kind: 'user', text: 'keep this input' }));
  expect(useStore.getState().chat.rejected.items).toContainEqual(expect.objectContaining({ kind: 'error', text: 'session changed on disk' }));
});

it('bootstraps a recovery reader without creating or resuming a writable conversation', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ sessions: [], chat: {}, activeSession: null });
  request.mockImplementation(req => Promise.resolve(req.kind === 'app.bootstrap'
    ? { recoveryCopy: '/copy', needsOnboarding: false }
    : req.kind === 'queue.digest' ? { counts: { pending: 0, running: 0, completed: 0, dead: 0 } } : []));
  await useStore.getState().bootstrap();
  expect(request.mock.calls.map(call => call[0].kind)).toEqual(['app.bootstrap', 'library.collections', 'session.list', 'queue.digest']);
  expect(useStore.getState().activeSession).toBeNull();
});

it('allows local browsing without saving credentials or pretending a model is configured', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const setItem = vi.fn(); vi.stubGlobal('localStorage', { getItem: () => null, setItem });
  useStore.setState({ boot: { ready: false, needsOnboarding: true, provider: 'deepseek', model: 'unused', wikiRoot: '/wiki', workspaceRoot: '/workspace', providers: [] }, onboardingDismissed: false,
    collections: [{ id: 'output', count: 1, output: true, watch: false }, { id: 'work', count: 1, output: false, watch: false }], nav: 'chat', activeSession: null });
  request.mockResolvedValue([entry('old')]);
  await useStore.getState().skipOnboarding();
  expect(useStore.getState()).toMatchObject({ onboardingDismissed: true, nav: 'library', collection: 'work',
    boot: { ready: false, needsOnboarding: true }, activeSession: null });
  expect(setItem).toHaveBeenCalledWith('pith-onboarding-dismissed', '1');
  expect(request.mock.calls.map(call => call[0].kind)).toEqual(['library.entries']);
});

it('keeps browsing after a keyless host restarts without auto-resuming history', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ onboardingDismissed: true, collection: null, nav: 'chat', activeSession: null });
  request.mockImplementation(req => Promise.resolve(req.kind === 'app.bootstrap' ? { ready: false, needsOnboarding: true }
    : req.kind === 'library.collections' ? [{ id: 'work', count: 1 }]
    : req.kind === 'session.list' ? [{ id: 'old' }]
    : req.kind === 'library.entries' ? [entry('old')] : {}));
  await useStore.getState().bootstrap();
  expect(useStore.getState()).toMatchObject({ nav: 'library', collection: 'work', activeSession: null });
  expect(request.mock.calls.map(call => call[0].kind)).not.toContain('session.resume');
  expect(request.mock.calls.map(call => call[0].kind)).not.toContain('session.create');
});

it('allows an empty local library even when the display preference cannot be persisted', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('storage unavailable'); } });
  useStore.setState({ onboardingDismissed: false, collections: [], collection: null, nav: 'chat' });
  await useStore.getState().skipOnboarding();
  expect(useStore.getState()).toMatchObject({ onboardingDismissed: true, nav: 'library' });
  expect(request).not.toHaveBeenCalled();
});


it.each([false, true])('reader-to-chat retains physical source identity (source-only=%s)', async sourceOnly => {
  const { useStore, parseScopeFromText } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ collection: 'work', entries: [], activeSession: 'existing',
    sessions: [{ id: 'existing', title: 'Existing', createdAt: '', updatedAt: '', model: 'test', msgCount: 0 }] });
  const detail = sourceOnly ? { ...entry('source:job'), sourceJobId: 'job', wikiPath: undefined } : { ...entry('same'), wikiPath: 'work/nested/second file.md' };
  request.mockResolvedValueOnce(detail);
  await useStore.getState().openEntry(detail.id, 'work', detail.wikiPath, detail.sourceJobId);
  request.mockClear();
  useStore.getState().openInChat(useStore.getState().entry!);
  const scope = parseScopeFromText(useStore.getState().composerDraft!, []);
  expect(sourceOnly ? scope?.sourceJobIds : scope?.wikiPaths).toEqual([sourceOnly ? 'job' : 'work/nested/second file.md']);
  expect(scope?.entryIds).toEqual([]); expect(useStore.getState().nav).toBe('chat');
  expect(request).not.toHaveBeenCalled();
});

it.each(['entry', 'list', 'failure'])('cancels result navigation while waiting for %s without changing the current reader', async phase => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const current = entry('current');
  useStore.setState({ nav: 'library', collection: 'work', entry: current, entryId: current.id, entries: [current], notices: [], libraryLoading: false });
  let complete!: (value: unknown) => void, fail!: (error: Error) => void;
  const waiting = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  const target = { ...entry('target'), collection: phase === 'list' ? 'other' : 'work' };
  if (phase === 'list') request.mockResolvedValueOnce(target).mockReturnValueOnce(waiting);
  else request.mockReturnValueOnce(waiting);
  const abort = new AbortController();
  const pending = useStore.getState().openEntry(target.id, target.collection, target.wikiPath, undefined, undefined, abort.signal);
  if (phase === 'list') await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  abort.abort();
  expect(useStore.getState().libraryLoading).toBe(false);
  if (phase === 'failure') fail(new Error('late read failure')); else complete(phase === 'list' ? [target] : target);
  expect(await pending).toBe(false);
  expect(useStore.getState()).toMatchObject({ nav: 'library', entry: current, entries: [current], collection: 'work', notices: [] });
});

it('does not let an old cancellation stop a later navigation, and refuses pre-cancelled opens', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ nav: 'chat', collection: 'work', entries: [], libraryLoading: false });
  const cancelled = new AbortController(); cancelled.abort();
  expect(await useStore.getState().openEntry('cancelled', 'work', undefined, undefined, undefined, cancelled.signal)).toBe(false);
  expect(request).not.toHaveBeenCalled();
  let first!: (value: unknown) => void, second!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(resolve => { first = resolve; })).mockReturnValueOnce(new Promise(resolve => { second = resolve; }));
  const abort = new AbortController();
  const old = useStore.getState().openEntry('old', 'work', undefined, undefined, undefined, abort.signal);
  const latest = useStore.getState().openEntry('new', 'work');
  abort.abort(); expect(useStore.getState().libraryLoading).toBe(true);
  first(entry('old')); expect(await old).toBe(false);
  second(entry('new')); expect(await latest).toBe(true);
  expect(useStore.getState().entry?.id).toBe('new');
});
