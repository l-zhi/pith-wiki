# PRD — 定时任务（Scheduled Tasks）

状态：基础重构实现说明（2026-11-11）。整体验收状态见 [执行清单](refactor-execution-todo.md) P3-04／P5-07；安装包验收按用户决定暂缓。

## 一句话

到点用一段 `input` 串驱动 agent 跑一轮，产出落成一个可回看 / 续聊的 session。
把「定时让 pith 干活并沉淀进知识库」变成一等能力。

## 决策（grill 共识）

| 维度 | 结论 |
|---|---|
| 任务做什么 | 跑一段 agent prompt / skill（不是单纯 ingest，也不是纯提醒） |
| 触发宿主 | **桌面 engine**（常驻 utilityProcess）。**App 开着才触发 + 启动补跑**；不上 OS 级后台 |
| 调度表达 | `once`（绝对时刻）\| `cron`（5 字段 + tz），二选一存同一条 |
| 任务体 | 一条 `input` 串，复用桌面会话执行路径（prompt / `/skill` 同源），不设结构化 payload |
| 产出 | 每次受理进入现有 QueueStore，worker 新开 session；运行历史关联会话。新输出归档到任务目录，仅文字答复可保存为 Markdown，不重新 Wiki 化旧资料 |
| 错过补跑 | cron 折叠成 1 次 `catchUp`；once 迟到补跑；`catchUp=false` 的任务错过即 `skipped` |
| 重叠 | 定时执行使用共享 worker 的串行限制；同一规则有排队、暂停或执行记录时阻止新入队 |
| 入口 | **agent 工具** `schedule_*` + **桌面 UI**，共用 core `ScheduleService` |
| 展示 | 月历与规则列表；任务进度在仪表盘，运行记录可打开关联会话 |

## 架构

```
core（src/schedule/，UI-free 纯逻辑，唯一真相源）
  cron.ts      5 字段 cron：旧任务保留本地求值，新任务用 cron-parser 处理声明时区与 DST
  types.ts     schema + 原子 IO 形状（ScheduledTask / RunRecord / ScheduleState）
  store.ts     ScheduleStore：load → mutate（同步）→ 原子写回（无 lockfile，单进程 engine）
  service.ts   ScheduleService：CRUD + nextFire + computeDue（catch-up 决策）

agent 工具（src/tools/schedule.ts）
  schedule_add / list / update / delete / status
  schedule 参数沿用 kind/at/cron/tz；共享 ScheduleService 与参数校验
  仅桌面 engine 注入 ctx.scheduleService 时可用；否则返回「仅桌面可用」

桌面 engine（desktop/src/engine/）
  scheduler.ts     Scheduler：30s tick → 对账已持久化任务 → computeDue → 入队／记录跳过 → markTick；
                   不直接调用 Agent。runNow 入队并返回 Job ID，不推进自动触发游标
  bootstrap.ts     装配 ScheduleService + Scheduler；schedule_* 进 agentFactory extraTools；
                   schedule.* 请求处理 + scheduleTaskToDTO（含 upcomingFires 枚举）
  sessionManager   runScheduled(input, title)：新开 session 跑一轮，返回 {sessionId, status, preview, error}
  共享 queue runner  持久化执行尝试与会话关联；失败／中断进入需核对，不自动重放

桌面 UI（desktop/src/renderer/）
  views/Schedule.tsx  月历（未来点 + 历史 run 叠加 + 状态色图例）+ 任务列表（启停/Run now/编辑/删除/run 历史）+ 创建/编辑表单
  cronText.ts         友好 cron 编辑器的纯函数层：buildCron / parseCron / describeCron。
                      表单里 CronBuilder 提供 每天/每周/每月/自定义 四档（星期 chips、日期下拉、
                      时间选择器），底层生成/反解析 cron，带人话实时预览；普通用户不用手写 cron。
                      describeCron 也用于列表摘要（「每周 一 09:00」而非 0 9 * * 1）。
  store + protocol     schedule.list/create/update/delete/runNow 请求；schedule.update 事件 → 重拉
```

