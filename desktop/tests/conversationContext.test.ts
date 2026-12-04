import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall,
  type Context, type AssistantMessage } from '@earendil-works/pi-ai';
import { ConversationContext, contextSize } from '../src/engine/conversationContext.js';
import { PiCoreAgent } from '../src/engine/piCoreAgent.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import { SessionManager } from '../src/engine/sessionManager.js';
import type { EngineEvent } from '../src/shared/protocol.js';
import { toPiMessages } from '../../src/llm/piMessageMap.js';
import { compilePresets, Sanitizer } from '../../src/security/index.js';
import { createStreamRestorer } from '../../src/security/streamRestore.js';

const history = () => Array.from({ length: 10 }, (_, i) => [
  { role: 'user' as const, content: `消息 ${i}: 只读，不上传。${'背景资料。'.repeat(50)}` },
  { role: 'assistant' as const, content: `已读取 work/notes.md，尚未写入。${'历史分析。'.repeat(50)}` },
]).flat();
const context = (): Context => ({ systemPrompt: 'pith', tools: [], messages: [
  ...toPiMessages(history(), 'fake').messages, { role: 'user', timestamp: 0, content: '现在继续，保留约束' },
] });

it('bounds a derived context, keeps recent turns whole and reuses only the unchanged prefix summary', async () => {
  const input = context(), original = structuredClone(input);
  const budget = new ConversationContext(6000, 'fake');
  const summarize = vi.fn(async (_request: Context) => '用户要求只读，不上传。已读取 work/notes.md，未执行写入。');
  const result = await budget.prepare(input, input.messages.length - 1, summarize);
  expect(contextSize(result)).toBeLessThanOrEqual(6000);
  expect(input).toEqual(original);
  expect(result.messages.at(-1)).toEqual(input.messages.at(-1));
  expect(result.messages[0].content).toContain('消息 1–');
  expect(result.messages[0].content).toContain('修订');
  expect(result.messages[0].content).toContain('未执行写入');
  for (const call of summarize.mock.calls) expect(contextSize(call[0])).toBeLessThanOrEqual(6000);
  const calls = summarize.mock.calls.length;
  expect(calls).toBeGreaterThan(1);
  await budget.prepare(input, input.messages.length - 1, summarize);
  expect(summarize).toHaveBeenCalledTimes(calls);
  input.messages[0] = { role: 'user', timestamp: 0, content: 'Changed decision' };
  await budget.prepare(input, input.messages.length - 1, summarize);
  expect(summarize.mock.calls.length).toBeGreaterThan(calls);
});

it('never truncates the current scope, tool cycle or an oversized tool schema to fit', async () => {
  const input = context(); const original = structuredClone(input);
  const summarize = vi.fn(async () => 'short summary');
  input.messages.push(fauxAssistantMessage([fauxToolCall('read', {}, { id: 'call' })], { stopReason: 'toolUse' }),
    { role: 'toolResult', toolCallId: 'call', toolName: 'read', isError: false, timestamp: 0,
      content: [{ type: 'text', text: 'tool bytes'.repeat(1000) }] });
  await expect(new ConversationContext(6000, 'fake').prepare(input, original.messages.length - 1, summarize)).rejects.toThrow('本轮工具结果');
  expect(summarize).not.toHaveBeenCalled();
  expect(input.messages.at(-1)).toMatchObject({ toolCallId: 'call' });
  const tools = [{ name: 'huge', description: 'schema'.repeat(1500), parameters: { type: 'object' } as never }];
  await expect(new ConversationContext(6000, 'fake').prepare({ ...original, tools }, original.messages.length - 1, summarize)).rejects.toThrow('工具定义');
});

it.each(['empty', 'oversize', 'cancel'] as const)('does not cache a failed %s summary or mutate history', async failure => {
  const budget = new ConversationContext(6000, 'fake'), input = context(), before = structuredClone(input);
  const controller = new AbortController();
  await expect(budget.prepare(input, input.messages.length - 1, async () => {
    if (failure === 'cancel') controller.abort();
    return failure === 'oversize' ? '大'.repeat(1000) : '';
  }, controller.signal)).rejects.toThrow();
  expect(input).toEqual(before);
  const retry = vi.fn(async () => '重试成功，保留只读约束。');
  await budget.prepare(input, input.messages.length - 1, retry);
  expect(retry).toHaveBeenCalled();
});

