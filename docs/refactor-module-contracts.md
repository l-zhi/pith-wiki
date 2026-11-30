# pith 模块结构、接口与独立测试合同

状态：**2026-11-08 的历史目标设计，部分已被后续决策覆盖，不是当前实现清单。** 当前范围与验收以 [执行清单](refactor-execution-todo.md) 和 [实施记录](refactor-progress.md) 为准；术语见 [领域词汇](../CONTEXT.md)。下文保留原提案用于追溯。

本轮不实现记忆模块、资料删除或回收站，不默认引入 SQLite、向量库、新聚合或整套目录分层。已有文件和服务优先复用；原目录兼容升级，备份副本不重绑定为独立可写库。下文相关示例均不能覆盖这些已确认决定，也不能作为增加实体或存储的授权。

本次收敛为 **DDD 模块化单体＋端口/适配器**：按业务能力组织目录，每个模块只有一个面向调用者的公共入口；内部规则、用例与外部依赖分开。解析、队列、对话、检索、记忆可以通过方法直接调用，不要求启动 Electron、HTTP 服务、Phoenix 或真实模型。

文中的目录、方法和测试工厂均为拟议接口，不是已有 API。TypeScript 示例只用于核对合同自洽，不能据此宣称模块已经运行通过。

当前持久任务入口及其实际调用合同见 [持久任务执行](task-execution.md)：`executeNext` 与后台 `runQueue` 共用执行用例，复用 QueueStore，不采用下文拟议的 SQLite 或新 JobRepository。

## 1. 业务边界先于目录分层

### 1.1 上下文与所有权

| 限界上下文 | 拥有的对象与不变量 | 公共用例 | 不拥有的责任 |
|---|---|---|---|
| Knowledge 知识 | Source、Document、Entry、Collection、Classification；源身份/位置版本、目录投影、分类来源、引用定位、文档版本冲突 | 导入来源、保存文档、解析、派生 Entry、检索 | 不负责对话状态、任务领取、长期记忆确认 |
| Conversations 对话 | Session、Turn、Message；同会话单轮写入、工具消息合法、实际模型快照 | 创建/恢复会话、执行一轮、取消、切模型 | 不直接访问 Wiki 文件、向量库或队列表 |
| Memory 记忆 | MemoryRecord、候选、确认、有效期、来源、遗忘 | 提议/确认/纠错/召回/遗忘 | 不拥有原文、会话正文；不把检索命中直接升级为已确认事实 |
| Automation 自动化 | Job、Attempt、Schedule、Approval 等执行记录；状态转换、租约与幂等 | 入队、执行下一项、重试、取消、计算触发 | 不实现解析器、对话循环或飞书同步业务 |
| Integrations 外部接入 | Connection、授权状态、同步游标、外部对象映射 | 连接、发现、调用、增量读取 | 不直接修改其他模块的表或扩大用户 scope |
| Artifacts 产物 | Artifact、版本、输出路径与来源登记 | 登记、预览、导出、删除 | 不把输出文件误当原文或长期记忆 |
| Identity 身份（后期） | 账号登录、设备会话、权益 | 登录、刷新、退出、注销 | 不拥有本地 Session/知识库，不隐式云同步 |

解析与检索是 Knowledge 内可独立使用的支持模块，不为了每个函数都设一个 DDD 上下文。模型传输、更新、遥测、凭据管理是技术能力，不命名成业务聚合。沿用当前 [CONTEXT.md](../CONTEXT.md) 的 Session、Entry、Scope 等词义；新增 MemoryRecord/Source 等在此作为目标词汇，实施阶段再正式修订领域词汇表。

聚合是事务和规则的边界，不是一个装满对象的全局模型：Job＋其当前执行版本、Session＋当前 Turn 写入约束、Document＋revision、MemoryRecord＋版本分别维护不变量。列表与统计可以使用只读投影，不必加载所有消息/文档。跨上下文只传 ID、版本和公共 DTO，不传内部实体或 ORM 对象。

### 1.2 先澄清“Wiki 换向量库”

现有 [LibraryService](../src/wiki/library.ts) 保存水合 Entry，[ContextAssembler](../src/wiki/assembler.ts) 检索这些内容；它们尚不是具有确认、遗忘等生命周期的长期记忆模块。

- **权威数据**：原文、会话、确认记忆及其版本和删除标记。必须可导出、审计、恢复。
- **知识组织策略**：例如 LLM Wiki 将材料整理成 Entry 与链接；是一种派生加工与组织方式。
- **查找策略**：关键词、Wiki 链接、向量、混合检索，决定如何找候选。
- **存储适配**：文件、SQLite、远端数据库等，决定如何持久化某类数据。

因此默认方案是“同一份规范记忆数据＋可替换召回策略”，而不是把向量库当成全部记忆。向量距离不能替代有效期、权限、确认和遗忘规则。若后续插件同时接管权威存储，也必须实现独立的 MemoryRepository 合同与迁移协议，不能只实现 `search()` 就视为完整替代。

## 2. 目标目录结构

先采用下列逻辑结构，保留当前根项目与 `desktop/` 两套构建；不把包管理器迁移作为业务重构前置。目录按功能纵向组织，禁止全仓只建 `services/`、`repositories/`、`utils/` 大杂烩。

