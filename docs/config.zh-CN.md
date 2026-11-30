# 桌面配置与数据位置

[English](config.md) · [从源码运行](install.zh-CN.md)

当前用户入口是桌面应用。常用配置在设置页修改，点击保存后生效；读取失败可重试，未保存草稿不会被后台刷新覆盖。API 渠道、聊天默认模型与 Wiki 模型作为同一份草稿保存。旧终端命令和聊天 CLI provider 仅保留历史兼容，不是本版操作入口。

设置分为个人资料、渠道与模型、外观、通用、监听文件夹和更新六个分类。切换分类保留未保存的配置草稿，底部提供统一保存／丢弃操作；关闭设置返回进入前的页面。个人资料与外观中的本机显示偏好按各控件说明即时保存。

## Profile 与配置优先级

| 启动方式 | 未指定 `PITH_WIKI_HOME` 时 |
| --- | --- |
| `npm run dev`（桌面开发） | `~/.pith-wiki-dev` |
| `npm start`（桌面构建预览）、安装版 | `~/.pith-wiki` |
| `npm run mcp`（源码 MCP 服务端） | `~/.pith-wiki-dev` |
| `node dist/bin/pith-mcp.js`（构建后 MCP 服务端） | `~/.pith-wiki` |

设置 `PITH_WIKI_HOME` 可明确选择 profile。它只改变默认位置，**不会搬迁旧数据，也不会重绑定已有配置中的绝对路径**。真实旧库按[备份恢复流程](backup-recovery.md)接管；不要仅修改这个变量就把备份当作新的可写库。

普通桌面配置按“启动环境变量 > profile 的 `config.json` > 内置默认值”解析；只有字段表列出的环境变量才生效。程序内部显式覆盖用于受控恢复／测试，优先级更高，不是已退役的 CLI flag。配置文件默认是 `<profile>/config.json`；`PITH_WIKI_CONFIG_PATH` 可指定其他文件。不要在应用运行时手动编辑配置；退出后编辑，重启读取。

**没有 `.env` 加载流程。** 凭据保存在本地 `config.json` 的 provider 字段或 `secrets` 中，文件包含明文凭据；不要提交到 Git 或粘贴进聊天。应用保存时保留未知字段、检查修订冲突，并保存原配置的字节备份到同级 `config.json.history/`。历史配置同样可能含凭据。

[示例配置](config.example.json)只演示当前字段，地址与模型名必须替换。示例默认关闭队列与监听，且不指定任何资料路径。它不是现有配置的替换文件；旧库保留原配置，从设置页逐项修改。

## 模型与凭据

- `providers`：以名称为键的 API 渠道；桌面普通聊天使用 API＋pi。
- `activeProvider`：默认聊天渠道；环境变量 `PITH_WIKI_PROVIDER` 可覆盖。
- `hydrationProvider`：Wiki 整理渠道，可与聊天分别选择。省略时沿用 API 聊天配置；历史非 API 聊天配置按兼容规则寻找 API 渠道。明确选择无效时会报错，不自动切换付费模型。
- provider 的 `apiKey` 可直接存密钥，也可用 `apiKeyEnv` 指向 `secrets` 中的名称。provider 内的字面 `apiKey` 优先于该引用；同名外部环境变量优先于文件 `secrets`。
- `supportsJsonMode` 是对应渠道的 JSON 模式能力；仅在服务不支持该参数时关闭，关闭后仍验证整理结果。
- 旧顶层 `apiKey`／`baseURL`／`model` 兼容读取；无渠道选择时仍可使用，默认端点／模型来自当前程序配置。旧 `claude-code`／`codex`／`pi` provider 记录保留，但不再启动它们作为聊天后端。

未配置模型仍可浏览和搜索本地资料；侧栏显示“本地资料库”，聊天区提供“配置对话模型”入口并禁用发送。保存后显示所选模型，这只表示本地配置存在，不表示远端连接或回答质量已验证。读取模型列表与短请求测试需用户主动点击，不等于保存或切换模型；见[渠道诊断](provider-diagnostics.md)。历史会话继续前明确选择 API，见[会话兼容](session-api-continuation.md)。

## 常用字段

这是当前常用字段，不是完整 schema；其他字段以 [src/config.ts](../src/config.ts) 为准。

