import type { ChatImage } from '../../../src/llm/chatImages.js';
import type { TagReview, TagDecision } from '../../../src/wiki/tags.js';
/**
 * EngineBridge —— renderer ↔ main ↔ Engine 三进程共享的类型化消息协议。
 *
 * 设计（ADR-0006）：
 *   - 事件流：Engine → renderer，全部带 sessionId（会话路由）或归类 engine.*。
 *   - 请求-响应：renderer → Engine，带自增 correlation id；审批是 Engine 发起的
 *     "反向请求"，建模为 approvalRequest 事件 + approval.answer 请求，approvalId
 *     就是它的 correlation id。
 *   - main 进程是哑管道：原样转发 envelope，不解析 payload。
 *
 * 本模块零 Electron / Node 依赖（纯数据 + 分发逻辑），renderer / engine / 测试
 * 共用同一份实现。传输层抽象成 { post, onMessage } 一对函数。
 */

/* ───────────────────────── 领域 DTO ───────────────────────── */

/** Non-secret identity of the API route selected for future turns. */
export interface SessionRuntime {
  kind: 'api';
  id: string;
  provider: string;
  model: string;
}

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  model: string;
  provider?: string;
  msgCount: number;
  /** 有未处理审批时为该审批 id（会话列表角标用）。 */
  pendingApprovalId?: string;
  busy?: boolean;
  /** 历史审稿标记，仅用于兼容读取；不会启用自动审稿。 */
  reviewMode?: boolean;
  warnings?: string[];
  readOnly?: boolean;
  runtime?: SessionRuntime;
  runtimeSelection?: { revision: string; available?: SessionRuntime };
}

/** 助手回答引用到的 wiki 条目（来自该回合 wiki 检索工具的返回）。 */
export interface EntryRefDTO {
  id: string;
  title: string;
  collection?: string;
  wikiPath?: string;
  /** A source task reference, not a Wiki slug. */
  sourceJobId?: string;
  sourceAnchor?: import('../../../src/wiki/sourceAnchor.js').SourceAnchor;
}

/** 会话恢复时回放给 UI 的展示条目（由持久化的 ChatMessage 派生）。 */
export type DisplayItem =
  | { role: 'user'; text: string; images?: ChatImage[] }
  | { role: 'assistant'; text: string; runtime?: SessionRuntime; refs?: EntryRefDTO[]; browsed?: EntryRefDTO[] }
  | { role: 'tool'; name: string; argsPreview: string; resultPreview: string };

export interface SessionResumeDTO {
  meta: SessionMeta;
  display: DisplayItem[];
  pendingApproval?: { id: string; kind: 'exec' | 'mcp'; path: string; preview: string };
}

/** 子文件夹范围：集合内某个 subpath 前缀（命中该目录及其子孙）。 */
export interface FolderScopeDTO {
  collection: string;
  subpath: string;
}

export interface ScopeDTO {
  collections: string[];
  /** 子文件夹粒度的范围（`@集合/子目录/`）。 */
  folders: FolderScopeDTO[];
  entryIds: string[];
  wikiPaths?: string[];
  sourceJobIds?: string[];
}

export interface CollectionInfo {
  id: string;
  count: number;
  watch: boolean;
  /** 是否为生成产物 collection（= config.digestCollection，默认 output）——侧边栏据此特殊标记。 */
  output: boolean;
  /** Source directories to reveal in the OS file manager; output uses its wiki directory. */
  folderPaths?: string[];
}

export interface EntrySummary {
  id: string;
  /** Physical file path relative to the library root; disambiguates legacy duplicate IDs. */
  wikiPath?: string;
  /** File projection in the output collection, not a generated Wiki or an indexed source. */
  outputFile?: { bytes: number; extension: string };
  /** Source-only list row backed by an admitted job, not a generated Wiki ID. */
  sourceJobId?: string;
  sourceProcessing?: 'source' | 'wiki';
  sourceStatus?: string;
  collection: string;
  /** Wiki 存储子目录（POSIX）；保留旧路径和 @范围语义，浏览位置见 browsePath。 */
  subpath?: string;
  /** Read-only browser projection; first segment can be an absolute source root. Not a Wiki identity or scope. */
  browsePath?: string[];
  /** Configured collection prefix, hidden when this is the collection's only source root. */
  browseRoot?: string[];
  sourcePath?: string;
  sourceExtension?: string;
  title: string;
  summary: string;
  tags: string[];
  sourceType: string;
  updated: string;
  /** Content/report date, independent of import or modification time. */
  date?: string;
}

export interface LibrarySearchDTO {
  hits: { entry: EntrySummary; snippet: string; matchedIn: 'wiki' | 'source' | 'output' }[];
  total: number;
  sourceUnavailable: number;
  sourceTruncated: number;
  sourceWarning?: string;
  /** Counts use the complete accessible query/scope, before result pagination. */
  tagFacets?: { tag: string; count: number }[];
  untaggedCount?: number;
}

export interface SourcePreviewDTO {
  available: boolean;
  text: string;
  bytesRead: number;
  truncated: boolean;
  from?: 'source' | 'cache';
  reason?: string;
  revision?: string;
  pages?: import('../../../src/wiki/sourceAnchor.js').SourcePage[];
}

