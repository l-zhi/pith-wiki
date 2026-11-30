# 桌面更新与安装准备

当前接通 P7-02：设置中的“关于与更新”显示实际应用版本，用户手动检查后再决定下载。状态来自 main 进程，切走页面不会中断下载，重新打开能继续查看。检查失败、下载失败、校验失败、取消及重试都有明确状态；无账号依赖。

P7-03 的安装编排现已接通：下载完成后显式“备份并重启安装”，依次执行忙碌检查、停止写入、备份校验、安装包复核、原生暂存与干净退出，再调用系统安装。签名发行包的真实 N→N+1 验收仍未完成，不能据此称整个升级交付完成。

## 发布与运行配置

- 使用固定版本 `electron-updater@6.8.12`（v26 维护线），复用 `desktop/package.json` 的 GitHub 发布配置 `l-zhi/pith-wiki`。应用使用打包生成的 `app-update.yml`，renderer 不能提供更新 URL、文件路径或凭据。
- 只有 macOS packaged 应用且带签名发布配置中的 `pithReleaseChannel: stable` 标记才启用检查。开发模式、其他平台和普通未启用更新的构建明确显示不可用。该标记用于区分构建渠道，**不是签名或公证验证本身**。
- `autoDownload=false`、`autoInstallOnAppQuit=false`、`allowPrerelease=false`、`allowDowngrade=false`。应用启动/打开设置不自动发起检查，检查不下载，下载不安装。当前 MacUpdater 在关闭自动安装时不启动原生 Squirrel 的下载/暂存。
- 原有签名发布脚本、架构检查、公证及 Gatekeeper 验证保留。发布配置仍生成 macOS ZIP 和 DMG；自动更新所需元数据由 electron-builder 生成。

## 实现边界

`desktop/src/main/appUpdates.ts` 是现有 updater 的一个临时状态持有者，复用 SDK 自带版本比较、下载、缓存和校验；不另建更新数据库或下载器。重复点击不重入检查/下载，下载阶段不能更换候选版本，已下载状态不会被再次检查冲掉。

只以对应 Promise 的完成结果改变终态，迟到的通用成功事件不能冒充本次操作完成。取消使用 SDK CancellationToken，收到终态前保持正在停止；取消后的迟到成功不变成“已下载”。应用退出取消活动下载，并停止向 renderer 推送迟到状态。

独立主进程 IPC 只接受当前应用窗口主 frame 的 status/check/download/cancel/install/exit；renderer 不能传更新源、版本或安装路径。安装准备由 main 通过专用请求联系 Engine，内部回执不转发 renderer。界面只接收有序状态、有限长度纯文本说明和可定位的备份目录，不接收缓存路径、服务响应错误原文或网络凭据；监听器卸载时移除。

SDK 对下载文件做发布元数据中的 SHA-512 校验。固定版本 SDK 的同进程缓存命中只检查文件是否存在，因此安装前额外流式计算文件 SHA-512，与本次检查时保留的发布元数据比对，拒绝被改动或替换为符号链接的文件。该检查不另建下载缓存，也不能替代原生签名/公证或可信发布来源验证。

## 升级前停止写入与备份

Engine 升级准备合同已经接入更新页面：

- 主进程专用 `app.prepareUpdate` 在已接收的请求、活动对话、运行中任务存在时返回 busy，不中断这些工作。准备进入独占请求门后，停止并等待执行器、监听、会话与索引写入结束，再复用现有备份实现复制并校验。
- 备份成功后保持 Engine 停止、队列执行锁和变更锁持有，拒绝新的普通 IPC。重复的 operationId/目标版本/备份路径只返回原凭据，不重复备份。`app.updateStatus` 可在停止状态查询；凭据只在内存中，不新增任务数据库。
- 明确恢复时先释放准备阶段的队列锁，再启动一次服务；profile 的桌面进程锁继续持有。备份失败或取消且清理成功时恢复当前版本；停止写入或释放资源无法确认时阻止继续写入，不冒险启动第二个执行器。已有文件和备份不清理。
- 退出时释放准备阶段持有的锁，不恢复执行器；释放给退出使用的凭据不能再次恢复。renderer 的普通 bridge 拒绝 prepare/resume/status/shutdown，不能自行获取升级生命周期控制权。
- 正式安装版在创建窗口或 Engine 前取得 Electron 单实例锁。第二个进程退出并唤起已有窗口；退出过程中不重新唤起。开发模式不占正式版锁，默认沿用独立开发目录。
- 开发版与安装版的普通 Engine 均取得 profile 进程锁，避免同一资料目录的另一实例绕过队列锁写入会话或设置。此占用在配置替换和升级准备期间保持，应用干净关闭后才释放；严格只读副本窗口不使用正常写入服务。

这里的锁只约束使用相同应用实例/队列协议的参与者，不能阻止外部编辑器或旧工具直接改文件。备份仍执行原有源文件一致性与副本校验；单实例替身测试也不等于签名应用的安装态验证。

## 安装与恢复行为