it('handles cancellation while admitting a large legacy history before sending a summary', async () => {
  const input: Context = { systemPrompt: 'pith', tools: [], messages: [
    ...toPiMessages(Array.from({ length: 100 }, history).flat(), 'fake').messages,
    { role: 'user', timestamp: 0, content: '继续只读' },
  ] };
  const original = JSON.stringify(input), controller = new AbortController();
  const summarize = vi.fn(async () => '只读，不上传。');
  const cancellation = setImmediate(() => controller.abort());
  try {
    await expect(new ConversationContext(6000, 'fake').prepare(input, input.messages.length - 1,
      summarize, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(summarize).not.toHaveBeenCalled();
    expect(JSON.stringify(input)).toBe(original);
  } finally { clearImmediate(cancellation); }
});

it('handles a pending cancellation between historical summary chunks', async () => {
  const input = context(), original = structuredClone(input), controller = new AbortController();
  let cancellation: ReturnType<typeof setImmediate> | undefined;
  const summarize = vi.fn(async () => {
    cancellation = setImmediate(() => controller.abort());
    return '只读，不上传。';
  });
  try {
    await expect(new ConversationContext(6000, 'fake').prepare(input, input.messages.length - 1,
      summarize, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(summarize).toHaveBeenCalledOnce();
    expect(input).toEqual(original);
  } finally { clearImmediate(cancellation); }
});

it('accounts for escaped summaries and preserves every Unicode source character across chunks', async () => {
  const content = '中文😀，路径 C:\\work\\note，换行\n与引号 "ok"。'.repeat(500);
  const input: Context = { systemPrompt: 'pith', tools: [], messages: [
    { role: 'user', timestamp: 0, content },
    { role: 'user', timestamp: 0, content: '继续，只读' },
  ] };
  const parts: string[] = [];
  const result = await new ConversationContext(6000, 'fake').prepare(input, 1, async request => {
    expect(contextSize(request)).toBeLessThanOrEqual(6000);
    parts.push(String(request.messages[0].content).split(/片段 \d+：\n/)[1]);
    return '\u0000'.repeat(300) + '保留只读约束';
  });
  expect(parts.length).toBeGreaterThan(2);
  expect(JSON.parse(parts.join(''))).toEqual({ message: 1, role: 'user', content });
  expect(contextSize(result)).toBeLessThanOrEqual(6000);
  expect(result.messages.at(-1)).toEqual(input.messages.at(-1));
});

it('runs summary and answer through real pi, keeping exact JSONL history and masking summary inputs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-context-'));
  try {
    const store = new SessionStore(dir), old = history(); old[0].content += ' 联系方式 13800138000';
    store.create({ id: 'old', title: 'Old', createdAt: '2026', model: 'old-model' }); store.appendMessages('old', old);
    const file = path.join(dir, 'old.jsonl'), bytes = fs.readFileSync(file);
    const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
    const sanitizer = new Sanitizer(compilePresets({ phone: 'mask', idCard: 'off', bankCard: 'off', email: 'off', apiKey: 'off' }));
    const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', tools: [], maxContextTokens: 6000,
      security: { maskText: text => sanitizer.sanitize(text).text, restoreText: text => sanitizer.restore(text).text,
        createRestorer: () => createStreamRestorer(sanitizer) } });
    const requests: Context[] = [];
    const respond = async (request: Context): Promise<AssistantMessage> => {
      requests.push(structuredClone(request)); faux.appendResponses([respond]);
      return fauxAssistantMessage([fauxText(request.systemPrompt?.startsWith('整理这段')
        ? '消息 1 起：只读，不上传；已读取 work/notes.md，尚未写入。' : '继续只读处理。')]);
    };
    faux.setResponses([respond]);
    const manager = new SessionManager(store, () => ({ agent, model: 'fake' }), () => {});
    expect(await manager.send('old', '继续')).toEqual({ error: undefined });
    expect(fs.readFileSync(file).subarray(0, bytes.length)).toEqual(bytes);
    expect(store.load('old')?.messages.slice(0, old.length)).toEqual(old);
    expect(store.load('old')?.messages).toHaveLength(old.length + 2);
    expect(store.load('old')?.messages.at(-1)).toMatchObject({ content: '继续只读处理。' });
    expect(requests.some(request => request.systemPrompt?.startsWith('整理这段'))).toBe(true);
    for (const request of requests) {
      expect(contextSize(request)).toBeLessThanOrEqual(6000);
      expect(JSON.stringify(request)).not.toContain('13800138000');
    }
    const summaryCalls = requests.filter(request => request.systemPrompt?.startsWith('整理这段')).length;
    await manager.send('old', '继续下一条');
    expect(requests.filter(request => request.systemPrompt?.startsWith('整理这段'))).toHaveLength(summaryCalls);
    expect(fs.readFileSync(file).subarray(0, bytes.length)).toEqual(bytes);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it.each(['oversized', 'empty'] as const)('recovers a complete %s summary after two reads without replaying tools or replacing JSONL history', async failure => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-context-summary-repair-'));
  try {
    const old = Array.from({ length: 3 }, (_, i) => [
      { role: 'user' as const, content: `旧问题 ${i}: ${'x'.repeat(1700)}` },
      { role: 'assistant' as const, content: `旧答复 ${i}: ${'y'.repeat(1700)}` },
    ]).flat();
    const store = new SessionStore(dir);
    store.create({ id: 'old', title: 'Earlier reading', createdAt: '2026', model: 'old-model' });
    store.appendMessages('old', old);
    const file = path.join(dir, 'old.jsonl'), before = fs.readFileSync(file);
    const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
    const execute = vi.fn(async () => ({ book: `read-${execute.mock.calls.length}`, data: 'a'.repeat(3000) }));
    const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', maxContextTokens: 14000,
      tools: [{ name: 'read_books', description: 'Read personal books', parameters: { type: 'object' }, execute }] });
    const requests: Context[] = [];
    const summaryRequests: Context[] = [];
    const oversized = '已读取。'.repeat(250); // 3,000 UTF-8 bytes (> 2,800 byte summary budget), complete text rather than provider truncation.
    const respond = async (request: Context): Promise<AssistantMessage> => {
      requests.push(JSON.parse(JSON.stringify(request))); faux.appendResponses([respond]);
      if (!request.tools?.length) {
        summaryRequests.push(structuredClone(request));
        return fauxAssistantMessage([fauxText(summaryRequests.length === 1
          ? failure === 'oversized' ? oversized : '' : '保留已读书籍结果，不重复读取。')]);
      }
      if (!execute.mock.calls.length) return fauxAssistantMessage([
        fauxToolCall('read_books', {}, { id: 'books-1' }), fauxToolCall('read_books', {}, { id: 'books-2' }),
      ], { stopReason: 'toolUse' });
      return fauxAssistantMessage([fauxText('已找到你目前在看的书。')]);
    };
    faux.setResponses([respond]);
    const manager = new SessionManager(store, () => ({ agent, model: 'fake' }), () => {});
    expect(await manager.send('old', '目前有哪些在看的书？')).toEqual({ error: undefined });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(summaryRequests).toHaveLength(2);
    if (failure === 'oversized') {
      expect(JSON.stringify(summaryRequests[1].messages)).toContain(oversized);
      expect(JSON.stringify(summaryRequests[1].messages)).not.toContain('x'.repeat(1700));
    } else expect(JSON.stringify(summaryRequests[1].messages)).toContain('x'.repeat(1700));
    for (const request of requests) expect(contextSize(request)).toBeLessThanOrEqual(14000);
    const final = requests.at(-1)!;
    expect(final.messages.filter(message => message.role === 'toolResult')).toHaveLength(2);
    expect(final.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('目前有哪些在看的书'))).toBe(true);
    expect(fs.readFileSync(file).subarray(0, before.length)).toEqual(before);
    const stored = store.load('old')!.messages;
    expect(stored.slice(0, old.length)).toEqual(old);
    expect(stored.filter(message => message !== null && typeof message === 'object' &&
      'role' in message && message.role === 'tool')).toHaveLength(2);
    expect(stored.at(-1)).toMatchObject({ content: '已找到你目前在看的书。' });
    expect(JSON.stringify(stored)).not.toContain(oversized);
    expect(JSON.stringify(stored)).not.toContain('会话历史摘要');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it.each([
  ['', '未返回有效摘要'],
  ['已读取。'.repeat(180), '摘要仍过长'],
])('stops after one unsuccessful summary repair without caching the failed text', async (answer, detail) => {
  const input = context(), original = structuredClone(input), budget = new ConversationContext(6000, 'fake');
  const summarize = vi.fn(async () => answer);
  await expect(budget.prepare(input, input.messages.length - 1, summarize)).rejects.toThrow(detail);
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(input).toEqual(original);
  const retry = vi.fn(async () => '用户要求只读，尚未写入。');
  expect(contextSize(await budget.prepare(input, input.messages.length - 1, retry))).toBeLessThanOrEqual(6000);
  expect(retry).toHaveBeenCalled();
});

it('cancels before a summary repair without another model request or changed history', async () => {
  const input = context(), original = structuredClone(input), controller = new AbortController();
  let cancellation: ReturnType<typeof setImmediate> | undefined;
  const summarize = vi.fn(async () => {
    cancellation = setImmediate(() => controller.abort());
    return '已读取。'.repeat(180);
  });
  try {
    await expect(new ConversationContext(6000, 'fake').prepare(input, input.messages.length - 1,
      summarize, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(summarize).toHaveBeenCalledOnce();
    expect(input).toEqual(original);
  } finally { clearImmediate(cancellation); }
});

it('counts summary repair requests toward the existing eight-call limit', async () => {
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', tools: [], maxContextTokens: 6000 });
  agent.restoreHistory(Array.from({ length: 100 }, history).flat()); const before = agent.exportHistory();
  let calls = 0;
  const respond = async (request: Context): Promise<AssistantMessage> => {
    calls++; faux.appendResponses([respond]);
    expect(request.tools).toEqual([]);
    return fauxAssistantMessage([fauxText(calls % 2 ? '已读取。'.repeat(180) : '仅保留只读约束，未执行写入。')]);
  };
  faux.setResponses([respond]);
  await expect(agent.send('continue')).rejects.toThrow('自动整理上限');
  expect(calls).toBe(8);
  expect(agent.exportHistory().slice(0, before.length)).toEqual(before);
});

it('cancels large-history preparation through SessionManager without model calls or old JSONL changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-context-cancel-'));
  let manager: SessionManager | undefined, cancellation: ReturnType<typeof setImmediate> | undefined;
  try {
    const store = new SessionStore(dir), old = Array.from({ length: 100 }, history).flat();
    store.create({ id: 'old', title: 'Old', createdAt: '2026', model: 'old-model' }); store.appendMessages('old', old);
    const file = path.join(dir, 'old.jsonl'), bytes = fs.readFileSync(file);
    const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
    const respond = vi.fn(async () => fauxAssistantMessage([fauxText('must not be requested')]));
    faux.setResponses([respond]);
    const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', tools: [], maxContextTokens: 6000 });
    const events: EngineEvent[] = [];
    manager = new SessionManager(store, () => ({ agent, model: 'fake' }), event => events.push(event));
    cancellation = setImmediate(() => manager!.abort('old'));
    expect(await manager.send('old', '取消这次整理')).toEqual({ error: 'cancelled' });
    expect(respond).not.toHaveBeenCalled();
    expect(events).toContainEqual({ kind: 'session.turnDone', sessionId: 'old', error: 'cancelled' });
    expect(events).toContainEqual({ kind: 'session.busy', sessionId: 'old', busy: false });
    expect(events.some(event => event.kind === 'session.assistantText' && event.final)).toBe(false);
    expect(fs.readFileSync(file).subarray(0, bytes.length)).toEqual(bytes);
    const reloaded = new SessionStore(dir).load('old')!;
    expect(reloaded.messages.slice(0, old.length)).toEqual(old);
    expect(reloaded.messages).toContainEqual({ role: 'user', content: '取消这次整理' });
  } finally {
    clearImmediate(cancellation);
    try { await manager?.drain(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

it('refuses tool calls from a summary and recovers on the next turn without executing them', async () => {
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  const execute = vi.fn(async () => ({ ok: true }));
  const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', maxContextTokens: 6000,
    tools: [{ name: 'write', description: 'write', parameters: { type: 'object' }, execute }] });
  agent.restoreHistory(history()); const before = agent.exportHistory();
  faux.setResponses([fauxAssistantMessage([fauxToolCall('write', {})], { stopReason: 'toolUse' })]);
  await expect(agent.send('continue')).rejects.toThrow('历史整理未完成');
  expect(execute).not.toHaveBeenCalled(); expect(agent.exportHistory().slice(0, before.length)).toEqual(before);
  const respond = async (request: Context): Promise<AssistantMessage> => {
    faux.appendResponses([respond]);
    return fauxAssistantMessage([fauxText(request.systemPrompt?.startsWith('整理这段') ? '仅只读，写入未执行。' : 'done')]);
  };
  faux.setResponses([respond]);
  expect(await agent.send('retry')).toBe('done'); expect(execute).not.toHaveBeenCalled();
});

it.each(['cancel', 'timeout'] as const)('drains a summary request on %s without sending a final request', async reason => {
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', tools: [],
    maxContextTokens: 6000, requestTimeoutMs: reason === 'timeout' ? 100 : 5000 });
  agent.restoreHistory(history()); const before = agent.exportHistory();
  let signal: AbortSignal | undefined, ended = false, calls = 0;
  faux.setResponses([async (_request, options) => {
    calls++; signal = options?.signal;
    await new Promise<void>(resolve => {
      if (signal?.aborted) resolve(); else signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    ended = true;
    return fauxAssistantMessage([fauxText('late summary')]);
  }]);
  const controller = new AbortController(), final = vi.fn();
  const sending = agent.send('continue', { signal: controller.signal, events: { onAssistantText: event => { if (event.final) final(); } } });
  const failure = expect(sending).rejects.toMatchObject({ name: reason === 'timeout' ? 'TimeoutError' : 'AbortError' });
  await vi.waitFor(() => expect(signal).toBeDefined());
  if (reason === 'cancel') controller.abort();
  await failure; expect(ended).toBe(true); expect(calls).toBe(1); expect(final).not.toHaveBeenCalled();
  expect(agent.exportHistory().slice(0, before.length)).toEqual(before);
});

it('caps summary calls in a turn and retains an exceptionally long history for inspection', async () => {
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', tools: [], maxContextTokens: 6000 });
  agent.restoreHistory(Array.from({ length: 100 }, history).flat()); const before = agent.exportHistory();
  let calls = 0;
  const respond = async (): Promise<AssistantMessage> => {
    calls++; faux.appendResponses([respond]); return fauxAssistantMessage([fauxText('只读，不上传。')]);
  };
  faux.setResponses([respond]);
  await expect(agent.send('continue')).rejects.toThrow('自动整理上限');
  expect(calls).toBe(8); expect(agent.exportHistory().slice(0, before.length)).toEqual(before);
});

it('stops on an oversized current tool result and never replays its side effect during recovery', async () => {
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  const execute = vi.fn(async () => ({ ok: true, receipt: 'already-written', text: 'receipt '.repeat(1100) }));
  const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', maxContextTokens: 6000,
    tools: [{ name: 'write', description: 'write', parameters: { type: 'object' }, execute }] });
  faux.setResponses([fauxAssistantMessage([fauxToolCall('write', {}, { id: 'once' })], { stopReason: 'toolUse' })]);
  await expect(agent.send('write')).rejects.toThrow('本轮工具结果');
  expect(execute).toHaveBeenCalledOnce();
  const before = agent.exportHistory();
  expect(before).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: 'once', content: expect.stringContaining('already-written') })]));
  const respond = async (request: Context): Promise<AssistantMessage> => {
    faux.appendResponses([respond]);
    return fauxAssistantMessage([fauxText(request.systemPrompt?.startsWith('整理这段') ? 'write 已执行成功，回执 already-written，不要重复执行。' : '已写入，请检查结果。')]);
  };
  faux.setResponses([respond]);
  expect(await agent.send('检查状态，不要再次写入')).toBe('已写入，请检查结果。');
  expect(execute).toHaveBeenCalledOnce(); expect(agent.exportHistory().slice(0, before.length)).toEqual(before);
});