export interface SourceLocationPreviewDTO {
  wikiPath: string; title: string; from: string; to: string; bytes: number; revision: string;
}

export interface QueueImagePreviewDTO { dataUrl?: string; reason?: string }
export interface QueueRetryResultDTO { retried: number; skipped: number }
export interface QueueIgnoreResultDTO { ignored: number; skipped: number }

export interface EntryDetail extends EntrySummary {
  outputPreview?: { truncated: boolean; reason?: string; imageDataUrl?: string; pdfBase64?: string };
  canRelocateSource?: boolean;
  sourcePreview?: SourcePreviewDTO;
  versionOf?: { wikiPath: string; revision: string };
  ingestedAt?: string;
  date?: string;
  related?: EntrySummary[];
  content: string;
  links: string[];
  backlinks: string[];
  sourceValue?: string;
  /** Verified retained image, independent of a missing external original. */
  sourceOpenPath?: string;
  compressionRatio?: number;
  raw: string;
}

export interface WikiDraftDTO { wikiPath: string; revision: string; title: string; tags: string[]; content: string; tagReview?: TagReview; tagDecisions?: TagDecision[] }
export interface WikiExportDTO { fileName: string; content: string; bytes: number }
export type OutputExportDTO = { fileName: string; bytes: number; preview?: string; truncated: boolean } &
  ({ base64: string } | import('./export.js').OutputExportReference);
export interface OutputOriginsDTO {
  sessions: { id: string; title: string; relation: 'summary' | 'write' }[];
  /** Verified reads in the output's associated conversation, resolved against current access. */
  references?: EntryRefDTO[];
  referencesScope?: 'output' | 'session';
  externalReferences?: { title: string; url?: string; provider: 'weread' | 'lark'; sessionId?: string }[];
  incomplete: boolean;
  unavailable: number;
}
export interface NewWikiDraftDTO { requestId: string; collection: string; subpath?: string; title: string; tags: string[]; content: string }
export interface CreatedWikiDTO { id: string; collection: string; draft: WikiDraftDTO; reused: boolean }
export interface WikiHistoryDTO { versions: { hash: string; capturedAt: string; bytes: number }[]; truncated: boolean }
export type WikiVersionSourceDTO = 'source' | 'cache' | 'wiki';
export interface WikiVersionPreviewDTO {
  wikiPath: string; wikiRevision: string; sourceMode: WikiVersionSourceDTO; sourceRevision: string;
  title: string; sourceLabel: string; characters: number; excerpt: string; truncated: boolean; strippedImages: boolean;
}
export interface WikiVersionRequestDTO {
  requestId: string; wikiPath: string; wikiRevision: string; sourceMode: WikiVersionSourceDTO; sourceRevision: string; allowTruncation: boolean;
}
export interface WikiVersionResultDTO { status: 'queued' | 'reused'; jobId: string; wikiPath?: string }

/**
 * `@`-mention 目录树（可序列化形态：CLI 版 buildMentionTree 的 Map → Record）。
 * engine 从完整的 LibraryService 建（含 subpath 层级），renderer 拿来渲染引用选择器。
 * 层级 = [collection, ...subpath]；叶子挂条目。
 */
export interface MentionNodeDTO {
  /** 子目录：段名 → 子节点。 */
  dirs: Record<string, MentionNodeDTO>;
  /** 直属该目录的条目。 */
  entries: { id: string; title: string; collection: string; wikiPath?: string; sourceJobId?: string }[];
  /** 该子树下条目总数（含子目录）。 */
  count: number;
}
export interface MentionTreeDTO {
  root: MentionNodeDTO;
}

export interface QueueJobDTO {
  /** Display-only restriction; never persisted as a task execution status. */
  accessRestricted?: boolean;
  sourceLocationReview?: { revision: string; candidates: { id: string; title: string; collection: string; wikiPath: string }[] };
  sourceReady?: boolean;
  id: string;
  collection: string;
  file?: string;
  title?: string;
  scheduled?: boolean;
  sessionId?: string;
  status: 'pending' | 'running' | 'completed' | 'dead' | 'paused' | 'cancelled' | 'needs_attention' | 'waiting_approval';
  stage?: string;
  attemptCount?: number;
  enqueuedAt?: string;
  startedAt?: string;
  completedAt?: string;
  verifiedAt?: string;
  cancelRequestedAt?: string;
  ignoredAt?: string;
  sourceChangedAt?: string;
  result?: { id: string; collection: string; wikiPath?: string };
  error?: string;
  attempts?: number;
}

export interface QueueDigestDTO {
  counts: { pending: number; running: number; completed: number; dead: number };
  dead: QueueJobDTO[];
  jobs?: QueueJobDTO[];
  readError?: string;
  canControl?: boolean;
  workerMode: 'self' | 'external' | 'off' | 'error';
  workerError?: string;
}

/* ───── Settings（设置界面，按设计稿三段） ───── */

/**
 * 委托型 provider：每轮 spawn 一个本机 CLI 代跑（不走 chat.completions，复用其订阅额度）。
 * 三者都无需 baseURL；知识库分别经 --mcp-config（claude-code）/ `-c mcp_servers.pith.*`（codex）
 * / 桥接扩展（pi，它没有 MCP）接入。
 */
