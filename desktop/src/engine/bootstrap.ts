import { isRecoveryReadRequest } from '../shared/protocol.js';
/**
 * Engine —— pith 桌面端唯一的核心宿主进程（Electron utilityProcess，ADR-0006）。
 *
 * 装配（与 REPL App.tsx 的服务装配同源，去 Ink 化）：
 *   - 共享一份 LibraryService / ConverterRegistry / SkillRegistry / OpenAI client
 *   - SessionManager：每会话一个 Agent（独立 ToolContext → 会话级审批记忆）
 *   - Queue Worker + watcher 内置后台运行（锁被外部进程持有时降级 external）
 *   - 与 main 的通信：process.parentPort 上的 EngineBridge envelope
 *
 * Workspace 语义（全局单工作区）：启动时 chdir 到 ~/.pith-wiki，让 config 的
 * cwd 回退命中全局家目录；显式 env / config.json 设置仍然优先。
 */

import fs from 'node:fs';
import { createTelemetry } from '@core/telemetry.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runSkillCommandProbe } from './skillCommandProbe.js';
import { previewWatchFolder, mergeWatchDirectory, assertWatchFolderOverlap } from './watchFolders.js';
import { release as osRelease } from 'node:os';
import { approvedVisionRoute, createVisionReader } from './visualModel.js';
import { visualConverters } from './visualImport.js';
import { imageTextConverter, sourceAvailabilityChecker, watchPlaceholderResolver, sourceBytesReader } from './imageText.js';
import { isChatImage, MAX_CHAT_IMAGES } from '@core/llm/chatImages.js';
import { retainedImagePath } from '@core/wiki/imageSource.js';
import { WeReadClient, WEREAD_GATEWAY } from '@core/skills/weread.js';
import { LarkClient, LarkError } from '@core/skills/lark.js';
import { createWikiDraft, readWikiDraft, saveWikiDraft, listWikiHistory, readWikiHistory } from '@core/wiki/edit.js';
import { previewSourceLocation, confirmSourceLocation, canConfirmSourceLocation, observeSourceLocations } from '@core/wiki/sourceLocations.js';
import { readWikiExport } from '@core/wiki/export.js';
import { enqueueWikiVersion, previewWikiVersion } from '@core/wiki/versions.js';
import { resolveSourceWiki, listSourceDocuments, readSourceDocument, searchSourceDocuments, type SourceDocument } from '@core/wiki/sourceDocuments.js';

import {
  loadConfigFromEnv,
  ConfigSchema,
  previewConfigFile,
  applyConfigSecrets,
  ensureWikiRoot,
  ensureQueueDirs,
  type Config,
} from '@core/config.js';
import { configFilePath, configRevision, readConfigForUpdate, readConfigSnapshot, saveConfigSnapshot, type ConfigSnapshot } from '@core/configFile.js';
import { updateEngineConfig, readSettingsDocument, updateSettingsDocument, type SettingsHost } from './configUpdate.js';
import { pithWikiHome } from '@core/paths.js';
import { acquireProfileLock } from '@core/runtime/profileLock.js';
import { configuredBackupPaths, configuredRuntimePaths, planConfiguredBackup, inspectBackup, verifyBackup, restoreBackupCopy, readRecoverySource, openRecoveryCopy } from '@core/maintenance/backup.js';
import { backupStoppedEngine, prepareUpdateBackup, runMaintenance, cancelMaintenance, maintenanceActive, maintenanceCopyResult } from './maintenance.js';
import { defaultSystemPrompt } from '@core/llm/systemPrompt.js';
import { applyProviderModelSettings } from './providerModelSettings.js';
import { probeProvider, ProviderProbeError } from './providerProbe.js';
import { observeTaskCompletions } from './taskCompletion.js';
import { importFiles } from './fileImport.js';
import { collectionFolders } from './collectionFolders.js';
import { libraryGraph } from './libraryGraph.js';
import { readEntrySource, searchLibraryCandidates, normalizeLibrarySearch, isRecentLibrarySearch, sourceDirectory } from './libraryRead.js';
import { collectTagFacets, matchesTagFilter } from '../shared/libraryTagFilters.js';
import { reasoningEffortsFor } from '@core/llm/modelSettings.js';
import { PiCoreAgent } from './piCoreAgent.js';
import { buildScopePreamble, toToolSpecs } from './piCoreWiring.js';
import { sessionSourceReferences } from './sessionSourceAccess.js';
import type { resolvePiModels as ResolvePiModels } from '@core/llm/piAiTransport.js';
import { createSecurityHooks, type SecurityHooks } from '@core/security/index.js';
import { composeSystemPrompt, loadSoul, editableSoulPath } from '@core/llm/soul.js';
import { ALL_TOOLS, buildContext } from '@core/tools/index.js';
import { makeSkillTool } from '@core/tools/skill.js';
import { runCommandTool } from '@core/tools/run_command.js';
import { httpRequestTool } from '@core/tools/http_request.js';
import { scheduleTools } from '@core/tools/schedule.js';
import { ScheduleStore } from '@core/schedule/store.js';
import { ScheduleService, scheduleCalendarWindow } from '@core/schedule/service.js';
import { ScheduledOutputAgent } from './scheduledOutputAgent.js';
import { buildSkillRegistry, SkillRegistry, loadSkill, type Skill } from '@core/skills/index.js';
import {
  installSkillFromSource,
  removeSkillByName,
  checkRequirements,
} from '@core/skills/install.js';
import { listBundledSkills } from '@core/skills/bundled.js';
import { LibraryService } from '@core/wiki/library.js';
import { createHydrationService, type HydrationService } from '@core/wiki/hydration.js';
import { buildConverterPipeline } from '@core/wiki/converters/index.js';
import { EmptyConversionError } from '@core/wiki/converters/types.js';
import { QueueStore, QueueLockedError } from '@core/wiki/queue/store.js';
import { runQueue } from '@core/wiki/queue/runner.js';
import { runWatcher, resolveWatchTarget, watchSubdirectoryFolders, type ResolvedWatchTarget, WatcherCloseError } from '@core/wiki/queue/watcher.js';
import { controlJob, ignoreJobs, retryDeadJobs, reuseConfirmedSourceJobs } from '@core/wiki/queue/control.js';
import { assertTaskAccess, readTaskDigest, readTaskImage } from './taskDashboard.js';

import {
  makeBridgeServer,
  type BootstrapDTO,
  type BridgeMessage,
  type EngineRequest,
  type EntryDetail,
  type EntrySummary,
  type GraphDTO,
  type MentionNodeDTO,
  type MentionTreeDTO,
  type ProviderDTO,
  type QueueDigestDTO,
  type ScopeDTO,
  type ScheduledTaskDTO,
  type ScheduleSpecDTO,
  type SettingsDTO,
  type SettingsSaveDTO,
  type SoulDTO,
  type SkillCardDTO,
  type SkillEnvDTO,
  type SkillReqDTO,
  type SkillsDTO,
  type SkillTestResultDTO,
  type Transport,
} from '../shared/protocol.js';
import { SessionStore } from './sessionStore.js';
import { outputReferenceReads, outputReferenceCandidates, resolveOutputReferences, type OutputReferenceCandidate } from './outputReferences.js';
import { externalReferenceFromRead } from './outputExternalReferences.js';
import { listOutputFiles, statOutputFile, readOutputFile, outputText, outputImageDataUrl, searchOutputFiles, outputPathFromAbsolute, outputExportSource, type OutputFile } from '@core/wiki/outputFiles.js';
import { SessionManager, type AgentFactory, type AgentLike } from './sessionManager.js';
import { Scheduler } from './scheduler.js';
import { McpConnections } from './mcpConnections.js';
import { WeReadConnection } from './wereadConnection.js';
import { LarkSetup } from './larkSetup.js';
import { wereadGatewayTool } from '@core/tools/weread_gateway.js';
import { larkReadTool } from '@core/tools/lark_read.js';
import { startWikiMcp, type WikiMcp } from './wikiMcp.js';
import { guardEngineRequests, finishEngineShutdown, startEngineResources, EngineCleanupError } from './requestLifecycle.js';

/* ───────────────────────── transport ───────────────────────── */

// Electron utilityProcess 子进程：process.parentPort 收发 main 转发的 envelope
const parentPort = (
  process as unknown as {
    parentPort: {
      on(ev: 'message', cb: (e: { data: unknown }) => void): void;
      postMessage(msg: unknown): void;
    };
  }
).parentPort;

const transport: Transport = {
  post: (msg) => parentPort.postMessage(msg),
  onMessage: (cb) => parentPort.on('message', (e) => cb(e.data as BridgeMessage)),
};

/* ───────────────────────── services ───────────────────────── */

interface Services {
  chatImageMode: NonNullable<BootstrapDTO['chatImageMode']>;
  watchedSubdirectories: Map<string, string[]>;
  recovery?: Awaited<ReturnType<typeof openRecoveryCopy>>;
  wikiMcp?: WikiMcp;
  mcpConnections: McpConnections;
  wereadConnection: WeReadConnection;
  larkSetup: LarkSetup;
  config: Config;
  hydrator: HydrationService;
  library: LibraryService;
  converters: ReturnType<typeof buildConverterPipeline>;
  skillRegistry: SkillRegistry;
  sessions: SessionManager;
  sessionStore: SessionStore;
  scheduleService: ScheduleService;
  scheduler: Scheduler;
  store: QueueStore;
  runningControllers: Map<string, AbortController>;
  workerMode: 'self' | 'external' | 'off' | 'error';
  workerError?: string;
  signal: AbortSignal;
  stop: (acceptedRequests?: Promise<unknown>) => Promise<void>;
}

// Fixed at process startup; file secrets cannot switch the recovery target.
const recoveryDirectory = process.env.PITH_WIKI_RECOVERY_COPY;
let profileLease: ReturnType<typeof acquireProfileLock> | undefined;
let svc: Services | null = null;
let startupCleanupFailure: EngineCleanupError | null = null;
let shuttingDown = false;
const watchPreviews = new Map<string, { controller: AbortController; done: Promise<unknown> }>();
const providerProbes = new Map<string, { controller: AbortController; done: Promise<unknown> }>();
let cancelStartup: (() => void) | null = null;
let preparedUpdate: { operationId: string; destination: string; targetVersion: string; lease: Awaited<ReturnType<typeof prepareUpdateBackup>> } | null = null;
function assertEngineUsable(): void {
  if (startupCleanupFailure) throw startupCleanupFailure;
  profileLease?.assertOwned();
}

function emitNotice(level: 'info' | 'warning' | 'error', text: string): void {
  bridge.emit({ kind: 'engine.notice', level, text });
}