it('finishes a long single user turn by compacting completed tool rounds without replaying effects', async () => {
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  const execute = vi.fn(async () => ({ receipt: `committed-${execute.mock.calls.length}`, data: '资料'.repeat(220) }));
  const agent = new PiCoreAgent({ models, model: faux.getModel(), systemPrompt: 'pith', maxContextTokens: 6000,
    tools: [{ name: 'collect', description: 'Collect one source', parameters: { type: 'object' }, execute }] });
  const requests: Context[] = [];
  const respond = async (request: Context): Promise<AssistantMessage> => {
    requests.push(JSON.parse(JSON.stringify(request))); faux.appendResponses([respond]);
    if (request.systemPrompt?.startsWith('整理这段')) return fauxAssistantMessage([fauxText('已收集的来源已处理，保留回执，不要重复执行。')]);
    if (execute.mock.calls.length < 5) return fauxAssistantMessage([
      fauxToolCall('collect', {}, { id: `collect-${execute.mock.calls.length}` }),
    ], { stopReason: 'toolUse' });
    return fauxAssistantMessage([fauxText('日报已完成。')]);
  };
  faux.setResponses([respond]);
  expect(await agent.send('整理指定日期的日报，保留来源。')).toBe('日报已完成。');
  expect(execute).toHaveBeenCalledTimes(5);
  const summaries = requests.filter(request => request.systemPrompt?.startsWith('整理这段'));
  expect(summaries.length).toBeGreaterThan(0);
  expect(summaries.every(request => !request.tools?.length)).toBe(true);
  for (const request of requests) expect(contextSize(request)).toBeLessThanOrEqual(6000);
  const compacted = requests.filter(request => !request.systemPrompt?.startsWith('整理这段') && String(request.messages[0].content).includes('会话历史摘要'));
  expect(compacted.length).toBeGreaterThan(0);
  for (const request of compacted) {
    expect(request.messages).toContainEqual({ role: 'user', timestamp: expect.any(Number), content: [{ type: 'text', text: '整理指定日期的日报，保留来源。' }] });
    const callIds = request.messages.flatMap(message => message.role === 'assistant'
      ? message.content.flatMap(block => block.type === 'toolCall' ? [block.id] : []) : []);
    const resultIds = request.messages.flatMap(message => message.role === 'toolResult' ? [message.toolCallId] : []);
    expect(resultIds).toEqual(callIds);
    expect(request.messages.at(-1)).toMatchObject({ role: 'toolResult' });
  }
  const retained = agent.exportHistory();
  expect(retained.filter(message => (message as { role?: string }).role === 'tool')).toHaveLength(5);
  for (let i = 1; i <= 5; i++) expect(JSON.stringify(retained)).toContain(`committed-${i}`);
  expect(JSON.stringify(retained)).not.toContain('会话历史摘要');
});

