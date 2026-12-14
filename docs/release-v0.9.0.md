# Pith v0.9.0

现在可以直接在 Codex、Claude Code 或 Cursor 里查 Pith 笔记。例如，问一句「从 Pith 里找出我去年做过的项目，用原文核对时间，并标明出处」。

## 本次更新

- Pith 桌面版内置只读 MCP 服务，应用运行时可用。无需安装 Node.js、下载源码或额外安装 Skill。
- 在「设置 → 通用 → 外部 AI 接入」可查看状态、复制地址和客户端配置，无需登录。已登录用户也可从「技能与接入 → 外部 AI 接入」进入。
- 支持查看集合、按主题搜索、筛选资料、读取 Wiki、匹配关键词和核对原文。只有原文的资料也可以检索。外部客户端无法通过此服务修改资料、触发 Wiki 生成或操作飞书和微信读书。

## 升级与访问范围

**升级后服务默认开启，无需密钥。本机其他进程也可读取当前资料库的 Wiki、文件路径和允许访问的原文。** 外部客户端可能将查询结果发送给自己的模型提供商。请勿转发本机端口。

如需关闭，请在「设置 → 通用」关闭「启动本机只读 MCP 服务」并保存。也可在首次启动新版前，将当前资料库的 `config.json` 中的 `wikiMcpEnabled` 设为 `false`。

从旧版升级可使用应用内更新或下载下方对应平台的安装包。无需重新导入资料或重新生成 Wiki。

## 以 Codex 为例

打开 Pith，确认服务状态为「运行中」，在终端执行一次以下命令，然后重新连接客户端。

```bash
codex mcp add pith --url http://127.0.0.1:17321/mcp
```

其他支持 Streamable HTTP 的本机客户端可使用同一地址。该地址供 MCP 客户端调用，直接在浏览器打开可能收到 403 或 405。

## 下载

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| macOS · Apple Silicon | [下载 DMG](https://github.com/l-zhi/pith-wiki/releases/download/v0.9.0/Pith-0.9.0-arm64.dmg) | Developer ID 签名与 Apple 公证，本地 OCR 需 macOS 13+ |
| macOS · Intel | [下载 DMG](https://github.com/l-zhi/pith-wiki/releases/download/v0.9.0/Pith-0.9.0-x64.dmg) | Developer ID 签名与 Apple 公证 |
| Windows · x64 | [下载安装程序](https://github.com/l-zhi/pith-wiki/releases/download/v0.9.0/Pith-Setup-0.9.0.exe) | 实验性支持，未签名，未完成 Windows 实机验收 |

已使用隔离资料库验证 Codex 工具发现和笔记读取。Claude Code、Cursor 的真实客户端连接和正式安装包跨版本升级仍待实机验证。

[查看 v0.8.1 至 v0.9.0 的代码变更](https://github.com/l-zhi/pith-wiki/compare/v0.8.1...v0.9.0)
