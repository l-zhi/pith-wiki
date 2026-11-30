# 发布检查与桌面安装包

当前主产品是 Pith 桌面应用。桌面版本由 `desktop/package.json` 及其锁文件管理，GitHub Release 使用匹配的 `v<版本>` 标签。根目录 `package.json` 是可选只读 MCP 包，版本独立；桌面发布不自动发布 npm 包。

## 本地检查

首次安装依赖时分别运行 `npm ci` 和 `npm ci --prefix desktop`。合并发布代码前运行：

```bash
npm test
npm run typecheck
npm run typecheck --prefix desktop
npm run build
npm run build --prefix desktop
node scripts/smoke-mcp.mjs
node scripts/smoke-upgrade.mjs
```

测试和升级演练使用隔离样本；不要把真实资料库指定为失败、恢复或迁移测试目录。原生 UI、真实服务和安装升级的验收范围单独记录在 [重构进度](refactor-progress.md) 与 [验收清单](refactor-review-checklist.md)，不能用构建通过替代。

## 版本与发布说明

1. 更新 `desktop/package.json` 与 `desktop/package-lock.json` 中的桌面版本。
2. 编写 `docs/release-v<版本>.md`，说明用户可见变化、升级方式、平台限制和实际验证范围。
3. 检查新增文件均已纳入提交，不包含证书、凭据、真实资料库或本地构建产物。
4. 将待发布代码合并至 `main`，为已验证的发布提交创建匹配的版本标签。

版本化发布说明缺失或为空会阻止正式发布。已公开版本及安装包不得覆盖；修复后使用新的版本号。

## GitHub Actions 构建与发布

[release workflow](../.github/workflows/release.yml) 支持两种路径：

- **分支验证**：手动选择待验证分支，保持 `publish=false`。执行真实 macOS 签名、公证与安装包校验，以及 Windows 打包；产物保存为 Actions artifacts，不创建公开 Release。
- **正式发布**：推送匹配桌面版本的 `v<版本>` 标签，或在该标签上手动选择 `publish=true`。全部平台构建成功后，发布任务上传同一批验证后的产物并公开为 Latest；分支不能用于正式发布。

```bash
# 可选：先验证分支安装包，不发布
gh workflow run release.yml --ref <待验证分支> -f publish=false

# 发布已合并、已验证的版本提交
git tag v<版本> <发布提交>
git push origin v<版本>
```

macOS 同时生成 Apple Silicon 和 Intel 的 DMG／ZIP，校验 Developer ID 签名、公证票据、版本、架构、Gatekeeper 和最终校验和。签名凭据配置、超时与只读公证诊断见 [macOS 发布说明](macos-release.md)。Windows 生成 x64 安装包；未配置 Windows 签名及完整安装态验收时，应在发布说明中明确列出。

发布后核对 Actions 结果、Release 标签与提交、安装包清单和下载链接。正式签名安装及 N→N+1 升级仍须按实际设备验收，不将包校验描述为完成全部安装测试。

## 可选只读 MCP 包验证

```bash
npm run release:check
```

该命令执行测试、核心与桌面类型检查、核心构建、真实 MCP 协议冒烟；随后在临时目录安装 `npm pack` 生成的包并再次验证只读 MCP。不会修改全局安装或发布 npm，桌面安装包构建也不在此命令内。

## 历史说明

旧版终端 `pith-wiki`、REPL、`init` 及 `.env` 安装流程已退役，不再作为本轮发布检查。历史 npm 版本和已有用户工具保持不变；旧版发布记录仅用于追溯，不按其命令操作当前资料库。
