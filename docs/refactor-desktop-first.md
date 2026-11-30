# pith 桌面优先重构方案

状态：**历史实施提案，保留 2026-11-08 的设计以供追溯。** 后续确认已排除记忆、资料删除和账号系统本轮实施，优先复用既有服务与文件存储；当前范围、逐项进展和验收以 [执行清单](refactor-execution-todo.md) 与 [实施记录](refactor-progress.md) 为准，本文不能覆盖用户后续决定。

源码基线：`1acdb542142037ecf9daa32198e3ced9899c68ac`；桌面包 `0.6.1`，根包 `0.3.0`。本文描述的是当前工作树上的重构方案，不代表已获取远端最新提交或已验证线上行为。本次修订仅更新方案文档，不修改业务代码、运行数据或既有架构 HTML。

本次补充：[DDD 目录结构、模块接口与独立测试合同](refactor-module-contracts.md)。该文明确功能纵向目录、对象所有权、方法级测试，以及 Wiki/向量/插件替换规则，与本文共同构成正式方案。

## 1. 目标与范围

把 pith 收敛为本地优先的 PC 客户端：API＋pi 执行对话和工具；文档、检索、记忆与持久任务构成核心；Phoenix 负责可观测与评估。先建立可迁移、可恢复的核心，再逐步增加产品功能，不整体重写。

### 1.1 用户目标追踪表

| 编号 | 目标 | 实施落点 | 验收入口 |
|---|---|---|---|
| R01 | 退役自有终端产品 | T04、T28；迁出共享函数，移除 Ink/commander 入口与发行耦合 | G4：桌面打包、启动不依赖自有 CLI |
| R02 | API＋pi 统一对话和工具 | T08—T11、T27；移除委托对话后端和旧循环 | G1、G4：模型/工具/历史合同测试 |
| R03 | 测试优先、Phoenix 可衡量 | T01—T03，贯穿每阶段 | 第 7 节：确定性测试＋固定数据集实验 |
| R04 | 完整异步队列和定时任务 | T05、T12—T15 | G2：恢复、幂等、取消、审批、时区 |
| R05 | 文档解析与检索 | T16—T18 | G2：原文可检索、可溯源、派生物可重建 |
| R06 | 对话与深度记忆 | T10、T21—T23 | G3：恢复、压缩、记忆纠错与遗忘 |
| R07 | 第三方数据和工具 | T24—T26 | G3：MCP/HTTP/业务 CLI 能力边界与同步 |
| R08 | 用户系统 | T31—T32 | G5：登录刷新、退出、注销与本地数据隔离 |
| R09 | 软件更新检测 | T29—T30 | G4：检测、下载、校验、空闲安装与升级迁移 |
| R10 | 富文本回复 | T19 | G2：流式 Markdown、引用、工具状态与安全渲染 |
| R11 | 原文展示 | T17、T19 | G2：引用回到具体版本的原文位置 |
| R12 | 新增、编辑文档 | T20 | G2：版本冲突、原子保存、索引刷新 |
| R13 | 输出文件管理 | T18、T20 | G2：文件来源、版本、预览、导出与删除 |
| R14 | DDD 清晰结构、独立方法测试和可替换适配 | T01、T04、T08—T17、T21—T28 | 配套合同第 6 节：五类模块不依赖 UI 可独测；替换索引不改对话业务；依赖规则无环 |
| R15 | iCloud 截图单向采集、自动 Wiki 化 | 第 11 节 A；关联 T12/T13/T16/T19 的限定子集 | A：PNG/JPEG 完整读取、受管原图、重启补扫、幂等与失败可恢复 |
| R16 | 保留原始目录、自动目录标签、移动身份稳定 | 第 11 节 A 建模、C 历史回填；关联 T06/T16/T20 | 移动仅更新位置标签；不自动搬文件，不凭哈希合并独立来源 |
| R17 | 内容标签与人工纠错、类型日期关联 | 第 11 节 B；关联 T16/T17/T20 | 区分目录/模型/人工来源；重新 Wiki 化不覆盖用户确认或恢复被拒标签 |
| R18 | 跨目录检索、原始目录/标签双视图 | 第 11 节 B 检索、C 双视图；关联 T17/T19/T20 | 授权范围内跨目录召回原文/OCR；同一对象多视图，无文件复制；显示索引覆盖状态 |

### 1.2 已明确的取舍

- 当前以 PC 为产品主入口，保留真实目录、本地知识库和离线查看、编辑、导出能力；未来 iOS 另批迭代，首批仅借助系统 iCloud 同步接收截图。
- 对话统一走 `pi-ai`＋`pi-agent-core`；Codex、Claude Code、pi CLI 不再作为聊天后端。飞书 CLI 等业务工具仍可作为受控工具适配器。
- pi 管模型调用和循环；pith 管会话、权限、任务恢复、数据、记忆及产品交互。不得把 pi 的内存状态直接当成产品数据格式。
- 评估先行；旧实现只在过渡期做受控对照，不对同一写操作双跑新旧 Agent。
- 一期任务只在桌面应用运行时执行；完全退出后暂停，重新启动后按策略恢复。最小化与完全退出在 UI 中区分。操作系统常驻服务、关机后云执行不在本期。
- 账号服务与本地核心分离，第一版不把文档、聊天和模型密钥默认上传。支付、官方模型额度、多人同步不作为本次核心重构的前置条件。

### 1.3 方案采用的默认选择与待验证项

| 决策 | 本方案默认 | 最迟验证点 |
|---|---|---|
| 运行数据存储 | SQLite 保存任务、会话及对象元数据；Markdown/原文/产物继续存文件 | T05 验证 Electron/macOS 双架构/Windows 打包与故障恢复后锁定驱动和版本 |
| 迁移切换 | 按功能域迁移，单域单写；兼容读旧数据，禁止永久双写 | T06 建立迁移框架 |
| 解析范围 | 保住现有 Markdown、TXT、PDF、DOCX、EML、HTML；第 11 节 A 批新增 PNG/JPEG 截图解析适配 | T16 对扫描 PDF 明确提示，不能假装解析成功 |
| 检索 | 先全文/关键词＋链接图；向量与重排作为可替换策略 | T17 基线后，只有评估收益成立才默认启用 |
| 第三方接入 | MCP、HTTP、业务 CLI 三种适配，不强制把 CLI 包装成 MCP | T24 能力合同，T26 实际服务凭据验证 |
| 账号 | 先实现独立账号接口与测试替身；正式登录渠道、云区域由上线方案确定 | T31 前选定，未确定不宣称线上账号系统完成 |
| 更新 | 沿用 GitHub Releases 起步；可替换 HTTPS 分发源 | T30 真安装包升级演练前确定正式源和签名身份 |

选择依据：继续扩展整文件 JSON 会使租约、步骤日志、并发更新和恢复更难保持一致；SQLite 更适合单机持久任务。Redis/云队列会引入桌面用户的服务依赖，本期不采用。暂不拆微服务或强行改 monorepo：先让单 Engine 内的服务边界可测试，再根据实际负载拆进程。全文检索与向量检索也不做二选一重写，保留精确检索基线，用评估决定新增策略。

## 2. 当前基础与保留／删除清单

下表中的路径为当前真实源码；“删除”指完成前置条件后执行，不是本轮动作。现有测试保护行为，迁移时应先迁移断言，再删除仅验证旧界面的测试。

