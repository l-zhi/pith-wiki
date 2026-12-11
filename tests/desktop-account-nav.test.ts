import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduledTaskDTO, SkillCardDTO, SkillsDTO } from '../desktop/src/shared/protocol.js';
import {
  canAccessNav,
  isAccountGatedNav,
  isEmailAccountSignedIn,
  resolveAccessibleNav,
} from '../desktop/src/renderer/src/accountAccess';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({
  default: { changeLanguage: vi.fn(), t: (key: string) => key },
  storedLangPref: () => 'en',
  resolveLang: () => 'en',
}));

beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());

const validAccount = () => ({ email: 'reader@example.test', expiresAt: Date.now() + 60_000 });
const expiredAccount = () => ({ email: 'reader@example.test', expiresAt: Date.now() - 1 });
const skill: SkillCardDTO = {
  name: 'local-review', description: 'Skill', installed: true, requiredEnv: [], requires: [], testable: false,
};
const task: ScheduledTaskDTO = {
  id: 'daily', title: 'Daily digest', input: 'Run', enabled: true,
  schedule: { kind: 'once', at: '2099-01-01T00:00:00Z' }, catchUp: true, requireApproval: false,
  review: false, runs: [], runCount: 0, upcomingFires: [], nextFire: null,
};

beforeEach(async () => {
  request.mockReset();
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({
    boot: null,
    nav: 'chat',
    settingsReturnNav: 'chat',
    emailAccount: null,
    emailAccountLoad: 'ready',
    accountGateTarget: null,
    skills: [],
    skillsBusy: false,
    skillsLoading: false,
    skillsError: null,
    schedule: [],
    scheduleLoading: false,
    scheduleError: null,
  });
});

describe('accountAccess helpers', () => {
  it('distinguishes valid, expired, and missing email sessions', () => {
    expect(isEmailAccountSignedIn(null, 1000)).toBe(false);
    expect(isEmailAccountSignedIn({ email: 'a@b.c', expiresAt: 1000 }, 1000)).toBe(false);
    expect(isEmailAccountSignedIn({ email: 'a@b.c', expiresAt: 1001 }, 1000)).toBe(true);
  });

  it('gates only skills and schedule behind an active account session', () => {
    expect(isAccountGatedNav('skills')).toBe(true);
    expect(isAccountGatedNav('schedule')).toBe(true);
    expect(isAccountGatedNav('chat')).toBe(false);
    expect(isAccountGatedNav('dashboard')).toBe(false);
    expect(isAccountGatedNav('graph')).toBe(false);

    expect(canAccessNav('skills', null, 1000)).toBe(false);
    expect(canAccessNav('schedule', { email: 'a@b.c', expiresAt: 1000 }, 1000)).toBe(false);
    expect(canAccessNav('skills', { email: 'a@b.c', expiresAt: 2000 }, 1000)).toBe(true);
    expect(canAccessNav('chat', null, 1000)).toBe(true);
    expect(resolveAccessibleNav('schedule', null, 'chat', 1000)).toBe('chat');
    expect(resolveAccessibleNav('schedule', { email: 'a@b.c', expiresAt: 2000 }, 'chat', 1000)).toBe('schedule');
  });
});

