import React from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Search, X } from 'lucide-react';
import { TAG_GROUPS, groupTagFacets, tagGroupId } from '../tagGroups';

const TAG_BATCH_SIZE = 40;

export interface TagFilterProps {
  facets: { tag: string; count: number }[];
  selectedTags: string[];
  untagged: boolean;
  untaggedCount: number;
  total: number;
  onChange: (tags: string[], untagged: boolean) => void;
  disabled?: boolean;
  compact?: boolean;
}

/** A shared, read-only view of effective tags; choosing a tag never edits it. */
export function TagFilter({ facets, selectedTags, untagged, untaggedCount, onChange, disabled = false, compact = false }: TagFilterProps) {
  const root = React.useRef<HTMLDivElement>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const search = React.useRef<HTMLInputElement>(null);
  const options = React.useRef<HTMLDivElement>(null);
  const opener = React.useRef<HTMLButtonElement | undefined>(undefined);
  const openerGroup = React.useRef<string | undefined>(undefined);
  const focusSelection = React.useRef<number | undefined>(undefined);
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [category, setCategory] = React.useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = React.useState(TAG_BATCH_SIZE);
  const [wide, setWide] = React.useState(false);
  const [position, setPosition] = React.useState({ left: 0, top: 0, width: 300, maxHeight: 340 });
  const popoverId = React.useId();
  const selected = new Set(selectedTags);
  const hasSelection = selectedTags.length > 0 || untagged;
  const atLimit = selectedTags.length >= 50;
  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) (opener.current?.isConnected ? opener.current : trigger.current)?.focus();
  };
  React.useLayoutEffect(() => {
    if (compact) return;
    const element = root.current;
    if (!element) return;
    const measure = () => setWide(element.clientWidth >= 380);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [compact]);
  React.useLayoutEffect(() => {
    const index = focusSelection.current;
    if (index === undefined) return;
    focusSelection.current = undefined;
    const chips = root.current?.querySelectorAll<HTMLButtonElement>('.lb-tag-selected .lb-tag-chip');
    (chips?.length ? chips[Math.min(index, chips.length - 1)] : trigger.current)?.focus();
  }, [selectedTags, untagged]);
  React.useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = (opener.current?.isConnected ? opener.current : trigger.current)?.getBoundingClientRect();
      if (!anchor) return;
      const width = Math.min(340, window.innerWidth - 24);
      const below = window.innerHeight - anchor.bottom - 18;
      const above = anchor.top - 18;
      const upward = below < 240 && above > below;
      const maxHeight = Math.max(100, Math.min(340, upward ? above : below));
      setPosition({ width, maxHeight, left: Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12)),
        top: upward ? Math.max(12, anchor.top - maxHeight - 6) : anchor.bottom + 6 });
    };
    place(); search.current?.focus();
    const observer = new ResizeObserver(place);
    if (root.current) observer.observe(root.current);
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation(); close(true);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, category]);
  React.useLayoutEffect(() => {
    if (options.current) options.current.scrollTop = 0;
  }, [query, category]);

  const toggle = (tag: string) => {
    if (selected.has(tag)) onChange(selectedTags.filter(value => value !== tag), false);
    else if (!atLimit) onChange([...selectedTags, tag], false);
  };
  const removeChip = (tag?: string) => {
    focusSelection.current = tag ? Math.max(0, selectedTags.indexOf(tag)) : 0;
    if (tag) toggle(tag); else onChange([], false);
  };
  const groups = groupTagFacets(facets).map(group => ({ ...group,
    available: group.facets.filter(facet => facet.count > 0 || selected.has(facet.tag)).length,
  }));
  const quick = compact ? [] : groups.filter(group => group.available > 0).slice(0, wide ? 5 : 3);
  const expandedTopic = opener.current?.isConnected && quick.some(group => group.id === openerGroup.current)
    ? openerGroup.current : undefined;
  const currentGroup = groups.find(group => group.id === category);
  const currentLabel = TAG_GROUPS.find(group => group.id === category)?.label;
  const needle = query.trim().toLocaleLowerCase();
  // Searching is intentionally independent of category navigation. Long-tail
  // tags and currently unavailable combinations must remain discoverable.
  const visible = needle ? facets.filter(facet => facet.tag.toLocaleLowerCase().includes(needle))
    : currentGroup?.facets ?? [];
  const overview = !needle && category === null;
  const showUntagged = overview || (!!needle && '无标签'.includes(needle));
  const navigate = (id: string | null) => {
    setCategory(id); setQuery(''); setVisibleLimit(TAG_BATCH_SIZE);
  };
  const openPicker = (id: string | null, button: HTMLButtonElement) => {
    if (open && opener.current === button && (compact || category === id && !query)) { close(); return; }
    opener.current = button; openerGroup.current = id ?? undefined; navigate(id); setOpen(true);
  };
  const selection = hasSelection && <div className="lb-tag-selected" aria-label="已选标签，同时包含">
      {selectedTags.map(tag => <button key={tag} type="button" className="lb-tag-chip selected" disabled={disabled}
        aria-label={`移除标签：${tag}`} title={tag} onClick={() => removeChip(tag)}><Check size={12} /><span>{tag}</span><X size={12} /></button>)}
      {untagged && <button type="button" className="lb-tag-chip selected" disabled={disabled} aria-label="移除无标签筛选"
        onClick={() => removeChip()}><Check size={12} /><span>无标签</span><X size={12} /></button>}
      <button type="button" className="lb-tag-clear" disabled={disabled} onClick={() => removeChip()}>清除筛选</button>
    </div>;
  return <div className={`lb-tag-filter${compact ? ' compact' : ''}`} ref={root} onBlur={event => {
    if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) close();
  }}>
    {!compact && selection}
    {compact ? <button type="button" ref={trigger} className={`lb-tag-more${hasSelection ? ' selected' : ''}`}
      aria-label={untagged ? '全部标签，已筛选无标签资料' : hasSelection ? `全部标签，已选 ${selectedTags.length} 个` : '全部标签'}
      title={untagged ? '仅无标签资料' : hasSelection ? `已选：${selectedTags.join('、')}` : '按分类浏览或搜索标签'}
      aria-expanded={open} aria-controls={popoverId} aria-haspopup="dialog"
      onClick={event => openPicker(null, event.currentTarget)}>全部标签
      {hasSelection && <span className="lb-tag-selection-count" aria-hidden="true">{untagged ? 1 : selectedTags.length}</span>}
      <ChevronDown size={12} /></button>
      : <div className={`lb-tag-quick${wide ? ' wide' : ''}`} aria-label="按主题浏览标签">
      {quick.map(group => <button key={group.id} type="button" className="lb-tag-topic" disabled={disabled}
        title={`${group.label} · ${group.facets.length} 个标签`}
        aria-label={`浏览${group.label}标签`} aria-haspopup="dialog" aria-controls={popoverId}
        aria-expanded={open && expandedTopic === group.id}
        onClick={event => openPicker(group.id, event.currentTarget)}><span>{group.label}</span><ChevronRight size={12} /></button>)}
      <button type="button" ref={trigger} className="lb-tag-more" aria-expanded={open && expandedTopic === undefined} aria-controls={popoverId}
        aria-haspopup="dialog" onClick={event => openPicker(null, event.currentTarget)}>浏览全部标签<ChevronDown size={12} /></button>
    </div>}
    {open && <div id={popoverId} role="dialog" aria-label="选择筛选标签" className="lb-tag-popover" style={position}>
      <div className="lb-tag-search"><Search size={14} /><input ref={search} aria-label="查找标签" placeholder="搜索所有标签…"
        value={query} maxLength={200} onChange={event => { setQuery(event.target.value); setVisibleLimit(TAG_BATCH_SIZE); }} />
        <button type="button" className="lb-icon" aria-label="关闭标签选择" onClick={() => close(true)}><X size={14} /></button></div>
      {compact && selection}
      <div className="lb-tag-heading">
        {needle ? <><strong>全部分类的搜索结果</strong><small>{visible.length} 个标签</small></>
          : category ? <><button type="button" className="lb-icon" aria-label="返回标签分类" onClick={() => navigate(null)}><ArrowLeft size={14} /></button>
            <strong>{currentLabel}</strong><small>{currentGroup?.available ?? 0} 个可选标签</small></>
          : <><strong>按主题找标签</strong><small>{facets.length} 个标签</small></>}
      </div>
      <div className="lb-tag-options" ref={options}>
        {overview && groups.map(group => <button key={group.id} type="button" className="lb-tag-group"
          aria-label={`${group.label}，${group.facets.length} 个标签，${group.available} 个可选`}
          disabled={disabled || group.available === 0} onClick={() => navigate(group.id)}>
          <span className="lb-tag-group-text"><strong>{group.label}</strong>
            <span>{group.facets.slice(0, 3).map(facet => facet.tag).join(' · ')}</span></span>
          <span className="lb-tag-group-count">{group.facets.length} 个标签
            {group.available < group.facets.length && <small>{group.available} 个可选</small>}</span><ChevronRight size={13} />
        </button>)}
        {showUntagged && <div className="lb-tag-untagged"><button type="button" className={'lb-tag-option' + (untagged ? ' selected' : '')}
          aria-label={`无标签资料，${untaggedCount} 篇`} aria-pressed={untagged} disabled={disabled || (!untagged && untaggedCount === 0)}
          onClick={() => onChange([], !untagged)}>
          <span className="lb-tag-check">{untagged && <Check size={13} />}</span><span>无标签</span><small>{untaggedCount} 篇</small></button></div>}
        {visible.slice(0, visibleLimit).map(facet => <button key={facet.tag} type="button" className={'lb-tag-option' + (selected.has(facet.tag) ? ' selected' : '')}
          title={facet.tag} aria-pressed={selected.has(facet.tag)} disabled={disabled || (!selected.has(facet.tag) && (facet.count === 0 || atLimit))}
          onClick={() => toggle(facet.tag)}><span className="lb-tag-check">{selected.has(facet.tag) && <Check size={13} />}</span>
          <span className="lb-tag-option-name">{facet.tag}{needle && <small>{TAG_GROUPS.find(group => group.id === tagGroupId(facet.tag))?.label}</small>}</span>
          <small>{facet.count} 篇</small></button>)}
        {visible.length > TAG_BATCH_SIZE && <div className="lb-tag-page">
          <span>已显示 {Math.min(visibleLimit, visible.length)} / {visible.length} 个标签</span>
          <button type="button" aria-disabled={visibleLimit >= visible.length} onClick={() => {
            if (visibleLimit < visible.length) setVisibleLimit(value => value + TAG_BATCH_SIZE);
          }}>{visibleLimit < visible.length ? '加载更多标签' : '已显示全部标签'}</button>
        </div>}
        {!visible.length && needle && !showUntagged && <p className="lb-tag-no-match">没有找到这个标签</p>}
        {!needle && (category ? !currentGroup?.facets.length : !facets.length && !untaggedCount) &&
          <p className="lb-tag-no-match">当前范围暂无可用标签</p>}
      </div>
      <div className="lb-tag-rule">{atLimit ? '最多选择 50 个标签，可先移除已有标签。' : overview ? '先选主题，再选标签；多个标签同时匹配' : '多个标签同时匹配'}</div>
    </div>}
  </div>;
}
