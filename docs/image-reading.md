# 图片原文与本地文字识别

桌面端在 macOS 13+ 使用随应用打包的 Apple Vision 适配器识别 PNG/JPEG，复用现有 ConverterRegistry、QueueStore、LibraryService 和 `.cache` 文件。没有新增资料数据库、OCR 服务进程或云端图片 API。

## 处理顺序

1. 新图片进入现有队列，入队只表示待处理。先查询已有 Wiki；同一来源已有 Wiki 时直接复用，不打开图片、不重做 OCR。
2. macOS 队列先检查系统文件元数据；等待下载/下载中的原件不读取正文。可读后通过原生子进程协调读取完整字节，图片限制 64 MiB，检查常规文件和读取前后的身份、大小与修改时间；拒绝空文件、链接、目录和变化中的文件。
3. 本地 helper 检查 PNG 分块/CRC/结束块或 JPEG 首尾标记，再用 ImageIO 解码。仅支持 PNG/JPEG 单图，单边最多 20,000 像素、总计最多 40,000,000 像素。不能仅凭扩展名、下载事件或解码成功判断完整性：ImageIO 实测会容忍截断文件，因此另加容器校验。
4. 校验通过后，将原图以内容哈希文件名保存在对应集合/子目录的 `.cache`，原子发布并登记 `originalSource` 回执；不覆盖既有副本，不修改外部原件。复制/回执失败时不开始 OCR。
5. helper 本地识别文字，返回文字、置信度、归一化坐标、图像尺寸/方向、语言和 Vision revision。优先支持简体、繁体与英文，并使用系统支持的语言集合。空识别结果明确失败，原图保留，不生成空 Wiki。
6. 识别文本沿用现有文本 sidecar、内容哈希与解析回执，保存转换器名称/版本。“先收集”到此完成；用户主动生成 Wiki 时只使用已核验的保留文本，不重做 OCR、不读取已经变化或丢失的外部图片。自动生成模式使用同一文本链路。

识别文字可通过既有集合、全局搜索和聊天精确搜索查找。阅读页提供“打开保留原图”，仅在 Wiki 根目录内的副本路径、类型与哈希校验通过时返回该入口。来源位置仍记录原始路径；原件丢失不影响保留文本或原图。已有 Wiki 与新图原文分开表示，不伪造完成状态。

## 取消与恢复

- helper 使用固定绝对路径、无 shell、最小环境及 stdin 字节输入；不继承模型密钥，不把图片传入命令参数或日志。输出限 8 MiB、每次操作限 60 秒，取消/超时终止子进程并等待退出，不接收迟到结果。
- 验证期间取消不发布原图回执；识别期间取消保留已登记原图，但不提交迟到文本；Wiki 期间取消沿用现有晚到结果保护。
- OCR 失败后明确重试从 hash 校验过的原图副本继续，外部原件删除不影响重试。副本损坏、丢失或越界时失败，不能悄悄换用其他图片。已经完成的来源不会因重复监听或重启重新识别。
- 崩溃恢复沿用队列对账：有可验证文本回执可确认收集完成；仅有原图或没有确定结果则进入需核对。副本发布后、回执提交前的中断不会删除副本；再次处理相同字节可以复用。没有声称所有中断都能无人值守完成。

## 构建与边界

`cd desktop && npm run build` 在 macOS 构建 arm64+x86_64 通用 helper；开发机需要 Xcode Command Line Tools，安装后的用户不需要编译器。打包通过 mac.extraResources 包含 helper，分发签名配置包含该二进制。Main 根据安装态/开发态给 Engine 传递应用自有路径，覆盖外部同名环境变量。Windows 保持旧资料和已保存 OCR 文本的读取，本批不提供 Windows OCR。

验证命令：`cd desktop && npm run test:ocr:native`。该测试在临时目录生成中文/英文 PNG/JPEG，执行真实 Vision，检查截断文件、检索和原件丢失后的显式 Wiki 生成；整理模型使用替身。常规测试覆盖子进程失败、超时、取消、结果预算、原图保存与恢复。普通全量测试默认跳过原生测试，macOS 验收需显式运行。

## iCloud 可用性门禁

同一原生组件新增元数据模式，使用 Foundation 的 `URLResourceValues` 查询文件可用性，供桌面队列的 PNG/JPEG 和其他原文共用。路径通过有界 stdin JSON 传递；无 shell、无密钥环境，检查限 15 秒、返回限 16 KiB，取消与超时等待子进程退出。普通文件可直接继续；iCloud 文件只有 `current` 且没有正在下载时进入读取，`downloaded` 表示旧的本地副本，不直接按最新原文处理。

查询使用 `NSFileCoordinator` 的 `immediatelyAvailableMetadataOnly`，在协调回调内调用 promised-item 元数据接口，避免以普通内容读取来探测尚未下载的文件。协调过程中返回不同位置时拒绝继续；文件可读性仍在真正读字节时检查。

### 协调读取完整原文

元数据检查通过并不保证下一刻文件仍在本地。桌面队列的外部原文读取已移入同一原生组件的短时子进程，使用完整的 `NSFileCoordinator` 内容读取；`withoutChanges` 避免要求其他文件呈现器先保存未保存的编辑。子进程内重新检查云状态，只有准备好时才读取字节；协调若因系统下载或其他进程占用而等待，不会阻塞 Engine 事件循环。