| 字段 | 环境变量 | 默认／说明 |
| --- | --- | --- |
| `wikiRoot` | `PITH_WIKI_ROOT` | `<profile>/wiki-data` |
| `workspaceRoot` | `PITH_WIKI_WORKSPACE` | 桌面引擎工作目录为 profile |
| `additionalReadPaths` | `PITH_WIKI_READ_PATHS` | `[]`，扩大工具可读范围，不扩大写范围 |
| `readOnly` | `PITH_WIKI_READ_ONLY=true` | `false`；副本核对使用专用只读窗口 |
| `queueStatePath`／`queueLogDir` | 无 | `<profile>/queue/state.json`／`logs/` |
| `queueConcurrency`／`queueMaxAttempts` | 无 | `2`／`3` |
| `queueAutoStart` | 无 | `true`；关闭后不自动启动普通队列 worker |
| `watchDirs`／`watchAutoStart` | 无 | `[]`／`true`；设置页先预览再启用 |
| `scheduleStatePath` | 无 | `<profile>/schedule/state.json` |
| `digestCollection` | 无 | `output`，输出集合名 |
| `outputDir` | 无 | `<wikiRoot>/output/transcripts`，历史原始记录的排除目录，不是输出集合根 |
| `cacheConverted` | 无 | `true`，转换缓存 |
| `requestTimeoutMs` | `PITH_WIKI_TIMEOUT_MS` | `120000`，单次模型请求超时 |
| `maxSteps` | `PITH_WIKI_MAX_STEPS` | `25`，工具轮数上限 |
| `maxContextTokens` | `PITH_WIKI_MAX_CONTEXT_TOKENS` | `256000`，另受已知模型窗口约束；目前仍按 UTF-8 字节保守估算 |
| `commandTimeoutMs`／`httpTimeoutMs` | 无 | `60000`／`30000` |
| `maxToolPayloadBytes` | 无 | `100000` |
| `skillDirs` | `PITH_WIKI_SKILLS` | profile 与 workspace 的 `skills/`，同名时后者优先 |
| `soulFile` | `PITH_WIKI_SOUL` | 默认查找 profile／workspace 的 `SOUL.md` |
| `securityEnabled` | `PITH_WIKI_SECURITY` | `true`，出站敏感信息过滤 |
| `securityRulesFiles` | `PITH_WIKI_SECURITY_RULES` | profile／workspace 的 `security.json` |
| `notifications` | 无 | `{ "enabled": false, "sound": false }` |
| `telemetry` | 无 | 可选且默认不启用，见[遥测](telemetry.md) |

路径配置建议使用绝对路径，避免启动目录差异；不是所有路径字段都支持 `~`。`transcriptEnabled`、`historyFile`、`agentImpl` 等旧字段仍可兼容读取，但不恢复终端日志写入器或切换回旧 Agent 循环。桌面对话保存在 `sessions/`，与历史 transcripts 分开。

### 额外可读目录

在 `config.json` 中按需增加：

```json
{ "additionalReadPaths": ["/Users/me/notes", "/Users/me/research/papers"] }
```

`read_file`／`list_dir` 的范围为 workspace、Wiki 根及这些目录；`write_file` 的范围仍限于 workspace／Wiki 根，并继续执行旧 Wiki 等保护检查。声明读取范围不等于启用监听或授权重新整理；监听目录另在设置中预览和选择。路径经 realpath 检查，越界符号链接被拒绝。来源读取／导入还需通过各自范围和权限检查，详见[安全模型](security-model.md)、[监听与原文](source-reading.md)。

### 任务完成提醒

设置中开启提醒及可选声音，保存后生效。只提醒新完成的队列任务，启动不重复提醒历史记录，失败／取消不算完成。前台显示应用内提示，后台请求系统通知；内容仅含数量，点击进入仪表盘。声音与送达受系统设置控制。退出应用不会继续执行任务；关闭 `queueAutoStart` 也不能代替停写／备份流程，定时器和其他写入入口有独立生命周期。

### 本地显示偏好

设置中的显示名称和六种内置头像仅影响本机界面，侧栏下方继续展示模型配置状态。名称用 Enter 保存、Escape 取消；头像选择后立即保存。外观可选择 pith 红或中性色调，亮暗模式独立切换。

这些偏好与已有主题／语言一样保存在 Electron 应用数据的本地存储中，重启保留，不修改知识库 config.json、不重建 Engine、不进入模型上下文。它们不是账号资料，也不随知识库备份迁移；清除应用界面数据后恢复默认。保存失败会显示重试提示并保留原设置。

## 数据位置与兼容

默认结构如下；自定义路径可能位于 profile 外，备份须按实际配置盘点，不能只复制一个文件夹。

```text
<profile>/
├── config.json                  # 本地设置与凭据
├── config.json.history/         # 保存前的配置字节备份
├── security.json                # 安全规则（使用时按需创建）
├── SOUL.md                      # 可选提示偏好
├── skills/                      # 安装的声明式技能
├── sessions/                    # 桌面历史会话
├── queue/state.json             # 资料任务
├── queue/logs/                  # 任务日志
├── schedule/state.json          # 定时规则与运行记录
└── wiki-data/
    ├── work/                    # Wiki 与嵌套目录
    └── output/                  # 输出集合
        └── transcripts/         # 历史原始记录，排除默认知识检索
```

此图不是完整备份清单；来源缓存、索引及兼容元数据以实际盘点为准。旧 Wiki、会话、未知字段与来源路径原位保留，不因更新设置、扫描或重建索引自动重写。新版本生成由用户明确操作；本轮不提供资料删除。飞书／微信读书主动断开后，本地副本继续可用。

真实升级采用原目录兼容运行：停写、备份、副本核对后接管原路径。开发库与正式库独立保留；副本用于核对和恢复。恢复前先保全升级后的新增数据，不用旧快照直接覆盖。详见[备份恢复](backup-recovery.md)、[更新与安装准备](app-updates.md)。
