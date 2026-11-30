import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireTimesBetween, latestFireBetween, nextFireAfter } from '../src/schedule/cron.js';
import { ScheduleStore } from '../src/schedule/store.js';
import { scheduleTools } from '../src/tools/schedule.js';
import type { ToolContext } from '../src/tools/index.js';
import { ScheduleService } from '../src/schedule/service.js';

const date = (value: string) => new Date(value);
const iso = (value: Date | null) => value?.toISOString() ?? null;

describe('zoned cron evaluation', () => {
  it('uses the declared zone, including fractional offsets and leap years beyond one year', () => {
    expect(iso(nextFireAfter('0 9 * * *', date('2026-11-10T00:00:00Z'), 'Asia/Shanghai'))).toBe('2026-11-10T01:00:00.000Z');
    expect(iso(nextFireAfter('0 9 * * *', date('2026-11-10T00:00:00Z'), 'Asia/Kathmandu'))).toBe('2026-11-10T03:15:00.000Z');
    expect(iso(nextFireAfter('0 0 29 2 *', date('2025-01-01T00:00:00Z'), 'UTC'))).toBe('2028-02-29T00:00:00.000Z');
    expect(nextFireAfter('0 0 30 2 *', date('2026-01-01T00:00:00Z'), 'UTC')).toBeNull();
    expect(() => nextFireAfter('* * * * *', new Date(), 'Invalid/Zone')).toThrow(/time zone/);
  });

  it('preserves day-of-month/day-of-week OR, including impossible dates and explicit full ranges', () => {
    const start = date('2026-02-01T00:00:00Z');
    expect(iso(nextFireAfter('0 0 30 2 1', start, 'UTC'))).toBe('2026-02-02T00:00:00.000Z');
    expect(iso(nextFireAfter('0 0 */1 * 1', date('2026-02-02T00:00:00Z'), 'UTC'))).toBe('2026-02-03T00:00:00.000Z');
    expect(nextFireAfter('0 0 31 2,4,6 *', start, 'UTC')).toBeNull();
  });

  it('keeps the existing narrow cron step semantics' , () => {
    expect(iso(nextFireAfter('5/10 * * * *', date('2026-11-10T00:06:00Z'), 'UTC'))).toBe('2026-11-10T01:05:00.000Z');
  });

  it.each([
    ['spring gap', '30 2 * * *', '2026-03-08T05:00:00Z', '2026-03-09T08:00:00Z', ['2026-03-08T07:30:00.000Z', '2026-03-09T06:30:00.000Z']],
    ['autumn fold', '30 1 * * *', '2026-11-01T04:00:00Z', '2026-11-02T08:00:00Z', ['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z']],
  ])('calendar and catch-up agree through the %s', (_name, expr, start, end, expected) => {
    const fires = fireTimesBetween(expr as string, date(start as string), date(end as string), 10, 'America/New_York');
    expect(fires.map(d => d.toISOString())).toEqual(expected);
    for (const fire of fires) {
      expect(iso(latestFireBetween(expr as string, date(start as string), fire, 'America/New_York'))).toBe(fire.toISOString());
    }
    if (_name === 'autumn fold') {
      expect(latestFireBetween(expr as string, fires[0], date('2026-11-01T06:45:00Z'), 'America/New_York')).toBeNull();
      expect(iso(latestFireBetween(expr as string, date(start as string), date('2026-11-01T06:45:00Z'), 'America/New_York'))).toBe(expected[0]);
    }
  });

  it('collapses years of minute occurrences without replaying the full history', () => {
    expect(iso(latestFireBetween('* * * * *', date('2020-01-01T00:00:00Z'), date('2026-11-10T12:34:56Z'), 'UTC'))).toBe('2026-11-10T12:34:00.000Z');
  });
});