- 图片最多 64 MiB，其他外部原文最多 256 MiB。超限或空文件明确返回需核对，不截断后冒充完整原文。CLI 和已保留副本继续沿用原有读取合同。
- 不跟随叶子符号链接，不读取目录/FIFO 等非常规文件；核对协调前、打开后、读完后的设备/文件身份、大小、纳秒级修改与变更时间，以及原路径是否仍指向该文件。文件在本次读取中变化或被替换则不发布字节。
- 完整核验后才输出“长度头＋原始字节”，不写临时原文、不做 base64 扩张。父进程只接受正常退出且长度精确匹配的完整结果，检查头和总输出上限；错误、超时或取消时终止并等待子进程退出，不向后续解析暴露部分字节。
- 内容读取限 60 秒。读取时又变成等待/下载中则回到同一个等待任务；文件变化、不可读、协议错误或超时进入需核对，不消耗解析失败预算。取消后不保存迟到原图、文本或 Wiki。
- 已有 Wiki、显式版本快照、已保留原图和文本先走复用路径，不因为新增外部读取适配器而重新下载或重新整理。

实际原生测试覆盖 PNG/JPEG/含二进制字节的文本、非常规/失联/空/超限文件，以及另一个进程持有协调写锁时取消原生读取。并发普通写入压力场景只允许完整单版本字节或不可用结果。这些是本地协调与取消的证据；真实 iCloud 回收、弱网和重新下载仍需实机验收。

- 来源已入队后，系统未请求下载时调用 `startDownloadingUbiquitousItem`；请求成功仅表示等待，不冒充完成。目录预览仍不触发下载。
- 等待/下载中沿用原任务的 pending 状态、当前步骤及 `nextEarliestRunAt`，每 30 秒重新检查。轮询不消耗失败重试预算，也不累计展示的处理次数；有限 worker 保留等待任务后退出，桌面常驻 worker 继续检查。
- 元数据不可用、原件失联、访问失败或下载错误进入需核对，不读正文、不调用 OCR/模型。用户检查权限或在访达完成下载后，可明确重试。
- 暂停、继续、取消沿用队列操作。取消阻止 pith 后续读取与生成；已经交给 macOS 的下载请求不宣称可由 pith 撤销。
- 已有 Wiki、保留的原图/文本、显式版本快照均优先复用，不要求云端原件在线。等待状态持久化；检查期间崩溃仍沿用保守的中断对账，不能凭旧等待标记自动重放可能已进入模型的任务。

### 占位文件发现

macOS 的扫描、预览和实时监听共用一个只读占位解析函数。`.名称.icloud` 仅作为候选提示；只有系统对对应逻辑 URL 的 promised-item 元数据确认“iCloud 普通文件”后，才以原始名称登记。普通本地同名隐藏文件不能凭后缀入库，其他隐藏文件/目录和符号链接仍排除。CLI 与没有平台适配器的宿主不猜测占位身份。

- 元数据请求显式禁止下载；只有后续队列处理阶段才允许发出系统下载请求。无法核实元数据时预览/扫描明确失败，不把未知情况统计成成功。
- 用户 ignore 同时作用于占位文件名与逻辑原名，包含目录、大括号和字符组。类型、递归范围、集合与子目录按逻辑原文计算。
- 缺失文件以已存在父目录的真实路径规范化身份。占位与下载后的文件、选择根目录的别名、集合变更均复用同一任务；预览也不重复计数。旧 Wiki 原文暂时缺失时仍按相同身份优先复用，不为了确认已有内容而下载原件。
- 实时事件串行核实元数据，停止监听会取消并等待检查退出；关闭后禁止迟到入队。占位元数据变化仅用于发现，不冒充“原文已更新”；实际原文 change 才走既有更新提示。初次扫描核实完成后才批量登记，中途失败或取消不提交半份队列。

验证覆盖真实本地文件元数据、失联/目录/符号链接拒绝、普通 `.icloud` 文件拒绝、协调内容读取与取消、子进程边界、真实 chokidar 事件、预览与去重，以及模拟云状态下的队列等待→下载中→继续、重启、暂停与取消。**真实 iCloud 账号、占位文件与下载联调未验收**；模拟“已核实”适配器验证的是采集编排，不证明真实云账号可访问。内容读取已隔离到可取消子进程，系统回收/重新下载的实机行为仍需验证，不能将本地测试称为完整云采集交付。

尚未完成：真实云目录实机授权/占位发现/下载验收，OCR 的阅读页坐标高亮和页段引用，扫描 PDF 的 OCR，Windows 图片解析，以及签名/公证后的安装态验收。本批不提供像素脱敏或多模态上传。

实现依据：[Apple Vision 文字识别](https://developer.apple.com/documentation/vision/recognizing-text-in-images)、[VNRecognizeTextRequest](https://developer.apple.com/documentation/vision/vnrecognizetextrequest)。语言支持由运行时查询，实际效果以识别结果为准。

文件状态依据：[Apple URLResourceValues](https://developer.apple.com/documentation/foundation/urlresourcevalues/isubiquitousitem)、[iCloud 下载状态定义](https://developer.apple.com/documentation/foundation/urlubiquitousitemdownloadingstatus)。

占位元数据依据：[Apple promised-item 接口使用条件](https://developer.apple.com/documentation/foundation/url/promiseditemresourcevalues%28forkeys%3A%29)、[只读元数据协调与下载边界](https://developer.apple.com/library/archive/documentation/FileManagement/Conceptual/DocumentPickerProgrammingGuide/CreatinganOutstandingUserExperience/CreatinganOutstandingUserExperience.html)。

内容协调依据：[Apple 协调读取与可能等待下载的行为](https://developer.apple.com/documentation/foundation/nsfilecoordinator/coordinate%28readingitemat%3Aoptions%3Aerror%3Abyaccessor%3A%29)、[withoutChanges 选项](https://developer.apple.com/documentation/foundation/nsfilecoordinator/readingoptions/withoutchanges)。