## 数据模型

`~/.pith-wiki/schedule/state.json`（config `scheduleStatePath`）：

```ts
ScheduledTask {
  id, input, title?,
  schedule: {kind:'once', at} | {kind:'cron', expr, tz, timeZoneMode?: 'local'|'iana'},
  enabled, catchUp,
  lastFiredAt?,            // 推进点：已处理到的 occurrence
  runs: RunRecord[],       // 保留已有记录，不因新增运行自动截断
  createdAt, updatedAt,
}
RunRecord { runId, sessionId, firedAt, status: ok|failed|skipped|catchUp, preview?, error? }
ScheduleState { version, tasks, lastTickAt }   // lastTickAt 用于判定停机窗口
```

运行记录按 `runId` 幂等写入，同一记录更新已知结果时保留未知附加字段。启动对账和正常运行不会删除较早的记录，不另建归档数据库。历史随运行增长；当前状态文件仍整体读取／原子写回，不以自动清理历史换取大小上限。

## 无人值守的审批（重要）

定时触发的会话可能无人值守。业务命令的审批与普通聊天共用原有权限边界，等待可以取消：

- 默认 **auto-approve**：`runScheduled` 用一个自动放行的审批桥（`SessionManager.create({autoApprove})`）。
  仅适用于已安装技能声明的业务命令；通用文件写入始终限定在任务输出目录，不覆盖旧文件。
  MCP 不继承这种批准，定时会话也不挂载通用 MCP 工具。飞书／微信读书仍需其已保存的读取能力。
- 每任务 `requireApproval` 开关（默认 false）：true 时沿用交互式审批——只有有人在看并批准
  才完成，否则被整轮超时记 `failed`。给做敏感操作、希望「跑前确认」的任务用。
- 等待交互式审批时释放共享 worker 的执行名额，资料解析可以继续；答复后按同一队列的先后顺序重新取得名额才恢复 Agent，等待期间显示“等待继续执行”。取消或退出不需要先取得执行名额，尚未恢复的操作不会执行。定时任务之间仍沿用串行约束，不因释放共享名额额外并发多个定时 Agent；交互聊天保持独立会话执行。
- 整轮超时 `SCHEDULED_TURN_TIMEOUT_MS` 为 10 分钟，向当前 Agent／工具传播取消并等待收尾。
  成功产出后直接完成；失败或中断显示“失败”，保留已有会话与产物，不需要人工核对，不把发送取消当作远端操作已撤销。
  归档层在执行前、答复返回后分别检查取消；迟到答复不另存报告、不发成功归档事件，已发生的操作保留供核对。

## 日期占位符（触发时解析）

任务文案写「昨天」靠 agent 自己推断日期不可靠（曾把昨天算错）。改为**触发时**把占位符
替换成确定日期再喂给 agent —— 解析器在 `desktop/src/shared/placeholders.ts`（引擎触发 +
渲染层实时预览共用一份）。

- 语法 `${<格式> [偏移]}`：格式 token `yyyy/yy/mm/m/dd/d`（之间字符原样保留）；偏移
  `[+-]N[dwmy]?`（前需空格，单位默认 d）。例：`${yyyy-mm-dd}`=今天、`${yyyy-mm-dd -1}`=昨天、
  `${yyyy/mm/dd +7}`、`${yyyy年mm月dd日}`、`${yyyy-mm -1m}`=上个月。
- 基准时刻 = 本次 **occurrence 的 fireTime**（catch-up 补跑时按当初该跑的日期解析，而非补跑当下）。
- 安全：只有含年 token（yyyy/yy）的 `${...}` 才解析，其余原样保留，绝不破坏输入。
- `Scheduler.admit` 在入队时对 input + title 解析并保存快照；schedule_add 工具描述也提示
  模型用占位符代替「昨天」；表单有占位符提示、今天/昨天快捷插入、实时「今日预览」。

