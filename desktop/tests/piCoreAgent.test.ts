/**
 * PiCoreAgent（迁移路线 A 的 tracer bullet）：pi-agent-core 的 agent loop 跑 pith 的工具、
 * 对外仍是 AgentLike、历史仍是 OpenAI 形状。
 *
 * 用 pi-ai 的 `fauxProvider()` 驱动**真实的 pi-agent-core Agent**（不是 mock 掉 loop）：
 * 脚本化响应 → 真的走 tool 执行 → 真的产出事件流。安全用例用**真实的 Sanitizer +
 * 流式还原器**，因此「脱敏出站 / 还原入站」在这条新链路上是被验证过的，不是承诺。
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { Config } from '@core/config.js';
import { resolvePiModels } from '@core/llm/piAiTransport.js';
import { LibraryService } from '@core/wiki/library.js';
import { QueueStore } from '@core/wiki/queue/store.js';
import { wikiListTool as sourceListTool } from '@core/tools/wiki_list.js';
import { writeFileTool } from '@core/tools/write_file.js';
import { SessionManager } from '../src/engine/sessionManager.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import type { EngineEvent } from '../src/shared/protocol.js';
import type { ToolContext } from '@core/tools/index.js';
import { toToolSpecs } from '../src/engine/piCoreWiring.js';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Api,
  type Context as PiContext,
  type Model as PiModel,
} from '@earendil-works/pi-ai';
import { compilePresets, Sanitizer, createSecurityHooks } from '@core/security/index.js';
import { createStreamRestorer } from '@core/security/streamRestore.js';
import { PiCoreAgent, type PiCoreToolSpec, type StreamEvents } from '../src/engine/piCoreAgent.js';

const PHONE = '13800138000';

/** 一个 pith 风味的假工具：返回任意 JSON（pith 语义），记录被调用的参数。 */
function wikiListTool(): { spec: PiCoreToolSpec; calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    spec: {
      name: 'wiki_list',
      description: 'Browse wiki entries',
      parameters: {
        type: 'object',
        properties: { collection: { type: 'string' } },
        required: [],
        additionalProperties: false,
      },
      execute: async (args) => {
        calls.push(args);
        return { ok: true, total_matched: 1, items: [{ id: 'deepseek-v4', title: 'DeepSeek-V4 预览版' }] };
      },
    },
  };
}

function setup(opts: { maxToolTurns?: number; requestTimeoutMs?: number; withSecurity?: boolean } = {}) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel() as unknown as PiModel<Api>;
  const tool = wikiListTool();

  const sanitizer = new Sanitizer(
    compilePresets({ phone: 'mask', idCard: 'off', bankCard: 'off', email: 'off', apiKey: 'off' }),
  );
  const security = opts.withSecurity
    ? {
        maskText: (t: string) => sanitizer.sanitize(t).text,
        restoreText: (t: string) => sanitizer.restore(t).text,
        createRestorer: () => createStreamRestorer(sanitizer),
      }
    : undefined;

  const agent = new PiCoreAgent({
    models,
    model,
    systemPrompt: 'You are pith-wiki.',
    tools: [tool.spec],
    ...(opts.maxToolTurns ? { maxToolTurns: opts.maxToolTurns } : {}),
    ...(opts.requestTimeoutMs ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
    ...(security ? { security } : {}),
  });
  return { faux, agent, tool, sanitizer };
}

function collect(): { events: StreamEvents; rounds: Array<{ name: string; ok: boolean; preview: string }>; thinking: string[]; usage: Array<{ inputTokens: number; outputTokens: number }>; streamed: string[] } {
  const rounds: Array<{ name: string; ok: boolean; preview: string }> = [];
  const thinking: string[] = [];
  const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
  const streamed: string[] = [];
  return {
    rounds,
    thinking,
    usage,
    streamed,
    events: {
      onToolRound: (e) => rounds.push({ name: e.name, ok: e.ok, preview: e.preview }),
      onThinking: (e) => thinking.push(e.text),
      onUsage: (u) => usage.push(u),
      onAssistantText: (e) => {
        if (!e.final) streamed.push(e.text);
      },
    },
  };
}

