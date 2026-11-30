import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineEvent } from '../src/shared/protocol.js';
import { SessionStore } from '../src/engine/sessionStore.js';
import {
  SessionManager,
  artifactPath,
  deriveDisplay,
  extractWikiRefs,
  type AgentFactory,
  type AgentLike,
  type ApprovalBridge,
} from '../src/engine/sessionManager.js';

/**
 * FakeAgent：可编程的 AgentLike。
 *   - send 时把 user+assistant 消息压进历史；
 *   - script 钩子允许测试在轮中触发审批 / 挂起 / 抛错 / 监听 abort。
 */
class FakeAgent implements AgentLike {
  history: unknown[] = [{ role: 'system', content: 'sys' }];
  approvals: ApprovalBridge | null = null;
  script: ((text: string, opts: Parameters<AgentLike['send']>[1]) => Promise<string>) | null = null;

  async send(text: string, opts: Parameters<AgentLike['send']>[1]): Promise<string> {
    this.history.push({ role: 'user', content: text });
    const reply = this.script ? await this.script(text, opts) : `echo:${text}`;
    this.history.push({ role: 'assistant', content: reply });
    opts.events?.onAssistantText?.({ text: reply, final: true });
    return reply;
  }
  exportHistory(): unknown[] {
    return structuredClone(this.history);
  }
  restoreHistory(messages: unknown[]): void {
    this.history = [
      { role: 'system', content: 'sys' },
      ...messages.filter((m) => (m as { role?: string }).role !== 'system'),
    ];
  }
}

let dir: string;
let store: SessionStore;
let events: EngineEvent[];
let agents: Map<string, FakeAgent>;
let mgr: SessionManager;

