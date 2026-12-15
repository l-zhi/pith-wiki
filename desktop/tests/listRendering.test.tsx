import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import pithIcon from '../src/renderer/icon.svg?url';
const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../src/renderer/src/store', () => ({ useStore: (selector: (state: Record<string, unknown>) => unknown) => selector(fixture.state) }));
vi.mock('../src/renderer/src/bridge', () => ({ bridge: { request: vi.fn() } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../src/renderer/src/i18n', () => ({ default: { t: (key: string) => key } }));
import { Dashboard } from '../src/renderer/src/views/Dashboard';
import { LocalProfileSettings } from '../src/renderer/src/views/LocalProfileSettings';
import { MiddleColumn } from '../src/renderer/src/views/MiddleColumn';
import { Sidebar } from '../src/renderer/src/views/Sidebar';

it.each([null, { email: '9tester@example.test', expiresAt: Number.MAX_SAFE_INTEGER }])(
  'shares the app icon across the sidebar brand and both profile surfaces with account state %j',
  emailAccount => {
    fixture.state = { nav: 'settings', collections: [], emailAccount, localProfile: { name: 'Local nickname' } };
    const html = renderToStaticMarkup(<><Sidebar /><LocalProfileSettings /></>);
    const icons = html.match(/<img [^>]*>/g) ?? [];
    expect(icons).toHaveLength(3);
    icons.forEach(icon => {
      expect(icon).toContain(`src="${pithIcon}"`);
      expect(icon).toContain('alt=""');
    });
    const name = emailAccount?.email ?? 'Local nickname';
    expect(html.split(`>${name}<`)).toHaveLength(3);
    expect(html).not.toContain('localPreferences.changeAvatar');
  },
);

it('bounds the actual dashboard DOM while retaining the complete task count and page access', () => {
  fixture.state = { queue: { canControl: true, workerMode: 'self', jobs: Array.from({ length: 2775 }, (_, i) =>
    ({ id: `task-${i}`, title: `Task ${i}`, collection: 'work', status: 'completed' })) } };
  const html = renderToStaticMarkup(<Dashboard/>);
  expect(html.match(/class="td-task"/g)).toHaveLength(50);
  expect(html).toContain('2775');
  expect(html).toContain('>56</button>');
  expect(html).toContain('class="pagination-jump"');
  expect(html).toContain('Task 49'); expect(html).not.toContain('Task 50');
  expect(html).toContain('加入时间');
  expect(html).toContain('任务关键词');
  expect(html).toContain('按任务状态筛选');
  expect(html).toContain('aria-controls="task-filter-fields"');
  expect(html).not.toContain('class="td-filter-fields"');
  expect(html.indexOf('class="td-list-footer"')).toBeGreaterThan(html.indexOf('Task 49'));
  expect(html).not.toContain('class="td-scroll"');
});

it('bounds the real conversation list and opens the page containing the active session', () => {
  fixture.state = { nav: 'chat', activeSession: 'session-1049', chat: {},
    sessions: Array.from({ length: 1150 }, (_, i) => ({ id: `session-${i}`, title: `Session ${i}`, msgCount: 3, model: 'fixture', updatedAt: new Date().toISOString() })) };
  const html = renderToStaticMarkup(<MiddleColumn/>);
  expect(html.match(/data-session-id=/g)!.length).toBeLessThan(30);
  expect(html).toContain('data-session-id="session-1049"');
  expect(html).not.toContain('data-session-id="session-0"');
  expect(html).not.toContain('class="list-pagination"');
});

it('does not add pagination to short lists', () => {
  fixture.state = { nav: 'chat', sessions: [], chat: {} };
  expect(renderToStaticMarkup(<MiddleColumn/>)).not.toContain('class="list-pagination"');
});

it('bounds mixed folder/file rows without flattening the collection hierarchy or changing totals', () => {
  fixture.state = { nav: 'library', collection: 'work', collections: [{ id: 'work' }], libraryPath: [], entry: null,
    entries: [...Array.from({ length: 12 }, (_, i) => ({ id: `child-${i}`, title: `Child ${i}`, collection: 'work', subpath: `Folder ${i}`, tags: [] })),
      ...Array.from({ length: 1528 }, (_, i) => ({ id: `doc-${i}`, title: `Document ${i}`, collection: 'work', wikiPath: `work/${i}.md`, tags: [] }))] };
  const html = renderToStaticMarkup(<MiddleColumn/>);
  expect(html.match(/class="lb-item(?: lb-folder)?"/g)).toHaveLength(50);
  expect(html.match(/class="lb-item lb-folder"/g)).toHaveLength(12);
  expect(html).toContain('Document 37'); expect(html).not.toContain('Document 38');
  expect(html).toContain('1528'); expect(html).toContain('31 / 31');
  expect(html).not.toContain('Child 0');
});

it('opens the correct file page for a selected physical path despite duplicate IDs', () => {
  fixture.state = { nav: 'library', collection: 'work', collections: [{ id: 'work' }], libraryPath: ['Folder'],
    entry: { id: 'same-id', collection: 'work', wikiPath: 'work/Folder/89.md' },
    entries: Array.from({ length: 100 }, (_, i) => ({ id: 'same-id', title: `Document ${i}`, collection: 'work', subpath: 'Folder', wikiPath: `work/Folder/${i}.md`, tags: [] })) };
  const html = renderToStaticMarkup(<MiddleColumn/>);
  expect(html.match(/class="lb-item(?: selected)?"/g)).toHaveLength(50);
  expect(html).toContain('Document 89'); expect(html).not.toContain('Document 0');
  expect(html.match(/class="lb-item selected"/g)).toHaveLength(1);
});

it('places the newest reports first within an output folder, while leaving ordinary collections unchanged', () => {
  fixture.state = { nav: 'library', collection: 'output', collections: [{ id: 'output', output: true }], libraryPath: ['日报'], entry: null,
    entries: [
      { id: 'old', title: '2026-08-17 日报', collection: 'output', subpath: '日报', tags: [] },
      { id: 'new', title: '2026-11-26 日报', collection: 'output', subpath: '日报', tags: [] },
      { id: 'nested', title: 'Nested report', collection: 'output', subpath: '日报/归档', tags: [] },
    ] };
  const html = renderToStaticMarkup(<MiddleColumn/>);
  expect(html.indexOf('2026-11-26 日报')).toBeLessThan(html.indexOf('2026-08-17 日报'));
  expect(html.indexOf('lb-folder')).toBeLessThan(html.indexOf('2026-11-26 日报'));
  expect(html).not.toContain('Nested report');
  fixture.state.collections = [{ id: 'output', output: false }];
  const ordinary = renderToStaticMarkup(<MiddleColumn/>);
  expect(ordinary.indexOf('2026-08-17 日报')).toBeLessThan(ordinary.indexOf('2026-11-26 日报'));
});

it('shows outputs as a bounded continuous list with folder hierarchy and no pagination', () => {
  fixture.state = { nav: 'library', collection: 'output', collections: [{ id: 'output', output: true }], libraryPath: [], entry: null,
    entries: [{ id: 'nested', title: 'Nested report', collection: 'output', subpath: '日报', tags: [] },
      ...Array.from({ length: 129 }, (_, i) => ({ id: `report-${i}`, title: `Report ${i}`, collection: 'output', wikiPath: `output/${i}.md`, tags: [] }))] };
  const html = renderToStaticMarkup(<MiddleColumn/>);
  expect(html).toContain('lb-continuous');
  expect(html).not.toContain('class="list-pagination"');
  expect(html.match(/class="lb-item(?: lb-folder)?"/g)!.length).toBeLessThan(30);
  expect(html).toContain('日报');
  expect(html).not.toContain('Nested report');
  expect(html).toContain('129 份资料');
  expect(html).toContain('Report 0');
  expect(html).not.toContain('Report 128');
});

it('offers a single import action for a collection or a first import, excluding output', () => {
  const collection = { id: 'work', count: 2 };
  const output = { id: 'reports', count: 0, output: true };
  fixture.state = { nav: 'library', collection: 'work', collections: [collection, output], libraryPath: [],
    entries: [], localProfile: { name: 'Local' } };
  const render = () => renderToStaticMarkup(<><Sidebar/><MiddleColumn/></>);
  expect(render().match(/class="fi-trigger"/g)).toHaveLength(1);
  expect(render()).toContain('data-import-collection="work"');
  expect(render()).not.toContain('data-import-collection="reports"');
  fixture.state.collection = 'reports';
  expect(render()).not.toContain('class="fi-trigger"');
  fixture.state.collections = [output];
  expect(render().match(/class="fi-trigger"/g)).toHaveLength(1);
});