export type DelegateKindDTO = 'claude-code' | 'codex' | 'pi';
export type ProviderKindDTO = 'openai' | DelegateKindDTO;

export interface ModelOptionDTO {
  id: string;
  reasoningEfforts?: string[];
}

export interface ProviderDTO {
  name: string;
  /** provider 类型：openai = OpenAI 兼容 HTTP；其余 = 委托本机对应 CLI（无需 baseURL）。 */
  kind: ProviderKindDTO;
  baseURL: string;
  model: string;
  reasoningEffort?: string;
  verbosity?: string;
  /** Locally cached CLI model catalog; manual model IDs also work. */
  modelOptions?: ModelOptionDTO[];
  reasoningEfforts?: string[];
  supportsJsonMode: boolean;
  /** key 形态：literal=字面值（掩码展示）/ env=引用环境变量 / none=未配置 */
  keySource: 'literal' | 'env' | 'none';
  /** literal 时的掩码（sk-…末4位）；不回传明文 */
  keyMasked?: string;
  /** env 时的变量名 */
  keyEnvVar?: string;
  /** key 当前是否能解析出非空值 */
  keyResolved: boolean;
}

export interface ProviderProbeDraftDTO {
  providerName?: string;
  baseURL: string;
  model: string;
  newApiKey?: string;
  supportsJsonMode: boolean;
}
export type ProviderProbeResultDTO = { kind: 'models'; models: string[]; truncated: boolean } |
  { kind: 'tested'; model: string; elapsedMs: number };

export interface WatchDirDTO {
  processing?: 'source' | 'wiki';
  enabled?: boolean;
  recursive?: boolean;
  /** null resets an existing type filter; omitted preserves it for older clients. */
  extensions?: string[] | null;
  collection?: string;
  fallbackCollection?: string;
  path: string;
  collectionFromSubdir: boolean;
  initialScan: boolean;
}

export interface WatchPreviewDTO {
  supportedExtensions: string[];
  selectedExtensions: string[];
  examined: number;
  newSources: number;
  existingTasks: number;
  existingWiki: number;
  skippedType: number;
  skippedCollection: number;
  complete: boolean;
  samples: { path: string; collection: string; status: 'new' | 'task' | 'wiki' }[];
}

/** 本机检测到的可作为聊天后端的 CLI（claude-code / codex / pi）。「对话模型」区据此追加选项。 */
export interface CliDTO {
  /** provider kind id，如 'claude-code' / 'codex' / 'pi'；未配置时直接作为 activeProvider 取值。 */
  id: DelegateKindDTO;
  label: string;
  /** 本机是否找到该 CLI 的可执行文件。 */
  present: boolean;
}

export type WikiMcpStatus = { state: 'running'; url: string } | { state: 'disabled' | 'occupied' | 'unavailable' };

export interface VisualParsingDTO {
  mode: 'auto' | 'vision';
  /** Empty follows the Wiki provider, subject to the same approved target. */
  provider: string;
  baseURL: string;
  model: string;
}

export interface SettingsDTO {
  visualParsing?: VisualParsingDTO;
  wikiMcpEnabled?: boolean;
  notifications?: { enabled: boolean; sound: boolean };
  revision: string;
  activeProvider: string;
  /** 水合专用 provider；空串 = 自动选第一个 openai。 */
  hydrationProvider: string;
  /** 历史审稿 provider 配置，兼容读取，不再执行。 */
  reviewProvider: string;
  providers: ProviderDTO[];
  /** 本机检测到、可作为聊天后端的 CLI（「对话模型」选择器追加项）。 */
  availableClis: CliDTO[];
  watchDirs: WatchDirDTO[];
  /** 只读展示：当前读白名单（watch 目录自动联动 + 用户手加的） */
  additionalReadPaths: string[];
  readOnly: boolean;
  configPath: string;
}

/** markdown 文档（SOUL.md / REVIEW.md）读取视图：内容 + 落盘路径（供 UI 展示"写到哪"）。 */
export interface SoulDTO {
  revision: string;
  content: string;
  path: string;
}

/** 保存载荷。providers 缺席 = 删除；newApiKey 仅在用户输入了新 key 时携带。 */
export interface SettingsSaveDTO {
  visualParsing?: VisualParsingDTO | null;
  wikiMcpEnabled?: boolean;
  notifications?: { enabled: boolean; sound: boolean };
  expectedRevision: string;
  activeProvider: string;
  /** 水合专用 provider；空串 = 自动选第一个 openai。 */
  hydrationProvider: string;
  providers: {
    name: string;
    kind: ProviderKindDTO;
    baseURL: string;
    model: string;
    /** null clears the override; absent preserves it for older clients. */
    reasoningEffort?: string | null;
    verbosity?: string | null;
    supportsJsonMode: boolean;
    /** 新输入的密钥：openai → apiKey；claude-code → oauthToken；codex/pi → apiKey（API-key 模式；留空=订阅）。 */
    newApiKey?: string;
  }[];
  watchDirs: WatchDirDTO[];
  readOnly: boolean;
}

