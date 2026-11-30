import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { taskDateKey } from '../taskFilters';

/** Local calendar dates; the popup uses the app's theme instead of OS accent colors. */
export function FilterDatePicker({ label, value, onChange, min, max, disabled }: {
  label: string; value: string; onChange: (value: string) => void;
  min?: string; max?: string; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => new Date());
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const anchor = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  useLayoutEffect(() => {
    if (!open || !anchor.current) return;
    const rect = anchor.current.getBoundingClientRect();
    setPosition({ top: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 334)), left: Math.max(8, Math.min(rect.left, window.innerWidth - 288)) });
    popup.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"], .filter-calendar-days button:not(:disabled)')?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!anchor.current?.contains(event.target as Node) && !popup.current?.contains(event.target as Node)) setOpen(false);
    };
    const resize = () => setOpen(false);
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', resize);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', resize); };
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const start = new Date(month.getFullYear(), month.getMonth(), 1);
  const offset = (start.getDay() + 6) % 7;
  const today = taskDateKey(new Date().toISOString());
  const permitted = (day: string) => (!min || day >= min) && (!max || day <= max);
  const choose = (day: string) => { onChange(day); close(); };
  return <div className="filter-date-input" ref={anchor}>
    <input type="date" aria-label={label} value={value} min={min} max={max} disabled={disabled} onChange={e => onChange(e.target.value)}/>
    <button type="button" ref={trigger} aria-label={`选择${label}`} aria-expanded={open} aria-haspopup="dialog" disabled={disabled}
      onClick={() => { setMonth(value ? new Date(`${value}T12:00:00`) : new Date()); setOpen(!open); }}><CalendarDays size={15}/></button>
    {open && createPortal(<div ref={popup} className="filter-calendar" role="dialog" aria-label={label} style={position}
      onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}
      onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node) && !anchor.current?.contains(e.relatedTarget as Node)) setOpen(false); }}>
      <header><strong>{month.getFullYear()} 年 {month.getMonth() + 1} 月</strong><div>
        <button type="button" aria-label="上个月" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><ChevronLeft size={15}/></button>
        <button type="button" aria-label="下个月" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><ChevronRight size={15}/></button>
      </div></header>
      <div className="filter-calendar-week">{['一', '二', '三', '四', '五', '六', '日'].map(day => <span key={day}>{day}</span>)}</div>
      <div className="filter-calendar-days">{Array.from({ length: 42 }, (_, i) => {
        const date = new Date(start.getFullYear(), start.getMonth(), i - offset + 1, 12);
        const day = taskDateKey(date.toISOString());
        return <button key={day} type="button" aria-label={day} aria-pressed={day === value} aria-current={day === today ? 'date' : undefined}
          className={date.getMonth() !== month.getMonth() ? 'outside-month' : ''} disabled={!permitted(day)} onClick={() => choose(day)}>{date.getDate()}</button>;
      })}</div>
      <footer><button type="button" onClick={() => choose('')}>清除</button><button type="button" disabled={!permitted(today)} onClick={() => choose(today)}>今天</button></footer>
    </div>, document.body)}
  </div>;
}