```text
src/
  shared-kernel/                  # 少量稳定值类型：ID、Revision、Result、Scope
  modules/
    knowledge/
      public.ts                   # 文档/来源/Entry 用例与 DTO，不暴露内部表
      create.ts                   # 显式注入依赖的工厂，不读取 env、不启动后台循环
      domain/                     # Source/Document/Entry 规则与值对象
      application/                # 导入、保存、派生 Entry 用例
      ports/                      # SourceRepository、DocumentRepository、BlobStore
      adapters/                   # markdown-files、sqlite-metadata
      parsing/                    # 独立模块：public/create/domain/application/ports/adapters
      retrieval/                  # 独立模块：public/create/domain/application/ports/adapters
      capture/                    # 接收观察记录、幂等导入、位置确认；同结构按需建立
      classification/             # 标签来源、人工决策、类型/日期、目录与标签查询投影
      testing/                    # knowledge 专用 fixture/适配器测试入口
    conversations/                # public/create/domain/application/ports/adapters/testing
    memory/                       # 同结构；权威记录与召回索引分别建端口
    automation/                   # 同结构；jobs 与 schedules 各自用例
    integrations/                 # 同结构；MCP / HTTP / 业务 CLI 适配
    artifacts/                    # 同结构
    identity/                     # 后期增加，未实施前不建空壳
  platform/
    models/                       # pi 适配、模型能力和调用预算
    security/                     # 路径安全、敏感数据、凭据访问合同
    observability/                # no-op / Phoenix 适配
    persistence/                  # 数据库连接、事务设施；无跨域业务仓储
    migration/                    # 迁移执行设施；各域提供自己的映射
    files/                        # 本地可用性/云占位下载 Adapter；不实现云同步协议
  workflows/
    import-document.ts            # 编排解析、保存、索引；同时作为 Job handler
    ingest-capture.ts             # 受管截图 → 解析/OCR → 索引 → Wiki/分类候选
    sync-connection.ts            # 外部批次、Source 变更、派生任务
    extract-memory.ts             # 会话记录 → 记忆候选
  composition/
    create-core.ts                # 装配真实适配器；无 Electron import
    job-handlers.ts               # 按 Job kind 注入 workflows
desktop/src/
  engine/                         # 只做生命周期、协议路由、create-core 装配
  main/                           # 窗口、系统凭据、更新
  preload/                        # 受限桥接
  shared/                         # IPC DTO/envelope；不是领域模型权威来源
  renderer/src/features/          # chat/documents/jobs/memory/connections/settings
    documents/                    # 来源目录树、标签视图、原文与分类纠错
    settings/                     # 一次性配置采集根和自动处理方式
tests/
  modules/<module>/               # 通过 public.ts 的行为测试
  contracts/<port>/               # 所有替换适配器共跑一套合同
  workflows/                     # 无 UI 的跨模块集成
  architecture/                  # 禁止依赖与公开出口检查
  fixtures/                       # 合成/脱敏样本
  evals/                          # 固定数据集、质量评估及报告入口
desktop/tests/                    # IPC、renderer、安装态/Electron 冒烟
docs/
  refactor-desktop-first.md
  refactor-module-contracts.md
```

以上是目标树，当前不创建空目录。只有存在真实规则才建 domain 文件；简单适配器不必凑满每层。现有 `src/wiki/`、`src/llm/` 等按用例逐个迁入，短期旧路径可 re-export，新代码禁止反向依赖旧路径。

### 2.1 依赖规则和组装位置

1. `domain` 只依赖本上下文规则与少量 shared-kernel，不导入 Node I/O、数据库、Electron、pi 或其他上下文。
2. `application → domain + ports`；`adapters → ports`。端口由需要能力的调用方定义；数据库/SDK 类型不出适配器。
3. 跨模块访问只允许 `public.ts`。运行时构造走 `create.ts`，适配器导入仅出现在 composition、该模块内部或合同测试；禁止 `other-module/adapters/...` 深层导入。
4. Conversations 定义 ContextPort、AgentPort、ToolPort 等消费者端口。composition 将 Memory/Retrieval 公共用例桥接进去；对话模块不直接依赖它们的实现或后台队列。
5. Automation 只识别 job kind/payload/schema 与注入的 handler。workflow 可以调用解析、文档、检索；解析和检索不回头依赖 Automation，避免环。
6. 长期记忆提取通过 workflow 读取 Conversations 公共快照并写 Memory 候选；Memory 不回调 Conversations 创建循环。Memory 对来源引用只存 ID/版本，经注入的来源授权查询检查有效性。
7. 配置、时钟、ID 工厂、存储、网络、日志、模型均显式注入。import/create 不读用户目录、不启动 timer、不访问网络；`start/close` 显式管理资源。
8. 共享数据库只是实现便利：每个上下文拥有自己的表和迁移；禁止业务跨域 JOIN/直接写表。跨域查询用公共投影接口，可靠变更通知用 outbox。

目标 CI 增加导入规则与循环检查：违规深导入、domain 引用基础设施、模块静态构造真实客户端、生产源码导入 testing 都阻止合入。先扫描现状设置只减不增的迁移清单；完成迁移后清零豁免，不靠永久全目录 ignore。

## 3. 可直接调用的核心 Interface

### 3.1 小接口，确定的返回值

一次直接调用应能够完成对应业务行为；测试不需要操作桌面界面。队列是持久化执行方式，不是调用解析/检索的唯一入口。

| 模块 | 调用入口 | 独立测试需要的依赖 | 不需要 |
|---|---|---|---|
| Parsing | `parse(input, context)` | 内存字节、指定 parser、可控取消信号 | 数据库、队列、模型、Electron |
| Automation | `enqueue(spec, key)`、`executeNext(context)`、`get(jobId)` | 内存或临时 SQLite、FakeClock、假 handler | 真实解析器、模型、网络 |
| Conversations | `createSession`、`sendTurn(input, context)` | 临时会话仓储、ScriptedAgent、固定上下文/工具 | 真实 API、Wiki、Phoenix、Electron |
| Retrieval | `index(batch, context)`、`search(query, context)` | 固定文档片段、可替换 index、权限/版本查询 | 会话、队列、真实 embedding 服务 |
| Memory | `propose/confirm/recall/forget` | 规范记录仓储、可替换召回适配、权限/时钟 | UI、Job runner、真实 LLM |