const factory: AgentFactory = (sessionId, approvals) => {
  const agent = new FakeAgent();
  agent.approvals = approvals;
  agents.set(sessionId, agent);
  return { agent, model: 'fake-model', provider: 'fake' };
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-mgr-'));
  store = new SessionStore(dir);
  events = [];
  agents = new Map();
  mgr = new SessionManager(store, factory, (e) => events.push(e));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const evKinds = (sessionId?: string) =>
  events
    .filter((e) => !sessionId || ('sessionId' in e && e.sessionId === sessionId))
    .map((e) => e.kind);

describe('SessionManager', () => {
  it('requires a current explicit API selection for legacy sessions, preserves historical models, and records the actual route per new message', async () => {
    let runtime = { kind: 'api' as const, id: 'a'.repeat(64), provider: 'api-a', model: 'model-a' };
    const make: AgentFactory = (...args) => ({ ...factory(...args), model: runtime.model, provider: runtime.provider, runtime });
    const manager = new SessionManager(store, make, e => events.push(e), '', () => runtime);
    store.create({ id: 'old-cli', title: 'Old', createdAt: '2026-01-01', model: 'old-cli-model', provider: 'retired-cli' });
    const oldMessages = [{ role: 'user', content: 'before' }, { role: 'assistant', content: 'old response' }];
    store.appendMessages('old-cli', oldMessages);
    const file = path.join(dir, 'old-cli.jsonl'), before = fs.readFileSync(file);
    const initial = manager.resume('old-cli');
    expect(initial.meta.runtimeSelection?.available).toEqual(runtime);
    await expect(manager.send('old-cli', 'blocked')).rejects.toThrow('明确选择');
    expect(() => manager.selectRuntime('old-cli', runtime.id, 'stale')).toThrow('会话已变化');
    expect(() => manager.selectRuntime('old-cli', 'b'.repeat(64), initial.meta.runtimeSelection!.revision)).toThrow('配置已变化');
    expect(fs.readFileSync(file)).toEqual(before); expect(agents.size).toBe(0);
    expect(manager.selectRuntime('old-cli', runtime.id, initial.meta.runtimeSelection!.revision).meta.runtimeSelection).toBeUndefined();
    expect(await manager.send('old-cli', 'new question')).toEqual({ error: undefined });
    expect(store.load('old-cli')?.meta).toMatchObject({ model: 'old-cli-model', provider: 'retired-cli', runtime });
    expect(store.load('old-cli')?.messages.slice(0, 2)).toEqual(oldMessages);
    expect(store.load('old-cli')?.messages.slice(2)).toEqual([
      { role: 'user', content: 'new question', runtime }, { role: 'assistant', content: 'echo:new question', runtime },
    ]);
    const restarted = new SessionManager(store, make, e => events.push(e), '', () => runtime);
    expect(restarted.resume('old-cli').meta.runtimeSelection).toBeUndefined();
    runtime = { kind: 'api', id: 'b'.repeat(64), provider: 'api-b', model: 'model-b' };
    await expect(restarted.send('old-cli', 'not consented')).rejects.toThrow('明确选择');
    const changed = restarted.resume('old-cli').meta.runtimeSelection!;
    restarted.selectRuntime('old-cli', runtime.id, changed.revision);
    await restarted.send('old-cli', 'second model');
    expect((store.load('old-cli')!.messages[3] as { runtime: unknown }).runtime).toMatchObject({ model: 'model-a' });
    expect((store.load('old-cli')!.messages.at(-1) as { runtime: unknown }).runtime).toMatchObject({ model: 'model-b' });
    const beforeRead = fs.readFileSync(file);
    const display = new SessionManager(store, make, () => {}, '', () => runtime).resume('old-cli').display;
    expect(display.filter(item => item.role === 'assistant')).toEqual([
      { role: 'assistant', text: 'old response' },
      { role: 'assistant', text: 'echo:new question', runtime: { kind: 'api', id: 'a'.repeat(64), provider: 'api-a', model: 'model-a' } },
      { role: 'assistant', text: 'echo:second model', runtime },
    ]);
    expect(events.filter(event => event.kind === 'session.assistantText')).toMatchObject([
      { runtime: { provider: 'api-a', model: 'model-a' } },
      { runtime: { provider: 'api-b', model: 'model-b' } },
    ]);
    expect(fs.readFileSync(file)).toEqual(beforeRead);
  });

  it('shows the same route in live replies, unsaved history and persisted history without relabeling old messages', async () => {
    const runtime = { kind: 'api' as const, id: 'd'.repeat(64), provider: 'configured', model: 'requested-model' };
    const manager = new SessionManager(store, (...args) => ({ ...factory(...args), runtime }), e => events.push(e), '', () => runtime);
    const meta = manager.create(); const agent = agents.get(meta.id)!;
    let finish!: () => void;
    agent.script = async (_text, options) => {
      agent.history.push({ role: 'assistant', content: 'intermediate reply' });
      options.events?.onAssistantText?.({ text: 'intermediate reply', final: false });
      await new Promise<void>(resolve => { finish = resolve; });
      return 'final reply';
    };
    const turn = manager.send(meta.id, 'hello');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const beforeRead = fs.readFileSync(path.join(dir, `${meta.id}.jsonl`));
    expect(manager.resume(meta.id).display.at(-1)).toEqual({ role: 'assistant', text: 'intermediate reply', runtime });
    expect(fs.readFileSync(path.join(dir, `${meta.id}.jsonl`))).toEqual(beforeRead);
    finish(); await turn;
    expect(events.filter(event => event.kind === 'session.assistantText')).toMatchObject([
      { text: 'intermediate reply', final: false, runtime }, { text: 'final reply', final: true, runtime },
    ]);
    expect(manager.resume(meta.id).display.filter(item => item.role === 'assistant')).toEqual([
      { role: 'assistant', text: 'intermediate reply', runtime }, { role: 'assistant', text: 'final reply', runtime },
    ]);
  });

  it('projects only valid recorded model fields and does not infer missing assistant metadata', () => {
    const runtime = { kind: 'api', id: 'e'.repeat(64), provider: 'service', model: 'model' };
    const input = [
      { role: 'user', content: 'question', runtime },
      { role: 'assistant', content: 'legacy' },
      { role: 'assistant', content: 'recorded', runtime: { ...runtime, apiKey: 'must-not-leak', baseURL: 'private-endpoint' } },
      { role: 'assistant', content: 'malformed', runtime: { ...runtime, id: 'invalid' } },
    ];
    const before = structuredClone(input);
    expect(deriveDisplay(input).filter(item => item.role === 'assistant')).toEqual([
      { role: 'assistant', text: 'legacy' }, { role: 'assistant', text: 'recorded', runtime },
      { role: 'assistant', text: 'malformed' },
    ]);
    expect(input).toEqual(before);
  });

  it('does not change history when API selection is unavailable, initialization fails or the file changes during restore', () => {
    const runtime = { kind: 'api' as const, id: 'c'.repeat(64), provider: 'api', model: 'model' };
    store.create({ id: 'legacy', title: 'Old', createdAt: '2026-01-01', model: 'old' });
    const file = path.join(dir, 'legacy.jsonl'), original = fs.readFileSync(file);
    const revision = store.load('legacy')!.revision;
    const unavailable = new SessionManager(store, factory, () => {}, '', () => undefined);
    expect(() => unavailable.selectRuntime('legacy', runtime.id, revision)).toThrow('配置已变化');
    const broken = new SessionManager(store, () => { throw new Error('initialization failed'); }, () => {}, '', () => runtime);
    expect(() => broken.selectRuntime('legacy', runtime.id, revision)).toThrow('initialization failed');
    expect(fs.readFileSync(file)).toEqual(original);
    const manager = new SessionManager(store, (...args) => {
      const made = factory(...args);
      made.agent.restoreHistory = () => { store.appendMessages('legacy', [{ role: 'user', content: 'concurrent change' }]); };
      return { ...made, runtime };
    }, () => {}, '', () => runtime);
    expect(() => manager.selectRuntime('legacy', runtime.id, revision)).toThrow();
    expect(store.load('legacy')?.meta.runtime).toBeUndefined();
    expect(store.load('legacy')?.messages).toEqual([{ role: 'user', content: 'concurrent change' }]);
    fs.writeFileSync(file, '{"type":"meta","v":99,"id":"legacy","title":"Old","createdAt":"2026","model":"old"}\n');
    expect(() => manager.selectRuntime('legacy', runtime.id, store.load('legacy')!.revision)).toThrow('只读');
  });

  it('MCP approvals reject standing grants and release the slot on caller cancellation', async () => {
    const meta = mgr.create(); const agent = agents.get(meta.id)!;
    const controller = new AbortController(); const answers: string[] = [];
    agent.script = async () => {
      answers.push(await agent.approvals!.request('mcp', 'service / tool', '{"a":1}', controller.signal));
      answers.push(await agent.approvals!.request('mcp', 'service / tool', '{"a":2}'));
      return 'done';
    };
    const turn = mgr.send(meta.id, 'use MCP');
    await vi.waitFor(() => expect(events.filter(event => event.kind === 'session.approvalRequest')).toHaveLength(1));
    const first = events.find(event => event.kind === 'session.approvalRequest')! as Extract<EngineEvent, { kind: 'session.approvalRequest' }>;
    expect(first.approvalKind).toBe('mcp');
    expect(await agent.approvals!.request('mcp', 'overlap', '{}')).toBe('no');
    controller.abort();
    await vi.waitFor(() => expect(events.filter(event => event.kind === 'session.approvalRequest')).toHaveLength(2));
    expect(() => mgr.answerApproval(first.approvalId, 'yes')).toThrow('no pending approval');
    const second = events.filter(event => event.kind === 'session.approvalRequest')[1] as typeof first;
    mgr.answerApproval(second.approvalId, 'always'); await turn;
    expect(answers).toEqual(['no', 'no']);
    expect(events.filter(event => event.kind === 'session.approvalSettled').map(event => (event as any).answer)).toEqual(['no', 'no']);
  });

  it('unattended command consent does not authorize MCP tools', async () => {
    const meta = mgr.create(undefined, { autoApprove: true, origin: 'scheduled' });
    const agent = agents.get(meta.id)!; const answers: string[] = [];
    agent.script = async () => {
      answers.push(await agent.approvals!.request('mcp', 'remote', '{}'));
      answers.push(await agent.approvals!.request('exec', 'existing-command', 'args'));
      return 'done';
    };
    await mgr.send(meta.id, 'scheduled'); expect(answers).toEqual(['no', 'always']);
    expect(events.filter(event => event.kind === 'session.approvalRequest')).toEqual([]);
  });

  it('scheduled output context survives resume while legacy review flags never reach the runtime', async () => {
    const seen: unknown[] = [];
    const scheduledOutput = { taskId: 'daily', subpath: '日报' };
    const make: AgentFactory = (id, approvals, origin, output) => {
      seen.push({ origin, output });
      return factory(id, approvals, origin, output);
    };
    const first = new SessionManager(store, make, () => {});
    const result = await first.runScheduled('生成日报', '日报', { scheduledOutput, review: true });
    expect(store.load(result.sessionId)?.meta.scheduledOutput).toEqual(scheduledOutput);
    expect(store.load(result.sessionId)?.meta.reviewMode).toBeUndefined();
    const next = new SessionManager(store, make, () => {});
    next.resume(result.sessionId);
    await next.send(result.sessionId, '继续');
    expect(seen).toEqual([
      { origin: 'scheduled', output: scheduledOutput },
      { origin: 'interactive', output: scheduledOutput },
    ]);
    expect(artifactPath('write_file', { path: 'output/2026-09-04.md' }, '/wiki/output', scheduledOutput))
      .toBe('/wiki/output/日报/2026-09-04.md');
  });

  it('reads old reviewed sessions without rewriting bytes and continues with one ordinary agent', async () => {
    const meta = { id: 'legacy-review', title: '旧审稿会话', createdAt: '2026-01-01', model: 'old', reviewMode: true };
    store.create(meta); store.appendMessages(meta.id, [{ role: 'user', content: 'old question' }, { role: 'assistant', content: 'reviewed result' }]);
    const file = path.join(dir, `${meta.id}.jsonl`), original = fs.readFileSync(file);
    expect(mgr.resume(meta.id)).toMatchObject({ meta: { reviewMode: true }, display: expect.arrayContaining([
      { role: 'assistant', text: 'reviewed result' },
    ]) });
    expect(agents.size).toBe(0); expect(fs.readFileSync(file)).toEqual(original);
    expect(await mgr.send(meta.id, 'new question')).toEqual({ error: undefined });
    expect(agents.size).toBe(1);
    expect(store.load(meta.id)?.meta.reviewMode).toBe(true);
    expect(fs.readFileSync(file).subarray(0, original.length)).toEqual(original);
  });

  it('rejects new automatic review sessions without creating files or agents', () => {
    expect(() => mgr.create(undefined, { reviewMode: true })).toThrow('自动审稿已移除');
    expect(agents.size).toBe(0); expect(store.list()).toEqual([]);
  });

  it('create → send → 历史落盘；首条消息定标题', async () => {
    const meta = mgr.create();
    await mgr.send(meta.id, '把上周的 RAG 剪藏整理成大纲');
    const stored = store.load(meta.id)!;
    expect(stored.meta.title).toBe('把上周的 RAG 剪藏整理成大纲');
    // 只持久化对话本体：system prompt 由 Agent 配置自持，恢复时重建，不落盘
    expect(stored.messages.map((m) => (m as { role: string }).role)).toEqual(['user', 'assistant']);
    expect(evKinds(meta.id)).toEqual([
      'session.busy',
      'session.assistantText',
      'session.busy',
      'session.turnDone',
    ]);
  });

  it('恢复：restoreHistory 注入 + display 回放（含 tool 卡片）', async () => {
    const meta = mgr.create();
    const agent = agents.get(meta.id)!;
    agent.script = async () => {
      agent.history.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'wiki_query', arguments: '{"q":"x"}' } },
        ],
      });
      agent.history.push({ role: 'tool', tool_call_id: 'c1', content: '{"hits":1}' });
      return '查到了';
    };
    await mgr.send(meta.id, '查一下');

    // 模拟重启：新 manager / 新 store 实例
    const mgr2 = new SessionManager(new SessionStore(dir), factory, (e) => events.push(e));
    const { meta: m2, display } = mgr2.resume(meta.id);
    expect(m2.title).toBe('查一下');
    const roles = display.map((d) => d.role);
    expect(roles).toContain('user');
    expect(roles).toContain('tool');
    expect(roles).toContain('assistant');
    const tool = display.find((d) => d.role === 'tool') as { name: string };
    expect(tool.name).toBe('wiki_query');
    // 恢复后的 agent 拿到了完整历史
    const restored = agents.get(meta.id)!;
    expect(restored.history.length).toBeGreaterThan(3);
  });

  it('两个会话并行 send 互不阻塞；同会话并发被拒', async () => {
    const a = mgr.create();
    const b = mgr.create();
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    agents.get(a.id)!.script = async () => {
      await gateA;
      return 'A done';
    };

    const pa = mgr.send(a.id, 'slow');
    // A 还挂着，B 能完整跑完
    await mgr.send(b.id, 'fast');
    expect(evKinds(b.id)).toContain('session.turnDone');
    // 同会话并发：拒绝
    await expect(mgr.send(a.id, 'again')).rejects.toThrow(/busy/);
    releaseA();
    await pa;
    expect(evKinds(a.id)).toContain('session.turnDone');
  });

  it('审批路由：approvalRequest 事件 → answerApproval 按 id 回执到正确会话', async () => {
    const a = mgr.create();
    const agent = agents.get(a.id)!;
    let answer: string | null = null;
    agent.script = async () => {
      answer = await agent.approvals!.request('exec', 'weread', 'weread sync');
      return `approval=${answer}`;
    };
    const p = mgr.send(a.id, '写入');
    // 等审批事件冒出来
    await new Promise((r) => setTimeout(r, 0));
    const req = events.find((e) => e.kind === 'session.approvalRequest') as Extract<
      EngineEvent,
      { kind: 'session.approvalRequest' }
    >;
    expect(req.sessionId).toBe(a.id);
    expect(req.approvalKind).toBe('exec');
    mgr.answerApproval(req.approvalId, 'always');
    await p;
    expect(answer).toBe('always');
    expect(events.some((e) => e.kind === 'session.approvalSettled')).toBe(true);
    // 未知 id 抛错
    expect(() => mgr.answerApproval('nope', 'yes')).toThrow(/no pending approval/);
  });

  it('abort 只杀目标会话；轮内未决审批被默认拒绝', async () => {
    const a = mgr.create();
    const agent = agents.get(a.id)!;
    let sawAbort = false;
    let approvalAnswer: string | null = null;
    agent.script = (_text, opts) =>
      new Promise((resolve) => {
        opts.signal?.addEventListener('abort', () => {
          sawAbort = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          // FakeAgent.send 的 catch 不存在——直接 reject 模拟真 agent 行为
          resolveWith(err);
        });
        // 轮中发起审批但永远没人答
        void agent.approvals!.request('exec', 'weread', 'weread sync').then((ans) => {
          approvalAnswer = ans;
        });
        const resolveWith = (err: Error) => resolve(Promise.reject(err) as never);
      });
    const p = mgr.send(a.id, 'long');
    await new Promise((r) => setTimeout(r, 0));
    mgr.abort(a.id);
    await p; // send 内部吞掉 AbortError → turnDone(error='cancelled')
    expect(sawAbort).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(approvalAnswer).toBe('no');
    const done = events.find((e) => e.kind === 'session.turnDone') as Extract<
      EngineEvent,
      { kind: 'session.turnDone' }
    >;
    expect(done.error).toBe('cancelled');
  });

  it('list 合并落盘会话与 live 状态（busy / pendingApproval 角标）', async () => {
    const a = mgr.create();
    const agent = agents.get(a.id)!;
    agent.script = async () => {
      void agent.approvals!.request('exec', 'x', 'y');
      await new Promise(() => {}); // 永挂，保持 busy
      return '';
    };
    void mgr.send(a.id, 'hang');
    await new Promise((r) => setTimeout(r, 0));
    const item = mgr.list().find((s) => s.id === a.id)!;
    expect(item.busy).toBe(true);
    expect(item.pendingApprovalId).toBeTruthy();
  });

  it('rename 同步 live meta 与落盘 meta；空标题拒绝', async () => {
    const a = mgr.create();
    await mgr.send(a.id, 'hello');
    mgr.rename(a.id, '  我的 RAG 研究  ');
    expect(mgr.list().find((s) => s.id === a.id)!.title).toBe('我的 RAG 研究');
    expect(store.load(a.id)!.meta.title).toBe('我的 RAG 研究');
    expect(() => mgr.rename(a.id, '   ')).toThrow(/empty/);
  });

  it('deriveDisplay 跳过 system，tool 结果按 call id 归位', () => {
    const display = deriveDisplay([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c9', type: 'function', function: { name: 'wiki_get', arguments: '{"id":"a"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c9', content: 'entry body' },
      { role: 'assistant', content: 'done' },
    ]);
    expect(display).toEqual([
      { role: 'user', text: 'q' },
      { role: 'tool', name: 'wiki_get', argsPreview: '{"id":"a"}', resultPreview: 'entry body' },
      { role: 'assistant', text: 'done' },
    ]);
  });

  it('extractWikiRefs：get/query 计入引用；list/grep 批量候选归浏览', () => {
    const messages = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'g1', type: 'function', function: { name: 'wiki_get', arguments: '{}' } },
          { id: 'q1', type: 'function', function: { name: 'wiki_query', arguments: '{}' } },
          { id: 'l1', type: 'function', function: { name: 'wiki_list', arguments: '{}' } },
          { id: 'gr1', type: 'function', function: { name: 'wiki_grep', arguments: '{}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'g1',
        content: JSON.stringify({ ok: true, entry: { id: 'got', title: 'Got' } }),
      },
      {
        role: 'tool',
        tool_call_id: 'q1',
        content: JSON.stringify({ ok: true, references: [{ id: 'queried', title: 'Q' }] }),
      },
      {
        role: 'tool',
        tool_call_id: 'l1',
        content: JSON.stringify({
          ok: true,
          items: Array.from({ length: 50 }, (_, i) => ({ id: `listed-${i}`, title: `L${i}` })),
        }),
      },
      {
        role: 'tool',
        tool_call_id: 'gr1',
        // grep 命中也是批量候选，不该撑大「引用」
        content: JSON.stringify({
          ok: true,
          items: Array.from({ length: 30 }, (_, i) => ({ id: `grepped-${i}`, title: `G${i}` })),
        }),
      },
    ];
    const { cited, browsed } = extractWikiRefs(messages);
    expect(cited.map((r) => r.id).sort()).toEqual(['got', 'queried']); // 仅定向取用
    expect(browsed).toHaveLength(80); // 50 list + 30 grep
    expect(browsed.every((b) => b.id.startsWith('listed-') || b.id.startsWith('grepped-'))).toBe(
      true,
    );
  });

  it('restores source-task citations separately from Wiki ids and retains physical duplicate Wiki paths', () => {
    const call = (id: string, name: string) => ({ id, type: 'function', function: { name, arguments: '{}' } });
    const result = (id: string, value: object) => ({ role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: true, ...value }) });
    const source = { source_job_id: 'same', title: '原文资料', collection: 'work' };
    const messages = [
      { role: 'assistant', tool_calls: [call('list', 'wiki_list'), call('read', 'wiki_read_source'), call('get', 'wiki_get'), call('query', 'wiki_query')] },
      result('list', { items: [source] }), result('read', source),
      result('get', { entry: { id: 'same', title: '真实 Wiki', collection: 'work', wikiPath: 'work/same.md' } }),
      result('query', { references: [{ id: 'same', title: '同名 Wiki', collection: 'other', wikiPath: 'other/same.md' }] }),
    ];
    const restored = extractWikiRefs(JSON.parse(JSON.stringify(messages)));
    expect(restored.browsed).toEqual([]);
    expect(restored.cited).toEqual([
      { id: 'same', sourceJobId: 'same', title: '原文资料', collection: 'work' },
      { id: 'same', wikiPath: 'work/same.md', title: '真实 Wiki', collection: 'work' },
      { id: 'same', wikiPath: 'other/same.md', title: '同名 Wiki', collection: 'other' },
    ]);
    const replay = deriveDisplay([...messages, { role: 'assistant', content: 'Based on these sources.' }]);
    expect(replay.at(-1)).toEqual({ role: 'assistant', text: 'Based on these sources.', refs: restored.cited });
  });

  it('persists distinct excerpts/versions, supersedes generic cards, and removes browsed duplicates', () => {
    const anchor = { version: 1, revision: 'a'.repeat(64), start: 2, end: 7, quote: 'quote', page: 3 };
    const source = { source_job_id: 'job', title: 'Source', collection: 'work' };
    const results = [
      ['wiki_list', { items: [source] }], ['wiki_read_source', source],
      ['wiki_read_source', { ...source, source_anchor: anchor }],
      ['wiki_read_source', { ...source, source_anchor: anchor }],
      ['wiki_read_source', { ...source, source_anchor: { ...anchor, start: 20, end: 25 } }],
      ['wiki_read_source', { ...source, source_anchor: { ...anchor, revision: 'b'.repeat(64) } }],
      ['wiki_read_source', source],
    ] as const;
    const messages = results.flatMap(([name, result], i) => [
      { role: 'assistant', tool_calls: [{ id: `${i}`, type: 'function', function: { name, arguments: '{}' } }] },
      { role: 'tool', tool_call_id: `${i}`, content: JSON.stringify({ ok: true, ...result }) },
    ]);
    const restored = extractWikiRefs(JSON.parse(JSON.stringify(messages)));
    expect(restored.browsed).toEqual([]); expect(restored.cited).toHaveLength(3);
    expect(restored.cited[0].sourceAnchor).toEqual(anchor);
    expect(restored.cited[1].sourceAnchor?.start).toBe(20);
    expect(restored.cited[2].sourceAnchor?.revision).toBe('b'.repeat(64));
    expect(deriveDisplay([...messages, { role: 'assistant', content: '回答' }]).at(-1))
      .toEqual({ role: 'assistant', text: '回答', refs: restored.cited });
  });

  it('degrades malformed or unsupported anchors to normal document references', () => {
    for (const source_anchor of [{ version: 99 }, { version: 1, revision: 'a'.repeat(64), start: -1, end: 4, quote: 'quote' }]) {
      const refs = extractWikiRefs([
        { role: 'assistant', tool_calls: [{ id: 'r', function: { name: 'wiki_read_source' } }] },
        { role: 'tool', tool_call_id: 'r', content: JSON.stringify({ ok: true, id: 'old', title: 'Old', source_anchor }) },
      ]);
      expect(refs.cited).toEqual([{ id: 'old', title: 'Old', collection: undefined }]);
    }
  });
});