/* ───── 关系图谱 ───── */

export interface GraphNodeDTO {
  id: string;
  /** Graph key can differ from the legacy slug when duplicate files exist. */
  entryId?: string;
  wikiPath?: string;
  collection: string;
  title: string;
  /** 度数（出+入），节点大小映射用 */
  degree: number;
}

export interface GraphDTO {
  nodes: GraphNodeDTO[];
  /** 仅保留两端都存在的边（悬空 forward link v1 丢弃） */
  edges: { source: string; target: string }[];
}

/* ───── 技能（Skill 管理页） ───── */

/** skill 声明的某个 auth_env，及其当前是否已在环境中配置。 */
export interface SkillEnvDTO {
  name: string;
  set: boolean;
}

/** skill 声明的某个依赖二进制（CLI 集成型用），及其当前是否在 PATH 上。 */
export interface SkillReqDTO {
  bin: string;
  install?: string;
  present: boolean;
}

export interface SkillCardDTO {
  name: string;
  description: string;
  /** registry 中已存在同名 skill = 已安装 */
  installed: boolean;
  /** 该 skill 声明的 http_allow[].auth_env（去重）及配置状态；非空时 UI 提供 appkey 配置 */
  requiredEnv: SkillEnvDTO[];
  /** 该 skill 声明的 requires（依赖 CLI）及在 PATH 上的检测状态；非空时 UI 显示依赖提示 */
  requires: SkillReqDTO[];
  /** skill 是否声明了自测探针（frontmatter `test`）；true 时 UI 显示「测试」按钮 */
  testable: boolean;
}

export interface SkillsDTO {
  skills: SkillCardDTO[];
}

/** skill 自测结果（skills.test 的返回）。 */
export interface SkillTestResultDTO {
  ok: boolean;
  /** 通过时的简短输出 / 失败时的原因，UI 直接展示。 */
  detail?: string;
}

export interface WeReadStatusDTO {
  revision: string; keyConfigured: boolean; accountId?: string; label?: string; testedAt?: string;
  status: 'unconfigured' | 'ready' | 'disabled' | 'retest';
  capabilities: ('shelf' | 'notes' | 'stats')[];
  accounts: { accountId: string; label: string }[];
}
export type LarkCapabilityDTO = 'documents' | 'wiki';
export interface LarkProfileDTO { name: string; appId: string; brand: 'feishu' | 'lark'; active: boolean; user?: string }
export interface LarkAuthorizationDTO { url: string; qrData: string; expiresAt: number; scopes: string[] }
export interface LarkStatusDTO { appId: string; brand: 'feishu' | 'lark'; identity: 'user' | 'bot' | 'none';
  userAvailable: boolean; verified: boolean; userStatus: string; openId?: string; userName?: string; scopes: string[] }
export interface LarkConnectionDTO { revision: string; status: 'unconfigured' | 'ready' | 'disabled'; profile?: string;
  appId?: string; brand?: 'feishu' | 'lark'; openId?: string; userName?: string; testedAt?: string; capabilities: LarkCapabilityDTO[] }
export interface LarkVerifiedDTO extends LarkStatusDTO { token: string }
export interface LarkReadDTO { action: 'search' | 'spaces' | 'nodes' | 'document' | 'permission'; query?: string; space?: string; parent?: string; cursor?: string; reference?: string }
export interface LarkImportDTO { items: { reference: string; documentId: string; status: 'queued' | 'reused' | 'source_changed' | 'needs_review' | 'empty';
  jobId?: string; wikiPath?: string; candidates?: { wikiPath: string; title: string }[] }[]; remaining: string[]; error?: string }
export interface WeReadTestDTO { token: string; notice?: 'update_available' }
export interface WeReadNotebookDTO { bookId: string; title: string; author?: string; noteCount: number; reviewCount: number; bookmarkCount: number; totalNotes: number }
export interface WeReadImportDTO {
  items: { bookId: string; status: 'queued' | 'reused' | 'source_changed' | 'needs_review' | 'empty'; jobId?: string; wikiPath?: string; candidates?: { wikiPath: string; title: string }[] }[];
  remaining: string[]; error?: string;
}

export interface McpDraftDTO {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  cwd?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  auth?: { header: string; value: string };
  oauth?: { clientId?: string; scope?: string; redirectPort?: number };
}
export interface McpServiceDTO {
  id: string;
  name: string;
  transport: McpDraftDTO['transport'];
  address: string;
  status: 'connected' | 'disconnected' | 'disabled';
  toolCount: number;
  authentication?: 'oauth';
}
export interface McpListDTO { revision: string; services: McpServiceDTO[] }
export interface McpInspectionDTO {
  revision: string;
  services: Array<{ name: string; transport?: McpDraftDTO['transport']; existingId?: string;
    variables: Array<{ name: string; available: boolean }>; error?: string }>;
}
export interface McpEditDTO { json: string; oauth: boolean }
export interface McpTestDTO {
  token: string;
  name: string;
  transport: McpDraftDTO['transport'];
  tools: Array<{ key: string; name: string; description: string; selected?: boolean }>;
}

/* ───── 定时任务（Schedule 视图） ───── */