`executeNext` 是与生产 worker 共用的单步执行入口，不启动轮询，找不到可运行任务返回 idle；生产循环仅负责反复调用与等待。`sendTurn` 等待一轮终态，流式内容通过 observer 接收；桌面 IPC 的 `startTurn` 立即返回 receipt，是它的宿主包装，不是第二套对话实现。Memory 的 propose 接收结构化候选，使用 LLM 抽取候选属于独立 workflow。

领取任务的 worker context 仅用于执行器身份、取消与期限；handler 的 scope/权限从该 Job 的已保存授权和当前有效权限重新求交集，不能继承一个全库 worker 的无限权限。调用 enqueue 前由可信宿主绑定授权快照，持久 payload 不接受模型自行声明权限。

### 3.2 核心类型草案

本节与第 8 节所有 TypeScript 代码块一起提取为一个独立文件作静态检查（FacetQuery/Coverage 定义见第 8 节）。为保持短小，列出主要方法；完整 CRUD 继续参照主方案第 3 节。这里的 `declare` 只声明后续测试装配入口，不提供实现。

```typescript
type Id = string;
type Revision = number;
type Failure = {
  code: 'CANCELLED' | 'TIMEOUT' | 'INVALID_INPUT' | 'CONFLICT' |
    'PERMISSION_DENIED' | 'NOT_FOUND' | 'UNAVAILABLE' |
    'UNSUPPORTED' | 'RECOVERY_REQUIRED';
  message: string;
  retryable: boolean;
};
type Result<T> = { ok: true; value: T } | { ok: false; error: Failure };
type Context = {
  runId: Id;
  signal: AbortSignal;
  deadlineAt: number;
  scope: { workspaceId: Id; collectionIds: readonly Id[] };
  authorizationRef: Id;
};
type Anchor = { sourceId: Id; revision: Revision; blockId: Id; page?: number };
type Block = { text: string; anchor: Anchor };
type Parsed = { parserVersion: string; blocks: readonly Block[]; warnings: readonly string[] };
interface Parsing {
  parse(input: { sourceId: Id; revision: Revision; bytes: Uint8Array; mime: string },
        ctx: Context): Promise<Result<Parsed>>;
}
type JobSpec = { kind: string; payloadVersion: number; payload: unknown };
type JobView = {
  id: Id;
  status: 'queued' | 'running' | 'waiting_retry' | 'waiting_approval' |
    'paused' | 'cancel_requested' | 'cancelled' | 'succeeded' | 'failed' | 'needs_attention';
};
interface Jobs {
  enqueue(spec: JobSpec, idempotencyKey: string): Promise<Result<{ jobId: Id }>>;
  executeNext(ctx: Context): Promise<Result<{ kind: 'idle' } | { kind: 'executed'; job: JobView }>>;
  get(jobId: Id): Promise<Result<JobView>>;
}
type Hit = { anchor: Anchor; text: string; score: number };
interface Retrieval {
  index(input: { blocks: readonly Block[]; projectionVersion: string }, ctx: Context): Promise<Result<void>>;
  search(input: { query: string; limit: number; mode: 'exact' | 'semantic' | 'hybrid'; filters?: FacetQuery },
         ctx: Context): Promise<Result<{ hits: readonly Hit[]; indexRevision: string; coverage: Coverage }>>;
}
type ModelSelection = { providerId: Id; modelId: Id };
type TurnEvent = { seq: number; kind: 'text' | 'tool' | 'usage'; payload: unknown };
interface Conversations {
  createSession(input: { model: ModelSelection }): Promise<Result<{ sessionId: Id }>>;
  sendTurn(input: { sessionId: Id; text: string; onEvent?: (event: TurnEvent) => void },
           ctx: Context): Promise<Result<{ turnId: Id; text: string; citations: readonly Anchor[] }>>;
}
type MemoryRecord = {
  id: Id; revision: Revision; text: string;
  status: 'candidate' | 'confirmed' | 'forgotten';
  provenance: readonly Anchor[];
};
interface Memory {
  propose(input: { text: string; provenance: readonly Anchor[] }, ctx: Context): Promise<Result<MemoryRecord>>;
  confirm(input: { id: Id; expectedRevision: Revision }, ctx: Context): Promise<Result<MemoryRecord>>;
  recall(input: { query: string; limit: number }, ctx: Context): Promise<Result<readonly MemoryRecord[]>>;
  forget(input: { id: Id; expectedRevision: Revision }, ctx: Context): Promise<Result<void>>;
}
```

合同说明：示例 Context 是主方案 RunContext 的必要子集，实际还包含配置版本、trace 等字段；省略的细粒度 entry/folder scope 不代表允许跨范围。authorizationRef 只能由宿主/测试装配签发并查验，不能相信模型提供的字符串。空 collectionIds 表示未授权任何集合；“全部集合”需显式解析成当前可访问集合，不能以空数组默认全库。

示例 MemoryRecord 只展示来自文档的 provenance；正式来源类型还要包含带 sessionId/turnId/messageId/revision 的会话引用，以及用户直接确认记录。不得为会话记忆伪造 Source。状态与有效期、作用域等未展示字段需按主方案补全后再冻结合同。

每个公共用例返回 Result；可预期业务失败不抛裸异常，适配器异常转换为稳定 Failure，程序错误交给顶层故障处理。取消返回 CANCELLED，不能当成功文本。列表有界、排序规则稳定；不返回 SDK、数据库游标或无限流对象。Job payload 按 kind＋payloadVersion 注册 schema 并在入队时校验，unknown 不代表接受任意结构。输入 bytes 用于小样本/普通文件，超大文件另注入可控 BlobReader，不要求一次全读进内存。

### 3.3 最小调用示例

下面的函数是拟议的无 UI 测试用例，使用与生产相同的公共 Interface；工厂注入真实用例＋测试适配器。它没有模拟整个 Parsing/Jobs 等被测模块。

