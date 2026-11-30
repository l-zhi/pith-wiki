import React from 'react';
import { CalendarClock, ChevronLeft, ChevronRight, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Card, Input, SegmentedControl, Spinner, Switch } from '../ds';
import { useStore } from '../store';
import {
  buildCron,
  describeCron,
  parseCron,
  parseTime,
  timeString,
  weekdayShort,
} from '../cronText';
import type {
  ScheduledTaskDTO,
  ScheduleRunDTO,
  ScheduleSavePayload,
} from '../../../shared/protocol';
import { resolveDatePlaceholders } from '../../../shared/placeholders';

/**
 * 定时任务视图（PRD-schedule）：日历（未来触发点 + 历史 run 叠加）+ 任务列表 +
 * 创建/编辑表单。触发宿主在 engine；本视图只做 CRUD / Run now / 打开 run 的 session。
 */

/* ───────── 日期工具（全本地时区） ───────── */

const dayKey = (d: Date): string => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

function isoToLocalInput(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

const statusTone: Record<ScheduleRunDTO['status'], string> = {
  ok: 'var(--status-done)',
  failed: 'var(--status-dead)',
  skipped: 'var(--text-tertiary)',
  catchUp: 'var(--status-running)',
};

const FUTURE_TONE = 'var(--status-watch)';

const statusLabelKey = {
  ok: 'schedule.statusOk',
  failed: 'schedule.statusFailed',
  skipped: 'schedule.statusSkipped',
  catchUp: 'schedule.statusCatchUp',
} as const;

export function Schedule() {
  const { t, i18n } = useTranslation();
  const schedule = useStore((s) => s.schedule);
  const loading = useStore((s) => s.scheduleLoading);
  const loadError = useStore((s) => s.scheduleError);
  const loadSchedule = useStore((s) => s.loadSchedule);
  const createSchedule = useStore((s) => s.createSchedule);
  const updateSchedule = useStore((s) => s.updateSchedule);
  const deleteSchedule = useStore((s) => s.deleteSchedule);
  const runNow = useStore((s) => s.runScheduleNow);
  const [actionError, setActionError] = React.useState('');
  const [pendingId, setPendingId] = React.useState<string | null>(null);
  const pending = React.useRef(false);
  const perform = async (id: string, action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setPendingId(id);
    setActionError('');
    try { await action(); } catch (error) { setActionError((error as Error).message); }
    finally { pending.current = false; setPendingId(null); }
  };

  const [editing, setEditing] = React.useState<ScheduledTaskDTO | 'new' | null>(null);
  const [prefillAt, setPrefillAt] = React.useState<string | undefined>(undefined);
  const [view, setView] = React.useState(() => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), 1);
  });

  React.useEffect(() => {
    void loadSchedule(`${view.getFullYear()}-${pad(view.getMonth() + 1)}`);
  }, [loadSchedule, view]);

  const openNew = (at?: string) => {
    if (pending.current) return;
    setPrefillAt(at);
    setEditing('new');
  };

  return (
    <div className="pith-schedule"
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--surface-window)',
      }}
    >
      <div
        className="pith-toolbar titlebar-drag"
        style={{
          flex: 'none',
          height: 'var(--titlebar-h)',
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '0 18px',
        }}
      >
        <CalendarClock size={17} style={{ color: 'var(--text-secondary)' }} />
        <span
          style={{ fontSize: 'var(--text-callout)', fontWeight: 600, color: 'var(--text-primary)' }}
        >
          {t('schedule.title')}
        </span>
        <div style={{ marginLeft: 'auto' }}>
          <Button
            variant="primary"
            size="sm"
            iconLeft={<Plus size={14} />}
            disabled={pendingId !== null}
            onClick={() => openNew()}
          >
            {t('schedule.newTask')}
          </Button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto' }}>
        <div className="schedule-content">
          {actionError && <p role="alert" style={{ color: 'var(--status-dead)' }}>{actionError}</p>}
          {loadError && <div role="alert">
            <p>{t('schedule.loadFailed')} {loadError}</p>
            <Button disabled={loading} onClick={() => void loadSchedule()}>{t('schedule.retry')}</Button>
          </div>}
          {loading && <p role="status">{t('schedule.loading')}</p>}
          <CalendarPanel tasks={schedule} locale={i18n.language} onPickDay={openNew} view={view} onViewChange={setView} />

          {schedule.length === 0 && !loading && !loadError ? (
            <div
              style={{
                padding: '40px 0',
                textAlign: 'center',
                color: 'var(--text-tertiary)',
                fontSize: 'var(--text-subhead)',
              }}
            >
              {t('schedule.noTasks')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              {schedule.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  busy={pendingId !== null}
                  locale={i18n.language}
                  onEdit={() => setEditing(task)}
                  onDelete={() => {
                    if (window.confirm(t('schedule.confirmDelete', { name: task.title })))
                      void perform(task.id, () => deleteSchedule(task.id));
                  }}
                  onRunNow={() => void perform(task.id, () => runNow(task.id))}
                  onToggle={(enabled) => void perform(task.id, () => updateSchedule(task.id, toPayload(task, { enabled })))}
                />
              ))}
            </div>
          )}

          <p style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)', margin: 0 }}>
            {t('schedule.closedAppHint')}
          </p>
        </div>
      </div>

      {editing && (
        <TaskForm
          task={editing === 'new' ? null : editing}
          prefillAt={editing === 'new' ? prefillAt : undefined}
          onClose={() => setEditing(null)}
          onSave={async (payload) => {
            if (editing === 'new') await createSchedule(payload);
            else await updateSchedule(editing.id, payload);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

/* ───────── 月历 ───────── */

export function CalendarPanel({ tasks, locale, onPickDay, view, onViewChange }: {
  tasks: ScheduledTaskDTO[];
  locale: string;
  onPickDay: (atLocal: string) => void;
  view: Date;
  onViewChange: (view: Date) => void;
}) {
  const { t } = useTranslation();
  const selectSession = useStore((s) => s.selectSession);
  const setNav = useStore((s) => s.setNav);
  const [selected, setSelected] = React.useState(() => {
    const now = new Date();
    return now.getFullYear() === view.getFullYear() && now.getMonth() === view.getMonth() ? now : view;
  });
  const marks = React.useMemo(() => {
    type Mark = { id: string; tone: string; sessionId?: string; title: string; status: string; at: string };
    const map = new Map<string, Mark[]>();
    const add = (mark: Mark) => {
      const k = dayKey(new Date(mark.at));
      const arr = map.get(k) ?? [];
      arr.push(mark);
      map.set(k, arr);
    };
    for (const task of tasks) {
      for (const at of task.upcomingFires)
        add({ id: `${task.id}-future-${at}`, at, tone: FUTURE_TONE, title: task.title, status: t('schedule.upcoming') });
      for (const r of task.runs)
        add({ id: `${task.id}-${r.runId}`, at: r.firedAt, tone: r.verifiedAt ? statusTone.ok : statusTone[r.status], title: task.title,
          status: r.verifiedAt ? t('schedule.verified') : t(statusLabelKey[r.status]), sessionId: r.sessionId });
    }
    for (const arr of map.values()) arr.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    return map;
  }, [tasks, t]);
  const monthLabel = view.toLocaleDateString(locale, { year: 'numeric', month: 'long' });
  const cells = monthCells(view);
  // Only render the weeks that contain this month; overflow dates remain selectable.
  while (cells.length > 28 && cells.slice(-7).every(cell => !cell.inMonth)) cells.splice(-7);
  const weekdays = Array.from({ length: 7 }, (_, i) => new Date(2024, 5, 2 + i).toLocaleDateString(locale, { weekday: 'short' }));
  const today = dayKey(new Date());
  const chosen = dayKey(selected);
  const agenda = marks.get(chosen) ?? [];
  const pickDate = (date: Date) => {
    setSelected(date);
    if (date.getFullYear() !== view.getFullYear() || date.getMonth() !== view.getMonth())
      onViewChange(new Date(date.getFullYear(), date.getMonth(), 1));
  };
  const moveMonth = (offset: number) => {
    const next = new Date(view.getFullYear(), view.getMonth() + offset, 1);
    setSelected(next);
    onViewChange(next);
  };
  return (
    <section className="schedule-calendar" aria-label={t('schedule.calendarTitle')}>
      <header className="sc-header">
        <div><span className="sc-eyebrow">{t('schedule.calendarTitle')}</span><h2>{monthLabel}</h2></div>
        <div className="sc-navigation">
          <Button variant="ghost" size="sm" aria-label={t('schedule.previousMonth')} onClick={() => moveMonth(-1)}><ChevronLeft size={17}/></Button>
          <Button variant="secondary" size="sm" onClick={() => pickDate(new Date())}>{t('schedule.today')}</Button>
          <Button variant="ghost" size="sm" aria-label={t('schedule.nextMonth')} onClick={() => moveMonth(1)}><ChevronRight size={17}/></Button>
        </div>
      </header>
      <div className="sc-layout">
        <div className="sc-month">
          <div className="sc-weekdays">{weekdays.map((w, i) => <span key={w} className={i === 0 || i === 6 ? 'weekend' : ''}>{w}</span>)}</div>
          <div className="sc-grid">{cells.map(cell => {
            const key = dayKey(cell.date);
            const events = marks.get(key) ?? [];
            return <button key={key} type="button"
              className={['sc-day', !cell.inMonth && 'outside', key === today && 'today', key === chosen && 'selected'].filter(Boolean).join(' ')}
              aria-label={cell.date.toLocaleDateString(locale, { dateStyle: 'full' })}
              aria-current={key === today ? 'date' : undefined} aria-pressed={key === chosen}
              onClick={() => pickDate(cell.date)}
              title={events.map(m => `${fmtTime(m.at, locale)} ${m.title} · ${m.status}`).join('\n')}>
              <span className="sc-date">{cell.date.getDate()}</span>
              {events.slice(0, 1).map(m => <span key={m.id} className="sc-event" style={{ borderColor: m.tone }}><span>{m.title}</span></span>)}
              {events.length > 1 && <span className="sc-more">{t('schedule.moreEvents', { count: events.length - 1 })}</span>}
            </button>;
          })}</div>
        </div>
        <aside className="sc-agenda" aria-label={t('schedule.dayAgenda')}>
          <header><span className="sc-eyebrow">{t('schedule.dayAgenda')}</span><h3>{selected.toLocaleDateString(locale, { month: 'long', day: 'numeric' })}
            {chosen === today && <span className="sc-today-label">{t('schedule.today')}</span>}</h3>
            <p>{selected.toLocaleDateString(locale, { weekday: 'long' })} · {systemTz()}</p>
          </header>
          <div className="sc-agenda-list" aria-live="polite">
            {agenda.length ? agenda.map(m => <article className="sc-agenda-item" key={m.id} style={{ borderLeftColor: m.tone }}>
              <div className="sc-agenda-time"><time dateTime={m.at}>{fmtTime(m.at, locale)}</time><span style={{ color: m.tone }}>{m.status}</span></div>
              <strong>{m.title}</strong>
              {m.sessionId && <button type="button" onClick={() => { void selectSession(m.sessionId!); setNav('chat'); }}>{t('schedule.openRun')}<ChevronRight size={13}/></button>}
            </article>) : <div className="sc-agenda-empty"><CalendarClock size={28} strokeWidth={1.4}/><strong>{t('schedule.noDayEvents')}</strong><span>{t('schedule.pickAnotherDay')}</span></div>}
          </div>
          <Button variant="secondary" size="sm" iconLeft={<Plus size={14}/>} onClick={() => onPickDay(`${selected.getFullYear()}-${pad(selected.getMonth() + 1)}-${pad(selected.getDate())}T09:00`)}>{t('schedule.createOnDay')}</Button>
        </aside>
      </div>
      <footer className="sc-footer">
        <div className="sc-legend"><Legend tone={FUTURE_TONE} label={t('schedule.upcoming')}/><Legend tone={statusTone.ok} label={t('schedule.statusOk')}/><Legend tone={statusTone.failed} label={t('schedule.statusFailed')}/><Legend tone={statusTone.catchUp} label={t('schedule.statusCatchUp')}/><Legend tone={statusTone.skipped} label={t('schedule.statusSkipped')}/></div>
        <details><summary>{t('schedule.calendarHelp')}</summary><p>{t('schedule.calendarHint')}</p></details>
      </footer>
    </section>
  );
}

function Legend({ tone, label }: { tone: string; label: string }) {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        fontSize: 'var(--text-caption)',
        color: 'var(--text-secondary)',
        lineHeight: 1.6,
      }}
    >
      <span style={{ width: 7, height: 7, borderRadius: '50%', background: tone }} />
      {label}
    </span>
  );
}

/* ───────── 任务行 ───────── */

function TaskRow({
  task,
  busy,
  locale,
  onEdit,
  onDelete,
  onRunNow,
  onToggle,
}: {
  task: ScheduledTaskDTO;
  busy: boolean;
  locale: string;
  onEdit: () => void;
  onDelete: () => void;
  onRunNow: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const selectSession = useStore((s) => s.selectSession);
  const setNav = useStore((s) => s.setNav);
  const [open, setOpen] = React.useState(false);

  return (
    <Card style={{ padding: 14, opacity: task.enabled ? 1 : 0.6 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span
              style={{
                fontSize: 'var(--text-callout)',
                fontWeight: 600,
                color: 'var(--text-primary)',
              }}
            >
              {task.title}
            </span>
            <Badge tone={task.enabled ? 'done' : 'neutral'}>
              {task.enabled ? t('schedule.enabled') : t('schedule.paused')}
            </Badge>
          </div>
          <div
            style={{
              fontSize: 'var(--text-subhead)',
              color: 'var(--text-secondary)',
              marginTop: 2,
            }}
          >
            {task.schedule.kind === 'once'
              ? `${t('schedule.once')} · ${new Date(task.schedule.at).toLocaleString(locale)}`
              : `${describeCron(task.schedule.expr, locale)} · ${task.timeZonePreview?.effectiveTimeZone ?? task.schedule.tz}`}
          </div>
          <div
            style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)', marginTop: 4 }}
          >
            {t('schedule.nextFire')}:{' '}
            {task.nextFire ? fmtDateTime(task.nextFire, locale) : t('schedule.never')}
            {task.runCount > 0 && (
              <>
                {'  ·  '}
                <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={linkBtn}>
                  {t('schedule.runHistory')} ({task.runCount})
                </button>
              </>
            )}
          </div>
        </div>
        <Switch label={`${t('schedule.enabled')} · ${task.title}`} checked={task.enabled} disabled={busy} onChange={onToggle} />
      </div>

      <div style={{ display: 'flex', gap: 6, marginTop: 12 }}>
        <Button variant="secondary" size="sm" disabled={busy} iconLeft={<Play size={13} />} onClick={onRunNow}>
          {t('schedule.runNow')}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} iconLeft={<Pencil size={13} />} onClick={onEdit}>
          {t('schedule.edit')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          iconLeft={<Trash2 size={13} />}
          onClick={onDelete}
          disabled={busy}
          style={{ color: 'var(--status-dead)' }}
        >
          {t('schedule.delete')}
        </Button>
      </div>

      {open && (
        <div
          style={{
            marginTop: 12,
            borderTop: '0.5px solid var(--separator)',
            paddingTop: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {task.runs.length === 0 && (
            <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
              {t('schedule.noRuns')}
            </span>
          )}
          {task.runs.map((r) => (
            <div
              key={r.runId}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 'var(--text-caption)',
              }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: statusTone[r.status],
                  flex: 'none',
                }}
              />
              <span style={{ color: 'var(--text-secondary)' }}>
                {fmtDateTime(r.firedAt, locale)}
              </span>
              <span style={{ color: 'var(--text-tertiary)' }}>{t(statusLabelKey[r.status])}{r.verifiedAt && ` · ${t('schedule.verified')}`}</span>
              {r.preview && (
                <span
                  style={{
                    color: 'var(--text-tertiary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    flex: 1,
                  }}
                >
                  — {r.preview}
                </span>
              )}
              {r.error && (
                <span
                  style={{
                    color: 'var(--status-dead)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    flex: 1,
                  }}
                >
                  — {r.error}
                </span>
              )}
              {r.sessionId && (
                <button
                  type="button"
                  onClick={() => {
                    void selectSession(r.sessionId);
                    setNav('chat');
                  }}
                  style={linkBtn}
                >
                  {t('schedule.openSession')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

/* ───────── 创建/编辑表单 ───────── */

function TaskForm({
  task,
  prefillAt,
  onClose,
  onSave,
}: {
  task: ScheduledTaskDTO | null;
  prefillAt?: string;
  onClose: () => void;
  onSave: (payload: ScheduleSavePayload) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [input, setInput] = React.useState(task?.input ?? '');
  const [title, setTitle] = React.useState(task?.title ?? '');
  const [kind, setKind] = React.useState<'once' | 'cron'>(task?.schedule.kind ?? 'once');
  const [at, setAt] = React.useState(
    task?.schedule.kind === 'once' ? isoToLocalInput(task.schedule.at) : (prefillAt ?? ''),
  );
  const [cron, setCron] = React.useState(
    task?.schedule.kind === 'cron' ? task.schedule.expr : '0 9 * * *',
  );
  const tz = task?.schedule.kind === 'cron' ? task.schedule.tz : systemTz();
  const legacyZone = task?.schedule.kind === 'cron' && task.schedule.timeZoneMode !== 'iana';
  const useDeclaredZone = !legacyZone;
  const catchUp = task?.catchUp ?? true;
  const requireApproval = task?.requireApproval ?? false;
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [enabled, setEnabled] = React.useState(task?.enabled ?? true);
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  const dialog = React.useRef<HTMLDialogElement>(null);
  const submitting = React.useRef(false);
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const node = dialog.current!;
    node.showModal();
    node.querySelector('textarea')?.focus();
    return () => { node.close(); previous?.focus(); };
  }, []);
  const close = () => { if (!submitting.current) onClose(); };

  const cronInvalid = kind === 'cron' && cron.trim().split(/\s+/).length !== 5;
  let validZone = true;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }).format(0); validZone = !!tz; } catch { validZone = false; }
  const canSave = (kind !== 'cron' || !useDeclaredZone || validZone) && input.trim().length > 0 && (kind === 'once' ? at.length > 0 : !cronInvalid);

  const submit = async () => {
    if (!canSave || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setErr(null);
    try {
      const schedule: ScheduleSavePayload['schedule'] =
        kind === 'once'
          ? { kind: 'once', at: new Date(at).toISOString() }
          : { kind: 'cron', expr: cron.trim(),
              tz: !useDeclaredZone && task?.schedule.kind === 'cron' ? task.schedule.tz : tz,
              timeZoneMode: useDeclaredZone ? 'iana' : task?.schedule.kind === 'cron' ? task.schedule.timeZoneMode : undefined };
      await onSave({
        input: input.trim(),
        title: title.trim() || undefined,
        schedule,
        enabled,
        catchUp,
        requireApproval,
        review: task?.review ?? false, // Retain legacy metadata; never enables an automatic reviewer.
      });
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    } finally {
      submitting.current = false;
    }
  };

  return (
    <dialog ref={dialog} className="schedule-dialog" aria-labelledby="schedule-form-title" aria-busy={busy}
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => { if (event.target === event.currentTarget) close(); }}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', margin: 0, border: 0,
        color: 'var(--text-primary)', boxSizing: 'border-box',
        zIndex: 80,
        background: 'var(--scrim, rgba(0,0,0,0.35))',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <div onClick={(e) => e.stopPropagation()} style={{ width: '100%', maxWidth: 540 }}>
        <Card
          style={{
            padding: 20,
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            maxHeight: '82vh',
            overflowY: 'auto',
          }}
        >
          <span id="schedule-form-title"
            style={{
              fontSize: 'var(--text-headline)',
              fontWeight: 700,
              color: 'var(--text-primary)',
            }}
          >
            {task ? t('schedule.edit') : t('schedule.newTask')}
          </span>

          <Field label={t('schedule.formInput')} hint={t('schedule.placeholderHint')}>
            <textarea
              aria-label={t('schedule.formInput')}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={t('schedule.formInputPlaceholder')}
              rows={3}
              style={textareaStyle}
            />
            <details className="schedule-input-preview" onToggle={event => setPreviewOpen(event.currentTarget.open)}>
              <summary>{t('schedule.previewInput')}</summary>
              {previewOpen && <div>
                <p>{t('schedule.previewInputHint')}</p>
                <pre>{resolveDatePlaceholders(input, new Date(), kind === 'cron' && useDeclaredZone && validZone ? tz : undefined) || t('schedule.formInputPlaceholder')}</pre>
              </div>}
            </details>
          </Field>

          <Field label={t('schedule.formTitle')}>
            <Input aria-label={t('schedule.formTitle')} value={title} onChange={(e) => setTitle(e.currentTarget.value)} />
          </Field>

          <Field label={t('schedule.formKind')}>
            <SegmentedControl
              value={kind}
              onChange={(v) => setKind(v as 'once' | 'cron')}
              options={[
                { value: 'once', label: t('schedule.once') },
                { value: 'cron', label: t('schedule.cron') },
              ]}
            />
          </Field>

          {kind === 'once' ? (
            <Field label={t('schedule.at')}>
              <input
                type="datetime-local"
                aria-label={t('schedule.at')}
                value={at}
                onChange={(e) => setAt(e.target.value)}
                style={textInputStyle}
              />
            </Field>
          ) : (
            <CronBuilder value={cron} onChange={setCron} tz={useDeclaredZone ? tz : systemTz()} invalid={cronInvalid} />
          )}

          <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ fontSize: 'var(--text-subhead)', color: 'var(--text-primary)' }}>{t('schedule.enabled')}</span>
            <Switch checked={enabled} onChange={setEnabled} />
          </label>

          {err && (
            <span role="alert" style={{ fontSize: 'var(--text-caption)', color: 'var(--status-dead)' }}>
              {err}
            </span>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
            <Button variant="ghost" disabled={busy} onClick={close}>
              {t('schedule.cancel')}
            </Button>
            <Button variant="primary" disabled={!canSave || busy} onClick={() => void submit()}>
              {busy ? <Spinner size={13} /> : t('schedule.save')}
            </Button>
          </div>
        </Card>
      </div>
    </dialog>
  );
}

/* ───────── cron 友好编辑器 ───────── */

type Freq = 'daily' | 'weekly' | 'monthly' | 'custom';

function CronBuilder({
  value,
  onChange,
  tz,
  invalid,
}: {
  value: string;
  onChange: (cron: string) => void;
  tz: string;
  invalid: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const initial = React.useMemo(() => parseCron(value), [value]);

  const [freq, setFreq] = React.useState<Freq>(initial?.freq ?? 'custom');
  const [hour, setHour] = React.useState(initial ? initial.hour : 9);
  const [minute, setMinute] = React.useState(initial ? initial.minute : 0);
  const [days, setDays] = React.useState<number[]>(initial?.freq === 'weekly' ? initial.days : [1]);
  const [dom, setDom] = React.useState(initial?.freq === 'monthly' ? initial.dom : 1);
  const [raw, setRaw] = React.useState(value);

  const composed = (): string => {
    if (freq === 'daily') return buildCron({ freq: 'daily', hour, minute });
    if (freq === 'weekly')
      return buildCron({ freq: 'weekly', hour, minute, days: days.length ? days : [1] });
    if (freq === 'monthly') return buildCron({ freq: 'monthly', hour, minute, dom });
    return raw;
  };

  // 结构化档位：任何子项变化都重算 cron 上报；custom 由 raw 驱动。
  // （deps 仅列结构化输入；onChange 来自父组件 setState，引用稳定。）
  React.useEffect(() => {
    if (freq === 'custom') return;
    onChange(composed());
  }, [freq, hour, minute, days, dom]);

  const time = timeString(hour, minute);
  const onTime = (v: string) => {
    const p = parseTime(v);
    setHour(p.hour);
    setMinute(p.minute);
  };
  // 至少保留一个星期（避免空选导致语义漂移成「每天」）
  const toggleDay = (d: number) =>
    setDays((cur) =>
      cur.includes(d) ? (cur.length > 1 ? cur.filter((x) => x !== d) : cur) : [...cur, d],
    );

  const preview = describeCron(composed(), lang);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <span
        style={{ fontSize: 'var(--text-subhead)', fontWeight: 600, color: 'var(--text-secondary)' }}
      >
        {t('schedule.formKind')}
      </span>
      <SegmentedControl
        value={freq}
        size="sm"
        onChange={(v) => {
          if (v === 'custom') setRaw(composed());
          setFreq(v as Freq);
        }}
        options={[
          { value: 'daily', label: t('schedule.freqDaily') },
          { value: 'weekly', label: t('schedule.freqWeekly') },
          { value: 'monthly', label: t('schedule.freqMonthly') },
          { value: 'custom', label: t('schedule.freqCustom') },
        ]}
      />

      {freq === 'weekly' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
            {t('schedule.onWeekdays')}
          </span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {[0, 1, 2, 3, 4, 5, 6].map((d) => {
              const on = days.includes(d);
              return (
                <button
                  key={d}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleDay(d)}
                  style={{
                    minWidth: 38,
                    height: 30,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-control)',
                    border: 'none',
                    cursor: 'pointer',
                    fontSize: 'var(--text-subhead)',
                    fontWeight: on ? 600 : 400,
                    color: on ? 'var(--text-on-accent)' : 'var(--text-secondary)',
                    background: on ? 'var(--accent)' : 'var(--surface-sunken)',
                    boxShadow: on ? 'none' : 'var(--ring-control)',
                  }}
                >
                  {weekdayShort(d, lang)}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {freq === 'monthly' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
            {t('schedule.dayOfMonth')}
          </span>
          <select aria-label={t('schedule.dayOfMonth')} value={dom} onChange={(e) => setDom(Number(e.target.value))} style={selectStyle}>
            {Array.from({ length: 31 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n}
                {t('schedule.dayOfMonthUnit')}
              </option>
            ))}
          </select>
        </div>
      )}

      {freq === 'custom' ? (
        <Field label={t('schedule.cronExpr')} hint={t('schedule.cronHint')}>
          <Input
            aria-label={t('schedule.cronExpr')}
            value={raw}
            onChange={(e) => {
              setRaw(e.currentTarget.value);
              onChange(e.currentTarget.value);
            }}
            invalid={invalid}
          />
        </Field>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
            {t('schedule.atTime')}
          </span>
          <input
            type="time"
            aria-label={t('schedule.atTime')}
            value={time}
            onChange={(e) => onTime(e.target.value)}
            style={selectStyle}
          />
        </div>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 12px',
          borderRadius: 'var(--radius-control)',
          background: 'var(--status-brand-soft, var(--surface-sunken))',
          fontSize: 'var(--text-subhead)',
          color: 'var(--text-primary)',
        }}
      >
        <span style={{ fontWeight: 600 }}>{preview}</span>
        <span
          style={{
            marginLeft: 'auto',
            fontFamily: 'var(--font-mono, ui-monospace, monospace)',
            fontSize: 'var(--text-caption)',
            color: 'var(--text-tertiary)',
          }}
        >
          {composed()} · {tz}
        </span>
      </div>
    </div>
  );
}

/* ───────── helpers ───────── */

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      <span
        style={{ fontSize: 'var(--text-subhead)', fontWeight: 600, color: 'var(--text-secondary)' }}
      >
        {label}
      </span>
      {children}
      {hint && (
        <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
          {hint}
        </span>
      )}
    </div>
  );
}

const linkBtn: React.CSSProperties = {
  border: 'none',
  background: 'none',
  padding: 0,
  cursor: 'pointer',
  color: 'var(--accent, var(--status-watch))',
  fontSize: 'inherit',
};

const textareaStyle: React.CSSProperties = {
  width: '100%',
  resize: 'vertical',
  padding: '8px 12px',
  background: 'var(--surface-sunken)',
  border: 'none',
  borderRadius: 'var(--radius-control)',
  boxShadow: 'var(--ring-control)',
  color: 'var(--text-primary)',
  fontSize: 'var(--text-subhead)',
  fontFamily: 'inherit',
  outline: 'none',
};

const textInputStyle: React.CSSProperties = {
  height: 'var(--control-h-md)',
  padding: '0 12px',
  background: 'var(--surface-sunken)',
  border: 'none',
  borderRadius: 'var(--radius-control)',
  boxShadow: 'var(--ring-control)',
  color: 'var(--text-primary)',
  fontSize: 'var(--text-subhead)',
  fontFamily: 'inherit',
  outline: 'none',
};

const selectStyle: React.CSSProperties = {
  height: 'var(--control-h-md)',
  padding: '0 10px',
  background: 'var(--surface-sunken)',
  border: 'none',
  borderRadius: 'var(--radius-control)',
  boxShadow: 'var(--ring-control)',
  color: 'var(--text-primary)',
  fontSize: 'var(--text-subhead)',
  fontFamily: 'inherit',
  outline: 'none',
};

function monthCells(monthStart: Date): { date: Date; inMonth: boolean }[] {
  const firstWeekday = monthStart.getDay(); // 0=Sun
  const start = new Date(monthStart);
  start.setDate(1 - firstWeekday);
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    return { date: d, inMonth: d.getMonth() === monthStart.getMonth() };
  });
}

const pad = (n: number) => String(n).padStart(2, '0');

function fmtDateTime(iso: string, locale: string): string {
  return new Date(iso).toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
function fmtTime(iso: string, locale: string): string {
  return new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

function systemTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** 把现有 task + 局部改动拼成完整 save payload（toggle 启停用）。 */
function toPayload(
  task: ScheduledTaskDTO,
  patch: Partial<ScheduleSavePayload>,
): ScheduleSavePayload {
  return {
    input: task.input,
    title: task.title,
    schedule: task.schedule,
    enabled: task.enabled,
    catchUp: task.catchUp,
    requireApproval: task.requireApproval,
    review: task.review,
    ...patch,
  };
}
