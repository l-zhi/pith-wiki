# pith

[English](README.md)

本地优先的桌面知识工作区。复用已有 Markdown Wiki 和原文，检索、阅读、引用到 API 对话；资料处理与任务进度统一在仪表盘查看，输出与普通集合分开。

本分支正在实施桌面重构，完成范围以[执行清单](docs/refactor-execution-todo.md)及[实施记录](docs/refactor-progress.md)为准。自动测试通过不代表真实服务、签名安装和升级验收已完成。

## 从源码运行

需要 Node 20 或更新版本，根目录和桌面端分别安装依赖：

```bash
npm ci
npm ci --prefix desktop
export PITH_WIKI_HOME="$PWD/.pith-dev-profile"
npm run dev
```

根目录的 `dev` 现在启动 Electron 桌面应用。上例使用已被 Git 忽略的独立 profile；在同一终端运行桌面构建产物：

```bash
npm run build --prefix desktop
npm start
```

配置和资料使用 `PITH_WIKI_HOME` 指定的 profile；未指定时，`npm run dev` 使用 `~/.pith-wiki-dev`，构建预览及安装版使用 `~/.pith-wiki`。API 配置通过设置页或该目录的 `config.json` 管理，没有 `.env`。改 profile 不会搬迁数据或重绑定旧配置路径，详见[配置说明](docs/config.zh-CN.md)和[安装说明](docs/install.zh-CN.md)。

## 数据兼容

- 已有 Wiki、原文 sidecar、路径和链接保留；扫描、索引及升级不触发旧 Wiki 重做。
- 原文变化只提示，主动生成时另建 Wiki 版本。本轮不提供资料删除。
- 断开飞书或微信读书后停止远端调用与导入，已落盘本地副本仍可阅读、检索和引用。
- 旧会话仍可读，明确选择 API 后续聊，保留原消息和原模型信息。
- 当前分支已退役终端 UI 和 Claude Code/Codex/pi CLI 聊天委托；不删除用户历史、已安装 npm 版本或飞书等业务 CLI。
- macOS 是本轮完整验收平台，Windows 安装包及实机验收另期。

## 独立 MCP 服务端

面向其他 MCP 客户端的只读服务仍保留，不依赖旧聊天委托：

```bash
npm run build
node scripts/smoke-mcp.mjs
node dist/bin/pith-mcp.js
```

最后一条通过 stdio 提供 MCP 协议，不是交互终端。开发入口为 `npm run mcp`，使用同一 profile，本地检索不初始化模型客户端。

## 开发与文档

```bash
npm test
npm run typecheck
npm run typecheck --prefix desktop
npm run build
npm run build --prefix desktop
```

- [贡献与验证流程](CONTRIBUTING.md)
- [旧会话继续](docs/session-api-continuation.md)、[对话预算](docs/conversation-context.md)
- [备份恢复](docs/backup-recovery.md)、[输出文件](docs/output-files.md)
- [MCP 接入](docs/mcp-client.md)、[飞书](docs/lark-client.md)、[微信读书](docs/weread-client.md)
- [安全问题报告](SECURITY.md)

旧 CLI 用法和 PRD 保留为历史资料，其中的终端命令不适用于当前分支。

[Apache 2.0](LICENSE) · Copyright (c) 2026 lizhi
