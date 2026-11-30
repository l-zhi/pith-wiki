import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ScheduledTaskDTO } from '../desktop/src/shared/protocol.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../desktop/src/renderer/src/bridge', () => ({ bridge: { request } }));
vi.mock('../desktop/src/renderer/src/i18n', () => ({
  default: { changeLanguage: vi.fn() }, storedLangPref: () => 'en', resolveLang: () => 'en',
}));
beforeAll(() => vi.stubGlobal('localStorage', { getItem: () => null }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => request.mockReset());
const task: ScheduledTaskDTO = {
  id: 'existing', title: 'Existing task', input: 'Keep this input', enabled: false,
  schedule: { kind: 'once', at: '2099-01-01T00:00:00Z' }, catchUp: true, requireApproval: false,
  review: false, runs: [], runCount: 0, upcomingFires: [], nextFire: null,
};

it('failed refresh retains known tasks and exposes an error; retry replaces it with actual data', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ schedule: [task], scheduleLoading: false, scheduleError: null });
  request.mockRejectedValueOnce(new Error('engine unavailable'));
  const reading = useStore.getState().loadSchedule();
  expect(useStore.getState().scheduleLoading).toBe(true);
  await reading;
  expect(useStore.getState()).toMatchObject({ schedule: [task], scheduleLoading: false, scheduleError: 'engine unavailable' });
  request.mockResolvedValueOnce([]);
  await useStore.getState().loadSchedule();
  expect(useStore.getState()).toMatchObject({ schedule: [], scheduleLoading: false, scheduleError: null });
});

it('an older success cannot hide a newer refresh failure', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  useStore.setState({ schedule: [task] });
  let finish!: (data: ScheduledTaskDTO[]) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error('new failure'));
  const old = useStore.getState().loadSchedule();
  await useStore.getState().loadSchedule();
  finish([]); await old;
  expect(useStore.getState()).toMatchObject({ schedule: [task], scheduleError: 'new failure', scheduleLoading: false });
});

it('an older failure cannot replace a successful latest refresh', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let fail!: (error: Error) => void;
  request.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }))
    .mockResolvedValueOnce([task]);
  const old = useStore.getState().loadSchedule();
  await useStore.getState().loadSchedule();
  fail(new Error('obsolete failure')); await old;
  expect(useStore.getState()).toMatchObject({ schedule: [task], scheduleError: null, scheduleLoading: false });
});

it('month navigation queries the selected month and later task refreshes keep that month', async () => {
  const { useStore } = await import('../desktop/src/renderer/src/store');
  let finish!: (data: ScheduledTaskDTO[]) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce([task]).mockResolvedValueOnce([task]);
  const old = useStore.getState().loadSchedule('2027-01');
  await useStore.getState().loadSchedule('2027-02');
  finish([]); await old;
  expect(useStore.getState().schedule).toEqual([task]);
  await useStore.getState().loadSchedule();
  expect(request.mock.calls.map(([req]) => req.calendarMonth)).toEqual(['2027-01', '2027-02', '2027-02']);
});
