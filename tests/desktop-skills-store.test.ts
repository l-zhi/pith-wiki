import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillCardDTO, SkillsDTO } from '../desktop/src/shared/protocol.js';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({
  default: { changeLanguage: vi.fn(), t: (key: string) => key }, storedLangPref: () => 'en', resolveLang: () => 'en',
}));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(async () => {
  request.mockReset();
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ skills: [skill], skillsBusy: false, skillsLoading: false, skillsError: null });
});
const skill: SkillCardDTO = { name: 'local-review', description: 'Existing custom skill', installed: true, requiredEnv: [], requires: [], testable: false };

describe('skill connection refresh', () => {
  it.each([true, false])('refreshes dependency badges after probe ok=%s, without replacing the chat', async (ok) => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    const chat = useStore.getState().chat;
    const card = { name: 'lark', installed: true, requires: [{ bin: 'lark-cli', present: true }] };
    const result = { ok, detail: ok ? 'connected' : 'Please log in' };
    request.mockReset().mockResolvedValueOnce(result).mockResolvedValueOnce({ skills: [card] });
    expect(await useStore.getState().testSkill('lark')).toEqual(result);
    expect(request.mock.calls.map(([req]) => req.kind)).toEqual(['skills.test', 'skills.list']);
    expect(useStore.getState().skills).toEqual([card]);
    expect(useStore.getState().chat).toBe(chat);
  });
});

it('a failed list retains known skills, reports the failure and can be refreshed', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockRejectedValueOnce(new Error('unavailable'));
  const reading = useStore.getState().loadSkills(); expect(useStore.getState().skillsLoading).toBe(true);
  await reading;
  expect(useStore.getState()).toMatchObject({ skills: [skill], skillsLoading: false, skillsError: 'skills.loadFailed' });
  request.mockResolvedValueOnce({ skills: [] }); await useStore.getState().loadSkills();
  expect(useStore.getState()).toMatchObject({ skills: [], skillsLoading: false, skillsError: null });
});

it('a late list does not overwrite a newer refresh or disconnect', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  for (const disconnected of [false, true]) {
    let finish!: (value: SkillsDTO) => void;
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({ skills: [skill] });
    const old = useStore.getState().loadSkills();
    if (disconnected) useStore.getState().handleEvent({ kind: 'engine.disconnected', reason: 'Stopped' });
    else await useStore.getState().loadSkills();
    finish({ skills: [] }); await old;
    expect(useStore.getState()).toMatchObject({ skills: [skill], skillsLoading: false, skillsError: disconnected ? 'skills.loadFailed' : null });
    request.mockReset();
  }
});

it.each(['installSkill', 'removeSkill'] as const)('%s failures are visible and do not change the known catalog', async action => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  request.mockRejectedValueOnce(new Error('private-internal-sentinel'));
  await useStore.getState()[action]('local-review');
  expect(useStore.getState()).toMatchObject({ skills: [skill], skillsBusy: false, skillsError: 'skills.actionFailed' });
  expect(request).toHaveBeenCalledTimes(1);
});

it('a second mutation is ignored until the first finishes and the real catalog is reloaded', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({ skills: [] });
  const removing = useStore.getState().removeSkill('local-review');
  await useStore.getState().installSkill('local-review');
  expect(request).toHaveBeenCalledTimes(1); expect(useStore.getState().skillsBusy).toBe(true);
  finish({ ok: true }); await removing;
  expect(useStore.getState()).toMatchObject({ skills: [], skillsBusy: false, skillsError: null });
  expect(request.mock.calls.map(([req]) => req.kind)).toEqual(['skills.remove', 'skills.list']);
});