it('keeps both current scope and user request, whole tool batches, and validates same-turn summary cache', async () => {
  const batch = (id: string, length: number): Context['messages'] => [
    fauxAssistantMessage([fauxToolCall('read', {}, { id: `${id}-a` }), fauxToolCall('read', {}, { id: `${id}-b` })], { stopReason: 'toolUse' }),
    ...['a', 'b'].map(suffix => ({ role: 'toolResult' as const, toolCallId: `${id}-${suffix}`, toolName: 'read',
      isError: suffix === 'b', timestamp: 0, content: [{ type: 'text' as const, text: `${id}-${suffix}:` + 'x'.repeat(length) }] })),
  ];
  const input: Context = { systemPrompt: 'pith', tools: [], messages: [
    { role: 'user', timestamp: 0, content: 'Scope: only work/notes.md, read only.' },
    { role: 'user', timestamp: 0, content: 'Create the report for 2026-11-25.' },
    ...batch('old', 3000), ...batch('latest', 100),
  ] };
  const original = structuredClone(input), budget = new ConversationContext(6000, 'fake');
  const summarize = vi.fn(async () => 'old-a succeeded; old-b failed. Do not replay either operation.');
  const result = await budget.prepare(input, 0, summarize);
  expect(contextSize(result)).toBeLessThanOrEqual(6000);
  expect(result.messages.slice(1, 3)).toEqual(input.messages.slice(0, 2));
  expect(result.messages.slice(3)).toEqual(input.messages.slice(5));
  expect(input).toEqual(original);
  const count = summarize.mock.calls.length;
  expect(count).toBeGreaterThan(0);
  expect(await budget.prepare(input, 0, summarize)).toEqual(result);
  expect(summarize).toHaveBeenCalledTimes(count);
  const continued: Context = { ...input, messages: [...input.messages,
    { role: 'user', timestamp: 0, content: 'Continue from the existing receipts. Do not repeat reads.' },
  ] };
  const nextTurn = await budget.prepare(continued, input.messages.length, summarize);
  expect(summarize).toHaveBeenCalledTimes(count);
  expect(nextTurn.messages.slice(1)).toEqual(continued.messages.slice(5));
  expect(contextSize(nextTurn)).toBeLessThanOrEqual(6000);
  const changed = structuredClone(input);
  changed.messages[1] = { role: 'user', timestamp: 0, content: 'Only report on 2026-11-24.' };
  const revised = await budget.prepare(changed, 0, summarize);
  expect(summarize.mock.calls.length).toBeGreaterThan(count);
  expect(revised.messages[2]).toEqual(changed.messages[1]);
});