/** Legacy provider kinds remain readable in configuration and history. */
export type DelegateKind = 'claude-code' | 'codex' | 'pi';
const DELEGATE_KINDS: readonly string[] = ['claude-code', 'codex', 'pi'];
export function isDelegateKind(kind: string | undefined): kind is DelegateKind {
  return kind !== undefined && DELEGATE_KINDS.includes(kind);
}
async function initServices(): Promise<Services> {
  assertEngineUsable();
  if (shuttingDown) throw new Error('Engine is stopping');
  const recovery = recoveryDirectory ? await openRecoveryCopy(recoveryDirectory) : undefined;
  const home = recovery?.home ?? path.resolve(pithWikiHome());
  // Anchor relative launch selections before chdir. Settings reloads and service
  // replacements must keep using the same profile/config, not home/home/config.json.
  if (!recovery) {
    const selectedConfig = configFilePath();
    process.env.PITH_WIKI_HOME = home;
    process.env.PITH_WIKI_CONFIG_PATH = selectedConfig;
  }
  let workingDirectory = home;
  let createHome = false;
  if (!recovery && !fs.existsSync(home)) {
    const snapshot = readConfigSnapshot();
    if (previewConfigFile(snapshot.data).readOnly) {
      // An absent read-only profile must not be created. Only an explicitly
      // selected absolute workspace can supply its relative-path base.
      const workspace = process.env.PITH_WIKI_WORKSPACE ?? snapshot.data.workspaceRoot;
      if (typeof workspace !== 'string' || !path.isAbsolute(workspace))
        throw new Error('只读资料目录不存在，请配置一个可访问的绝对工作区路径。');
      workingDirectory = workspace;
    } else createHome = true;
  }
  try {
    if (createHome) fs.mkdirSync(home, { recursive: true });
    process.chdir(workingDirectory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`无法打开资料目录，未启动资料处理。请检查目录和访问权限${code ? `（${code}）` : ''}。`, { cause: error });
  }

  // A normal readOnly host can still save settings/conversations. Only the
  // strictly restricted recovery Engine is exempt from profile ownership.
  if (!recovery && !profileLease) profileLease = acquireProfileLock(home);
  const config = recovery?.config ?? loadConfigFromEnv();
  const connectionConfig = recovery ? path.join(recovery.home, 'config.json') : configFilePath();
  const mcpConnections = new McpConnections(connectionConfig, config.workspaceRoot, (operationId, authorization) =>
    bridge.emit({ kind: 'mcp.authorization', operationId, ...authorization }));
  ensureWikiRoot(config);

  const library = new LibraryService(config.wikiRoot, {
    persist: !config.readOnly,
    ignoredDirs: [config.outputDir],
    // 解析失败的 .md 不再静默消失——报到通知区，用户能看到「哪个文件、为什么没进库」。
    onWarn: (m) => emitNotice('warning', `library: ${m}`),
  });
  const helper = process.platform === 'darwin' && process.env.PITH_IMAGE_TEXT_HELPER && fs.existsSync(process.env.PITH_IMAGE_TEXT_HELPER)
    ? process.env.PITH_IMAGE_TEXT_HELPER : undefined;
  const imageConverter = helper && parseInt(osRelease(), 10) >= 22 ? imageTextConverter(helper) : undefined;
  let vision: ReturnType<typeof createVisionReader>;
  if (!recovery && !config.readOnly) {
    try { vision = createVisionReader(config); }
    catch { emitNotice('warning', '视觉模型配置已变化，已暂停发送图片。请在模型设置中重新确认。'); }
  }
  const converters = buildConverterPipeline({
    wikiRoot: config.wikiRoot,
    cacheConverted: config.cacheConverted,
    extras: visualConverters(imageConverter, vision),
  });
  const soul = recovery ? { content: '', sources: [] } : loadSoul({ soulFile: config.soulFile, workspaceRoot: config.workspaceRoot });
  const skillRegistry = await buildSkillRegistry({
    skillDirs: config.skillDirs,
    onWarn: (m) => emitNotice('warning', `skill: ${m}`),
  });

  /* —— 队列 worker + watcher（同 REPL 装配） —— */
  const store = new QueueStore(config.queueStatePath);
  const runningControllers = new Map<string, AbortController>();
  let workerDone: Promise<unknown> = Promise.resolve();
  let watcherDone: Promise<unknown> = Promise.resolve();
  const backgroundErrors: unknown[] = [];
  let workerMode: Services['workerMode'] = config.queueAutoStart && !config.readOnly ? 'self' : 'off';
  let workerError: string | undefined;
  const ac = new AbortController();
  const wereadConnection = new WeReadConnection(connectionConfig, library, store, () => {
    if (ac.signal.aborted || config.readOnly || workerMode !== 'self') throw new Error('WeRead import read_only');
  });
  const larkSetup = new LarkSetup(config.workspaceRoot, (operationId, authorization) =>
    bridge.emit({ kind: 'lark.authorization', operationId, authorization }), undefined, undefined, connectionConfig, {
      library, queue: store, assertWritable: () => { if (ac.signal.aborted || config.readOnly || workerMode !== 'self') throw new LarkError('read_only'); },
    });
  let release: (() => void) | null = null;
  /* —— 定时任务（触发宿主 = 本 engine） —— */
  const scheduleService = new ScheduleService(new ScheduleStore(config.scheduleStatePath));

  // Desktop API conversations always use pi; legacy config values remain readable.
  const securityHooks: SecurityHooks | undefined = createSecurityHooks(config, (msg, kind) =>
    emitNotice(kind === 'warning' ? 'warning' : 'info', `🔒 ${msg}`));
  let piCoreRuntime: Awaited<ReturnType<typeof ResolvePiModels>> | null = null;
  let piCoreError = 'API 对话模型尚未配置，请在设置中选择模型。';
  if (!recovery && config.providerKind === 'openai') {
    try {
      const { resolvePiModels } = await import('@core/llm/piAiTransport.js');
      piCoreRuntime = await resolvePiModels(config);
      console.log(`[pith/route] agent loop → pi-agent-core | model=${config.model} custom=${piCoreRuntime.custom}`);
    } catch (err) {
      piCoreError = `API 对话模型初始化失败，请检查模型配置：${(err as Error).message}`;
      // Reading existing documents and correcting settings must remain available.
      emitNotice('error', piCoreError);
    }
  }

  const chatRuntime = piCoreRuntime ? {
    kind: 'api' as const,
    id: createHash('sha256').update(JSON.stringify([config.activeProvider, config.model, config.baseURL, config.piProvider ?? ''])).digest('hex'),
    provider: config.activeProvider || 'API', model: config.model,
  } : undefined;

  /* —— SessionManager —— */
  const telemetry = await createTelemetry({ ...config.telemetry,
    apiKey: config.telemetry?.apiKeyEnv ? process.env[config.telemetry.apiKeyEnv] ?? config.secrets[config.telemetry.apiKeyEnv] : undefined });
  const hydrator = createHydrationService(config, library, { telemetry,
    onSecurityNotice: (msg, kind) => emitNotice(kind === 'warning' ? 'warning' : 'info', `🔒 ${msg}`),
  });
  const sessionStore = new SessionStore(path.join(home, 'sessions'));
  const agentFactory: AgentFactory = (sessionId, approvals, origin, scheduledOutput) => {
    // 写文件落点：知识库 output collection 的绝对路径。
    const outputDir = scheduledOutput
      ? path.join(config.wikiRoot, config.digestCollection, scheduledOutput.subpath)
      : path.join(config.wikiRoot, config.digestCollection);
    const outputPrompt = scheduledOutput
      ? `\n\n本会话属于定时任务「${scheduledOutput.subpath}」。所有产物必须写到 ${outputDir}/，` +
        `不要写到 output 根目录。write_file 的相对路径以此任务目录为根。日报和报告使用 Markdown，` +
        `文件名可用日期；系统会自动归档并加入 Wiki 检索。`
      : '';
    const withOutput = (agent: AgentLike): AgentLike => scheduledOutput && !config.readOnly
      ? new ScheduledOutputAgent(agent, library, scheduledOutput, config.digestCollection, { sessionId,
        publishOutput: (file, bytes, publish, stagingPath) => sessions.publishOutput(sessionId, config.workspaceRoot, file, bytes, publish, stagingPath),
        assertHistoryAccess: history => library.assertReadableReferences(() => sessionSourceReferences(history(), config.workspaceRoot)) }) : agent;

    let writer: AgentLike;
    let model: string;
    let provider: string | undefined;

    if (!piCoreRuntime || !chatRuntime) throw new Error(piCoreError);
    {
      const ctx = buildContext(
        config,
        library,
        {
          hydrator,
          converterRegistry: converters.registry,
          converterCache: converters.cache,
          skillRegistry,
          scheduleService,
          requestCommandApproval: (cmd, argv, signal) => approvals.request('exec', cmd, argv, signal),
          origin,
          scheduledOutput,
          publishOutput: (file, bytes, publish, stagingPath) => sessions.publishOutput(sessionId, config.workspaceRoot, file, bytes, publish, stagingPath),
        },
      );
      const extraTools = skillRegistry.list().length > 0 ? [makeSkillTool(skillRegistry)] : [];
      if (skillRegistry.allowedCommands().size > 0) extraTools.push(runCommandTool);
      if (skillRegistry.allowedHosts().size > 0) extraTools.push(httpRequestTool);
      extraTools.push(...scheduleTools);
      console.log(
        `[pith/route] chat → pi-agent-core loop | ` +
          `provider=${config.activeProvider || '(top-level)'} ` +
          `model=${config.model} baseURL=${config.baseURL}`,
      );
      const mkPi = (systemPrompt: string): AgentLike => {
        if (!piCoreRuntime) throw new Error(piCoreError);
        const loadMcp = async () => {
          if (config.readOnly) return [];
          const readingTools: Array<typeof wereadGatewayTool | typeof larkReadTool> = [];
          try { if (wereadConnection.status().status === 'ready') readingTools.push(wereadGatewayTool); } catch { /* Invalid service config never blocks local chat. */ }
          try { if (larkSetup.status().status === 'ready') readingTools.push(larkReadTool); } catch { /* Local chat remains available. */ }
          if (origin !== 'interactive') return readingTools;
          try {
            return [...readingTools, ...await mcpConnections.agentTools(async (label, preview, signal) =>
              await approvals.request('mcp', label, preview, signal) === 'yes')];
          } catch {
            emitNotice('warning', 'MCP 工具当前不可用，请在技能与接入中检查连接；本地对话仍可使用。');
            return readingTools;
          }
        };
        return new PiCoreAgent({
          assertHistoryAccess: history => library.assertReadableReferences(() => [{ sessionId }, ...sessionSourceReferences(history(), config.workspaceRoot)]),
          telemetry,
          models: piCoreRuntime.models,
          model: piCoreRuntime.model,
          systemPrompt,
          // 同一批 pith 工具（含 skill / run_command / http_request / schedule），
          // 同一个 ToolContext —— 沙箱、审批（run_command）、scope 全都跟着过来。
          tools: toToolSpecs([...ALL_TOOLS, ...extraTools], ctx),
          getTools: async scope => toToolSpecs([...ALL_TOOLS, ...extraTools, ...await loadMcp()], { ...ctx, scope }),
          maxToolTurns: config.maxSteps,
          requestTimeoutMs: config.requestTimeoutMs,
          maxContextTokens: config.maxContextTokens,
          apiKey: config.apiKey || undefined,
          customEndpoint: piCoreRuntime.custom,
          ...(imageConverter ? { recognizeImage: async (image, signal) => {
            const ext = image.mimeType === 'image/png' ? 'png' : 'jpg';
            try {
              const { content } = await imageConverter.convert({
                filePath: path.join(home, `chat-image.${ext}`),
                bytes: Buffer.from(image.data, 'base64'),
              }, { signal });
              return content;
            } catch (error) {
              if (error instanceof EmptyConversionError) throw new Error('图片未识别到文字。请换一张清晰的截图，或改用支持图片的模型。');
              throw error;
            }
          } } : {}),
          ...(securityHooks ? { security: securityHooks } : {}),
          buildScopePreamble: (question, scope) => buildScopePreamble(ctx, question, scope),
        });
      };
      writer = mkPi(composeSystemPrompt(defaultSystemPrompt, soul) + outputPrompt);
      model = config.model;
      provider = config.activeProvider || undefined;
    }

    return { agent: withOutput(writer), model, provider, runtime: chatRuntime };
  };
  const sessions = new SessionManager(
    sessionStore,
    agentFactory,
    evt => {
      if (runningControllers.size && (evt.kind === 'session.approvalRequest' || evt.kind === 'session.approvalSettled')) {
        store.mutate(state => {
          const job = Object.values(state.jobs).find(job => job.scheduled && job.status === 'running' && job.sessionId === evt.sessionId);
          if (!job) return;
          job.approvalPending = evt.kind === 'session.approvalRequest';
          job.stage = job.approvalPending ? '等待工具操作确认，请打开运行会话' : '执行定时任务';
        });
      }
      bridge.emit(evt);
    },
    path.join(config.wikiRoot, config.digestCollection), // write_file 落点根：把相对路径还原成绝对路径
    () => chatRuntime,
    telemetry,
    (history, sessionId) => library.assertReadableReferences(() => [{ sessionId }, ...sessionSourceReferences(history(), config.workspaceRoot)]),
  );

  const scheduler = new Scheduler(
    scheduleService,
    store,
    (evt) => bridge.emit(evt),
    (msg) => emitNotice('warning', msg),
    config.digestCollection,
  );

  let digestTimer: ReturnType<typeof setInterval> | null = null;
  let stopPromise: Promise<void> | null = null;

  const watchTargets: ResolvedWatchTarget[] = [];
  const services: Services = {
    chatImageMode: piCoreRuntime?.model.input.includes('image') ? 'vision' : piCoreRuntime && imageConverter ? 'ocr' : 'unsupported',
    watchedSubdirectories: new Map(),
    recovery,
    mcpConnections,
    wereadConnection,
    larkSetup,
    config,
    hydrator,
    library,
    converters,
    skillRegistry,
    sessions,
    sessionStore,
    scheduleService,
    scheduler,
    store,
    runningControllers,
    workerMode,
    workerError,
    signal: ac.signal,
    stop: (acceptedRequests) => {
      if (stopPromise) return stopPromise;
      services.workerMode = 'off';
      for (const stop of [() => { if (digestTimer) clearInterval(digestTimer); }, () => scheduler.stop(), () => ac.abort()]) {
        try { stop(); } catch (error) { backgroundErrors.push(error); }
      }
      stopPromise = (async () => {
        // Interactive turns also own tools and session writes, not just queue jobs.
        try { await finishEngineShutdown({
          pending: [services.wikiMcp?.close(), mcpConnections.close(), wereadConnection.close(), larkSetup.close(), Promise.resolve().then(() => sessions.drain()), workerDone, watcherDone, acceptedRequests],
          backgroundErrors,
          flush: () => library.flushIndex(),
          release: () => release?.(),
        }); } finally { await telemetry.close(); }
      })();
      return stopPromise;
    },
  };

  const cancelThisStartup = () => ac.abort();
  const completedTasks = observeTaskCompletions(queueDigest(services));
  cancelStartup = cancelThisStartup;
  try {
    await startEngineResources(async () => {
      if (shuttingDown) throw new Error('Engine is stopping');
      if (config.queueAutoStart && !config.readOnly) {
        ensureQueueDirs(config);
        if (config.watchAutoStart) {
          for (const target of config.watchDirs.filter(w => w.enabled !== false)) {
            const resolved = resolveWatchTarget(target, {
              workspaceRoot: config.workspaceRoot, wikiRoot: config.wikiRoot,
              maxPayloadBytes: config.maxToolPayloadBytes, readOnly: config.readOnly,
              additionalReadPaths: config.additionalReadPaths,
            });
            if (!resolved.collection && resolved.collectionFromSubdir && resolved.recursive) watchTargets.push(resolved);
          }
        }
        try { release = store.acquireLock(); }
        catch (error) {
          if (!(error instanceof QueueLockedError)) throw error;
          workerMode = 'external';
          emitNotice('info', `queue: an existing worker holds the lock (pid=${error.lockingPid})`);
        }
        if (release) {
          try { observeSourceLocations(library, { ...config, maxPayloadBytes: config.maxToolPayloadBytes }); }
          catch (error) {
            // Unsafe/missing identity metadata stops automatic work, not local reading.
            workerMode = 'error';
            workerError = `来源位置记录无法核对，自动处理已暂停：${(error as Error).message}`;
            release(); release = null;
            emitNotice('error', workerError);
          }
        }
        if (release) {
          if (config.watchAutoStart && config.watchDirs.length > 0) {
            let ready!: () => void;
            let failed!: (error: unknown) => void;
            const watcherReady = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; });
            watcherDone = runWatcher({
              resolvePlaceholder: helper
                ? watchPlaceholderResolver(helper) : undefined,
              onReady: ready,
              store,
              targets: config.watchDirs,
              safety: {
                workspaceRoot: config.workspaceRoot,
                wikiRoot: config.wikiRoot,
                maxPayloadBytes: config.maxToolPayloadBytes,
                readOnly: config.readOnly,
                additionalReadPaths: config.additionalReadPaths,
              },
              signal: ac.signal,
              extensions: converters.registry.extensions(),
              log: () => {},
            }).catch((err: Error) => {
              backgroundErrors.push(err);
              failed(err);
              workerMode = 'error';
              workerError = `文件监听已停止，请重启应用：${err.message}`;
              services.workerMode = workerMode; services.workerError = workerError;
              scheduler.stop();
              ac.abort();
              emitNotice('error', `watcher failed: ${err.message}`);
            }).then(() => { failed(new Error('File watching stopped before startup completed')); });
            await watcherReady;
          }
          if (ac.signal.aborted) throw new Error('Engine startup was cancelled');
          workerDone = runQueue({
            telemetry,
            readSourceBytes: helper
              ? sourceBytesReader(helper) : undefined,
            checkSourceAvailability: helper
              ? sourceAvailabilityChecker(helper) : undefined,
            store,
            runningControllers,
            executeScheduled: async (job, signal, waitForApproval) => {
              const task = job.scheduled!;
              return sessions.runScheduled(task.input, task.title, {
                requireApproval: task.requireApproval, signal, waitForApproval,
                scheduledOutput: { taskId: task.taskId, subpath: task.outputSubpath, firedAt: task.fireTime },
                onSession: sessionId => store.mutate(state => {
                  state.jobs[job.id].sessionId = sessionId;
                  state.jobs[job.id].stage = task.requireApproval ? '执行中，工具操作可能需要确认' : '执行定时任务';
                }),
              });
            },
            onJobSettled: job => {
              scheduler.reconcile(job);
              if (job.status === 'completed' && job.finalEntryId && job.file)
                observeSourceLocations(library, { ...config, maxPayloadBytes: config.maxToolPayloadBytes }, job.file);
            },
            hydrator,
            library,
            converterRegistry: converters.registry,
            cache: converters.cache,
            concurrency: config.queueConcurrency,
            maxAttempts: config.queueMaxAttempts,
            backoffMs: [5_000, 30_000, 120_000],
            logDir: config.queueLogDir,
            signal: ac.signal,
            log: () => {},
            idleBehavior: 'wait',
          }).catch((err: Error) => {
            backgroundErrors.push(err);
            workerMode = 'error';
            workerError = err.message;
            services.workerMode = 'error'; services.workerError = err.message;
            scheduler.stop();
            ac.abort();
            emitNotice('error', `queue worker crashed: ${err.message}`);
          });

          // Surface immediate queue recovery/startup failures before publishing ready.
          await Promise.resolve();
          if (backgroundErrors.length) throw backgroundErrors[0];
        }
      }
      if (shuttingDown || ac.signal.aborted) throw new Error('Engine startup was cancelled');
      services.workerMode = workerMode;
      services.workerError = workerError;
      // 队列变化推送：2s 比对一次 digest，变了才广播。替代 renderer 侧的盲轮询，
      // 也让侧边栏 Collections 能跟着后台水合实时长出来。
      // Stat only the watched roots on idle ticks. A direct child add, rename
      // or removal changes its parent's revision even when no file was queued.
      const rootRevision = () => watchTargets.map(target => {
        try {
          const stat = fs.statSync(target.path, { bigint: true });
          return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
        } catch { return 'unavailable'; }
      }).join('|');
      let lastRevision = rootRevision();
      services.watchedSubdirectories = watchSubdirectoryFolders(watchTargets);
      let lastDigestJson = '';
      digestTimer = setInterval(() => {
        try {
          const digest = queueDigest(services);
          const count = completedTasks(digest);
          if (count && config.notifications.enabled && !recovery && !ac.signal.aborted)
            bridge.emit({ kind: 'tasks.completed', count, sound: config.notifications.sound });
          const json = JSON.stringify(digest);
          if (json !== lastDigestJson) {
            lastDigestJson = json;
            bridge.emit({ kind: 'queue.update', digest });
          }
        } catch {
          /* state.json 短暂不可读时跳过本拍 */
        }
        if (!ac.signal.aborted && watchTargets.length) {
          const revision = rootRevision();
          if (revision !== lastRevision) {
            try {
              const folders = watchSubdirectoryFolders(watchTargets);
              const previous = services.watchedSubdirectories;
              services.watchedSubdirectories = folders;
              lastRevision = revision;
              if (!isDeepStrictEqual(folders, previous)) bridge.emit({ kind: 'library.collectionsChanged' });
            } catch {
              // Keep the last snapshot and retry on the next tick.
            }
          }
        }
      }, 2000);

      // 定时任务触发循环：启动即补跑一拍关机期间错过的触发，再进入 30s 周期。
      if (workerMode === 'self') scheduler.start();
      if (!recovery && !ac.signal.aborted && config.wikiMcpEnabled) {
        services.wikiMcp = await startWikiMcp(buildContext(config, library, {
          hydrator, converterRegistry: converters.registry, converterCache: converters.cache,
        }));
      }

    }, async startupError => {
      try { await services.stop(); }
      catch (cleanupError) {
        // Shutdown reports operational failures too. If its only failure is the
        // very startup error already reported, every close/flush/release succeeded.
        if (!(startupError instanceof WatcherCloseError) && cleanupError instanceof AggregateError &&
            cleanupError.errors.every(error => error === startupError)) return;
        throw cleanupError;
      }
    });
  } catch (error) {
    if (error instanceof EngineCleanupError) startupCleanupFailure = error;
    throw error;
  } finally {
    if (cancelStartup === cancelThisStartup) cancelStartup = null;
  }

  return services;
}