| 当前模块 | 决定 | 具体处理及删除门槛 |
|---|---|---|
| [LibraryService](../src/wiki/library.ts)、[Entry 类型](../src/wiki/types.ts)、[ID 规则](../src/wiki/idDerive.ts) | 保留并演进 | 保留 Markdown、Collection、链接和路径语义；新增对象 ID/版本映射，不直接替换所有 Entry 文件 |
| [converters](../src/wiki/converters/)、[批处理](../src/wiki/batch.ts) | 保留解析能力 | 隔离长解析；转换结果增加结构与来源定位。保留缓存版本策略，旧缓存可失效重建 |
| [assembler](../src/wiki/assembler.ts)、[scoring](../src/wiki/scoring.ts)、[hydration](../src/wiki/hydration.ts) | 保留行为、拆清职责 | 检索与上下文预算分离；水合变成可选派生任务，失败不阻止原文检索；模型调用统一进入新网关 |
| [队列](../src/wiki/queue/)、[schedule](../src/schedule/)、[桌面 scheduler](../desktop/src/engine/scheduler.ts) | 替换运行机制，保留业务能力 | 文件监听和解析 handler 迁移到统一任务服务；定时器只产生 Job；旧队列/调度 JSON 写入器迁移完成后移除，旧格式读取器保留兼容期 |
| [tools](../src/tools/)、[security](../src/security/) | 保留并加强 | 统一取消、能力范围、参数校验、结果类型；保留真实路径校验和出站敏感数据控制；不因迁到 pi 丢失安全过滤 |
| [skills](../src/skills/)、[bundled-skills](../bundled-skills/) | 保留声明式能力 | 保留提示词、命令/HTTP 声明、安装及依赖检查；安装信任、运行权限和凭据分开；不增加进程内任意 JS 插件 |
| [PiCoreAgent](../desktop/src/engine/piCoreAgent.ts)、[piCoreWiring](../desktop/src/engine/piCoreWiring.ts)、[piAiTransport](../src/llm/piAiTransport.ts) | 作为迁移起点 | 提取 UI 无关适配器；取消信号传至 handler；用完整合同验证工具、流式、历史、作用域和预算，不仅改默认开关 |
| 旧 Agent（已退役）、[client](../src/llm/client.ts)、[消息映射](../src/llm/piMessageMap.ts) | 过渡后收敛 | 先保留对照，再去除旧循环与并行生产传输；旧 OpenAI 消息格式的导入器保留。OpenAI SDK 只有在水合、安全、类型引用全部迁出后才移除直接依赖 |
| `Codex 核心适配`（已退役）、`桌面 Codex`（已退役）、`Claude Code`（已退役）、`pi CLI`（已退役）、`piBridgeSource`（已退役） | 删除聊天委托实现 | T27 后移除相关探测、桥接、参数、错误展示和设置项；旧会话仍可查看，旧 provider 保留迁移记录，不自动转换登录令牌为 API Key |
| `CLI 目录`（已退役）、`终端入口`（已退役） | 迁出共享部分后删除终端产品 | `dashboardData.ts`、`queueOps.ts` 先迁为核心查询/任务服务；逐项检查 history、transcript、mentions、skill 安装逻辑的桌面或核心调用，迁出所需能力后删 UI、交互 init、slash 命令入口 |
| [MCP server 入口](../bin/pith-mcp.ts) | 非主线，条件删除 | 当前是向外提供 pith 能力的服务端，不是接入第三方的客户端。先移除聊天委托依赖，再检查独立使用需求；默认不扩展，新 MCP client 不依赖它；若无保留需求在 T28 删除，否则隔离成可选入口 |
| [commandEnvironment](../src/runtime/commandEnvironment.ts)、[cliEnvironment](../desktop/src/engine/cliEnvironment.ts) | 按业务工具需求保留 | 仍需定位飞书等受控二进制；不能因文件名含 CLI 一并删除 |
| [bootstrap](../desktop/src/engine/bootstrap.ts)、[Engine 入口](../desktop/src/engine/index.ts) | 保留宿主、拆装配 | bootstrap 只组装服务和路由；保留 polyfill 先于动态 import 的顺序；业务服务不导入 Electron/renderer |
| [SessionManager](../desktop/src/engine/sessionManager.ts)、[SessionStore](../desktop/src/engine/sessionStore.ts)、[protocol](../desktop/src/shared/protocol.ts) | 重构生命周期与协议 | 新建规范会话消息格式；运行状态、请求状态、事件序号分离；保留 JSONL 导入，不继续让 SDK 消息类型定义产品持久化结构 |
| [renderer](../desktop/src/renderer/src/) | 演进现有 UI | 已有 ReactMarkdown/GFM，不重做基础 Markdown；增加引用、产物卡、原文视图、真实文档编辑和可靠异步状态 |
| [根 package](../package.json)、[desktop package](../desktop/package.json)、[CI](../.github/workflows/ci.yml) | 收敛依赖与工程入口 | 后期删除 Ink、ink-spinner、ink-text-input、commander、terminal-link 等零引用直接依赖；保留 React、解析器等仍有用途的包；替换 CLI smoke，添加 Windows 核心兼容与桌面启动检查 |
| [发布流程](../.github/workflows/release.yml)、[macOS 签名配置](../desktop/electron-builder.mac-release.cjs) | 保留并补齐升级验收 | 保留签名、公证、产物检查和草稿发布顺序；接入 updater，正式发布仍需单独授权 |
| [CONTEXT](../CONTEXT.md)、[贡献指南](../CONTRIBUTING.md)、旧 CLI／pi／Codex 文档 | 实施时同步修订 | 本方案术语是目标模型；相关阶段合入时更新领域文档，旧 PRD 标明历史状态，删除失效上手说明。保留历史版本说明与迁移材料 |

不因退役 CLI 删除核心测试、用户终端历史文件、已有 npm 发布物或用户机器上的 Codex/飞书工具。不做 npm unpublish；是否发布 CLI 弃用声明另行决定。

## 3. 目标模块与接口合同

### 3.1 进程和依赖方向

```mermaid
flowchart TD
  UI[Renderer：聊天、文档、任务、设置] --> IPC[Preload：受限类型化 IPC]
  IPC --> Main[Electron Main：窗口、安全存储、更新]
  Main --> Engine[Engine：路由与服务装配]
  Engine --> Session[SessionService / AgentRuntime]
  Session --> Model[ModelGateway：pi-ai + pi-agent-core 适配]
  Session --> Tools[ToolGateway：权限、审批、取消]
  Engine --> Jobs[JobService / Scheduler]
  Jobs --> Workers[解析与同步执行器]
  Tools --> Domain[文档、检索、记忆、产物服务]
  Workers --> Domain
  Tools --> Connectors[MCP / HTTP / 业务 CLI]
  Domain --> Storage[SQLite 元数据 + 本地文件]
  Jobs --> Storage
  Session --> Storage
  Engine -.可选脱敏追踪.-> Phoenix[Phoenix]
  Main -.账号与权益.-> Account[独立账号后端]
```