it('keeps an incomplete latest tool batch intact and never cuts after a partial older batch', async () => {
  const call = (id: string) => fauxToolCall('read', {}, { id });
  const result = (id: string, size: number): Context['messages'][number] => ({ role: 'toolResult',
    toolName: 'read', toolCallId: id, isError: false, timestamp: 0, content: [{ type: 'text', text: 'x'.repeat(size) }] });
  const input: Context = { tools: [], messages: [
    { role: 'user', timestamp: 0, content: 'Only read the current date.' },
    fauxAssistantMessage([call('old')], { stopReason: 'toolUse' }), result('old', 6500),
    fauxAssistantMessage([call('latest-a'), call('latest-b')], { stopReason: 'toolUse' }), result('latest-a', 50),
  ] };
  const summarize = vi.fn(async () => 'Only read current date; old succeeded.');
  const prepared = await new ConversationContext(6000, 'fake').prepare(input, 0, summarize);
  expect(prepared.messages.slice(2)).toEqual(input.messages.slice(3));
  const partial: Context = { ...input, messages: [...input.messages.slice(0, 1),
    fauxAssistantMessage([call('old'), call('missing')], { stopReason: 'toolUse' }), ...input.messages.slice(2),
  ] };
  const noSummary = vi.fn(async () => 'must not run');
  await expect(new ConversationContext(6000, 'fake').prepare(partial, 0, noSummary)).rejects.toThrow('本轮工具结果');
  expect(noSummary).not.toHaveBeenCalled();
});

