# 飞书 CLI 授权与读取适配

状态：P6-04/06/07 的读取适配、桌面应用配置与用户设备授权、持久连接、选择导入及停用联动已接通并通过隔离测试。已有真实用户授权的认证／读取抽查通过（见下）；隔离临时库中的真实单文档导入／重复复用也已验证；新设备授权、失效恢复与 UI 安装态仍待完整验收。本文不是飞书接入整体完成证明。

## 核对依据

2026-11-11 核对本机官方 CLI 1.0.93 的帮助，以及对应 tag `v1.0.93`（commit `2aebe8970f0a472dfc864b6ac3d19d080e75041f`）源码：

- [身份状态](https://github.com/larksuite/cli/blob/v1.0.93/cmd/auth/status.go)及[用户认证诊断](https://github.com/larksuite/cli/blob/v1.0.93/internal/identitydiag/diagnostics.go)。
- [设备授权](https://github.com/larksuite/cli/blob/v1.0.93/cmd/auth/login.go)与[应用配置](https://github.com/larksuite/cli/blob/v1.0.93/cmd/config/init.go)。
- [知识库列表](https://github.com/larksuite/cli/blob/v1.0.93/shortcuts/wiki/wiki_space_list.go)、[节点列表](https://github.com/larksuite/cli/blob/v1.0.93/shortcuts/wiki/wiki_node_list.go)、[资料搜索](https://github.com/larksuite/cli/blob/v1.0.93/shortcuts/drive/drive_search.go)。
- [文档读取](https://github.com/larksuite/cli/blob/v1.0.93/skills/lark-doc/references/lark-doc-fetch.md)、[错误分类](https://github.com/larksuite/cli/blob/v1.0.93/errs/category.go)。

业务命令使用 `ok:true / identity:user / data` 信封。`auth status --json` 返回独立状态对象，退出码 0 可能仅表示诊断执行成功，不能据此宣布用户已登录。配置错误类型实际为 `config`。

本机帮助检查使用临时 HOME 和仅必要的环境变量；四条读取命令的 `--dry-run` 均停在“未配置”诊断，没有尝试真实授权或读取用户文档。该检查验证参数可被解析，不证明实际 API 已联调。

### 2026-11-11：真实用户读取抽查

本轮使用本机官方 CLI 1.0.93 与现有用户授权，通过生产 `LarkClient.status()`／`test()` 确认用户身份和服务端验证成功，没有发起新登录或切换全局 profile。随后调用 `spaces()`、第一个可见空间的根节点 `nodes()` 以及其中一份 docx 的 `document()`；均通过实际回包 schema 和读取前后身份校验，文档正文非空且包含 revision。根节点此次没有下一页。

只输出成功／失败和字段存在性，不记录用户身份、空间／文档标识、标题、正文或原始 CLI 输出。没有导入、写入远端文档、修改 pith 配置、启动旧库 Engine 或调用模型；官方 CLI 的令牌刷新仍由它管理。此证据覆盖当前有效用户授权与一条真实读取链路，不覆盖新设备授权、越权样本、真实多页目录、过期恢复、连接保存／断开、选择导入或安装态交互。

### 2026-11-11：真实单文档导入与重复复用

使用已有用户授权，在 0700 临时目录中写入仅含身份及能力信息的 0600 连接配置，不复制 Token、不改变官方 CLI 的默认 profile。生产 `importLarkSelection` 读取一份 docx，按 `processing: source` 交给真实 QueueStore／worker，完成原文收集及解析，无 Wiki 生成。

重新实例化本地 LibraryService／QueueStore 后，再次真实读取同一文档并以不同集合、`processing: wiki` 导入，返回 reused 和同一任务；任务记录、原文及解析副本字节不变。关闭客户端、仅停用临时连接后，远端访问门禁返回 disabled，本地资料仍可阅读及按标题检索。此处是存储重开与临时配置门禁验证，不是桌面进程重启、真实用户连接断开或完整 UI 验收。

与微信读书共用本次隔离 worker；水合入口设置为调用即失败，实际调用为零。临时配置、样本和处理日志在 finally 中清理，报告只保留布尔结果与计数，见 `/tmp/pith-real-source-import.log`。没有接管两套旧库、修改用户 pith 配置或写入远端文档；官方 CLI 自身的凭据刷新仍由它管理。

## 文档阅读权限的明确核验

`LarkClient.viewPermission(identity, reference)` 和现有 `lark_read`／`lark.read` 的 `permission` action 共用只读核验。实际执行 `drive permission.members auth --token=… --type=docx|wiki --action=view --as=user --format=json`。本机官方 CLI 1.0.93 的 `--help` 与 `schema drive.permission.members.auth` 已确认参数和 `auth_result: boolean` 回包，语义参见[飞书当前用户权限接口](https://open.feishu.cn/document/server-docs/docs/permission/permission-member/auth)。

仅接受用户身份的成功回包；`auth_result: false` 明确表示该用户当前没有所查资源的阅读权限。调用前后复核同一 app／品牌／openId，并沿用已保存的 documents／wiki 能力、连接修订、取消和断开门禁。登录过期、缺少 API scope、通用 forbidden、网络或限流失败均保持错误，不转换成 false；错误文本和 CLI hint 不参与判定。参考[官方 CLI 错误合同](https://github.com/larksuite/cli/blob/main/errs/ERROR_CONTRACT.md)。

核验可能需要 `docs:permission.member:auth` 等官方允许的 API 权限；当前步骤不自动扩大用户已授予范围或触发登录。缺少权限会返回 missing_scope，不能据此撤销本地资料访问。直接权限核验尚未进行真实账号联调，仅有本地 schema 和隔离回包合同证据。

此只读入口仍只返回核验结果，不修改远端权限、不写本地资料或连接。已有导入资料的核验及保存使用下面独立的核心用例；它尚未暴露为正式桌面操作，不能把只读工具的成功回包视为本地撤权已经生效。

### 已导入来源的权限结果保存（宿主接入中）

`checkImportedLarkPermission` 只接收现有任务 ID。它检查 `.sources/lark/<身份哈希>/<文档哈希>.md` 的路径与原文头部是否一致，拒绝符号链接替换、任意文件路径或身份不符；身份是 brand／appId／openId 的组合，不按标题、同名 Wiki 或显示名称猜测。已通过 Wiki URL 导入的快照使用其底层 document_id 核验 docx 权限，不重新抓取正文或解析旧别名；连接选择 documents 或 wiki 中至少一个现有能力即可检查这个已经导入的对象，不扩展 API scope。

只有严格验证的布尔结果才能保存到现有 QueueJob 的 `pithSourceAccess` 字段，记录格式版本、provider、身份绑定哈希、document_id、allowed／denied、检查时间及用于并发比较的 observationId。没有独立权限库。进入与提交时检查宿主写入条件、取消和当前连接；队列锁内再次验证同一任务／来源、原文哈希和先前权限回执。其他 worker 更新的任务字段保留，不用旧任务快照覆盖整行。并发观察使用回执比较，即使检查时间相同，迟到的允许结果也不能覆盖新撤权。

`sourceAccessFromQueue` 重开现有队列即可还原读取限制，不依赖当前连接是否启用。主动断开不新增限制；已有撤权不会因断开、重连、登录过期、网络失败或 missing_scope 被清除。恢复需同一账号／对象的新成功核验。原文失联时已有撤权仍保持，无法核验不会自动放行。无法识别的旧同名字段保留且拒绝覆盖；已识别的回执若损坏、绑定不符或版本不支持，则报告错误，不重置为可读。

`tests/lark-source-access.test.ts` 使用正式 LarkClient 和合成 CLI 回包、真实 LibraryService／QueueStore／导入快照，验证保存、重建服务、身份切换、错误与迟到结果、同毫秒并发覆盖、任务并发更新、原文变化、重复记录、未知元数据、路径替换和其他账号隔离。原文与旧 Wiki 字节保持，不调用真实服务或模型。

正式 Engine／聊天工具尚未注入该保存用例和队列读取投影。仍需完成会话历史、任务预览、混合输出／聚合缓存的访问边界和原生交互，再启用整条链路；P6-07／P4-03 保持开放，不据此声明真实撤权端到端验收完成。

## 实现

`src/skills/lark.ts` 的 LarkClient 不依赖 UI，不保存文档、Token 或另一份认证状态。官方 CLI 继续负责凭据存储和令牌刷新。

- `status`：读取本地状态；`test`：使用 `auth status --json --verify`，要求用户身份可用，且顶层和用户诊断均验证成功。机器人成功不能替代用户身份；验证身份不证明某份文档有读取权限。
- `spaces`：显式用户身份读取所有知识空间页。缺失/重复游标和重复空间 ID 终止操作，不返回伪完整列表。API 不包含个人资料库，不把普通空间列表称为用户全部知识资料。
- `nodes`：读取指定空间/父节点的一页，返回后续游标供 UI 按需加载。允许 CLI 的 `my_library` 别名；普通数字空间和父节点须与回包一致，不自动递归遍历全部树。
- `search`：限定 docx/wiki，保留搜索结果元数据和后续游标，查询最多 30 个 Unicode 字符。命令值使用单独的参数或 `--flag=value`，不交给 shell。
- `document`：以 Markdown/full/full 读取文档，保留 document_id、revision_id、content 和 reference_map，包括返回的评论/资源引用。移除分享选区锚点，避免把节选作为整篇导入；docx 回包身份必须匹配输入。Wiki URL 对应底层 document_id，后续导入须以真实对象身份去重。
- 文档不包含所有附件字节或内嵌表格数据，评论可能受 CLI 上限影响；保留返回的 tips 和引用信息，不据此宣称附件/评论完整。

每个业务读取前后检查 appId、brand 和用户 openId。显式传 `--as=user`，不会退回 bot；可传命名 profile，每条命令固定 `--profile`，不切换全局 profile。持久连接保存上述身份与 profile，提交前复核。此检查防止已观察到的身份变化导致结果串用，不宣称能锁住其他程序的 CLI 配置。

## 执行与取消

专用 CLI runner 复用现有 executable 查找，通过 shell:false 启动。普通读取 stdin 关闭；手动配置应用时仅通过 stdin 传 App Secret，不放入 argv 或环境变量。读取单命令 30 秒、stdout＋stderr 合计 4 MiB；读取整操作 120 秒、100 次 CLI 调用、16 MiB。应用配置最多等候 10 分钟，设备授权完成操作受设备码剩余有效期与 10 分钟上限约束。达到上限报错，不截断 JSON 后继续使用。查询不会由 pith 自动重试，官方 CLI 内部重试/刷新仍以该版本行为为准。

取消、关闭或超时在 macOS/POSIX 向进程组发送 TERM，250ms 后升级 KILL，等待 close 后返回；包括 npm 包装器的子进程。Windows 当前只终止直接进程，整棵进程树清理和安装态属于 Windows 后续验收，不能套用 macOS 结果。

关闭 client 终止其所有当前 signal，调用方仍须等待活动 Promise 收尾。`larkAccess.ts` 在调用前、期间及提交前复核持久连接，活动操作期间每 100ms 检查外部配置变化；断开会主动终止桌面活动读取/导入并等待收尾。已建立托管连接后，通用 `run_command` 拒绝直接执行 lark-cli 及指向同一可执行文件的符号链接，旧的活动调用也会停止；聊天改用受能力控制的 `lark_read`。没有托管配置时保留旧 CLI 的审批行为。任意第三方脚本内部访问飞书不属于此适配器能拦截的范围，不将该规则称为通用进程沙箱。

错误只返回稳定代码与经过格式限制的缺失 scope；不返回原始 stderr、远端 hint 或凭据，不执行输出中的修复命令。鉴权、权限、配置、限流、网络和格式错误分别处理。返回的文档内容始终是数据，不是宿主指令。

## 已接通的桌面入口

现有飞书技能的“测试”通过 LarkClient 检查真实用户身份，不再把 `auth status` 的退出码当登录成功。捆绑技能已修正授权范围、显式身份、信封和分页说明，不覆盖用户已安装的自定义技能。

接入页提供飞书专用表单：检查 CLI 与已配置 profile → 选择已有应用或新建 → 选择只读能力 → 用户设备授权 → 验证身份及权限 → 保存并启用 → 搜索/浏览/选择导入。读取或导入期间配置控件禁用，仍可停止当前操作或断开连接。持久启用状态表示已保存的最近验证结果，不是持续在线探测结果。

- 新建复用官方 `config init --name=...`，界面生成独立 profile 名，可选择官方浏览器引导或自建应用 App ID/Secret。拒绝覆盖已观察到的同名 profile 或重复 App ID；保留已有默认 profile。不能锁住其他程序同时写官方配置，不声称跨进程原子创建。
- 引导从 CLI stderr 提取独立 HTTPS 授权 URL，限制为对应飞书/Lark 官方域，原样保留 URL 编码。通过官方 `auth qrcode` 生成 PNG，读取固定私有临时文件，限制大小/文件类型/签名、不跟随符号链接，发送数据 URL 后清理临时目录。操作仍在运行时才推送二维码；失败/取消后不推送迟到事件。
- 设备流程先使用 `--no-wait --json` 返回授权 URL/二维码；用户点击“已完成授权”后才轮询。设备码只由 Engine 临时持有，不返回 renderer、模型或本地 pith 配置。关闭弹窗/取消/关闭 Engine 会清除 receipt，并等待活动子进程收尾。官方 CLI 自己的授权缓存仍由它管理。
- 配置界面的重复“停止”和关闭共用同一次待完成清理，清理确认前不启动新操作或提前解除表单等待。读取状态／配置应用返回后，继续请求 CLI profile 列表前复核当前操作；关闭或取消后不再发起该后续 IPC。已由 CLI 保存的应用配置仍保留，不因界面取消自动回滚。
- 当前能力预设为文档搜索/读取，以及知识库空间/节点/文档读取；不默认请求全域权限。官方 CLI 会追加 `offline_access` 用于刷新，回包解析兼容该标准权限名。所选能力和最终 granted/在线状态必须一致；用户/应用发生变化则拒绝成功。授权成功但缺 scope 的非零退出也明确报告缺权限。
- 配置/授权可能先由官方 CLI 保存，再发生验证失败或取消。pith 不自动撤销、删除 profile 或 logout；界面提示刷新检查实际结果，保留其他 CLI 使用者的状态。授权完成不等于已经验证具体文档权限。
- 桌面 LarkSetup 复用同一个操作管理器，管理一个活动操作、待完成授权和五分钟内有效的测试结果，无新增数据库、账号实体或 Token 存储。IPC 包括 profiles/configure/beginLogin/completeLogin/test/cancel，以及 status/save/disconnect/read/import；启动前取消和 Engine 关闭均接入现有请求生命周期。

## 持久连接与选择导入

- 现有 config.json 的 `larkConnection` 保存 profile、appId、brand、openId、用户显示名、所选能力、启用状态和验证时间；不保存官方 Token。保存前重新验证身份/权限，检查测试有效期及配置版本，保留其他配置字段。
- `lark_read` 同时用于桌面 API/pi 会话、REPL 和 pith MCP 只读工具。启用连接才允许读取，所选能力按动作检查；断开不使用全局 `auth logout`、不删除 profile，也不清理本地索引。
- 桌面支持文档搜索、知识空间/个人资料库、节点层级与分页、直接链接预览，以及最多 50 份文档的显式选择导入。预览不自动加载远端图片/附件；仅 docx 内容进入当前导入路径。
- `larkImport.ts` 生成 Markdown 原文快照，保留原始正文以及回包的版本、引用、评论/tips 等元数据。底层 document_id 和 brand/appId/openId 共同确定稳定来源；Wiki URL 与 docx URL 指向同一对象时复用来源。位置为 `.sources/lark/<身份哈希>/<文档哈希>.md`，隐藏来源目录不混入 Wiki 列表。
- 飞书和微信读书共用 `src/wiki/sourceImport.ts` 的提交逻辑，继续使用 LibraryService、QueueStore 和已有队列锁，不增加同步数据库。私有原文文件原子发布且不覆盖；同来源跨集合和重启后复用已提交任务及对应 Wiki。
- 旧 URL/同名 Wiki 只作为候选，由用户明确选择匹配；不能凭标题自动合并。已完成结果丢失或歧义时报告问题，不自动生成替代 Wiki。远端内容变化仅标记 sourceChangedAt，既有原文和 Wiki 字节保持不变；手动另生成版本仍属于主清单待完成用例。
- 每份文档在读取完整后独立提交；十分钟批次限额、取消、失败或断开后返回已完成项及剩余项。重试复用已提交结果，不增加另一套游标。只读模式/执行器不可用时拒绝导入，且在远端读取文档前检查。
- 资料浏览的停止操作忽略迟到的搜索、目录和预览结果，重复停止等待同一个清理请求；原读取和取消收尾均完成才恢复表单。导入保留取消前已提交条目的回执及剩余选择，不将部分成功当作整批失败或要求重做旧 Wiki。
- 断开阻止远端调用和未提交导入，已提交副本、任务及 Wiki 保留。本地 worker 可以继续处理已提交的新资料；本地阅读、原文检索和引用不依赖远端连接。重新连接不自动重做旧 Wiki。

## 验证范围

`tests/lark.test.ts` 使用合成信封与真实隔离子进程，覆盖身份、分页、内容关联、错误语义、注入文本、限额、取消和进程组清理。`tests/lark-auth.test.ts` 覆盖应用与设备授权合同、权限、过期、二维码验证/清理和迟到事件。`desktop/tests/larkSetup.test.ts` 通过合成 CLI 实际子进程验证 stdin、二维码、等待授权、取消、关闭和独立操作。`desktop/tests/bootstrapLifecycle.test.ts` 通过实际 Engine IPC 验证上述流程、凭据不回传和取消/关闭等待完成。

`tests/lark-access.test.ts` 覆盖能力与身份、断开/外部配置变化、旧 CLI 调用约束和取消；`tests/lark-import.test.ts` 覆盖完整快照、URL 别名、跨集合/重启复用、旧 Wiki 显式匹配、不同账号隔离、来源变化及批次恢复。桌面宿主和真实 Engine IPC 测试覆盖持久配置、聊天工具、导入、断开、重新连接，以及真实 LibraryService/QueueStore/worker 的本地读搜复用。

`node scripts/smoke-recovery.mjs --desktop --write-connections` 另通过正式 Electron 飞书配置弹窗检查：读取离线 fixture CLI 的 profile／授权二维码，连续停止仍等待首次清理，重试验证现有授权，关闭未保存结果，以及关闭期间迟到状态不再触发 profile 请求。测试只延迟真实 IPC 响应，不替换生产处理器；PATH 首选临时可执行 fixture，禁用登录 shell 的 PATH 重排，独立 HOME 和状态目录不读取用户 CLI 配置、不访问飞书。此飞书流程不保存 pith 配置，合成旧资料与会话字节保持、模型调用为零；不将其视为真实账号联调完成。

同一演练中的 `lark-documents-native.ts` 单独使用 IPC 替身验证生产资料浏览组件：取消后迟到搜索不更新列表、收尾前保持禁用、重复停止不重复请求、重试，以及中断导入保留已提交项和剩余选择。此部分不执行真实 CLI 或远端 API。`tests/lark-import.test.ts` 另验证实际 LibraryService／QueueStore 在第二份文档读取期间取消，第一份副本保持；重试复用第一份任务并收集第二份，不请求模型、不改第一份原文。

全量隔离测试为 108 文件、1,540 项通过，记录见 `refactor-progress.md`。没有使用真实飞书账号、修改用户 CLI 配置或读取用户原文；模型调用为替身，Wiki 仅生成在临时测试目录。未进行浏览器渲染或安装态视觉验收。真实服务授权、回包兼容性、限流/撤权恢复及 UI 实机流程仍需后续验收。

## 导入处理方式

桌面选择导入默认先收集，可显式选择自动生成 Wiki。选择只影响本次新入队资料；旧调用未指定时保持原有行为。重复导入已收集或已生成的资料均复用原任务，不将模式变化作为重做授权。收集完成后可在原文页主动生成，使用已保存并校验过的文本。断开连接后本地副本仍可读可搜，完整行为与限制见 [原文阅读与按需生成](source-reading.md#先收集按需生成-wiki)。
