import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EngineEvent, LibrarySearchDTO } from '../src/shared/protocol';

// Exercise event handlers and request lifetimes without mounting a browser or
// opening a real profile. The hook runner retains state across user actions.
const probe = vi.hoisted(() => ({
  hooks: [] as any[], cursor: 0, effects: [] as Array<() => void>,
  state: {} as Record<string, any>, request: vi.fn(), listeners: new Set<(event: EngineEvent) => void>(),
  domEvents: new Map<string, Function>(),
  node: { scrollTop: 0, clientWidth: 300, focus: vi.fn(), showModal() {}, close() {}, abort() {},
    querySelector() { return { focus() {} }; }, contains(): boolean { return true; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 180, bottom: 210, right: 300 }; } },
}));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  const effect = (run: () => void | (() => void), deps: unknown[]) => {
    const i = probe.cursor++, previous = probe.hooks[i];
    if (previous && deps.every((value, index) => Object.is(value, previous.deps[index]))) return;
    const item = { deps, cleanup: undefined as void | (() => void) };
    probe.hooks[i] = item;
    probe.effects.push(() => { previous?.cleanup?.(); item.cleanup = run(); });
  };
  return { ...actual, default: { ...actual,
    useState: (initial: unknown) => {
      const i = probe.cursor++;
      if (!(i in probe.hooks)) probe.hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [probe.hooks[i], (value: unknown) => { probe.hooks[i] = typeof value === 'function' ? value(probe.hooks[i]) : value; }];
    },
    useRef: (value: unknown) => {
      const i = probe.cursor++;
      return probe.hooks[i] ?? (probe.hooks[i] = { current: value === null ? probe.node : value });
    },
    useId: () => `test-${probe.cursor++}`, useEffect: effect, useLayoutEffect: effect,
  } };
});
vi.mock('../src/renderer/src/store', () => ({ useStore: Object.assign(
  (select: (state: any) => unknown) => select(probe.state),
  { getState: () => probe.state, setState: (patch: object) => Object.assign(probe.state, patch) },
) }));
vi.mock('../src/renderer/src/bridge', () => ({ bridge: {
  request: probe.request, onEvent: (listener: (event: EngineEvent) => void) => {
    probe.listeners.add(listener); return () => probe.listeners.delete(listener);
  },
} }));
import { SearchDialog } from '../src/renderer/src/views/LibrarySearch';
import { TagFilter, type TagFilterProps } from '../src/renderer/src/components/TagFilter';

function render(run = () => SearchDialog()) {
  probe.cursor = 0;
  const tree = run();
  probe.effects.splice(0).forEach(effect => effect());
  return tree;
}
function nodes(node: React.ReactNode): React.ReactElement<any>[] {
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
}
function find(tree: React.ReactNode, predicate: (node: React.ReactElement<any>) => boolean) {
  const value = nodes(tree).find(predicate);
  expect(value).toBeDefined(); return value!;
}
const tagProps = (tree: React.ReactNode) => find(tree, node => node.type === TagFilter).props as TagFilterProps;
const byText = (text: string) => (node: React.ReactElement<any>) => node.type === 'button' && React.Children.toArray(node.props.children).includes(text);
const results = (start = 0, count = 1, total = count): LibrarySearchDTO => ({
  hits: Array.from({ length: count }, (_, index) => ({ entry: { id: `doc-${start + index}`, collection: 'work',
    title: `Document ${start + index}`, wikiPath: `work/${start + index}.md`, tags: ['AI'], summary: '', sourceType: 'file', updated: '' },
  snippet: '', matchedIn: 'wiki' as const })), total, sourceUnavailable: 0, sourceTruncated: 0,
  tagFacets: [{ tag: 'AI', count: total }, { tag: 'Agents', count: 2 }], untaggedCount: 1,
});