it('allows larger Chinese summaries up to 8192 bytes on large budgets and reports byte excess on repair', async () => {
  const input: Context = { systemPrompt: 'pith', tools: [], messages: [
    { role: 'user', timestamp: 0, content: '整理昨日新增资料。' + 'a'.repeat(50000) },
    fauxAssistantMessage([fauxText('已核对。')]),
    { role: 'user', timestamp: 0, content: '继续生成日报。' + 'b'.repeat(12000) },
  ] };
  const mediumSummary = '已核实资料并记录来源，不重复写入。'.repeat(70); // ~3,570 UTF-8 bytes (> old 2,048 cap, <= 8,192 cap)
  const calls: Array<{ request: Context; maxTokens: number }> = [];
  const prepared = await new ConversationContext(60000, 'fake').prepare(input, 2, async (request, maxTokens) => {
    calls.push({ request, maxTokens });
    return mediumSummary;
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].maxTokens).toBe(4096);
  expect(String(prepared.messages[0].content)).toContain(mediumSummary);

  const tooLong = '已核实。'.repeat(700); // 8,400 UTF-8 bytes (> 8,192 cap)
  const repairCalls: Array<{ request: Context; maxTokens: number }> = [];
  const repaired = await new ConversationContext(60000, 'fake').prepare(input, 2, async (request, maxTokens) => {
    repairCalls.push({ request, maxTokens });
    return repairCalls.length === 1 ? tooLong : mediumSummary;
  });
  expect(repairCalls).toHaveLength(2);
  expect(repairCalls[0].maxTokens).toBe(4096);
  expect(repairCalls[1].maxTokens).toBe(2048);
  expect(repairCalls[1].request.systemPrompt).toContain(`${Buffer.byteLength(tooLong)} 字节，上限 8192 字节`);
  expect(String(repaired.messages[0].content)).toContain(mediumSummary);

  await expect(new ConversationContext(60000, 'fake').prepare(input, 2, async () => tooLong)).rejects.toThrow('摘要仍过长');
});