export type ScheduleSpecDTO =
  | { kind: 'once'; at: string }
  | { kind: 'cron'; expr: string; tz: string; timeZoneMode?: 'local' | 'iana' };

export interface ScheduleRunDTO {
  verifiedAt?: string;
  runId: string;
  sessionId: string;
  firedAt: string;
  status: 'ok' | 'failed' | 'skipped' | 'catchUp';
  preview?: string;
  error?: string;
}

export interface ScheduledTaskDTO {
  id: string;
  title: string;
  input: string;
  schedule: ScheduleSpecDTO;
  enabled: boolean;
  catchUp: boolean;
  requireApproval: boolean;
  /** 历史审稿标记，保留但不执行。 */
  review: boolean;
  /** 下一次触发（ISO），无则 null（一次性已过 / cron 不可能触发）。 */
  nextFire: string | null;
  /** 当前查询月的六周网格：每任务每天首个未来触发点（ISO），不是全部执行次数。 */
  upcomingFires: string[];
  timeZonePreview?: {
    legacy: boolean;
    effectiveTimeZone: string;
    declaredTimeZone: string;
    currentNextFire: string | null;
    declaredNextFire: string | null;
    validDeclaredTimeZone: boolean;
  };
  runCount: number;
  runs: ScheduleRunDTO[];
}

/** 创建/更新载荷（bridge 是类型化 TS，可直接用联合，不过 zodToJsonSchema）。 */
export interface ScheduleSavePayload {
  input: string;
  title?: string;
  schedule: ScheduleSpecDTO;
  enabled: boolean;
  catchUp: boolean;
  requireApproval: boolean;
  review: boolean;
}

export interface BootstrapDTO {
  importExtensions?: string[];
  /** Absent when the renderer is connected to an engine predating this field. */
  chatImageMode?: 'vision' | 'ocr' | 'unsupported';
  /** Engine-only offline recovery rehearsal; no live profile is activated. */
  recoveryCopy?: string;
  /** Selected API has credentials configured; not a live connectivity or model-quality check. */
  ready: boolean;
  needsOnboarding: boolean;
  provider: string;
  model: string;
  wikiRoot: string;
  workspaceRoot: string;
  providers: { name: string; model: string; hasKey: boolean }[];
}

/* ───────────────────────── 请求 / 事件 ───────────────────────── */

export type MaintenancePhase = 'preparing' | 'inspecting' | 'copying' | 'verifying' | 'restoring' | 'restarting';
export interface MaintenanceResultDTO {
  sourcePreview?: {
    wikiPath: string; title: string; cachePath: string; copyPath?: string;
    available: boolean; text: string; bytesRead: number; truncated: boolean; reason?: string;
  };
  warnings?: { path: string; message: string }[];
  directory?: string;
  files?: number;
  bytes?: number;
  roots?: number;
  createdAt?: string;
  recovery?: {
    configuration: {
      coverage: 'recorded' | 'unknown'; digestCollection?: string; bindingCount: number; copiedCount: number;
      bindings: { field: string; source: string; copyPath?: string; expectedKind: 'directory' | 'file' | 'either';
        status: 'copied' | 'not-in-copy' | 'wrong-type' }[];
    };
    rootCount: number;
    roots: { source: string; copyPath?: string; kind: 'directory' | 'file' | 'missing'; files: number; bytes: number }[];
    referenceCoverage: 'recorded' | 'unknown';
    cacheCount: number;
    availableCaches: number;
    unavailableCaches: number;
    caches: { wikiPath: string; wikiCopyPath?: string; cachePath: string; cacheCopyPath?: string;
      status: 'available' | 'not-in-copy' | 'unresolved' }[];
  };
  inspection?: {
    roots: { source: string; files: number; bytes: number; missing: boolean }[];
    issues: { path: string; message: string }[];
  };
}