describe('artifactPath', () => {
  it('prefers the actual collision-safe result over requested paths and rejects unsuccessful receipts', () => {
    expect(artifactPath('write_file', { path: 'report.md' }, '/wiki/output', undefined,
      { ok: true, path: '/wiki/output/report-2.md' })).toBe('/wiki/output/report-2.md');
    expect(artifactPath('write_file', { path: 'report.md' }, '/wiki/output', undefined,
      { ok: false, path: '/wiki/output/report.md' })).toBeNull();
    expect(artifactPath('write_file', { path: 'report.md' }, '/wiki/output', undefined,
      { ok: true, path: 'relative.md' })).toBeNull();
  });
  const OUT = '/wiki/output';

  it('resolves core write_file relative path against outputDir', () => {
    expect(artifactPath('write_file', { path: 'report.html', content: '…' }, OUT)).toBe(
      '/wiki/output/report.html',
    );
    expect(artifactPath('write_file', { path: 'books/三体.md' }, OUT)).toBe(
      '/wiki/output/books/三体.md',
    );
  });

  it('passes through claude-code Write/Edit absolute file_path', () => {
    expect(artifactPath('Write', { file_path: '/wiki/output/x.html' }, OUT)).toBe(
      '/wiki/output/x.html',
    );
    expect(artifactPath('Edit', { file_path: '/wiki/output/x.html' }, OUT)).toBe(
      '/wiki/output/x.html',
    );
  });

  it('honours an absolute write_file path as-is', () => {
    expect(artifactPath('write_file', { path: '/abs/y.md' }, OUT)).toBe('/abs/y.md');
  });

  it('returns null for non-write tools and missing/empty paths', () => {
    expect(artifactPath('wiki_query', { query: 'x' }, OUT)).toBeNull();
    expect(artifactPath('write_file', {}, OUT)).toBeNull();
    expect(artifactPath('Write', { file_path: '  ' }, OUT)).toBeNull();
  });

  it('returns null for a relative path when outputDir is unknown', () => {
    expect(artifactPath('write_file', { path: 'report.html' }, '')).toBeNull();
  });
});


