import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { EngineEvent, SessionMeta } from '../desktop/src/shared/protocol.js';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({ default: { changeLanguage: vi.fn(), t: (key: string) => key }, storedLangPref: () => 'en', resolveLang: () => 'en' }));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
const secret = 'private-content', warning = '资料权限已撤销，原记录保留。';
const meta: SessionMeta = { id: 'old', title: secret, createdAt: '2026-01-01', updatedAt: '2026-01-01', model: 'model', msgCount: 2 };
const deferred = () => { let resolve!: (value: unknown) => void, reject!: (error: Error) => void;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function state() { return (await import('../desktop/src/renderer/src/store')).useStore; }
beforeEach(async () => {
  const store = await state(); request.mockReset().mockResolvedValue([]);
  store.getState().handleEvent({ kind: 'engine.disconnected', reason: 'reset' });
  store.setState({ sessions: [meta], chat: {}, activeSession: 'old', nav: 'chat', notices: [], graph: null, collection: null });
});
const restrict = (store: Awaited<ReturnType<typeof state>>) => store.getState().handleEvent({ kind: 'session.accessChanged', sessionId: 'old', warning });

it('clears all cached body, approval, output, reference and activity content on restriction', async () => {
  const store = await state();
  store.setState({ chat: { old: { loaded: true, busy: true, activity: secret, usage: { inTok: 2, outTok: 1 }, items: [
    { id: 'a', kind: 'assistant', text: secret, refs: [{ id: 'doc', title: secret }] },
    { id: 'b', kind: 'artifact', path: secret, name: secret },
    { id: 'c', kind: 'approval', approvalId: 'ap1', approvalKind: 'exec', path: secret, preview: secret, decided: null },
  ] } } });
  restrict(store);
  expect(store.getState().chat.old).toMatchObject({ busy: false, activity: null, readOnly: true, items: [{ kind: 'note', text: warning }] });
  expect(JSON.stringify([store.getState().chat, store.getState().sessions])).not.toContain(secret);
  const events: EngineEvent[] = [
    { kind: 'session.assistantText', sessionId: 'old', text: secret, final: true },
    { kind: 'session.artifact', sessionId: 'old', path: secret, name: secret },
    { kind: 'session.refs', sessionId: 'old', refs: [{ id: 'doc', title: secret }] },
    { kind: 'session.toolRound', sessionId: 'old', name: 'read_file', argsPreview: secret, ok: true, preview: secret },
    { kind: 'session.approvalRequest', sessionId: 'old', approvalId: 'ap2', approvalKind: 'exec', path: secret, preview: secret },
    { kind: 'session.thinking', sessionId: 'old', text: secret },
    { kind: 'session.turnDone', sessionId: 'old', error: secret },
  ];
  for (const event of events) store.getState().handleEvent(event);
  expect(store.getState().chat.old.items).toHaveLength(1);
  expect(JSON.stringify(store.getState().chat)).not.toContain(secret);
});

it.each([false, true])('discards a pending history response or error after restriction (failure=%s)', async fail => {
  const store = await state(), pending = deferred(); request.mockReturnValueOnce(pending.promise);
  const opening = store.getState().selectSession('old').catch(() => {}); restrict(store);
  if (fail) pending.reject(new Error(secret));
  else pending.resolve({ meta, display: [{ role: 'assistant', text: secret }], pendingApproval: { id: 'ap', kind: 'exec', path: secret, preview: secret } });
  await opening;
  expect(store.getState().chat.old).toMatchObject({ readOnly: true, items: [{ kind: 'note', text: warning }] });
  expect(JSON.stringify(store.getState().chat)).not.toContain(secret);
});

it('invalidates an older sidebar list and rename acknowledgement', async () => {
  const store = await state(), list = deferred(), rename = deferred();
  request.mockReturnValueOnce(list.promise).mockReturnValueOnce(rename.promise);
  const reading = store.getState().refreshSessions(), renaming = store.getState().renameSession('old', secret);
  restrict(store); list.resolve([meta]); rename.resolve({ ok: true, title: secret }); await Promise.all([reading, renaming]);
  expect(store.getState().sessions[0].title).toBe('受限会话');
});

it('discards a delayed summary result and preserves the restriction after a delayed reset', async () => {
  const store = await state(), digest = deferred(), reset = deferred();
  request.mockReturnValueOnce(digest.promise).mockReturnValueOnce(reset.promise);
  const summarizing = store.getState().digestSession(), resetting = store.getState().resetSession();
  restrict(store); digest.resolve({ id: secret, collection: secret, title: secret }); reset.resolve({ ok: true });
  await Promise.all([summarizing, resetting]);
  expect(store.getState().chat.old).toMatchObject({ readOnly: true, items: [{ kind: 'note', text: warning }] });
});

it('reloads persisted history only after the host reports access restored', async () => {
  const store = await state(); restrict(store);
  request.mockImplementation(req => Promise.resolve(req.kind === 'session.list' ? [meta] : { meta, display: [{ role: 'assistant', text: secret }] }));
  store.getState().handleEvent({ kind: 'session.accessChanged', sessionId: 'old' });
  await vi.waitFor(() => expect(store.getState().chat.old.items).toContainEqual(expect.objectContaining({ kind: 'assistant', text: secret })));
  expect(store.getState().chat.old.readOnly).not.toBe(true); expect(store.getState().sessions[0].title).toBe(secret);
});
