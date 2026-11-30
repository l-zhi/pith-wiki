import { ID_RE } from '../wiki/types.js';
import { nextFireAfter, latestFireBetween, isValidTimeZone, systemTimeZone } from './cron.js';
import { ScheduleStore } from './store.js';
import {
  pushRun,
  scheduleTimeZone,
  ScheduledTaskSchema,
  type RunRecord,
  type RunStatus,
  type ScheduledTask,
  type ScheduleSpec,
} from './types.js';

/**
 * ScheduleService —— 定时任务的纯逻辑层（CRUD + 触发计算 + catch-up 判定），
 * 不碰 agent / Electron，供 agent 工具与桌面 engine tick 共用（唯一真相源）。
 */

/** 引擎正常 tick 间隔；超过这个数量级的 lastTick 间隔即判为「停机/休眠」→ 触发归类为补跑。 */
export const DOWNTIME_THRESHOLD_MS = 2 * 60 * 1000;

export interface CreateTaskInput {
  input: string;
  schedule: ScheduleSpec;
  title?: string;
  enabled?: boolean;
  catchUp?: boolean;
  requireApproval?: boolean;
  /** 输出前审稿（审稿模式跑该任务）。 */
  review?: boolean;
  /** 显式指定 id（缺省由 title/input 派生）。 */
  id?: string;
}

/** 一次 tick 的触发决策：run = 真跑 agent；skip = 仅记一条 skipped（补跑被关时）。 */
export interface DueDecision {
  taskId: string;
  action: 'run' | 'skip';
  status: RunStatus; // run → 'ok' | 'catchUp'；skip → 'skipped'
  fireTime: string; // ISO，写入 lastFiredAt
}

/** Six local-calendar weeks, including the adjacent days visible in the month view. */
export function scheduleCalendarWindow(month: string): { start: Date; end: Date } {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match || Number(match[1]) < 1000) throw new Error('invalid calendar month (YYYY-MM)');
  const start = new Date(Number(match[1]), Number(match[2]) - 1, 1);
  start.setDate(1 - start.getDay());
  const end = new Date(start);
  end.setDate(end.getDate() + 42);
  return { start, end };
}

export class ScheduleNotFoundError extends Error {
  constructor(id: string) {
    super(`scheduled task not found: ${id}`);
    this.name = 'ScheduleNotFoundError';
  }
}

export class ScheduleService {
  constructor(private readonly store: ScheduleStore) {}

