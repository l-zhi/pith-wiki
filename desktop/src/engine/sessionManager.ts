import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { noTelemetry, type Telemetry } from '@core/telemetry.js';
import { MAX_CHAT_IMAGES, readChatImagePart, type ChatImage } from '@core/llm/chatImages.js';
import { parseSourceAnchor } from '@core/wiki/sourceAnchor.js';
import { SourceAccessDeniedError, type SessionSourceAccess, type SourceReference } from '@core/wiki/sourceAccess.js';
import { sessionSourceReferences, sessionWrittenFiles } from './sessionSourceAccess.js';
import type {
  DisplayItem,
  EngineEvent,
  EntryRefDTO,
  ScopeDTO,
  SessionMeta,
  SessionResumeDTO,
  SessionRuntime,
} from '../shared/protocol.js';
import type { RunOrigin, OutputFingerprint } from '@core/tools/index.js';
import { scheduledOutputPath, type ScheduledOutputContext } from '@core/schedule/output.js';
import { sessionRuntime, type SessionStore } from './sessionStore.js';

/**
 * SessionManager —— 会话生命周期（深模块）。
 *
 * 职责（ADR-0006）：
 *   - 每会话一个 Agent 实例：独立历史 / 工具队列 / AbortController，多会话并行。
 *   - 持久化：每轮结束把 agent 导出历史的增量 append 进 SessionStore；
 *     安全阻断回滚（历史变短）时整文件重写。
 *   - 审批路由：工具层的审批请求 → approvalId 标记的事件，answer 按 id 回执；
 *     审批记忆在 Agent 的 ToolContext 里（会话级），重启/恢复后自然清空。
 *   - 恢复：load 历史 → 新 Agent.restoreHistory → 派生 DisplayItem 回放给 UI。
 *
 * Agent 通过 AgentFactory 注入（engine 入口闭包真实依赖；测试给 fake），
 * 本模块不 import LLM / Electron。
 */

export interface AgentLike {
  send(
    text: string,
    opts: {
      signal?: AbortSignal;
      scope?: ScopeDTO;
      images?: ChatImage[];
      events?: {
        onThinking?: (e: { text: string; source: string }) => void;
        onAssistantText?: (e: { text: string; final: boolean }) => void;
        onToolRound?: (e: { name: string; args: unknown; ok: boolean; preview: string; result?: unknown }) => void;
        onUsage?: (d: { inputTokens: number; outputTokens: number }) => void;
      };
    },
  ): Promise<string>;
  exportHistory(): unknown[];
  restoreHistory(messages: unknown[]): void;
  reset?(): void;
  snapshot?(): string;
}

export interface ApprovalBridge {
  /** SessionManager 提供给 AgentFactory 的审批通道（工具层回调 → UI 事件）。 */
  request(kind: 'exec' | 'mcp', path: string, preview: string, signal?: AbortSignal): Promise<'yes' | 'no' | 'always'>;
}

export interface MadeAgent {
  agent: AgentLike;
  model: string;
  provider?: string;
  runtime?: SessionRuntime;
}

export type AgentFactory = (
  sessionId: string,
  approvals: ApprovalBridge,
  origin: RunOrigin,
  scheduledOutput?: ScheduledOutputContext,
) => MadeAgent;

interface Live {
  agent: AgentLike;
  meta: { id: string; title: string; createdAt: string; model: string; provider?: string; reviewMode?: boolean; scheduledOutput?: ScheduledOutputContext; runtime?: SessionRuntime };
  busy: boolean;
  abort: AbortController | null;
  pendingApproval: {
    id: string;
    kind: 'exec' | 'mcp';
    path: string;
    preview: string;
    resolve: (a: 'yes' | 'no' | 'always') => void;
  } | null;
  waitForApproval?: <T>(wait: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  persistedLen: number;
  revision: string;
}

const NEW_TITLE = 'New chat';

/** 定时任务单轮的整体超时兜底（含多轮工具调用）。超时 → abort，记 failed，绝不永久挂起。 */
const SCHEDULED_TURN_TIMEOUT_MS = 10 * 60 * 1000;

export class SessionManager {
  private live = new Map<string, Live>();
  private approvalSeq = 0;
  private stopping = false;
  private activeTurns = new Set<Promise<{ error?: string }>>();
  private drainPromise: Promise<void> | null = null;
  private persistFailures = new Map<string, string>();
  private restrictedDisplays = new Set<string>();
  hasActiveTurns(): boolean { return this.activeTurns.size > 0; }

  /** Close admission before aborting, then wait for history persistence and terminal events. */
  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.stopping = true;
    for (const id of this.live.keys()) this.abort(id);
    this.drainPromise = Promise.allSettled([...this.activeTurns]).then(results => {
      const failed = results.find(result => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      if (this.persistFailures.size) throw new Error([...this.persistFailures.values()].join('; '));
    });
    return this.drainPromise;
  }

  constructor(
    private readonly store: SessionStore,
    private readonly makeAgent: AgentFactory,
    private readonly emit: (evt: EngineEvent) => void,
    /** agent 写文件的落点根目录（<wikiRoot>/output）——用于把 write_file 的相对路径还原成绝对路径。 */
    private readonly outputDir: string = '',
    private readonly currentRuntime?: () => SessionRuntime | undefined,
    private readonly telemetry: Telemetry = noTelemetry,
    private readonly assertHistoryAccess?: (history: () => unknown[], sessionId?: string) => void,
  ) {}