目标采用 DDD 模块化单体：Knowledge、Conversations、Memory、Automation、Integrations、Artifacts、Identity 按业务上下文组织；Parsing/Retrieval 是 Knowledge 内可独立调用的支持模块。技术设施放 platform，跨域编排放 workflows，适配器装配放 composition。具体目录和依赖规则见[配套合同第 2 节](refactor-module-contracts.md#2-目标目录结构)。这些是目标目录，不是已实现模块；先按纵向用例迁移，稳定后再决定是否物理拆 `@pith/core`。

### 3.2 跨模块公共合同

| 合同 | 字段／规则 |
|---|---|
| `RunContext` | `runId, sessionId?, jobId?, traceId, signal, deadlineAt, scope, capabilities, configRevision`；主机生成，不接受模型自行扩大 scope/权限；密钥不放事件和任务 payload |
| `ModelSelection` | `providerId, modelId, purpose(chat/hydration/review/embedding), reasoning?, generationOptions`；持久化选择与实际执行快照，禁用静默回退到另一计费模型 |
| `OperationError` | 稳定 `code`＋可读 `message`＋`retryable`＋`details` 白名单；至少覆盖 `CANCELLED/TIMEOUT/INVALID_INPUT/PERMISSION_DENIED/APPROVAL_REQUIRED/NOT_FOUND/CONFLICT/UNAVAILABLE/UNSUPPORTED/RECOVERY_REQUIRED` |
| `OperationReceipt` | 长任务立即返回 `runId/jobId`；“请求已接收”不等于执行成功；客户端依靠事件或状态查询确认终态 |
| `DomainEvent` | `eventId, eventType, schemaVersion, aggregateId, aggregateRevision, occurredAt, causationId`；表达已提交业务事实，按 eventId 去重，跨域异步衔接使用 outbox/inbox |
| `IpcEvent` | `protocolVersion, engineGeneration, entityId, runId?, seq, kind, payload`；宿主传输封装，同运行单调序号，重连取快照补状态；过滤旧 generation 和重复事件，不作为领域事件存储格式 |
| 数据版本 | 对象 `schemaVersion` 与内容 `revision` 分离；持久对象 ID 不绑定标题或路径；更新支持 `expectedRevision`，冲突返回 CONFLICT |

所有异步 I/O 传递 signal/deadline。取消意味着停止后续派发并收尾，不能撤回已经完成的远端写入。允许模型纠正参数错误，但取消、权限拒绝不能被适配器吞成普通文本后继续执行。

### 3.3 模块 API 与可观察行为

以下为需要实现和测试的接口合同，不是可直接编译的 SDK 定义。

| 模块／所有者 | 操作：输入 → 输出 | 边界、错误与生命周期 |
|---|---|---|
| ConfigService／Engine | `resolve(fileSnapshot, envSnapshot) → ConfigSnapshot`；`save(patch, expectedRevision)` | 解析不写全局 process.env；密钥通过 SecretStore 引用；配置变更串行化；新配置验证失败保留旧快照 |
| SecretStore／Main | `set/get/delete(secretRef)`；Engine 获取必要秘密的受限通道 | renderer 只读是否已设置；不回显值；系统安全存储不可用时提示不可持久化，不静默退回明文 |
| ModelGateway／核心 | `listModels(provider)`、`capabilities(selection)`、`generate(input, ctx) → 流/结构化结果` | 支持手填模型 ID 及能力验证；工具、结构化输出、思考配置能力不支持时明确报错；schema 校验和有限修复不能无限重试 |
| AgentRuntime／核心 | `runTurn(history, selection, toolCatalog, ctx) → 事件流＋TurnResult` | pi 负责循环；宿主限制步数/token/时间/费用预算；首期工具串行；到上限生成可解释终态；不直接操作 UI 或任意文件 |
| SessionService／Engine | `create/list/load`、`startTurn(sessionId,input,selection?,scope) → receipt`、`cancel(runId)`、`setModel(sessionId,selection)` | 同会话最多一个写入中的 turn；忙时切模型返回 CONFLICT；空闲切换下一轮生效，不重建整个 Engine；旧轮模型信息不被覆盖 |
| ToolGateway／核心 | `list(capabilities)`、`execute(toolId,args,ctx) → ToolResult` | 调用前校验 schema、scope、权限；结果含文本/结构化数据/引用/产物；审批记录绑定动作摘要，参数变化要重新授权；审稿 Agent 强制只读工具集 |
| ApprovalService／Engine | `request(actionDigest,ctx) → decision`、`answer(id,decision)`、`cancel(runId)` | 拒绝、超时、取消、Engine 停止均能结束等待；不串会话；后台缺授权进入等待状态，不默认提升权限 |
| JobService／Engine | `enqueue(spec,idempotencyKey) → jobId`、`get/list`、`cancel`、`retry`、`pause/resume` | 持久化后才确认受理；retry 只接受明确失败/取消的可重试任务，不能重置 running/completed；同幂等键不同 payload 返回冲突 |
| JobExecutor／执行器 | `claim(resourceClass) → Lease`、`heartbeat`、`checkpoint`、`complete/fail` | 租约带 fencing token；过期执行器不能提交结果；有副作用操作必须有 operationId 和对账策略；禁止宣称跨外部服务 exactly-once |
| ScheduleService／核心 | `save(schedule,policy)`、`computeDue(now) → occurrences` | 调度器只按 scheduleId＋计划触发时刻入队；独立定义时区、漏跑、重叠及失败策略；时间计算可注入测试时钟 |
| DocumentService／核心 | `import(sourceSpec) → sourceId + jobId`、`createDraft`、`save(documentId,content,expectedRevision)`、`openSource(anchor)` | 文件内容与派生摘要分离；新增/保存不强制调用模型；路径通过沙箱；外部源只读，编辑产生自己的文档版本 |
| RetrievalService／核心 | `search(query,scope,budget) → hits + citations`、`reindex(objectId,revision)` | 返回 sourceId/revision/anchor/score；范围在查询执行层约束；不得只在 prompt 中写 already scoped；精确查找与语义查找分别可测 |
| MemoryService／核心 | `buildContext(session,query,budget)`、`propose/approve/update/forget(memoryId)` | 返回出处、有效期和版本；自动抽取是候选，不擅自覆盖用户确认内容；遗忘使活跃索引、缓存和派生摘要失效 |
| ConnectorService／核心 | `connect/discover/invoke`、`sync(cursor) → batch + nextCursor`、`disconnect` | MCP、HTTP、CLI 共用能力与结果合同，但保留协议差异；资源分页、限流、认证失效、撤权、重连可见；工具发现不等于自动授权 |
| ArtifactService／核心 | `register(stagedFile,origin,hash)`、`list/preview/export/delete` | 产物关联 run/job/source；校验实际路径与哈希后登记；预览不执行任意 HTML/脚本；删除不误删外部原文 |
| TelemetryPort／核心 | `span(name,links)`、`record(metrics)`、`flush(deadline)` | no-op 实现始终可用；业务无须等待 Phoenix；队列重试用同 jobId 新 attempt span；有限缓冲，导出前脱敏 |
| UpdateService／Main | `check → info`、`download → progress`、`installWhenIdle → result` | 渲染进程不能指定任意更新源；校验成功＋任务安全收尾＋数据备份就绪才能退出安装 |
| AccountService／Main＋云 | `login/refresh/logout/deleteAccount`、`getEntitlements` | 登录会话不等于聊天 Session；退出清凭据，不删本地知识库；注销与数据导出有明确流程；权益失败不能阻断本地读/导出 |

### 3.4 生命周期和 IPC

Engine 状态为 `starting → ready → draining → stopped`，初始化失败进入 `failed`。切换配置时先验证可构建性；需要重建时停止受理、停止调度、等待/取消活动运行、落盘、释放资源，再启用新实例。失败可以重建旧配置，但不得让两个实例同时写库；恢复失败则进入明确的只读故障页。

IPC 查询设置有限超时；长任务只传 receipt 和事件，不挂一条长达几小时的 request。断线立即拒绝未完成请求；重连查询 run/job 状态，禁止自动重放写请求。每个 mutation 带 requestId，用于去重与不确定结果查询。UI 的 optimistic busy 在请求失败时恢复；切会话后的迟到响应不得覆盖当前页。

### 3.5 直接方法测试与替换点

核心用例提供 `parse`、`enqueue/executeNext`、`sendTurn`、`index/search`、`propose/confirm/recall/forget` 公共方法；通过显式工厂注入存储、时钟、模型、权限与遥测。生产宿主和测试调用相同用例，不要求先启动 Electron 或真实 API。IPC `startTurn` 是等待终态的 `sendTurn` 用例的异步受理包装，不另外实现对话循环。

MemoryRepository 管权威记录与遗忘规则，MemoryRecallIndex 管可重建召回；Wiki、向量与混合策略作为适配器，不能把向量候选直接当已确认记忆。跨模块依赖只走公共 Interface，具体目录、TypeScript 调用草案及替换合同见[配套文档](refactor-module-contracts.md)。

## 4. 任务系统、文档与记忆的具体语义

### 4.1 持久队列

目标状态：`queued → running → succeeded`；还包括 `waiting_retry`、`waiting_approval`、`paused`、`cancel_requested`、`cancelled`、`failed`、`needs_attention`。后者用于外部副作用结果不明，不能自动重试。

- 调度、抓取、解析、水合、索引、记忆提取、产物生成都是类型化 Job。依赖用 parentJobId/dependencyIds 表示，只支持无环依赖，不先做通用低代码编排平台。
- 同一次文档导入以 sourceId＋contentHash＋pipelineVersion 为幂等依据；定时任务用 scheduleId＋计划触发 UTC 时刻；用户明确重跑使用新 operationId。
- SQLite 事务负责任务状态与登记元数据；文件写入先暂存、校验，再登记发布。文件系统和数据库没有共同事务，必须有提交日志和启动对账，清理孤儿暂存而非假设原子跨资源提交。
- 解析在独立 worker/子进程执行；Engine 保持响应。交互模型调用、后台水合、CPU 解析分别限流，后台任务不能占满交互配额；共享库写入串行或版本检查。
- 网络临时失败有上限的指数退避与抖动；参数/权限失败不自动重试。达到次数进入 failed；外部写入超时进入 needs_attention，依据远端 operationId/结果查询后才恢复。
- 审批等待释放执行槽位；保存的是可恢复任务步骤而不是内存 Promise。恢复后重新校验权限和动作摘要，不重放此前已完成工具调用。
- 定时任务存 IANA 时区和 UTC 触发记录；明确 DST 重复/缺失时刻策略。旧 tz 只是元数据，迁移不能默默改变过去行为：见第 6 节。
- 暂停表示不再领取新步骤；运行中的不可中断操作显示实际状态。取消应可收尾，但不宣称已经撤销外部副作用。

### 4.2 数据对象和权威来源

| 对象 | 权威内容／持久化位置（拟议） | 派生内容与关系 |
|---|---|---|
| Source | 原始文件快照或外部来源定位，文件＋元数据 | 外部 ID、contentHash、版本、权限、解析文本、页码/段落锚点；缺失来源明确 unavailable |
| Document | 用户可编辑的 Markdown 文件＋版本元数据 | 可从 Source 创建草稿；不冒充外部原文，不和水合 Entry 混用 |
| Entry | 保留现有 Collection 下 Markdown＋frontmatter | Source/Document 的水合产物；旧 slug 和链接继续解析，新增内部 objectId 做稳定关联 |
| Session / Turn / Message | 新版规范消息存储，SQLite；旧 JSONL 兼容导入 | 每轮模型快照、工具调用 ID、结果、引用；导出可生成 JSONL/Markdown |
| Memory | 独立事实/偏好记录，SQLite | provenance、scope、confidence、有效期、用户确认、删除标记；不是所有聊天记录的别名 |
| Job / Attempt / Schedule | SQLite | 独立任务、执行尝试、租约、步骤记录、触发记录；终态和审批可追踪 |
| Artifact | 本地输出文件＋元数据登记 | run/job/session 来源、哈希、MIME、版本、预览状态；复用现有 output 文件 |
| SearchIndex / Summary / Embedding | 可丢弃重建的派生存储 | 必须带源 revision、算法版本和模型版本；删除源或权限变化后失效 |

已有 Entry 文件保持用户可读；数据库不存第二份可独立编辑的 Markdown 正文。受管新文件采用稳定 ID 对应版本；旧外部编辑通过 watcher＋内容哈希识别，不能仅靠目录 mtime。路径移动更新映射而不是新建一个无关对象。

### 4.3 三条产品核心链路

1. **导入与检索：**导入 Source → 持久 Job → 解析并保存锚点 → 建原文索引 → 可选水合 Entry → 可选向量/重排索引 → 引用点击原文。水合失败仍能阅读和搜索原文；扫描 PDF 无可提取文字时提示需要 OCR。
2. **对话与产出：**选择当前 Session 模型 → 按 scope 装配上下文/记忆 → pi 运行 → ToolGateway 校验和审批 → 返回引用或 Artifact → 保存规范消息与实际模型快照 → UI 显示结构化结果。原始模型 HTML 不能直接作为可执行页面渲染。
3. **定时同步：**到期计算 occurrence → 幂等入队 → Connector 增量读取 → 写 Source 版本 → 提交游标 → 解析/索引任务 → 完成通知。游标与批次落库一致；失败不能先推进游标丢数据；远端删除产生 tombstone 并让检索失效。

### 4.4 记忆分层

- 当前轮工作上下文：受 token 预算约束，不持久化私有推理过程；工具结果按类型截断。
- 会话历史：事实记录，恢复时保留合法工具调用/结果配对；中断调用标记未完成，不能伪造成功结果。
- 会话压缩：摘要指向被覆盖消息范围、模型和版本；原始消息可查看，摘要可重建；跨模型继续会话时不依赖旧供应商私有推理字段。
- 长期记忆：默认会话范围；跨会话写入作为候选，允许用户查看、纠错、确认、停用、删除及设置有效期。事实冲突保留来源，不按“最新一句”覆盖一切。
- 遗忘：先撤销可检索性，再清理活跃索引/缓存/摘要；备份与已经导出的追踪遵循单独保留期，界面明确范围。用户选择彻底清理时包含相关备份处理流程，不能承诺撤回既有外部传输。

## 5. 质量先行与 Phoenix 接入

Phoenix 提供追踪、数据集和实验评估能力；这里用它比较模型、检索、提示词和记忆策略，不把它当单元测试框架，也不假定 pi 已有自动埋点。[Phoenix 官方项目](https://github.com/Arize-ai/phoenix)

### 5.1 测量设计

先提供 TelemetryPort 与 no-op，再通过 OpenTelemetry/OpenInference 适配 Phoenix。开发/CI 使用独立实验端点；正式客户端默认不外传内容，用户启用诊断后也先脱敏。评估数据只用合成或获授权脱敏材料，不能直接上传用户真实知识库。

追踪链：`session.turn → context.build → retrieval / memory → model → tool`；异步任务通过 trace link 连接原始请求，记录 `jobId/attempt/stage`，而不是让一个 span 无限跨重启。记录模型、prompt、parser、dataset、代码版本、耗时、token、结果码；价格未知时费用标 unknown，不能记成零成本。

### 5.2 第一版评估集和门禁

T03 建立至少 80 个带预期结果的场景：检索/引用 25、工具与范围 20、记忆/冲突/遗忘 15、文档解析 10、取消/失败/恢复 10。每类包含中文；文档含表格、长文、空文本 PDF、损坏输入。对工具外部写入用替身，禁止为比较新旧 Agent 重复真实动作。

| 层 | 指标 | 发布判定 |
|---|---|---|
| 确定性行为 | 权限越界、任务终态、数据迁移、引用 ID、工具参数、删除后检索 | 必须全部通过；零未经授权动作、零静默丢数据；不能用平均分抵消失败 |
| 检索 | Recall@5、引用定位正确率、无答案样本表现 | 与固定基线配对比较；方案初始门槛为 Recall@5 不下降超过 2 个百分点，引用定位测试必须通过 |
| AI 任务质量 | 完成率、事实依据、记忆冲突处理；固定 rubric/judge | 同配置至少 3 轮，报告方差/失败样本；完成率下降超过 2 个百分点阻止默认切换，边界不确定增加样本并人工复核 |
| 性能与成本 | 首字/总时延 P50/P95、工具耗时、token/成功任务、积压恢复速度 | 同机器/模型/样本下 P95 与 token/成功任务恶化超过 20% 需复核，不自动放行；绝对预算由 T03 实测后冻结 |
| 可观测性 | span 关联、缺失率、脱敏、出口不可用 | 标记 trace/job/session 可关联；秘密哨兵不得出现在导出内容；Phoenix 不可达不影响任务成功 |

以上数值是提议的初始质量门槛，不是现有测试结果。80 例和 3 轮用于起步，不能据此证明统计上充分或覆盖所有模型。数据集、模型参数、judge 版本、样本去重和预算必须随结果记录；模型供应商返回非确定性需在报告中说明。

每个行为变更先增加能复现问题的测试，确认失败原因后实现，再验证通过；不提交长期失败的主分支。只迁文件/样式等低影响改动用现有检查即可，不写绑定内部实现的冗余测试。

## 6. 数据迁移与恢复设计

### 6.1 迁移操作协议

为每个数据域提供 `inspect → plan → backup → stage → validate → activate → verify`；记录 migrationId、from/to schema、输入哈希、计数、异常、备份位置和阶段。支持 dry-run，重复运行幂等。迁移在隔离工作目录先执行，绝不拿真实用户目录做首次测试。

1. 解析实际配置的 home、wikiRoot、sessions、queue、schedule、output 路径，不假设全部在默认目录；先检查空间、权限、文件占用。备份配置与凭据材料按敏感数据管理，不上传日志。
2. 停止受理并 drain；取得单写锁，阻止旧版与新版同时运行写数据。无法安全停止时不激活迁移。
3. 在同卷 staging 中构建目标存储；保留原文件与哈希清单；异常记录进入报告，不静默跳过。关键配置/schema 损坏阻止激活；非关键坏记录进入隔离区并提示可见的不完整数据。
4. 校验计数、正文哈希、对象映射、消息次序、引用、任务状态，再事务切换目标域版本/指针。未迁移域继续旧实现单写，不能同时跑两套队列。
5. 激活后跑只读自检，再允许新写入。中断重启依据迁移日志继续或回到未激活版本，不能猜测成功。
6. 迁移前回滚可还原备份；**新版产生新写入后，禁止直接覆盖恢复旧备份**。先冻结并导出新记录，使用兼容导出/补丁修复；不支持无损降级时明确阻止降级，提供恢复说明。

备份默认保留最近两次迁移及至少 30 天，空间不足先提示，不擅自删除唯一可恢复副本。备份不是无限保留秘密的例外，用户删除/注销流程需提示与处理对应备份范围。

### 6.2 分数据域映射

| 数据域 | 当前来源 | 目标映射与异常处理 | 验收 |
|---|---|---|---|
| 配置/模型 | `config.json`、环境变量、旧 provider/delegate 参数 | 增 schemaVersion；保留 API endpoint、模型用途与用户选择；旧 CLI provider 标 `needs_configuration`，保留名称和历史标签；不读/转换 CLI 私有登录凭据；聊天与水合分别配置，不暗换付费模型 | 无 API Key 仍能启动、读历史/文档；发起模型请求前显示配置动作；重复导入不重置用户新配置 |
| 密钥 | provider 字面 key、secrets 映射 | 迁入系统安全存储、配置存 secretRef；先确认写入成功再移除活跃明文值；失败保留旧备份但不声称迁移完成；不污染 process.env | 新配置/日志/renderer DTO 无明文密钥；删除后当前会话解析也不复用旧缓存 |
| Entry/Collection | wiki Markdown、frontmatter、链接、子目录 | 文件原位保留；生成对象映射，保留 slug、集合、相对路径；重名按集合＋子路径定位，不强行全库改 ID；无效文件隔离报告 | 原文件正文哈希与链接可解析性保持；旧 entryId 的模糊引用不自动指向错误文件 |
| Source/缓存 | `source.value`、`cachePath`、转换 sidecar/cache | 旧路径默认引用，不擅自搬原文；有授权且可读的新导入可创建受管快照；缺失源标 unavailable；旧 Entry 仍可读；缓存带 parser 版本，按需重建 | 不因文件缺失删 Entry；原文点击给出明确原因；重新定位后可重建索引 |
| 会话 | sessions 下 v1 JSONL：meta＋msg | 保留 ID、标题、时序、工具调用 ID、原始文件；转换为规范消息；模型原标签作为 legacy 元信息；未知块保留为不透明附件/只读记录，不直接喂给新模型 | 查看消息不丢；工具配对错误明确标记；用选定 API 模型继续时显式记录新 turn 模型 |
| 队列 | queue/state.json v1 | pending→queued；completed→succeeded；dead→failed；running→needs_attention，经输出/步骤核对后决定恢复；保留 attempts/error/finalEntryId，建立 legacy jobId 映射 | 成功任务不重跑；迁移本身不触发模型费用或外部写入；重复导入 job 数不增长 |
| 定时任务 | schedule/state.json v1 | 保留 ID/input/输出子路径/历史；新增时区执行语义。原 tz 未实际生效，先按迁移机器当前时区提供旧行为兼容预览；更改到声明时区须展示未来触发差异；无人值守写操作缺显式授权则暂停待确认 | 同 occurrence 不重复；历史/输出路径不变；重启漏跑策略可测，不把历史状态改成新成功 |
| 输出文件 | output 与 scheduled 输出、transcripts | 扫描登记 Artifact，保留文件位置和哈希；能可靠识别才关联会话，否则标 legacy；transcripts 保持排除普通检索默认规则 | 不复制重复输出；打开/导出不移动原文件；新记录与遗留文件均可管理 |
| skills/连接器 | SKILL.md、http_allow、commands、requires、secrets | 保留声明；拆分 MCP/HTTP/CLI 类型；旧审批不自动升为永久授权；工具 schema 不经不完整的旧 zod 转换器损失字段 | 安装列表不丢；读/写能力与信任状态可见；凭据缺失停在配置状态 |
| 记忆/派生索引 | 旧 Session、Entry、SOUL、检索缓存 | 不把 SOUL 系统指令或所有历史聊天批量升级成已确认长期记忆；先作为原始记录；候选提取另建可取消任务 | 迁移不开隐式全量模型任务；派生索引可全部删除后重建；用户删除条目不会被旧摘要重新引入 |

## 7. 阶段依赖、提交单元与验收

任务编号 T01—T32 是交付单元，不要求把一项塞进一个大提交。每项采用“测试/合同 → 兼容实现 → 接入 → 清理”的小提交顺序；业务变更提交应保持现有检查通过。未通过前置门禁不删除旧实现。

每项同时执行[模块化增补门禁](refactor-module-contracts.md#7-对原阶段计划的增补)：公共入口可直接调用、适配器共跑合同、依赖方向受检查；不新增第二套排期。G1 增加 Conversations 方法级验证，G2 增加 Parsing/Jobs/Retrieval 方法级验证，G3 增加 Memory 遗忘及替换合同，G4 要求迁移路径与导入豁免清理完毕。

### 7.1 阶段依赖图

```mermaid
flowchart LR
  S0[S0 基线与评估 G0] --> S1[S1 运行时与迁移骨架 G1]
  S1 --> S2[S2 任务与文档闭环 G2]
  S2 --> S3[S3 记忆与连接器 G3]
  S3 --> S4[S4 退役与更新 G4]
  S3 --> Final[完整核心验收]
  S4 --> Final
  Final --> S5[S5 用户系统 G5]
```

图中表示整阶段放行顺序；表中的任务级依赖决定哪些准备工作能提前进行。例如更新检测 T29 只依赖 T11，可以先交付；安装不能绕过 T30 的安全退出与迁移验收。账号接口可提前设计，正式接入不阻塞本地核心。先交付 G2 可用的内部版本，再完成 G3/G4，避免一次等待所有功能。

### 7.2 S0：锁定行为、合同与可测量基线

| ID | 涉及模块／交付单元 | 前置 | 可验证验收 |
|---|---|---|---|
| T01 | 工程基线；记录依赖、检查结果、隔离数据 fixtures、关键用户流程 | 无 | 干净环境可重复执行根/桌面 typecheck、test、build；旧失败单列原因，核心回归不得以旧失败为由忽略；不会写真实 home |
| T02 | TelemetryPort、脱敏规则、Phoenix 导出适配 | T01 | 无端点/超时/导出失败不改变业务结果；run/job/attempt 可关联；密钥和敏感哨兵不出站 |
| T03 | 固定数据集、实验执行器、回归报告与资源预算 | T01、T02 | 第 5 节 80 例可重放；固定版本与实际基线结果入库；区分模型费用和本地测试；未配置模型的环境明确 skip，不能显示评估通过 |

**G0 出口：**有实际执行的基线和可复现命令、可追踪实验、失败清单；业务实施不得把本文的目标阈值当成现有结果。

### 7.3 S1：运行时、协议与迁移骨架

| ID | 涉及模块／交付单元 | 前置 | 可验证验收 |
|---|---|---|---|
| T04 | dashboardData/queueOps 等共享能力迁出 CLI；建立导入边界 | T01 | 桌面不导入 Ink/commander；旧桌面和临时 CLI 行为测试仍通过；无业务重写混入搬迁 |
| T05 | 存储/任务原型：SQLite 驱动、单写锁、事务、打包试验 | T01 | macOS arm64/x64、Windows 安装包可打开测试库；崩溃后事务一致；驱动选择形成决策记录；未通过不切生产存储 |
| T06 | MigrationService、版本账本、dry-run/备份/恢复框架 | T05 | 在每一步注入中断可恢复；重复运行幂等；输入损坏有报告；新版写入后禁止破坏性降级 |
| T07 | ConfigService/SecretStore、用途配置、解析与持久化分离 | T04、T06 | 删除 key 后不残留旧 env；保存失败保持旧配置；缺失模型只阻断请求，允许读本地数据 |
| T08 | RunContext、ToolGateway、审批与取消；范围和只读合同 | T02、T04 | 等待审批时取消能结束；取消后无新工具派发；子进程/HTTP 收尾；跨会话权限隔离；审稿工具不能写 |
| T09 | pi 模型/Agent 适配与结构化水合 | T03、T07、T08 | 流式、工具参数、超时、预算、敏感数据过滤、非法 JSON 均有测试；pi 路径通过既有行为合同和评估门槛；生产只执行一套 |
| T10 | SessionService 和规范消息；会话导入、模型选择、恢复 | T06、T09 | 旧 JSONL 可查看/迁移；工具消息合法；当前会话切模型不改其他会话、不重建 Engine；实际模型与显示一致 |
| T11 | IPC 超时/断线/generation；Engine drain 和 UI 错误恢复 | T08、T10 | Engine 崩溃后 pending 请求结束；不自动重放写请求；旧响应不覆盖新会话；stop 后无活动 handler 写入 |

**G1 出口：**API＋pi 聊天和工具可用、历史可恢复、取消有效；旧后端尚可作为受限回退，但不再新增功能。此时不强制删除旧循环或委托代码。

### 7.4 S2：持久任务与文档闭环

| ID | 涉及模块／交付单元 | 前置 | 可验证验收 |
|---|---|---|---|
| T12 | JobService 存储、状态机、领取/租约、幂等和重试 | T05、T06、T08 | 重复 enqueue 返回同任务；过期 worker 提交被拒；running/completed 不能被 retry 重置；所有非终态有恢复规则 |
| T13 | 统一 worker、资源池、审批挂起、恢复与旧队列导入 | T11、T12 | 杀进程后可恢复；未知副作用进入 needs_attention；审批不占工作槽；解析积压时聊天仍可执行；队列单写切换 |
| T14 | ScheduleService 只入队，时区、漏跑和去重 | T12、T13 | once/cron、DST、关机漏跑、同任务重叠各有测试；同 occurrence 最多一条有效 Job；UI 显示完全退出不执行 |
| T15 | 任务中心 UI：进度、步骤、失败原因、重试/暂停/取消 | T13、T14 | 重启状态一致；取消不虚报成功；failed 与待审批、结果不明有不同动作；Inbox 保留兼容入口 |
| T16 | Source/Document、解析 worker、内容版本、原文持久化 | T06、T13 | 六种既有格式 fixtures 通过；损坏/加密/扫描 PDF 有明确状态；解析取消可收尾；原始字节/来源可追溯 |
| T17 | 原文检索、引用锚点、范围过滤；Entry 派生与重建 | T03、T16 | 水合失败仍能检索原文；引用对应源版本；改文件触发新索引；评估满足第 5 节；先保留关键词基线再实验向量 |
| T18 | ArtifactService、分步文件提交与目录恢复 | T06、T13、T16 | 写盘/登记任一点中断可对账；重复重试无重复产物；目录越界失败；遗留 output 文件可登记且哈希不变 |
| T19 | 聊天富文本、引用/产物卡、原文 Reader | T10、T17、T18 | Markdown/GFM 流式无错乱；引用打开源版本的页/段落，旧源无锚点时显式降级；恶意 HTML/链接不执行；缺失文件可解释 |
| T20 | 文档创建/编辑、版本冲突、预览/导出、产物管理 | T16、T17、T18、T19 | 无模型也能新建/保存；外部修改冲突不覆盖；保存后检索更新；误删可恢复或明确确认；产物删除不影响原文 |

**G2 出口：**用户能导入、观察任务、阅读原文、检索提问、编辑并管理输出；能在中断后继续。此阶段是第一个完整内部可用版本。

### 7.5 S3：记忆与第三方接入

| ID | 涉及模块／交付单元 | 前置 | 可验证验收 |
|---|---|---|---|
| T21 | 上下文预算与会话压缩 | T03、T10、T17 | 长会话不超设定预算；原消息可查；压缩后工具记录合法；压缩失败不毁历史；质量对照通过 |
| T22 | 记忆候选提取、作用域、版本与冲突 | T12、T21 | 提取是可取消 Job；带来源和有效期；不能跨 scope 召回；重复提取不生成重复事实 |
| T23 | 记忆管理 UI、确认/纠错/遗忘与派生清理 | T17、T22 | 删除后活跃检索/摘要不再返回该记忆；更正有审计；备份/外部追踪限制可见；记忆评估通过 |
| T24 | ConnectorService、MCP client 与 schema/权限桥接 | T08、T11 | 发现/分页/断线/超时、同名工具命名空间、复杂 schema 有合同测试；服务宣称能力不自动获授权；恶意工具说明不能扩大权限 |
| T25 | HTTP/业务 CLI 复用、连接器凭据与进程管理 | T07、T24 | 保留 host/路径/二进制约束；认证不送模型；授权过期可修复；退出回收进程；不启动 Codex 等聊天委托 |
| T26 | 飞书/微信读书数据增量同步、删除与撤权 | T13、T16、T17、T25 | 替身验证分页/游标/重复/限流/删除；有授权账号时完成真实只读冒烟；撤权后派生内容按保留策略不可继续越权召回；缺凭据明确未验证 |

**G3 出口：**记忆可控、可忘，第三方内容有来源、版本和权限；不以“装了 MCP SDK”作为接入完成。

### 7.6 S4：移除旧路线与更新交付

| ID | 涉及模块／交付单元 | 前置 | 可验证验收 |
|---|---|---|---|
| T27 | 删除委托聊天及旧循环/直接模型路径，迁移设置 | T09、T10、T11、T13、T17、T21 | 聊天、水合、审稿、计划任务均走统一 API 路径；旧 provider 提示可见；依赖扫描无残留生产入口；合同和评估通过 |
| T28 | 删除终端 UI/入口/闲置依赖，文档与 CI 收敛 | T04、T20、T27 | 第 2 节逐项复核；仍需的业务 CLI 能工作；桌面可独立安装构建；CLI smoke 替换为桌面/核心检查；旧测试行为已迁移 |
| T29 | 更新检查、状态机、下载进度与设置入口 | T11 | 检测失败不影响使用；有/无更新/网络失败均可测试；默认先提示、用户确认下载，不自动重启 |
| T30 | 更新安装、签名/产物校验、迁移和退出联动 | T06、T13、T20、T28、T29 | macOS 双架构、Windows 安装态 N→N+1 真升级；忙时不重启；失败保留原数据；坏包拒绝；重启后会话/队列/文档一致 |

**G4 出口：**终端产品和委托对话从主线退出；更新端到端可用。无 updater 的历史版本需要一次手动安装，不承诺能凭空自动升级。正式更新源、证书和发布授权缺失时，只能完成测试环境演练，不能宣称正式上线。

### 7.7 S5：用户系统

| ID | 涉及模块／交付单元 | 前置 | 可验证验收 |
|---|---|---|---|
| T31 | 独立账号后端合同、登录注册/刷新/退出/注销、安全存储 | T07、T11、T23、T26、T30 | 测试后端覆盖 token 过期、撤销、重登；真实渠道完成回调验证；不把本地知识库默认上传；注销范围与本地文件保留明确 |
| T32 | 用户页面、设备会话、权益读取与离线策略 | T31 | 退出/断网不破坏已有本地数据；切账号不静默接管第三方凭据；权益过期仍可读/导出；支付未接时不得显示已支持自动续费 |

**G5 出口：**基础账号能力可用且不侵入本地核心。订阅收费、支付回调、退款、对账和官方 AI 额度另立商业化方案；本方案仅预留权益接口，不声称已实现收费。

## 8. 测试依据、发布验证与风险

### 8.1 现有可继承测试

| 现有测试 | 重构时继续保护的行为 |
|---|---|
| [library](../tests/library.test.ts)、[types](../tests/types.test.ts)、[assembler.scope](../tests/assembler.scope.test.ts) | Entry 文件、ID、显式范围与检索 |
| [queue.state](../tests/queue.state.test.ts)、[queue.runner](../tests/queue.runner.test.ts)、[processJob-converter](../tests/processJob-converter.test.ts)、[schedule](../tests/schedule.test.ts) | 旧数据映射、重试、解析、水合与定时决策 |
| [safety](../tests/safety.test.ts)、[security-integration](../tests/security-integration.test.ts)、[run-command](../tests/run-command.test.ts)、[http-request](../tests/http-request.test.ts) | 路径、敏感数据、命令和 HTTP 权限 |
| [piCoreAgent](../desktop/tests/piCoreAgent.test.ts)、[piCoreWiring](../desktop/tests/piCoreWiring.test.ts) | pi 适配、工具合同、预算终态；旧 agent-loop-limit 测试已迁入 pi 回归 |
| [sessionStore](../desktop/tests/sessionStore.test.ts)、[sessionManager](../desktop/tests/sessionManager.test.ts) | 历史、会话生命周期；自动审稿实现及专用测试已退役 |
| [macos-release](../tests/macos-release.test.ts) | 发布脚本与 macOS 产物验证 |

这些测试是复用起点，不说明缺陷已覆盖或当前运行已通过。新增重点是审批取消真实链路、IPC 断线、迁移中断、任务副作用不确定、时区、中文原文引用、记忆删除和安装态升级；使用临时目录、虚拟时钟、可控模型/网络替身。

### 8.2 基线执行与验收记录

T01 在独立环境安装依赖后运行：`npm run typecheck`、`npm test`、`npm run build`、`npm run typecheck --prefix desktop`、`npm run build --prefix desktop`。当前 CI 的根测试已收集桌面测试，是否单跑桌面按配置核验，不为凑次数重复。旧 CLI smoke 在退役前保留，退役时替换。

当前 CI 覆盖 Ubuntu/macOS、Node 20/22，桌面构建仅 Ubuntu＋Node 22；Windows 尚不在常规矩阵。新版持久存储、文件权限、进程停止和升级必须补 Windows 验证；Node/Electron 版本支持范围在 T01 按依赖实际情况冻结，不在此无依据升级。

每项验收记录至少包含 commit、操作系统/架构、数据集/fixture 版本、执行命令、结果、失败原因、证据位置和遗留事项。打包成功不等于安装升级通过；模拟 API 通过不等于真实供应商可用；缺少密钥或签名材料时明确标未验证。

### 8.3 主要风险与止损条件

| 风险 | 控制／暂停条件 |
|---|---|
| pi 模型/结构化输出能力差异 | 能力探测＋合同测试；不支持的配置明确拒绝，不能悄悄调用旧 OpenAI 路径 |
| SQLite 原生驱动与 Electron 打包 | T05 在目标架构验证；失败先调整适配器选择，不同时迁全量数据 |
| 迁移把未知数据当垃圾清理 | 原样备份、异常隔离、计数与哈希核对；关键数据无法映射时阻止激活 |
| 任务重试重复写外部系统 | operationId、远端对账、needs_attention；不能查询结果时由用户决定重试 |
| 模型/第三方输入诱导越权 | 工具授权、scope、写入目的地由宿主校验；引用/工具说明只是数据，不是权限 |
| 评估泄漏真实数据、评分快但不可信 | 独立脱敏出口、合成数据、人工校准 judge；业务关键不变量不交给 LLM 打分 |
| 删除 CLI 时误伤共享能力 | T04 导入扫描与迁移测试；T28 最后删除，业务 CLI 与对话 CLI 分开 |
| 自动升级损坏任务或数据 | drain＋备份＋版本兼容检查；忙或无法安全收尾时延期，不硬杀安装 |

## 9. 本轮交付边界和实施前置

本轮成果是方案，不是重构实施：未安装依赖、未运行业务测试、未接入 Phoenix 服务、未迁移数据、未删除 CLI、未调用真实模型/第三方账号、未发布更新或创建远端 Issue。实际基线测试与评估结果在 T01—T03 产生。

本次修订的 TypeScript 示例仅作独立静态检查，声明的测试工厂尚未实现；这不等于模块测试或真实适配器测试通过。正文与配套文档中的目录、脚本和插件切换能力均需后续实施。

建议先完成 T01 的确定性基线与 T02—T03 的最小追踪/评估样本，再推进第 11 节 A→B→C 产品切片；完整核心改造仍按 T04—T32 的依赖推进。切片允许暂时使用既有适配器，但不能省略该切片的持久化、取消、权限和故障恢复门禁。不要把全部 T01—T32 合并成一个 PR。每个阶段结束核对对应 R 目标和 G 门禁，未通过项保留，不以“代码已合并”代替用户验收。

后续需要实际环境信息的事项：可用于评估的 API 账号/预算、Phoenix 部署位置与保留策略、账号登录渠道与服务区域、飞书/微信读书授权、更新签名和分发源。这些不阻塞当前文档交付，且本方案没有替用户申请、付费或上线任何服务。

## 10. 外部依据与版本边界

- pi 的模型 API 与 Agent 状态/工具循环职责以 [pi 官方 Agent 文档](https://github.com/earendil-works/pi/tree/main/packages/agent) 为依据；项目当前依赖范围为 `^0.82.1`。实施时针对实际 lockfile 版本验证，不能把上游 main 的接口原样假设为已安装版本。
- Phoenix 能力参考 [Phoenix 官方仓库](https://github.com/Arize-ai/phoenix)；接入方式及评估数据集为本项目设计，不代表框架自动提供 pith 的评估标准。
- 更新流程参考 [electron-builder v26 自动更新文档](https://www.electron.build/v26/docs/features/auto-update/)。项目当前 builder 为 `26.16.1`，尚无 electron-updater 依赖；macOS 需要签名及 ZIP 更新产物，Windows 使用 NSIS。最终可用性以安装态验证为准。

本方案遵循当前需求优先：现有 CONTEXT/旧 PRD 中“CLI 与桌面双入口”等描述仅代表现状；新领域术语和退役决定在相应实施阶段同步更新，不提前把提案写成已完成架构。


## 11. 首批产品闭环：iCloud 截图与目录／标签双组织

本节补充 R15—R18，与第 7 节的核心改造配合实施。**保留物理目录，把位置与知识分类分开。** 用户可以按原始目录浏览，也可以按标签、日期、类型跨目录聚合；一次采集无需选择知识目录。同一份资料只有一个稳定来源身份，视图不会复制文件或新建实体目录。这里是待实施规则，不代表现有代码已经支持。

### 11.1 范围与最小采集链路

首批验证 iPhone＋Mac，用户一次性选择 `iCloud Drive/pith-capture` 等收集目录；手机通过系统文件保存或快捷指令放入 PNG/JPEG。Apple 负责同步文件，pith 只处理桌面端已授权目录中的本地文件，不接管 iCloud 账号或实现云同步协议。Windows 的 iCloud 客户端行为另做验证，不把 Mac 结果视为跨平台通过。

```text
手机保存截图到固定 iCloud 收集目录
  → 系统同步到 Mac（没有完成时显示等待下载）
  → 目录观察／启动补扫 → 完整读取并校验图片
  → 登记 sourceId、来源路径／目录标签、受管本地原图副本
  → 持久任务 → OCR／配置的图像解析 → 原文索引
  → Wiki 化 → 标题／摘要／内容标签／类型／日期／关联候选
  → 最近新增／原文入口 → 后续跨目录查询与双视图
```

- 先选取一个监听根和固定内部 Collection；Collection 只用于兼容已有存储和权限，不要求用户每次选择。不把内部 Wiki 落盘路径当成原始目录标签。
- `awaitWriteFinish`、扩展名和文件出现事件不足以证明云文件下载完成。文件 Adapter 区分占位、不可读、下载中、可读、损坏；完整读取与图片解码验证后才受理。必要的平台下载请求、超时和重试属于 Adapter，不能把 `.icloud` 占位文件送解析器。
- 首次接入提供扫描数量及处理范围预览；仅在用户开启自动处理并选定识别方式后处理积压和新增。运行时监听＋启动补扫使用同一 ingest 方法；完全退出时不执行，重启可续接。
- 原图复制至 pith 受管本地库，保留内容哈希与来源引用。验证副本落盘后登记任务，原图、登记和入队中断可对账恢复；不移动、不删除、不回写 iCloud 原件。云目录删除不级联删除已导入的受管副本。
- OCR 原文独立保留和索引；Wiki 化失败不抹掉原图/OCR，也不将失败任务标为完成。每阶段记录 parser/model/prompt 版本，已完成步骤重试不重复生成条目；模型调用若已发送却未确认，仍可能产生重复计费，不承诺外部调用恰好一次。
- 默认路径可采用本地 OCR＋文本模型；具体 OCR Adapter 在实施验证。多模态直传图片需单独说明并开启，文本脱敏不能保证图片像素已脱敏。API Key 和运行日志不放 iCloud；追踪沿用脱敏规则。
- 本期排除：iOS App、手机读取整理结果、双向编辑、WebDAV/S3/LAN、跨电脑共同抢任务、将整个知识库或数据库移入云盘。先由一台指定 Mac 接收。索引、数据库/WAL、任务状态、密钥及临时文件均在同步目录之外。

用户状态至少可区分：等待下载、待处理、处理中、部分完成（已有原文但 Wiki/索引未齐）、完成、失败可重试。采集受理只表示已登记和持久入队，不表示 Wiki 已生成。文件位于授权目录外或符号链接越界时拒绝读取，不为“跨目录”放宽安全范围。

### 11.2 目录、标签和结构化信息的统一模型

| 信息 | 权威内容与来源 | 展示／更新规则 |
|---|---|---|
| Source 身份 | `sourceId`，与路径、标题、模型 slug 解耦；内容用 `revision` | 移动或重命名不改身份；旧 Entry ID 作为兼容映射保留 |
| 来源位置 | `rootId + relativePath + locationRevision`，历史另存；根有用户可见别名 | 原始目录树按已授权根展示；允许显式关联多个位置，不与受管副本混淆 |
| 目录标签 | 从当前来源位置派生的完整祖先路径；内部键包含 rootId | `资料A/工作/报销` 与 `资料B/工作/报销` 不混淆；可选包含子目录，根节点可浏览；不由 LLM 修改 |
| 内容标签 | 稳定 tagId＋中文显示名／别名，记录模型建议和人工决策 | 优先复用词表；同义合并可回溯；标签不创建物理文件夹 |
| 人工标签 | 用户添加/确认/拒绝的断言，带 revision 与来源 | 与模型建议分别保存；人工删除/拒绝有记录，重处理不重新加回 |
| 日期／类型 | 事件日期、采集日期、导入日期分别保存；类型独立枚举或受控词表 | “今年”明确所用日期字段；OCR 不确定日期保留候选/未知，不拿入库日期冒充事件日期 |
| 关联 | source/document/entry ID＋关系类型＋来源证据 | 关联可作筛选入口，但不能压扁成普通字符串标签而丢掉指向对象 |
| Wiki 落盘位置 | 派生 Entry 的 collection/subpath | 可在详情显示，与来源目录分区；不反向要求原文件搬到该目录 |

目录标签是可重建的位置投影，内容标签和人工决策是需要持久保存的业务数据。用户手动把“健康”加为主题标签，不会因为源文件移出“健康”目录而消失。目录同名不能自动推出主题相同；可提供用户确认的目录→内容标签映射规则，但不默认将全部目录名复制为主题词。

标签视图用统一 facet 展示，但保留维度：目录、主题、类型、日期、关系。支持已保存筛选，如“主题=口腔健康＋类型=票据＋事件日期=今年”；此视图不建目录、不复制原件。自动分类默认给有限候选，复用中文别名；批量重命名或合并词表需要预览影响和可恢复记录，避免目录膨胀变成标签膨胀。

### 11.3 移动、复制、删除与重新 Wiki 化规则

| 场景 | 身份／文件处理 | 标签、引用与索引处理 |
|---|---|---|
| pith 内显式移动来源 | 校验两端授权＋expectedLocationRevision；文件操作和登记通过可恢复步骤完成 | sourceId 不变；更新当前路径和全部目录祖先标签；旧路径进入历史；内容/人工标签、关系不变 |
| 外部重命名或移动 | 优先用可信文件身份及观察记录确认；跨卷/云盘身份不稳定、证据不足时标记“位置待确认” | 不仅凭同名、大小、mtime 或内容哈希自动归并；确认后执行与显式移动相同规则 |
| 相同内容另存一份 | 默认新来源位置/独立 sourceId，允许显式关联为同一来源 | 内容哈希可共享只读 blob，不能合并用户标签、权限或来源历史；检索可折叠重复展示但不吞掉来源 |
| 同一路径内容被覆盖 | 能确认同一来源时递增内容 revision；不能确认替换关系时提示确认 | 保留人工分类，旧版本引用可定位；原文/OCR/Wiki 与索引失效重建，移动本身不触发模型重算 |
| 重复 watcher 事件或启动补扫 | 同一观察来源＋内容版本＋处理配方对应同一入库操作 | 返回已有 receipt/任务，不能新增 Wiki；修改处理配方的重处理显式记录版本 |
| iCloud 原件被删、被卸载或暂时不可读 | 不自动删除受管副本；区分 missing、waiting_download、revoked | 缺失来源目录作为“最后已知位置”标记，不冒充当前可用；仍可按本地合法副本查询 |
| 来源移出授权根或授权被撤销 | 停止读取原路径；不自动追踪到新根 | 查询复核当前权限。撤权来源及其派生内容按撤权规则排除；已独立导入本地且仍获授权的副本须明确显示本地来源，不绕过撤权 |
| 用户删除 pith 内资料 | 显式删除用例，与删除云文件分开；保留必要删除标记 | 从所有目录/标签视图及活跃检索移除，重扫旧路径不得自动复活；需显式重新导入 |
| 重新 Wiki 化 | 只刷新本次模型生成的候选与派生内容 | 不覆盖已确认标签/日期/类型，不清除人工标签，不恢复被拒候选；版本冲突返回 CONFLICT |

目录投影更新与位置版本在一次提交中确认，索引刷新由 outbox/可恢复日志驱动。投影尚未追平时 UI 显示更新中，查询以当前位置/权限复核，禁止旧目录索引继续冒充最新路径。第一批无需支持用户在 pith 内拖拽搬文件；先实现观测与位置校正合同，显式搬移 UI 后做。

### 11.4 跨目录检索与双视图合同

1. 默认搜索由宿主将“当前可访问资料”解析成显式 Scope，不受当前展开的目录树或落盘 Collection 隐式限制。用户主动选择目录/@范围时才收窄；空授权集合仍表示无权，不代表全库。
2. 查询覆盖标题、正文/OCR、Wiki 摘要、目录标签及内容/人工标签；日期和类型走结构化过滤。关键词、精确原文检索保留，向量可选，不用向量近似结果替代完整精确查询。
3. 目录视图按来源根＋相对路径投影；标签视图按 facet 聚合。同一 sourceId 在两个视图打开同一详情、原文和引用；“从标签分组移除”只改允许修改的分类，不能变成物理删除或移动。
4. 结果提供命中字段、来源位置、内容版本、原文锚点和索引覆盖信息。pending/failed/unavailable/excluded 状态分别计数，限于当前授权范围；未完整索引时不得将零命中表述为“全部资料不存在”。
5. 元数据筛选和查询共用过滤合同；移动更新、人工纠错、删除必须对两种视图和检索同时生效。权限、日期边界（时区）、中文标签与目录层级用确定性 fixture 验证。

### 11.5 A→B→C 分批交付与原重构任务衔接

以下 A/B/C 是产品切片编号，**不是新增 T33 等核心任务，也不表示跳过 T 任务依赖或 G 门禁**。使用旧 runtime 适配时，相关 T 仍为未完成；切换新 runtime 后同一套合同必须重跑。完整 S0—S5 改造仍遵循第 7 节。

| 批次 | 前置与范围 | 对应核心任务 | 出口验收（待实施验证） |
|---|---|---|---|
| A：截图接收与来源身份 | T01 基线＋最小 trace/固定样本；一个已授权 iCloud 本地根、PNG/JPEG、固定内部 Collection、来源映射/目录标签、本地副本、最小持久处理日志 | T02/T03 的最小观测；T12/T13/T16/T19 的兼容切片 | 断网/占位不误入库；同图同来源重复通知及重启只生成一条；写副本/入队/Wiki 提交中断可恢复；OCR 可检索、原图可打开；失败可重试且云原件不变；源删除不丢受管副本 |
| B：分类与跨目录检索 | A 合同通过；内容候选/人工决策分离，日期/类型/关系、中文标签和别名、共用筛选与覆盖状态 | T16/T17/T20 的分类和查询切片；T08 的模型/权限合同沿用 | 三个授权目录中的同主题资料可一起搜到；OCR 词未进入摘要仍能命中；人工标签和拒绝记录经重处理不变；显式 scope 和撤权过滤生效；无凭据替身测试可运行 |
| C：双视图与历史资料回填 | B 合同通过；原始目录树/标签聚合切换、保存筛选、历史映射预览、移动与不确定位置处理 | T06 的幂等迁移规则、T17/T19/T20 的浏览编辑能力 | 视图指向同一 sourceId，不移动/复制业务文件；已确认移动保留引用与主题、只换目录标签；不确定移动不误并；旧库回填二次执行零新增、可回退；无源路径条目明确归入“无可用目录” |

A 的“最小持久处理日志”必须有唯一幂等键、步骤确认和启动对账，不可仅加一个内存 watcher；可以包住现有队列，暂不强制完成 SQLite 全迁移、全部 DDD 目录搬迁、CLI 删除或统一 pi 重写。生产入队与手动测试使用同一 ingest/handler。之后迁入统一队列时保留操作 ID、Source/Entry 映射和人工分类，不再次向模型重复提交历史已完成资料。

历史回填只从已授权、可验证的 `source` 路径建立根/相对路径映射，绝不从 Wiki 的内部路径冒充原始目录；inline/url/缺失源分别显示。先 dry-run 数量、冲突和忽略项，再备份、逐条幂等迁移；保留旧标签为 legacy 人工保留项，不声称能推断当初是模型还是用户添加。原有文件布局和 Entry ID 不批量改写，迁移映射可恢复。

### 11.6 验证样本与明确延期

最小合成样本：三目录同主题、不同根同名目录、同内容不同来源、同路径新内容、一次已确认移动、一次无法确认的跨卷移动、删除后重扫、部分下载/坏图、仅 OCR 中出现的关键词、日期跨年、人工拒绝后重处理。A/B/C 的模块与 workflow 测试均用假文件可用性、FakeClock、内存/临时持久库及固定解析/模型输出运行；真正 iCloud 下载、macOS 授权和图片解析必须另做安装态冒烟，不能以替身通过代替。

不在这三批承诺：iOS App、完整双向同步、跨设备文件冲突合并、自动重新组织用户全部目录、原图像素自动脱敏、真实数据毫秒级索引或秒级问答。后续移动端复用 sourceId/revision/分类来源与删除语义，再单独设计同步协议；本次只读云目录并导入本地。