  list(): ScheduledTask[] {
    return Object.values(this.store.load().tasks).sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : -1,
    );
  }

  get(id: string): ScheduledTask | undefined {
    return this.store.load().tasks[id];
  }

  /** 目录名独立于可变标题；同名任务分别分配目录，兼容已有任务。 */
  ensureOutputSubpath(id: string): string {
    const task = this.get(id);
    if (!task) throw new ScheduleNotFoundError(id);
    if (task.outputSubpath) return task.outputSubpath;
    return this.store.mutate((s) => {
      const current = s.tasks[id];
      if (!current) throw new ScheduleNotFoundError(id);
      if (!current.outputSubpath) current.outputSubpath = outputSubpathFor(current, s.tasks);
    }).tasks[id].outputSubpath!;
  }

  create(input: CreateTaskInput, now = new Date()): ScheduledTask {
    const ts = now.toISOString();
    let createdId = '';
    const state = this.store.mutate((s) => {
      createdId = uniqueId(input.id ?? deriveId(input.title ?? input.input), s.tasks);
      s.tasks[createdId] = ScheduledTaskSchema.parse({
        id: createdId,
        input: input.input,
        title: input.title,
        schedule: input.schedule.kind === 'cron' ? { ...input.schedule, timeZoneMode: 'iana' } : input.schedule,
        enabled: input.enabled ?? true,
        catchUp: input.catchUp ?? true,
        requireApproval: input.requireApproval ?? false,
        review: input.review ?? false,
        runs: [],
        createdAt: ts,
        updatedAt: ts,
      });
      s.tasks[createdId].outputSubpath = outputSubpathFor(s.tasks[createdId], s.tasks);
      return s;
    });
    return state.tasks[createdId];
  }

  /**
   * 修改调度从保存时刻向前执行；仅保存相同规则不重置游标或改变旧时区模式。
   */
  update(
    id: string,
    patch: Partial<
      Pick<
        ScheduledTask,
        'input' | 'title' | 'schedule' | 'enabled' | 'catchUp' | 'requireApproval' | 'review'
      >
    >,
    now = new Date(),
  ): ScheduledTask {
    return mutateTask(this.store, id, (task) => {
      if (patch.input !== undefined) task.input = patch.input;
      if (patch.title !== undefined) task.title = patch.title;
      if (patch.enabled !== undefined) task.enabled = patch.enabled;
      if (patch.catchUp !== undefined) task.catchUp = patch.catchUp;
      if (patch.requireApproval !== undefined) task.requireApproval = patch.requireApproval;
      if (patch.review !== undefined) task.review = patch.review;
      if (patch.schedule !== undefined) {
        const next = { ...patch.schedule };
        if (next.kind === 'cron' && next.timeZoneMode === undefined) {
          const previous = task.schedule;
          if (previous.kind !== 'cron' || previous.tz !== next.tz) next.timeZoneMode = 'iana';
          else if (previous.timeZoneMode) next.timeZoneMode = previous.timeZoneMode;
        }
        const previous = task.schedule;
        const changed = previous.kind !== next.kind || (previous.kind === 'once' && next.kind === 'once'
          ? new Date(previous.at).getTime() !== new Date(next.at).getTime()
          : previous.kind === 'cron' && next.kind === 'cron' &&
            (previous.expr.trim().replace(/\s+/g, ' ') !== next.expr.trim().replace(/\s+/g, ' ') ||
             scheduleTimeZone(previous) !== scheduleTimeZone(next)));
        // Keep the durable occurrence key stable for equivalent saves (including whitespace).
        task.schedule = changed ? next : previous;
        if (changed) task.lastFiredAt = now.toISOString();
      }
      task.updatedAt = now.toISOString();
      // 重新校验（schedule/input 可能非法）
      ScheduledTaskSchema.parse(task);
    });
  }

  delete(id: string): boolean {
    let existed = false;
    this.store.mutate((state) => {
      existed = id in state.tasks;
      delete state.tasks[id];
      return state;
    });
    return existed;
  }

  /**
   * 记录一次运行结果（追加 run）。`firedAt` 给定时推进 lastFiredAt；省略
   * （Run now 等手动触发）则不动 lastFiredAt，以免吞掉真实调度的 occurrence。
   */
  recordRun(id: string, run: RunRecord, firedAt?: string): void {
    mutateTask(this.store, id, (task) => {
      pushRun(task, run);
      if (firedAt !== undefined) task.lastFiredAt = firedAt;
    });
  }

  /** Called only after the occurrence is durably queued; retrying this acknowledgement is safe. */
  markEnqueued(id: string, fireTime: string, taskCreatedAt: string, scheduleKey: string): void {
    const task = this.get(id);
    if (!task || task.createdAt !== taskCreatedAt || JSON.stringify(task.schedule) !== scheduleKey ||
      (task.lastFiredAt && task.lastFiredAt >= fireTime)) return;
    mutateTask(this.store, id, current => { current.lastFiredAt = fireTime; });
  }

  /** 写入本次 tick 时刻（启动补跑据此判定停机窗口）。 */
  markTick(now = new Date()): void {
    this.store.mutate((state) => {
      state.lastTickAt = now.toISOString();
      return state;
    });
  }

  /** 某任务严格晚于 `after` 的下一次触发（日历/列表展示「下次触发」用）。 */
  nextFire(task: ScheduledTask, after = new Date()): Date | null {
    if (task.schedule.kind === 'once') {
      const at = new Date(task.schedule.at);
      return at.getTime() > after.getTime() ? at : null;
    }
    return nextFireAfter(task.schedule.expr, after, scheduleTimeZone(task.schedule));
  }

  /** One future marker per task per displayed local day, at that day's first fire.
   * Jump over the rest of the day so minute-level rules cannot exhaust a global cap.
   * This is only a projection: it never changes execution, cursors or run records.
   */
  calendarFires(task: ScheduledTask, month: string, now = new Date()): string[] {
    const { start, end } = scheduleCalendarWindow(month);
    if (!task.enabled || end <= now) return [];
    let cursor = new Date(Math.max(now.getTime(), start.getTime() - 1));
    const fires: string[] = [];
    while (cursor < end) {
      const next = this.nextFire(task, cursor);
      if (!next || next >= end) break;
      fires.push(next.toISOString());
      const nextDay = new Date(next);
      nextDay.setHours(24, 0, 0, 0);
      cursor = new Date(nextDay.getTime() - 1);
    }
    return fires;
  }

  /** Read-only migration comparison; never upgrades a legacy rule on read. */
  timeZonePreview(task: ScheduledTask, after = new Date()) {
    if (task.schedule.kind !== 'cron') return undefined;
    const legacy = task.schedule.timeZoneMode !== 'iana';
    return {
      legacy,
      effectiveTimeZone: scheduleTimeZone(task.schedule) ?? systemTimeZone(),
      declaredTimeZone: task.schedule.tz,
      currentNextFire: this.nextFire(task, after)?.toISOString() ?? null,
      declaredNextFire: isValidTimeZone(task.schedule.tz)
        ? nextFireAfter(task.schedule.expr, after, task.schedule.tz)?.toISOString() ?? null : null,
      validDeclaredTimeZone: isValidTimeZone(task.schedule.tz),
    };
  }

  /**
   * 计算本次 tick 应处理哪些任务。核心 catch-up 逻辑：
   *   - cron：(since, now] 内有任何未触发的 occurrence → 折叠成 1 次。
   *   - once：at ≤ now 且未触发过 → 1 次。
   *   - 停机窗口（now - lastTick > 阈值）内的触发归类为 catchUp；
   *     若任务 catchUp=false 则改记 skipped（推进 lastFiredAt，不再 lingering）。
   */
  computeDue(now = new Date()): DueDecision[] {
    const state = this.store.load();
    const lastTick = state.lastTickAt ? new Date(state.lastTickAt) : null;
    const wasDowntime =
      lastTick !== null && now.getTime() - lastTick.getTime() > DOWNTIME_THRESHOLD_MS;
    const out: DueDecision[] = [];

    for (const task of Object.values(state.tasks)) {
      if (!task.enabled) continue;
      const fireTime = this.dueFireTime(task, now);
      if (!fireTime) continue;
      const late = wasDowntime; // 停机后这一拍触发的都算迟到
      if (late && !task.catchUp) {
        out.push({
          taskId: task.id,
          action: 'skip',
          status: 'skipped',
          fireTime: fireTime.toISOString(),
        });
      } else {
        out.push({
          taskId: task.id,
          action: 'run',
          status: late ? 'catchUp' : 'ok',
          fireTime: fireTime.toISOString(),
        });
      }
    }
    return out;
  }

  /** 该任务此刻应触发的「occurrence 时刻」（折叠后取最近一次），无则 null。 */
  private dueFireTime(task: ScheduledTask, now: Date): Date | null {
    const since = task.lastFiredAt ? new Date(task.lastFiredAt) : new Date(task.createdAt);
    if (task.schedule.kind === 'once') {
      const at = new Date(task.schedule.at);
      if (at.getTime() <= now.getTime() && at.getTime() > since.getTime()) return at;
      // lastFiredAt 已 ≥ at → 已跑过
      if (!task.lastFiredAt && at.getTime() <= now.getTime()) return at;
      return null;
    }
    return latestFireBetween(task.schedule.expr, since, now, scheduleTimeZone(task.schedule));
  }
}