```typescript
function must<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(r.error.code + ': ' + r.error.message);
  return r.value;
}
function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}
type Harness = {
  parsing: Parsing; jobs: Jobs; retrieval: Retrieval;
  conversations: Conversations; memory: Memory;
  context(): Context; close(): Promise<void>;
};
// 待实现：markdown parser、可控时钟、内存仓储、ScriptedAgent、Wiki 召回适配。
// probe Job handler 对校验后的 payload 做确定性处理并成功结束。
declare function createTestHarness(): Promise<Harness>;
async function exampleContract(): Promise<void> {
  const h = await createTestHarness();
  try {
    const parsed = must(await h.parsing.parse({
      sourceId: 'source-1', revision: 1, mime: 'text/markdown',
      bytes: new TextEncoder().encode('会议在周三举行。')
    }, h.context()));
    check(parsed.blocks.some(b => b.text.includes('周三')), '解析不能丢正文');
    must(await h.retrieval.index({ blocks: parsed.blocks, projectionVersion: 'test-v1' }, h.context()));
    const found = must(await h.retrieval.search({ query: '周三', mode: 'exact', limit: 5 }, h.context()));
    check(found.hits.some(h => h.anchor.sourceId === 'source-1'), '引用应指向原文');

    const spec = { kind: 'probe', payloadVersion: 1, payload: { value: 1 } };
    const first = must(await h.jobs.enqueue(spec, 'same-operation'));
    const again = must(await h.jobs.enqueue(spec, 'same-operation'));
    check(first.jobId === again.jobId, '重复入队应幂等');
    must(await h.jobs.executeNext(h.context()));
    check(must(await h.jobs.get(first.jobId)).status === 'succeeded', '单步即可验证执行');

    const session = must(await h.conversations.createSession({ model: { providerId: 'fixture', modelId: 'scripted' } }));
    const turn = must(await h.conversations.sendTurn({ sessionId: session.sessionId, text: '你好' }, h.context()));
    check(turn.text === '你好，测试用户。', '可控 Agent 应返回固定结果');

    const candidate = must(await h.memory.propose({ text: '会议在周三', provenance: parsed.blocks.map(b => b.anchor) }, h.context()));
    const confirmed = must(await h.memory.confirm({ id: candidate.id, expectedRevision: candidate.revision }, h.context()));
    const before = must(await h.memory.recall({ query: '会议', limit: 5 }, h.context()));
    check(before.some(m => m.id === confirmed.id), '确认后应能召回');
    must(await h.memory.forget({ id: confirmed.id, expectedRevision: confirmed.revision }, h.context()));
    const after = must(await h.memory.recall({ query: '会议', limit: 5 }, h.context()));
    check(after.every(m => m.id !== confirmed.id), '遗忘后不得召回');
  } finally {
    await h.close();
  }
}
```

这段组合示例便于理解衔接；实际测试拆成各模块独立用例，每个 createTest… 工厂只装该模块需要的依赖，不强制构建整个 Harness。Fixture 固定语义：`source-1` 已授权、exact 检索支持中文子串、ScriptedAgent 应答为示例文本。内存适配器通过的测试必须能在临时真实适配器重复执行，不能把 fake 的行为当产品正确性的证据。

## 4. 清晰的跨模块衔接

| 链路 | 调用与数据 | 一致性与失败处理 |
|---|---|---|
| 文档导入 | 宿主调用 import workflow → Knowledge 登记 source/revision → Job 入队 → handler 调 Parsing.parse → Knowledge 保存解析结果 → Retrieval 建索引 | Source 变更与 outbox 同一提交；dispatch 重试按 operationId 去重；解析失败不删除源；索引失败显示 pending，不冒充已可检索 |
| 对话 | Conversations.sendTurn → 注入 ContextPort → Memory/Retrieval 公共接口 → AgentPort（pi）→ ToolPort → 规范消息与结果 | ContextPort 汇总预算与出处；调用 scope 在宿主与数据访问处执行；对话模块不查其他域的表；取消不再派发工具 |
| 记忆提取 | 会话完成事件 → extract-memory workflow → 读取固定 turn revision → 模型抽取 → Memory.propose | 按 session/turn/extractorVersion 去重；候选与确认分开；源被删/撤权时不得重新生成有效记忆 |
| 定时任务 | Schedule.computeDue → occurrence → Jobs.enqueue → 注入 handler | 定时器不直接调用 Agent；job receipt 不表示完成；幂等键避免同触发多次入队 |
| 第三方同步 | Integrations 返回外部版本批次 → workflow 写 Knowledge → 记录批次成功 → 提交游标 | 跨域无大事务；重复批次按外部 ID/version 去重；落库失败不前移游标；已删除外部对象投影失效 |

对同步查询直接方法调用；对需要持久恢复的跨域后续动作使用 outbox/inbox。事件最少包含 `eventId, eventType, schemaVersion, aggregateId, aggregateRevision, occurredAt, causationId`，消费者按 eventId 去重且处理乱序/旧版本。事件载荷存稳定 ID 和版本，不默认复制全文或秘密。

**领域事件与 IPC 事件分开。** 领域事件表达 DocumentRevised、MemoryForgotten 等事实；IPC envelope 才携带 engineGeneration、seq、correlationId 和 UI 进度。已有主方案 DomainEvent 行原来混入了两种含义，本次修订后按此区分。没有业务需要时不用事件溯源重建全部状态。

## 5. Wiki、向量及插件的替换合同

### 5.1 必须分开的 Seam

