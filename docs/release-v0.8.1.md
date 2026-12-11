# Pith v0.8.1

Pith v0.8.1 强化了桌面端链接与导航安全边界，优化了未登录状态下侧栏「技能与接入」「定时任务」的可见性与登录引导体验，修正了 Windows / Linux 标题栏布局问题，并同步更新了项目文档与快速上手指南。

## 主要更新

- **外链与窗口导航安全守卫**：
  - Electron 主进程拦截应用页面以外的窗口内导航（`will-navigate`），新窗口打开仅允许 `http:` / `https:` 协议交给系统浏览器；
  - `os.openSource` 与 `os.revealSource` 拒绝非 `http(s)` 的任意 URI scheme（保留常规本地路径与 Windows 盘符路径）；
  - Wiki 阅读器与聊天界面统一使用安全链接组件，防止 Markdown 链接在应用窗口内直接跳转。
- **侧栏常驻展示「技能与接入」与「定时任务」＋ 登录引导弹窗**：
  - 未登录或会话过期时，侧栏继续展示「技能与接入」与「定时任务」（带锁定标识），让新用户一眼可见完整能力；
  - 点击未解锁项时弹出登录引导模态框，可直接在弹窗内完成六位邮箱验证码登录，验证通过后自动进入对应页面；本地资料阅读、检索、图谱、仪表盘和对话仍可离线使用。
- **Windows / Linux 窗口壳适配**：
  - `titleBarStyle: 'hiddenInset'` 与侧栏左侧 84px 红绿灯留白仅在 macOS 生效，Windows 与 Linux 恢复原生标题栏与正常侧栏边距；文件管理器右键文案按平台区分 Finder / 文件管理器。
- **稳定性与文档更新**：
  - 修复 macOS CI 上目录监听轮询用例的偶发超时；
  - 全面更新中英文 `README`、`CHANGELOG.md`、`docs/roadmap.md`、`docs/quickstart.zh-CN.md` 与 `SECURITY.md`，补充最新桌面端深色主题截图。

## 下载

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| macOS · Apple Silicon（M 系列） | [下载 DMG](https://github.com/l-zhi/pith-wiki/releases/download/v0.8.1/Pith-0.8.1-arm64.dmg) | Developer ID 签名与苹果公证（推荐；本地 OCR 需 macOS 13+） |
| macOS · Intel | [下载 DMG](https://github.com/l-zhi/pith-wiki/releases/download/v0.8.1/Pith-0.8.1-x64.dmg) | Developer ID 签名与苹果公证 |
| Windows · x64 | [下载安装程序](https://github.com/l-zhi/pith-wiki/releases/download/v0.8.1/Pith-Setup-0.8.1.exe) | 实验性（未签名，暂未纳入 CI 与完整实机验收） |

完整变更：[v0.8.0…v0.8.1](https://github.com/l-zhi/pith-wiki/compare/v0.8.0...v0.8.1)