  /** Access is a read projection. Never rewrite the stored audit or create an Agent. */
  assertReadable(sessionId: string): void {
    try {
      this.assertHistoryAccess?.(() => {
        const stored = this.store.load(sessionId);
        if (!stored) throw new Error('session not found');
        const live = this.live.get(sessionId);
        return live ? [...stored.messages, ...live.agent.exportHistory().slice(live.persistedLen)] : stored.messages;
      }, sessionId);
    } catch (error) {
      if (error instanceof SourceAccessDeniedError) throw error;
      throw new Error('暂时无法核验会话的资料权限，原记录已保留。');
    }
  }

  /** Include current tool receipts before the turn is appended to JSONL. */
  sourceAccessRecords(workspaceRoot: string): SessionSourceAccess[] {
    const records = this.store.sourceAccessRecords(workspaceRoot);
    for (const [id, live] of this.live) {
      const physical = records.find(record => record.id === id);
      if (!physical) throw new Error('会话来源记录不可用，暂时无法核验资料权限。');
      const messages = live.agent.exportHistory(), written = sessionWrittenFiles(messages);
      let references: SessionSourceAccess['references'] = [], unverifiable = false;
      try { references = [...sessionSourceReferences(messages, workspaceRoot)]; } catch { unverifiable = true; }
      records.push({ id, file: physical.file, references, outputs: written.files, unverifiable, incomplete: written.unverifiable });
    }
    return records;
  }

  /** Checkpoint actual paths and causal references before any output bytes.
   * This is audit metadata, not a fabricated successful tool message. */
  publishOutput(sessionId: string, workspaceRoot: string, file: string, bytes: Buffer | OutputFingerprint,
    publish: () => void, stagingPath?: string): void {
    this.assertReadable(sessionId);
    const live = this.live.get(sessionId);
    if (!live || !live.busy) throw new Error('Output publication requires an active session turn');
    live.abort?.signal.throwIfAborted();
    let references: SourceReference[] = [], unverifiable = false;
    try { references = [...sessionSourceReferences(live.agent.exportHistory(), workspaceRoot)]; }
    catch { unverifiable = true; }
    const id = randomUUID();
    const fingerprint = Buffer.isBuffer(bytes) ? { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length } : bytes;
    live.revision = this.store.appendOutputWrite(sessionId, { type: 'output_write', version: 1, id, phase: 'prepared',
      path: file, stagingPath, ...fingerprint, references, unverifiable }, live.revision);
    this.store.syncDirectory();
    try { publish(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        live.revision = this.store.appendOutputWrite(sessionId, { type: 'output_write', version: 1, id, phase: 'abandoned' }, live.revision);
        this.store.syncDirectory();
      }
      throw error;
    }
    live.revision = this.store.appendOutputWrite(sessionId, { type: 'output_write', version: 1, id, phase: 'published' }, live.revision);
    this.store.syncDirectory();
  }

  private accessWarning(sessionId: string): string | undefined {
    try { this.assertReadable(sessionId); }
    catch (error) { this.restrictedDisplays.add(sessionId); return (error as Error).message; }
  }

  /** Called after a permission update, before publishing refreshed local views. */
  refreshAccess(): void {
    for (const id of new Set([...this.store.list().map(s => s.id), ...this.live.keys()])) {
      const warning = this.accessWarning(id);
      if (warning) this.restrictDisplay(id, warning);
      else if (this.restrictedDisplays.delete(id)) this.emit({ kind: 'session.accessChanged', sessionId: id });
    }
  }

  private restrictDisplay(sessionId: string, warning: string): void {
    this.abort(sessionId);
    this.emit({ kind: 'session.accessChanged', sessionId, warning });
  }

  private emitReadable(sessionId: string, event: EngineEvent): void {
    const warning = this.accessWarning(sessionId);
    if (warning) this.restrictDisplay(sessionId, warning);
    else this.emit(event);
  }

  private readableMeta(meta: SessionMeta): SessionMeta {
    const warning = this.accessWarning(meta.id);
    return warning ? { id: meta.id, title: '受限会话', createdAt: meta.createdAt, updatedAt: meta.updatedAt,
      model: meta.model, msgCount: 0, busy: meta.busy, readOnly: true, warnings: [warning] } : meta;
  }

  /* ───────────── 查询 ───────────── */

  list(): SessionMeta[] {
    const stored = this.store.list();
    const seen = new Set<string>();
    const out: SessionMeta[] = [];
    for (const s of stored) {
      seen.add(s.id);
      const l = this.live.get(s.id);
      out.push({
        id: s.id,
        title: l?.meta.title ?? s.title,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        model: s.model,
        provider: s.provider,
        msgCount: s.msgCount,
        busy: l?.busy ?? false,
        pendingApprovalId: l?.pendingApproval?.id,
        reviewMode: (l?.meta.reviewMode ?? s.reviewMode) === true,
        warnings: s.warnings, readOnly: s.readOnly,
      });
    }
    // 刚创建、还没有任何消息落盘的 live 会话也要出现在列表里
    for (const [id, l] of this.live) {
      if (seen.has(id)) continue;
      out.unshift({
        id,
        title: l.meta.title,
        createdAt: l.meta.createdAt,
        updatedAt: l.meta.createdAt,
        model: l.meta.model,
        provider: l.meta.provider,
        msgCount: 0,
        busy: l.busy,
        pendingApprovalId: l.pendingApproval?.id,
        reviewMode: l.meta.reviewMode === true,
      });
    }
    return out.map(meta => this.readableMeta(meta));
  }

