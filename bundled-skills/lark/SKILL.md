---
name: lark
description: 飞书 lark-cli 助手 — 通过 lark-cli 操作飞书：发消息、查日程、建任务、读写云文档/多维表格/知识库、查会议纪要等
commands:
  - lark-cli
requires:
  - bin: lark-cli
    install: npx @larksuite/cli@latest install
test:
  kind: command
  command: lark-cli
  args: [auth, status, --json, --verify]
---

# 飞书（lark-cli）

优先使用桌面「技能与接入」保存的用户连接。若工具列表中有 `lark_read`，按下面的托管连接流程读取；只有尚未建立托管连接的传统环境才使用 `run_command` 调用 `lark-cli`。

## 托管连接

- `lark_read` 的 `search` 接受 query/cursor，`spaces` 列出知识空间，`nodes` 接受 space/parent/cursor，`document` 接受 docx/wiki URL 或文档 token。使用返回的分页游标，未遍历完不称为全部结果。
- 用户在桌面选择应用、完成授权、选择只读能力并保存。调用固定该应用和用户；`disabled`、`scope_denied`、`identity_changed` 等错误交给用户在「技能与接入」重新验证或调整能力。
- 已托管时，直接 `run_command lark-cli` 返回 `managed_connection`，转用 `lark_read`；不通过其他程序、别名或改配置绕开连接状态。其他写入业务本轮不由此连接开放。
- 资料导入由接入页显式选择完成。断开后本地原文、Wiki 与引用仍可用，继续通过 Wiki 检索工具读取；重新连接不自动重新整理旧 Wiki。

## 未托管连接：终端配置

1. 安装：`npx @larksuite/cli@latest install`（装好后 `lark-cli` 在 PATH 上）。
2. 配置或复用应用：先查看 `lark-cli config init --help`，使用官方配置流程；已有配置可直接复用。凭据由 CLI 管理，App Secret 使用 stdin，不放命令参数或聊天正文。
3. 认证：在终端执行 `lark-cli auth login --scope "docx:document:readonly search:docs:read wiki:space:retrieve wiki:node:retrieve"`。这是文档读取的授权范围，其他业务需要时按具体命令提示增量授权。
4. 检查：`lark-cli auth status --json --verify`。确认 `identity=user`、`verified=true`，且 `identities.user.available/verified` 为 true；进程退出成功本身不代表用户已登录，也不证明某份文档有权限。

**重要**：`run_command` 是非交互沙箱（无 stdin），所以：

- 需要交互或浏览器授权时，先说明所缺权限，交给用户在终端完成上述带 scope 的登录流程；此技能不通过后台阻塞命令等待用户输入。
- 一切参数都用命令行 flag 传齐，不要依赖运行中的提问。

## 用法

不确定子命令或参数时，**先自查帮助**再执行：

```
lark-cli --help
lark-cli <子命令> --help
```

常见能力（具体子命令以 `--help` 为准）：消息（im）、日历/日程（calendar）、任务（task）、云文档（docx）、电子表格（sheets）、多维表格（base）、知识库（wiki）、云空间（drive）、会议与妙记（vc / minutes）、通讯录（contact，按姓名/邮箱解析 open_id）。

## 约定

- 涉及人名时，先用通讯录把姓名解析成 open_id，再发消息 / 加群 / 排日程。
- 输出里出现 open_id 时，回显给用户前尽量换成姓名。
- 读取个人资料显式传 `--as user`，避免 CLI 自动选择机器人后返回空结果；只有用户明确指定机器人时才使用 `--as bot`。指定 profile 用每条命令的 `--profile`，不自动切换全局 profile。
- 业务命令 JSON 成功信封为 `ok:true`，错误在 stderr 的 `error` 中；`auth status --json` 是独立状态对象，不套用业务信封。认证失败、权限不足、限流分别报告，不把空结果或退出码 0 当作授权成功。
- 文档读取使用 `docs +fetch --doc <URL或token> --doc-format markdown --as user`，保留 `document_id`、`revision_id`、`content` 和 `reference_map`；知识库与搜索按实际 `has_more/page_token` 分页，未遍历完不称为全部资料。
- 本轮不提供删除资料；已有本地 Wiki 按原文件保留和复用，重新索引或重复导入不构成重写授权。
- 执行有副作用的操作（发消息、建日程、改文档）前，向用户复述将要做什么。