| Seam | 规范所有者 | 可替换 Adapter | 不可绕过的规则 |
|---|---|---|---|
| MemoryRepository | Memory | 内存、SQLite、后续兼容远端存储 | revision 乐观并发、来源、状态、tombstone、稳定 ID、导出格式 |
| MemoryRecallIndex | Memory | WikiRecallIndex、VectorRecallIndex、HybridRecallIndex | 仅返回候选 ID/revision/score；最终内容和权限由 MemoryRepository/权限端口复核 |
| SearchIndex | Knowledge Retrieval | KeywordIndex、VectorIndex、HybridIndex | 标准 hit/anchor、scope、源版本、删除和可见性；不改变上层 search 方法 |
| Parser | Knowledge Parsing | Markdown/PDF/DOCX 等现有实现及外部解析器 | 规范 Block/Anchor、大小限制、取消、空文本/损坏错误 |
| AgentPort | Conversations | PiAgentAdapter、ScriptedAgent 测试适配 | turn 事件/结果、取消、工具合同、模型快照；不泄漏 pi 历史结构 |
| JobRepository | Automation | 内存、SQLite | 原子 claim、租约/version、幂等键、状态转换；in-memory 不证明真实崩溃恢复 |

业务调用方只依赖公共 Interface，组装时可显式选择 `memoryRecall: wiki / vector / hybrid`，provider 选择不塞进每次业务方法。工厂按类型实例化适配器，不用全局 service locator，也不创建一个包含几十种能力的通用 PluginManager。

MemoryRecallIndex 的最小操作为 `upsert(records, projectionVersion)`、`query(query, scope, limit)`、`remove(ids, revision)`、`status()`；MemoryRepository 提供按 ID 读取、条件版本写入、分页导出、tombstone 查询。SearchIndex 使用同样的版本/删除原则，但存的是文档块而非 MemoryRecord，不共享错误的领域实体。

初期真实适配为现有 Wiki/关键词路线，另有内存/脚本测试适配。向量路线先完成合同型 prototype 与评估，再选数据库；不是本轮直接引入向量依赖。测试适配验证可注入性，两个生产适配通过同一套合同后才能宣称实际可替换。

### 5.2 能力协商与插件限制

适配器 manifest 声明 `adapterId, contractVersion, capabilities, configurationSchema`；能力至少区分 exact/semantic、filtering、upsert/delete、readAfterWrite、一致性/大小限制。装配阶段验证，缺少必要删除、作用域过滤或规范导出能力的实现不得成为默认持久后端；不支持的检索 mode 返回 UNSUPPORTED，不静默当成功。

不能仅依赖远端向量库声明已过滤。规范服务在返回前再检查候选对应记录的 workspace、collection、revision、确认状态和 tombstone。后过滤可能导致结果不足，需分页补取并有上限；可返回不足量，不能越权补齐。原始候选和未过滤内容不得提前进入模型/日志。

远端插件发送文本或 embedding 前必须符合连接器授权及出站策略；embedding 同样可能暴露信息。任意第三方 JS 不直接加载进 Engine；外部扩展通过受控进程/RPC/MCP 接入，受超时、大小、取消、认证约束。内置可信适配器可在进程内，但仍走同一合同。模型 Token、外部连接凭据、记忆存储凭据分别管理。

### 5.3 索引切换的操作协议

1. 记忆/文档权威数据保持原位；创建目标索引独立 namespace，记录 schema、分块、embedding 模型/维度、算法和版本，不能复用不兼容向量。
2. 取权威数据快照水位，后台重建；重放水位后的更新/删除事件，保证追平。旧索引继续服务，不能同时让两个后端成为权威写入者。
3. 在相同数据集、权限范围和质量预算下做 shadow read 对照；只读比较，不双跑写工具，不额外上传未经授权的真实内容。
4. 目标适配通过合同、安全、质量与性能门禁后，原子切换 active index generation。进行中的 query 使用固定 generation，结果回到服务层仍按当前删除/授权状态复核。
5. 源删除先写 tombstone，使所有召回路径立即不可见，再异步删向量和缓存。删除任务失败可重试；导出和物理擦除结果分别报告。
6. 回退检索策略时，旧索引必须追平变更/删除水位；否则先重建或暂时不可用，不能把旧数据复活。无可靠旧索引时降级到经过授权的精确检索，界面显示降级。

这只是**派生索引切换**。替换 MemoryRepository 等权威存储需要主方案完整备份/迁移/校验/冻结写入/激活流程；不能套用“改个插件名”的热切换。旧插件无法导出状态或删除标记时阻止迁移，不静默丢弃。

## 6. 接口文档与测试的交付要求

### 6.1 每个模块一页可执行合同

实施时每个模块 README 固定包含：职责/非职责、公开方法、输入限制/默认值、结果/错误码、授权/scope、事务/一致性、幂等/取消、资源 start/close、一个最小调用例、合同测试位置。示例从编译检查过的测试片段生成或在 CI 提取校验，避免复制后漂移。

跨模块代码只从 public.ts 引用 DTO；IPC 从这些 DTO 映射，不另造一套语义不同的消息。端口分只读/写入角色，审稿只注入只读端口；不得用一个布尔标记或提示词取代能力隔离。新的必要字段、错误语义、默认值变更都算合同变更，带迁移/兼容测试；增加可选字段不能改变旧调用的默认效果。

### 6.2 测试矩阵

| 级别 | 测试内容 | 可重复执行方式 |
|---|---|---|
| Domain | revision、状态机、过期、权限/范围值规则 | 纯函数/对象方法，注入时间，无 I/O |
| Application | parse、sendTurn、recall、enqueue 等公共用例 | 真用例＋in-memory/ScriptedAgent，不 mock 被测用例 |
| Adapter contract | 同一 suite 传不同 factory | SQLite/内存、Wiki/向量、真实/脚本协议适配复用断言；每次隔离数据并关闭资源 |
| Workflow integration | 导入→解析→索引、对话→产物、同步→Source | 临时真实存储＋可控外部接口，验证 outbox 重复/乱序/断点恢复 |
| Failure/restart | 进程崩溃、取消、租约过期、旧 worker 提交、迟到事件 | 子进程和故障注入；不用普通内存 fake 冒充 crash 测试 |
| Quality evaluation | 不同检索/记忆策略的正确率、召回、延迟和费用 | 固定样本＋Phoenix 实验；统计和主方案门槛；不替代权限/迁移测试 |
| Desktop | UI/IPC、系统凭据、升级 | 只验证宿主特有行为，不用 UI 点击代替核心合同测试 |