- 备份位于 Electron `userData/upgrade-backups/<目标版本>-<唯一请求>/`，每次尝试独立目录，不覆盖旧备份。仍要求目录位于所有备份来源之外；自定义库把该目录也包括在来源内时拒绝安装准备，不能悄悄遗漏来源。
- 原文或缓存已缺失等已记录问题会进入备份审阅，显示问题与备份位置。用户可取消并恢复当前服务，或明确保留缺失记录并继续。不能把已有原文失联变成删除/重做旧 Wiki 的理由；复制/校验失败本身不能通过这个确认绕过。
- 进入原生暂存前可取消；必须等 Engine 返回并确认已恢复，才重新开放操作。准备失败也需普通 Engine 请求证明服务可用。备份/副本验证耗时超时或响应未知不冒充取消成功。
- 原生暂存使用 Electron `autoUpdater.checkForUpdates()` 读取固定 SDK 已配置的本地代理，不调用 SDK 会注册迟到自动退出回调的 `MacUpdater.quitAndInstall()`。收到本次原生 `update-downloaded` 后，必须取得 Engine 干净关闭回执，再调用 Electron 原生 `quitAndInstall()`。没有干净回执则不调用。
- 暂存开始后无法可靠撤销。错误、超时或 Engine 退出都进入恢复状态，保持新操作关闭，不自动恢复写入或重启 Engine。迟到成功不再触发安装；用户可退出重开。原生暂存成功的包可能在重新打开时应用，界面对此明确说明。安装交接后的原生错误也会进入恢复状态。
- 安装准备和恢复使用全局 modal，避免切换页面后继续操作冻结的库。只显示真实阶段，不宣称安装成功；实际成功由重新启动后的版本和安装态验收确认。
- 准备取消并确认服务恢复后，模态框显式关闭，键盘焦点返回设置中的安装按钮。准备／备份审阅／恢复期间 Escape 不绕过冻结状态；恢复状态仅提供明确退出，不自动恢复写入。

**P7-03 仍未完成：**还需验证签名/公证、原生系统安装、N→N+1 启动与旧数据对账、版本兼容及安装失败后的实际恢复。当前自动测试不包含这些系统行为。未新增升级数据库，不自动恢复备份覆盖新版产生的数据。

无签名证书与真实发行包的测试不计为签名升级验收。发布仍是单独的最终动作，当前工作不创建 release、不上传安装包、不安装或替换用户应用。

## 验证入口

- `desktop/tests/appUpdates.test.ts`：不可用构建零网络、显式下载、重复点击、迟到事件、错误收敛、截断版本说明、取消/重试、退出。
- `desktop/tests/appUpdatesTransport.test.ts`：已安装 SDK 的真实 provider/HTTP/缓存/SHA-512 流程，loopback HTTP 服务、临时目录；包含坏包、下载中取消、重新创建 SDK 后的缓存校验及禁止降级。另以实际 MacUpdater 和替身原生接口验证下载不启动系统安装；不代表原生签名安装已验证。
- `desktop/tests/mainLifecycle.test.ts`：主 frame 限制、拒绝未知安装动作、保持已有退出收尾链路。
- `desktop/tests/installUpdate.test.ts`：准备/校验/暂存/关闭顺序，取消、失败恢复、超时、退出、迟到事件和真实文件哈希验证。
- `desktop/tests/installWiring.test.ts`：main 专用回执、备份路径、renderer 门禁、Engine 退出不自动重启、恢复后重新开放操作。
- SDK 传输测试另连接实际 MacUpdater 缓存、本地认证代理与安装编排；原生接口和 Engine 回执为替身，不代表系统安装通过。
- `desktop/tests/maintenance.test.ts`、`requestLifecycle.test.ts`、`bootstrapLifecycle.test.ts`：备份期间保持锁、重复准备、忙碌延期、冻结请求、取消/失败恢复、恢复失败、退出释放与旧 Wiki 字节不变；使用隔离目录和真实 Engine IPC，模型及后台执行器为替身。
- `desktop/tests/mainLifecycle.test.ts` 另验证正式版单实例失败不启动 Engine，以及二次启动唤起既有窗口；不启动本机已安装应用。
- `node scripts/smoke-upgrade.mjs` 在合成旧 profile 上运行构建后的真实 Engine／worker／watcher：准备更新备份、重复请求复用、冻结期拒绝创建会话／Wiki、恢复后重新启用 worker，以及再次准备后直接关闭均通过。两次启动保留新建本地数据和旧资料字节，模型调用为零。此入口不调用原生暂存或安装，不能代替签名 N→N+1 验收。
- `tests/macos-release.test.ts`：原有签名发布配置和发布前验证合同。
- `node scripts/smoke-recovery.mjs --desktop` 包含 `updates-native.ts`：先走未修改的主进程入口验证开发版限制及未知动作拒绝，再以真实 AppUpdates 和隔离驱动／安装替身验证正式 renderer/preload 的检查、无更新、错误重试、下载进度、取消、坏包、显式安装准备、备份审阅、服务恢复前保持模态、焦点返回和恢复态显式退出。合成旧资料和副本字节不变；此界面检查不访问发布服务器、不暂存安装包、不替换应用。真实 SDK 下载另由传输测试承担，签名安装仍未验收。

官方依据：[electron-builder v26 更新说明](https://www.electron.build/v26/docs/features/auto-update/)。具体原生暂存行为另核对本地固定版本 `desktop/node_modules/electron-updater/out/MacUpdater.js`，不根据新版文档猜测旧版 API。

原生更新的退出与下次启动应用规则见 [Electron autoUpdater](https://www.electronjs.org/docs/latest/api/auto-updater)。本实现只使用安装的 Electron 33 已提供的 API；不依赖最新版本新增的更新格式。