describe('scheduled execution receipt and cancellation', () => {
  it('persists the session association before execution and cancels a pending approval promptly', async () => {
    const ac = new AbortController();
    let sessionId = '';
    let answer = '';
    const result = mgr.runScheduled('run', 'Scheduled', {
      requireApproval: true, signal: ac.signal,
      onSession: id => {
        sessionId = id;
        expect(store.load(id)).not.toBeNull();
        agents.get(id)!.script = async () => {
          answer = await agents.get(id)!.approvals!.request('exec', 'test', 'read');
          return 'late successful response';
        };
      },
    });
    expect(events.some(event => event.kind === 'session.approvalRequest')).toBe(true);
    const resumed = mgr.resume(sessionId);
    expect(resumed.pendingApproval).toMatchObject({ kind: 'exec', path: 'test', preview: 'read' });
    expect(resumed.display).toContainEqual({ role: 'user', text: 'run' });
    ac.abort();
    const outcome = await result;
    expect(answer).toBe('no');
    expect(outcome).toMatchObject({ sessionId, status: 'failed', error: 'cancelled' });
    expect(mgr.list().find(session => session.id === sessionId)?.busy).toBe(false);
  });
  it('does not dispatch a model turn if cancellation occurs while recording its session receipt', async () => {
    const ac = new AbortController();
    let calls = 0;
    const outcome = await mgr.runScheduled('run', 'Scheduled', {
      signal: ac.signal, onSession: id => {
        agents.get(id)!.script = async () => { calls++; return 'must not run'; };
        ac.abort();
      },
    });
    expect(calls).toBe(0);
    expect(outcome.status).toBe('failed');
  });
  it('never reports success when the completed conversation could not be persisted', async () => {
    const spy = vi.spyOn(store, 'appendMessages').mockImplementation(() => { throw new Error('disk full'); });
    try {
      const outcome = await mgr.runScheduled('run', 'Scheduled');
      expect(outcome.status).toBe('failed');
      expect(outcome.error).toContain('persist failed');
    } finally { spy.mockRestore(); }
  });
});

