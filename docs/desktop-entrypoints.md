# 桌面入口与旧路线退役

日期：2026-11-11。当前仓库的用户入口为 Electron 桌面端；根 `npm run dev`/`npm start` 分别转发桌面开发/构建预览。已有发布版本和用户数据没有执行卸载或清理。

## 应用名称与开发启动

应用在 Dock、窗口及左上角品牌区显示为 **Pith**。打包名称由 `desktop/package.json` 的 `build.productName` 提供，应用 ID 保持不变。

macOS 的开发／预览入口使用 `desktop/scripts/desktop-launch.mjs`：将当前 Electron 运行包复制到项目 `.cache` 中的独立 `Pith.app`，设置应用包名称与品牌图标并重新进行本机临时签名，再由 electron-vite 启动。缓存随 Electron 版本、路径和图标变化更新；不修改依赖中的原始 Electron，也不替换正在运行的应用包。直接绕过此入口运行 electron-vite 仍可能显示 Electron。其他平台沿用原启动方式；显式 `ELECTRON_EXEC_PATH` 始终优先。

运行时名称变化保留已有 Electron 用户数据目录，资料库仍遵循 `PITH_WIKI_HOME` 和原配置；开发库隔离规则不变。名称及原生图标需要退出后通过 `npm run dev` 或 `npm start` 重新启动才能加载，不自动中断正在执行的任务。开发运行包是本机临时签名，不替代正式发行包的签名、公证与安装验收。

## 保留的能力

| 能力 | 当前实现 |
| --- | --- |
| API 对话、工具调用、历史恢复 | `desktop/src/engine/piCoreAgent.ts`、`sessionManager.ts`、`sessionStore.ts` |
| 资料阅读、检索、版本、导出 | 现有 `src/wiki` 与工具服务 |
| 任务概览和控制 | `taskDashboard.ts` 读取现有队列；`src/wiki/queue/control.ts` 修改同一状态 |
| 技能安装、Git/内置技能、依赖检查 | `src/skills/install.ts`，桌面技能页使用同一核心 |
| 飞书等业务 CLI | `run_command`、`commandEnvironment`、桌面 `cliEnvironment`；路径、权限和超时继续保留 |
| 独立只读 MCP server | `bin/pith-mcp.ts`，编译为 `dist/bin/pith-mcp.js` |
| 历史 Wiki、会话、终端日志和配置 | 原位保留；旧 provider 记录只读兼容，不启动聊天 CLI |

## 移除的重复路径

删除 `src/cli` 终端界面、交互 init、slash/子命令入口、终端格式化/日志写入器，以及 Claude Code、Codex、pi CLI 的聊天进程适配、MCP 桥接和专用错误层。没有迁出已经无人使用的旧辅助代码来维持重复实现。

旧 `dashboard.data` 查询仍在前端触发，但其结果已无界面读取，且使用旧库存统计口径。本批移除请求、DTO 和旧扫描实现；当前仪表盘直接使用队列概览与任务列表。

设置保存保留已有 CLI provider 的原始记录，不回填 binary、不迁移令牌、不添加新聊天 CLI。切换到旧 CLI 或用 API 字段覆盖其名称会被拒绝；API 服务使用新名称配置。即使设置请求省略隐藏的旧记录，旧记录仍保留。

设置页仅显示 API 模型字段，旧 CLI 模型目录、默认值、推理强度和回复详细程度的不可达分支已移除；不因此清除旧配置字段。Wiki 整理模型说明按当前 API 路线展示；精简设置不再提供语气／审稿编辑器，已有 SOUL 文件与配置继续兼容。模型列表和短请求测试已通过正式界面／Engine 与本地 HTTP 服务验证，见[渠道诊断](provider-diagnostics.md)；真实账号联调与模型质量仍待验收，保存配置不等同于测试连接。

旧 `src/llm/agent.ts` 循环已物理移除。安全、来源工具、scope、snapshot 与调用上限合同由真实 pi 循环回归覆盖；共享系统提示保留在 `src/llm/systemPrompt.ts`。工具上限提醒只投影到当前请求，不改历史；总结入库快照保留对话和工具调用参数，省略原始工具返回及推理文本。真实服务与安装态验收仍单独记录。

## 构建与验证

根构建只清理仓库的生成目录 `dist/` 后运行 TypeScript，防止删除源文件后旧 JS 留在包中；不清理用户资料。根包的可执行入口改为 `pith-mcp`，不修改已有 npm 发布物。

`scripts/smoke-mcp.mjs` 对编译产物或指定的已安装包运行真实 MCP 客户端，验证版本、工具目录、旧文档读取、字节保护及旧终端/委托/旧循环产物缺席。测试用临时 profile，没有模型密钥。CI 使用该检查取代旧 CLI `--help`。

`npm run release:check` 检查核心与桌面类型、测试、核心构建，再将 tarball 安装到临时目录并运行 MCP smoke；不发布或全局安装。桌面签名、公证和更新升级验收仍是独立任务。

与退役产品绑定的专用测试随实现移除；核心权限、队列状态保护、技能安装、源文件保护和 API＋pi 测试继续保留。队列入口用例改为直接验证核心控制和仪表盘读取，不能以删除旧终端测试代替新版行为验证。


聊天中的 `wiki_queue_add` 使用同一持久队列：只读配置或已经取消的调用在创建目录／修改任务前拒绝。`force` 仅用于重试失败文件任务，不授权重新生成已有 Wiki；旧任务的该字段也不被后台执行器视为重做许可。处理由打开的桌面应用及其后台处理设置控制，进度在仪表盘或 `wiki_queue_status` 中查看，不再提示运行已退役的终端命令。手动新版本使用阅读页的独立预览与提交入口。
