# Pith

[English](README.md) · [5 分钟快速上手](docs/quickstart.zh-CN.md) · [下载最新版](https://github.com/l-zhi/pith-wiki/releases/latest) · [更新日志](CHANGELOG.md)

[![Latest Release](https://img.shields.io/github/v/release/l-zhi/pith-wiki?style=flat-square)](https://github.com/l-zhi/pith-wiki/releases/latest)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square)](LICENSE)
[![macOS Signed & Notarized](https://img.shields.io/badge/macOS-Signed%20%26%20Notarized-black?style=flat-square)](https://github.com/l-zhi/pith-wiki/releases/latest)

**本地优先的 LLM Wiki 桌面知识工作区。** 将原始文档（Markdown、PDF、DOCX、HTML、EML 与图片）整理为高密度、互相关联的纯 Markdown 知识库；通过关键词加权、主题标签与链接图谱检索，**无需向量数据库与 Embedding**。

> 灵感来自 Karpathy 提出的 LLM Wiki 范式（[arXiv:2605.15184](https://arxiv.org/abs/2605.15184)）。所有知识均以纯 Markdown 文件保存在本地 `~/.pith-wiki/wiki-data/`，随时可用 Obsidian、VS Code 或任意编辑器打开，永不被平台锁定。

![Pith — 开源本地优先 LLM Wiki 桌面工作区](docs/screenshots/hero-overview-zh.jpg)

---

## 下载安装

前往 [GitHub Releases 最新版本](https://github.com/l-zhi/pith-wiki/releases/latest) 下载桌面安装包：

| 平台 | 安装包 | 状态 |
| --- | --- | --- |
| **macOS · Apple Silicon（M 系列）** | `Pith-<版本>-arm64.dmg` | 已通过 Developer ID 签名与苹果公证（推荐；本地 OCR 需 macOS 13+） |
| **macOS · Intel** | `Pith-<版本>-x64.dmg` | 已通过 Developer ID 签名与苹果公证 |
| **Windows · x64** | `Pith-Setup-<版本>.exe` | 实验性（未签名；暂未纳入 CI 与完整实机验收） |

---

## 核心特性

- **纯 Markdown 知识库与原文分离** — 原始文件保持原样不改写，可选择仅收集原文或用模型脱水整理为结构化 Wiki，支持手写创建、人工编辑、历史版本与完整字节导出；Wiki 整理失败也不影响阅读与搜索原文。
- **文件导入** — 将文件拖入窗口、拖到左侧集合，或在集合中栏点击「导入文件」。确认目标集合后，Pith 保存本地副本，自动解析并调用配置的模型生成 Wiki。
- **多格式解析与本机 OCR** — 监听本地文件夹（如 Obsidian Vault），支持按一级子目录自动划分集合；内置 `.md` / `.txt` / `.pdf` / `.docx` / `.html` / `.eml` 解析器，macOS 原生 Vision OCR 支持 PNG/JPEG 图片识字。
- **快速全局搜索、主题标签与知识图谱** — 全局搜索默认展示最近 10 篇，支持按路径、主题分组多标签交集筛选及按需原文全文检索；WebGL 后台布局知识图谱支持集合过滤、弹性拖拽与点击固定关联面板。
- **带引用的长上下文 AI 对话与识图** — 接入 DeepSeek、Qwen、OpenAI 及任意 OpenAI 兼容端点；支持 `@集合` / `@文章` 精确限定本轮检索范围、聊天粘贴/上传图片（视觉模型直传或 macOS 原生 OCR）、512K 默认上下文预算与自动摘要整理，默认开启出站敏感信息脱敏。
- **统一任务仪表盘** — 在一个持久化队列中统一查看资料处理与定时任务进度，支持崩溃恢复、暂停/继续/取消、多选批量重试与忽略、6 列排序与组合筛选。
- **飞书 / 微信读书 / MCP 接入与定时日报** — 接入飞书（官方 `lark-cli` 用户授权按需导入）、微信读书（官方 API Key 读取书架/划线/统计）、自定义 MCP 服务（stdio / Streamable HTTP / SSE，支持 JSON 批量导入与 OAuth）以及支持 IANA 时区与日历视图的定时任务，生成日报归入独立「输出」集合并保留可追溯原文引用。

![为什么 Pith 不用向量数据库](docs/screenshots/rag-vs-pith.jpg)

| 资料阅读与纯 Markdown 知识库 | 统一任务仪表盘 |
| :---: | :---: |
| ![Pith 资料阅读与知识库](docs/screenshots/desktop-reader.png) | ![Pith 任务仪表盘](docs/screenshots/desktop-dashboard.png) |

| 定时任务与运行日历 | 飞书、微信读书与自定义 MCP 接入 |
| :---: | :---: |
| ![Pith 定时任务](docs/screenshots/desktop-schedule.png) | ![Pith 技能与接入](docs/screenshots/desktop-connections.png) |

---

## 数据保护与账号隐私

- **零隐式覆盖、零数据绑定**：已有 Wiki 文件、frontmatter（含未知字段）、链接和原文 sidecar 在扫描、建索引和升级过程中逐字节保留；原文变化只提示，重新生成新版本需显式操作。
- **本地能力完全离线可用**：资料浏览、搜索、阅读、编辑、知识图谱、仪表盘和历史会话均无需登录即可本地使用；断开飞书或微信读书仅停止远端调用，已落盘本地副本继续可读可搜可引用。
- **可选 Pith 邮箱账号**：点击侧栏「技能与接入」「定时任务」或在「设置 → 个人资料」中通过六位邮箱验证码登录，即可解锁「技能与接入」与「定时任务」。邮箱仅用于 Pith 账号身份验证，本机会话经系统 `safeStorage` 加密存储，本地资料库始终保留在你的设备中。
- **定时任务运行边界**：定时任务仅在桌面应用运行时触发；应用完全退出时不执行，重启后按补跑规则处理最近一次到期任务。

---

## 图片与扫描件解析

在「设置 → 渠道与模型 → 图片与扫描件解析」中选择识别方式。默认仅本地识别，macOS 13 及以上使用 Apple Vision。生成 Wiki 时，文档整理模型仍会收到提取的文字。

- **智能解析**优先使用本机 OCR。在本机不支持、识别失败、置信度低或文字稀疏时，调用视觉模型。**优先使用视觉模型**会直接交给模型识别。
- 可以跟随文档整理模型，也可以单独选择支持图片输入的 API。确认地址和模型后保存。授权覆盖监听文件夹的 Wiki 任务，切换地址或模型需重新确认。仅收集原文和预览时不发送图片。
- 支持 PNG、JPEG 和含扫描图像的 PDF。PDF 先提取文字层，只对文字稀少或异常且含图片的页做识别，每份最多 30 个扫描页。模型的图表解读单独用于生成 Wiki，不写入可引用的原文。
- 视觉模型会收到重新编码的图片或扫描页，图内敏感信息不会自动遮挡，按页调用可能产生费用。切回「仅本地识别」并保存即可关闭。切换方式不会重新生成已有 Wiki。

---

## 让外部 AI 读取 Pith

打开桌面应用，在「设置 → 通用 → 外部 AI 接入」查看运行状态，无需登录。登录后也可以从「技能与接入 → 外部 AI 接入」进入。支持 Streamable HTTP 的本机客户端可直接使用 `http://127.0.0.1:17321/mcp`。安装版自带服务，无需源码、Node.js 或模型密钥。

![一行命令通过本机只读 MCP 接入 Claude Code / Codex / Cursor](docs/screenshots/mcp-workflow.jpg)

选用对应的命令，执行一次后重新连接客户端。

```bash
codex mcp add pith --url http://127.0.0.1:17321/mcp
claude mcp add --transport http --scope user pith http://127.0.0.1:17321/mcp
```

Cursor 配置可在应用中复制。试着问「从 Pith 找出我最近收集的读书笔记，核对原文并列出出处」。

- 服务默认启动。完全退出应用、进入恢复副本或关闭开关并保存后，该实例不提供服务。端口被占用时请检查运行中的实例，关闭冲突程序后重启 Pith。
- 仅提供 `wiki_collections`、`wiki_query`、`wiki_list`、`wiki_get`、`wiki_grep`（字面匹配）和 `wiki_read_source`。集合计数只包含可检索的 Wiki 和原文。服务不调用模型，也不提供飞书、微信读书或写入工具。
- **本机访问无需密钥**。其他本机进程也可以读取当前资料库的 Wiki、路径和允许读取的原文。外部客户端可能将结果发给它的模型提供商。请勿转发端口。可在「设置 → 通用」关闭，或在启动前将 `config.json` 的 `wikiMcpEnabled` 设为 `false`。

## 独立只读 MCP 服务端（可选）

将你的本地 Pith 知识库以只读 MCP 协议暴露给 Claude Desktop、Cursor 等外部客户端（不初始化聊天模型）：

```bash
npm ci
npm run build
node scripts/smoke-mcp.mjs
node dist/bin/pith-mcp.js
```

开发入口：`npm run mcp`，与桌面端共享同一 profile（`PITH_WIKI_HOME` 或 `~/.pith-wiki`）。

---

## 从源码运行

需要 **Node 20+**（macOS 原生 OCR 构建需 Xcode Command Line Tools），分别安装根目录与桌面端依赖：

```bash
npm ci
npm ci --prefix desktop
export PITH_WIKI_HOME="$PWD/.pith-dev-profile"
npm run dev
```

构建并预览桌面端：

```bash
npm run build --prefix desktop
npm start
```

配置与 API 密钥保存在 profile 下的 `config.json`（权限 `0600`，没有 `.env` 文件）。未设置 `PITH_WIKI_HOME` 时，`npm run dev` 默认使用 `~/.pith-wiki-dev`，正式安装包使用 `~/.pith-wiki`。

### 开发与测试命令

```bash
npm test
npm run typecheck
npm run typecheck --prefix desktop
npm run build
npm run build --prefix desktop
```

---

## 文档导航

- [5 分钟快速上手](docs/quickstart.zh-CN.md)（[English](docs/quickstart.md)）
- [源码安装与验证说明](docs/install.zh-CN.md) · [配置说明](docs/config.zh-CN.md)
- [备份与恢复](docs/backup-recovery.md) · [旧会话继续](docs/session-api-continuation.md) · [对话预算](docs/conversation-context.md) · [输出文件](docs/output-files.md)
- [MCP 接入](docs/mcp-client.md) · [飞书接入](docs/lark-client.md) · [微信读书接入](docs/weread-client.md)
- [产品路线图](docs/roadmap.md) · [贡献指南](CONTRIBUTING.md) · [安全问题报告](SECURITY.md)

---

[Apache 2.0](LICENSE) · Copyright (c) 2026 lizhi