/* ───────────────────────── request handlers ───────────────────────── */

function requireSvc(): Services {
  if (!svc) throw new Error('engine not initialized');
  return svc;
}

function readSafety(s: Services) {
  return { ...s.config, maxPayloadBytes: s.config.maxToolPayloadBytes,
    assertReadPath: (file: string) => s.library.assertReadablePath(file),
    ...(s.recovery ? { mapReadPath: s.recovery.mapReadPath, sourceIdentity: s.recovery.identity } : {}) };
}

function relTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '';
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

const sourceWarnings = new WeakSet<Services>();
function pendingSources(s: Services, collection?: string): { documents: SourceDocument[]; warning?: string } {
  try {
    const documents = listSourceDocuments(s.library, s.store, readSafety(s), {
      collection, outputCollection: s.config.digestCollection, excludedPaths: [s.config.outputDir],
    });
    sourceWarnings.delete(s);
    return { documents };
  } catch {
    const warning = '原文任务记录暂不可读，部分原文未参与列表和搜索。已有 Wiki 仍可查看，请在仪表盘核对任务状态。';
    if (!sourceWarnings.has(s)) { sourceWarnings.add(s); emitNotice('warning', warning); }
    return { documents: [], warning };
  }
}
function sourceSummary(document: SourceDocument): EntrySummary {
  return { id: document.jobId, sourceJobId: document.jobId, sourceStatus: document.status, sourceProcessing: document.processing,
    ...sourceDirectory(document, directoryConfig()),
    collection: document.collection, subpath: document.subpath, title: document.title, summary: '', tags: [], sourceType: 'file', updated: document.updated };
}