## 「新增日期」语义（每日 digest 的关键）

任务「整理某天新增的内容」曾总是读到「今天入库」的东西。根因：每个 entry 只有一个
`updated`，在每次水合时被设成 now（= 入库/水合时刻，不是内容日期），而 wiki_list 只能按
`updated` 倒序、无日期过滤；当天批量导入历史内容会让一切看起来「今天新增」。修法（两条时间线）：

- **入库时间 `Entry.ingestedAt`**（A）：首次进库时刻，**稳定**、再水合不刷新（`LibraryService.put`
  维护：保留既有值或首次置 now；旧条目读取时回退到 `updated`）。「某天新增到 pith 的」按它查。
- **内容自身日期 `Entry.date`**（B）：文档修改日 / 读书笔记日 / 文章发布日，与何时导入无关。
  水合时 LLM 从原文抽取（抽不到则省略，不许猜），或 `wiki_ingest` 的 `date` 参数显式传入。
- **检索**：`wiki_list` 加了 `added_after/added_before`(按 ingestedAt) 和 `date_after/date_before`
  (按 date) 日期范围过滤（YYYY-MM-DD，含两端），并在结果里暴露 `ingestedAt`/`date`。工具描述
  提示模型：批量导入会把 added 日期都盖成今天，要「内容自身日期」就用 date_*。
- **固有限制**：同一天批量导入的历史内容，按「入库日期」无法和当天读的少量内容区分；要按内容
  日期区分，得该内容在入库时带上 `date`（新内容走 hydration 抽取 / ingest 传入，已导入的旧内容
  没有则无法追溯）。

## catch-up 语义细节