export type EngineRequest =
  | { kind: 'app.prepareUpdate'; operationId: string; destination: string; targetVersion: string }
  | { kind: 'app.resumeUpdate'; operationId: string }
  | { kind: 'app.updateStatus'; operationId: string }
  | { kind: 'app.bootstrap' }
  | { kind: 'app.shutdown' }
  | { kind: 'maintenance.inspect'; operationId?: string }
  | { kind: 'maintenance.backup'; destination: string; operationId?: string }
  | { kind: 'maintenance.verify'; directory: string; operationId?: string }
  | { kind: 'maintenance.restoreCopy'; directory: string; destination: string; operationId?: string }
  | { kind: 'maintenance.readSource'; directory: string; wikiPath: string; operationId?: string }
  | { kind: 'maintenance.cancel'; operationId: string }
  | { kind: 'maintenance.status'; operationId: string }
  | { kind: 'app.saveOnboarding'; provider: string; baseURL: string; model: string; apiKey: string }
  | { kind: 'session.create'; provider?: string; reviewMode?: boolean }
  | { kind: 'session.selectRuntime'; sessionId: string; runtimeId: string; expectedRevision: string }
  | { kind: 'session.setReviewMode'; sessionId: string; reviewMode: boolean }
  | { kind: 'session.list' }
  | { kind: 'session.resume'; sessionId: string }
  | { kind: 'session.rename'; sessionId: string; title: string }
  | { kind: 'session.delete'; sessionId: string }
  | { kind: 'session.send'; sessionId: string; text: string; scope?: ScopeDTO; images?: ChatImage[] }
  | { kind: 'session.reset'; sessionId: string }
  | { kind: 'session.digest'; sessionId: string; collection?: string }
  | { kind: 'session.abort'; sessionId: string }
  | { kind: 'approval.answer'; approvalId: string; answer: 'yes' | 'no' | 'always' }
  | { kind: 'wikiMcp.status' }
  | { kind: 'library.importFiles'; collection: string; files: import('./fileImport.js').ImportSelection[] }
  | { kind: 'library.collections' }
  | { kind: 'library.entries'; collection: string }
  | { kind: 'library.mentionTree' }
  | { kind: 'library.entry'; id: string; collection?: string; wikiPath?: string }
  | { kind: 'library.search'; query: string; collection?: string; tag?: string; tags?: string[]; untagged?: boolean; sourceType?: string; includeOriginals?: boolean; offset?: number }
  | { kind: 'library.source'; id: string; collection?: string; wikiPath?: string }
  | { kind: 'library.sourceDocument'; jobId: string }
  | { kind: 'library.editDraft'; wikiPath: string }
  | { kind: 'library.exportPreview'; wikiPath: string }
  | { kind: 'library.outputOrigins'; wikiPath: string }
  | { kind: 'library.outputExport'; wikiPath: string }
  | { kind: 'library.outputExportSource'; wikiPath: string; revision: string }
  | { kind: 'library.resolveOutput'; path: string }
  | { kind: 'library.locationPreview'; wikiPath: string; target: string }
  | { kind: 'library.confirmLocation'; wikiPath: string; target: string; revision: string }
  | { kind: 'library.createDraft'; draft: NewWikiDraftDTO }
  | { kind: 'library.versionPreview'; wikiPath: string; sourceMode: WikiVersionSourceDTO }
  | { kind: 'library.generateVersion'; input: WikiVersionRequestDTO }
  | { kind: 'library.saveDraft'; draft: WikiDraftDTO }
  | { kind: 'library.history'; wikiPath: string }
  | { kind: 'library.historyVersion'; wikiPath: string; hash: string }
  | { kind: 'library.graph' }
  | { kind: 'queue.digest' }
  | { kind: 'queue.jobLog'; id: string }
  | { kind: 'queue.imagePreview'; id: string }
  | { kind: 'queue.retryDead'; ids?: string[] }
  | { kind: 'queue.ignore'; ids: string[] }
  | { kind: 'queue.action'; id: string; action: 'pause' | 'resume' | 'retry' | 'confirmRetry' | 'markCompleted' | 'cancel' | 'generateWiki' | 'confirmIndependent' | 'refreshLocation'; sourceRevision?: string }
  | { kind: 'settings.get' }
  | { kind: 'settings.probeProvider'; operationId: string; expectedRevision: string; action: 'models' | 'test'; draft: ProviderProbeDraftDTO }
  | { kind: 'settings.cancelProviderProbe'; operationId: string }
  | { kind: 'watch.preview'; operationId: string; expectedRevision: string; target: WatchDirDTO; otherPaths: string[] }
  | { kind: 'watch.cancelPreview'; operationId: string }
  | { kind: 'settings.save'; payload: SettingsSaveDTO }
  | { kind: 'settings.setActiveProvider'; name: string }
  | { kind: 'settings.setHydrationProvider'; name: string }
  | { kind: 'settings.setReviewProvider'; name: string } // Legacy request: rejected; no reviewer is configured.
  | { kind: 'settings.getSoul' }
  | { kind: 'settings.saveSoul'; content: string; expectedRevision: string } // 空串 = 清空/删除 SOUL.md
  | { kind: 'settings.getReview' }
  | { kind: 'settings.saveReview'; content: string; expectedRevision: string } // Legacy request: rejected; REVIEW.md stays untouched.
  | { kind: 'skills.list' }
  | { kind: 'weread.status' }
  | { kind: 'weread.test'; operationId: string; expectedRevision: string; key?: string; accountId: string; label: string }
  | { kind: 'weread.save'; token: string; capabilities: ('shelf' | 'notes' | 'stats')[] }
  | { kind: 'weread.capabilities'; expectedRevision: string; capabilities: ('shelf' | 'notes' | 'stats')[] }
  | { kind: 'weread.disconnect'; expectedRevision: string }
  | { kind: 'weread.read'; operationId: string; expectedRevision: string; target: 'notes' | 'shelf' | 'stats' }
  | { kind: 'weread.import'; operationId: string; expectedRevision: string; selected: string[]; reuseWikiPaths?: Record<string, string>; processing?: 'source' | 'wiki' }
  | { kind: 'weread.cancel'; operationId: string }
  | { kind: 'lark.profiles'; operationId: string }
  | { kind: 'lark.configure'; operationId: string; profile: string; brand: 'feishu' | 'lark'; credentials?: { appId: string; secret: string } }
  | { kind: 'lark.beginLogin'; operationId: string; profile: string; capabilities: LarkCapabilityDTO[] }
  | { kind: 'lark.completeLogin'; operationId: string }
  | { kind: 'lark.test'; operationId: string; profile: string; capabilities: LarkCapabilityDTO[] }
  | { kind: 'lark.cancel'; operationId: string }
  | { kind: 'lark.status' }
  | { kind: 'lark.save'; operationId: string; token: string }
  | { kind: 'lark.disconnect'; expectedRevision: string }
  | { kind: 'lark.read'; operationId: string; expectedRevision: string; input: LarkReadDTO }
  | { kind: 'lark.import'; operationId: string; expectedRevision: string; selected: string[]; reuseWikiPaths?: Record<string, string>; processing?: 'source' | 'wiki' }
  | { kind: 'mcp.list' }
  | { kind: 'mcp.inspect'; json: string; expectedRevision: string; id?: string }
  | { kind: 'mcp.edit'; id: string; expectedRevision: string; portable?: boolean }
  | { kind: 'mcp.test'; operationId: string; expectedRevision: string; id?: string; trusted: boolean; draft?: McpDraftDTO; json?: string; variables?: Record<string, string>; keepOAuth?: boolean; oauth?: McpDraftDTO['oauth'] }
  | { kind: 'mcp.cancelTest'; operationId: string }
  | { kind: 'mcp.save'; token: string; selected: string[] }
  | { kind: 'mcp.connect'; id: string; expectedRevision: string }
  | { kind: 'mcp.disconnect'; id: string; expectedRevision: string }
  | { kind: 'mcp.remove'; id: string; expectedRevision: string }
  | { kind: 'skills.install'; name: string }
  | { kind: 'skills.remove'; name: string }
  | { kind: 'skills.test'; name: string } // 跑 skill 声明的自测探针 → SkillTestResultDTO
  | { kind: 'skills.setEnv'; key: string; value: string } // value 空串 = 清除
  | { kind: 'schedule.list'; calendarMonth?: string }
  | { kind: 'schedule.create'; payload: ScheduleSavePayload }
  | { kind: 'schedule.update'; id: string; payload: ScheduleSavePayload }
  | { kind: 'schedule.delete'; id: string }
  | { kind: 'schedule.runNow'; id: string };

