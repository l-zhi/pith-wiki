import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OutputOriginsDTO } from '../src/shared/protocol';

// Exercise the reader's async projection and click handlers without opening a
// profile, rendering design prototypes, or launching a native application.
const probe = vi.hoisted(() => ({ hooks: [] as any[], cursor: 0, effects: [] as Array<() => void>,
  request: vi.fn(), openEntry: vi.fn(), selectSession: vi.fn(), openSource: vi.fn() }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, default: { ...actual,
    useState: (initial: unknown) => {
      const i = probe.cursor++;
      if (!(i in probe.hooks)) probe.hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [probe.hooks[i], (value: unknown) => { probe.hooks[i] = typeof value === 'function' ? value(probe.hooks[i]) : value; }];
    },
    useRef: (initial: unknown) => {
      const i = probe.cursor++;
      return probe.hooks[i] ?? (probe.hooks[i] = { current: initial });
    },
    useEffect: (run: () => void | (() => void), deps: unknown[]) => {
      const i = probe.cursor++, previous = probe.hooks[i];
      if (previous && deps.every((value, index) => Object.is(value, previous.deps[index]))) return;
      const item = { deps, cleanup: undefined as void | (() => void) }; probe.hooks[i] = item;
      probe.effects.push(() => { previous?.cleanup?.(); item.cleanup = run(); });
    },
  } };
});
vi.mock('../src/renderer/src/store', () => ({ useStore: (select: (state: any) => unknown) => select(probe) }));
vi.mock('../src/renderer/src/bridge', () => ({ bridge: { request: probe.request } }));
import { OutputOrigins } from '../src/renderer/src/views/EntryReader';

function render(wikiPath = 'output/日报/report.md') {
  probe.cursor = 0;
  const tree = OutputOrigins({ wikiPath });
  probe.effects.splice(0).forEach(effect => effect());
  return tree;
}
function nodes(node: React.ReactNode): React.ReactElement<any>[] {
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
}
function button(tree: React.ReactNode, label: string) {
  return nodes(tree).find(node => node.type === 'button' && React.Children.toArray(node.props.children).includes(label));
}
const text = (tree: React.ReactNode) => nodes(tree).flatMap(node => React.Children.toArray(node.props.children).filter(child => typeof child === 'string')).join(' ').replace(/\s+/g, ' ');
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const quote = { version: 1 as const, revision: 'a'.repeat(64), start: 0, end: 5, quote: 'quote', page: 2 };
const data = (): OutputOriginsDTO => ({ sessions: [{ id: 'session', title: '日报会话', relation: 'summary' }],
  references: [{ id: 'same', title: '同名资料', collection: 'work', wikiPath: 'work/exact.md', sourceAnchor: quote },
    { id: 'source-job', sourceJobId: 'source-job', title: '保留原文', collection: 'notes' }],
  externalReferences: [{ title: '飞书文档', provider: 'lark', url: 'https://example.feishu.cn/docx/document' },
    { title: '未记录链接的书籍', provider: 'weread' }], referencesScope: 'session', incomplete: false, unavailable: 0 });

beforeEach(() => {
  probe.request.mockReset(); probe.openEntry.mockReset().mockResolvedValue(true);
  probe.selectSession.mockReset().mockResolvedValue(undefined); probe.openSource.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('window', { pith: { openSource: probe.openSource } });
});
afterEach(() => {
  probe.hooks.forEach(item => item?.cleanup?.()); probe.hooks = []; probe.effects = []; vi.unstubAllGlobals();
});

it('restores local and external references, preserves anchors, and leaves missing original links non-clickable', async () => {
  probe.request.mockResolvedValue(data());
  expect(text(render())).toContain('正在查找原文引用'); await flush();
  const tree = render();
  expect(probe.request).toHaveBeenCalledWith({ kind: 'library.outputOrigins', wikiPath: 'output/日报/report.md' });
  expect(text(tree)).toContain('来自关联会话的阅读记录');
  expect(text(tree)).toContain('PDF 第 2 页');
  button(tree, '同名资料')!.props.onClick(); await flush();
  expect(probe.openEntry).toHaveBeenCalledWith('same', 'work', 'work/exact.md', undefined, quote, expect.any(AbortSignal));
  button(render(), '保留原文')!.props.onClick(); await flush();
  expect(probe.openEntry).toHaveBeenLastCalledWith('source-job', 'notes', undefined, 'source-job', undefined, expect.any(AbortSignal));
  button(render(), '飞书文档')!.props.onClick(); await flush();
  expect(probe.openSource).toHaveBeenCalledWith('https://example.feishu.cn/docx/document');
  expect(button(render(), '未记录链接的书籍')).toBeUndefined();
  expect(text(render())).toContain('微信读书 · 未记录原文链接');
  button(render(), '日报会话')!.props.onClick(); await flush();
  expect(probe.selectSession).toHaveBeenCalledWith('session');
});

it('offers retry without exposing raw errors and keeps failed reference opens retryable', async () => {
  probe.request.mockRejectedValueOnce(new Error('private details')).mockResolvedValueOnce(data());
  render(); await flush(); let tree = render();
  expect(text(tree)).toContain('原文引用暂时无法加载'); expect(text(tree)).not.toContain('private details');
  button(tree, '重试')!.props.onClick(); render(); await flush(); tree = render();
  probe.openEntry.mockResolvedValueOnce(false);
  button(tree, '同名资料')!.props.onClick(); await flush(); tree = render();
  expect(text(tree)).toContain('引用资料暂时无法打开，请重试。');
  expect(button(tree, '同名资料')!.props.disabled).toBe(false);
  button(tree, '同名资料')!.props.onClick(); await flush();
  expect(text(render())).not.toContain('引用资料暂时无法打开');
  probe.openSource.mockRejectedValueOnce(new Error('private native failure'));
  button(render(), '飞书文档')!.props.onClick(); await flush();
  expect(text(render())).toContain('原文链接暂时无法打开'); expect(text(render())).not.toContain('private native failure');
});

it('ignores stale loads and aborts pending navigation when the output changes', async () => {
  let resolveOld!: (value: OutputOriginsDTO) => void;
  probe.request.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; })).mockResolvedValue(data());
  render(); render('output/new.md'); await flush();
  resolveOld({ sessions: [], references: [], incomplete: false, unavailable: 0 }); await flush();
  let tree = render('output/new.md'); expect(button(tree, '同名资料')).toBeDefined();
  let resolveOpen!: (value: boolean) => void;
  probe.openEntry.mockImplementationOnce(() => new Promise(resolve => { resolveOpen = resolve; }));
  button(tree, '同名资料')!.props.onClick();
  const signal = probe.openEntry.mock.calls[0][5] as AbortSignal;
  render('output/another.md'); expect(signal.aborted).toBe(true);
  resolveOpen(false); await flush(); tree = render('output/another.md');
  expect(text(tree)).not.toContain('引用资料暂时无法打开');
});

it('shows an honest empty state when no verified references were preserved', async () => {
  probe.request.mockResolvedValue({ sessions: [], references: [], externalReferences: [], incomplete: true, unavailable: 1 });
  render(); await flush(); const tree = render();
  expect(text(tree)).toContain('未找到可核实的原文引用');
  expect(text(tree)).toContain('部分历史记录未能检查');
  expect(probe.openEntry).not.toHaveBeenCalled(); expect(probe.openSource).not.toHaveBeenCalled();
});