function outputSubpathFor(task: ScheduledTask, tasks: Record<string, ScheduledTask>): string {
  const used = Object.fromEntries(Object.values(tasks)
    .filter((t) => t.id !== task.id && t.outputSubpath)
    .map((t) => [t.outputSubpath!, true]));
  // transcripts 是原始会话的保留目录，不作为任务目录。
  used.transcripts = true;
  return uniqueId(deriveId(task.title || task.id), used);
}

function mutateTask(
  store: ScheduleStore,
  id: string,
  fn: (task: ScheduledTask) => void,
): ScheduledTask {
  const state = store.mutate((s) => {
    const task = s.tasks[id];
    if (!task) throw new ScheduleNotFoundError(id);
    fn(task);
    return s;
  });
  return state.tasks[id];
}

/** 把标题/输入 slug 成符合 ID_RE 的 id（ASCII kebab 或 CJK，无大写/前导连字符）。 */
export function deriveId(text: string): string {
  const firstLine = text.split('\n')[0].trim();
  const slug = firstLine
    .toLowerCase()
    // 保留 a-z 0-9 与 CJK（Han/かな/한글），其余转连字符
    .replace(/[^a-z0-9぀-ヿ㐀-鿿가-힯]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug && ID_RE.test(slug) ? slug : 'task';
}

function uniqueId(base: string, existing: Record<string, unknown>): string {
  if (!(base in existing)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!(candidate in existing)) return candidate;
  }
}
