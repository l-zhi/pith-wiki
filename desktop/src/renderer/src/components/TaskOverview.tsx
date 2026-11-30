import { useMemo, type CSSProperties } from 'react';
import { Folder, Layers } from 'lucide-react';
import type { QueueJobDTO } from '../../../shared/protocol';
import { summarizeTasks } from '../taskOverview';
import type { TaskStatusFilter } from '../taskFilters';

const colors: Record<Exclude<TaskStatusFilter, ''>, string> = {
  completed: 'var(--accent)', running: '#e48b50', pending: '#d8baba', dead: '#8e2738',
  needs_attention: '#bb647c', waiting_approval: '#c397b0', paused: '#a9a4b2', cancelled: '#bcbcc2', ignored: '#dddde2',
};
export function TaskOverview({ jobs, unavailable, status, source, disabled, onStatus, onSource }: {
  jobs: QueueJobDTO[]; unavailable: boolean; status: TaskStatusFilter; source: string; disabled: boolean;
  onStatus: (status: TaskStatusFilter) => void; onSource: (source: string) => void;
}) {
  const summary = useMemo(() => summarizeTasks(unavailable ? [] : jobs), [jobs, unavailable]);
  const segments = [...summary.statuses].sort((a, b) => Number(b.key === 'completed') - Number(a.key === 'completed')).filter(s => s.count);
  const completed = summary.statuses.find(s => s.key === 'completed')!.count;
  return <section className="td-storage" aria-label="任务分布与来源筛选">
    <div className="td-storage-heading"><strong>任务分布 <span>{unavailable ? '—' : summary.total.toLocaleString()} 项</span></strong>
      <span>{summary.total ? `${(completed / summary.total * 100).toFixed(1)}% 已完成` : unavailable ? '正在读取' : '暂无任务'}</span>
    </div>
    <div className="td-storage-track" role="group" aria-label="按任务状态筛选">
      {segments.map(s => <button key={s.key} className="td-storage-segment" disabled={disabled || unavailable}
        style={{ flexGrow: s.count, '--segment-color': colors[s.key] } as CSSProperties}
        aria-label={`${s.label}：${s.count} 项任务，${s.files} 个文件`} aria-pressed={status === s.key}
        onClick={() => onStatus(status === s.key ? '' : s.key)}>
        <span className="td-storage-tooltip" role="tooltip"><strong>{s.label}</strong><span>{s.count.toLocaleString()} 项任务 · {s.files.toLocaleString()} 个文件</span><small>点击{status === s.key ? '取消' : '查看'}此状态</small></span>
      </button>)}
    </div>
    <div className="td-storage-legend" aria-label="状态快捷筛选">
      <button disabled={disabled || unavailable} aria-pressed={!status} onClick={() => onStatus('')}>全部状态</button>
      {summary.statuses.filter(s => s.count || s.key === 'running').map(s => <button key={s.key} disabled={disabled || unavailable} aria-pressed={status === s.key}
        onClick={() => onStatus(status === s.key ? '' : s.key)}><i style={{ background: colors[s.key] }}/>{s.label}<span>{s.count.toLocaleString()}</span></button>)}
    </div>
    <div className="td-source-cards" aria-label="按来源集合筛选，文件数为已入队原文去重数量">
      <button disabled={disabled || unavailable} aria-pressed={!source} onClick={() => onSource('')}><Layers size={17}/><span><strong>全部来源</strong><small>{summary.files.toLocaleString()} 个文件</small></span></button>
      {summary.collections.map(c => <button key={c.name} disabled={disabled} aria-pressed={source === c.name}
        title={`${c.name}：${c.files} 个已入队文件，${c.count} 项任务；点击筛选，再次点击取消`}
        onClick={() => onSource(source === c.name ? '' : c.name)}><Folder size={17}/><span><strong>{c.name || '未分类'}</strong><small>{c.files ? `${c.files.toLocaleString()} 个文件` : `${c.count.toLocaleString()} 项任务`}</small></span></button>)}
    </div>
  </section>;
}
