import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../src/renderer/src/store', () => ({ useStore: () => vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { CalendarPanel } from '../src/renderer/src/views/Schedule';
import type { ScheduledTaskDTO } from '../src/shared/protocol';

afterEach(() => vi.useRealTimers());
it('shows selected-day times, titles, run results and conversation links without nested buttons', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 10, 12, 9));
  const task: ScheduledTaskDTO = { id: 'daily', title: 'Daily digest', input: '', enabled: true, catchUp: false,
    requireApproval: false, review: false, schedule: { kind: 'cron', expr: '0 10 * * *', tz: 'UTC' }, nextFire: null,
    upcomingFires: [new Date(2026, 10, 12, 10).toISOString()], runCount: 1,
    runs: [{ runId: 'r1', sessionId: 's1', firedAt: new Date(2026, 10, 12, 8).toISOString(), status: 'failed' }] };
  const html = renderToStaticMarkup(<CalendarPanel tasks={[task]} locale="en" view={new Date(2026, 10, 1)} onViewChange={() => {}} onPickDay={() => {}}/>);
  expect(html).toContain('Daily digest');
  expect(html).toContain('schedule.statusFailed');
  expect(html).toContain('schedule.openRun');
  expect(html).toContain('aria-current="date" aria-pressed="true"');
  expect(html.match(/class="sc-day/g)).toHaveLength(35);
  expect(html.indexOf('08:00')).toBeLessThan(html.indexOf('10:00'));
  expect(html).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*<button\b/);
});

it('renders an empty agenda and retains a six-week month across a year boundary', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 10, 12));
  const html = renderToStaticMarkup(<CalendarPanel tasks={[]} locale="en" view={new Date(2027, 0, 1)} onViewChange={() => {}} onPickDay={() => {}}/>);
  expect(html).toContain('schedule.noDayEvents');
  expect(html).toContain('schedule.createOnDay');
  expect(html.match(/class="sc-day/g)).toHaveLength(42);
});