beforeEach(() => {
  vi.useFakeTimers(); probe.request.mockReset(); probe.node.focus.mockClear();
  probe.state = { globalSearchTags: [], collections: [{ id: 'work' }], openEntry: vi.fn().mockResolvedValue(true) };
  vi.stubGlobal('document', { activeElement: { focus() {} },
    addEventListener: (name: string, fn: Function) => probe.domEvents.set(name, fn),
    removeEventListener: (name: string) => probe.domEvents.delete(name),
  });
  vi.stubGlobal('window', { innerWidth: 900, innerHeight: 700, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  probe.hooks.forEach(item => item?.cleanup?.()); probe.hooks = []; probe.effects = []; probe.listeners.clear(); probe.domEvents.clear();
  vi.useRealTimers(); vi.unstubAllGlobals();
});

it('opens seeded tags as filter results and loads beyond 100 without losing the selected tag', async () => {
  probe.state.globalSearchTags = ['AI'];
  probe.request.mockResolvedValueOnce(results(0, 100, 103)).mockResolvedValueOnce(results(100, 3, 103));
  render(); await vi.runAllTimersAsync();
  let tree = render();
  expect(probe.request.mock.calls[0][0]).toMatchObject({ tags: ['AI'], query: '', offset: 0 });
  expect(nodes(tree).some(node => typeof node.props.children === 'string' && node.props.children.includes('最近收录 ·'))).toBe(false);
  expect(tagProps(tree).facets[0].count).toBe(103);
  find(tree, byText('加载更多')).props.onClick();
  render(); await vi.runAllTimersAsync(); tree = render();
  expect(probe.request.mock.calls[1][0]).toMatchObject({ tags: ['AI'], offset: 100 });
  expect(nodes(tree).filter(node => node.type === 'button' && node.props.className === 'lb-item')).toHaveLength(103);
  expect(nodes(tree).some(byText('加载更多'))).toBe(false);
});

it('keeps only path and compact tags in search, preserving tags across path changes and recent results after clearing', async () => {
  probe.request.mockResolvedValue(results(0, 10, 10));
  render(); await vi.runAllTimersAsync();
  let tree = render();
  expect(tagProps(tree).compact).toBe(true);
  expect(nodes(tree).filter(node => node.type === 'select')).toHaveLength(1);
  expect(nodes(tree).some(node => node.type === 'details')).toBe(false);
  const path = () => find(tree, node => node.props['aria-label'] === '搜索路径');
  expect(path().props.value).toBe('');
  path().props.onChange({ target: { value: 'work' } });
  render(); await vi.runAllTimersAsync(); tree = render();
  expect(probe.request.mock.lastCall?.[0]).toMatchObject({ collection: 'work', tags: [], query: '' });
  expect(probe.request.mock.lastCall?.[0]).not.toHaveProperty('sourceType');
  expect(nodes(tree).some(node => node.props.children === '最近收录 · 10 篇')).toBe(true);
  tagProps(tree).onChange(['AI'], false);
  render(); await vi.runAllTimersAsync(); tree = render();
  path().props.onChange({ target: { value: '' } });
  render(); await vi.runAllTimersAsync(); tree = render();
  expect(probe.request.mock.lastCall?.[0]).toMatchObject({ collection: undefined, tags: ['AI'], query: '' });
  expect(tagProps(tree).selectedTags).toEqual(['AI']);
  tagProps(tree).onChange([], false);
  render(); await vi.runAllTimersAsync(); tree = render();
  expect(nodes(tree).some(node => node.props.children === '最近收录 · 10 篇')).toBe(true);
});

it('debounces typing but applies tag clicks immediately and ignores a previous response', async () => {
  let resolveOld!: (value: LibrarySearchDTO) => void;
  probe.request.mockResolvedValueOnce(results()).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce(results(20));
  render(); await vi.runAllTimersAsync();
  let tree = render();
  find(tree, node => node.props['aria-label'] === '搜索关键词').props.onChange({ target: { value: 'agent' } });
  render(); await vi.advanceTimersByTimeAsync(249);
  expect(probe.request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  tree = render(); tagProps(tree).onChange(['AI'], false);
  render(); await vi.advanceTimersByTimeAsync(0);
  expect(probe.request).toHaveBeenCalledTimes(3);
  resolveOld(results(99)); await Promise.resolve(); tree = render();
  expect(nodes(tree).some(node => node.type === 'strong' && node.props.children === 'Document 20')).toBe(true);
  expect(nodes(tree).some(node => node.type === 'strong' && node.props.children === 'Document 99')).toBe(false);
});

it('invalidates cached hits and facets on a library change before accepting the new projection', async () => {
  let resolveNext!: (value: LibrarySearchDTO) => void;
  probe.request.mockResolvedValueOnce(results()).mockImplementationOnce(() => new Promise(resolve => { resolveNext = resolve; }));
  render(); await vi.runAllTimersAsync(); render();
  probe.listeners.forEach(listener => listener({ kind: 'library.changed', wikiPath: 'work/0.md' }));
  let tree = render();
  expect(tagProps(tree).facets).toEqual([]);
  expect(nodes(tree).filter(node => node.type === 'button' && node.props.className === 'lb-item')).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(0); resolveNext(results(5)); await Promise.resolve(); tree = render();
  expect(nodes(tree).some(node => node.type === 'strong' && node.props.children === 'Document 5')).toBe(true);
});

it('never presents previous hits under a failed new filter and allows clearing a pending filter', async () => {
  let rejectFilter!: (reason: Error) => void;
  probe.request.mockResolvedValueOnce(results(0, 10, 120)).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFilter = reject; }))
    .mockResolvedValueOnce(results(0, 10, 120));
  render(); await vi.runAllTimersAsync();
  let tree = render(); tagProps(tree).onChange(['AI'], false);
  tree = render(); await vi.advanceTimersByTimeAsync(0);
  expect(nodes(tree).filter(node => node.type === 'button' && node.props.className === 'lb-item')).toHaveLength(0);
  expect(tagProps(tree).disabled).toBe(false);
  rejectFilter(new Error('Search failed')); await vi.runAllTimersAsync(); tree = render();
  expect(tagProps(tree).selectedTags).toEqual(['AI']);
  expect(nodes(tree).some(byText('加载更多'))).toBe(false);
  expect(nodes(tree).filter(node => node.type === 'button' && node.props.className === 'lb-item')).toHaveLength(0);
  tagProps(tree).onChange([], false); render(); await vi.runAllTimersAsync(); tree = render();
  expect(nodes(tree).filter(node => node.type === 'button' && node.props.className === 'lb-item')).toHaveLength(10);
});