  /* ───────────── 生命周期 ───────────── */

  create(
    provider?: string,
    opts: { autoApprove?: boolean; origin?: RunOrigin; reviewMode?: boolean; scheduledOutput?: ScheduledOutputContext } = {},
  ): SessionMeta {
    if (this.stopping) throw new Error('engine is stopping');
    const id = this.store.newId();
    const createdAt = new Date().toISOString();
    if (opts.reviewMode) throw new Error('自动审稿已移除；历史会话和审稿记录仍保留。');
    const made = this.makeAgent(
      id,
      this.approvalBridge(id, opts.autoApprove),
      opts.origin ?? 'interactive',
      opts.scheduledOutput,
    );
    const meta = {
      id,
      title: NEW_TITLE,
      createdAt,
      model: made.model,
      provider: made.provider ?? provider,
      ...(made.runtime ? { runtime: made.runtime } : {}),
      ...(opts.scheduledOutput ? { scheduledOutput: opts.scheduledOutput } : {}),
    };
    this.store.create(meta);
    this.live.set(id, {
      agent: made.agent,
      meta,
      busy: false,
      abort: null,
      pendingApproval: null,
      persistedLen: made.agent.exportHistory().length,
      revision: this.store.load(id)!.revision,
    });
    return { ...meta, updatedAt: createdAt, msgCount: 0, busy: false };
  }

  /** Opening history is read-only and does not instantiate or normalize an Agent. */
  resume(sessionId: string): SessionResumeDTO {
    let existing = this.live.get(sessionId);
    const stored = this.store.load(sessionId);
    if (existing && !existing.busy && stored && stored.revision !== existing.revision && !this.persistFailures.has(sessionId)) {
      this.live.delete(sessionId);
      existing = undefined;
    }
    if (!stored) throw new Error(`session not found: ${sessionId}`);
    const warning = this.accessWarning(sessionId);
    if (warning) return { meta: { id: sessionId, title: '受限会话', createdAt: stored.meta.createdAt,
      updatedAt: stored.meta.createdAt, model: stored.meta.model, msgCount: 0, busy: existing?.busy ?? false,
      readOnly: true, warnings: [warning] }, display: [] };
    const messages = existing ? [...stored.messages,
      ...withRuntime(existing.agent.exportHistory().slice(existing.persistedLen), existing.meta.runtime)] : stored.messages;
    const display = deriveDisplay(messages);
    const available = this.currentRuntime?.();
    const needsSelection = this.currentRuntime && (!stored.meta.runtime || stored.meta.runtime.id !== available?.id);
    return {
      meta: {
        ...stored.meta, updatedAt: stored.meta.createdAt, msgCount: display.length,
        busy: existing?.busy ?? false, pendingApprovalId: existing?.pendingApproval?.id,
        reviewMode: stored.meta.reviewMode === true, warnings: stored.warnings, readOnly: stored.readOnly,
        ...(needsSelection ? { runtimeSelection: { revision: stored.revision, available } } : {}),
      },
      display,
      pendingApproval: existing?.pendingApproval ? { id: existing.pendingApproval.id, kind: existing.pendingApproval.kind,
        path: existing.pendingApproval.path, preview: existing.pendingApproval.preview } : undefined,
    };
  }

