import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { SessionMeta } from '../desktop/src/shared/protocol.js';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({ default: { changeLanguage: vi.fn(), t: (key: string) => key }, storedLangPref: () => 'en', resolveLang: () => 'en' }));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
const meta = (id: string): SessionMeta => ({ id, title: id, createdAt: '2026-01-01', updatedAt: '2026-01-01', model: 'old-model', msgCount: 1 });
beforeEach(async () => {
  request.mockReset();
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'reset' });
  useStore.setState({ sessions: [meta('old'), meta('next')], chat: {}, activeSession: 'old', nav: 'chat', notices: [] });
});
it('shows the canonical title acknowledged by the actual persistence layer', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockResolvedValueOnce({ ok: true, title: 'Normalized title' });
  await useStore.getState().renameSession('old', ' Normalized   title ');
  expect(useStore.getState().sessions[0].title).toBe('Normalized title');
});
it('keeps history and selection after rejected rename or deletion', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const sessions = useStore.getState().sessions;
  request.mockRejectedValue(new Error('disk write denied'));
  await expect(useStore.getState().renameSession('old', 'new')).rejects.toThrow('denied');
  await expect(useStore.getState().deleteSession('old')).rejects.toThrow('denied');
  expect(useStore.getState()).toMatchObject({ sessions, activeSession: 'old' });
});
it('loads the previously unopened replacement history after deleting the active session', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockResolvedValueOnce(true).mockResolvedValueOnce({ meta: meta('next'), display: [{ role: 'user', text: 'retained question' }] });
  await useStore.getState().deleteSession('old');
  expect(request.mock.calls.map(([value]) => value)).toEqual([{ kind: 'session.delete', sessionId: 'old' }, { kind: 'session.resume', sessionId: 'next' }]);
  expect(useStore.getState()).toMatchObject({ activeSession: 'next', sessions: [meta('next')], chat: { next: { loaded: true, items: [expect.objectContaining({ kind: 'user', text: 'retained question' })] } } });
});
it('does not navigate away from another page after a delayed deletion', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (value: boolean) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const removing = useStore.getState().deleteSession('old');
  useStore.setState({ nav: 'library' }); finish(true); await removing;
  expect(useStore.getState()).toMatchObject({ nav: 'library', activeSession: null, sessions: [meta('next')] });
  expect(request).toHaveBeenCalledTimes(1);
});
it.each(['rename', 'delete'])('discards a late %s acknowledgement after Engine disconnection', async action => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const changing = action === 'rename' ? useStore.getState().renameSession('old', 'stale') : useStore.getState().deleteSession('old');
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'restart' });
  useStore.setState({ sessions: [{ ...meta('old'), title: 'fresh' }] });
  finish(action === 'rename' ? { ok: true, title: 'stale' } : true); await changing;
  expect(useStore.getState().sessions).toEqual([{ ...meta('old'), title: 'fresh' }]);
  expect(request).toHaveBeenCalledTimes(1);
});
it.each(['rename', 'delete'])('does not let an in-flight list undo a completed %s', async action => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (value: SessionMeta[]) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const listing = useStore.getState().refreshSessions();
  if (action === 'rename') {
    request.mockResolvedValueOnce({ ok: true, title: 'saved' }); await useStore.getState().renameSession('old', 'saved');
  } else {
    useStore.setState({ activeSession: 'next' });
    request.mockResolvedValueOnce(true); await useStore.getState().deleteSession('old');
  }
  finish([meta('old'), meta('next')]); await listing;
  expect(useStore.getState().sessions).toEqual(action === 'rename' ? [{ ...meta('old'), title: 'saved' }, meta('next')] : [meta('next')]);
});
it('keeps the latest list and ignores a response from a disconnected Engine', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let first!: (value: SessionMeta[]) => void;
  request.mockReturnValueOnce(new Promise(resolve => { first = resolve; })).mockResolvedValueOnce([meta('latest')]);
  const old = useStore.getState().refreshSessions(); await useStore.getState().refreshSessions();
  first([meta('stale')]); await old;
  expect(useStore.getState().sessions).toEqual([meta('latest')]);
  request.mockReturnValueOnce(new Promise(resolve => { first = resolve; }));
  const beforeDisconnect = useStore.getState().refreshSessions();
  useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'gone' });
  const disconnected = useStore.getState().sessions;
  expect(disconnected).toEqual([{ ...meta('latest'), busy: false, pendingApprovalId: undefined }]);
  first([]); await beforeDisconnect;
  expect(useStore.getState().sessions).toBe(disconnected);
});
it('reports failed reads without replacing cached history, then recovers on explicit retry', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  const cached = useStore.getState().sessions;
  request.mockRejectedValueOnce(new Error('private filesystem detail'));
  const listing = useStore.getState().refreshSessions();
  expect(useStore.getState()).toMatchObject({ sessionsLoading: true, sessionsError: null, sessions: cached });
  await expect(listing).rejects.toThrow('private filesystem detail');
  expect(useStore.getState()).toMatchObject({ sessionsLoading: false, sessionsError: 'sessions.loadFailed', sessions: cached });
  request.mockResolvedValueOnce([meta('retry')]); await useStore.getState().refreshSessions();
  expect(useStore.getState()).toMatchObject({ sessionsLoading: false, sessionsError: null, sessions: [meta('retry')] });
});
it('distinguishes an initial failed read from a successful empty list', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store'); useStore.setState({ sessions: [] });
  request.mockRejectedValueOnce(new Error('permission denied'));
  await expect(useStore.getState().refreshSessions()).rejects.toThrow();
  expect(useStore.getState()).toMatchObject({ sessions: [], sessionsLoading: false, sessionsError: 'sessions.loadFailed' });
  request.mockResolvedValueOnce([]); await useStore.getState().refreshSessions();
  expect(useStore.getState()).toMatchObject({ sessions: [], sessionsLoading: false, sessionsError: null });
  expect(request.mock.calls.every(([r]) => r.kind === 'session.list')).toBe(true);
});
it('does not let an earlier failed read replace a successful retry', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let fail!: (error: Error) => void;
  request.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; })).mockResolvedValueOnce([meta('new')]);
  const old = useStore.getState().refreshSessions(); const rejected = expect(old).rejects.toThrow('old failure');
  await useStore.getState().refreshSessions(); fail(new Error('old failure')); await rejected;
  expect(useStore.getState()).toMatchObject({ sessions: [meta('new')], sessionsLoading: false, sessionsError: null });
});
it('finishes loading state when a mutation supersedes an in-flight list', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (value: SessionMeta[]) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({ ok: true, title: 'saved' });
  const listing = useStore.getState().refreshSessions(); await useStore.getState().renameSession('old', 'saved');
  expect(useStore.getState().sessionsLoading).toBe(false);
  finish([]); await listing;
  expect(useStore.getState().sessions[0].title).toBe('saved');
});
it.each(['session.turnDone', 'session.approvalRequest', 'session.approvalSettled'] as const)('handles a failed automatic list refresh after %s', async kind => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockRejectedValue(new Error('read failure'));
  if (kind === 'session.turnDone') useStore.getState().handleEvent({ kind, sessionId: 'old' });
  else if (kind === 'session.approvalRequest') useStore.getState().handleEvent({ kind, sessionId: 'old', approvalId: 'approval', approvalKind: 'exec', path: 'test', preview: '' });
  else useStore.getState().handleEvent({ kind, sessionId: 'old', approvalId: 'approval', answer: 'no' });
  await vi.waitFor(() => expect(useStore.getState()).toMatchObject({ sessionsLoading: false, sessionsError: 'sessions.loadFailed' }));
});