建议后续提供 `test:parsing`、`test:jobs`、`test:conversations`、`test:retrieval`、`test:memory`、`test:contracts`、`test:architecture` 脚本；**当前尚未新增这些命令**。普通模块测试默认零真实 API 调用，禁止读取生产目录。云/真实模型测试单列 opt-in，不可静默 skip 后显示全部验收通过。

### 6.3 必须通过的替换与独立性用例

- Parsing：仅给 bytes/mime 和 fake context 就得到正文/锚点；取消/损坏输入有稳定错误，不需要启动队列。
- Jobs：仅提供 spy handler 和 FakeClock 即可验证幂等、重试、等待审批、取消；真实库合同另验证事务与重启。
- Conversations：不装数据库驱动或启动 Electron，用内存会话仓储＋ScriptedAgent 完成一轮并持久化消息；AgentPort 的 pi 适配另做集成合同。
- Retrieval：同一份 source fixture 分别走关键词与向量候选适配，返回相同类型/授权规则；不要求排序和 score 完全相等，质量差异走评估。
- Memory：将 WikiRecallIndex 换成向量适配，只改 composition/配置和适配器相关测试，Conversations 与 Memory application 无须修改。共同验证确认、版本、撤权、遗忘及 stale index 不复活数据。
- 连续调用：重复运行无跨测试共享状态、未关闭句柄或残留计时器；适配器关闭后新调用返回明确不可用状态。

## 7. 对原阶段计划的增补

保持主方案 T01—T32 编号，增加以下交付约束，不另开第二套相冲突的排期。

| 原任务 | 本轮新增交付／门禁 |
|---|---|
| T01 | 按模块基线目录建测试入口、测试工厂、架构依赖清单；验证 import/create 无外部副作用 |
| T02—T03 | 测量通过端口注入；记录具体适配器/索引 generation；同 dataset 可切不同适配，不依赖完整桌面启动 |
| T04 | 建 `modules`/`workflows`/`composition` 的导入规则，迁出共享能力；首批不机械搬完全仓 |
| T05—T06 | 在 JobRepository、MemoryRepository 等角色明确的端口验证适配；各域负责迁移，禁止通用任意表 CRUD 仓储 |
| T08—T11 | Conversations 与 ToolGateway 的方法级合同；注入 AgentPort/ContextPort；把 IPC receipt 与 sendTurn 终态区分 |
| T12—T14 | enqueue/executeNext 与生产 worker 同用例；handler 由 composition 注入，Automation 不依赖解析/对话实现 |
| T16—T17 | 首先交付 Parsing/ Retrieval 独立公共方法和合同；原文版本/锚点规范化，再接队列与 UI |
| T18—T20 | 文件登记和文档保存保持独立用例；跨域可靠通知与失败对账测试 |
| T21—T23 | 明确 MemoryRepository 与 MemoryRecallIndex；Wiki 适配先落地，向量候选通过同一合同后再评估启用 |
| T24—T26 | MCP/HTTP/CLI 作为 Integrations 适配；协议能力校验、权限及凭据不进入领域实体 |
| T27—T28 | 清理旧实现前检查所有公开用例无 CLI/Electron/供应商 DTO 依赖；过渡 re-export 与导入豁免归零 |
| T29—T32 | 更新与账号使用宿主适配；不可成为离线解析/检索/记忆测试的前置条件 |

实施顺序示例：先选 Parsing 做第一个完整纵向切片：冻结旧转换行为 → 定义 parse 合同 → 适配现有 converter → 方法级测试 → 让原队列 handler 调同一方法 → 删除重复转换逻辑。再以相同方式收敛 Jobs、Retrieval、Conversations。Memory 等有可用数据/会话合同后接入，不能通过增加一层转发门面就算完成模块化。

## 8. 截图采集、目录标签与双视图 Interface 增补

对应主方案第 11 节 A/B/C、需求 R15—R18。以下目录、方法和测试均为目标设计，仍未实施。Capture 与 Classification 是 Knowledge 内的支持 Module；不新增“云同步微服务”，不让目录视图直接扫描所有磁盘路径。Interface 隐藏重复通知、幂等登记、标签来源合并和索引一致性这些 Implementation 细节，调用方只提交业务意图。

### 8.1 调用与所有权

```text
platform/files Adapter（真实本地文件／测试内存文件）
  → 宿主注册观察记录 observationId（绑定已授权根、相对路径、文件版本）
  → Capture.ingest(observationId, Context)
      → 未下载：waiting_download，等待 Adapter 再观察
      → 可用：验证/保存受管原图，Source＋目录投影＋持久入库意图
      → Jobs.enqueue（或首批兼容队列）；receipt 返回 sourceId/jobId
  → ingest-capture workflow
      → Parsing.parse（原图字节 → OCR blocks/原文锚点）
      → Knowledge 保存原文 → Retrieval.index
      → Wiki 派生与分类候选 → Classification（保留人工决策）
  → Classification.query（目录/标签）或 Retrieval.search（跨目录查询）
```

Capture 通过需要方定义的端口提交持久入库意图；composition 桥接到 Jobs，内部不深导入队列实现。Knowledge 拥有来源/位置/分类元数据；Jobs 只拥有执行状态。OCR Adapter、可读性 Adapter、存储仓储分别可替换，不要求调用者处理 iCloud 原生对象或 SQLite 行。未调用任何模型时也可测试 ingest 的全部持久化和幂等行为。