  /** Explicitly select the current API for future turns; preserve original model/header history. */
  selectRuntime(sessionId: string, runtimeId: string, expectedRevision: string): SessionResumeDTO {
    this.assertReadable(sessionId);
    if (this.stopping) throw new Error('engine is stopping');
    if (this.live.get(sessionId)?.busy) throw new Error('session is busy — wait for the current turn to finish');
    if (this.persistFailures.has(sessionId)) throw new Error('会话尚未保存，请先恢复保存。');
    const stored = this.store.load(sessionId);
    if (!stored || stored.readOnly) throw new Error('会话不存在或只读。');
    if (stored.revision !== expectedRevision) throw new Error('会话已变化，请重新打开后选择 API。');
    const runtime = this.currentRuntime?.();
    if (!runtime || runtime.id !== runtimeId) throw new Error('API 配置已变化，请重新选择模型。');
    const made = this.makeAgent(sessionId, this.approvalBridge(sessionId), 'interactive', stored.meta.scheduledOutput);
    if (made.runtime?.id !== runtime.id) throw new Error('实际 API 与所选模型不一致。');
    made.agent.restoreHistory(stored.messages.filter(message => isRecord(message) &&
      ['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(String(message.role))));
    const meta = this.store.updateMeta(sessionId, { runtime }, expectedRevision);
    this.live.set(sessionId, { agent: made.agent, meta, busy: false, abort: null, pendingApproval: null,
      persistedLen: made.agent.exportHistory().length, revision: this.store.load(sessionId)!.revision });
    return this.resume(sessionId);
  }

  /** 重命名会话：live meta 与落盘 meta 同步更新。空标题拒绝。 */
  rename(sessionId: string, title: string): string {
    this.assertReadable(sessionId);
    const clean = title.replace(/\s+/g, ' ').trim().slice(0, 64);
    if (!clean) throw new Error('title must not be empty');
    const l = this.live.get(sessionId);
    this.store.updateMeta(sessionId, { title: clean }, l?.revision);
    if (l) { l.meta.title = clean; l.revision = this.store.load(sessionId)!.revision; }
    return clean;
  }

  delete(sessionId: string): boolean {
    if (this.persistFailures.has(sessionId)) throw new Error('会话尚未保存，请先恢复保存。');
    const l = this.live.get(sessionId);
    if (l) {
      if (l.busy) throw new Error('session is busy — cancel and wait before deleting');
    }
    const deleted = this.store.delete(sessionId, l?.revision);
    this.live.delete(sessionId);
    this.persistFailures.delete(sessionId);
    return deleted;
  }

  private metaOf(sessionId: string, l: Live): SessionMeta {
    const stored = this.store.list().find((s) => s.id === sessionId);
    return {
      id: sessionId,
      title: l.meta.title,
      createdAt: l.meta.createdAt,
      updatedAt: stored?.updatedAt ?? l.meta.createdAt,
      model: l.meta.model,
      provider: l.meta.provider,
      msgCount: stored?.msgCount ?? 0,
      busy: l.busy,
      pendingApprovalId: l.pendingApproval?.id,
      reviewMode: l.meta.reviewMode === true,
    };
  }

  /* ───────────── 执行 ───────────── */

  /**
   * 解析一轮对话；事件全程经 emit 流出。同会话并发 send 直接拒绝。
   * 返回本轮的错误（若有）——回合内的失败被 send 内部吞掉转成 turnDone 事件，
   * 这里把它一并回传，供定时任务等非交互调用方判定 run 状态。
   */
  send(sessionId: string, text: string, scope?: ScopeDTO, signal?: AbortSignal, images?: ChatImage[]): Promise<{ error?: string }> {
    if (this.stopping) return Promise.reject(new Error('engine is stopping'));
    const span = this.telemetry.start('session.turn', { sessionId });
    const turn = span.within(() => this.sendTurn(sessionId, text, scope, signal, images));
    void turn.then(result => span.end(result.error === 'cancelled' ? 'cancelled' : result.error ? 'error' : 'ok'), () => span.end(signal?.aborted ? 'cancelled' : 'error'));
    this.activeTurns.add(turn);
    void turn.then(() => this.activeTurns.delete(turn), () => this.activeTurns.delete(turn));
    return turn;
  }

  /** Synchronous admission check lets IPC acknowledge only an accepted turn. */
  startTurn(sessionId: string, text: string, scope?: ScopeDTO, images?: ChatImage[]): void {
    this.requireWritableLive(sessionId);
    void this.send(sessionId, text, scope, undefined, images).catch((error: Error) => {
      this.emit({ kind: 'session.turnDone', sessionId, error: error.message });
    });
  }

  private requireWritableLive(sessionId: string): Live {
    this.assertReadable(sessionId);
    if (this.stopping) throw new Error('engine is stopping');
    const l = this.live.get(sessionId) ?? this.resumeLive(sessionId);
    this.assertRuntime(l.meta.runtime);
    if (l.busy) throw new Error('session is busy — wait for the current turn to finish');
    if (this.store.load(sessionId)?.revision !== l.revision) throw new Error('session changed on disk; reopen it before continuing');
    return l;
  }

  private async sendTurn(sessionId: string, text: string, scope?: ScopeDTO, signal?: AbortSignal, images?: ChatImage[]): Promise<{ error?: string }> {
    const l = this.requireWritableLive(sessionId);

    if (l.meta.title === NEW_TITLE) {
      const title = text.replace(/\s+/g, ' ').trim().slice(0, 48) || (images?.length ? '图片' : NEW_TITLE);
      try {
        this.store.updateMeta(sessionId, { title }, l.revision);
        l.revision = this.store.load(sessionId)!.revision;
        l.meta.title = title;
      } catch {
        /* 标题落盘失败不阻塞对话 */
      }
    }

    l.busy = true;
    l.abort = new AbortController();
    const abortFromHost = () => this.abort(sessionId);
    signal?.addEventListener('abort', abortFromHost, { once: true });
    this.emit({ kind: 'session.busy', sessionId, busy: true });
    let turnError: string | undefined;
    const seenArtifacts = new Set<string>(); // 本回合已上报的产物路径，去重（Write 后又 Edit 同一文件只发一张卡）
    try {
      signal?.throwIfAborted();
      await l.agent.send(text, {
        signal: l.abort.signal,
        ...(images?.length ? { images } : {}),
        scope:
          scope && (scope.collections.length || scope.folders.length || scope.entryIds.length || scope.wikiPaths?.length || scope.sourceJobIds?.length)
            ? scope
            : undefined,
        events: {
          onThinking: ({ text }) => this.emitReadable(sessionId, { kind: 'session.thinking', sessionId, text }),
          onAssistantText: ({ text, final }) =>
            this.emitReadable(sessionId, { kind: 'session.assistantText', sessionId, text, final,
              ...(l.meta.runtime ? { runtime: { ...l.meta.runtime } } : {}) }),
          onToolRound: ({ name, args, ok, preview, result }) => {
            this.emitReadable(sessionId, {
              kind: 'session.toolRound',
              sessionId,
              name,
              argsPreview: previewJson(args),
              ok,
              preview,
            });
            // agent 写出了文件 → 额外发一张可打开的文件卡片
            if (ok) {
              const abs = artifactPath(name, args, this.outputDir, l.meta.scheduledOutput, result);
              if (abs && !seenArtifacts.has(abs)) {
                seenArtifacts.add(abs);
                this.emitReadable(sessionId, { kind: 'session.artifact', sessionId, path: abs, name: path.basename(abs) });
              }
            }
          },
          onUsage: (d) =>
            this.emit({
              kind: 'session.usage',
              sessionId,
              inputTokens: d.inputTokens,
              outputTokens: d.outputTokens,
            }),
        },
      });
      l.abort.signal.throwIfAborted();
    } catch (err) {
      const e = err as Error;
      turnError = e.name === 'AbortError' ? 'cancelled' : e.message;
    } finally {
      // 未决审批随轮次终止：默认拒绝，避免悬挂的 resolve 泄漏
      if (l.pendingApproval) {
        l.pendingApproval.resolve('no');
        l.pendingApproval = null;
      }
      signal?.removeEventListener('abort', abortFromHost);
      l.busy = false;
      l.abort = null;
      // 本回合 wiki 检索引用到 / 浏览过的条目（取本轮新增消息里 tool 结果）→ 挂到末条助手消息
      const history = l.agent.exportHistory();
      const { cited, browsed } = extractWikiRefs(history.slice(l.persistedLen));
      const persistError = this.persist(sessionId, l);
      turnError ??= persistError;
      const warning = this.accessWarning(sessionId);
      if (warning) { turnError = warning; this.restrictDisplay(sessionId, warning); }
      else if (cited.length || browsed.length)
        this.emit({ kind: 'session.refs', sessionId, refs: cited, browsed });
      this.emit({ kind: 'session.busy', sessionId, busy: false });
      this.emit({ kind: 'session.turnDone', sessionId, error: turnError });
    }
    return { error: turnError };
  }

  /**
   * 定时任务用：新开一个会话、跑一轮、返回结构化结果（不抛）。
   * 事件照常 emit（若该 session 未在 UI 打开则无人显示，但运行已落盘可事后回看）。
   *
   * 关键：用 autoApprove 会话——无人值守时交互式审批会永久卡死那一轮（曾导致定时任务
   * 转圈不结束）。再加一个整轮超时兜底，任何无超时的工具/LLM 挂起都不会让任务永久挂着。
   */
  async runScheduled(
    input: string,
    title: string,
    opts: { requireApproval?: boolean; review?: boolean; scheduledOutput?: ScheduledOutputContext; signal?: AbortSignal; onSession?: (id: string) => void; waitForApproval?: Live['waitForApproval'] } = {},
  ): Promise<{ sessionId: string; status: 'ok' | 'failed'; preview?: string; error?: string }> {
    // 默认自动放行；requireApproval 的任务沿用交互式审批（有人批才过，否则整轮超时记 failed）
    // Legacy review flags remain readable but never enable additional model calls.
    opts.signal?.throwIfAborted();
    const meta = this.create(undefined, {
      autoApprove: !opts.requireApproval,
      origin: 'scheduled',
      scheduledOutput: opts.scheduledOutput,
    });
    try {
      this.rename(meta.id, title);
    } catch {
      /* 标题非法不阻塞执行 */
    }
    this.live.get(meta.id)!.waitForApproval = opts.waitForApproval;
    opts.onSession?.(meta.id);
    const timer = setTimeout(() => this.abort(meta.id), SCHEDULED_TURN_TIMEOUT_MS);
    let error: string | undefined;
    try {
      ({ error } = await this.send(meta.id, input, undefined, opts.signal));
    } finally {
      clearTimeout(timer);
      delete this.live.get(meta.id)!.waitForApproval;
    }
    const preview = lastAssistantText(this.live.get(meta.id)?.agent.exportHistory() ?? []);
    return {
      sessionId: meta.id,
      status: error ? 'failed' : 'ok',
      preview: preview ? preview.slice(0, 280) : undefined,
      error,
    };
  }

  abort(sessionId: string): void {
    const l = this.live.get(sessionId);
    l?.abort?.abort();
    if (l?.pendingApproval) {
      l.pendingApproval.resolve('no');
    }
  }

  /** /reset：清空 agent 历史并截断落盘文件（标题保留）。busy 时拒绝。 */
  reset(sessionId: string): void {
    this.assertReadable(sessionId);
    const l = this.live.get(sessionId) ?? this.resumeLive(sessionId);
    if (l.busy) throw new Error('session is busy');
    const revision = this.store.replaceMessages(sessionId, [], l.revision);
    if (l.agent.reset) l.agent.reset();
    else l.agent.restoreHistory([]);
    l.persistedLen = l.agent.exportHistory().length;
    l.revision = revision;
    this.persistFailures.delete(sessionId);
  }

  /** /digest 用：当前会话的对话快照（无内容时 null）。 */
  snapshot(sessionId: string): string | null {
    this.assertReadable(sessionId);
    const l = this.live.get(sessionId) ?? this.resumeLive(sessionId);
    const snap = l.agent.snapshot?.();
    return snap && snap.trim().length > 0 ? snap : null;
  }

  answerApproval(approvalId: string, answer: 'yes' | 'no' | 'always'): void {
    for (const [sessionId, l] of this.live) {
      if (l.pendingApproval?.id === approvalId) {
        try { this.assertReadable(sessionId); }
        catch (error) { l.pendingApproval.resolve('no'); throw error; }
        l.pendingApproval.resolve(answer);
        return;
      }
    }
    throw new Error(`no pending approval with id ${approvalId}`);
  }

  /* ───────────── internals ───────────── */

  private resumeLive(sessionId: string): Live {
    this.assertReadable(sessionId);
    if (this.stopping) throw new Error('engine is stopping');
    const stored = this.store.load(sessionId);
    if (!stored) throw new Error(`session not found: ${sessionId}`);
    if (stored.readOnly) throw new Error(stored.warnings.join('\n'));
    this.assertRuntime(stored.meta.runtime);
    const made = this.makeAgent(sessionId, this.approvalBridge(sessionId), 'interactive', stored.meta.scheduledOutput);
    // Unknown persisted messages remain in JSONL and the reader. Only supported
    // conversation records are passed to the runtime's model-specific adapter.
    made.agent.restoreHistory(stored.messages.filter(message => isRecord(message) &&
      ['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(String(message.role))));
    const live: Live = { agent: made.agent, meta: { ...stored.meta, ...(made.runtime ? { runtime: made.runtime } : {}) }, busy: false, abort: null,
      pendingApproval: null, persistedLen: made.agent.exportHistory().length, revision: stored.revision };
    this.live.set(sessionId, live);
    return live;
  }

  private assertRuntime(selected?: SessionRuntime): void {
    if (this.currentRuntime && (!selected || selected.id !== this.currentRuntime()?.id))
      throw new Error('请先明确选择 API 模型，再继续此会话。历史内容保持不变。');
  }

  private approvalBridge(sessionId: string, autoApprove = false): ApprovalBridge {
    // 定时任务等无人值守的会话：没有人在触发时刻回答审批，交互式审批会让那一轮
    // 永久卡死（await 一个永不 resolve 的 Promise）。这类会话改为自动放行——
    // 任务是用户亲手排的（standing consent），写入受 wikiRoot/workspace 沙箱约束，
    // 可执行的二进制也已在 skill 安装时进白名单。
    if (autoApprove) {
      return { request: async (kind, _path, _preview, signal) =>
        this.accessWarning(sessionId) || kind === 'mcp' || signal?.aborted ? 'no' : 'always' };
    }
    return {
      request: (kind, path, preview, signal) => {
        if (this.accessWarning(sessionId)) return Promise.resolve('no');
        const live = this.live.get(sessionId);
        if (!live || live.abort?.signal.aborted || signal?.aborted || live.pendingApproval) return Promise.resolve('no');
        const wait = () => new Promise<'yes' | 'no' | 'always'>((resolve) => {
          const l = this.live.get(sessionId);
          const id = `ap${++this.approvalSeq}`;
          if (!l || l.abort?.signal.aborted || signal?.aborted || l.pendingApproval || this.accessWarning(sessionId)) {
            resolve('no');
            return;
          }
          let settled = false;
          const abort = () => settle('no');
          const settle = (answer: 'yes' | 'no' | 'always') => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', abort);
            l.abort?.signal.removeEventListener('abort', abort);
            if (l.pendingApproval?.id === id) l.pendingApproval = null;
            // MCP selection is not a standing grant, even for forged UI answers.
            if (kind === 'mcp' && answer === 'always') answer = 'no';
            this.emit({ kind: 'session.approvalSettled', sessionId, approvalId: id, answer });
            resolve(answer);
          };
          l.pendingApproval = { id, kind, path, preview, resolve: settle };
          signal?.addEventListener('abort', abort, { once: true });
          l.abort?.signal.addEventListener('abort', abort, { once: true });
          this.emit({
            kind: 'session.approvalRequest',
            sessionId,
            approvalId: id,
            approvalKind: kind,
            path,
            preview,
          });
        });
        return live.waitForApproval ? live.waitForApproval(wait, signal ?? live.abort?.signal) : wait();
      },
    };
  }

  /** 增量 append；历史回滚（SecurityBlock 等）导致变短时整文件重写。 */
  private persist(sessionId: string, l: Live): string | undefined {
    try {
      const history = l.agent.exportHistory();
      if (history.length >= l.persistedLen) {
        const messages = withRuntime(history.slice(l.persistedLen), l.meta.runtime);
        l.revision = this.store.appendMessages(sessionId, messages, l.revision);
      } else {
        // Preserve the exact previous file before replacing a shortened runtime history.
        l.revision = this.store.replaceMessages(sessionId, history.filter(message => isPersistable(message) && (message as Record<string, unknown>).role !== 'system'), l.revision);
      }
      l.persistedLen = history.length;
      this.persistFailures.delete(sessionId);
    } catch (err) {
      this.persistFailures.set(sessionId, `session persist failed: ${(err as Error).message}`);
      this.emit({
        kind: 'engine.notice',
        level: 'warning',
        text: `session persist failed: ${(err as Error).message}`,
      });
      return `session persist failed: ${(err as Error).message}`;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Annotate only the new turn; persisted messages retain their original route. */
function withRuntime(messages: unknown[], runtime?: SessionRuntime): unknown[] {
  return messages.map(message => runtime && isRecord(message) && ['user', 'assistant'].includes(String(message.role))
    ? { ...message, runtime: { ...runtime } } : message);
}

function isPersistable(m: unknown): boolean {
  return typeof m === 'object' && m !== null;
}

/** 取历史里最后一条非空 assistant 文本（定时任务 run 预览用）。 */
function lastAssistantText(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isRecord(m)) continue;
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      return m.content.trim();
    }
  }
  return undefined;
}

function previewJson(v: unknown, max = 120): string {
  const json = JSON.stringify(v) ?? '';
  return json.length > max ? json.slice(0, max) + '…' : json;
}

/**
 * 从一次写文件的工具调用里解析出产物的绝对路径，用于生成"文件卡片"。
 * 支持两种 provider 的写工具：
 *   - core `write_file`：入参 `path` 是相对 outputDir 的路径（也可能已是绝对路径）
 *   - claude-code `Write` / `Edit`：入参 `file_path` 已是绝对路径
 * 非写工具、拿不到路径、或相对路径但 outputDir 未知 → 返回 null（不发卡片）。
 */
export function artifactPath(name: string, args: unknown, outputDir: string, scheduledOutput?: ScheduledOutputContext, result?: unknown): string | null {
  if (name === 'write_file' && result !== undefined) {
    if (!isRecord(result) || result.ok !== true || typeof result.path !== 'string' || !path.isAbsolute(result.path) || result.path.includes('\0')) return null;
    return path.normalize(result.path);
  }
  const a = (args ?? {}) as Record<string, unknown>;
  let raw: string | undefined;
  if (name === 'write_file' && typeof a.path === 'string') raw = a.path;
  else if ((name === 'Write' || name === 'Edit') && typeof a.file_path === 'string')
    raw = a.file_path;
  if (!raw || !raw.trim()) return null;
  if (name === 'write_file' && scheduledOutput && outputDir) return scheduledOutputPath(outputDir, scheduledOutput, raw);
  if (path.isAbsolute(raw)) return raw;
  return outputDir ? path.join(outputDir, raw) : null;
}

/** 把持久化的 ChatMessage 序列派生成 UI 回放条目。system 消息不回放。 */
export function deriveDisplay(messages: unknown[]): DisplayItem[] {
  const out: DisplayItem[] = [];
  const toolNames = toolNameByCallId(messages); // 用于 refs 收集区分工具（排除 wiki_list 浏览）
  // tool 结果按 tool_call_id 归位
  const toolResults = new Map<string, string>();
  for (const m of messages) {
    if (!isRecord(m)) continue;
    const msg = m;
    if (msg.role === 'tool' && typeof msg.tool_call_id === 'string') {
      toolResults.set(
        msg.tool_call_id,
        typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
      );
    }
  }
  // 当前回合累积的引用 / 浏览，遇 user 重置
  let turnCited = new Map<string, EntryRefDTO>();
  let turnBrowsed = new Map<string, EntryRefDTO>();
  for (const m of messages) {
    if (!isRecord(m)) continue;
    const msg = m;
    if (msg.role === 'user') {
      const images: ChatImage[] = [];
      const text = displayText(msg.content, images);
      out.push({ role: 'user', text, ...(images.length ? { images } : {}) });
      turnCited = new Map();
      turnBrowsed = new Map();
    } else if (msg.role === 'tool') {
      collectRefs(turnCited, turnBrowsed, msg, toolNames.get(msg.tool_call_id as string));
    } else if (msg.role === 'assistant') {
      const content = displayText(msg.content);
      if (content.trim()) {
        const refs = [...turnCited.values()];
        const browsed = uncitedBrowsed(turnCited, turnBrowsed);
        const item: DisplayItem = { role: 'assistant', text: content };
        const runtime = sessionRuntime(msg.runtime);
        if (runtime) item.runtime = runtime;
        if (refs.length) item.refs = refs;
        if (browsed.length) item.browsed = browsed;
        out.push(item);
      }
      const calls = msg.tool_calls as
        | { id?: string; function?: { name?: string; arguments?: string } }[]
        | undefined;
      if (Array.isArray(calls)) {
        for (const c of calls) {
          if (!isRecord(c)) continue;
          const result = typeof c.id === 'string' ? (toolResults.get(c.id) ?? '') : '';
          const fn = isRecord(c.function) ? c.function : {};
          out.push({
            role: 'tool',
            name: typeof fn.name === 'string' ? fn.name : 'tool',
            argsPreview: truncate(typeof fn.arguments === 'string' ? fn.arguments : '', 120),
            resultPreview: truncate(result, 200),
          });
        }
      }
    }
  }
  return out;
}

function displayText(content: unknown, images?: ChatImage[]): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(isRecord).flatMap(part => {
    if (typeof part.text === 'string') return [part.text];
    if (part.type === 'image_url' || part.type === 'image') {
      const image = images && images.length < MAX_CHAT_IMAGES ? readChatImagePart(part) : undefined;
      if (image && images) { images.push(image); return []; }
      return ['[图片]'];
    }
    return ['[暂不支持的内容，原始记录已保留]'];
  }).join('\n');
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** tool_call_id → 工具名（从 assistant 消息的 tool_calls 还原），供 refs 收集按工具区分。 */
function toolNameByCallId(messages: unknown[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of messages) {
    if (!isRecord(m)) continue;
    const o = m;
    if (o.role !== 'assistant') continue;
    const calls = o.tool_calls as { id?: string; function?: { name?: string } }[] | undefined;
    if (!Array.isArray(calls)) continue;
    for (const c of calls) {
      if (isRecord(c) && typeof c.id === 'string' && isRecord(c.function) && typeof c.function.name === 'string') {
        map.set(c.id, c.function.name);
      }
    }
  }
  return map;
}

export interface WikiRefs {
  /** 真正取用的来源：wiki_get / wiki_read_source / wiki_query.references / wiki_grep.items。 */
  cited: EntryRefDTO[];
  /** 仅用 wiki_list「翻菜单」浏览过的候选目录（未被引用的那些）。 */
  browsed: EntryRefDTO[];
}

/** 「批量扫候选」型工具：返回的是搜到/翻到的一大批候选，不是真正取用的来源 → 归入 browsed。 */
const BROWSE_TOOLS = new Set(['wiki_list', 'wiki_grep']);

function refIdentity(ref: EntryRefDTO): string {
  return ref.sourceJobId ? `source:${ref.sourceJobId}` : ref.wikiPath ? `wiki:${ref.wikiPath}` : ref.id;
}

function uncitedBrowsed(cited: Map<string, EntryRefDTO>, browsed: Map<string, EntryRefDTO>): EntryRefDTO[] {
  const identities = new Set([...cited.values()].map(refIdentity));
  return [...browsed.values()].filter(ref => !identities.has(refIdentity(ref)));
}

/**
 * 从单条 tool 结果消息收集 wiki 条目，按产生结果的工具分流到 cited / browsed：
 *   - browsed（「翻到/搜到的候选」）：
 *       · wiki_list —— 按元数据浏览，单次可达 500 条
 *       · wiki_grep —— 精确搜索，命中可达几十上百条（这就是之前「引用」被撑到 51 的元凶）
 *   - cited（真正取用）：wiki_query.references（打分检索，top-5 + 1 跳，量小有意）/
 *       wiki_get.entry / wiki_read_source（按 id 取了某条全文）
 * 仅 ok:true 的结果。这样「引用」反映 agent 真正定向取用的来源，「浏览」是它扫过的候选面。
 */
function collectRefs(
  cited: Map<string, EntryRefDTO>,
  browsed: Map<string, EntryRefDTO>,
  msg: Record<string, unknown>,
  toolName?: string,
): void {
  if (msg.role !== 'tool') return;
  const raw = typeof msg.content === 'string' ? msg.content : '';
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!v || typeof v !== 'object' || v.ok !== true) return;
  const target = toolName && BROWSE_TOOLS.has(toolName) ? browsed : cited;
  const add = (e: unknown) => {
    const o = e as Record<string, unknown> | null;
    if (!o || typeof o.title !== 'string') return;
    const sourceJobId = typeof o.source_job_id === 'string' ? o.source_job_id : undefined;
    const wikiPath = typeof o.wiki_path === 'string' ? o.wiki_path : typeof o.wikiPath === 'string' ? o.wikiPath : undefined;
    const id = sourceJobId ?? (typeof o.id === 'string' ? o.id : undefined);
    if (!id) return;
    const identity = sourceJobId ? `source:${sourceJobId}` : wikiPath ? `wiki:${wikiPath}` : id;
    const sourceAnchor = toolName === 'wiki_read_source' ? parseSourceAnchor(o.source_anchor) : undefined;
    const key = sourceAnchor ? `${identity}:passage:${sourceAnchor.revision}:${sourceAnchor.start}:${sourceAnchor.end}` : identity;
    // A precise source read supersedes the generic card for the same source,
    // while distinct passages/versions remain separately reopenable.
    if (sourceAnchor) target.delete(identity);
    else if ([...target.values()].some(ref => refIdentity(ref) === identity && ref.sourceAnchor)) return;
    if (!target.has(key)) {
      target.set(key, {
        id,
        title: o.title,
        collection: typeof o.collection === 'string' ? o.collection : undefined,
        ...(sourceJobId ? { sourceJobId } : {}),
        ...(wikiPath ? { wikiPath } : {}),
        ...(sourceAnchor ? { sourceAnchor } : {}),
      });
    }
  };
  if (Array.isArray(v.references)) (v.references as unknown[]).forEach(add);
  if (v.entry) add(v.entry);
  if (Array.isArray(v.items)) (v.items as unknown[]).forEach(add);
  if (typeof v.title === 'string') add(v);
}

/** 一段消息序列里 wiki 检索引用到 / 浏览过的条目（去重；引用的不再算浏览）。 */
export function extractWikiRefs(messages: unknown[]): WikiRefs {
  const cited = new Map<string, EntryRefDTO>();
  const browsed = new Map<string, EntryRefDTO>();
  const names = toolNameByCallId(messages);
  for (const m of messages) {
    if (!isRecord(m)) continue;
    const callId = m.tool_call_id;
    collectRefs(cited, browsed, m as Record<string, unknown>, names.get(callId as string));
  }
  return { cited: [...cited.values()], browsed: uncitedBrowsed(cited, browsed) };
}
