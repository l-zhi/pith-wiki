import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
const probe = vi.hoisted(() => ({ state: {} as Record<string, unknown>, setters: [] as ReturnType<typeof vi.fn>[] }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, default: { ...actual,
    useRef: () => ({ current: null }), useEffect: () => {},
    useState: (value: unknown) => { const set = vi.fn(); probe.setters.push(set); return [value, set]; },
  } };
});
vi.mock('../src/renderer/src/store', () => ({ useStore: (select: (state: any) => unknown) => select(probe.state) }));
vi.mock('../src/renderer/src/bridge', () => ({ bridge: { request: vi.fn() } }));
import { EntryReader } from '../src/renderer/src/views/EntryReader';
function buttons(node: React.ReactNode): React.ReactElement<any>[] {
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  return [...(node.type === 'button' ? [node] : []), ...React.Children.toArray(node.props.children).flatMap(buttons)];
}
function mount(sourceValue?: string, output = false, sourceOpenPath?: string) {
  const openSource = vi.fn().mockResolvedValue({ ok: true });
  const openSourceWith = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('window', { pith: { openSource, openSourceWith, canChooseSourceApp: true } });
  probe.state = { entry: { id: 'a', wikiPath: 'work/a.md', collection: 'work', title: 'Article', tags: [], content: '', sourceValue, sourceOpenPath },
    collections: [{ id: 'work', output }] };
  const reader = EntryReader();
  const tree = (reader.type as Function)(reader.props);
  return { buttons: buttons(tree), openSource, openSourceWith };
}
const find = (items: React.ReactElement<any>[], label: string) => items.find(item => React.Children.toArray(item.props.children).includes(label));
afterEach(() => { probe.setters = []; vi.unstubAllGlobals(); });
it('opens the local original directly from the toolbar without showing the preview dialog', async () => {
  const view = mount('/documents/original.md');
  find(view.buttons, '查看原文')!.props.onClick();
  await Promise.resolve();
  expect(view.openSource).toHaveBeenCalledWith('/documents/original.md');
  expect(probe.setters[0]).not.toHaveBeenCalled(); // preview remains closed
  expect(view.openSourceWith).not.toHaveBeenCalled();
});
it('keeps explicit app selection and preview as separate menu actions', () => {
  const view = mount('/documents/original.md');
  find(view.buttons, '选择应用打开原文…')!.props.onClick();
  expect(view.openSourceWith).toHaveBeenCalledWith('/documents/original.md');
  expect(view.openSource).not.toHaveBeenCalled();
  find(view.buttons, '预览原文')!.props.onClick();
  expect(probe.setters[0]).toHaveBeenCalledWith(true);
});
it('opens web originals through the system browser and retained images through their real path', () => {
  const web = mount('https://example.test/article');
  find(web.buttons, '查看原文')!.props.onClick();
  expect(web.openSource).toHaveBeenCalledWith('https://example.test/article');
  expect(find(web.buttons, '选择应用打开原文…')).toBeUndefined();
  const image = mount('image-id', false, '/library/original.png');
  find(image.buttons, '查看原文')!.props.onClick();
  expect(image.openSource).toHaveBeenCalledWith('/library/original.png');
});
it('disables missing originals and keeps output documents free of source actions', () => {
  const missing = mount();
  expect(find(missing.buttons, '查看原文')!.props.disabled).toBe(true);
  const output = mount('/report.md', true);
  for (const label of ['查看原文', '选择应用打开原文…', '预览原文']) expect(find(output.buttons, label)).toBeUndefined();
});