describe('host drain', () => {
  it('closes admission, aborts active turns and waits for persistence even when an adapter returns late', async () => {
    const meta = mgr.create();
    let finish!: (reply: string) => void;
    let signal: AbortSignal | undefined;
    agents.get(meta.id)!.script = async (_text, opts) => {
      signal = opts.signal;
      return new Promise(resolve => { finish = resolve; });
    };
    const turn = mgr.send(meta.id, 'do work');
    let drained = false;
    const draining = mgr.drain().then(() => { drained = true; });
    expect(mgr.drain()).toBe(mgr.drain());
    expect(signal?.aborted).toBe(true);
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(() => mgr.create()).toThrow('stopping');
    await expect(mgr.send(meta.id, 'must not start')).rejects.toThrow('stopping');
    finish('late result retained for inspection');
    expect(await turn).toEqual({ error: 'cancelled' });
    await draining;
    expect(store.load(meta.id)?.messages).toContainEqual({ role: 'assistant', content: 'late result retained for inspection' });
    expect(events).toContainEqual({ kind: 'session.turnDone', sessionId: meta.id, error: 'cancelled' });
    expect(mgr.list()[0].busy).toBe(false);
  });

  it('settles pending approval without waiting for a UI response', async () => {
    const meta = mgr.create();
    const agent = agents.get(meta.id)!;
    let answer: unknown;
    agent.script = async () => {
      answer = await agent.approvals!.request('exec', 'command', 'preview');
      return 'stopped';
    };
    const turn = mgr.send(meta.id, 'request approval');
    await mgr.drain();
    expect(answer).toBe('no');
    expect(await turn).toEqual({ error: 'cancelled' });
    expect(mgr.list()[0].pendingApprovalId).toBeUndefined();
  });

  it('does not acknowledge clean drain when conversation persistence failed', async () => {
    const meta = mgr.create();
    vi.spyOn(store, 'appendMessages').mockImplementation(() => { throw new Error('disk full'); });
    await mgr.send(meta.id, 'cannot persist');
    await expect(mgr.drain()).rejects.toThrow('disk full');
  });
});