describe('PiCoreAgent — pi-agent-core loop 跑 pith 工具', () => {
  it('uses the real write receipt for collision-safe artifact cards and persisted output origins', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pith-pi-output-origin-')));
    try {
      const output = path.join(root, 'wiki/results'); fs.mkdirSync(output, { recursive: true });
      const old = path.join(output, 'report.md'); fs.writeFileSync(old, '# Keep old report\r\n');
      const ctx = { config: { workspaceRoot: root, wikiRoot: path.join(root, 'wiki'), digestCollection: 'results',
        maxToolPayloadBytes: 10000, readOnly: false } } as ToolContext;
      const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
      const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test',
        tools: toToolSpecs([writeFileTool], ctx) });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write_file', { path: 'report.md', content: '# New report' }, { id: 'write' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('完成')]),
      ]);
      const sessions = new SessionStore(path.join(root, 'sessions')); const events: EngineEvent[] = [];
      const manager = new SessionManager(sessions, () => ({ agent, model: 'fake', provider: 'fake' }), e => events.push(e), output);
      const session = manager.create(); await manager.send(session.id, 'write report');
      const actual = path.join(output, 'report-2.md');
      expect(events.filter(e => e.kind === 'session.artifact')).toEqual([
        { kind: 'session.artifact', sessionId: session.id, path: actual, name: 'report-2.md' },
      ]);
      expect(sessions.findOutputSessions(actual)).toMatchObject({ sessions: [{ id: session.id, relation: 'write' }], incomplete: false });
      expect(sessions.findOutputSessions(old).sessions).toEqual([]);
      expect(fs.readFileSync(old, 'utf8')).toBe('# Keep old report\r\n');
      expect(fs.readFileSync(actual, 'utf8')).toBe('# New report');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('passes each turn scope to real source tools and clears it on the next unscoped turn', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-pi-source-scope-'));
    try {
      const wikiRoot = path.join(root, 'wiki'); fs.mkdirSync(wikiRoot);
      const queue = new QueueStore(path.join(root, 'queue.json'));
      for (const collection of ['work', 'private']) {
        const file = path.join(root, `${collection}.md`); fs.writeFileSync(file, collection);
        queue.mutate(s => { s.jobs[collection] = { id: collection, file, collection, status: 'dead', force: false, attempts: 1, enqueuedAt: '2026-11-11' }; });
      }
      const ctx = { library: new LibraryService(wikiRoot), config: { workspaceRoot: root, wikiRoot, queueStatePath: queue.path,
        maxToolPayloadBytes: 10000, readOnly: true } } as ToolContext;
      const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
      const getTools = vi.fn(async scope => toToolSpecs([sourceListTool], { ...ctx, scope }));
      const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test', tools: [], getTools });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('wiki_list', {}, { id: 'scoped' })], { stopReason: 'toolUse' }), fauxAssistantMessage([fauxText('first')]),
        fauxAssistantMessage([fauxToolCall('wiki_list', {}, { id: 'all' })], { stopReason: 'toolUse' }), fauxAssistantMessage([fauxText('second')]),
      ]);
      const scope = { collections: ['work'], folders: [], entryIds: [] };
      await agent.send('work only', { scope }); await agent.send('all sources');
      expect(getTools.mock.calls.map(args => args[0])).toEqual([scope, undefined]);
      const results = (agent.exportHistory() as any[]).filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
      expect(results[0].items.map((item: any) => item.collection)).toEqual(['work']);
      expect(results[1].items.map((item: any) => item.collection).sort()).toEqual(['private', 'work']);
      expect(ctx.scope).toBeUndefined();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('native tool schema is masked outbound and restored before strict execution; errors remain errors', async () => {
    const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
    const sanitizer = new Sanitizer(compilePresets({ phone: 'mask', idCard: 'off', bankCard: 'off', email: 'off', apiKey: 'off' }));
    const calls: unknown[] = []; const contexts: PiContext[] = [];
    const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test',
      security: { maskText: t => sanitizer.sanitize(t).text, restoreText: t => sanitizer.restore(t).text,
        createRestorer: () => createStreamRestorer(sanitizer) },
      tools: [{ name: 'native', description: `Lookup ${PHONE}`, preserveArguments: true,
        parameters: { type: 'object', properties: { phone: { const: PHONE } }, required: ['phone'] },
        execute: async args => { calls.push(args); return { ok: false, error: 'MCP call_failed', outcome: 'unknown' }; } }],
    });
    faux.setResponses([(context: PiContext) => {
      contexts.push(context);
      expect(JSON.stringify(context)).not.toContain(PHONE);
      const phone = (context.tools![0].parameters as any).properties.phone.const;
      return fauxAssistantMessage([fauxToolCall('native', { phone }, { id: 'c1' })], { stopReason: 'toolUse' });
    }, (context: PiContext) => {
      contexts.push(context);
      return fauxAssistantMessage([fauxText('uncertain')]);
    }]);
    const c = collect(); await agent.send('lookup', { events: c.events });
    expect(calls).toEqual([{ phone: PHONE }]);
    expect(c.rounds[0].ok).toBe(false); expect(c.rounds[0].preview).toContain('unknown');
    expect(contexts[1].messages.find(message => message.role === 'toolResult')).toMatchObject({ isError: true });
  });

  it('工具轮 → 最终答复：事件、工具执行、OpenAI 形状历史都对', async () => {
    const { faux, agent, tool } = setup();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxThinking('先列目录'), fauxText('我查一下。'), fauxToolCall('wiki_list', { collection: 'tech' }, { id: 'c1' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxText('tech 里有 DeepSeek-V4 预览版。')]),
    ]);

    const c = collect();
    const answer = await agent.send('tech 里有什么？', { events: c.events });

    expect(answer).toBe('tech 里有 DeepSeek-V4 预览版。');
    // 工具真的被执行了（参数经 pi 校验后透传到 pith 语义的 execute）
    expect(tool.calls).toEqual([{ collection: 'tech' }]);
    expect(c.rounds).toHaveLength(1);
    expect(c.rounds[0]).toMatchObject({ name: 'wiki_list', ok: true });
    expect(c.rounds[0].preview).toContain('total_matched');
    expect(c.thinking).toEqual(['先列目录']);
    // 流式回放至少发过一次中间态
    expect(c.streamed.length).toBeGreaterThan(0);
    expect(c.usage.length).toBeGreaterThan(0);

    // 历史翻回 pith 的内部标准形状：既有 JSONL 持久化 / deriveDisplay 可直接吃
    const history = agent.exportHistory() as Array<Record<string, unknown>>;
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    const assistant = history[1];
    expect(assistant.reasoning_content).toBe('先列目录');
    const calls = assistant.tool_calls as Array<{ id: string; function: { name: string; arguments: string } }>;
    expect(calls[0]).toMatchObject({ id: 'c1' });
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ collection: 'tech' });
    expect(history[2]).toMatchObject({ role: 'tool', tool_call_id: 'c1' });
  });

  it('warns before the tool budget runs out while authorized operations can still finish', async () => {
    const { faux, agent, tool } = setup({ maxToolTurns: 4 });
    const seen: PiContext[] = [];
    faux.setResponses([
      ...['a', 'b', 'c'].map((collection, index) => (context: PiContext) => {
        seen.push(context);
        return fauxAssistantMessage([fauxToolCall('wiki_list', { collection }, { id: `c${index}` })], { stopReason: 'toolUse' });
      }),
      context => { seen.push(context); return fauxAssistantMessage([fauxText('finished')]); },
      context => { seen.push(context); return fauxAssistantMessage([fauxText('new turn')]); },
    ]);
    expect(await agent.send('read three collections')).toBe('finished');
    expect(seen[0].systemPrompt).not.toContain('即将达到上限');
    for (const [index, context] of seen.slice(1).entries()) {
      expect(context.systemPrompt).toContain(`还剩 ${3 - index} 轮`);
      expect(context.systemPrompt?.match(/即将达到上限/g)).toHaveLength(1);
      expect(context.tools?.map(tool => tool.name)).toEqual(['wiki_list']);
    }
    expect(tool.calls).toEqual(['a', 'b', 'c'].map(collection => ({ collection })));
    expect(JSON.stringify(agent.exportHistory())).not.toContain('即将达到上限');
    await agent.send('next');
    expect(seen.at(-1)?.systemPrompt).not.toContain('即将达到上限');
  });

  it('maxToolTurns allows exactly one final request without tools, then recovers for the next user turn', async () => {
    const { faux, agent, tool } = setup({ maxToolTurns: 1 });
    const seen: PiContext[] = [];
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('wiki_list', { collection: 'a' }, { id: 'c1' })], { stopReason: 'toolUse' }),
      context => { seen.push(context); return fauxAssistantMessage([fauxText('a 里有 1 条。')]); },
      context => { seen.push(context); return fauxAssistantMessage([fauxText('下一轮')]); },
    ]);
    expect(await agent.send('查一下')).toBe('a 里有 1 条。');
    expect(await agent.send('继续')).toBe('下一轮');
    expect(tool.calls).toEqual([{ collection: 'a' }]);
    expect(seen[0].tools).toEqual([]);
    expect(seen[0].systemPrompt).toContain('不要再调用工具');
    expect(seen[1].tools?.map(tool => tool.name)).toEqual(['wiki_list']);
    expect(seen[1].systemPrompt).not.toContain('不要再调用工具');
  });

  it('stops a provider that ignores the final-answer instruction without another request or tool effect', async () => {
    const { faux, agent, tool } = setup({ maxToolTurns: 1 });
    faux.setResponses([
      fauxAssistantMessage([fauxText('我查一下'), fauxToolCall('wiki_list', { collection: 'a' }, { id: 'c1' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('wiki_list', { collection: 'b' }, { id: 'c2' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('不应发起第三次请求')]),
    ]);
    const c = collect();
    const final = vi.fn();
    await expect(agent.send('查两次', { events: { ...c.events,
      onAssistantText: event => { if (event.final) final(event); } } })).rejects.toThrow(/上限.*未给出最终回答/);
    expect(faux.state.callCount).toBe(2);
    expect(final).not.toHaveBeenCalled();
    expect(tool.calls).toEqual([{ collection: 'a' }]);
    const blocked = c.rounds.filter((r) => !r.ok);
    expect(blocked).toHaveLength(1);
    expect(blocked[0].preview).toMatch(/上限|不要再调用/);
  });

  it.each(['error', 'empty'] as const)('does not mistake earlier tool narration for a final answer after %s', async kind => {
    const { faux, agent } = setup();
    faux.setResponses([
      fauxAssistantMessage([fauxText('我查一下'), fauxToolCall('wiki_list', {}, { id: 'c1' })], { stopReason: 'toolUse' }),
      kind === 'error' ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'provider failed' }) : fauxAssistantMessage([]),
      fauxAssistantMessage([fauxText('恢复成功')]),
    ]);
    const final = vi.fn();
    await expect(agent.send('查询', { events: { onAssistantText: event => { if (event.final) final(event); } } }))
      .rejects.toThrow(kind === 'error' ? 'provider failed' : '未返回最终回答');
    expect(final).not.toHaveBeenCalled();
    expect(await agent.send('再试一次')).toBe('恢复成功');
  });

  it('aborts a stalled model request at the configured timeout and permits a fresh retry', async () => {
    const { faux, agent } = setup({ requestTimeoutMs: 250 });
    let requestSignal: AbortSignal | undefined;
    faux.setResponses([
      fauxAssistantMessage([fauxText('我查一下'), fauxToolCall('wiki_list', {}, { id: 'c1' })], { stopReason: 'toolUse' }),
      async (_context, options) => {
        expect(options?.timeoutMs).toBe(250);
        requestSignal = options?.signal;
        await new Promise<void>(resolve => {
          if (requestSignal?.aborted) resolve();
          else requestSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return fauxAssistantMessage([fauxText('迟到的内容')]);
      },
      fauxAssistantMessage([fauxText('再次请求成功')]),
    ]);
    const final = vi.fn();
    await expect(agent.send('查询', { events: { onAssistantText: event => { if (event.final) final(event); } } }))
      .rejects.toMatchObject({ name: 'TimeoutError' });
    expect(requestSignal?.aborted).toBe(true);
    expect(final).not.toHaveBeenCalled();
    expect(await agent.send('重试')).toBe('再次请求成功');
  });

  it.each(['timeout', 'cancel'] as const)('closes a real partial HTTP stream on %s without reporting partial text as success', async reason => {
    let requests = 0; let closed = false;
    let authorization: string | undefined; let payload = '';
    const server = http.createServer((request, response) => {
      requests += 1; authorization = request.headers.authorization;
      request.on('data', chunk => { payload += chunk; });
      response.on('close', () => { closed = true; });
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'partial', object: 'chat.completion.chunk', created: 0, model: 'fixture',
        choices: [{ index: 0, delta: { role: 'assistant', content: '尚未完成' }, finish_reason: null }] })}\n\n`);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as { port: number };
      const { models, model } = await resolvePiModels({ baseURL: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'provider-default-fixture', model: 'fixture' } as Config);
      const agent = new PiCoreAgent({ models, model, systemPrompt: 'test', tools: [], requestTimeoutMs: 1500,
        apiKey: 'explicit-chat-fixture', customEndpoint: true });
      const controller = new AbortController(); const final = vi.fn(); let partial = '';
      const run = agent.send('hello', { signal: controller.signal, events: { onAssistantText: event => {
        if (event.final) final(event); else partial = event.text;
      } } });
      const failure = expect(run).rejects.toMatchObject({ name: reason === 'timeout' ? 'TimeoutError' : 'AbortError' });
      await vi.waitFor(() => expect(partial).toContain('尚未完成'), { timeout: 1400 });
      if (reason === 'cancel') controller.abort();
      await failure;
      await vi.waitFor(() => expect(closed).toBe(true));
      expect(requests).toBe(1);
      expect(authorization).toBe('Bearer explicit-chat-fixture');
      for (const key of ['store', 'prompt_cache_key', 'prompt_cache_retention']) expect(JSON.parse(payload)).not.toHaveProperty(key);
      expect(final).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('cancellation during a tool drains that tool, skips later tools and remains resumable', async () => {
    const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
    const controller = new AbortController(); const calls: string[] = [];
    let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
    const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test',
      requestTimeoutMs: 250, tools: [{ name: 'wait', description: 'wait', parameters: { type: 'object' },
        execute: async (_args, signal) => {
          calls.push('start'); started();
          await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
          calls.push('drained'); signal?.throwIfAborted(); return {};
        } }] });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('wait', {}, { id: 'one' }), fauxToolCall('wait', {}, { id: 'two' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('恢复成功')]),
    ]);
    const run = agent.send('wait', { signal: controller.signal });
    const failed = expect(run).rejects.toMatchObject({ name: 'AbortError' });
    await ready;
    // The completed request's timer must not cancel an approval/tool wait.
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(calls).toEqual(['start']);
    controller.abort(); await failed;
    expect(calls).toEqual(['start', 'drained']);
    expect(faux.state.callCount).toBe(1);
    expect(await agent.send('继续')).toBe('恢复成功');
  });

  it('rejects concurrent sends before asynchronous tool discovery changes the active scope', async () => {
    const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
    let release!: () => void;
    const getTools = vi.fn(async () => { await new Promise<void>(resolve => { release = resolve; }); return []; });
    const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test', tools: [], getTools });
    faux.setResponses([fauxAssistantMessage([fauxText('ok')])]);
    const run = agent.send('first');
    await expect(agent.send('second')).rejects.toThrow('正在处理');
    expect(getTools).toHaveBeenCalledTimes(1);
    release(); expect(await run).toBe('ok');
  });

  it('安全层：出站只见占位符，UI 与落盘历史都是原文', async () => {
    const { faux, agent } = setup({ withSecurity: true });
    const seen: PiContext[] = [];
    faux.setResponses([
      (context) => {
        seen.push(context);
        // 模型按占位符复述（真实模型被 system note 要求原样保留占位符）
        return fauxAssistantMessage([fauxText('记下了，号码是 [PHONE_1]')]);
      },
    ]);

    const c = collect();
    const answer = await agent.send(`我的手机号是 ${PHONE}`, { events: c.events });

    // 出站：pi（进而 provider）只看到占位符
    const outbound = seen[0].messages[0] as unknown as { content: unknown };
    expect(JSON.stringify(outbound.content)).not.toContain(PHONE);
    expect(JSON.stringify(outbound.content)).toContain('[PHONE_1]');
    // 入站：UI 与最终答复是原文
    expect(answer).toBe(`记下了，号码是 ${PHONE}`);
    // 落盘历史也是原文（与 pith 现有语义一致：不出机器，但本地存原文）
    const history = agent.exportHistory() as Array<Record<string, unknown>>;
    expect(JSON.stringify(history)).toContain(PHONE);
  });

  it.each(['user', 'tool arguments'] as const)('propagates security blocks in %s and removes the blocked turn so the session can recover', async location => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-pi-block-'));
    try {
      const rules = path.join(root, 'security.json');
      fs.writeFileSync(rules, JSON.stringify({ presets: { phone: 'block', idCard: 'off', bankCard: 'off', email: 'off', apiKey: 'off' }, rules: [] }));
      const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
      const tool = wikiListTool();
      const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test', tools: [tool.spec],
        security: createSecurityHooks({ securityEnabled: true, securityRulesFiles: [rules] } as Config),
        buildScopePreamble: () => 'scoped material' });
      const old = [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'kept' }];
      agent.restoreHistory(old);
      if (location === 'tool arguments') faux.appendResponses([
        fauxAssistantMessage([fauxToolCall('wiki_list', { collection: PHONE }, { id: 'blocked-args' })], { stopReason: 'toolUse' }),
      ]);
      faux.appendResponses([fauxAssistantMessage([fauxText('safe follow-up')])]);
      await expect(agent.send(location === 'user' ? PHONE : 'normal question',
        { scope: { collections: ['work'], folders: [], entryIds: [] } })).rejects.toMatchObject({ name: 'SecurityBlockError' });
      expect(faux.state.callCount).toBe(location === 'user' ? 0 : 1);
      expect(agent.exportHistory()).toEqual(old);
      expect(await agent.send('safe question')).toBe('safe follow-up');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps quoted secrets masked in structured history and restores valid JSON tool arguments locally', async () => {
    const secret = 'confidential "quoted"\\path\nline';
    const sanitizer = new Sanitizer([{ label: 'PRIVATE', action: 'mask', source: 'fixture',
      pattern: new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g') }]);
    const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
    const calls: unknown[] = [];
    const agent = new PiCoreAgent({ models, model: faux.getModel() as never, systemPrompt: 'test', tools: [{
      name: 'echo', description: 'echo', preserveArguments: true, parameters: { type: 'object' },
      execute: async args => { calls.push(args); return { ok: true }; },
    }], security: { maskText: text => sanitizer.sanitize(text).text, restoreText: text => sanitizer.restore(text).text,
      createRestorer: () => createStreamRestorer(sanitizer) } });
    faux.setResponses([
      context => {
        expect(JSON.stringify(context)).not.toContain('confidential');
        expect(context.systemPrompt).toContain('copy them verbatim');
        return fauxAssistantMessage([fauxToolCall('echo', { '[PRIVATE_1]': { value: '[PRIVATE_1]' } }, { id: 'quoted' })], { stopReason: 'toolUse' });
      }, context => {
        expect(JSON.stringify(context)).not.toContain('confidential');
        return fauxAssistantMessage([fauxText('ok')]);
      },
    ]);
    expect(await agent.send(secret)).toBe('ok');
    expect(calls).toEqual([{ [secret]: { value: secret } }]);
    const history = agent.exportHistory() as any[];
    expect(JSON.parse(history.find(message => message.tool_calls)?.tool_calls[0].function.arguments)).toEqual({ [secret]: { value: secret } });
  });

  it('流式增量里被切断的占位符也能还原（spike 3 在这条链路上生效）', async () => {
    const { faux, agent, sanitizer } = setup({ withSecurity: true });
    // 让 faux 逐 token 吐出，占位符必然被切开（tokenSize 默认很小）
    const masked = sanitizer.sanitize(`号码 ${PHONE} 收到`).text;
    faux.setResponses([fauxAssistantMessage([fauxText(masked)])]);

    const c = collect();
    const answer = await agent.send('复述一下', { events: c.events });

    expect(answer).toBe(`号码 ${PHONE} 收到`);
    // 中间态里不应出现半个占位符残片（如 [PHO）
    for (const s of c.streamed) expect(s).not.toMatch(/\[PHO(?!NE_1\])/);
    // 且还原确实发生在**流式过程中**（不是等 message_end 才补）
    expect(c.streamed.some((s) => s.includes(PHONE))).toBe(true);
  });

  it('restoreHistory：OpenAI 形状历史 → pi 状态 → 再导出保持等价（会话恢复）', async () => {
    const { agent } = setup();
    const stored = [
      { role: 'user', content: '之前问过什么？' },
      {
        role: 'assistant',
        content: '你问过 tech 集合。',
        reasoning_content: '回忆一下',
      },
    ];
    agent.restoreHistory(stored);
    const back = agent.exportHistory() as Array<Record<string, unknown>>;
    expect(back).toHaveLength(2);
    expect(back[0]).toMatchObject({ role: 'user', content: '之前问过什么？' });
    expect(back[1]).toMatchObject({
      role: 'assistant',
      content: '你问过 tech 集合。',
      reasoning_content: '回忆一下',
    });
  });

  it('reset 清空历史但保留 system prompt', async () => {
    const { faux, agent } = setup();
    faux.setResponses([fauxAssistantMessage([fauxText('ok')])]);
    await agent.send('hi');
    expect(agent.exportHistory().length).toBeGreaterThan(0);
    agent.reset();
    expect(agent.exportHistory()).toEqual([]);
    expect(agent.snapshot()).toBe('');
  });
});

describe('PiCoreAgent — @-mention scope', () => {
  it('scope 非空时把预算好的上下文作为前置消息压在问题前', async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const agent = new PiCoreAgent({
      models,
      model: faux.getModel() as unknown as PiModel<Api>,
      systemPrompt: 'S',
      tools: [],
      buildScopePreamble: (question, scope) =>
        `[Scoped: ${scope.collections?.join(',')}] 关于「${question}」的资料`,
    });

    const seen: PiContext[] = [];
    faux.setResponses([
      (context) => {
        seen.push(context);
        return fauxAssistantMessage([fauxText('好的')]);
      },
    ]);

    await agent.send('tech 里有什么？', { scope: { collections: ['tech'], folders: [], entryIds: [] } });

    // 模型看到的第一条就是 scope 上下文，随后才是真实问题。
    // 注意两条消息的 content 形态不同：注入的是纯字符串，pi 自己 prompt() 出来的是
    // 内容块数组 —— pi-ai 的 UserMessage 两种都合法，断言用统一取文本的方式。
    const textOf = (m: unknown): string => {
      const c = (m as { content: unknown }).content;
      if (typeof c === 'string') return c;
      return (c as Array<{ type?: string; text?: string }>)
        .filter((b) => b?.type === 'text')
        .map((b) => b.text ?? '')
        .join('');
    };
    expect(seen[0].messages.map((m) => m.role)).toEqual(['user', 'user']);
    expect(textOf(seen[0].messages[0])).toContain('[Scoped: tech]');
    expect(textOf(seen[0].messages[1])).toBe('tech 里有什么？');
  });

  it('没有 scope 时不注入任何东西', async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const preamble = vi.fn(() => 'never used');
    const agent = new PiCoreAgent({
      models,
      model: faux.getModel() as unknown as PiModel<Api>,
      systemPrompt: 'S',
      tools: [],
      buildScopePreamble: preamble,
    });
    faux.setResponses([fauxAssistantMessage([fauxText('好的')])]);
    await agent.send('普通问题');
    expect(preamble).not.toHaveBeenCalled();
  });
});