describe('schedule zone compatibility and editing', () => {
  let dir: string;
  let store: ScheduleStore;
  let service: ScheduleService;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-zone-'));
    store = new ScheduleStore(path.join(dir, 'state.json'));
    service = new ScheduleService(store);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function legacy(tz: string) {
    const task = service.create({ input: 'daily', schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' } }, date('2026-11-09T00:00:00Z'));
    store.mutate(s => {
      s.tasks[task.id].schedule = { kind: 'cron', expr: '0 9 * * *', tz };
      s.tasks[task.id].runs = [{ runId: 'old', firedAt: '2026-11-09T01:00:00Z', sessionId: 'old-session', status: 'ok' }];
    });
    return service.get(task.id)!;
  }

  it('reads legacy rules without changing bytes, mode, history or the old local behavior', () => {
    const task = legacy('Asia/Kathmandu');
    const before = fs.readFileSync(store.path, 'utf8');
    const now = date('2026-11-10T00:00:00Z');
    expect(service.nextFire(task, now)).toEqual(nextFireAfter('0 9 * * *', now));
    const preview = service.timeZonePreview(task, now)!;
    expect(preview.legacy).toBe(true);
    expect(preview.declaredNextFire).toBe('2026-11-10T03:15:00.000Z');
    expect(fs.readFileSync(store.path, 'utf8')).toBe(before);
    expect(service.get(task.id)?.runs[0].runId).toBe('old');
  });

  it('can read invalid old metadata but rejects an invalid zone on new or converted tasks', () => {
    const task = legacy('Invalid/OldMetadata');
    expect(service.timeZonePreview(task)?.validDeclaredTimeZone).toBe(false);
    expect(() => service.update(task.id, { schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Invalid/OldMetadata', timeZoneMode: 'iana' } })).toThrow();
    expect(service.get(task.id)?.schedule).toEqual(task.schedule);
    expect(() => service.create({ input: 'invalid', schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Invalid/Zone' } })).toThrow();
  });

  it('creates zoned tasks and uses the same occurrence for next fire, calendar and due work', () => {
    const now = date('2026-03-08T05:00:00Z');
    const task = service.create({ input: 'daily', schedule: { kind: 'cron', expr: '30 2 * * *', tz: 'America/New_York' } }, now);
    expect(task.schedule).toMatchObject({ timeZoneMode: 'iana' });
    const next = service.nextFire(task, now)!;
    expect(next.toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(service.computeDue(next)[0].fireTime).toBe(next.toISOString());
    expect(service.timeZonePreview(task, now)?.currentNextFire).toBe(next.toISOString());
  });

  it('saving unchanged rules or pause settings does not replay completed occurrences', () => {
    const task = legacy('UTC');
    const now = date('2026-11-10T12:00:00Z');
    const due = service.computeDue(now)[0];
    service.recordRun(task.id, { runId: 'done', firedAt: due.fireTime, sessionId: 'done-session', status: 'ok' }, due.fireTime);
    service.update(task.id, { schedule: task.schedule, enabled: false }, now);
    service.update(task.id, { schedule: task.schedule, enabled: true, title: 'renamed' }, now);
    expect(service.get(task.id)?.lastFiredAt).toBe(due.fireTime);
    expect(service.computeDue(now)).toEqual([]);
    expect(service.get(task.id)?.schedule).not.toHaveProperty('timeZoneMode');
    const key = JSON.stringify(service.get(task.id)?.schedule);
    service.update(task.id, { schedule: { kind: 'cron', expr: '0  9 * * *', tz: 'UTC' } }, now);
    expect(JSON.stringify(service.get(task.id)?.schedule)).toBe(key);
    expect(service.computeDue(now)).toEqual([]);
  });

  it('the agent can change only tz, and rejected fields do not silently succeed', async () => {
    const task = legacy('Asia/Shanghai');
    const tool = scheduleTools.find(tool => tool.name === 'schedule_update')!;
    const context = { config: { readOnly: false }, scheduleService: service } as ToolContext;
    const result = await tool.handler(tool.parameters.parse({ id: task.id, tz: 'Asia/Shanghai' }), context);
    expect(result).toMatchObject({ ok: true, task: { schedule: { timeZoneMode: 'iana' } } });
    const invalid = await tool.handler(tool.parameters.parse({ id: task.id, tz: 'Invalid/Zone' }), context);
    expect(invalid).toMatchObject({ ok: false });
    expect(service.get(task.id)?.schedule).toMatchObject({ tz: 'Asia/Shanghai' });
    const mismatched = await tool.handler(tool.parameters.parse({ id: task.id, at: '2026-11-20T00:00:00Z' }), context);
    expect(mismatched).toMatchObject({ ok: false });
  });

  it('rejects retired review controls in model tools while preserving legacy task metadata on ordinary edits', async () => {
    const task = service.update(legacy('UTC').id, { review: true });
    const original = fs.readFileSync(store.path);
    const add = scheduleTools.find(tool => tool.name === 'schedule_add')!;
    const update = scheduleTools.find(tool => tool.name === 'schedule_update')!;
    expect(add.parameters.safeParse({ input: 'report', kind: 'once', at: '2030-01-01T00:00:00Z', review: true }).success).toBe(false);
    expect(update.parameters.safeParse({ id: task.id, review: false }).success).toBe(false);
    expect(fs.readFileSync(store.path)).toEqual(original);
    const result = await update.handler(update.parameters.parse({ id: task.id, title: 'Renamed' }), { config: { readOnly: false }, scheduleService: service } as ToolContext);
    expect(result).toMatchObject({ ok: true, task: { title: 'Renamed' } });
    expect((result as { task: unknown }).task).not.toHaveProperty('review');
    expect(service.get(task.id)?.review).toBe(true);
  });

  it('explicit zone conversion starts after save without backfilling the new schedule or changing history', () => {
    const task = legacy('Asia/Shanghai');
    const now = date('2026-11-10T12:00:00Z');
    const converted = service.update(task.id, { schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Shanghai', timeZoneMode: 'iana' } }, now);
    expect(service.computeDue(now)).toEqual([]);
    expect(iso(service.nextFire(converted, now))).toBe('2026-11-11T01:00:00.000Z');
    expect(converted.runs).toEqual(task.runs);
    const restored = new ScheduleService(new ScheduleStore(store.path));
    expect(restored.computeDue(date('2026-11-11T01:00:00Z'))[0].fireTime).toBe('2026-11-11T01:00:00.000Z');
  });
});
