import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ScheduleStore } from '../src/schedule/store.js';
import { ScheduleService } from '../src/schedule/service.js';
import { scheduleTools } from '../src/tools/schedule.js';
import type { ToolContext } from '../src/tools/index.js';

let dir: string, service: ScheduleService, file: string, id: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-schedule-guard-'));
  file = path.join(dir, 'state.json'); service = new ScheduleService(new ScheduleStore(file));
  id = service.create({ input: 'Retained input', schedule: { kind: 'once', at: '2030-01-01T00:00:00Z' } }).id;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const args = (name: string) => name === 'schedule_add' ? { input: 'new', kind: 'once', at: '2030-01-02T00:00:00Z' }
  : name === 'schedule_update' ? { id, title: 'changed' } : { id };

it.each(['schedule_add', 'schedule_update', 'schedule_delete'])('%s rejects read-only and cancelled writes without changing schedule bytes', async name => {
  const tool = scheduleTools.find(tool => tool.name === name)!;
  const bytes = fs.readFileSync(file);
  const config = { readOnly: true };
  const ctx = { config, scheduleService: service } as ToolContext;
  expect(await tool.handler(tool.parameters.parse(args(name)), ctx)).toMatchObject({ ok: false, error: expect.stringContaining('read-only') });
  expect(fs.readFileSync(file)).toEqual(bytes);
  config.readOnly = false; ctx.signal = AbortSignal.abort();
  await expect(tool.handler(tool.parameters.parse(args(name)), ctx)).rejects.toThrow();
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it.each(['schedule_list', 'schedule_status'])('%s remains available in read-only mode', async name => {
  const tool = scheduleTools.find(tool => tool.name === name)!;
  const bytes = fs.readFileSync(file);
  expect(await tool.handler(tool.parameters.parse({}), { config: { readOnly: true }, scheduleService: service } as ToolContext)).toMatchObject({ ok: true });
  expect(fs.readFileSync(file)).toEqual(bytes);
});