移动只更新 Source 位置及目录投影，不重新调用 OCR/LLM。用户点击“位置确认”调用 `confirmLocation`，**此方法不执行文件搬移**；将来实际移动文件需另有带步骤恢复的用例。观察事件可能是复制，候选匹配只用于建议，不以 hash 相同自动认定移动。内容变化由观察登记转成新 Source revision；位置变化用独立 locationRevision，避免引用因重命名失效。

### 8.2 入参、出参与失败合同

```typescript
// 与 3.2/3.3 一起静态检查；这里只声明合同，没有生产 Implementation。
type FacetQuery = {
  directory?: { rootId: Id; relativeDir: string; includeDescendants: boolean };
  tagIds?: readonly Id[];
  tagMatch?: 'all' | 'any';
  type?: string;
  date?: { field: 'eventDate' | 'capturedAt' | 'ingestedAt'; from: string; to: string; timeZone: string };
  relatedTo?: Id;
};
type Coverage = {
  status: 'complete' | 'partial';
  indexed: number; pending: number; failed: number; unavailable: number; excluded: number;
  snapshotRevision: string;
};
type SourceLocation = {
  rootId: Id; relativePath: string; locationRevision: Revision;
  availability: 'available' | 'waiting_download' | 'missing' | 'revoked';
};
type CaptureReceipt =
  | { state: 'waiting_download'; observationId: Id }
  | { state: 'accepted' | 'duplicate'; sourceId: Id; revision: Revision; jobId: Id };
interface Capture {
  ingest(input: { observationId: Id }, ctx: Context): Promise<Result<CaptureReceipt>>;
  confirmLocation(input: { sourceId: Id; observationId: Id; expectedLocationRevision: Revision },
    ctx: Context): Promise<Result<{ sourceId: Id; location: SourceLocation }>>;
}
type ClassificationView = {
  sourceId: Id; revision: Revision;
  directoryLabels: readonly { rootId: Id; relativeDir: string }[];
  tags: readonly { tagId: Id; origin: 'model' | 'manual' | 'legacy'; decision: 'suggested' | 'confirmed' | 'rejected' }[];
  type?: string; eventDate?: string;
};
type ClassificationPatch = {
  sourceId: Id; expectedRevision: Revision;
  tagDecisions?: readonly { tagId: Id; decision: 'confirm' | 'reject' | 'remove-manual' }[];
  // null = 明确清空并保留人工决策；undefined = 不修改。候选不得覆盖此决策。
  type?: string | null; eventDate?: string | null;
};
type CatalogItem = {
  sourceId: Id; revision: Revision; title: string;
  locations: readonly SourceLocation[]; classification: ClassificationView;
};
interface Classification {
  patch(input: ClassificationPatch, ctx: Context): Promise<Result<ClassificationView>>;
  query(input: { view: 'directory' | 'tags'; filters?: FacetQuery; limit: number; cursor?: string },
    ctx: Context): Promise<Result<{ items: readonly CatalogItem[]; nextCursor?: string; coverage: Coverage }>>;
}
```

| 方法 | 必须遵守的语义 | 失败／边界 |
|---|---|---|
| `Capture.ingest` | observationId 由文件 Adapter 的可信登记器产生，解析回 root/path/version，不接受模型传入任意绝对路径。相同观察版本的处理配方幂等；受管副本与任务持久确认后才 accepted | 未下载是 waiting_download，损坏/不支持返回 INVALID_INPUT/UNSUPPORTED；授权撤销 PERMISSION_DENIED；中断后重试对账，不丢图不重复条目 |
| `Capture.confirmLocation` | 只确认一个现有来源位置更换；首版每个来源一个活动原始位置。新观察必须验证可读、版本相符且两端授权；来源的正文/人工标签/关系不变 | expectedLocationRevision 过期或新观察已绑定另一来源返回 CONFLICT；无法证明同一内容版本时不自动确认，提示重新导入或人工确认替换内容的独立流程 |
| `Classification.patch` | 来源 revision 与分类 revision 分开，此处 expectedRevision 指分类版本；新增人工标签用 confirm，reject 抑制模型重加，remove-manual 仅移除人工断言，其他来源断言仍可见 | 不允许传 directoryLabels 或伪造 model 来源；重复/相互矛盾决策 INVALID_INPUT；并发纠错 CONFLICT；“从全部标签视图隐藏主题”应 reject 而不是 remove-manual |
| `Classification.query` | directory/tags 只是同一授权目录投影的两种展示模式；稳定分页按 sourceId 排序并绑定过滤/权限/快照，视图分组不复制条目 | limit 限 1—100；cursor 与过滤或权限快照不符返回 CONFLICT；空列表带 coverage，不隐藏待处理情况 |
| `Retrieval.search` | 复用 FacetQuery，搜索正文/OCR＋标题＋摘要＋目录/内容/人工标签；先按授权和现存版本筛候选再返回 | 不支持策略 UNSUPPORTED；filters 只能缩小 Context；空授权绝不等于所有目录；partial 时零命中不能宣称全库无资料 |

FacetQuery 目录范围是根 ID＋规范化相对目录，目录比较按该文件系统真实语义，不强行将路径全转小写；拒绝 `..`、绝对路径和符号链接越界。日期过滤为所选时区下 `[from, to)`，事件日期只记录日历日时按相同日期语义比较，不补造拍摄时间。tagMatch 缺省 all，tagIds 缺省/空数组表示不加标签约束；这与 Context 空授权集合的含义不同。多维过滤取交集，只有 tagMatch=any 的标签内部取并集。

