import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { groupTranscript, toolFailureHintKey, toolLabelKey, type ToolItem } from '../src/renderer/src/chatProcess';
import type { ChatItem } from '../src/renderer/src/store';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { count: number }) => `${key}${options ? `:${options.count}` : ''}` }) }));
import { ChatProcess } from '../src/renderer/src/components/ChatProcess';

function tool(id: string, name = 'read_file', argsPreview = '{"path":"/private/notes.md"}', ok: boolean | null = true): ToolItem {
  return { id, kind: 'tool', name, argsPreview, ok, preview: 'raw result contents' };
}

it('groups consecutive calls without hiding approvals, answers or errors, and leaves history intact', () => {
  const items: ChatItem[] = [tool('a'), tool('b'),
    { id: 'approval', kind: 'approval', approvalId: 'permission', approvalKind: 'mcp', path: 'service', preview: 'Confirm action', decided: null },
    tool('c'), { id: 'answer', kind: 'assistant', text: 'Answer' },
    tool('d'), { id: 'error', kind: 'error', text: 'Error' }];
  const before = JSON.stringify(items);
  const blocks = groupTranscript(items);
  expect(blocks.map(block => block.id)).toEqual(['a', 'approval', 'c', 'answer', 'd', 'error']);
  expect(blocks[0]).toMatchObject({ kind: 'process', items: [items[0], items[1]] });
  expect(JSON.stringify(items)).toBe(before);
});

it('labels known services even with truncated previews and avoids guessing from deceptive hosts', () => {
  expect(toolLabelKey(tool('a', 'skill', '{"name":"weread"}'))).toBe('wereadSetup');
  expect(toolLabelKey(tool('a', 'wiki_grep'))).toBe('search');
  expect(toolLabelKey(tool('a', 'http_request', '{"url":"https://i.weread.qq.com/api/agent/gateway","body":...'))).toBe('weread');
  expect(toolLabelKey(tool('a', 'http_request', '{"url":"https://weread.qq.com.example.org"}'))).toBe('http');
  expect(toolLabelKey(tool('a', 'unknown', 'not JSON'))).toBe('external');
});

it('collapses technical payloads by default while surfacing explicit failures', () => {
  const html = renderToStaticMarkup(<ChatProcess items={[tool('a'), tool('b', 'http_request', '{}', false)]}/>);
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('chat.processSummary:2');
  expect(html).toContain('chat.processFailures:1');
  for (const hidden of ['read_file', 'http_request', '/private', 'raw result contents']) expect(html).not.toContain(hidden);
  const history = renderToStaticMarkup(<ChatProcess items={[tool('a', 'read_file', '{}', null)]}/>);
  expect(history).not.toContain('chat.processFailures');
  expect(history).not.toContain('chat.processDone');
});

it('explains known failed service calls without guessing from arbitrary or successful output', () => {
  const failure = (name: string, error: string) => ({ ...tool('failed', name, '{}', false), preview: JSON.stringify({ ok: false, error }) });
  expect(toolFailureHintKey(failure('lark_read', 'Lark user_required'))).toBe('larkUserRequired');
  expect(toolFailureHintKey(failure('weread_gateway', 'WeRead upgrade_required'))).toBe('wereadUpgradeRequired');
  expect(toolFailureHintKey(failure('run_command', 'Lark managed_connection: use lark_read or configure the connection in Skills & Integrations.'))).toBe('larkManagedConnection');
  expect(toolFailureHintKey({ ...failure('lark_read', 'Lark user_required'), ok: true })).toBeUndefined();
  expect(toolFailureHintKey(failure('read_file', 'Lark user_required'))).toBeUndefined();
  expect(toolFailureHintKey(failure('weread_gateway', 'Something mentioned WeRead upgrade_required'))).toBeUndefined();
  expect(toolFailureHintKey({ ...tool('x', 'weread_gateway', '{}', false), preview: '{"error":"WeRead upgrade_req…' })).toBeUndefined();
});
