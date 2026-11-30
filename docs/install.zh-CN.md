# 从源码运行 pith

当前分支处于桌面重构阶段。macOS 是完整验收目标；真实服务和安装态升级的进度见 [执行清单](refactor-execution-todo.md)，不将旧版本安装说明当作本次验收证据。

## 安装依赖

需要 Node 20+、npm；macOS 的原生 OCR 构建还需要 Xcode Command Line Tools。

```bash
npm ci
npm ci --prefix desktop
```

## 隔离开发资料

在开发终端中设置一个专门的 profile 路径，例如：

```bash
export PITH_WIKI_HOME="$PWD/.pith-dev-profile"
npm run dev
```

该路径应放在 Git 忽略范围内。使用设置页配置 API 服务，或编辑该 profile 的 `config.json`；密钥只写本地配置，不提交到仓库。没有 `.env` 文件。

同一个 profile 同时只运行一个新版桌面引擎，开发版也遵守此限制。看到“无法独占资料目录”时，先关闭使用该目录的另一个实例；不要手动移除运行中实例的锁。不同 profile 可独立运行，但不要将它们配置到相同的可写资料路径。

未配置模型时可以选择“先浏览本地资料”，直接阅读和搜索已有 Wiki；空库会进入资料空状态。应用记住这个界面选择，之后可从设置添加模型。跳过配置不会保存凭据、创建聊天会话或调用模型，也不会将模型标为已连接；对话与生成 Wiki 仍需要有效的模型配置。

首启配置使用原生模态弹窗，Tab 保持在配置控件内；未在保存时按 Esc 等同于“先浏览本地资料”，未保存的配置不提交。全局搜索和查看原文可用 Enter 打开、Esc 关闭，关闭后焦点返回入口。配置较长时在卡片内部滚动，适配最小支持窗口。

根目录的 `dev` 会调用桌面端开发命令。构建并启动：

```bash
npm run build --prefix desktop
npm start
```

普通聊天走 API＋pi。旧 CLI 配置保留读取，不能作为新的聊天后端。历史会话选择 API 后继续；原消息和历史模型字段不覆盖。

## 验证

```bash
npm test
npm run typecheck
npm run typecheck --prefix desktop
npm run build
npm run build --prefix desktop
node scripts/smoke-mcp.mjs
node scripts/smoke-upgrade.mjs
node scripts/smoke-recovery.mjs --desktop
```

macOS 可执行 `PITH_NATIVE_OCR_TEST=1 npm test`，验证原生 OCR。MCP smoke 使用自动清理的临时 profile，检查初始化、工具目录、旧文档读取及字节保护，不需要模型密钥。

`smoke-upgrade.mjs` 使用临时旧格式资料和构建后的真实 Engine，开启队列与文件监听，验证旧 force／中断任务复用、新建本地文档／会话／定时规则、重启及前后备份。旧 Wiki、原文缓存、输出、历史会话和配置按完整字节比较，模型地址为本机计数器且必须零调用。该演练没有发送聊天轮次，不验证真实模型回答或签名安装升级。

`--desktop` 演练需要桌面环境，使用临时合成 profile 启动真实主进程、正式界面及独立副本窗口，核对第二个 Engine 无法接管同一 profile、无密钥阅读／搜索、界面偏好、双窗口路由、退出和释放运行锁；模型地址指向本机请求计数器，验收要求零调用。不打开设计原型、不截图、不使用真实资料或凭据。

## 原有资料与接入

切换真实旧库前先参考 [备份恢复](backup-recovery.md)，停止旧实例写入、完成备份并在副本核对，再由新版接管原目录。开发 profile 为主，正式 profile 独立保留；副本用于核对和恢复，不直接作为新的可写库。原 Wiki 不因升级、索引或扫描重新生成；原文变化只提示，另生成版本需要明确操作。本轮没有资料删除入口。

真实接入分别参考 [MCP](mcp-client.md)、[飞书](lark-client.md)、[微信读书](weread-client.md)。断开连接只停止远端调用/导入，已导入本地副本保留。应用完全退出时不执行定时任务。

## 独立 MCP 服务端

```bash
node dist/bin/pith-mcp.js
```

把此命令及 `PITH_WIKI_HOME` 配置给 MCP 客户端，stdout 用于协议。它不会启动聊天模型。旧 `pith-wiki` 终端产品已从本分支移除；不会卸载机器上已安装的历史 npm 版本或删除旧会话/终端历史。