Coverage 各计数在已授权范围、当前 scope/目录过滤内统计；尚未解析无法判断主题命中的 pending 计数不冒充“匹配该主题的数量”。返回 snapshotRevision，complete 仅表示该快照已登记的可处理范围追平，不代表硬盘所有文件或未发现的 iCloud 文件均已搜索。索引落后时身份/权限/当前位置仍实时复核。正式结果可扩展 matchedFields、原文 Anchor 和分组统计；首版不要求为目录树建立第二套查询引擎。

分类候选写入属于受控 Wiki workflow 的知识用例，记录 model/prompt/sourceRevision；公共人工 patch 不能假扮模型。自动合并取当前人工决策优先，Source revision 已改变的旧模型响应拒绝提交。实际内部字段还需保留日期/类型的来源、确认/清空决策及 rejected 标签标记，不能只持久化上面为阅读简化的 View。

### 8.3 文件目录与分批迁移

| 目标路径（尚未创建） | 拟承载内容 | 第一批兼容策略 |
|---|---|---|
| `src/modules/knowledge/capture/public.ts` | ingest / confirmLocation、CaptureReceipt | 包装现有 watcher/队列为一个公共用例，业务幂等不放在 renderer |
| `src/modules/knowledge/capture/ports/` | ObservationReader、ManagedBlobStore、IngestionLedger/任务提交端口 | 先用可恢复本地日志 Adapter；后续 SQLite 替换需同一合同通过 |
| `src/modules/knowledge/classification/public.ts` | patch / query、FacetQuery、分类视图 | Source/标签以稳定 ID 关联，旧 Entry/Collection 保留映射 |
| `src/modules/knowledge/classification/domain/` | 目录键、标签来源、人工决策优先、版本冲突规则 | 纯函数可测试，禁止读取磁盘或调用模型 |
| `src/platform/files/` | macOS 文件可用性和按需下载 Adapter | 测试用内存文件/占位/读失败；真实系统行为在 Mac 单独验证 |
| `src/workflows/ingest-capture.ts` | OCR 原文提交、检索、Wiki/分类候选、各阶段幂等 | Job handler 和直接方法测试共用，禁止维护第二份手动处理逻辑 |
| `tests/modules/capture/`、`tests/modules/classification/` | 无 UI 的独立行为测试 | 不读取用户 iCloud、不访问真实 API |
| `tests/contracts/file-availability/`、`tests/workflows/` | Adapter 可替换性、崩溃恢复、链路验收 | 可控下载状态＋临时文件/库，真实 iCloud 冒烟另记 |

上述 `src/...` 是代码目录；用户数据目录仍保留原结构。受管库、执行数据库和索引存本地私有目录，不放 `iCloud Drive/pith-capture/.local_cache`。目录树、标签树是 Catalog 投影，不是新的磁盘组织策略。

迁移顺序遵循主方案 A→B→C：先新截图的身份与目录投影，再标签/原文检索，最后双视图与旧库回填。迁移前 dry-run，旧 tags 保守映射 legacy 并保留；不得假定原始来源路径等于 Entry 所在路径。未来替换 Wiki/向量策略只改检索/组织 Adapter，不丢 Source/分类来源/拒绝记录，也不要求挪文件。

### 8.4 方法级测试与验收清单

以下是将来同一生产 Interface 的测试要求，本轮未实现测试工厂或运行业务测试：

| 测试入口 | 固定输入与动作 | 必须断言 |
|---|---|---|
| ingest | 占位 observation → 可读 PNG → 同观察再调用 → 模拟重启再调用 | 等待时无模型任务；受理后同 sourceId/jobId；原图校验一致；原件未改动 |
| ingest/workflow | 在副本落盘、登记、入队、Wiki 写入之间分别注入崩溃 | 对账后一个稳定条目，无孤立成功状态；原文已完成而 Wiki 失败时可查询原文 |
| confirmLocation | 同内容已确认观察到新目录；旧 locationRevision 再次提交 | sourceId/内容 revision 不变；只有目录标签改变；旧版本 CONFLICT；旧引用有效 |
| 外部观察匹配 | 两个根下相同字节＋一次不确定跨卷移动 | 独立来源不因 hash 合并；未知移动待确认；不自动扩权到新根 |
| patch＋Wiki workflow | 人工 confirm/reject/清空字段后重放旧和新模型结果 | 人工决策保留；过期 sourceRevision 候选拒绝；移除人工断言不删除文件 |
| query＋search | 三目录同主题、同名不同根、只在 OCR 出现的词 | 跨目录可召回且目录过滤准确；两个视图同 ID；授权外零泄漏；partial 覆盖有提示 |
| 删除/撤权＋补扫 | 删除条目或撤权后重复扫描旧观察 | 不复活条目；不返回撤权派生内容；合法本地独立副本不冒充原来源 |
| 历史回填 | 有路径、inline、缺失源和旧标签混合 fixture，执行两次 | 第二次无重复 ID/标签；未知来源不伪造目录；备份恢复后原文件/标签不丢 |

调用方式保持简单：`await capture.ingest({ observationId }, ctx)`、`await classification.patch(change, ctx)`、`await classification.query({ view: 'tags', filters, limit: 20 }, ctx)`、`await retrieval.search({ query: '洗牙', mode: 'exact', limit: 20, filters }, ctx)`。工厂显式注入内存观察记录、可控时钟、仓储与模型替身；无需启动 Electron、队列轮询、iCloud 或 Phoenix。


## 9. 本轮文档验收与未实施项

本轮验收：目标树可定位功能；DDD 对象所有权与事务边界明确；五类模块有方法级调用与隔离依赖；衔接包含失败/重复/恢复语义；记忆与索引的替换、删除及迁移规则明确；与原任务编号、依赖和安全门禁一致。

待实施验证：所有工厂/端口/目录、合同测试和测试脚本；实际 Wiki/向量双适配；真实数据库故障恢复；模型与第三方协议集成。示例静态检查不验证这些运行行为。此文档不授权安装插件、接入真实数据、支付服务或发布软件。
