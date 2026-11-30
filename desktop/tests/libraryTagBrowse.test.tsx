import type { ReactElement, ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { EntrySummary } from '../src/shared/protocol';

type HookCell = { value?: unknown; dependencies?: readonly unknown[]; cleanup?: () => void };
type ComponentProbe = { cells: HookCell[]; cursor: number; effects: Array<() => void>; dirty: boolean };
const probe = vi.hoisted(() => ({
  active: null as ComponentProbe | null,
  state: {} as Record<string, any>,
  list: { scrollTop: 0, clientHeight: 440, focus: vi.fn(), querySelector: vi.fn() },
  rowFocus: vi.fn(),
}));

// Exercise the actual component's handlers and effects without a browser or a
// second implementation of paging/filtering. Child widgets expose their props.
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  const cell = () => {
    const component = probe.active!;
    const index = component.cursor++;
    return { component, index, previous: component.cells[index] };
  };
  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) => Boolean(a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index])));
  const useState = (initial: unknown) => {
    const { component, index, previous } = cell();
    const state = previous ?? (component.cells[index] = { value: typeof initial === 'function' ? initial() : initial });
    return [state.value, (update: unknown) => {
      const next = typeof update === 'function' ? update(state.value) : update;
      if (!Object.is(next, state.value)) { state.value = next; component.dirty = true; }
    }];
  };
  const useRef = (value: unknown) => {
    const { component, index, previous } = cell();
    return (previous ?? (component.cells[index] = { value: { current: value } })).value;
  };
  const useMemo = (factory: () => unknown, dependencies?: readonly unknown[]) => {
    const { component, index, previous } = cell();
    if (previous && sameDeps(previous.dependencies, dependencies)) return previous.value;
    const value = factory(); component.cells[index] = { value, dependencies }; return value;
  };
  const useLayoutEffect = (effect: () => void | (() => void), dependencies?: readonly unknown[]) => {
    const { component, index, previous } = cell();
    if (previous && sameDeps(previous.dependencies, dependencies)) return;
    const state = component.cells[index] = { dependencies, cleanup: previous?.cleanup };
    component.effects.push(() => { state.cleanup?.(); state.cleanup = effect() || undefined; });
  };
  const hooks = { useState, useRef, useMemo, useLayoutEffect, useEffect: useLayoutEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});