export type EngineEvent =
  | { kind: 'maintenance.progress'; operationId: string; phase: MaintenancePhase }
  | { kind: 'maintenance.finished'; operationId: string; result?: MaintenanceResultDTO; error?: string; cancelled?: boolean }
  | { kind: 'session.thinking'; sessionId: string; text: string }
  | { kind: 'session.assistantText'; sessionId: string; text: string; final: boolean; runtime?: SessionRuntime }
  | {
      kind: 'session.toolRound';
      sessionId: string;
      name: string;
      argsPreview: string;
      ok: boolean;
      preview: string;
    }
  | { kind: 'session.usage'; sessionId: string; inputTokens: number; outputTokens: number }
  /** 本回合 agent 写出的文件产物（write_file / claude-code Write）：绝对路径 + 文件名，UI 显示可打开的文件卡片。 */
  | { kind: 'session.artifact'; sessionId: string; path: string; name: string }
  | { kind: 'session.busy'; sessionId: string; busy: boolean }
  /** 回合结束：该回合 wiki 检索引用到（refs）/ 仅浏览过（browsed）的条目（去重），挂到最后一条助手消息上 */
  | { kind: 'session.refs'; sessionId: string; refs: EntryRefDTO[]; browsed?: EntryRefDTO[] }
  | { kind: 'session.turnDone'; sessionId: string; error?: string }
  /** Invalidates cached display only; persisted messages are unchanged. */
  | { kind: 'session.accessChanged'; sessionId: string; warning?: string }
  | {
      kind: 'session.approvalRequest';
      sessionId: string;
      approvalId: string;
      approvalKind: 'exec' | 'mcp';
      path: string;
      preview: string;
    }
  | { kind: 'session.approvalSettled'; sessionId: string; approvalId: string; answer: string }
  | { kind: 'engine.notice'; level: 'info' | 'warning' | 'error'; text: string }
  | { kind: 'tasks.completed'; count: number; sound: boolean }
  /** Main-process notification click; opens the existing dashboard. */
  | { kind: 'app.showDashboard' }
  | { kind: 'mcp.authorization'; operationId: string; url: string; issuer: string; scope: string }
  | { kind: 'lark.authorization'; operationId: string; authorization: LarkAuthorizationDTO }
  | { kind: 'engine.ready' }
  | { kind: 'engine.disconnected'; reason: string }
  /** 队列状态变化推送（Engine 内部 2s 比对一次，有变化才发）。带全量 digest，UI 免请求。 */
  | { kind: 'queue.update'; digest: QueueDigestDTO }
  | { kind: 'library.collectionsChanged' }
  | { kind: 'library.changed'; wikiPath: string }
  /** 定时任务有变化（tick 触发 / run 完成 / CRUD）。UI 收到后重新拉 schedule.list。 */
  | { kind: 'schedule.update' };

/* ───────────────────────── envelope ───────────────────────── */

