# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## 发布记录

桌面端与根目录可选只读 MCP 包使用独立版本号。下表对应 GitHub 上实际发布的版本；安装包请从 [最新 Release](https://github.com/l-zhi/pith-wiki/releases/latest) 获取。

| 版本 | 发布日期 | 主要更新 | 更新日志 |
| --- | --- | --- | --- |
| [Pith v0.9.0](https://github.com/l-zhi/pith-wiki/releases/tag/v0.9.0) | 2026-12-14 | 内置本机只读 Wiki MCP 服务。12 月 15 日同版本更新包增加拖拽导入与图片、扫描 PDF 多模态解析 | [详情](docs/release-v0.9.0.md) |
| [Pith v0.8.1](https://github.com/l-zhi/pith-wiki/releases/tag/v0.8.1) | 2026-12-11 | 外链与导航协议安全守卫；未登录保留侧栏入口并弹出登录引导；Windows 窗口壳修正；文档与快速上手更新 | [详情](docs/release-v0.8.1.md) |
| [Pith v0.8.0](https://github.com/l-zhi/pith-wiki/releases/tag/v0.8.0) | 2026-12-04 | 邮箱账号登录、聊天图片粘贴与上传、新版深色主题与品牌图标、512K 上下文预算与 8K 摘要上限 | [详情](docs/release-v0.8.0.md) |
| [Pith v0.7.1](https://github.com/l-zhi/pith-wiki/releases/tag/v0.7.1) | 2026-11-30 | 监听文件夹新建/改名/删除一级子目录时自动刷新左侧集合 | [详情](docs/release-v0.7.1.md) |
| [Pith v0.7.0](https://github.com/l-zhi/pith-wiki/releases/tag/v0.7.0) | 2026-11-30 | 桌面优先工作流收敛：统一 API+pi 对话、仪表盘任务控制、标签主题筛选、后台布局弹性图谱、本地 OCR 与编辑版本 | [详情](docs/release-v0.7.0.md) |
| [pith v0.6.1](https://github.com/l-zhi/pith-wiki/releases/tag/v0.6.1) | 2026-10-26 | macOS 签名与公证；CLI 路径自动发现及运行时刷新 | [详情](docs/release-v0.6.1.md) |
| [pith v0.6.0](https://github.com/l-zhi/pith-wiki/releases/tag/v0.6.0) | 2026-10-22 | Codex / Pi 接入、任务产物归档、技能连接测试 | [详情](docs/release-v0.6.0.md) |
| [pith v0.5.0](https://github.com/l-zhi/pith-wiki/releases/tag/v0.5.0) | 2026-07-04 | 输出复核、Claude Code、文件产物与配置改进 | [详情](docs/release-v0.5.0.md) |
| [pith v0.4.0](https://github.com/l-zhi/pith-wiki/releases/tag/v0.4.0) | 2026-06-23 | 桌面应用、定时任务、技能与敏感信息过滤 | [详情](docs/release-v0.4.0.md) |
| [pith v0.2.0](https://github.com/l-zhi/pith-wiki/releases/tag/v0.2.0) | 2026-06-06 | CLI 原文精确检索与 Markdown 渲染 | [详情](docs/release-v0.2.0.md) |
| [pith v0.2.0-beta.0](https://github.com/l-zhi/pith-wiki/releases/tag/v0.2.0-beta.0) | 2026-05-24 | 首个 npm CLI 公开测试版 | [详情](docs/release-v0.2.0-beta.0.md) |

## [Unreleased]

## CLI 历史开发记录

以下保留早期 CLI 的开发记录，不作为当前桌面端安装与发布说明。

## [0.3.0] - 2026-05-22

首个开源公开发布版（早期 CLI 形态）。

### 核心能力

- **多 provider 支持**。`providers` 配置表 + `activeProvider` 选择，支持 DeepSeek / Qwen DashScope / OpenAI / Moonshot Kimi / Zhipu GLM / OpenRouter / Groq / 本地 Ollama 等所有 OpenAI-compatible 服务。
- **`pith-wiki doctor`**：只读扫库诊断（坏 frontmatter / 孤儿链接 / 跨 collection 撞 id / 沙箱外 source 路径 / 悬空 `[[concept-id]]` 标注）。
- **持久化 ingest 队列**：崩溃恢复、跨进程锁、指数退避、独立 job 日志。
- **目录监听 watcher**：监听笔记目录（如 Obsidian vault / inbox）自动入队并脱水整理。
- **文件转换器子系统**：支持 `.md` / `.txt` / `.pdf` / `.docx` / `.html` / `.eml` 及转换 sidecar 缓存。
- **CJK bigram tokenization & 持久化 link index**：纯本地中文分词检索与链接展开，不依赖向量数据库。
- **安全与沙箱**：`read_file` / `write_file` / `list_dir` 沙箱路径校验与审批机制（详见 [docs/security-model.md](docs/security-model.md)）。

[Unreleased]: https://github.com/l-zhi/pith-wiki/compare/v0.9.0...HEAD
[0.3.0]: https://github.com/l-zhi/pith-wiki/tree/v0.3.0