vi.mock('../src/renderer/src/store', () => ({ useStore: (select: (state: Record<string, any>) => unknown) => select(probe.state) }));
vi.mock('../src/renderer/src/bridge', () => ({ bridge: { request: vi.fn() } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../src/renderer/src/i18n', () => ({ default: { t: (key: string) => key } }));

import { MiddleColumn } from '../src/renderer/src/views/MiddleColumn';
import { ListPagination } from '../src/renderer/src/components/ListPagination';
import { TagFilter } from '../src/renderer/src/components/TagFilter';

type Element = ReactElement<Record<string, any>>;
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
const rows = (tree: ReactNode) => elements(tree).filter(element => element.type === 'button' && /\blb-item\b/.test(element.props.className ?? ''));
const title = (row: Element) => elements(row).find(element => element.type === 'strong')?.props.children;
const component = (): ComponentProbe => ({ cells: [], cursor: 0, effects: [], dirty: false });
function render(instance: ComponentProbe, invoke: () => ReactNode): ReactNode {
  let tree: ReactNode;
  for (let pass = 0; pass < 20; pass++) {
    instance.cursor = 0; instance.dirty = false; probe.active = instance;
    tree = invoke();
    probe.active = null;
    const list = elements(tree).find(element => element.props['aria-label'] === '当前文件夹内容');
    if (list) {
      (list as unknown as { ref: { current: unknown } }).ref.current = probe.list;
      probe.list.querySelector.mockImplementation(() => rows(tree).length ? { focus: probe.rowFocus } : null);
    }
    instance.effects.splice(0).forEach(effect => effect());
    if (!instance.dirty) return tree;
  }
  throw new Error('Component did not settle after its effects');
}
function mount() {
  const parent = component();
  let child = component(), key: string | null = null;
  return {
    update() {
      const entryColumn = render(parent, () => MiddleColumn()) as Element;
      if (key !== entryColumn.key) { child.cells.forEach(cell => cell.cleanup?.()); child = component(); key = entryColumn.key; }
      return render(child, () => (entryColumn.type as (props: Record<string, unknown>) => ReactNode)(entryColumn.props));
    },
  };
}
const document = (id: string, tags: string[], subpath = ''): EntrySummary => ({
  id, title: id, tags, collection: 'work', subpath, wikiPath: `work/${subpath ? `${subpath}/` : ''}${id}.md`,
  summary: '', sourceType: 'inline', updated: '',
});
const widget = (tree: ReactNode, type: unknown) => elements(tree).find(element => element.type === type)!;

beforeEach(() => {
  probe.list.scrollTop = 0; probe.rowFocus.mockClear(); probe.list.focus.mockClear();
  probe.state = { nav: 'library', collection: 'work', collections: [{ id: 'work', output: false }],
    entries: [], libraryPath: [], libraryBrowseRevision: 0, entry: null, libraryLoading: false, libraryError: null,
    openEntry: vi.fn().mockResolvedValue(true), refreshEntries: vi.fn(),
    enterFolder: (segment: string) => { probe.state.libraryPath = [...probe.state.libraryPath, segment]; },
    goToPath: (depth: number) => { probe.state.libraryPath = probe.state.libraryPath.slice(0, depth); },
  };
});

it('filters a folder subtree, keeps the chosen result page while reading, and restores the original page and scroll after clearing', () => {
  const nested = document('Nested match', ['topic'], 'Child/Deeper');
  probe.state.entries = [nested, ...Array.from({ length: 120 }, (_, index) => document(`Note ${index}`, ['topic']))];
  const view = mount();
  let tree = view.update();
  widget(tree, ListPagination).props.onChange(1);
  tree = view.update();
  const originalTitles = rows(tree).map(title);
  expect(originalTitles).toHaveLength(50);
  expect(originalTitles[0]).toBe('Note 49');
  probe.list.scrollTop = 176;

  widget(tree, TagFilter).props.onChange(['topic'], false);
  tree = view.update();
  expect(widget(tree, ListPagination).props.page).toBe(0);
  expect(rows(tree).some(row => /lb-folder/.test(row.props.className))).toBe(false);
  const nestedRow = rows(tree).find(row => title(row) === 'Nested match')!;
  expect(elements(nestedRow).find(element => element.type === 'small')?.props.children).toBe('Child / Deeper');
  nestedRow.props.onClick();
  expect(probe.state.openEntry).toHaveBeenLastCalledWith(nested.id, 'work', nested.wikiPath, undefined, undefined, undefined, { preserveBrowsePath: true });

  widget(tree, ListPagination).props.onChange(1);
  tree = view.update();
  probe.list.scrollTop = 124;
  const filteredTitles = rows(tree).map(title);
  rows(tree)[4].props.onClick();
  probe.state.entry = probe.state.entries.find((entry: EntrySummary) => entry.title === filteredTitles[4]);
  tree = view.update();
  expect(widget(tree, ListPagination).props.page).toBe(1);
  expect(widget(tree, TagFilter).props.selectedTags).toEqual(['topic']);
  expect(rows(tree).map(title)).toEqual(filteredTitles);
  expect(probe.list.scrollTop).toBe(124);

  widget(tree, TagFilter).props.onChange([], false);
  tree = view.update();
  expect(widget(tree, ListPagination).props.page).toBe(1);
  expect(rows(tree).map(title)).toEqual(originalTitles);
  expect(probe.list.scrollTop).toBe(176);
});

it('carries directory-navigation focus across a remounted folder and clears the old tag selection', () => {
  probe.state.entries = [document('Nested', ['topic'], 'Child'), document('Direct', ['topic'])];
  const view = mount();
  let tree = view.update();
  const folder = rows(tree).find(row => title(row) === 'Child')!;
  probe.rowFocus.mockClear();
  folder.props.onClick();
  tree = view.update();
  expect(rows(tree).map(title)).toEqual(['Nested']);
  expect(probe.rowFocus).toHaveBeenCalledOnce();
  widget(tree, TagFilter).props.onChange(['topic'], false);
  tree = view.update();
  const breadcrumb = elements(tree).find(element => element.type === 'nav' && element.props['aria-label'] === '文件夹路径')!;
  elements(breadcrumb).find(element => element.type === 'button')!.props.onClick();
  probe.rowFocus.mockClear();
  tree = view.update();
  expect(widget(tree, TagFilter).props.selectedTags).toEqual([]);
  expect(rows(tree).map(title)).toEqual(['Child', 'Direct']);
  expect(probe.rowFocus).toHaveBeenCalledOnce();
});