export type BridgeMessage =
  | { t: 'req'; id: number; clientId?: string; req: EngineRequest }
  | { t: 'res'; id: number; clientId?: string; ok: true; data: unknown }
  | { t: 'res'; id: number; clientId?: string; ok: false; error: string }
  | { t: 'evt'; evt: EngineEvent };

/** Public state only. Session credentials live in the desktop main process. */
export type EmailAccountStatus = { email: string; expiresAt: number } | null;

export interface EmailAccountAPI {
  available: boolean;
  status(): Promise<EmailAccountStatus>;
  sendCode(email: string): Promise<{ expiresIn: number }>;
  login(email: string, code: string): Promise<NonNullable<EmailAccountStatus>>;
  logout(): Promise<{ revoked: boolean }>;
}

export interface Transport {
  post(msg: BridgeMessage): void;
  onMessage(cb: (msg: BridgeMessage) => void): void;
}

/** 运行时结构校验（跨进程边界的消息不可信任形状）。 */
export function isBridgeMessage(v: unknown): v is BridgeMessage {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  if (m.t === 'req') return typeof m.id === 'number' && typeof m.req === 'object' && m.req !== null;
  if (m.t === 'res') return typeof m.id === 'number' && typeof m.ok === 'boolean';
  if (m.t === 'evt') return typeof m.evt === 'object' && m.evt !== null;
  return false;
}

/* ───────────────────────── client（renderer 侧） ───────────────────────── */

export interface BridgeClient {
  request<T = unknown>(req: EngineRequest, options?: { timeoutMs?: number }): Promise<T>;
  onEvent(cb: (evt: EngineEvent) => void): () => void;
}

export function makeBridgeClient(transport: Transport, options: { timeoutMs?: number } = {}): BridgeClient {
  const clientId = globalThis.crypto?.randomUUID() ?? `${Date.now()}-${Math.random()}`;
  const timeoutMs = options.timeoutMs ?? 60_000;
  let online = true;
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const listeners = new Set<(evt: EngineEvent) => void>();

  transport.onMessage((msg) => {
    if (!isBridgeMessage(msg)) return;
    if (msg.t === 'res') {
      if (msg.clientId !== clientId) return;
      const p = pending.get(msg.id);
      if (!p) return; // 迟到 / 重复响应：丢弃
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error));
    } else if (msg.t === 'evt') {
      if (msg.evt.kind === 'engine.disconnected') {
        online = false;
        for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(msg.evt.reason)); }
        pending.clear();
      } else if (msg.evt.kind === 'engine.ready') online = true;
      for (const cb of listeners) cb(msg.evt);
    }
  });

  return {
    request<T>(req: EngineRequest, requestOptions?: { timeoutMs?: number }): Promise<T> {
      if (!online) return Promise.reject(new Error('engine is disconnected; wait for it to restart'));
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Engine request timed out; its result is unknown. Refresh before retrying.'));
        }, requestOptions?.timeoutMs ?? timeoutMs);
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
        try { transport.post({ t: 'req', id, clientId, req }); }
        catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
      });
    },
    onEvent(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

/* ───────────────────────── server（Engine 侧） ───────────────────────── */

export type RequestHandler = (req: EngineRequest) => Promise<unknown> | unknown;

export interface BridgeServer {
  /** Engine 主动推事件。 */
  emit(evt: EngineEvent): void;
}

/**
 * Engine 侧：注册统一的请求处理器；响应（含异常→error 字符串）自动回填
 * correlation id。未知消息形状直接忽略（不可信输入不抛）。
 */
export function makeBridgeServer(transport: Transport, handle: RequestHandler): BridgeServer {
  transport.onMessage((msg) => {
    if (!isBridgeMessage(msg) || msg.t !== 'req') return;
    void (async () => {
      try {
        const data = await handle(msg.req);
        transport.post({ t: 'res', id: msg.id, clientId: msg.clientId, ok: true, data });
      } catch (err) {
        transport.post({ t: 'res', id: msg.id, clientId: msg.clientId, ok: false, error: (err as Error).message });
      }
    })();
  });
  return {
    emit(evt) {
      transport.post({ t: 'evt', evt });
    },
  };
}

/** 测试/同进程用：互联的一对 transport。 */
export function makeTransportPair(): [Transport, Transport] {
  const aCbs: ((m: BridgeMessage) => void)[] = [];
  const bCbs: ((m: BridgeMessage) => void)[] = [];
  const a: Transport = {
    post: (m) => queueMicrotask(() => bCbs.forEach((cb) => cb(m))),
    onMessage: (cb) => aCbs.push(cb),
  };
  const b: Transport = {
    post: (m) => queueMicrotask(() => aCbs.forEach((cb) => cb(m))),
    onMessage: (cb) => bCbs.push(cb),
  };
  return [a, b];
}

const recoveryReads = new Set<EngineRequest['kind']>([
  'app.bootstrap', 'session.list', 'session.resume', 'library.collections', 'library.entries',
  'library.entry', 'library.search', 'library.source', 'library.sourceDocument', 'library.graph',
  'queue.digest', 'queue.jobLog', 'schedule.list',
]);
export function isRecoveryReadRequest(kind: EngineRequest['kind']): boolean { return recoveryReads.has(kind); }