describe('store account navigation gating', () => {
  it.each(['skills', 'schedule'] as const)('prompts for sign-in when %s is requested while signed out without fetching', async nav => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ nav: 'dashboard', emailAccount: null });
    useStore.getState().setNav(nav);
    expect(useStore.getState()).toMatchObject({ nav: 'dashboard', accountGateTarget: nav });
    expect(request).not.toHaveBeenCalled();

    useStore.getState().dismissAccountGate();
    expect(useStore.getState()).toMatchObject({ nav: 'dashboard', accountGateTarget: null });
  });

  it('opens the requested gated tab automatically once sign-in succeeds from the prompt', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    request.mockResolvedValueOnce([task]);
    useStore.setState({ nav: 'dashboard', emailAccount: null });
    useStore.getState().setNav('schedule');
    expect(useStore.getState()).toMatchObject({ nav: 'dashboard', accountGateTarget: 'schedule' });

    useStore.getState().setEmailAccount(validAccount());
    expect(useStore.getState()).toMatchObject({ nav: 'schedule', accountGateTarget: null });
    expect(request.mock.calls.map(([req]) => req.kind)).toEqual(['schedule.list']);
  });

  it.each([
    ['skills', 'skills.list', { skills: [skill] }],
    ['schedule', 'schedule.list', [task]],
  ] as const)('allows %s navigation when signed in and loads its data', async (nav, expectedKind, response) => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    request.mockResolvedValueOnce(response);
    useStore.getState().setEmailAccount(validAccount());
    useStore.getState().setNav(nav);
    expect(useStore.getState().nav).toBe(nav);
    expect(request.mock.calls.map(([req]) => req.kind)).toEqual([expectedKind]);
  });

  it('clears an expired session on navigation and opens the sign-in prompt without fetching', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    useStore.setState({ nav: 'dashboard', emailAccount: expiredAccount() });
    useStore.getState().setNav('schedule');
    expect(useStore.getState()).toMatchObject({ nav: 'dashboard', emailAccount: null, accountGateTarget: 'schedule' });
    expect(request).not.toHaveBeenCalled();
  });

  it('redirects out of gated views on sign-out, clears cached lists, and ignores late responses', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    let finishSkills!: (dto: SkillsDTO) => void;
    let finishSchedule!: (items: ScheduledTaskDTO[]) => void;
    request
      .mockReturnValueOnce(new Promise(resolve => { finishSkills = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishSchedule = resolve; }));

    useStore.getState().setEmailAccount(validAccount());
    useStore.getState().setNav('skills');
    const pendingSkills = useStore.getState().loadSkills();
    const pendingSchedule = useStore.getState().loadSchedule();

    useStore.getState().setEmailAccount(null);
    expect(useStore.getState()).toMatchObject({
      nav: 'chat',
      emailAccount: null,
      skills: [],
      skillsLoading: false,
      skillsError: null,
      schedule: [],
      scheduleLoading: false,
      scheduleError: null,
    });

    finishSkills({ skills: [skill] });
    finishSchedule([task]);
    await Promise.all([pendingSkills, pendingSchedule]);
    expect(useStore.getState()).toMatchObject({ skills: [], schedule: [], skillsLoading: false, scheduleLoading: false });
  });

  it('resets settingsReturnNav on sign-out so closing Settings from a gated page lands on chat', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    request.mockResolvedValue([]);
    useStore.getState().setEmailAccount(validAccount());
    useStore.getState().setNav('schedule');
    useStore.getState().openSettings('profile');
    expect(useStore.getState()).toMatchObject({ nav: 'settings', settingsReturnNav: 'schedule' });

    // Closing Settings while still signed in returns to Schedule.
    useStore.getState().closeSettings();
    expect(useStore.getState().nav).toBe('schedule');

    // Signing out from Settings clears the gated return target and stays on Settings until closed.
    useStore.getState().openSettings('profile');
    request.mockClear();
    useStore.getState().setEmailAccount(null);
    expect(useStore.getState()).toMatchObject({ nav: 'settings', settingsReturnNav: 'chat' });

    useStore.getState().closeSettings();
    expect(useStore.getState().nav).toBe('chat');
    expect(request.mock.calls.some(([req]) => req.kind === 'schedule.list')).toBe(false);
  });

  it('does not reload skills or schedule from engine events while signed out', async () => {
    const { useStore } = await import('../desktop/src/renderer/src/store');
    request.mockResolvedValue({ ready: true, needsOnboarding: false });
    useStore.setState({ nav: 'skills', emailAccount: null });
    useStore.getState().handleEvent({ kind: 'engine.ready' });
    useStore.setState({ nav: 'schedule', emailAccount: null });
    useStore.getState().handleEvent({ kind: 'schedule.update' });
    expect(request.mock.calls.some(([req]) => req.kind === 'skills.list' || req.kind === 'schedule.list')).toBe(false);
  });
});