function outputSummary(file: OutputFile, collection: string): EntrySummary {
  return { id: `file:${file.path}`, wikiPath: file.path, outputFile: { bytes: file.bytes, extension: file.extension },
    collection, subpath: file.subpath, title: file.name, summary: '', tags: [], sourceType: 'output', updated: file.updated };
}

function extraOutputFiles(s: Services): OutputFile[] {
  const known = new Set(s.library.list(s.config.digestCollection).map(entry => entry.wikiPath));
  const result = listOutputFiles(s.library, s.config.digestCollection);
  if (result.warnings.length) emitNotice('warning', `部分输出未能列出：${result.warnings.slice(0, 3).join('；')}`);
  return result.files.filter(file => !known.has(file.path));
}

function directoryConfig() {
  const s = requireSvc();
  if (!s.recovery) return s.config;
  const layout = s.recovery.manifest.layout;
  return { ...s.config, workspaceRoot: layout.workspaceRoot, wikiRoot: layout.wikiRoot, additionalReadPaths: layout.additionalReadPaths };
}

function entrySummary(e: {
  id: string;
  wikiPath?: string;
  collection: string;
  subpath?: string;
  title: string;
  summary: string;
  tags: string[];
  source: { type: string; value?: string };
  updated: string;
  date?: string;
}): EntrySummary {
  return {
    ...sourceDirectory(e, directoryConfig()),
    id: e.id,
    wikiPath: e.wikiPath,
    collection: e.collection,
    subpath: e.subpath,
    title: e.title,
    summary: e.summary,
    tags: e.tags,
    sourceType: e.source.type,
    updated: relTime(e.updated),
    date: e.date,
  };
}

function originalImagePath(library: LibraryService, source: import('@core/wiki/types.js').Source): string | undefined {
  if (!source.original) return undefined;
  try { return retainedImagePath(library.getWikiRoot(), source.original); } catch { return undefined; }
}