- `computeDue(now)`：`wasDowntime = now - lastTickAt > 2min`。
- 没有 `lastTickAt` 的首次触发按正常运行处理，不推断记录之前的停机时间；这与已有首次运行语义一致。后续重启使用已保存的 tick 判断补跑。
- cron：找 `(lastFiredAt ?? createdAt, now]` 内最近一次触发（折叠多次错过为一次）。
- once：`at ≤ now` 且未触发过。
- 停机窗口内触发 → `catchUp`（或 `catchUp=false` 时 → `skipped`，并推进 `lastFiredAt` 不再 lingering）。
- 失败不自动重试同一次执行，也不阻止下一日期的新任务。旧待核对记录自动归为失败；用户可查看原会话、单项重试或取消。重试时仍阻止与同规则活跃记录重叠，不自动断言远端操作已撤销。
- 时区（基础重构更新）：新建 cron 持久化 `timeZoneMode: 'iana'`，按 `tz` 求值。旧任务缺少该字段时保留原来的本机本地求值，`tz` 仍只是历史元数据；读取不自动升级。编辑页显示原规则下次触发与原记录时区下的时间对比，用户主动切换后从保存时刻向后生效。
- 相同调度的编辑、重命名、暂停/启用不会清空执行游标，也保留用于入队对账的规则表示。改变时刻/时区从保存时刻向后执行，不按新规则补跑创建至今的历史。
- 指定时区使用固定版本 cron-parser；支持现有五字段语法，不扩展到秒级或随机调度。纽约 DST 缺失小时顺延、重复小时一次的行为已覆盖测试；向后查找只作定位，补跑以向前求值为准，避免 DST 反向迭代的差异。
- 日期占位符按任务有效时区和 occurrence 日期解析，在入队时冻结；补跑不会使用补跑当天的日期。一次性和旧本地任务保持本地日期语义。日历仍以电脑本地时间展示。
- 官方解析库文档：[cron-parser](https://github.com/harrisiirak/cron-parser)。

## 任务产物归档与检索

- 每个任务首次分配固定的 `outputSubpath`，目录为 `<wikiRoot>/output/<outputSubpath>/`。
  默认由任务标题生成；同名任务加序号；改标题不会移动历史产物。旧任务首次运行时补齐。
- 归属上下文经 Scheduler → SessionManager → Agent 传递并写入会话 meta，恢复会话后
  继续写入原任务目录。`write_file` 的相对路径以任务目录为根；
  `wiki_ingest` 的条目同样落在任务目录。
- API＋pi 单轮成功后归档。只处理本轮新建且属于任务目录、被写入回执或答复明确引用的文件；已有输出不移动、不改写。聊天委托 CLI 已退役。
- 自动审稿已移除。旧状态中的 `review` 保留用于兼容，不再额外启动 reviewer 或改写循环；
  定时任务表单和模型工具均不提供审稿开关，旧任务继续按普通单轮对话执行。
- Markdown 正文完整保留，自动补标题、摘要、`scheduled` 标签、`scheduledTaskId`、
  来源与日期；立即重建并持久化 Wiki 索引，可通过 `wiki_query`、`wiki_grep`、`wiki_get`
  和任务子目录 Scope 检索。不同任务的同名条目发生全库 ID 冲突时使用任务摘要后缀区分。
- 没有 Markdown 产物但有最终文字答复时，把答复保存成 Markdown；HTML、图片等附件
  归档到任务目录，附件正文不会直接作为 Markdown 条目索引。原始 transcripts 继续排除。
- 归档发生文件改名时，最终答复和持久化答复里的绝对路径会更新到新落点。

## 已知边界 / 后续

- App 关着不触发（宿主即 engine）。需要「关机也准点跑」要上 OS 级后台（launchd/cron），core 逻辑可复用，加宿主即可。
- 日历按当前选中月份读取完整六周网格（含相邻月日期）。`schedule.list.calendarMonth` 为 `YYYY-MM`，不传时采用本机当前月；非法月份拒绝。每个启用任务在每个显示日只投影首个未来触发点，避免高频任务耗尽全局数量上限；这不改变实际执行次数。过去日期只叠加已记录的运行，停用任务没有未来点。日界线使用本机时区，触发时间仍遵循任务的有效时区；每次翻月及后续任务事件刷新使用当前选择月。
- 旧终端入口已退役，本轮不提供独立 CLI 调度宿主；桌面 Engine 退出后不再触发。
- 旧本地 cron 保留 366 天前瞻兼容行为；新的指定时区任务支持跨年闰日。不可能的表达式如 `0 0 30 2 *` 返回 null。

## 测试

- `tests/schedule.test.ts`：cron 解析/语义、id 派生、CRUD、computeDue 的 catch-up（折叠/迟到/跳过/禁用）。
- `desktop/tests/scheduler.test.ts`：持久入队、重启对账、游标、人工核对重试、同规则重叠保护与串行执行。
- `desktop/tests/schedulerLifecycle.test.ts`：start／stop 幂等与停止后无计时写入、跨停机窗口的补跑／跳过、入队失败不推进游标、历史提交后确认失败的幂等修复，以及旧规则／同名新规则隔离。
- `desktop/tests/scheduleHistoryRetention.test.ts`：超过旧 50 条上限的历史保留、对账幂等、未知字段保留。
- `desktop/tests/scheduledOutputCancellation.test.ts`：预取消不执行，迟到答复不归档、不发成功事件，旧输出字节保留。
- `desktop/tests/queueApprovalCapacity.test.ts`：单执行名额下审批等待释放容量，答复／错误后排队恢复；资料解析与交互聊天继续，取消／退出不遗留挂起任务。
- `tests/queue-side-effect-recovery.test.ts`：独立合成 HTTP 服务提交写入后，在响应前或终态提交前强杀真实 worker，另验证 SIGTERM 退出；新进程接管记录执行失败，禁止自动重放，保留旧 Wiki 和历史回执。该用例验证本地恢复机制，不宣称远端平台支持事务回滚或幂等。