const namedTagOptions = (tree: React.ReactNode) => nodes(tree).filter(node =>
  node.type === 'button' && node.props.className?.startsWith('lb-tag-option') && node.props.title);
const clickBrowseAll = (tree: React.ReactNode) => find(tree, byText('浏览全部标签')).props.onClick({ currentTarget: probe.node });
const clickTopic = (tree: React.ReactNode, label: string) => find(tree, node => node.props['aria-label'] === `浏览${label}标签`)
  .props.onClick({ currentTarget: probe.node });
const searchTags = (tree: React.ReactNode, value: string) => find(tree, node => node.props['aria-label'] === '查找标签')
  .props.onChange({ target: { value } });

it('keeps the compact picker to one counted entry with categories and removable selections inside', () => {
  const onChange = vi.fn();
  let props: TagFilterProps = { compact: true, facets: [{ tag: 'AI', count: 2 }], selectedTags: [],
    untagged: false, untaggedCount: 1, total: 3, onChange };
  const clickAll = (tree: React.ReactNode) => find(tree, byText('全部标签')).props.onClick({ currentTarget: probe.node });
  let tree = render(() => TagFilter(props));
  expect(nodes(tree).filter(node => node.type === 'button')).toHaveLength(1);
  expect(nodes(tree).some(node => node.props.className === 'lb-tag-topic')).toBe(false);
  clickAll(tree); tree = render(() => TagFilter(props));
  find(tree, node => node.props['aria-label'] === 'AI与模型，1 个标签，1 个可选').props.onClick();
  tree = render(() => TagFilter(props));
  expect(onChange).not.toHaveBeenCalled();
  find(tree, node => node.type === 'button' && node.props.title === 'AI').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith(['AI'], false);
  props = { ...props, selectedTags: ['AI'] }; tree = render(() => TagFilter(props));
  const popover = find(tree, node => node.props.role === 'dialog');
  expect(nodes(popover).some(node => node.props['aria-label'] === '移除标签：AI')).toBe(true);
  clickAll(tree); tree = render(() => TagFilter(props));
  expect(nodes(tree).filter(node => node.type === 'button')).toHaveLength(1);
  expect(find(tree, byText('全部标签')).props['aria-label']).toBe('全部标签，已选 1 个');
  expect(find(tree, node => node.props.className === 'lb-tag-selection-count').props.children).toBe(1);
  clickAll(tree); tree = render(() => TagFilter({ ...props, facets: [] }));
  find(tree, node => node.props['aria-label'] === '移除标签：AI').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith([], false);
  probe.node.focus.mockClear(); props = { ...props, selectedTags: [] }; tree = render(() => TagFilter(props));
  expect(probe.node.focus).toHaveBeenCalled();
  expect(find(tree, byText('全部标签')).props['aria-label']).toBe('全部标签');
  find(tree, node => node.props['aria-label'] === '无标签资料，1 篇').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith([], true);
  props = { ...props, untagged: true }; tree = render(() => TagFilter(props));
  expect(find(tree, byText('全部标签')).props['aria-label']).toBe('全部标签，已筛选无标签资料');
  find(tree, byText('清除筛选')).props.onClick();
  expect(onChange).toHaveBeenLastCalledWith([], false);
  probe.domEvents.get('keydown')!({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  tree = render(() => TagFilter(props));
  expect(nodes(tree).some(node => node.props.role === 'dialog')).toBe(false);
});

it('opens a category overview without mounting every tag or applying a document filter', () => {
  const onChange = vi.fn();
  const props: TagFilterProps = { facets: [{ tag: 'AI', count: 90 }, { tag: 'Agents', count: 70 },
    { tag: 'TypeScript', count: 30 }, { tag: '阅读', count: 0 }],
    selectedTags: [], untagged: false, untaggedCount: 3, total: 100, onChange };
  let tree = render(() => TagFilter(props));
  expect(namedTagOptions(tree)).toHaveLength(0);
  clickBrowseAll(tree); tree = render(() => TagFilter(props));
  expect(namedTagOptions(tree)).toHaveLength(0);
  expect(find(tree, node => node.props['aria-label'] === '阅读学习，1 个标签，0 个可选').props.disabled).toBe(true);
  find(tree, node => node.props['aria-label'] === 'AI与模型，2 个标签，2 个可选').props.onClick();
  tree = render(() => TagFilter(props));
  expect(onChange).not.toHaveBeenCalled();
  expect(find(tree, byText('浏览全部标签')).props['aria-expanded']).toBe(true);
  expect(namedTagOptions(tree).map(node => node.props.title)).toEqual(['AI', 'Agents']);
  find(tree, node => node.props['aria-label'] === '返回标签分类').props.onClick();
  tree = render(() => TagFilter(props));
  expect(namedTagOptions(tree)).toHaveLength(0);
  expect(onChange).not.toHaveBeenCalled();
});

it('searches across categories, keeps exact AND selections in place, and returns to the original category', () => {
  const onChange = vi.fn();
  let props: TagFilterProps = { facets: [{ tag: 'AI', count: 5 }, { tag: 'Agents', count: 2 },
    { tag: 'TypeScript', count: 2 }, { tag: 'Unavailable', count: 0 }],
    selectedTags: ['AI'], untagged: false, untaggedCount: 3, total: 5, onChange };
  let tree = render(() => TagFilter(props));
  clickTopic(tree, 'AI与模型'); tree = render(() => TagFilter(props));
  expect(onChange).not.toHaveBeenCalled();
  find(tree, node => node.type === 'button' && node.props.title === 'Agents').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith(['AI', 'Agents'], false);
  props = { ...props, selectedTags: ['AI', 'Agents'] }; tree = render(() => TagFilter(props));
  expect(namedTagOptions(tree).map(node => node.props.title)).toEqual(['AI', 'Agents']);
  searchTags(tree, 'typescript'); tree = render(() => TagFilter(props));
  const typescript = find(tree, node => node.type === 'button' && node.props.title === 'TypeScript');
  expect(nodes(typescript).some(node => node.type === 'small' && node.props.children === '开发与工程')).toBe(true);
  typescript.props.onClick();
  expect(onChange).toHaveBeenLastCalledWith(['AI', 'Agents', 'TypeScript'], false);
  searchTags(tree, 'unavailable'); tree = render(() => TagFilter(props));
  expect(find(tree, node => node.type === 'button' && node.props.title === 'Unavailable').props.disabled).toBe(true);
  searchTags(tree, ''); tree = render(() => TagFilter(props));
  expect(namedTagOptions(tree).map(node => node.props.title)).toEqual(['AI', 'Agents']);
  find(tree, node => node.props['aria-label'] === '移除标签：AI').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith(['Agents'], false);
});

it('offers exclusive untagged selection and Escape only closes the picker and restores opener focus', () => {
  const onChange = vi.fn();
  const props: TagFilterProps = { facets: [{ tag: 'AI', count: 5 }],
    selectedTags: ['AI'], untagged: false, untaggedCount: 3, total: 5, onChange };
  let tree = render(() => TagFilter(props));
  clickBrowseAll(tree); tree = render(() => TagFilter(props));
  find(tree, node => node.props['aria-label'] === '无标签资料，3 篇').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith([], true);
  const event = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() };
  probe.node.focus.mockClear(); probe.domEvents.get('keydown')!(event);
  expect(event.preventDefault).toHaveBeenCalled(); expect(event.stopPropagation).toHaveBeenCalled();
  expect(probe.node.focus).toHaveBeenCalled();
  tree = render(() => TagFilter({ ...props, selectedTags: [], untagged: true }));
  expect(nodes(tree).some(node => node.props.role === 'dialog')).toBe(false);
  clickTopic(tree, 'AI与模型'); tree = render(() => TagFilter({ ...props, selectedTags: [], untagged: true }));
  find(tree, node => node.type === 'button' && node.props.title === 'AI').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith(['AI'], false);
});

it('restores the actual topic opener on Escape and closes without stealing focus on an outside click', () => {
  const props: TagFilterProps = { facets: [{ tag: 'AI', count: 1 }], selectedTags: [],
    untagged: false, untaggedCount: 0, total: 1, onChange: vi.fn() };
  const opener = { isConnected: true, focus: vi.fn(), getBoundingClientRect: probe.node.getBoundingClientRect };
  let tree = render(() => TagFilter(props));
  find(tree, node => node.props['aria-label'] === '浏览AI与模型标签').props.onClick({ currentTarget: opener });
  tree = render(() => TagFilter(props));
  find(tree, node => node.props['aria-label'] === '返回标签分类').props.onClick();
  tree = render(() => TagFilter(props));
  expect(find(tree, node => node.props['aria-label'] === '浏览AI与模型标签').props['aria-expanded']).toBe(true);
  expect(find(tree, byText('浏览全部标签')).props['aria-expanded']).toBe(false);
  probe.domEvents.get('keydown')!({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  expect(opener.focus).toHaveBeenCalledTimes(1);
  tree = render(() => TagFilter(props));
  clickBrowseAll(tree); tree = render(() => TagFilter(props));
  probe.node.focus.mockClear();
  const contains = vi.spyOn(probe.node, 'contains').mockReturnValue(false);
  probe.domEvents.get('pointerdown')!({ target: {} });
  tree = render(() => TagFilter(props));
  expect(nodes(tree).some(node => node.props.role === 'dialog')).toBe(false);
  expect(probe.node.focus).not.toHaveBeenCalled();
  contains.mockRestore();
});

it('keeps selected zero-count tags available and preserves clearing when the facets disappear', () => {
  const onChange = vi.fn();
  const props: TagFilterProps = { facets: [{ tag: 'AI', count: 0 }], selectedTags: ['AI'],
    untagged: false, untaggedCount: 0, total: 0, onChange };
  let tree = render(() => TagFilter(props));
  clickTopic(tree, 'AI与模型'); tree = render(() => TagFilter(props));
  const selectedOption = find(tree, node => node.type === 'button' && node.props.title === 'AI' && node.props['aria-pressed']);
  expect(selectedOption.props.disabled).toBe(false);
  tree = render(() => TagFilter({ ...props, facets: [] }));
  find(tree, node => node.props['aria-label'] === '移除标签：AI').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith([], false);
  expect(nodes(tree).some(node => node.props.role === 'dialog')).toBe(true);
});

it('keeps removal reachable at the selection limit and restores focus after the final chip disappears', () => {
  const onChange = vi.fn();
  const props: TagFilterProps = { facets: [{ tag: 'Additional', count: 3 }], selectedTags: Array.from({ length: 50 }, (_, i) => `Tag ${i}`),
    untagged: false, untaggedCount: 1, total: 5, onChange };
  let tree = render(() => TagFilter(props));
  clickTopic(tree, '其他标签'); tree = render(() => TagFilter(props));
  expect(find(tree, node => node.type === 'button' && node.props.title === 'Additional').props.disabled).toBe(true);
  const remove = find(tree, node => node.props['aria-label'] === '移除标签：Tag 0');
  expect(remove.props.disabled).toBe(false);
  find(tree, byText('清除筛选')).props.onClick();
  expect(onChange).toHaveBeenLastCalledWith([], false);
  tree = render(() => TagFilter({ ...props, selectedTags: [] }));
  expect(probe.node.focus).toHaveBeenCalled();
  expect(nodes(tree).some(node => node.props['aria-label'] === '移除标签：Tag 0')).toBe(false);
});

it('bounds each category to 40 initial tags while keeping 1005 long-tail tags reachable', () => {
  const onChange = vi.fn();
  const props: TagFilterProps = { facets: Array.from({ length: 1005 }, (_, i) => ({ tag: `Topic ${i}`, count: 1 })),
    selectedTags: [], untagged: false, untaggedCount: 0, total: 1005, onChange };
  let tree = render(() => TagFilter(props));
  clickBrowseAll(tree); tree = render(() => TagFilter(props));
  expect(namedTagOptions(tree)).toHaveLength(0);
  find(tree, node => node.props['aria-label'] === '其他标签，1005 个标签，1005 个可选').props.onClick();
  tree = render(() => TagFilter(props));
  expect(namedTagOptions(tree)).toHaveLength(40);
  find(tree, byText('加载更多标签')).props.onClick(); tree = render(() => TagFilter(props));
  expect(namedTagOptions(tree)).toHaveLength(80);
  searchTags(tree, 'Topic 1004'); tree = render(() => TagFilter(props));
  find(tree, node => node.type === 'button' && node.props.title === 'Topic 1004').props.onClick();
  expect(onChange).toHaveBeenLastCalledWith(['Topic 1004'], false);
});
