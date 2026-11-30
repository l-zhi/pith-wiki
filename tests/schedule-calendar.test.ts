import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ScheduleService, scheduleCalendarWindow } from '../src/schedule/service.js';
import { ScheduleStore } from '../src/schedule/store.js';

let directory: string;
let store: ScheduleStore;
let service: ScheduleService;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-calendar-'));
  store = new ScheduleStore(path.join(directory, 'state.json'));
  service = new ScheduleService(store);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });

it('minute schedules cover all 42 visible days beyond 90 days without enumerating every run or writing state', () => {
  const task = service.create({ input: 'frequent', schedule: { kind: 'cron', expr: '* * * * *', tz: 'UTC' } });
  const bytes = fs.readFileSync(store.path);
  const next = vi.spyOn(service, 'nextFire');
  const result = service.calendarFires(task, '2028-02', new Date('2026-01-01T00:00:00Z'));
  const expected = Array.from({ length: 42 }, (_, i) => new Date(2028, 0, 30 + i).toISOString());
  expect(result).toEqual(expected);
  expect(next.mock.calls.length).toBeLessThanOrEqual(43);
  expect(fs.readFileSync(store.path)).toEqual(bytes);
});

it('includes midnight at the first visible day, excludes the end boundary, and never invents past fires', () => {
  const { start, end } = scheduleCalendarWindow('2028-02');
  const task = service.create({ input: 'once', schedule: { kind: 'once', at: start.toISOString() } });
  const before = new Date(start.getTime() - 1);
  expect(service.calendarFires(task, '2028-02', before)).toEqual([start.toISOString()]);
  expect(service.calendarFires(task, '2028-02', start)).toEqual([]);
  expect(service.calendarFires({ ...task, schedule: { kind: 'once', at: end.toISOString() } }, '2028-02', before)).toEqual([]);
  expect(service.calendarFires({ ...task, enabled: false }, '2028-02', before)).toEqual([]);
  expect(service.calendarFires(task, '2027-01', before)).toEqual([]);
});

it('daily markers preserve IANA spring-gap and autumn-fold semantics', () => {
  const task = service.create({ input: 'DST', schedule: { kind: 'cron', expr: '30 2 * * *', tz: 'America/New_York' } });
  const spring = service.calendarFires(task, '2026-03', new Date('2026-01-01T00:00:00Z'));
  expect(spring).toContain('2026-03-08T07:30:00.000Z');
  expect(spring).toContain('2026-03-09T06:30:00.000Z');
  const fold = service.calendarFires({ ...task, schedule: { kind: 'cron', expr: '30 1 * * *', tz: 'America/New_York', timeZoneMode: 'iana' } },
    '2026-11', new Date('2026-01-01T00:00:00Z'));
  expect(fold).toContain('2026-11-01T05:30:00.000Z');
  expect(fold).not.toContain('2026-11-01T06:30:00.000Z');
  expect(fold).toContain('2026-11-02T06:30:00.000Z');
});

it('keeps legacy local-time interpretation and can show sparse leap-year schedules', () => {
  const task = service.create({ input: 'legacy', schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' } });
  const legacy = { ...task, schedule: { kind: 'cron' as const, expr: '0 9 * * *', tz: 'Invalid/LegacyMetadata' } };
  expect(service.calendarFires(legacy, '2028-02', new Date('2026-01-01T00:00:00Z'))[0]).toBe(new Date(2028, 0, 30, 9).toISOString());
  const leap = { ...task, schedule: { kind: 'cron' as const, expr: '0 0 29 2 *', tz: 'UTC', timeZoneMode: 'iana' as const } };
  expect(service.calendarFires(leap, '2028-02', new Date('2026-01-01T00:00:00Z'))).toEqual(['2028-02-29T00:00:00.000Z']);
  expect(service.calendarFires(leap, '2027-02', new Date('2026-01-01T00:00:00Z'))).toEqual([]);
});

it.each(['2026-00', '2026-13', '2026-1', '2026-01-01', '0001-01', 'invalid'])('rejects malformed calendar month %s', month => {
  expect(() => scheduleCalendarWindow(month)).toThrow('invalid calendar month');
});