describe('legacy conversation preservation', () => {
  it('opening history never constructs a runtime and keeps unknown records byte-for-byte', () => {
    const meta = { id: 'legacy', title: 'old', createdAt: '2026-01-01T00:00:00Z', model: 'old-model' };
    store.create(meta);
    store.appendMessages(meta.id, [null, { role: 'future', content: 'opaque' }, { role: 'user', content: 'read without provider' }]);
    const before = fs.readFileSync(path.join(dir, 'legacy.jsonl'));
    const make = vi.fn(() => { throw new Error('provider unavailable'); });
    const reader = new SessionManager(store, make, () => {});
    const resumed = reader.resume(meta.id);
    expect(resumed.display).toContainEqual({ role: 'user', text: 'read without provider' });
    expect(resumed.meta.warnings).toHaveLength(2);
    expect(make).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, 'legacy.jsonl'))).toEqual(before);
  });

  it('continuing a legacy session preserves unknown original messages and appends only the new turn', async () => {
    store.create({ id: 'legacy', title: 'old', createdAt: '2026-01-01T00:00:00Z', model: 'old-model' });
    store.appendMessages('legacy', [{ role: 'future', opaque: true }, { role: 'user', content: 'old user' }]);
    const before = fs.readFileSync(path.join(dir, 'legacy.jsonl'));
    await mgr.send('legacy', 'new user');
    expect(fs.readFileSync(path.join(dir, 'legacy.jsonl')).subarray(0, before.length)).toEqual(before);
    expect(store.load('legacy')!.messages).toEqual([
      { role: 'future', opaque: true }, { role: 'user', content: 'old user' },
      { role: 'user', content: 'new user' }, { role: 'assistant', content: 'echo:new user' },
    ]);
  });

  it('does not accept a turn on corrupt history or a duplicate turn while busy', async () => {
    fs.writeFileSync(path.join(dir, 'bad.jsonl'), 'broken\n{"type":"msg","m":{"role":"user","content":"recoverable"}}\n');
    expect(mgr.resume('bad')).toMatchObject({ meta: { readOnly: true }, display: [{ role: 'user', text: 'recoverable' }] });
    expect(() => mgr.startTurn('bad', 'do not run')).toThrow();
    expect(agents.size).toBe(0);
    const task = mgr.create();
    let finish!: (reply: string) => void;
    agents.get(task.id)!.script = () => new Promise(resolve => { finish = resolve; });
    const running = mgr.send(task.id, 'first');
    expect(() => mgr.startTurn(task.id, 'second')).toThrow('busy');
    expect(() => mgr.delete(task.id)).toThrow('busy');
    finish('done');
    await running;
    expect(store.load(task.id)!.messages).toHaveLength(2);
  });
});

it('historical viewing tolerates unknown payloads and renders text blocks without normalizing storage', () => {
  expect(() => deriveDisplay([null, 4, [], { role: 'assistant', tool_calls: [null, 1, { id: 'bad', function: { name: 3, arguments: {} } }] }])).not.toThrow();
  expect(deriveDisplay([{ role: 'user', content: [{ type: 'text', text: 'old image question' }, { type: 'image_url', image_url: { url: 'data:opaque' } }] }]))
    .toEqual([{ role: 'user', text: 'old image question\n[图片]' }]);
});


it.each(['wikiPaths', 'sourceJobIds'] as const)('forwards a %s-only selection and does not persist it into the next turn', async kind => {
  const session = mgr.create(), seen: unknown[] = [];
  agents.get(session.id)!.script = async (_text, options) => { seen.push(options.scope); return 'done'; };
  const scope = { collections: [], folders: [], entryIds: [], [kind]: [kind === 'wikiPaths' ? 'work/file.md' : 'source-job'] };
  await mgr.send(session.id, 'selected', scope); await mgr.send(session.id, 'next');
  expect(seen).toEqual([scope, undefined]);
});