function watchSet(config: Config): Set<string> {
  const out = new Set<string>();
  for (const wd of config.watchDirs) {
    if (wd.enabled === false) continue;
    if (wd.collection) out.add(wd.collection);
    if (wd.fallbackCollection) out.add(wd.fallbackCollection);
    if (wd.collectionFromSubdir) {
      try {
        for (const ent of fs.readdirSync(wd.path, { withFileTypes: true })) {
          if (ent.isDirectory() && !ent.name.startsWith('.'))
            out.add(wd.subdirAlias?.[ent.name] ?? ent.name);
        }
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

function scheduleTaskToDTO(
  svc: ScheduleService,
  task: ReturnType<ScheduleService['list']>[number],
  calendarMonth?: string,
): ScheduledTaskDTO {
  const now = new Date();
  const next = svc.nextFire(task, now);
  const month = calendarMonth ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const upcoming = svc.calendarFires(task, month, now);
  return {
    id: task.id,
    title: task.title ?? task.input.split('\n')[0].slice(0, 48),
    input: task.input,
    schedule: task.schedule as ScheduleSpecDTO,
    enabled: task.enabled,
    catchUp: task.catchUp,
    requireApproval: task.requireApproval,
    review: task.review,
    nextFire: next ? next.toISOString() : null,
    upcomingFires: upcoming,
    timeZonePreview: svc.timeZonePreview(task, now),
    runCount: task.runs.length,
    runs: task.runs.slice().reverse(),
  };
}

function queueDigest(s: Services): QueueDigestDTO {
  return readTaskDigest(s.store, s.library, s.workerMode, s.workerError, !s.config.readOnly, s.recovery?.identity,
    id => s.sessions.assertReadable(id));
}

async function handle(req: EngineRequest): Promise<unknown> {
  if (recoveryDirectory && !isRecoveryReadRequest(req.kind)) throw new Error('副本演练仅允许本地阅读；不会修改资料、运行任务或访问外部服务。');
  if (req.kind === 'app.updateStatus' || req.kind === 'app.prepareUpdate' || req.kind === 'app.resumeUpdate') {
    if (typeof req.operationId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(req.operationId)) throw new Error('Invalid update operation');
    const prepared = preparedUpdate;
    if (req.kind === 'app.updateStatus') return prepared?.operationId === req.operationId
      ? { status: 'prepared', targetVersion: prepared.targetVersion, backup: prepared.lease.result }
      : { status: maintenanceActive(req.operationId) ? 'preparing' : 'none' };
    if (req.kind === 'app.resumeUpdate') {
      if (!prepared || prepared.operationId !== req.operationId) throw new Error('Update preparation does not match');
      try { await prepared.lease.resume(); preparedUpdate = null; return { ok: true }; }
      catch (error) { if (error instanceof EngineCleanupError) startupCleanupFailure = error; throw error; }
    }
    if (typeof req.destination !== 'string' || !path.isAbsolute(req.destination) || req.destination.includes('\0') ||
        !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(req.targetVersion)) throw new Error('Invalid update preparation');
    if (prepared) {
      if (prepared.operationId !== req.operationId || prepared.destination !== req.destination || prepared.targetVersion !== req.targetVersion)
        throw new Error('Another update preparation is already held');
      return { status: 'prepared', targetVersion: prepared.targetVersion, backup: prepared.lease.result };
    }
    const s = requireSvc();
    if (s.sessions.hasActiveTurns() || s.runningControllers.size || Object.values(s.store.load().jobs).some(job => job.status === 'running'))
      return { status: 'busy', reason: 'tasks' };
    if (s.workerMode === 'external' || s.workerMode === 'error') return { status: 'busy', reason: 'executor' };
    try {
      return await runMaintenance(req.operationId, async signal => {
        const lease = await prepareUpdateBackup(s.config, req.destination, settingsHost(), { signal,
          onPhase: phase => bridge.emit({ kind: 'maintenance.progress', operationId: req.operationId, phase }) });
        // Cancellation may race the final verified-copy receipt. Resume before
        // returning it as cancelled; never leave an unowned frozen writer gate.
        if (signal.aborted) { await lease.resume(); signal.throwIfAborted(); }
        preparedUpdate = { operationId: req.operationId, destination: req.destination, targetVersion: req.targetVersion, lease };
        return { status: 'prepared', targetVersion: req.targetVersion, backup: lease.result };
      });
    } catch (error) { if (error instanceof EngineCleanupError) startupCleanupFailure = error; throw error; }
  }
  switch (req.kind) {
    case 'app.bootstrap': {
      const s = requireSvc();
      const providers = Object.entries(s.config.providers ?? {}).filter(([, p]) => (p.kind ?? 'openai') === 'openai').map(([name, p]) => ({
        name,
        model: (p as { model?: string }).model ?? s.config.model,
        hasKey: Boolean(
          (p as { apiKey?: string; apiKeyEnv?: string }).apiKey ||
          process.env[(p as { apiKeyEnv?: string }).apiKeyEnv ?? ''],
        ),
      }));
      return {
        ready: s.config.apiKey.length > 0,
        chatImageMode: s.chatImageMode,
        importExtensions: s.converters.registry.extensions(),
        // 委托型 CLI（claude-code/codex）没有 apiKey（走订阅），不该被当成"未配置"而弹引导页
        needsOnboarding: !s.recovery && s.config.apiKey.length === 0 && s.config.providerKind === 'openai',
        recoveryCopy: s.recovery?.directory,
        provider: s.config.activeProvider || 'deepseek',
        model: s.config.model,
        wikiRoot: s.config.wikiRoot,
        workspaceRoot: s.config.workspaceRoot,
        providers,
      };
    }
    case 'app.saveOnboarding': {
      await saveOnboarding(req.provider, req.baseURL, req.model, req.apiKey);
      return { ok: true };
    }
    case 'session.create':
      return requireSvc().sessions.create(req.provider, { reviewMode: req.reviewMode });
    case 'session.selectRuntime':
      return requireSvc().sessions.selectRuntime(req.sessionId, req.runtimeId, req.expectedRevision);
    case 'session.setReviewMode':
      throw new Error('自动审稿已移除；历史会话和审稿记录仍保留。');
    case 'session.list':
      return requireSvc().sessions.list();
    case 'session.resume':
      return requireSvc().sessions.resume(req.sessionId);
    case 'session.rename':
      return { ok: true, title: requireSvc().sessions.rename(req.sessionId, req.title) };
    case 'session.delete':
      return requireSvc().sessions.delete(req.sessionId);
    case 'session.send': {
      const s = requireSvc();
      if (req.images !== undefined && (!Array.isArray(req.images) || req.images.length > MAX_CHAT_IMAGES
        || !Array.from(req.images).every(isChatImage))) {
        throw new Error('图片附件无效。每条消息最多可发送 4 张 PNG 或 JPEG 图片。');
      }
      if (req.images?.length && s.chatImageMode === 'unsupported') throw new Error('当前模型无法读取图片。请选择支持图片的模型。');
      s.sessions.startTurn(req.sessionId, req.text, req.scope, req.images);
      return { accepted: true };
    }
    case 'session.abort':
      requireSvc().sessions.abort(req.sessionId);
      return { ok: true };
    case 'session.reset':
      requireSvc().sessions.reset(req.sessionId);
      return { ok: true };
    case 'session.digest': {
      const s = requireSvc();
      if (s.config.readOnly) throw new Error('Wiki digest read_only');
      const snap = s.sessions.snapshot(req.sessionId);
      if (!snap) throw new Error('nothing to digest — the conversation is empty');
      const entry = await s.hydrator.hydrate({
        rawContent: snap,
        collectionId: req.collection ?? s.config.digestCollection ?? 'output',
        autoLink: true,
        source: { type: 'inline' },
        mode: 'conversation',
        signal: s.signal,
        assertCurrent: () => s.sessions.assertReadable(req.sessionId),
      });
      s.signal.throwIfAborted();
      s.sessions.assertReadable(req.sessionId);
      const saved = s.library.putNew({ ...entry, sourceSessionId: req.sessionId });
      return { id: saved.id, collection: saved.collection, title: saved.title };
    }
    case 'approval.answer':
      requireSvc().sessions.answerApproval(req.approvalId, req.answer);
      return { ok: true };
    case 'wikiMcp.status': return requireSvc().wikiMcp?.status ?? { state: 'disabled' };
    case 'library.importFiles': {
      const s = requireSvc();
      const results = await importFiles({
        library: s.library, store: s.store, registry: s.converters.registry,
        output: s.config.digestCollection, outputDir: s.config.outputDir,
        signal: AbortSignal.any([s.signal, AbortSignal.timeout(90_000)]),
        writable: () => !s.config.readOnly && s.workerMode === 'self',
      }, req.collection, req.files);
      bridge.emit({ kind: 'queue.update', digest: queueDigest(s) });
      return results;
    }
    case 'library.collections': {
      const s = requireSvc();
      s.library.refreshIfStale(); // 捕捉 write_file 等绕过 put 的直接写盘（如定时任务写 output）
      const watch = watchSet(s.config);
      const output = s.config.digestCollection;
      const byCol = new Map<string, number>();
      for (const id of s.watchedSubdirectories.keys()) byCol.set(id, 0);
      for (const e of s.library.list()) byCol.set(e.collection, (byCol.get(e.collection) ?? 0) + 1);
      for (const source of pendingSources(s).documents) byCol.set(source.collection, (byCol.get(source.collection) ?? 0) + 1);
      byCol.set(output, (byCol.get(output) ?? 0) + extraOutputFiles(s).length);
      return [...byCol.entries()]
        .map(([id, count]) => ({ id, count, watch: watch.has(id), output: id === output,
          folderPaths: count === 0 && id !== output ? s.watchedSubdirectories.get(id) ?? [] : collectionFolders(s.config, id) }))
        .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
    }
    case 'library.entries': {
      const s = requireSvc();
      s.library.refreshIfStale(); // 同上：点开 collection 时确保看到刚写入的新文件
      return [...s.library.list(req.collection).map(entrySummary), ...pendingSources(s, req.collection).documents.map(sourceSummary),
        ...(!req.collection || req.collection === s.config.digestCollection ? extraOutputFiles(s).map(file => outputSummary(file, s.config.digestCollection)) : [])]
        .sort((a, b) => b.updated.localeCompare(a.updated));
    }
    case 'library.mentionTree': {
      const s = requireSvc();
      s.library.refreshIfStale();
      // CLI buildMentionTree 的可序列化翻版：Map → Record。按 [collection, ...subpath]
      // 把条目铺进目录树，每层记 count（含子树），叶子挂条目。renderer 用来渲染引用选择器。
      const root: MentionNodeDTO = { dirs: {}, entries: [], count: 0 };
      for (const e of [...s.library.list(), ...pendingSources(s).documents.map(document => ({ ...sourceSummary(document), subpath: document.subpath }))]) {
        const segs = [e.collection, ...(e.subpath ? e.subpath.split('/') : [])];
        let node = root;
        node.count += 1;
        for (const seg of segs) {
          let child = node.dirs[seg];
          if (!child) {
            child = { dirs: {}, entries: [], count: 0 };
            node.dirs[seg] = child;
          }
          child.count += 1;
          node = child;
        }
        node.entries.push({ id: e.id, title: e.title, collection: e.collection, wikiPath: e.wikiPath, ...('sourceJobId' in e ? { sourceJobId: e.sourceJobId } : {}) });
      }
      const tree: MentionTreeDTO = { root };
      return tree;
    }
    case 'library.entry': {
      const s = requireSvc();
      s.library.refreshIfStale();
      const e = s.library.get(req.id, req.collection, req.wikiPath);
      if (!e && req.wikiPath && req.wikiPath.split('/')[0] === s.config.digestCollection) {
        const file = statOutputFile(s.library, s.config.digestCollection, req.wikiPath);
        let content = '', reason: string | undefined, imageDataUrl: string | undefined, pdfBase64: string | undefined, truncated = false;
        try {
          const snapshot = readOutputFile(s.library, s.config.digestCollection, req.wikiPath);
          file.bytes = snapshot.raw.length; file.updated = snapshot.updated;
          imageDataUrl = outputImageDataUrl(snapshot.raw);
          if (snapshot.raw.subarray(0, 5).equals(Buffer.from('%PDF-'))) pdfBase64 = snapshot.raw.toString('base64');
          if (!imageDataUrl && !pdfBase64) {
            const text = outputText(snapshot.raw);
            if (text === undefined) reason = '此文件不支持文本预览，可以导出副本或在文件管理器中查看。';
            else { content = text.slice(0, 64000); truncated = content.length < text.length; }
          }
        } catch (error) { reason = (error as Error).message; }
        return { ...outputSummary(file, s.config.digestCollection), content, raw: '', links: [], backlinks: [],
          outputPreview: { truncated, reason, imageDataUrl, pdfBase64 }, sourceValue: path.join(s.config.wikiRoot, req.wikiPath) } satisfies EntryDetail;
      }
      if (!e) throw new Error(`资料不存在或 ID 有歧义，请从资料列表选择具体文件：${req.id}`);
      const idx = s.library.linkIndex().get(e.id);
      const raw = [
        '---',
        `id: ${e.id}`,
        `collection: ${e.collection}`,
        `title: ${e.title}`,
        `tags: [${e.tags.join(', ')}]`,
        `links: [${e.links.join(', ')}]`,
        `source: ${e.source.type}${'value' in e.source && e.source.value ? ` (${e.source.value})` : ''}`,
        `updated: ${e.updated}`,
        '---',
        '',
        e.content,
      ].join('\n');
      const detail: EntryDetail = {
        ...entrySummary(e),
        canRelocateSource: !s.config.readOnly && canConfirmSourceLocation(s.config.wikiRoot, e),
        ingestedAt: e.ingestedAt,
        date: e.date,
        related: [...new Set([...e.links, ...(idx?.backward ?? [])])]
          .map(id => s.library.get(id)).filter((item): item is NonNullable<typeof item> => item !== null).map(entrySummary),
        updated: e.updated,
        content: e.content,
        links: e.links,
        backlinks: idx?.backward ?? [],
        sourceValue: 'value' in e.source ? (e.source.value as string | undefined) : undefined,
        sourceOpenPath: s.recovery ? undefined : originalImagePath(s.library, e.source),
        compressionRatio: e.compressionRatio,
        raw,
        versionOf: e.versionOf,
      };
      return detail;
    }
    case 'library.search': {
      const s = requireSvc();
      const options = normalizeLibrarySearch(req);
      const recent = isRecentLibrarySearch(options);
      const result = searchLibraryCandidates(s.library, options, readSafety(s));
      const sources = pendingSources(s, options.collection);
      const raw = searchSourceDocuments(options.sourceType && options.sourceType !== 'file' ? [] : sources.documents, options.query,
        readSafety(s), options.includeOriginals !== false, Infinity);
      const outputs = (!options.collection || options.collection === s.config.digestCollection) && (!options.sourceType || options.sourceType === 'file')
        ? searchOutputFiles(s.library, s.config.digestCollection, extraOutputFiles(s), options.query, undefined, options.includeOriginals !== false)
        : { hits: [], unsearched: 0 };
      // Sort real timestamps before turning them into relative display labels.
      const candidates = [...result.hits.map(hit => ({ ...hit, timestamp: hit.entry.ingestedAt ?? hit.entry.updated, entry: entrySummary(hit.entry) })),
        ...outputs.hits.map(hit => ({ entry: outputSummary(hit.file, s.config.digestCollection), timestamp: hit.file.updated, snippet: !options.query.trim() ? '' : hit.snippet, score: !options.query.trim() ? 0 : hit.score, matchedIn: 'output' as const })),
        ...raw.hits.map(hit => ({ entry: sourceSummary(hit.document), timestamp: hit.document.enqueuedAt, snippet: hit.snippet, score: hit.score, matchedIn: 'source' as const }))]
        .sort((a, b) => b.score - a.score || b.timestamp.localeCompare(a.timestamp) || (a.entry.wikiPath ?? a.entry.id).localeCompare(b.entry.wikiPath ?? b.entry.id));
      const hits = candidates.filter(hit => matchesTagFilter(hit.entry.tags, options.tags, options.untagged));
      return { hits: hits.slice(options.offset, options.offset + (recent ? 10 : 100)).map(({ timestamp: _timestamp, ...hit }) => hit), total: hits.length,
        ...collectTagFacets(candidates.map(hit => hit.entry), options.tags, options.untagged),
        sourceWarning: [sources.warning, outputs.unsearched ? `${outputs.unsearched} 个输出文件未完成全文搜索，仍可按文件名查找。` : undefined].filter(Boolean).join(' ') || undefined,
        sourceUnavailable: result.sourceUnavailable + raw.sourceUnavailable, sourceTruncated: result.sourceTruncated + raw.sourceTruncated };
    }
    case 'library.sourceDocument': {
      const s = requireSvc();
      const document = pendingSources(s).documents.find(source => source.jobId === req.jobId);
      if (!document) {
        const job = s.store.load().jobs[req.jobId];
        const entry = resolveSourceWiki(s.library, job, s.config.digestCollection);
        if (entry) return handle({ kind: 'library.entry', id: entry.id, wikiPath: entry.wikiPath, collection: entry.collection });
        throw new Error('资料已变化或暂不可访问，请刷新列表后重新选择。');
      }
      const preview = readSourceDocument(document, readSafety(s));
      return { ...sourceSummary(document), ingestedAt: document.enqueuedAt, content: preview.text, sourcePreview: preview,
        links: [], backlinks: [], sourceValue: document.source.value, sourceOpenPath: s.recovery ? undefined : originalImagePath(s.library, document.source), raw: preview.text } satisfies EntryDetail;
    }
    case 'library.source': {
      const s = requireSvc();
      s.library.refreshIfStale();
      const entry = s.library.get(req.id, req.collection, req.wikiPath);
      if (!entry) throw new Error('资料不存在或引用有歧义，请重新选择文件。');
      return readEntrySource(entry, readSafety(s));
    }
    case 'library.exportPreview': return readWikiExport(requireSvc().library, req.wikiPath);
    case 'library.resolveOutput': {
      const s = requireSvc(), file = outputPathFromAbsolute(s.library, s.config.digestCollection, req.path);
      s.library.refreshIfStale();
      const entry = s.library.list(s.config.digestCollection).find(item => item.wikiPath === file);
      return entry ? entrySummary(entry) : outputSummary(statOutputFile(s.library, s.config.digestCollection, file), s.config.digestCollection);
    }
    case 'library.outputExport': {
      const s = requireSvc(); const source = outputExportSource(s.library, s.config.digestCollection, req.wikiPath);
      if (source.bytes > 8 * 1024 * 1024) return { fileName: source.fileName, bytes: source.bytes,
        wikiPath: req.wikiPath, revision: source.revision, truncated: false };
      const snapshot = readOutputFile(s.library, s.config.digestCollection, req.wikiPath);
      const text = outputText(snapshot.raw);
      return { fileName: snapshot.fileName, base64: snapshot.raw.toString('base64'), bytes: snapshot.raw.length,
        preview: text?.slice(0, 64000), truncated: (text?.length ?? 0) > 64000 };
    }
    case 'library.outputExportSource': {
      const s = requireSvc();
      if (typeof req.revision !== 'string' || !req.revision) throw new Error('请重新打开导出。');
      return outputExportSource(s.library, s.config.digestCollection, req.wikiPath, req.revision);
    }
    case 'library.outputOrigins': {
      const s = requireSvc();
      s.library.refreshIfStale();
      const entry = s.library.list(s.config.digestCollection).find(item => item.wikiPath === req.wikiPath);
      statOutputFile(s.library, s.config.digestCollection, req.wikiPath);
      const file = path.join(s.config.wikiRoot, req.wikiPath);
      const candidates: OutputReferenceCandidate[] = [];
      const external = new Map<string, NonNullable<import('../shared/protocol.js').OutputOriginsDTO['externalReferences']>[number]>();
      let referencesScope: 'output' | 'session' = 'output';
      const origins = s.sessionStore.findOutputSessions(file, entry?.sourceSessionId, { onMatch: (stored, relation) => {
        s.library.assertReadableReferences(() => [{ sessionId: stored.meta.id }]);
        const evidence = outputReferenceReads(stored.messages, file, relation, s.config.workspaceRoot);
        if (evidence.scope === 'session') referencesScope = 'session';
        candidates.push(...outputReferenceCandidates(evidence.reads));
        for (const read of evidence.reads) {
          const ref = externalReferenceFromRead(read.name, read.args, read.result);
          if (ref) external.set(JSON.stringify([ref.provider, ref.url, ref.title]), { ...ref, sessionId: stored.meta.id });
        }
      } });
      const sources = candidates.length ? pendingSources(s) : { documents: [] };
      const resolved = resolveOutputReferences(candidates, s.library, sources.documents, s.config.workspaceRoot, file,
        jobId => resolveSourceWiki(s.library, s.store.load().jobs[jobId], s.config.digestCollection));
      return { ...origins, ...resolved, referencesScope,
        externalReferences: [...external.values()].slice(0, 100 - resolved.references.length),
        incomplete: origins.incomplete || resolved.incomplete || !!sources.warning || resolved.references.length + external.size > 100 };
    }
    case 'library.locationPreview': {
      const s = requireSvc();
      return previewSourceLocation(s.library, req.wikiPath, req.target, readSafety(s));
    }
    case 'library.confirmLocation': {
      const s = requireSvc();
      s.signal.throwIfAborted();
      const result = confirmSourceLocation(s.library, req, readSafety(s));
      if (s.workerMode === 'self') reuseConfirmedSourceJobs(s.store, s.library);
      bridge.emit({ kind: 'library.changed', wikiPath: req.wikiPath });
      bridge.emit({ kind: 'queue.update', digest: queueDigest(s) });
      return result;
    }
    case 'library.editDraft': return readWikiDraft(requireSvc().library, req.wikiPath);
    case 'library.versionPreview': {
      const s = requireSvc();
      return previewWikiVersion({ library: s.library, converters: s.converters.registry,
        safety: readSafety(s),
        signal: AbortSignal.any([s.signal, AbortSignal.timeout(45_000)]) }, req.wikiPath, req.sourceMode);
    }
    case 'library.generateVersion': {
      const s = requireSvc();
      const assertCurrent = () => {
        s.signal.throwIfAborted();
        if (s.config.readOnly || s.workerMode !== 'self') throw new Error('Wiki version read_only');
      };
      assertCurrent();
      if (req.input.wikiPath.split('/')[0] === s.config.digestCollection) throw new Error('Wiki version output_collection');
      const result = await enqueueWikiVersion({ library: s.library, queue: s.store, converters: s.converters.registry,
        safety: readSafety(s),
        signal: AbortSignal.any([s.signal, AbortSignal.timeout(45_000)]), assertCurrent }, req.input);
      if (!result.jobId || !['queued', 'reused'].includes(result.status)) throw new Error('Wiki version request_conflict');
      bridge.emit({ kind: 'queue.update', digest: queueDigest(s) });
      return result;
    }
    case 'library.createDraft': {
      const s = requireSvc();
      if (s.config.readOnly) throw new Error('Wiki edit read_only');
      if (req.draft.collection === s.config.digestCollection) throw new Error('Wiki edit output_collection');
      s.signal.throwIfAborted();
      const created = createWikiDraft(s.library, req.draft);
      bridge.emit({ kind: 'library.changed', wikiPath: created.draft.wikiPath });
      return created;
    }
    case 'library.saveDraft': {
      const s = requireSvc();
      if (s.config.readOnly) throw new Error('Wiki edit read_only');
      s.signal.throwIfAborted();
      const saved = saveWikiDraft(s.library, req.draft);
      if (saved.revision !== req.draft.revision) bridge.emit({ kind: 'library.changed', wikiPath: saved.wikiPath });
      return saved;
    }
    case 'library.history': return listWikiHistory(requireSvc().library, req.wikiPath);
    case 'library.historyVersion': return readWikiHistory(requireSvc().library, req.wikiPath, req.hash);
    case 'library.graph': {
      const s = requireSvc();
      s.library.refreshIfStale();
      return libraryGraph(s.library.list());
    }
    case 'queue.digest':
      return queueDigest(requireSvc());
    case 'queue.imagePreview': {
      const s = requireSvc();
      const job = s.store.load().jobs[req.id];
      if (!job) throw new Error('任务不存在。');
      assertTaskAccess(job, s.library, id => s.sessions.assertReadable(id));
      const preview = await readTaskImage(job, s.library, readSafety(s), process.env.PITH_IMAGE_TEXT_HELPER
        ? sourceBytesReader(process.env.PITH_IMAGE_TEXT_HELPER, 15_000) : undefined, s.signal);
      assertTaskAccess(job, s.library, id => s.sessions.assertReadable(id));
      return preview;
    }
    case 'queue.jobLog': {
      const s = requireSvc();
      if (!/^[A-Za-z0-9_-]+$/.test(req.id)) throw new Error('invalid job id');
      const job = s.store.load().jobs[req.id];
      if (!job) throw new Error('任务不存在。');
      assertTaskAccess(job, s.library, id => s.sessions.assertReadable(id));
      const logPath = path.join(s.config.queueLogDir, `${req.id}.log`);
      try {
        const raw = fs.readFileSync(logPath, 'utf8');
        // 只回尾部 16KB：日志可能含多轮重试，太长对排错无益
        const MAX = 16 * 1024;
        return { log: raw.length > MAX ? '…(truncated)\n' + raw.slice(-MAX) : raw, path: logPath };
      } catch {
        return { log: '(no log file for this job)', path: logPath };
      }
    }
    case 'queue.ignore': {
      const s = requireSvc();
      if (s.config.readOnly || s.workerMode !== 'self') throw new Error('当前任务执行器不可用。');
      const result = ignoreJobs(s.store, req.ids, job => assertTaskAccess(job, s.library, id => s.sessions.assertReadable(id)));
      bridge.emit({ kind: 'queue.update', digest: queueDigest(s) });
      return result;
    }
    case 'queue.retryDead': {
      const s = requireSvc();
      if (s.config.readOnly || s.workerMode !== 'self') throw new Error('当前任务执行器不可用。');
      const result = retryDeadJobs(s.store, req.ids, job => assertTaskAccess(job, s.library, id => s.sessions.assertReadable(id)));
      bridge.emit({ kind: 'queue.update', digest: queueDigest(s) });
      return { ok: true, ...result };
    }
    case 'queue.action': {
      const s = requireSvc();
      if (s.config.readOnly || s.workerMode !== 'self') throw new Error('当前任务执行器不可用，不能修改任务。');
      const job = s.store.load().jobs[req.id];
      if (!job) throw new Error('任务不存在。');
      assertTaskAccess(job, s.library, id => s.sessions.assertReadable(id));
      if (req.action !== 'confirmRetry' || !reuseConfirmedSourceJobs(s.store, s.library, req.id).has(req.id))
        controlJob(s.store, req.id, req.action, s.runningControllers, req.sourceRevision);
      if (req.action === 'markCompleted') s.scheduler.reconcile(s.store.load().jobs[req.id]);
      const digest = queueDigest(s);
      bridge.emit({ kind: 'queue.update', digest });
      return digest;
    }
    case 'settings.get':
      return settingsGet();
    case 'settings.cancelProviderProbe': {
      const active = providerProbes.get(req.operationId);
      active?.controller.abort(); await active?.done.catch(() => {});
      return { ok: true };
    }
    case 'settings.probeProvider': {
      if (typeof req.operationId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(req.operationId)) throw new ProviderProbeError('invalid_input');
      if (providerProbes.size) throw new ProviderProbeError('busy');
      const current = () => { try { return readConfigForUpdate(req.expectedRevision); } catch { throw new ProviderProbeError('config_changed'); } };
      const s = requireSvc(), snapshot = current();
      const providers = (snapshot.data.providers ?? {}) as Record<string, unknown>;
      const name = req.draft?.providerName;
      const stored = typeof name === 'string' && Object.hasOwn(providers, name) ? providers[name] : undefined;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, s.signal]);
      const done = probeProvider({ draft: req.draft, action: req.action, stored, config: s.config, signal });
      providerProbes.set(req.operationId, { controller, done });
      try {
        const result = await done;
        if (signal.aborted) throw new ProviderProbeError('cancelled');
        current(); return result;
      } finally { providerProbes.delete(req.operationId); }
    }
    case 'watch.cancelPreview': {
      const active = watchPreviews.get(req.operationId);
      active?.controller.abort(); await active?.done.catch(() => {});
      return { ok: true };
    }
    case 'watch.preview': {
      if (typeof req.operationId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(req.operationId)) throw new Error('Invalid preview operation');
      if (watchPreviews.size) throw new Error('请等待或取消当前预览。');
      const s = requireSvc(); const snapshot = readConfigForUpdate(req.expectedRevision);
      const old = (snapshot.data.watchDirs as Record<string, unknown>[] | undefined)?.find(w => w.path === req.target.path);
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, s.signal, AbortSignal.timeout(45_000)]);
      const done = previewWatchFolder({ draft: req.target, otherPaths: req.otherPaths, old, config: s.config,
        resolvePlaceholder: process.platform === 'darwin' && process.env.PITH_IMAGE_TEXT_HELPER
          ? watchPlaceholderResolver(process.env.PITH_IMAGE_TEXT_HELPER) : undefined,
        library: s.library, queue: s.store, supportedExtensions: s.converters.registry.extensions(), signal });
      watchPreviews.set(req.operationId, { controller, done });
      try { const result = await done; signal.throwIfAborted(); readConfigForUpdate(req.expectedRevision); return result; }
      finally { watchPreviews.delete(req.operationId); }
    }
    case 'maintenance.cancel':
      return cancelMaintenance(req.operationId);
    case 'maintenance.status':
      return { active: maintenanceActive(req.operationId) };
    case 'maintenance.inspect':
    case 'maintenance.backup':
    case 'maintenance.verify':
    case 'maintenance.readSource':
    case 'maintenance.restoreCopy': {
      if (shuttingDown) throw new Error('Engine is stopping');
      const operationId = req.operationId ?? crypto.randomUUID();
      return runMaintenance(operationId, async signal => {
        const onPhase = (phase: import('../shared/protocol.js').MaintenancePhase) =>
          bridge.emit({ kind: 'maintenance.progress', operationId, phase });
        const options = { signal, onPhase };
        onPhase('preparing');
        if (req.kind === 'maintenance.inspect') {
          const plan = await planConfiguredBackup(requireSvc().config, options);
          const report = await inspectBackup(plan.paths, configuredRuntimePaths(requireSvc().config), options);
          return { warnings: plan.warnings, inspection: {
            roots: report.roots.map(root => ({ source: root.source, missing: root.entries.length === 0,
              files: root.entries.filter(entry => entry.kind === 'file').length,
              bytes: root.entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0) })),
            issues: report.issues,
          } };
        }
        if (req.kind === 'maintenance.backup')
          return backupStoppedEngine(requireSvc().config, req.destination, settingsHost(), {
            ...options, onRestart: () => onPhase('restarting'),
          });
        if (req.kind === 'maintenance.verify') {
          const manifest = await verifyBackup(req.directory, options);
          return maintenanceCopyResult(req.directory, manifest);
        }
        if (req.kind === 'maintenance.readSource') {
          const { manifest, sourcePreview } = await readRecoverySource(req.directory, req.wikiPath, options);
          return { ...maintenanceCopyResult(req.directory, manifest), sourcePreview };
        }
        const manifest = await restoreBackupCopy(req.directory, req.destination, configuredBackupPaths(requireSvc().config), options);
        return maintenanceCopyResult(req.destination, manifest);
      }).then(result => {
        bridge.emit({ kind: 'maintenance.finished', operationId, result });
        return result;
      }, error => {
        if (error instanceof EngineCleanupError) startupCleanupFailure = error;
        bridge.emit({ kind: 'maintenance.finished', operationId, error: (error as Error).message,
          cancelled: (error as Error).name === 'AbortError' });
        throw error;
      });
    }
    case 'settings.save':
      return saveSettings(req.payload);
    case 'settings.getSoul':
      return getSoul();
    case 'settings.saveSoul':
      return saveSoul(req.content, req.expectedRevision);
    case 'settings.getReview':
      return getReview();
    case 'settings.saveReview':
      throw new Error('自动审稿已移除，原 REVIEW.md 保持不变。');
    case 'settings.setActiveProvider': {
      // 即时切换聊天 provider（聊天框下拉 + 设置「对话模型」选择器）：改 activeProvider + 全量重建。
      const previous = readConfigSnapshot();
      const file = previous.data;
      const providers = (file.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
      if (req.name && (!providers[req.name] || (providers[req.name].kind ?? 'openai') !== 'openai'))
        throw new Error('请选择 API 模型。聊天 CLI 委托已停止，历史配置保留。');
      await changeConfig(previous, { ...file, activeProvider: req.name });
      return { ok: true };
    }
    case 'settings.setHydrationProvider': {
      // 即时切换水合 provider（设置「水合模型」选择器）：空串=Auto；非空必须是已存在的 API provider。
      const previous = readConfigSnapshot();
      const file = previous.data;
      const providers = (file.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
      if (req.name) {
        const p = providers[req.name];
        if (!p) throw new Error(`provider not found: ${req.name}`);
        if (p.kind && p.kind !== 'openai') throw new Error(`水合 provider 必须是 API provider，${p.kind} 不能做批量水合`);
      }
      await changeConfig(previous, { ...file, hydrationProvider: req.name });
      return { ok: true };
    }
    case 'settings.setReviewProvider':
      throw new Error('自动审稿已移除；原模型配置保持不变。');
    case 'weread.status': return requireSvc().wereadConnection.status();
    case 'weread.test': return requireSvc().wereadConnection.test(req);
    case 'weread.save': return requireSvc().wereadConnection.save(req.token, req.capabilities);
    case 'weread.capabilities': return requireSvc().wereadConnection.setCapabilities(req.expectedRevision, req.capabilities);
    case 'weread.disconnect': return requireSvc().wereadConnection.disconnect(req.expectedRevision);
    case 'weread.read': return requireSvc().wereadConnection.readData(req.operationId, req.expectedRevision, req.target);
    case 'weread.import': {
      const s = requireSvc(); const result = await s.wereadConnection.import(req);
      bridge.emit({ kind: 'queue.update', digest: queueDigest(s) });
      return result;
    }
    case 'weread.cancel': await svc?.wereadConnection.cancel(req.operationId); return { ok: true };
    case 'lark.profiles': return requireSvc().larkSetup.profiles(req.operationId);
    case 'lark.configure': return requireSvc().larkSetup.configure(req);
    case 'lark.beginLogin': return requireSvc().larkSetup.begin(req);
    case 'lark.completeLogin': return requireSvc().larkSetup.complete(req.operationId);
    case 'lark.test': return requireSvc().larkSetup.test(req);
    case 'lark.cancel': await svc?.larkSetup.cancel(req.operationId); return { ok: true };
    case 'lark.status': return requireSvc().larkSetup.status();
    case 'lark.save': return requireSvc().larkSetup.save(req.operationId, req.token);
    case 'lark.disconnect': return requireSvc().larkSetup.disconnect(req.expectedRevision);
    case 'lark.read': return requireSvc().larkSetup.readData(req);
    case 'lark.import': {
      const s = requireSvc(); const result = await s.larkSetup.import(req);
      bridge.emit({ kind: 'queue.update', digest: queueDigest(s) }); return result;
    }
    case 'mcp.inspect': return requireSvc().mcpConnections.inspect(req.json, req.expectedRevision, req.id);
    case 'mcp.edit': return requireSvc().mcpConnections.edit(req.id, req.expectedRevision, req.portable);
    case 'mcp.list': return requireSvc().mcpConnections.list();
    case 'mcp.test': return requireSvc().mcpConnections.test(req);
    case 'mcp.cancelTest': await svc?.mcpConnections.cancelTest(req.operationId); return { ok: true };
    case 'mcp.save': return requireSvc().mcpConnections.save(req.token, req.selected);
    case 'mcp.connect': return requireSvc().mcpConnections.connect(req.id, req.expectedRevision);
    case 'mcp.disconnect': return requireSvc().mcpConnections.disconnect(req.id, req.expectedRevision);
    case 'mcp.remove': return requireSvc().mcpConnections.disconnect(req.id, req.expectedRevision, true);
    case 'skills.list': return skillsList();
    case 'skills.install': {
      const s = requireSvc();
      installSkillFromSource(req.name, s.config); // 复制 bundled → skillDirs[0]
      await rebuildServices(); // 全量重建，让新 skill 的工具/catalog 生效
      return { ok: true };
    }
    case 'skills.remove': {
      const s = requireSvc();
      removeSkillByName(req.name, s.config);
      await rebuildServices();
      return { ok: true };
    }
    case 'skills.test':
      return runSkillProbe(req.name);
    case 'schedule.list': {
      const s = requireSvc();
      if (req.calendarMonth !== undefined) scheduleCalendarWindow(req.calendarMonth);
      return s.scheduleService.list().map((t) => scheduleTaskToDTO(s.scheduleService, t, req.calendarMonth));
    }
    case 'schedule.create': {
      const s = requireSvc();
      if (s.config.readOnly) throw new Error('Scheduled task read_only');
      const p = req.payload;
      const task = s.scheduleService.create({
        input: p.input,
        title: p.title,
        schedule: p.schedule,
        enabled: p.enabled,
        catchUp: p.catchUp,
        requireApproval: p.requireApproval,
        review: p.review,
      });
      bridge.emit({ kind: 'schedule.update' });
      return scheduleTaskToDTO(s.scheduleService, task);
    }
    case 'schedule.update': {
      const s = requireSvc();
      if (s.config.readOnly) throw new Error('Scheduled task read_only');
      const p = req.payload;
      const task = s.scheduleService.update(req.id, {
        input: p.input,
        title: p.title,
        schedule: p.schedule,
        enabled: p.enabled,
        catchUp: p.catchUp,
        requireApproval: p.requireApproval,
        review: p.review,
      });
      bridge.emit({ kind: 'schedule.update' });
      return scheduleTaskToDTO(s.scheduleService, task);
    }
    case 'schedule.delete': {
      const s = requireSvc();
      if (s.config.readOnly) throw new Error('Scheduled task read_only');
      const deleted = s.scheduleService.delete(req.id);
      bridge.emit({ kind: 'schedule.update' });
      return { ok: deleted };
    }
    case 'schedule.runNow': {
      const s = requireSvc();
      if (s.config.readOnly || s.workerMode !== 'self') throw new Error('当前任务执行器不可用。');
      const jobId = s.scheduler.runNow(req.id);
      bridge.emit({ kind: 'queue.update', digest: queueDigest(s) });
      return { ok: true, jobId };
    }
    case 'skills.setEnv':
      setSkillEnv(req.key, req.value);
      return { ok: true };
    case 'app.shutdown':
      throw new Error('Shutdown must be handled by the Engine lifecycle guard.');
    default: {
      const unhandled: never = req;
      throw new Error(`unknown request: ${(unhandled as { kind: string }).kind}`);
    }
  }
}

/* ───────────────────────── settings ───────────────────────── */

/** Edit the same explicit override used by the active runtime, or the global default. */
function soulFilePath(): string {
  return editableSoulPath(requireSvc().config);
}

/** 读 SOUL.md 内容供设置页编辑（不存在 → 空串）。 */
function getSoul(): SoulDTO {
  return readSettingsDocument(soulFilePath());
}

async function saveSoul(content: string, expectedRevision: string): Promise<SoulDTO> {
  return updateSettingsDocument(soulFilePath(), content, expectedRevision, settingsHost());
}

/** Legacy REVIEW.md remains readable without enabling any automatic reviewer. */
function getReview(): SoulDTO {
  return readSettingsDocument(path.join(pithWikiHome(), 'REVIEW.md'));
}

function settingsHost(): SettingsHost {
  return {
    stop: async () => { assertEngineUsable(); await svc?.stop(); svc = null; },
    start: async () => { svc = await initServices(); },
    ready: () => bridge.emit({ kind: 'engine.ready' }),
  };
}

async function changeConfig(previous: ConfigSnapshot, next: Record<string, unknown>): Promise<void> {
  await updateEngineConfig(previous, next, settingsHost());
}

function maskKey(_key: string): string {
  return '••••••••';
}

/** 设置界面的读取视图：来自 config.json 原文 + env 解析状态；key 永不回传明文。 */
function settingsGet(): SettingsDTO {
  const snapshot = readConfigSnapshot();
  const file = snapshot.data;
  const providersRaw =
    (file.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
  const providers: ProviderDTO[] = Object.entries(providersRaw).map(([name, p]) => {
    const literal =
      typeof p.apiKey === 'string' && p.apiKey.length > 0 ? (p.apiKey as string) : null;
    const envVar = typeof p.apiKeyEnv === 'string' ? (p.apiKeyEnv as string) : null;
    const envVal = envVar ? (process.env[envVar] ?? '') : '';
    const kind = isDelegateKind(p.kind as string | undefined)
      ? (p.kind as DelegateKind)
      : 'openai';
    // claude-code 的密钥存在 oauthToken（而非 apiKey）；展示成 literal（掩码）。
    // codex 的 API-key 模式存在 apiKey（literal 路径已覆盖）；订阅模式无 key（none）。
    const ccToken =
      kind === 'claude-code' && typeof p.oauthToken === 'string' && p.oauthToken.length > 0
        ? (p.oauthToken as string)
        : null;
    const effectiveLiteral = ccToken ?? literal;
    return {
      name,
      kind,
      baseURL: String(p.baseURL ?? ''),
      model: String(p.model ?? ''),
      reasoningEffort: typeof p.reasoningEffort === 'string' ? p.reasoningEffort : undefined,
      verbosity: typeof p.verbosity === 'string' ? p.verbosity : undefined,
      reasoningEfforts: [...reasoningEffortsFor(kind)],
      modelOptions: [],
      supportsJsonMode: p.supportsJsonMode !== false,
      keySource: effectiveLiteral ? 'literal' : envVar ? 'env' : 'none',
      keyMasked: effectiveLiteral ? maskKey(effectiveLiteral) : undefined,
      keyEnvVar: envVar ?? undefined,
      keyResolved: Boolean(effectiveLiteral || envVal),
    };
  });
  const watchDirs = ((file.watchDirs as Record<string, unknown>[] | undefined) ?? []).map((w) => ({
    path: String(w.path ?? ''),
    collectionFromSubdir: w.collectionFromSubdir === true,
    initialScan: w.initialScan === true,
    processing: w.processing === 'source' ? 'source' as const : 'wiki' as const,
    enabled: w.enabled !== false,
    recursive: w.recursive !== false,
    extensions: Array.isArray(w.extensions) ? w.extensions as string[] : undefined,
    collection: typeof w.collection === 'string' ? w.collection : undefined,
    fallbackCollection: typeof w.fallbackCollection === 'string' ? w.fallbackCollection : undefined,
  }));
  return {
    activeProvider: String(file.activeProvider ?? ''),
    visualParsing: ConfigSchema.shape.visualParsing.parse(file.visualParsing),
    wikiMcpEnabled: ConfigSchema.shape.wikiMcpEnabled.parse(file.wikiMcpEnabled),
    notifications: ConfigSchema.shape.notifications.parse(file.notifications),
    hydrationProvider: String(file.hydrationProvider ?? ''),
    reviewProvider: String(file.reviewProvider ?? ''),
    providers,
    availableClis: [],
    watchDirs,
    additionalReadPaths: ((file.additionalReadPaths as string[] | undefined) ?? []).map(String),
    readOnly: file.readOnly === true,
    configPath: configFilePath(),
    revision: configRevision(snapshot),
  };
}

/**
 * 保存设置：read-merge-write config.json（保留设置界面不管理的键），然后全量
 * 重建 Engine。事务语义：新配置 init 失败 → 回滚旧文件内容 + 用旧配置重建，
 * 把失败原因抛回 UI（界面内报错，不落成半坏状态）。
 */
async function saveSettings(payload: SettingsSaveDTO): Promise<{ ok: true }> {
  // —— 校验（落盘前） ——
  const names = new Set(payload.providers.map((p) => p.name));
  if (names.size !== payload.providers.length) throw new Error('provider names must be unique');
  if (!names.has(payload.activeProvider) && (payload.activeProvider || names.size))
    throw new Error('activeProvider must be one of providers');
  if (payload.hydrationProvider && !payload.providers.some(p => p.name === payload.hydrationProvider && p.kind === 'openai'))
    throw new Error('hydrationProvider must be an API provider');
  for (const p of payload.providers) {
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(p.name)) throw new Error(`invalid provider name: ${p.name}`);
    // 委托型 CLI（claude-code/codex）不走 HTTP，无需 baseURL；openai 必须是合法 URL。
    if (p.kind === 'openai') {
      try {
        new URL(p.baseURL);
      } catch {
        throw new Error(`invalid baseURL for ${p.name}: ${p.baseURL}`);
      }
    }
    if (!p.model.trim()) throw new Error(`model is required for ${p.name}`);
  }
  for (const w of payload.watchDirs) {
    if (!path.isAbsolute(w.path)) throw new Error(`watch dir must be absolute: ${w.path}`);
  }

  const previous = readConfigForUpdate(payload.expectedRevision);
  const file = previous.data;

  // —— providers merge：从既有 entry 出发，保留 apiKeyEnv 等未管理字段 ——
  const oldProviders =
    (file.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
  const nextProviders: Record<string, Record<string, unknown>> = Object.fromEntries(
    Object.entries(oldProviders).filter(([, p]) => isDelegateKind(p.kind as string | undefined)));
  if (isDelegateKind(oldProviders[payload.activeProvider]?.kind as string | undefined) && payload.activeProvider !== file.activeProvider)
    throw new Error('聊天 CLI 已退役，请选择 API 服务。');
  for (const p of payload.providers) {
    if (isDelegateKind(p.kind)) {
      const existing = oldProviders[p.name];
      if (!existing || existing.kind !== p.kind) throw new Error('不再添加聊天 CLI；旧配置仅保留兼容读取。');
      nextProviders[p.name] = { ...existing };
      continue;
    }
    if (isDelegateKind(oldProviders[p.name]?.kind as string | undefined))
      throw new Error('请使用新名称添加 API 服务，旧 CLI 配置保持不变。');
    const base = { ...(oldProviders[p.name] ?? {}) }; // 保留 apiKeyEnv / binary / mcpConfigPath 等未管理字段
    base.kind = p.kind;
    base.model = p.model;
    if (p.supportsJsonMode) delete base.supportsJsonMode;
    else base.supportsJsonMode = false;
    base.baseURL = p.baseURL;
    if (p.newApiKey && p.newApiKey.trim()) base.apiKey = p.newApiKey.trim();
    nextProviders[p.name] = applyProviderModelSettings(base, p);
  }

  // —— watchDirs merge：按 path 保留旧 entry 的高级字段（subdirAlias/ignore…） ——
  const oldWatch = (file.watchDirs as Record<string, unknown>[] | undefined) ?? [];
  const oldByPath = new Map(oldWatch.map((w) => [String(w.path ?? ''), w]));
  const nextWatch = payload.watchDirs.map(w => mergeWatchDirectory(oldByPath.get(w.path), w));
  for (const w of nextWatch) {
    if (!oldByPath.has(w.path)) assertWatchFolderOverlap(w.path, nextWatch.filter(other => other !== w).map(other => other.path));
  }

  // —— additionalReadPaths 联动：移除被删 watch 目录，并入新增 watch 目录 ——
  const oldWatchPaths = new Set(oldWatch.map((w) => String(w.path ?? '')));
  const newWatchPaths = new Set(payload.watchDirs.map((w) => w.path));
  const removedWatch = [...oldWatchPaths].filter((p) => !newWatchPaths.has(p));
  const extra = new Set(((file.additionalReadPaths as string[] | undefined) ?? []).map(String));
  for (const p of removedWatch) extra.delete(p);
  for (const p of newWatchPaths) extra.add(p);

  const next = {
    ...file,
    ...(payload.wikiMcpEnabled === undefined ? {} : { wikiMcpEnabled: ConfigSchema.shape.wikiMcpEnabled.parse(payload.wikiMcpEnabled) }),
    ...(payload.notifications === undefined ? {} : { notifications: {
      ...(file.notifications && typeof file.notifications === 'object' && !Array.isArray(file.notifications) ? file.notifications : {}),
      ...payload.notifications,
    } }),
    providers: nextProviders,
    activeProvider: payload.activeProvider,
    hydrationProvider: payload.hydrationProvider,
    watchDirs: nextWatch,
    additionalReadPaths: [...extra],
    readOnly: payload.readOnly,
  };
  if (payload.visualParsing !== undefined) {
    const document = next as Record<string, unknown>;
    if (payload.visualParsing === null) delete document.visualParsing;
    else {
      document.visualParsing = ConfigSchema.shape.visualParsing.parse(payload.visualParsing);
      approvedVisionRoute(previewConfigFile(document));
    }
  }
  if (!payload.readOnly) delete (next as Record<string, unknown>).readOnly;

  await changeConfig(previous, next);

  return { ok: true };
}

/* ───────────────────────── skills（技能管理页） ───────────────────────── */

/** 安装/卸载 skill 后全量重建：让新 skill 的工具挂载与 catalog 在新会话生效。 */
async function rebuildServices(): Promise<void> {
  assertEngineUsable();
  await svc?.stop();
  svc = null;
  svc = await initServices();
  bridge.emit({ kind: 'engine.ready' });
}

/** 某 skill 声明的 auth_env 名（去重）及其在 process.env 中是否已配置。 */
function skillEnvStatus(sk: Skill): SkillEnvDTO[] {
  const names = [...new Set(sk.httpAllow.map((h) => h.auth_env).filter((e): e is string => !!e))];
  return names.map((name) => ({ name, set: Boolean(process.env[name]) }));
}

/** 某 skill 声明的 requires（依赖 CLI）及其在 PATH 上是否存在。 */
function skillReqStatus(sk: Skill): SkillReqDTO[] {
  const missing = new Set(checkRequirements(sk).map((r) => r.bin));
  return sk.requires.map((r) => ({ bin: r.bin, install: r.install, present: !missing.has(r.bin) }));
}

/** 技能页数据：策展的 bundled 建议清单 + 安装状态 + 所需 appkey 的配置状态。 */
function skillsList(): SkillsDTO {
  const s = requireSvc();
  const installed = s.skillRegistry.list();
  const names = new Set(installed.map(skill => skill.name));
  const card = (skill: Skill, isInstalled: boolean): SkillCardDTO => ({
    name: skill.name, description: skill.description, installed: isInstalled,
    requiredEnv: skillEnvStatus(skill), requires: skillReqStatus(skill), testable: Boolean(skill.test),
  });
  const skills = installed.map(skill => card(skill, true));
  for (const bundled of listBundledSkills()) {
    if (names.has(bundled.name)) continue;
    skills.push(card(loadSkill(bundled.dir), false));
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { skills };
}

/**
 * 跑一个已安装 skill 声明的自测探针（frontmatter `test`），返回通过/失败 + 简短原因。
 * 复用引擎已有的 run_command / http_request 工具：command 探针就地放行（探针命令本就
 * 在该 skill 的 commands 白名单里）；http 探针经 http_allow host 白名单 + 注入 auth_env。
 */
async function runSkillProbe(name: string): Promise<SkillTestResultDTO> {
  const s = requireSvc();
  const skill = s.skillRegistry.get(name);
  if (!skill) return { ok: false, detail: `skill "${name}" 未安装` };
  const probe = skill.test;
  if (!probe) return { ok: false, detail: '该 skill 未声明自测探针' };

  const ctx = buildContext(s.config, s.library, {
    hydrator: s.hydrator,
    converterRegistry: s.converters.registry,
    converterCache: s.converters.cache,
    skillRegistry: s.skillRegistry,
    // 自测：探针命令是 skill 自己 commands 白名单里的只读命令，就地放行（无交互审批）。
    requestCommandApproval: async () => 'always',
  });

  try {
    if (name === 'lark' && probe.kind === 'command' && probe.command === 'lark-cli' &&
      probe.args[0] === 'auth' && probe.args[1] === 'status' && skill.commands.includes('lark-cli')) {
      const client = new LarkClient({ cwd: s.config.workspaceRoot });
      try { await client.test(); return { ok: true, detail: '飞书用户身份已验证；具体文档权限需在读取时检查。' }; }
      finally { client.close(); }
    }
    if (name === 'weread' && probe.kind === 'http' && probe.url === WEREAD_GATEWAY &&
        skill.httpAllow.some(rule => rule.host === 'i.weread.qq.com' && rule.auth_env === 'WEREAD_API_KEY')) {
      const client = new WeReadClient(() => process.env.WEREAD_API_KEY);
      try { await client.test(); return { ok: true, detail: '微信读书授权有效，可读取个人笔记本。' }; }
      finally { client.close(); }
    }
    if (probe.kind === 'command') {
      return await runSkillCommandProbe(probe.command, probe.args, ctx);
    }
    const r = (await httpRequestTool.handler(
      { url: probe.url, method: probe.method, body: probe.body },
      ctx,
    )) as { ok: boolean; status?: number; body?: string; error?: string };
    if (r.ok) return { ok: true, detail: `HTTP ${r.status} · ${(r.body ?? '').trim().slice(0, 300)}` };
    return { ok: false, detail: r.error ?? `HTTP ${r.status ?? '?'}` };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Persist skill credentials atomically, then reconcile file-owned environment values.
 * Removing a file credential does not erase a higher-priority shell credential.
 */
function setSkillEnv(key: string, value: string): void {
  if (!ENV_NAME_RE.test(key)) throw new Error('invalid env var name');
  const clean = value.replace(/[\r\n]/g, '').trim();
  const previous = readConfigSnapshot();
  const file = previous.data;
  const secrets = { ...((file.secrets as Record<string, string> | undefined) ?? {}) };
  if (clean) secrets[key] = clean;
  else delete secrets[key];
  const next = { ...file, secrets };
  previewConfigFile(next);
  saveConfigSnapshot(previous, next);
  applyConfigSecrets(secrets);
}

/** Onboarding uses the same configured path, validation and recovery as Settings. */
async function saveOnboarding(provider: string, baseURL: string, model: string, apiKey: string): Promise<void> {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(provider)) throw new Error('invalid provider name');
  const previous = readConfigSnapshot();
  const file = previous.data;
  const providers = (file.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
  const next = {
    ...file,
    providers: { ...providers, [provider]: { ...providers[provider], kind: 'openai', baseURL, model, apiKey } },
    activeProvider: provider,
  };
  await changeConfig(previous, next);
}

/* ───────────────────────── boot ───────────────────────── */

const bridge = makeBridgeServer(transport, guardEngineRequests({
  handle,
  ready: () => boot,
  assertUsable: assertEngineUsable,
  isUpdatePrepared: () => preparedUpdate !== null,
  cancelStartup: () => { shuttingDown = true; cancelMaintenance(); cancelStartup?.(); },
  stop: async (acceptedRequests) => {
    await svc?.stop(acceptedRequests); svc = null;
    preparedUpdate?.lease.release(); preparedUpdate = null;
    assertEngineUsable();
    profileLease?.release(); profileLease = undefined;
  },
}));

const boot = initServices()
  .then((s) => {
    svc = s;
    if (s.recovery) emitNotice('info', '正在只读核对恢复副本：任务、设置修改与外部连接均已停用。');
    bridge.emit({ kind: 'engine.ready' });
  });
void boot.catch((err: Error) => {
  emitNotice('error', `engine init failed: ${err.message}`);
});

// Async work cannot be drained in Node's exit event. Main requests app.shutdown
// and waits for its acknowledgement before terminating this process.
